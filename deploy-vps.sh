#!/usr/bin/env bash
# Actualiza Agent-Leash en el VPS (Hostinger, compartido con el proyecto "medios").
#
#   ./deploy-vps.sh            sube el código, instala dependencias, compila la web y reinicia la API
#
# NO toca: la base del servidor (off-chain/data), data/private (semillas, token), el .env del
# servidor, ni la configuración de nginx/medios. Para reemplazar la base usá db-snapshot.sh.
# Detalles: docs/deploy-vps.md
set -euo pipefail

HOST="${VPS_HOST:-root@179.199.157.214}"
APP_DIR="/home/agentleash/agent-leash"
NODE_BIN="/opt/node-v22.22.0/bin"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "→ Subiendo código a $HOST:$APP_DIR"
rsync -az --delete \
  --exclude node_modules --exclude .git --exclude data --exclude 'off-chain/data' \
  --exclude logs --exclude .env --exclude 'agent-leash-snapshot-*' --exclude dist \
  --exclude 'on-chain/build' --exclude '*.bak-*' \
  "$ROOT/" "$HOST:$APP_DIR/"

echo "→ Dependencias, build y reinicio"
ssh "$HOST" "set -e
chown -R agentleash:agentleash $APP_DIR
cd $APP_DIR/off-chain
sudo -u agentleash -H env PATH=$NODE_BIN:/usr/bin:/bin npm ci --no-audit --no-fund --loglevel=error
cd frontend
sudo -u agentleash -H env PATH=$NODE_BIN:/usr/bin:/bin npm ci --no-audit --no-fund --loglevel=error
sudo -u agentleash -H env PATH=$NODE_BIN:/usr/bin:/bin npm run build --silent >/dev/null
systemctl restart agent-leash-api agent-leash-mcp
for i in \$(seq 1 30); do curl -sf http://127.0.0.1:3101/api/health >/dev/null && curl -sf http://127.0.0.1:3102/health >/dev/null && break; sleep 1; done
systemctl is-active agent-leash-api agent-leash-mcp"

echo "✓ Listo: https://agentleash.neurentia.tech"
