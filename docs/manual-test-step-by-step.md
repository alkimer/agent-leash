# Guía de Validación Manual Paso a Paso — Agent-Leash MVP (Sin Agentes de IA)

Esta guía explica cómo un desarrollador humano puede validar de punta a punta el flujo completo de **Agent-Leash** en modo local (`devnet`), **sin necesidad de ejecutar ningún agente de IA**, usando únicamente:
1. Las suites automáticas (`aiken`, `vitest`, `vite build`).
2. El escenario reproducible por CLI (`src/cli/demo.ts`).
3. El Dashboard Web interactivo (`off-chain/frontend`).
4. Peticiones HTTP directas con `curl` contra la API REST (`127.0.0.1:3001`).

> **Nota de seguridad:** Todos los valores de prueba de esta guía corresponden exclusivamente al modo local `devnet` con fixtures deterministas (`TEST ONLY`). Nunca uses claves, mnemónicos ni direcciones de prueba en `preprod` o `mainnet`.

---

## Pre-requisitos

Asegúrate de contar con lo siguiente antes de comenzar:

- **Node.js 22+** (`node -v` debe mostrar `v22.x` o superior).
- **Aiken** instalado en `~/.local/bin/aiken` (verifica con `~/.local/bin/aiken --version`).
- **Dependencias instaladas** en ambos paquetes Node:
  ```bash
  # Desde la raíz del repositorio: agent-leash/
  cd off-chain && npm install
  cd frontend && npm install
  ```
- **Variables de entorno locales** (si aún no existe `.env` en `agent-leash/`):
  ```bash
  cp .env.example .env
  ```
  Con `CHAIN_MODE=devnet`, `API_HOST=127.0.0.1` y `API_PORT=3001` (valores por defecto en `.env.example`).

---

## Paso 1 — Verificación automática base

Antes de probar flujos interactivos, confirma que el validador on-chain, los tests off-chain y el build del frontend compilan y pasan sin errores:

1. **On-chain (Aiken):**
   ```bash
   cd on-chain
   ~/.local/bin/aiken check
   ~/.local/bin/aiken build
   ```
   - Resultado esperado: todos los tests unitarios de `on-chain` pasan y se genera/actualiza `on-chain/plutus.json`.

2. **Off-chain (Unit, Contract, Integration y Security):**
   ```bash
   cd ../off-chain
   npm test
   ```
   - Resultado esperado: `vitest` ejecuta las suites de contrato, storage y seguridad (`INV-01`..`INV-06`) con 100% de tests en verde.

3. **Frontend (TypeScript + Vite build):**
   ```bash
   cd frontend
   npm run build
   ```
   - Resultado esperado: `tsc -b && vite build` finaliza sin errores y genera el bundle en `off-chain/frontend/dist/`.

---

## Paso 2 — Simulación completa por CLI (1 comando)

Para ejecutar el escenario determinista completo de punta a punta desde la terminal (basado en los fixtures de `off-chain/src/cli/fixtures.ts`):

```bash
cd off-chain
npx tsx src/cli/demo.ts
```

### Qué valida paso a paso este comando:
1. **Misión Raíz (`agent-a` / Actor `A`):** Crea una misión raíz con **100 tADA** (`100000000` lovelace), tope por transacción (`maxPayment`) de **10 tADA** (`10000000` lovelace), `maxDepth: 3`, `mayDelegate: true` y whitelist `[V, V2]`.
2. **Delegación jerárquica (3 hijos + 1 nieto):**
   - **Hijo B (Rama 1):** 30 tADA, cap 10 tADA, `depth: 1`, `mayDelegate: true`, whitelist `[V, V2]`.
   - **Hijo C (Rama 2):** 25 tADA, cap 5 tADA (cap reducido), `depth: 1`, `mayDelegate: false`, whitelist `[V]`.
   - **Hijo D (Rama 3):** 20 tADA, cap 8 tADA, `depth: 1`, `mayDelegate: true`, whitelist `[V2]`.
   - **Nieto E (bajo B):** 10 tADA, cap 5 tADA, `depth: 2`, `mayDelegate: false`, whitelist `[V]`.
3. **Pagos desde hojas/ramas:** Ejecuta pagos válidos hacia destinatarios permitidos (`V` o `V2`) respetando el `maxPayment` de cada sub-misión y descontando exactamente el saldo reservado.
4. **Cálculo de Exposición Financiera:** Verifica `totalReserved`, `totalSpendable` y el desglose por agente sin doble conteo entre padre e hijos.
5. **Cierre de Misión Raíz:** El owner (`O`) cierra la misión raíz; la raíz pasa a `CLOSED` recuperando su saldo restante mientras las sub-misiones activas conservan su independencia.
6. **Invariantes Negativos (`INV-01`..`INV-06`):** Verifica que se rechazan explícitamente:
   - Firma faltante o de actor no autorizado (`INV-01`).
   - Pago por encima del `maxPayment` (`INV-02`, ej. 15 tADA cuando el cap es 10 tADA).
   - Pago a destinatario fuera de la whitelist (`INV-03`, ej. actor `X`).
   - Gasto con misión expirada (`INV-04`).
   - Minting/delegación inválida (`INV-05`) o exceso de `maxDepth` (`INV-06`).

---

## Paso 3 — Prueba manual interactiva en el Dashboard Web (sin IA)

Necesitarás **dos terminales** abiertas en `agent-leash/`:

- **Terminal 1 — Levantar la API REST:**
  ```bash
  cd off-chain
  npx tsx src/api/server.ts
  ```
  Debe quedar escuchando en `http://127.0.0.1:3001`.

- **Terminal 2 — Levantar el Frontend (Vite):**
  ```bash
  cd off-chain/frontend
  npm run dev
  ```
  Debe quedar accesible en `http://127.0.0.1:5173`.

Abre **`http://127.0.0.1:5173`** en tu navegador y sigue estos 6 pasos:

### 1. Verificar estado de red y conexión con la API
- En la barra superior (`topbar`), confirma que aparece:
  - El badge de red **`DEVNET`** (modo local).
  - El indicador en verde **`API Online`**.
  - El selector de firma en **`Local Demo Owner`** (no requiere wallet CIP-30 en modo local).
    > **[ADR-001]** El selector "CIP-30 Browser Wallet" quedará eliminado: en el modelo custodio el cliente no conecta billetera y la app firma con la Treasury gestionada del cliente ([ADR-001](adr/ADR-001-modelo-custodio.md)).

### 2. Crear una Misión Raíz
En el panel izquierdo **Create Root Mission**:
- **Agent ID:** `A`
- **Unit:** `tADA`
- **Budget (tADA):** `100`
- **Max Payment (tADA):** `10`
- **Allowed Recipients:** pega una o más direcciones `addr_test1...` válidas (bech32) separadas por coma, por ejemplo las direcciones de prueba de `V` y `V2` de `off-chain/src/cli/fixtures.ts`:
  ```text
  addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f2, addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3
  ```
- **Expiry (hours):** `24`
- **Allow hierarchical delegation (`mayDelegate`):** marcado (`true`)
- **Max Depth:** `3`
- Pulsa **Create Root Mission**.
- Verifica en **Mission Hierarchy Tree** que aparece la tarjeta `Root` (`A`) en estado `ACTIVE`, con `Spendable: 100.00 tADA` y `Per-Tx Cap: 10.00 tADA`.

### 3. Delegar submisiones jerárquicas (hijos + nieto) y probar límites
1. En la tarjeta de la misión raíz `A`, pulsa **Delegate**.
2. En el modal **Delegate Sub-Missions (1–4)** agrega 2 o 3 hijos usando **+ Add Sub-Mission** (usa los IDs registrados en el registry local: `B` con `30` tADA y cap `10` tADA, `mayDelegate` activado; y `C` con `25` tADA y cap `5` tADA, `mayDelegate` desactivado).
3. **Prueba negativa de política en el modal:** intenta poner un `Max Payment` mayor al del padre (ej. `15` tADA cuando el padre tiene `10` tADA) o un destinatario fuera de la whitelist del padre y pulsa **Confirm Delegation**. La UI debe bloquearlo con un mensaje de error (`maxPayment cannot exceed parent cap` / `not in parent whitelist`).
4. Corrige los valores dentro de los límites (y verifica que `Expiry (hrs)` queda acotado automáticamente al vencimiento del padre) y pulsa **Confirm Delegation**.
5. En el árbol **Mission Hierarchy Tree**, ubica al hijo `B` (`Child`, `Depth 1/3`) y pulsa **Delegate** para crear **1 nieto** (`E`, ej. `10` tADA, cap `5` tADA, `Depth 2/3`).

### 4. Ejecutar pagos manuales desde hijo o nieto
1. En la tarjeta del hijo (`C`) o del nieto (`E`), pulsa **Pay** (o selecciónalo en el selector **Source Mission** del panel **Direct Payment**).
2. Elige un **Allowed Recipient** de la lista desplegable.
3. Ingresa un **Amount** válido (por ejemplo `2` tADA, menor o igual al cap de la sub-misión) y pulsa **Send Direct Payment**.
4. Verifica que:
   - Aparece el banner de éxito con el estado y `txHash`.
   - El saldo **Spendable** y **Reserved** de esa sub-misión baja exactamente en `2` tADA.

### 5. Revisar Exposición Financiera y Log de Operaciones
En el panel **Financial Exposure & Operations Log**:
- Comprueba **Total Reserved**, **Total Spendable** y **Active Missions**: el total refleja la exposición real sin doble conteo entre padres e hijos.
- En **Per-Agent Exposure**, verifica el desglose por `agentId`.
- En **Recent Operations**, confirma que figuran todas las operaciones (`CREATE_ROOT`, `DELEGATE`, `PAY`) con su `paymentState` y `txHash`.

### 6. Cerrar la Misión Raíz
1. En la tarjeta `Root` (`A`), pulsa **Close**.
2. En `94a9a9b` la raíz pasa a `CLOSED` y las hijas y nietas siguen activas. Registrá este resultado como AL-10 pendiente.
3. Tras restaurar la cascada, repetir con un árbol nuevo. Con una sola solicitud, verificar primero las hojas y al final la raíz. Comprobar hash, devolución y revocación por misión. Al cerrar una rama intermedia, las demás deben seguir operativas. Ver [ADR-003 §2.2](adr/ADR-003-autocierre-de-mision.md).

---

## Paso 4 — Pruebas manuales equivalentes con `curl`

Si prefieres validar la API directamente desde la terminal (con el servidor corriendo en `http://127.0.0.1:3001`), puedes usar los siguientes comandos. Cada operación de escritura requiere un `operationId` en formato **UUID v4** único por intento.

> Si configuraste un bearer token local, añade `-H "Authorization: Bearer <TOKEN>"` a las peticiones `POST`.

### 1. Consultar salud, manifest, misiones y exposición
```bash
curl -s http://127.0.0.1:3001/api/health | jq .
curl -s http://127.0.0.1:3001/api/manifest | jq .
curl -s http://127.0.0.1:3001/api/missions | jq .
curl -s http://127.0.0.1:3001/api/exposure | jq .
curl -s http://127.0.0.1:3001/api/operations | jq .
```

### 2. Crear Misión Raíz (`POST /api/missions/root`)
```bash
# Calcula un expiryMs 24 horas en el futuro (en milisegundos)
EXPIRY_MS=$(( ($(date +%s) + 86400) * 1000 ))

curl -s -X POST http://127.0.0.1:3001/api/missions/root \
  -H "Content-Type: application/json" \
  -d "{
    \"operationId\": \"$(cat /proc/sys/kernel/random/uuid)\",
    \"ownerAddress\": \"addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000020\",
    \"agentId\": \"A\",
    \"amount\": \"100000000\",
    \"policy\": {
      \"maxPayment\": \"10000000\",
      \"recipients\": [
        \"addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f2\",
        \"addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3\"
      ],
      \"expiryMs\": ${EXPIRY_MS},
      \"mayDelegate\": true,
      \"maxDepth\": 3
    }
  }" | jq .
```
Copia el `missionId` de la misión raíz creada desde `GET /api/missions` en la variable `ROOT_ID`:
```bash
export ROOT_ID="<missionId-de-64-hex>"
```

### 3. Delegar sub-misiones (`POST /api/missions/:id/delegate`)
```bash
EXPIRY_MS=$(( ($(date +%s) + 43200) * 1000 ))

curl -s -X POST "http://127.0.0.1:3001/api/missions/${ROOT_ID}/delegate" \
  -H "Content-Type: application/json" \
  -d "{
    \"operationId\": \"$(cat /proc/sys/kernel/random/uuid)\",
    \"children\": [
      {
        \"agentId\": \"B\",
        \"amount\": \"30000000\",
        \"policy\": {
          \"maxPayment\": \"10000000\",
          \"recipients\": [
            \"addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f2\",
            \"addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3\"
          ],
          \"expiryMs\": ${EXPIRY_MS},
          \"mayDelegate\": true
        }
      },
      {
        \"agentId\": \"C\",
        \"amount\": \"25000000\",
        \"policy\": {
          \"maxPayment\": \"5000000\",
          \"recipients\": [
            \"addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f2\"
          ],
          \"expiryMs\": ${EXPIRY_MS},
          \"mayDelegate\": false
        }
      }
    ]
  }" | jq .
```

### 4. Ejecutar un pago directo (`POST /api/missions/:id/pay`)
```bash
export CHILD_ID="<missionId-del-hijo-de-64-hex>"

curl -s -X POST "http://127.0.0.1:3001/api/missions/${CHILD_ID}/pay" \
  -H "Content-Type: application/json" \
  -d "{
    \"operationId\": \"$(cat /proc/sys/kernel/random/uuid)\",
    \"recipient\": \"addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f2\",
    \"amount\": \"2000000\"
  }" | jq .
```

### 5. Cerrar la misión raíz (`POST /api/missions/:id/close`)
```bash
curl -s -X POST "http://127.0.0.1:3001/api/missions/${ROOT_ID}/close" \
  -H "Content-Type: application/json" \
  -d "{
    \"operationId\": \"$(cat /proc/sys/kernel/random/uuid)\"
  }" | jq .
```

---

## Paso 5 — Transición a `preprod` con Demeter

Cuando quieras pasar del modo local (`devnet`) a la red `preprod` usando **Demeter** (`https://demeter.run`), ajusta las siguientes variables en tu `.env` local (o `off-chain/.env.local`), **sin mezclar nunca URLs de DevNet local con credenciales de `preprod`**:

1. **Modo de red y manifest:**
   - `CHAIN_MODE=preprod`
   - `CARDANO_NETWORK=preprod`
   - `DEPLOYMENT_MANIFEST=./config/preprod.json`
2. **Endpoints y credenciales de Demeter (`preprod`):**
   - `DEMETER_API_KEY=<tu-api-key-de-demeter>`
   - Completa los endpoints correspondientes de tu proyecto en Demeter (por ejemplo `OGMIOS_URL`, `TX_SUBMIT_URL`, `DOLOS_GRPC_URL` o `CARDANO_NODE_API_URL`, según el proveedor habilitado).
   - Deja vacías las variables exclusivas de DevNet local (`INDEXER_URL`, `INDEXER_PORT`, `YACI_ADMIN_URL`).
3. **Claves y archivos locales (nunca en git):**
   - `OWNER_TOKEN_FILE`, `AGENT_KEY_DIRECTORY`, `SPONSOR_KEY_FILE` y `DB_PATH` apuntando a rutas privadas locales fuera del control de versiones.
4. **Regla de seguridad:** En `preprod`, el badge del dashboard cambiará a **`PREPROD`** y **no** se deben ejecutar los tests destructivos/negativos de `devnet`.
