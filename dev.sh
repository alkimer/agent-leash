#!/usr/bin/env bash
# Levanta (o reinicia) la API REST y el dashboard web de Agent-Leash.
# Si ya hay algo escuchando en los puertos, lo mata y vuelve a levantar.
#
# Uso:  ./dev.sh          # reinicia ambos en segundo plano
#       ./dev.sh stop     # solo los detiene
#
# Logs: ./logs/api.log y ./logs/frontend.log

set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
LOG_DIR="$ROOT/logs"

# Puerto de la API: toma API_PORT del .env raíz si existe.
API_PORT="$(grep -E '^API_PORT=' "$ROOT/.env" 2>/dev/null | tail -1 | cut -d= -f2 || true)"
API_PORT="${API_PORT:-3001}"
WEB_PORT=5173   # fijado en off-chain/frontend/package.json

kill_port() {
  local port="$1" name="$2" pids
  pids="$(lsof -ti tcp:"$port" -sTCP:LISTEN 2>/dev/null || true)"
  if [[ -n "$pids" ]]; then
    echo "→ Deteniendo $name (puerto $port, pid $(echo $pids | tr '\n' ' '))"
    kill $pids 2>/dev/null || true
    for _ in {1..20}; do
      lsof -ti tcp:"$port" -sTCP:LISTEN >/dev/null 2>&1 || return 0
      sleep 0.25
    done
    echo "  $name no terminó a tiempo, forzando (kill -9)"
    kill -9 $(lsof -ti tcp:"$port" -sTCP:LISTEN 2>/dev/null) 2>/dev/null || true
  fi
}

wait_http() {
  local url="$1" name="$2"
  for _ in {1..60}; do
    if curl -s -o /dev/null -m 2 "$url"; then
      echo "✓ $name listo: $url"
      return 0
    fi
    sleep 0.5
  done
  echo "✗ $name no respondió en $url — revisá $LOG_DIR" >&2
  return 1
}

kill_port "$API_PORT" "API"
kill_port "$WEB_PORT" "Frontend"

if [[ "${1:-}" == "stop" ]]; then
  echo "Detenidos."
  exit 0
fi

mkdir -p "$LOG_DIR" "$ROOT/data"

echo "→ Levantando API (puerto $API_PORT)…"
(cd "$ROOT/off-chain" && nohup npx tsx src/api/server.ts >"$LOG_DIR/api.log" 2>&1 &)

echo "→ Levantando Frontend (puerto $WEB_PORT)…"
(cd "$ROOT/off-chain/frontend" && nohup npm run dev >"$LOG_DIR/frontend.log" 2>&1 &)

status=0
wait_http "http://127.0.0.1:$API_PORT/api/health" "API" || status=1
wait_http "http://127.0.0.1:$WEB_PORT" "Frontend" || status=1

echo
echo "Logs:   tail -f logs/api.log logs/frontend.log"
echo "Parar:  ./dev.sh stop"
TOKEN_FILE="$(ls data/private/*/admin-api-token 2>/dev/null | head -1)"
if [ -n "$TOKEN_FILE" ]; then
  echo "Token:  la API exige token en preprod. Copialo con: pbcopy < $TOKEN_FILE  (y pegalo en la web)"
fi
exit $status
