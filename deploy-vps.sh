#!/usr/bin/env bash
# Agent-Leash — empaquetado y despliegue reproducible.
#
#   ./deploy-vps.sh package [--ref <sha>] [--out <dir>]
#       Arma el paquete LOCALMENTE desde un SHA de Git, revisa que no lleve
#       material sensible y muestra el contenido final. No abre ninguna conexión.
#
#   ./deploy-vps.sh deploy --target <usuario@host> [--ref <sha>] [--app-dir <ruta>] [--yes]
#       Hace lo anterior y recién entonces transfiere el paquete a una release
#       versionada, reapunta `current` y verifica la salud real del servicio.
#
# Por qué cambió (AL-34, P0): la versión anterior sincronizaba el directorio de
# trabajo con `rsync --delete` y una lista parcial de exclusiones. `.gitignore`
# excluye `credenciales/` pero esa lista no, de modo que archivos privados
# locales podían viajar con el código. Ahora el paquete se construye desde el
# SHA elegido (solo archivos versionados), se seleccionan explícitamente los
# archivos de aplicación y los artefactos de build necesarios, y el empaquetado
# se ABORTA si aparece material sensible, incluso si alguien lo versionó por
# error.
#
# Datos persistentes y configuración privada NO viven en el directorio
# reemplazable: quedan en <app-dir>/shared/ y se enlazan a cada release.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RED=$'\033[31m'; YEL=$'\033[33m'; GRN=$'\033[32m'; OFF=$'\033[0m'
info() { printf '→ %s\n' "$*"; }
warn() { printf '%s! %s%s\n' "$YEL" "$*" "$OFF" >&2; }
fail() { printf '%s✗ %s%s\n' "$RED" "$*" "$OFF" >&2; exit 1; }
good() { printf '%s✓ %s%s\n' "$GRN" "$*" "$OFF"; }

usage() {
  sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit 1
}

# --- Parámetros ---------------------------------------------------------------
CMD="${1:-}"; shift || true
[ -n "$CMD" ] || usage
REF="HEAD"; OUT=""; TARGET="${AGENT_LEASH_DEPLOY_TARGET:-}"; APP_DIR="/home/agentleash/agent-leash"
ASSUME_YES=0; REMOTE_NODE_BIN="${AGENT_LEASH_REMOTE_NODE_BIN:-/opt/node-v22.22.0/bin}"
HEALTH_URL="${AGENT_LEASH_HEALTH_URL:-http://127.0.0.1:3101/api/health}"
EXPECTED_NETWORK="${AGENT_LEASH_EXPECTED_NETWORK:-preprod}"
MCP_HEALTH_URL="${AGENT_LEASH_MCP_HEALTH_URL:-http://127.0.0.1:3102/health}"
SERVICES="${AGENT_LEASH_SERVICES:-agent-leash-api agent-leash-mcp}"

while [ $# -gt 0 ]; do
  case "$1" in
    --ref) REF="${2:?}"; shift 2 ;;
    --out) OUT="${2:?}"; shift 2 ;;
    --target) TARGET="${2:?}"; shift 2 ;;
    --app-dir) APP_DIR="${2:?}"; shift 2 ;;
    --yes) ASSUME_YES=1; shift ;;
    -h|--help) usage ;;
    *) fail "Argumento desconocido: $1" ;;
  esac
done

command -v git >/dev/null 2>&1 || fail "Falta git."
SHA="$(git -C "$ROOT" rev-parse --verify "$REF^{commit}" 2>/dev/null)" \
  || fail "No se pudo resolver el ref '$REF' a un commit."
SHORT="${SHA:0:12}"

# --- Construcción del paquete --------------------------------------------------
# Rutas de aplicación que SÍ viajan. Todo lo demás se descarta: lo que no está
# en esta lista no llega al servidor, aunque esté versionado.
APP_PATHS=(
  "off-chain/src" "off-chain/scripts" "off-chain/package.json" "off-chain/package-lock.json"
  "off-chain/tsconfig.json" "off-chain/frontend"
  "blueprint/plutus.json" "config" "spec"
  "Justfile" "dev.sh" "db-snapshot.sh" "deploy-vps.sh"
  "README.md" "Readme_ES.md" "AGENTS.md" "CLAUDE.md" ".env.example" "pendings-v1.md" "docs"
)

# Material que NUNCA puede viajar. Se evalúa sobre la lista final del paquete.
SENSITIVE_PATTERNS=(
  'credenciales/'            # credenciales del equipo
  'data/private/'            # semillas y token admin
  '(^|/)\.env$'              # .env real
  '(^|/)\.env\.(?!example)'  # .env.local, .env.production, …
  '\.mnemonic$' '\.seed$'
  '\.sqlite($|-wal$|-shm$)' '\.db$'
  '\.bak-' 'agent-leash-snapshot-'
  '(^|/)logs/' '\.log$'
  '\.key$' '\.pem$' '\.p12$' '\.pfx$' '(^|/)id_rsa' '(^|/)id_ed25519'
  'admin-api-token'
)

build_package() {
  STAGE="$(mktemp -d)"
  trap 'rm -rf "$STAGE"' EXIT
  PKG="$STAGE/release"
  mkdir -p "$PKG"

  info "Construyendo el paquete desde $SHORT (solo archivos versionados en ese commit)"
  # `git archive` no puede ver archivos ignorados ni sin versionar: ese es el
  # primer cerrojo. El segundo es la selección explícita de rutas.
  local present=()
  for p in "${APP_PATHS[@]}"; do
    if git -C "$ROOT" cat-file -e "$SHA:$p" 2>/dev/null; then present+=("$p"); fi
  done
  [ "${#present[@]}" -gt 0 ] || fail "El commit $SHORT no contiene ninguna de las rutas de aplicación."
  git -C "$ROOT" archive "$SHA" -- "${present[@]}" | tar x -C "$PKG"

  # Artefactos de build necesarios en tiempo de ejecución que no están en Git.
  # `off-chain/src/blueprint.generated.ts` es el que rompía el arranque (AL-33).
  if [ -f "$PKG/blueprint/plutus.json" ]; then
    info "Generando off-chain/src/blueprint.generated.ts dentro del paquete"
    (cd "$PKG/off-chain" && node scripts/bundle-blueprint.mjs >/dev/null) \
      || fail "No se pudo generar el módulo del blueprint dentro del paquete."
    [ -f "$PKG/off-chain/src/blueprint.generated.ts" ] \
      || fail "El módulo del blueprint no quedó en el paquete; el servidor no arrancaría."
  else
    fail "El commit $SHORT no trae blueprint/plutus.json: no se despliega sin script."
  fi

  printf '%s\n' "$SHA" > "$PKG/RELEASE_SHA"
  date +%Y-%m-%dT%H:%M:%S%z > "$PKG/RELEASE_BUILT_AT"
}

# --- Revisión del commit -------------------------------------------------------
# Rechaza material sensible aunque alguien lo haya versionado por error y aunque
# la lista de rutas de aplicación no lo fuese a copiar: si está en el commit, hay
# que sacarlo del historial y rotar lo que haya quedado expuesto.
inspect_commit() {
  local tracked offenders="" hits
  tracked="$(git -C "$ROOT" ls-tree -r --name-only "$SHA")"
  for pat in "${SENSITIVE_PATTERNS[@]}"; do
    hits="$(printf '%s\n' "$tracked" | grep -P "$pat" 2>/dev/null || true)"
    hits="$(printf '%s' "$hits" | grep -v '^\.env\.example$' || true)"
    [ -n "$hits" ] && offenders+="$(printf '%s  [patrón: %s]\n' "$hits" "$pat")"$'\n'
  done
  if [ -n "$offenders" ]; then
    printf '%s✗ EMPAQUETADO ABORTADO — el commit %s tiene material sensible versionado:%s\n' \
      "$RED" "$SHORT" "$OFF" >&2
    printf '%s' "$offenders" | sed 's/^/    /' >&2
    printf '  No se construyó ni transfirió nada. Quitalos del historial y rotá las credenciales afectadas.\n' >&2
    exit 1
  fi
  good "Commit $SHORT: ningún archivo sensible versionado."
}

# --- Revisión del contenido final ----------------------------------------------
inspect_package() {
  MANIFEST="$STAGE/manifest.txt"
  (cd "$PKG" && find . -type f | sed 's,^\./,,' | sort) > "$MANIFEST"
  local count; count="$(wc -l < "$MANIFEST")"
  info "El paquete tiene $count archivos. Resumen por directorio:"
  awk -F/ '{print ($2=="" ? "(raíz)" : $1)}' "$MANIFEST" | sort | uniq -c | sed 's/^/    /'

  local offenders=""
  for pat in "${SENSITIVE_PATTERNS[@]}"; do
    local hits; hits="$(grep -P "$pat" "$MANIFEST" 2>/dev/null || true)"
    # `.env.example` es el único archivo de entorno que debe conservarse.
    hits="$(printf '%s' "$hits" | grep -v '^\.env\.example$' || true)"
    [ -n "$hits" ] && offenders+="$(printf '%s  [patrón: %s]\n' "$hits" "$pat")"$'\n'
  done

  # Segundo cerrojo: contenido. Tokens emitidos y frases semilla en archivos que
  # no son documentación.
  while IFS= read -r f; do
    case "$f" in *.md|docs/*|spec/*) continue ;; esac
    if grep -qE 'al_(adm|own|agt|cli|msn)_[0-9a-f]{24,}' "$PKG/$f" 2>/dev/null; then
      offenders+="$f  [contenido: token emitido]"$'\n'
    fi
    if grep -qE '^([a-z]{3,8} ){11,23}[a-z]{3,8}$' "$PKG/$f" 2>/dev/null; then
      offenders+="$f  [contenido: posible frase semilla BIP-39]"$'\n'
    fi
  done < "$MANIFEST"

  if [ -n "$offenders" ]; then
    printf '%s✗ EMPAQUETADO ABORTADO — material sensible en el paquete:%s\n' "$RED" "$OFF" >&2
    printf '%s' "$offenders" | sed 's/^/    /' >&2
    printf '  Nada se transfirió. Quitá esos archivos del commit %s (y rotá lo que haya quedado expuesto).\n' "$SHORT" >&2
    exit 1
  fi
  good "Revisión de contenido sensible: sin coincidencias (credenciales, .env real, bases, respaldos, logs, semillas)."
  if grep -qx '.env.example' "$MANIFEST"; then
    good ".env.example conservado."
  else
    warn ".env.example no está en el paquete (RT-12 lo exige en el repositorio)."
  fi
}

# --- package -------------------------------------------------------------------
if [ "$CMD" = "package" ]; then
  inspect_commit
  build_package
  inspect_package
  OUT="${OUT:-$ROOT/dist-release}"
  mkdir -p "$OUT"
  TARBALL="$OUT/agent-leash-$SHORT.tar.gz"
  (cd "$PKG" && tar -czf "$TARBALL" .)
  cp "$MANIFEST" "$OUT/agent-leash-$SHORT.manifest.txt"
  sha256sum "$TARBALL" > "$TARBALL.sha256"
  good "Paquete: $TARBALL"
  echo "  Manifiesto: $OUT/agent-leash-$SHORT.manifest.txt"
  echo "  SHA del código: $SHA"
  exit 0
fi

[ "$CMD" = "deploy" ] || usage

# --- deploy ---------------------------------------------------------------------
# Destino explícito: ya no hay host fijo en el script.
[ -n "$TARGET" ] || fail "Falta el destino. Usá --target usuario@host (o AGENT_LEASH_DEPLOY_TARGET)."
command -v ssh >/dev/null 2>&1 || fail "Falta ssh."
command -v rsync >/dev/null 2>&1 || fail "Falta rsync."

inspect_commit
build_package
inspect_package

RELEASE="$APP_DIR/releases/$(date +%Y%m%d-%H%M%S)-$SHORT"
cat <<EOF

Destino   : $TARGET
App dir   : $APP_DIR
Release   : $RELEASE
SHA       : $SHA
Salud     : $HEALTH_URL (red esperada: $EXPECTED_NETWORK)
Servicios : $SERVICES

Datos persistentes y secretos NO se tocan: viven en $APP_DIR/shared/
  shared/.env            → <release>/.env
  shared/data            → <release>/data            (semillas, token admin)
  shared/off-chain-data  → <release>/off-chain/data  (base SQLite)
EOF

if [ "$ASSUME_YES" != 1 ]; then
  printf '¿Transferir? Escribí "si" para continuar: '
  read -r answer
  [ "$answer" = "si" ] || fail "Cancelado por el operador. No se transfirió nada."
fi

info "Preparando directorios en el destino"
ssh "$TARGET" "set -e
  mkdir -p '$APP_DIR/releases' '$APP_DIR/shared/data' '$APP_DIR/shared/off-chain-data'
  test -f '$APP_DIR/shared/.env' || { echo 'Falta $APP_DIR/shared/.env en el servidor (configuración privada).' >&2; exit 1; }
  mkdir -p '$RELEASE'" || fail "No se pudo preparar el destino."

info "Transfiriendo la release (no se borra nada fuera de ella)"
rsync -az --delete "$PKG/" "$TARGET:$RELEASE/" || fail "Falló la transferencia."

info "Instalando dependencias, compilando la web y activando la release"
ssh "$TARGET" "bash -se -- '$APP_DIR' '$RELEASE' '$REMOTE_NODE_BIN' '$SERVICES' '$HEALTH_URL' '$MCP_HEALTH_URL' '$EXPECTED_NETWORK'" <<'REMOTE' || fail "Falló la instalación o la validación de la release. Revisá el estado informado por el servidor."
set -euo pipefail
app=$1
release=$2
export PATH="$3:/usr/sbin:/usr/bin:/sbin:/bin"
read -ra units <<< "$4"
api_url=$5
mcp_url=$6
network=$7
cd "$release"
ln -sfn "$app/shared/.env" .env
ln -sfn "$app/shared/data" data
ln -sfn "$app/shared/off-chain-data" off-chain/data
(cd off-chain && npm ci --omit=dev --no-audit --no-fund --loglevel=error)
(cd off-chain/frontend && npm ci --no-audit --no-fund --loglevel=error && npm run build --silent >/dev/null)
for unit in "${units[@]}"; do
  user=$(systemctl show "$unit" --property=User --value)
  runuser -u "${user:-root}" -- "$release/off-chain/node_modules/.bin/tsx" --version >/dev/null
done
previous=$(readlink -f "$app/current" || true)
activate() {
  ln -sfn "$1" "$app/current.new" && mv -Tf "$app/current.new" "$app/current"
}
healthy() {
  local n unit
  for n in {1..30}; do
    if (for unit in "${units[@]}"; do systemctl is-active --quiet "$unit" || exit 1; done) &&
       curl -fs --max-time 3 "$api_url" | node -e '
         const result = JSON.parse(require("fs").readFileSync(0,"utf8"));
         const api = result.data ?? result;
         process.exit(result.ok && api.ok && api.network === process.argv[1] ? 0 : 1)' "$network" 2>/dev/null &&
       curl -fs --max-time 3 "$mcp_url" | node -e '
         const mcp = JSON.parse(require("fs").readFileSync(0,"utf8"));
         process.exit(mcp.ok && mcp.service === "agent-leash-mcp" ? 0 : 1)' 2>/dev/null; then
      return 0
    fi
    sleep 2
  done
  return 1
}
activate "$release"
if systemctl restart "${units[@]}" && healthy; then exit 0; fi
if [ -n "$previous" ] && [ "$previous" != "$app/current" ] && [ -d "$previous" ]; then
  if activate "$previous" && systemctl restart "${units[@]}" && healthy; then
    echo "Release anterior restaurada y verificada en $previous" >&2
  else
    echo "Falló la recuperación de la release anterior" >&2
  fi
else
  echo "No existe una release anterior para restaurar" >&2
fi
exit 1
REMOTE

good "Release $SHORT activa y respondiendo en $EXPECTED_NETWORK."
echo "  Versión desplegada: $SHA (también en $RELEASE/RELEASE_SHA)"
echo "  Verificá el acceso efectivo de la consola según docs/deploy-vps.md"
