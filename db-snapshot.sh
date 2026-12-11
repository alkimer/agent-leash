#!/usr/bin/env bash
# Copia el estado local de Agent-Leash (base SQLite + data/private) para pasárselo a otra persona.
#
#   ./db-snapshot.sh export [archivo.tar.gz]   genera el paquete (por defecto agent-leash-snapshot-<fecha>.tar.gz)
#   ./db-snapshot.sh import <archivo.tar.gz>   lo restaura en este repo (respalda lo que había antes)
#
# El paquete NO está cifrado y contiene TODAS las semillas (key_roots, *.mnemonic) y el token admin:
# quien lo tenga controla los fondos de esas billeteras. Pasalo solo por un canal seguro.
# No incluye .env (cada uno usa su propia DEMETER_API_KEY).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DB_REL="off-chain/data/agent-leash.sqlite"
PRIVATE_REL="data/private"
API_PORT="${API_PORT:-3001}"

api_running() { lsof -ti tcp:"$API_PORT" -sTCP:LISTEN >/dev/null 2>&1; }

cmd="${1:-}"
case "$cmd" in
  export)
    out="${2:-$ROOT/agent-leash-snapshot-$(date +%Y%m%d-%H%M).tar.gz}"
    [ -f "$ROOT/$DB_REL" ] || { echo "No existe $DB_REL" >&2; exit 1; }
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    mkdir -p "$tmp/off-chain/data" "$tmp/data"
    # Copia consistente aunque la API esté corriendo (incluye lo que está en el WAL).
    sqlite3 "$ROOT/$DB_REL" ".backup '$tmp/$DB_REL'"
    if [ -d "$ROOT/$PRIVATE_REL" ]; then
      cp -R "$ROOT/$PRIVATE_REL" "$tmp/data/"
    fi
    # Sin metadatos de macOS (xattrs), que en Linux generan avisos al importar.
    tar_flags=()
    if tar --version 2>/dev/null | grep -q bsdtar; then tar_flags=(--no-xattrs --no-mac-metadata); fi
    (cd "$tmp" && COPYFILE_DISABLE=1 tar "${tar_flags[@]}" -czf "$out" off-chain data)
    chmod 600 "$out"
    echo "✓ Paquete: $out"
    echo "  Contiene la base (con las semillas) y $PRIVATE_REL. Pasalo solo por un canal seguro."
    ;;

  import)
    src="${2:-}"
    [ -n "$src" ] && [ -f "$src" ] || { echo "Uso: $0 import <archivo.tar.gz>" >&2; exit 1; }
    if api_running; then
      echo "La API está corriendo en el puerto $API_PORT. Pará todo con ./dev.sh stop y reintentá." >&2
      exit 1
    fi
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    tar -xzf "$src" -C "$tmp"
    [ -f "$tmp/$DB_REL" ] || { echo "El paquete no tiene $DB_REL" >&2; exit 1; }

    stamp="$(date +%Y%m%d-%H%M%S)"
    if [ -f "$ROOT/$DB_REL" ]; then
      mv "$ROOT/$DB_REL" "$ROOT/$DB_REL.bak-$stamp"
      rm -f "$ROOT/$DB_REL-wal" "$ROOT/$DB_REL-shm"
      echo "  Base anterior respaldada en $DB_REL.bak-$stamp"
    fi
    if [ -d "$ROOT/$PRIVATE_REL" ] && [ -d "$tmp/$PRIVATE_REL" ]; then
      mv "$ROOT/$PRIVATE_REL" "$ROOT/$PRIVATE_REL.bak-$stamp"
      echo "  $PRIVATE_REL anterior respaldado en $PRIVATE_REL.bak-$stamp"
    fi

    mkdir -p "$ROOT/off-chain/data" "$ROOT/data"
    cp "$tmp/$DB_REL" "$ROOT/$DB_REL"
    chmod 600 "$ROOT/$DB_REL"
    if [ -d "$tmp/$PRIVATE_REL" ]; then
      cp -R "$tmp/$PRIVATE_REL" "$ROOT/data/"
      find "$ROOT/$PRIVATE_REL" -type f -exec chmod 600 {} +
    fi
    echo "✓ Restaurado. Levantá todo con ./dev.sh (necesitás tu propio .env con DEMETER_API_KEY y CHAIN_MODE=preprod)."
    ;;

  *)
    echo "Uso: $0 export [archivo.tar.gz] | import <archivo.tar.gz>" >&2
    exit 1
    ;;
esac
