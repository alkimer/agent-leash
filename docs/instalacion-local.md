# Guía de Instalación Local — Agent-Leash

Instrucciones para instalar todas las dependencias y ejecutar **Agent-Leash** en tu máquina local (probado en Linux).

> **¿Solo querés arrancarlo?** Desde la raíz del repositorio alcanza con **`just frontend`**:
> instala las dependencias de backend y frontend, genera el blueprint, valida la red y levanta
> la API y el dashboard. Las secciones 1–3 de esta guía son los requisitos previos; la 4 y la 5
> las hace ese comando por vos. Ver [README](../README.md#quick-start--one-command-rt-11).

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
WEB_HOST=127.0.0.1
WEB_PORT=5173
DB_PATH=./data/agent-leash.sqlite

X402_ENABLED=false
```

El servidor lee **`HOST` / `PORT`** (no `API_HOST` / `API_PORT`); `dev.sh` y el proxy de Vite
leen esas mismas dos claves, así que lanzador, servidor y proxy quedan alineados. `DB_PATH` es
la **única** fuente de la ubicación de la base: `db-snapshot.sh` resuelve esa misma clave, de
modo que no hay dos rutas distintas. Es relativa a la raíz del repositorio.

Para pruebas rápidas del simulador se admite `DB_PATH=:memory:`. Preprod requiere almacenamiento persistente.

`CHAIN_MODE` admite exactamente tres etiquetas: `memory` (simulador), `yaci` (DevNet local;
el código todavía acepta el alias histórico `devnet`) y `preprod`. Cualquier otro valor
**aborta el arranque**: nunca cae al simulador en silencio. `mainnet` está prohibido.

---

## 6. Herramientas opcionales (según lo que quieras probar)

| Herramienta | Para qué sirve | Cómo instalar / configurar |
|---|---|---|
| **`just`** | Ejecutar las recetas del `Justfile` raíz (`just frontend`, `just build`, `just test`, `just clean`) | `cargo install just` o `sudo apt install just` (o `brew install just`) |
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
   Esperado: `0 errors, 0 warnings`. Equivalente desde la raíz: `just build-on-chain`, que
   además deja el blueprint en `blueprint/plutus.json`. El `plutus.json` versionado es
   **reproducible**: recompilarlo da el mismo archivo (`sha256 3d417881…79799`).

2. **TypeScript, Tests unitarios/integración y CLI (`off-chain/`):**
   ```bash
   cd agent-leash/off-chain
   npm run typecheck
   npm run build
   npm test
   npx tsx src/cli/demo.ts
   ```
   Medido el 12/12/2026 sobre un clon limpio de la línea de base de la auditoría
   (`node v24.13.1`, `aiken v1.1.24+bacbeb3`): `npm run typecheck` sin errores, `demo.ts` con
   exit code `0`, y `npx vitest run` con **4 fallos / 78 aprobados / 1 omitido** sobre 21
   archivos. Los cuatro fallos son conocidos y están en remediación; no los tomes como éxito.

3. **Build del Dashboard (`off-chain/frontend/`):**
   ```bash
   cd agent-leash/off-chain/frontend
   npm run build
   ```

---

## 8. Cómo levantar la aplicación en local

**Forma recomendada — un solo comando desde la raíz:**

```bash
just frontend          # prepara todo y levanta API + dashboard
just frontend-status   # qué está corriendo y en qué red
just frontend-stop     # detiene SOLO lo que arrancó este comando
```

Puertos: `PORT=` para la API, `WEB_PORT=` para el dashboard. Si un puerto está ocupado por un
proceso ajeno, el comando **aborta e informa el PID**; no mata nada que no haya arrancado él.
Logs en `logs/api.log` y `logs/frontend.log`.

**Arranque manual (si querés los procesos por separado).** Antes hay que generar el módulo del
blueprint, que es un artefacto y no está en Git: sin él, `src/chain/codec.ts` no resuelve su
importación y el servidor termina con `ERR_MODULE_NOT_FOUND`.

```bash
cd agent-leash/off-chain && npm run bundle-blueprint     # genera src/blueprint.generated.ts

# Terminal 1 — API REST (http://127.0.0.1:3001)
cd agent-leash/off-chain && npx tsx src/api/server.ts

# Terminal 2 — Dashboard Web (http://127.0.0.1:5173)
cd agent-leash/off-chain/frontend && npm run dev
```

- **Host MCP `stdio` (opcional, para agentes LLM):** apuntar tu cliente MCP a
  `node <ruta-del-repo>/off-chain/dist/mcp/index.js` (hace falta `npm run build` antes) con
  `AGENT_LEASH_API_URL=http://127.0.0.1:3001/api`.

### Acceso de la consola local

En preprod se requieren `CHAIN_MODE=preprod`, `NETWORK=preprod`, `DEPLOYMENT_MANIFEST=./config/preprod.json`, una base persistente propia, un `INDEXER_URL` de preprod y la clave externa del proveedor. Configurá `KEY_ROOT_SECRET_FILE` con la ruta absoluta a un archivo de permisos 0600 fuera del repositorio. En una instalación nueva debe contener una clave aleatoria de 32 bytes codificada en hexadecimal. Guardá una copia independiente. Si restaurás una base, recuperá exactamente la clave original.

La consola solicita la credencial del operador ante una respuesta 401. Usá la configurada en `API_AUTH_TOKEN` o la que genera el servidor local en `data/private/preprod/admin-api-token`. La sesión se borra al recargar o pulsar Salir. El token del operador, la clave del proveedor y la de cifrado tienen funciones diferentes. La consola solo solicita el primero.
