#!/usr/bin/env bash
# Agent-Leash — copia del estado local (base SQLite + data/private).
#
#   ./db-snapshot.sh export --sanitized [archivo.tar.gz]
#       Paquete SIN secretos: la base sin la tabla `key_roots` y sin data/private.
#       Sirve para compartir estado de aplicación; no permite firmar nada.
#
#   ./db-snapshot.sh export --encrypted [archivo.tar.gz.enc]
#       Paquete COMPLETO (semillas incluidas) CIFRADO con AES-256-CBC + PBKDF2.
#       La frase va en AGENT_LEASH_SNAPSHOT_PASSPHRASE o se pide por consola.
#
#   ./db-snapshot.sh import <archivo>
#       Restaura cualquiera de los dos formatos (respaldando lo anterior).
#
# Por qué cambió (AL-25): antes el paquete salía SIEMPRE en claro con todas las
# semillas y el token admin, y la ruta de la base estaba fija en
# `off-chain/data/agent-leash.sqlite`, distinta de la que resuelve el código y
# de la que documenta docs/instalacion-local.md. Ahora la ruta sale de DB_PATH
# (la misma fuente que lee el servidor) y hay que elegir explícitamente entre un
# paquete sin secretos o uno cifrado.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PRIVATE_REL="data/private"
RED=$'\033[31m'; YEL=$'\033[33m'; GRN=$'\033[32m'; OFF=$'\033[0m'
info() { printf '→ %s\n' "$*"; }
warn() { printf '%s! %s%s\n' "$YEL" "$*" "$OFF" >&2; }
fail() { printf '%s✗ %s%s\n' "$RED" "$*" "$OFF" >&2; exit 1; }
good() { printf '%s✓ %s%s\n' "$GRN" "$*" "$OFF"; }

env_value() {
  local key="$1" line
  [ -f "$ROOT/.env" ] || return 0
  line="$(grep -E "^[[:space:]]*${key}=" "$ROOT/.env" 2>/dev/null | tail -1 || true)"
  [ -n "$line" ] || return 0
  line="${line#*=}"; line="${line%\"}"; line="${line#\"}"; line="${line%\'}"; line="${line#\'}"
  printf '%s' "$(printf '%s' "$line" | tr -d '\r' | sed -e 's/[[:space:]]*$//')"
}

# Ruta única de la base: DB_PATH del entorno o del .env; si no, el valor de
# .env.example (`./data/agent-leash.sqlite`). Se acepta la ubicación histórica
# `off-chain/data/` solo si es la única que existe, avisando.
resolve_db() {
  local p="${DB_PATH:-$(env_value DB_PATH)}"
  p="${p:-./data/agent-leash.sqlite}"
  [ "$p" = ":memory:" ] && fail "DB_PATH=:memory: — no hay base en disco para copiar."
  case "$p" in /*) DB_ABS="$p" ;; *) DB_ABS="$ROOT/${p#./}" ;; esac
  if [ ! -f "$DB_ABS" ] && [ -f "$ROOT/off-chain/data/agent-leash.sqlite" ]; then
    warn "No existe $DB_ABS; se usa la ubicación histórica off-chain/data/agent-leash.sqlite."
    warn "Unificá la ruta: poné DB_PATH en .env (ver .env.example)."
    DB_ABS="$ROOT/off-chain/data/agent-leash.sqlite"
  fi
  DB_REL="${DB_ABS#$ROOT/}"
}

api_running() {
  local port; port="${PORT:-$(env_value PORT)}"; port="${port:-3001}"
  if command -v lsof >/dev/null 2>&1; then
    lsof -ti tcp:"$port" -sTCP:LISTEN >/dev/null 2>&1
  else
    curl -sf -o /dev/null -m 2 "http://127.0.0.1:$port/api/health"
  fi
}

passphrase() {
  local pass="${AGENT_LEASH_SNAPSHOT_PASSPHRASE:-}"
  if [ -z "$pass" ]; then
    printf 'Frase de cifrado (no se muestra): ' >&2
    read -rs pass; printf '\n' >&2
    [ -n "$pass" ] || fail "Frase vacía."
  fi
  printf '%s' "$pass"
}

# --- Acceso a SQLite ----------------------------------------------------------
# Preferimos el CLI `sqlite3`; si no está, usamos `better-sqlite3`, que ya es
# dependencia del backend (no agrega requisitos nuevos al proyecto).
NODE_SQLITE="$ROOT/off-chain/node_modules/better-sqlite3"
have_sqlite() { command -v sqlite3 >/dev/null 2>&1 || [ -d "$NODE_SQLITE" ]; }

sqlite_backup() {  # <origen> <destino>
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$1" ".backup '$2'"
  else
    (cd "$ROOT/off-chain" && node -e '
      const Database = require("better-sqlite3");
      const db = new Database(process.argv[1], { readonly: true });
      db.backup(process.argv[2]).then(() => { db.close(); }).catch((e) => {
        console.error(e.message); process.exit(1);
      });
    ' "$1" "$2")
  fi
}

sqlite_sql() {  # <base> <sql…>  → imprime el resultado
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "$1" "$2"
  else
    (cd "$ROOT/off-chain" && node -e '
      const Database = require("better-sqlite3");
      const db = new Database(process.argv[1]);
      try {
        const sql = process.argv[2];
        if (/^\s*(select|pragma)/i.test(sql)) {
          for (const row of db.prepare(sql).all()) console.log(Object.values(row).join("|"));
        } else { db.exec(sql); }
      } catch (e) { console.error(e.message); process.exit(1); } finally { db.close(); }
    ' "$1" "$2")
  fi
}

cmd="${1:-}"; shift || true

case "$cmd" in
  export)
    MODE=""
    case "${1:-}" in
      --sanitized|--encrypted) MODE="$1"; shift ;;
      *) fail "Elegí explícitamente el formato: --sanitized (sin secretos) o --encrypted (completo, cifrado)." ;;
    esac
    have_sqlite || fail "Falta sqlite3 (o las dependencias de off-chain: corré 'just frontend' una vez)."
    resolve_db
    [ -f "$DB_ABS" ] || fail "No existe la base $DB_ABS."

    tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
    mkdir -p "$tmp/$(dirname "$DB_REL")" "$tmp/data"
    # Copia consistente aunque la API esté corriendo (incluye el WAL).
    sqlite_backup "$DB_ABS" "$tmp/$DB_REL"

    if [ "$MODE" = "--sanitized" ]; then
      out="${1:-$ROOT/agent-leash-snapshot-$(date +%Y%m%d-%H%M)-sanitized.tar.gz}"
      info "Quitando material de firma de la copia"
      sqlite_sql "$tmp/$DB_REL" "DELETE FROM key_roots;" 2>/dev/null \
        || warn "La tabla key_roots no existe en esta base (nada que quitar)."
      sqlite_sql "$tmp/$DB_REL" "VACUUM;" >/dev/null
      local_left="$(sqlite_sql "$tmp/$DB_REL" "SELECT count(*) AS n FROM key_roots;" 2>/dev/null || echo 0)"
      [ "${local_left:-0}" = "0" ] || fail "La copia todavía tiene $local_left raíces de clave; se cancela."
      (cd "$tmp" && COPYFILE_DISABLE=1 tar -czf "$out" "$(dirname "$DB_REL")")
      chmod 600 "$out"
      good "Paquete SIN secretos: $out"
      echo "  Contiene la base sin key_roots y sin $PRIVATE_REL. No sirve para firmar."
    else
      out="${1:-$ROOT/agent-leash-snapshot-$(date +%Y%m%d-%H%M).tar.gz.enc}"
      command -v openssl >/dev/null 2>&1 || fail "Falta openssl para cifrar."
      [ -d "$ROOT/$PRIVATE_REL" ] && cp -R "$ROOT/$PRIVATE_REL" "$tmp/data/"
      pass="$(passphrase)"
      (cd "$tmp" && COPYFILE_DISABLE=1 tar -czf - "$(dirname "$DB_REL")" data) \
        | openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass "pass:$pass" -out "$out"
      chmod 600 "$out"
      sha256sum "$out" > "$out.sha256"
      good "Paquete CIFRADO: $out"
      echo "  Contiene TODAS las semillas y el token admin. Quien tenga el archivo y la frase controla esos fondos."
      echo "  Pasá el archivo y la frase por canales separados. Huella: $(cut -d' ' -f1 "$out.sha256")"
    fi
    ;;

  import)
    src="${1:-}"
    [ -n "$src" ] && [ -f "$src" ] || fail "Uso: $0 import <archivo.tar.gz|archivo.tar.gz.enc>"
    have_sqlite || fail "Falta sqlite3 (o las dependencias de off-chain: corré 'just frontend' una vez)."
    resolve_db
    if api_running; then
      fail "La API está corriendo. Pará todo con ./dev.sh stop y reintentá."
    fi
    if [ -f "$src.sha256" ]; then
      sha256sum -c "$src.sha256" >/dev/null 2>&1 && good "Huella del paquete verificada." \
        || fail "La huella del paquete no coincide con $src.sha256. No se restaura."
    else
      warn "El paquete no trae .sha256 junto a él: no se pudo verificar su integridad."
    fi

    tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
    case "$src" in
      *.enc)
        command -v openssl >/dev/null 2>&1 || fail "Falta openssl para descifrar."
        pass="$(passphrase)"
        openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass "pass:$pass" -in "$src" \
          | tar -xzf - -C "$tmp" || fail "No se pudo descifrar/extraer (¿frase incorrecta?)."
        ;;
      *) tar -xzf "$src" -C "$tmp" ;;
    esac

    # El paquete puede traer la base en la ruta vigente o en la histórica.
    pkg_db=""
    for cand in "$tmp/$DB_REL" "$tmp/data/agent-leash.sqlite" "$tmp/off-chain/data/agent-leash.sqlite"; do
      [ -f "$cand" ] && { pkg_db="$cand"; break; }
    done
    [ -n "$pkg_db" ] || fail "El paquete no contiene ninguna base agent-leash.sqlite."
    sqlite_sql "$pkg_db" "PRAGMA integrity_check;" | grep -qx ok \
      || fail "La base del paquete no pasa integrity_check. No se restaura."

    stamp="$(date +%Y%m%d-%H%M%S)"
    mkdir -p "$(dirname "$DB_ABS")" "$ROOT/data"
    if [ -f "$DB_ABS" ]; then
      mv "$DB_ABS" "$DB_ABS.bak-$stamp"
      rm -f "$DB_ABS-wal" "$DB_ABS-shm"
      info "Base anterior respaldada en $DB_REL.bak-$stamp"
    fi
    cp "$pkg_db" "$DB_ABS"; chmod 600 "$DB_ABS"

    if [ -d "$tmp/$PRIVATE_REL" ]; then
      [ -d "$ROOT/$PRIVATE_REL" ] && {
        mv "$ROOT/$PRIVATE_REL" "$ROOT/$PRIVATE_REL.bak-$stamp"
        info "$PRIVATE_REL anterior respaldado en $PRIVATE_REL.bak-$stamp"
      }
      cp -R "$tmp/$PRIVATE_REL" "$ROOT/data/"
      find "$ROOT/$PRIVATE_REL" -type f -exec chmod 600 {} +
    else
      info "El paquete no trae $PRIVATE_REL (paquete sin secretos): se conserva el local."
    fi
    good "Restaurado en $DB_REL. Levantá todo con 'just frontend' (necesitás tu propio .env)."
    ;;

  *)
    sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac
