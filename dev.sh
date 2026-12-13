#!/usr/bin/env bash
# Agent-Leash — único comando de arranque (RT-11).
#
#   just frontend          # equivalente recomendado desde la raíz
#   ./dev.sh               # prepara dependencias + blueprint, levanta API y dashboard
#   ./dev.sh stop          # detiene SOLO los procesos que arrancó este script
#   ./dev.sh status        # informa qué está corriendo y en qué red
#
# Qué hace, en orden:
#   1. Verifica requisitos (node >= 22, npm).
#   2. Instala dependencias de backend y frontend si faltan o quedaron viejas.
#   3. Genera `off-chain/src/blueprint.generated.ts` con la receta del proyecto
#      (`npm run bundle-blueprint`), que es un artefacto y no está en Git (AL-33).
#   4. Valida el modo de cadena (falla cerrado ante un valor desconocido) y, en
#      `preprod`, exige blueprint y manifiesto reales antes de permitir firmas.
#   5. Comprueba que los puertos estén libres SIN matar procesos ajenos.
#   6. Levanta la API y Vite con el MISMO host/puerto y espera a que
#      `/api/health` responda con la red y el modo esperados.
#
# Logs: ./logs/api.log y ./logs/frontend.log   ·   PIDs: ./logs/*.pid
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOG_DIR="$ROOT/logs"
ENV_FILE="$ROOT/.env"

RED=$'\033[31m'; YEL=$'\033[33m'; GRN=$'\033[32m'; DIM=$'\033[2m'; OFF=$'\033[0m'
info()  { printf '→ %s\n' "$*"; }
warn()  { printf '%s! %s%s\n' "$YEL" "$*" "$OFF" >&2; }
fail()  { printf '%s✗ %s%s\n' "$RED" "$*" "$OFF" >&2; exit 1; }
good()  { printf '%s✓ %s%s\n' "$GRN" "$*" "$OFF"; }

# --- Configuración ------------------------------------------------------------
# Lee una clave del .env raíz sin ejecutar su contenido (nunca `source`).
env_value() {
  local key="$1" line
  [ -f "$ENV_FILE" ] || return 0
  line="$(grep -E "^[[:space:]]*${key}=" "$ENV_FILE" 2>/dev/null | tail -1 || true)"
  [ -n "$line" ] || return 0
  line="${line#*=}"
  line="${line%\"}"; line="${line#\"}"
  line="${line%\'}"; line="${line#\'}"
  printf '%s' "$(printf '%s' "$line" | tr -d '\r' | sed -e 's/[[:space:]]*$//')"
}

# El servidor lee HOST/PORT (no API_HOST/API_PORT). Se aceptan los nombres
# viejos como alias para no romper .env existentes, avisando una sola vez.
HOST="${HOST:-$(env_value HOST)}"
PORT="${PORT:-$(env_value PORT)}"
LEGACY_HOST="$(env_value API_HOST)"
LEGACY_PORT="$(env_value API_PORT)"
if [ -z "$HOST" ] && [ -n "$LEGACY_HOST" ]; then
  HOST="$LEGACY_HOST"; warn "API_HOST es un alias viejo; el servidor lee HOST. Renombralo en .env."
fi
if [ -z "$PORT" ] && [ -n "$LEGACY_PORT" ]; then
  PORT="$LEGACY_PORT"; warn "API_PORT es un alias viejo; el servidor lee PORT. Renombralo en .env."
fi
HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-3001}"
WEB_PORT="${WEB_PORT:-5173}"
WEB_HOST="${WEB_HOST:-127.0.0.1}"

CHAIN_MODE="${CHAIN_MODE:-$(env_value CHAIN_MODE)}"
CHAIN_MODE="${CHAIN_MODE:-memory}"
NETWORK="${NETWORK:-$(env_value NETWORK)}"
DB_PATH="${DB_PATH:-$(env_value DB_PATH)}"

# Decisión 4 del brief: etiquetas inequívocas y falla cerrada. `devnet` se
# acepta como alias histórico de `yaci` porque el código todavía lo usa.
case "$CHAIN_MODE" in
  memory|yaci|devnet) EXPECTED_NETWORK=devnet ;;
  preprod) EXPECTED_NETWORK=preprod ;;
  mainnet) fail "CHAIN_MODE=mainnet está prohibido en este MVP." ;;
  *) fail "CHAIN_MODE='$CHAIN_MODE' desconocido. Valores válidos: memory | yaci | preprod." ;;
esac
if [ "${1:-start}" = start ] && [ -n "$NETWORK" ] && [ "$NETWORK" != "$EXPECTED_NETWORK" ]; then
  fail "NETWORK=$NETWORK no coincide con CHAIN_MODE=$CHAIN_MODE. Se esperaba $EXPECTED_NETWORK."
fi
# `yaci` todavía no es un modo del servidor: se le pasa su alias actual.
SERVER_CHAIN_MODE="$CHAIN_MODE"
[ "$CHAIN_MODE" = "yaci" ] && SERVER_CHAIN_MODE="devnet"

# --- Utilidades de proceso ----------------------------------------------------
pid_file() { printf '%s/%s.pid' "$LOG_DIR" "$1"; }

# PID registrado por este script (líder del grupo de procesos, por `setsid`).
recorded_pid() {
  local f; f="$(pid_file "$1")"
  [ -f "$f" ] || return 1
  local p; p="$(cat "$f" 2>/dev/null || true)"
  [[ "$p" =~ ^[0-9]+$ ]] || return 1
  printf '%s' "$p"
}

# Como arriba, pero solo si el proceso (o su grupo) sigue vivo.
read_pid() {
  local p; p="$(recorded_pid "$1")" || return 1
  if kill -0 "$p" 2>/dev/null || kill -0 -- -"$p" 2>/dev/null; then printf '%s' "$p"; return 0; fi
  return 1
}

# ¿El proceso $1 pertenece al grupo que arrancó este script como $2?
# El que escucha el puerto es un hijo de `npx`/`npm`, no el PID registrado,
# así que la pertenencia se decide por grupo de procesos, no por PID.
is_ours() {
  local pid="$1" name="$2" own pgid
  own="$(recorded_pid "$name")" || return 1
  pgid="$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')"
  [ -n "$pgid" ] && [ "$pgid" = "$own" ]
}

listener_pids() {
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    lsof -ti tcp:"$port" -sTCP:LISTEN 2>/dev/null || true
  elif command -v ss >/dev/null 2>&1; then
    ss -lntpH "sport = :$port" 2>/dev/null | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u || true
  fi
}

proc_cmd() { ps -o args= -p "$1" 2>/dev/null | head -1 | cut -c1-90 || true; }

# Detiene solo lo que arrancamos nosotros (PID registrado).
stop_own() {
  local name="$1" pid
  if pid="$(recorded_pid "$name")"; then
    info "Deteniendo $name (grupo $pid, arrancado por este script)"
    # `npx`/`npm run dev` dejan hijos: se baja el grupo entero (líder = $pid,
    # creado con setsid), nunca un PID suelto encontrado por puerto.
    kill -- -"$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
    for _ in {1..40}; do read_pid "$name" >/dev/null || break; sleep 0.25; done
    read_pid "$name" >/dev/null && kill -9 -- -"$pid" 2>/dev/null || true
  fi
  rm -f "$(pid_file "$name")"
}

# Nunca mata procesos ajenos: si el puerto está tomado por otro, aborta.
require_free_port() {
  local port="$1" name="$2" pids p
  pids="$(listener_pids "$port")"
  [ -n "$pids" ] || return 0
  for p in $pids; do
    if is_ours "$p" "$name"; then continue; fi
    printf '%s✗ El puerto %s está ocupado por un proceso ajeno (pid %s): %s%s\n' \
      "$RED" "$port" "$p" "$(proc_cmd "$p")" "$OFF" >&2
    printf '  No se mata nada que este script no haya arrancado.\n' >&2
    printf '  Liberalo vos, o elegí otro puerto: %s=<libre> ./dev.sh\n' \
      "$([ "$name" = api ] && echo PORT || echo WEB_PORT)" >&2
    return 1
  done
  # El puerto lo tiene nuestro propio proceso anterior: reiniciarlo es correcto.
  stop_own "$name"
  for _ in {1..40}; do [ -z "$(listener_pids "$port")" ] && break; sleep 0.25; done
  [ -z "$(listener_pids "$port")" ] || { warn "El puerto $port sigue ocupado."; return 1; }
}

# --- Subcomandos --------------------------------------------------------------
cmd="${1:-start}"

if [ "$cmd" = "stop" ]; then
  stop_own frontend
  stop_own api
  good "Detenidos los procesos de Agent-Leash (los ajenos quedaron intactos)."
  exit 0
fi

if [ "$cmd" = "status" ]; then
  for n in api frontend; do
    if p="$(read_pid "$n" || true)" && [ -n "$p" ]; then echo "$n: corriendo (pid $p)"; else echo "$n: detenido"; fi
  done
  curl -sf -m 3 "http://$HOST:$PORT/api/health" || echo "(API sin responder en http://$HOST:$PORT)"
  echo
  exit 0
fi

[ "$cmd" = "start" ] || fail "Uso: $0 [start|stop|status]"

# --- 1. Requisitos ------------------------------------------------------------
command -v node >/dev/null 2>&1 || fail "Falta Node.js (>= 22). Ver la sección «Demo local» de Readme_ES.md."
command -v npm  >/dev/null 2>&1 || fail "Falta npm. Ver la sección «Demo local» de Readme_ES.md."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 22 ] || fail "Node.js $(node -v) es anterior a la versión 22 requerida."
command -v curl >/dev/null 2>&1 || fail "Falta curl (se usa para la comprobación de salud)."

if [ ! -f "$ENV_FILE" ]; then
  warn "No hay .env: se arranca con valores por defecto en memoria. Copiá .env.example a .env para configurar preprod."
  DB_PATH="${DB_PATH:-$ROOT/data/agent-leash.sqlite}"
fi
DB_PATH="${DB_PATH:-:memory:}"

mkdir -p "$LOG_DIR" "$ROOT/data"

# --- 2. Dependencias ----------------------------------------------------------
install_if_needed() {
  local dir="$1" label="$2"
  if [ ! -d "$dir/node_modules" ] || [ "$dir/package.json" -nt "$dir/node_modules" ]; then
    info "Instalando dependencias de $label…"
    (cd "$dir" && npm install --no-fund --no-audit --loglevel=error)
  else
    printf '%s  dependencias de %s al día%s\n' "$DIM" "$label" "$OFF"
  fi
}
install_if_needed "$ROOT/off-chain" "backend (off-chain)"
install_if_needed "$ROOT/off-chain/frontend" "frontend (dashboard)"

# --- 3. Blueprint generado (AL-33) -------------------------------------------
# `off-chain/src/blueprint.generated.ts` es un artefacto (está en .gitignore) y
# `chain/codec.ts` lo importa: sin este paso un clon limpio no arranca.
info "Generando el módulo del blueprint (npm run bundle-blueprint)…"
(cd "$ROOT/off-chain" && npm run --silent bundle-blueprint)
GENERATED="$ROOT/off-chain/src/blueprint.generated.ts"
[ -f "$GENERATED" ] || fail "No se generó $GENERATED. Corré 'just build' y revisá la salida."

HAVE_SCRIPT=1
if [ ! -f "$ROOT/blueprint/plutus.json" ]; then
  HAVE_SCRIPT=0
  # Degradación prevista en AGENTS.md (regla 2): plutus.json puede no existir.
  warn "Falta blueprint/plutus.json: la API arranca en modo degradado y NO puede firmar con el script real."
  warn "Generalo con 'just build' (requiere Aiken v1.1.24)."
fi

# --- 4. Validación de red -----------------------------------------------------
MANIFEST="$(env_value DEPLOYMENT_MANIFEST)"
MANIFEST="${DEPLOYMENT_MANIFEST:-$MANIFEST}"
if [ "$CHAIN_MODE" = "preprod" ]; then
  [ "$HAVE_SCRIPT" = 1 ] || fail "CHAIN_MODE=preprod exige blueprint/plutus.json: una firma real sin script válido queda bloqueada."
  [ -n "$(env_value DEMETER_API_KEY)${DEMETER_API_KEY:-}" ] || fail "CHAIN_MODE=preprod exige DEMETER_API_KEY (clave de proveedor externa, RT-13). No se publica ninguna clave en el repo."
  [ -n "$(env_value KEY_ROOT_SECRET_FILE)${KEY_ROOT_SECRET_FILE:-}$(env_value KEY_ROOT_SECRET)${KEY_ROOT_SECRET:-}" ] || fail "Preprod requiere KEY_ROOT_SECRET_FILE con la clave externa de custodia."
  if [ -n "$MANIFEST" ]; then
    MANIFEST_PATH="$MANIFEST"; [ "${MANIFEST_PATH#/}" = "$MANIFEST_PATH" ] && MANIFEST_PATH="$ROOT/${MANIFEST#./}"
    [ -f "$MANIFEST_PATH" ] || fail "DEPLOYMENT_MANIFEST=$MANIFEST no existe."
  fi
fi
info "Modo de cadena: $CHAIN_MODE · red esperada: $EXPECTED_NETWORK · base: $DB_PATH"

# --- 5. Puertos ---------------------------------------------------------------
require_free_port "$PORT" api || exit 1
require_free_port "$WEB_PORT" frontend || exit 1

# --- 6. Arranque --------------------------------------------------------------
info "Levantando la API en http://$HOST:$PORT …"
(
  cd "$ROOT/off-chain"
  HOST="$HOST" PORT="$PORT" CHAIN_MODE="$SERVER_CHAIN_MODE" DB_PATH="$DB_PATH" \
    NETWORK="$EXPECTED_NETWORK" \
    setsid nohup npx tsx src/api/server.ts >"$LOG_DIR/api.log" 2>&1 &
  echo $! >"$(pid_file api)"
)

start_frontend() {
  local polling="${1:-0}"
  (
    cd "$ROOT/off-chain/frontend"
    AGENT_LEASH_API_TARGET="http://$HOST:$PORT" WEB_HOST="$WEB_HOST" WEB_PORT="$WEB_PORT" \
      AGENT_LEASH_WATCH_POLLING="$polling" \
      setsid nohup npm run dev -- --host "$WEB_HOST" --port "$WEB_PORT" --strictPort \
      >"$LOG_DIR/frontend.log" 2>&1 &
    echo $! >"$(pid_file frontend)"
  )
}

wait_frontend() {
  for _ in {1..80}; do
    curl -sf -o /dev/null -m 2 "http://$WEB_HOST:$WEB_PORT" && return 0
    read_pid frontend >/dev/null || return 1
    sleep 0.5
  done
  curl -sf -o /dev/null -m 2 "http://$WEB_HOST:$WEB_PORT"
}

info "Levantando el dashboard en http://$WEB_HOST:$WEB_PORT …"
start_frontend 0

# Salud real: no alcanza con que el puerto acepte conexiones. Se exige que
# /api/health devuelva ok y que la red/el modo coincidan con lo configurado.
check_health() {
  local body
  body="$(curl -sf -m 3 "http://$HOST:$PORT/api/health" 2>/dev/null || true)"
  [ -n "$body" ] || return 1
  HEALTH_BODY="$body"
  AL_EXPECTED_NETWORK="$EXPECTED_NETWORK" AL_EXPECTED_MODE="$SERVER_CHAIN_MODE" \
  node -e '
    let raw = ""; process.stdin.on("data", (c) => (raw += c)).on("end", () => {
      let p; try { p = JSON.parse(raw); } catch { process.exit(2); }
      const d = p && p.data ? p.data : p;
      if (!p || p.ok !== true || !d || d.ok !== true) process.exit(3);
      if (d.network !== process.env.AL_EXPECTED_NETWORK) { console.error(`red=${d.network}`); process.exit(4); }
      if (d.mode !== process.env.AL_EXPECTED_MODE) { console.error(`modo=${d.mode}`); process.exit(5); }
      process.exit(0);
    });
  ' <<<"$body"
}

status=0
for _ in {1..80}; do
  if check_health; then break; else rc=$?; fi
  if [ "$rc" -ge 4 ]; then
    printf '%s✗ La API responde pero no con la red/el modo esperados (%s/%s): %s%s\n' \
      "$RED" "$EXPECTED_NETWORK" "$SERVER_CHAIN_MODE" "${HEALTH_BODY:-sin cuerpo}" "$OFF" >&2
    stop_own frontend; stop_own api
    exit 1
  fi
  if ! read_pid api >/dev/null; then
    printf '%s✗ La API terminó durante el arranque. Últimas líneas de logs/api.log:%s\n' "$RED" "$OFF" >&2
    tail -n 20 "$LOG_DIR/api.log" >&2 || true
    stop_own frontend
    exit 1
  fi
  sleep 0.5
done
if ! check_health; then
  printf '%s✗ La API no respondió en http://%s:%s/api/health — revisá %s/api.log%s\n' "$RED" "$HOST" "$PORT" "$LOG_DIR" "$OFF" >&2
  stop_own frontend; stop_own api
  exit 1
fi
good "API lista: http://$HOST:$PORT/api/health (modo=$SERVER_CHAIN_MODE, red=$EXPECTED_NETWORK)"

if ! wait_frontend; then
  # El vigilante de archivos de Vite necesita una instancia de inotify libre; si
  # la máquina las agotó muere con EMFILE/ENOSPC. Se reintenta con sondeo.
  if grep -qE 'EMFILE|ENOSPC|inotify' "$LOG_DIR/frontend.log" 2>/dev/null; then
    warn "Vite no pudo crear su vigilante de archivos (inotify agotado). Reintentando con sondeo…"
    stop_own frontend
    start_frontend 1
  fi
fi
if wait_frontend; then
  good "Dashboard listo: http://$WEB_HOST:$WEB_PORT (proxy /api → http://$HOST:$PORT)"
else
  printf '%s✗ El dashboard no respondió en http://%s:%s — últimas líneas de logs/frontend.log:%s\n' "$RED" "$WEB_HOST" "$WEB_PORT" "$OFF" >&2
  tail -n 15 "$LOG_DIR/frontend.log" >&2 || true
  status=1
fi

echo
[ "$HAVE_SCRIPT" = 1 ] || warn "Modo degradado sin blueprint: no intentes operaciones reales."
echo "Logs:   tail -f logs/api.log logs/frontend.log"
echo "Parar:  ./dev.sh stop   (solo estos procesos)"
# Detección opcional del token admin: informativa y a prueba de 'pipefail'
# (antes un .env sin token hacía abortar el script entero).
if [ "$SERVER_CHAIN_MODE" = "preprod" ]; then
  TOKEN_FILE=""
  while IFS= read -r f; do TOKEN_FILE="$f"; break; done < <(
    find "$ROOT/data/private" -type f -name 'admin-api-token' 2>/dev/null | sort || true
  )
  if [ -n "$TOKEN_FILE" ]; then
    echo "Token:  la API exige un token admin en preprod. Está en $TOKEN_FILE (nunca se imprime ni se versiona)."
  else
    echo "Token:  la API genera el token admin en data/private/<red>/admin-api-token en el primer arranque."
  fi
  echo "Consola: el dashboard NO recibe privilegios de admin por el proxy. Ver docs/deploy-vps.md (acceso autenticado)."
fi
exit $status
