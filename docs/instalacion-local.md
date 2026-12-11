# Guía de Instalación Local — Agent-Leash

Instrucciones para instalar todas las dependencias y ejecutar **Agent-Leash** en tu máquina local (probado en Linux).

---

## 1. Herramientas base del sistema

Asegúrate de tener instalados `git`, `curl` y herramientas de compilación C/C++ (necesarias si `better-sqlite3` compila su binding nativo para tu versión de Node):

```bash
# Ubuntu / Debian
sudo apt update && sudo apt install -y git curl build-essential python3
```

---

## 2. Node.js y npm

- **Requerido:** Node.js `>= 22 LTS` (el proyecto está probado con `v24.13.1` y `npm 11.8.0`).
- Recomendado instalar vía [`nvm`](https://github.com/nvm-sh/nvm):

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
# Reinicia tu terminal o carga nvm, luego:
nvm install 22
nvm use 22
node -v && npm -v
```

---

## 3. Aiken (`v1.1.24`, para compilar y testear contratos Plutus V3)

El módulo `on-chain/` usa `compiler = "v1.1.24"`, `plutus = "v3"`, `aiken-lang/stdlib v4.0.0` y `input-output-hk/contracts-library-aiken v0.2.0`.

```bash
# Instalar aikup (gestor oficial de versiones de Aiken)
curl --proto '=https' --tlsv1.2 -LsSf https://install.aiken-lang.org | sh

# Agregar al PATH (si no se agregó automáticamente en ~/.bashrc o ~/.zshrc)
export PATH="$HOME/.local/bin:$HOME/.aiken/bin:$PATH"

# Instalar y verificar la versión fijada
aikup install v1.1.24
aiken --version
```

> Si al correr `aiken check` por primera vez necesita descargar paquetes (`stdlib` y `contracts-library-aiken`), requiere conexión a internet la primera vez.

---

## 4. Dependencias del proyecto (`off-chain` y `frontend`)

Clona el repositorio (si aún no lo tienes) e instala las dependencias de ambos paquetes Node:

```bash
cd /ruta/a/agent-leash

# 1. Backend, Chain Engine, SQLite, MCP, CLI y Tests
cd off-chain
npm install

# 2. Dashboard web React + Vite
cd frontend
npm install
```

Paquetes principales que se instalan:
- **off-chain:** `@meshsdk/core` (`2.0.1`), `@modelcontextprotocol/sdk` (`1.32.2`), `express`, `better-sqlite3`, `cors`, `dotenv`, `zod`, `vitest`, `tsx`, `typescript`.
- **frontend:** `react`, `react-dom`, `vite`, `@vitejs/plugin-react`, `typescript`.

---

## 5. Configuración de entorno (`.env`) y base SQLite

Desde la raíz `agent-leash/`:

```bash
cp .env.example .env
mkdir -p data
```

Configuración mínima recomendada en `.env` para correr en modo local (`InMemoryChainProvider` + SQLite en disco):

```dotenv
CHAIN_MODE=memory
NETWORK=devnet
CARDANO_NETWORK=devnet
DEPLOYMENT_MANIFEST=./config/devnet.json

HOST=127.0.0.1
PORT=3001
DB_PATH=/ruta/absoluta/a/agent-leash/data/agent-leash.sqlite

X402_ENABLED=false
```

*(Si prefieres no persistir en disco durante pruebas rápidas, usa `DB_PATH=:memory:`.)*

---

## 6. Herramientas opcionales (según lo que quieras probar)

| Herramienta | Para qué sirve | Cómo instalar / configurar |
|---|---|---|
| **`just`** | Ejecutar las recetas del `Justfile` raíz (`just build`, `just test`, `just clean`) | `cargo install just` o `sudo apt install just` (o `brew install just`) |
| **Yaci DevKit** | Levantar una DevNet local de Cardano real (`devnet/`) | Requiere Docker y seguir [devkit.yaci.xyz](https://devkit.yaci.xyz) (`npm i -g @bloxbean/yaci-devkit`) |
| **Demeter (`demeter.run`)** | Conectar a Cardano `preprod` sin nodo propio (Blockfrost API / Ogmios / Kupo) | Crear proyecto en [console.demeter.run](https://console.demeter.run), activar `preprod` y colocar `INDEXER_URL` + `DEMETER_API_KEY` en `.env` |
| **Wallet CIP-30** | *Solo herramienta de desarrollo* (ver o mover tADA de las billeteras de prueba). Con el modelo custodio ([ADR-001](adr/ADR-001-modelo-custodio.md)) los clientes **no** usan billetera: la app firma `CreateRoot` / `Close` | Opcional: extensión **Lace**, **Eternl** o **Vespr** en modo **Preprod** |
| **DBeaver** | Inspeccionar visualmente `data/agent-leash.sqlite` | Instalar DBeaver Community y conectar como **SQLite** apuntando al archivo `.sqlite` |

---

## 7. Verificación de que todo quedó bien instalado

1. **Smart contracts Aiken (`on-chain/`):**
   ```bash
   cd agent-leash/on-chain
   aiken check
   aiken build
   cp -f plutus.json ../blueprint/plutus.json
   ```
   Esperado: `24 checks, 0 errors, 0 warnings`.

2. **TypeScript, Tests unitarios/integración y CLI (`off-chain/`):**
   ```bash
   cd agent-leash/off-chain
   npm run typecheck
   npm run build
   npm test
   npx tsx src/cli/demo.ts
   ```
   Esperado: `npm test` pasa `15` archivos (`63` tests; `1` del scaffold Yaci omitido si no hay DevNet activa) y `demo.ts` finaliza con exit code `0`.

3. **Build del Dashboard (`off-chain/frontend/`):**
   ```bash
   cd agent-leash/off-chain/frontend
   npm run build
   ```

---

## 8. Cómo levantar la aplicación en local

- **Terminal 1 — API REST (`http://127.0.0.1:3001`):**
  ```bash
  cd agent-leash/off-chain
  npx tsx src/api/server.ts
  ```
- **Terminal 2 — Dashboard Web (`http://127.0.0.1:5173`):**
  ```bash
  cd agent-leash/off-chain/frontend
  npm run dev
  ```
- **Host MCP `stdio` (opcional, para agentes LLM):**
  Apuntar tu cliente MCP a `node /ruta/absoluta/a/agent-leash/off-chain/dist/mcp/index.js` con `AGENT_LEASH_API_URL=http://127.0.0.1:3001/api`.
