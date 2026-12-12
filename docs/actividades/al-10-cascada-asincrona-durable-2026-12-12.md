# Registro de actividad — Remediación AL-10: Cierre en cascada asíncrono durable, exclusividad de ejecutor y auditoría NAVIDAD-2026

**Fecha:** 12/12/2026  
**Base de partida en Git:** `f502cd6` (`main` local; cambios sin `commit` ni `push` y sin despliegue en VPS).  
**Plan seguido:** `documentacion/Agent-Leash_AL-10_Plan_Implementacion.md` y endurecimientos adicionales previos al despliegue.

---

## 1. Implementación realizada

### 1.1 Coordinador durable y exclusividad del ejecutor
- **`off-chain/src/api/cascade-coordinator.ts`:**
  - `CascadeCoordinator` impulsa cierres de abajo hacia arriba (`hojas → … → raíz`) sobre estado persistente en SQLite (`close_cascades`, `close_cascade_nodes`, `close_cascade_links`, `sponsor_consumed_inputs`), con loop de recuperación automático (`start()`, `tick()`, `stop()`), reintentos con backoff ante errores transitorios del indexador y reanudación tras reinicios.
  - Contrato **`CascadeTurnHandle`** (`ensureAlive`, `recordSigned`, `beginSubmit`) entregado a los runners (`simCloseRunner` y `realCloseRunner`) y resultado explícito **`ABORTED_TURN`** cuando el ejecutor pierde el turno antes o durante la operación.
  - Verificación estricta de turno (`assertCascadeTurn`, `renewCascadeTurn` y `expectedExecutor`) antes de mutar nodos, operaciones, credenciales o locks (`parkWaitingOrReview`, `failCascade`, `WAITING_INPUTS`, `FAILED`, `SUBMITTED`, `!evidence.proven`, `finalizeCloseNode`), garantizando que un ejecutor desplazado tras vencerse su lease nunca envíe transacciones ni realice escrituras tardías ni libere locks ajenos.
- **`off-chain/src/storage/repository.ts`:**
  - Métodos atómicos con verificación de turno activo (`hasActiveTurnSync` / `expectedExecutor`): `claimCascadeTurn`, `renewCascadeTurn` (exige `(lease_expires_at IS NULL OR lease_expires_at > ?)`), `parkCascadeTurn`, `updateCascadeNodeStep`, `recordNodeSigned`, `beginNodeSubmission`, `resetUnsentSignedNode` y `finalizeCloseNode`.
  - Preservación de estados `SIGNED` / `SUBMITTED` en `syncLinkedOperationsSync` mientras la cascada sigue en curso, y manejo limpio de `resetUnsentSignedNode` tanto para sub-operaciones de nodo como para recuperaciones sobre `cascadeId`.

### 1.2 Hash determinista y transición durable `SIGNED → SUBMITTING`
- **`off-chain/src/api/app.ts` (`submitWithJournal` y `simCloseRunner`) y `off-chain/src/api/real-engine.ts` (`signSubmitRecord` y `realCloseRunner`):**
  - Se aborta cualquier transmisión (`submitAndConfirm` / `settle`) si `deterministicTxHash` devuelve `null` o si falla la persistencia previa (`TX_SIGN_FAILED` o error de almacenamiento, sin tocar la red).
  - Transición durable obligatoria `SIGNED` (+ `txHash` e intención) → `SUBMITTING`/`SUBMITTED` antes de transmitir, con guardia exclusiva condicional (`phase = 'SIGNED' AND tx_hash = ?`) en `beginNodeSubmission`.
  - Si el hash retornado por el nodo difiere del `plannedHash` determinista, la operación queda en `UNKNOWN` bloqueando reintentos automáticos para conciliación explícita.
  - En `real-engine.ts`, lectura resiliente de tx confirmada (`readConfirmedTxResilient`), exclusión de UTxOs gastados del Sponsor detectados ante `MISSING_INPUT` antes de firmar, y clasificación uniforme de fallos de evaluación/construcción MeshJS (`classifyMeshBuildError`).

### 1.3 API REST `202`, ciclo de vida del servidor, MCP y Dashboard
- **`off-chain/src/api/app.ts`, `off-chain/src/api/access.ts`, `off-chain/src/api/server.ts`:**
  - `POST /api/missions/:id/close` soporta `{ async: true }` devolviendo **HTTP `202 Accepted`** con el UUID público de operación (`operationId`) cuando la cascada queda en progreso, además del endpoint `GET /api/close-cascades`.
  - `server.ts` inicia `coordinator.start()` + `coordinator.tick()` al levantar y drena `await coordinator.stop()` en `SIGINT`/`SIGTERM` antes de cerrar SQLite.
- **`off-chain/src/mcp/server.ts` y `off-chain/src/mcp/client.ts`:**
  - `close_mission` acepta parámetro opcional `async` y documenta el seguimiento por `get_operation` con el UUID público.
- **`off-chain/frontend/src/{types.ts,api.ts,App.tsx}`:**
  - Envío con `async: true`, persistencia no secreta del UUID de intención en `sessionStorage` (`al.close.intent:...`), panel de recuperación `active-close-cascades`, sondeo cada `2500 ms` mientras existan cascadas activas, conservación de misiones `UNKNOWN` y en cierre aun con filtro *"Solo activas"*, y bloqueo de acciones incompatibles (`Pay`, `Delegate`, `Token`, `Close`) mientras la rama está en cascada.

### 1.4 Remediación de los dos hallazgos de la revisión previa al despliegue
- **P1/A · Recuperación automática ante `404 / NOT_FOUND` del estado (`cascade-coordinator.ts`, `close-cascade.ts`, `settlement.ts`):**
  - En `Case A` (`cascade-coordinator.ts`), `NOT_FOUND` (`REJECTED` centinela en `reconcileOperation`) deja de estacionar automáticamente en `NEEDS_REVIEW`. El coordinador inspecciona el estado live del UTxO (`inspectOutputState` con `consumedByTx`), conserva `observed = 'CONFIRMED'` cuando existía evidencia previa de inclusión o consumo por `existingTxHash`, mantiene `txHash` y lock (`transferLockToNodeOp: true`) y pasa a `WAITING / VERIFYING` para seguir sondeando automáticamente.
  - `NEEDS_REVIEW` queda reservado exclusivamente para conflicto comprobado on-chain (`consumedByTx !== existingTxHash`) o escalamiento explícito tras `>= 12` intentos sin evidencia previa de inclusión.
- **P1/A · Separación de cascadas persistidas, operaciones inciertas e intentos históricos sin bloqueo (`repository.ts`, `app.ts`, `access.ts`, `App.tsx`, `api.ts`):**
  - En servidor, `SqliteMissionStore.listOperationClassification` y el endpoint `GET /api/operations/review` clasifican las operaciones no terminales fuera de `close_cascades` activas en `requiresReview` (lock en `utxo_locks`, `txHash`, `SIGNED`/`SUBMITTED` o `PAY`/`DELEGATE`/`CREATE_ROOT` en `UNKNOWN`) frente a `historicalUnsubmitted` (intentos `CLOSE` sin `txHash` ni lock).
  - En dashboard (`App.tsx`), `activeCascades` toma como fuente autoritativa `GET /api/close-cascades` más intenciones locales aún sin acuse (`pendingLocalCloses`), diferenciando lista vacía (`[]`) de error de consulta (`cascades-fetch-error`); solo ante error de consulta aplica fallback sobre `operations` sin activar nunca filas históricas `CLOSE / CREATED` sin `txHash`.
  - Las operaciones reales en `requiresReview` se muestran en el panel separado `review-operations` (protegiendo acciones sobre la misión con `mission-review-badge` y lectura por UUID) sin mostrar `Closing…` ni bloquear misiones limpias con filas históricas como `NAVIDAD-2026`.

---

## 2. Verificaciones ejecutadas después de la última edición

| Suite / Verificación | Comando | Resultado observado |
|---|---|---|
| Typecheck + blueprint | `cd off-chain && npm run typecheck` | `0` errores (`Bundled 7 validators from blueprint`). |
| Contratos Aiken | `just build-on-chain && just test-on-chain` | `5` checks en `giftcard`, `77` en `mission`, `1` en `mission/types` (`0` errores). |
| Backend off-chain (`memory`) + Dashboard | `CHAIN_MODE=memory INDEXER_URL= just test-off-chain` | Off-chain: `24 passed \| 2 skipped (26)` (`193 passed \| 3 skipped (196)` — omitidas solo suites exclusivas de devnet/integration). Frontend: `5 passed (5)` (`30 passed (30)`). |
| Frontend (`vitest` + `vite build`) | `cd off-chain/frontend && npm test && npm run build` | `5 passed (5)` (`30 passed (30)`); build Vite correcto. |
| End-to-End en **Yaci DevKit** (`T22` sync + async `202`) | `CARDANO_INIT_REQUIRE_DEVNET=1 just test-integration` | Off-chain + Yaci: **`26 passed (26)` (`195 passed (195)`, `0` omitidas)** (`utxo-state.test.ts` `15/15`, `cascade-coordinator.test.ts` `10/10`, `mission-yaci.test.ts` `1/1`). Frontend: `5 passed (5)` (`30 passed (30)`). |

### Nuevas pruebas agregadas para los puntos de endurecimiento y regresión
1. **Exclusividad de dos ejecutores con operación demorada y lease vencido (`src/api/cascade-coordinator.test.ts` — `Point 1`):**
   - `exec1` se bloquea antes de firmar hasta vencer `turnLeaseMs`; `exec2` toma el turno y cierra toda la rama (`child → root`) con exactamente `2` envíos. Al despertar, `exec1` detecta `!turn.ensureAlive()`, cualquier escritura forzada (`recordSigned`, `beginSubmit`, `updateCascadeNodeStep`, `finalizeCloseNode`) falla con rechazo/false, `exec1Submits === 0`, y `locks === []`.
   - Segundo subcaso: `exec1` transmite una vez y se bloquea antes de `finalizeCloseNode` al vencer el lease; `exec2` concilia por `Case A` sin reenviar (`totalSubmitsB === 1`) y `exec1` termina sin sobrescribir ni liberar locks ajenos.
2. **Hash determinista, transición `SIGNED → SUBMITTING` y recuperación ante interrupciones (`src/api/cascade-coordinator.test.ts` — `Point 2`):**
   - Hash inválido/incomputable (`TX_SIGN_FAILED`) y fallo simulado de escritura en `recordNodeSigned` abortan **antes** de invocar `chain.submit` (`submitSpy` `0` llamadas).
   - Interrupción simulada tras `SIGNED` (antes de `beginSubmit`, `0` envíos) recupera limpiamente creando intento `#2`; interrupción tras `SUBMITTING` (`1` envío) concilia por `Case A` sin reconstruir ni duplicar envío (`memSubmitCalls === 1`), cierra en `CONFIRMED` y deja `locks === []`.
3. **Recuperación ante `NOT_FOUND` (404) transitorio y clasificación de revisión (`src/api/cascade-coordinator.test.ts` — `Case B` parametrizado y `Revision Previa`):**
   - `Case B` ejecuta `statusLag = false` y `statusLag = true` (`transactionStatus` devolviendo `NOT_FOUND` tras inclusión previa con detalle incompleto), comprobando conservación de `reconciliation.observed === 'CONFIRMED'`, permanencia en `WAITING / VERIFYING`, inclusión en `listDueCloseCascades`, cierre con `submitCount === 1` y revocación final.
   - `Revision Previa` valida `GET /api/operations/review` separando `CLOSE/CREATED` y `CLOSE/UNKNOWN` sin hash/lock (`historicalUnsubmitted`) de `PAY/UNKNOWN` con hash (`requiresReview`), y verifica escalamiento a `NEEDS_REVIEW` cuando `getOutputState` demuestra gasto conflictivo (`consumedByTx !== existingTxHash`).
4. **Regresión frontend de filas históricas y panel separado (`off-chain/frontend/src/features/payments/closeCascade.test.tsx`):**
   - Prueba exacta del auditor (`Audit historical rows`): `CLOSE/CREATED` histórico con `/api/close-cascades` vacío deja `Close`, `Pay`, `Delegate` y `Token` habilitados sin mostrar `Closing…`.
   - Cobertura completa del criterio §2: fila histórica junto a otra rama con cascada activa, error en `/api/close-cascades` (`cascades-fetch-error`), gasto incierto real en panel separado (`review-operations` + bloqueo protector sin `Closing…`) y recarga tras completar la cascada sin reactivar `Closing…`.
5. **Recorrido asíncrono `HTTP 202` real en Yaci DevKit (`tests/e2e/mission-yaci.test.ts` — `T22`, `magic=42`):**
   - Flujo síncrono (`CreateRoot` `5bdb3009...`, `Pay(root)` `4fa74283...`, `Delegate` `37c1a957...`, `Pay(child)` `15424352...`, `Close(child)` `49d3ec22...`, `Close(root)` `ffbb48e5...`) y 2 rechazos adversariales preservados (`pay-over-child-cap` en validador Plutus V3 `mission.spend` y `child-token-closes-root` en `mesh-builder.ts`).
   - Rama asíncrona de 2 nodos (`CreateRoot(async)` `ec769bec...`, `Delegate(async)` `5c5c391e...`), `POST /close` con `{ async: true }` → **HTTP `202`**, seguimiento por UUID público (`GET /api/operations/:operationId`) hasta `CONFIRMED` (`CloseAsync(child)` `b09e76d3...`, `CloseAsync(root)` `707b12e6...`), total de fees `6110902` lovelace.
6. **Integración real de `consumed_by_tx` en `DemeterBlockfrostProvider.getOutputState` (`src/chain/provider.ts`, `src/api/cascade-coordinator.ts`, `tests/contract/utxo-state.test.ts`, `src/api/cascade-coordinator.test.ts`):**
   - `DemeterBlockfrostProvider.getOutputState` propaga `consumedByTx` normalizado a minúsculas cuando `consumed_by_tx` cumple `/^[0-9a-f]{64}$/i`, y devuelve `{ state: 'UNKNOWN', utxo }` si recibe un valor no vacío malformado.
   - `cascade-coordinator.ts` normaliza con `.toLowerCase()` la comparación entre `consumedByTx` y `existingTxHash` en `Case A` (`spentByOtherTx` / `spentByThisTx`).
   - `utxo-state.test.ts` (`15/15`) valida `consumedByTx` normalizado y rechazo de hashes malformados; `cascade-coordinator.test.ts` (`10/10`) ejercita el adaptador real `DemeterBlockfrostProvider.getOutputState` frente a JSON HTTP simulado de Blockfrost en la prueba `Revision Previa`.

---

## 3. Auditoría de solo lectura de los 8 nodos de `NAVIDAD-2026` (VPS + Cardano Preprod)

Inspección realizada exclusivamente en modo lectura (`sqlite3` con `?mode=ro` y consultas `GET` al indexador `preprod`), **sin mutar registros ni enviar transacciones ni desplegar**.

- **Árbol raíz:** `964e9f80128f314a843f10c34d06ea7884580289b4e7f38a70dcc3d89cc08e06` (`org_id = fravega`)
- **Dirección de retorno Treasury:** `addr_test1vpvwj90appsmrcdvd93nuv2nv8zt83aeufy3t5upuxw9uhszsp53y`
- **Dirección Sponsor:** `addr_test1vqephylew9geal55zgm4hxs0y0j9skxvax7ydqxx4sxu8hqwjvsdv`
- **Locks activos en `utxo_locks` / tablas de lock:** `[]` (vacío).
- **Operaciones no-`CLOSE` (`CREATE_ROOT` / `DELEGATE`):** las 3 están `CONFIRMED` (`cd5770e1...`, `c892b0ff...`, `34246653...`); **no hay gastos `PAY`/`DELEGATE` pendientes**.

### Estado individual de los 8 nodos

| Nodo | Mission ID (prefijo) | Estado SQLite | Reservado DB | UTxO en Script Preprod | Credencial | Transacción de cierre verificada on-chain |
|---|---|---|---|---|---|---|
| `NAVIDAD-2026-Microondas` | `06240f9b2291` | `CLOSED` | `0` | Ninguno (quemado) | Revocada (`14:18:56Z`) | `4ca125e1...` (`valid_contract: true`, retorno `10000000`, fee `592348`) |
| `NAVIDAD-2026-Cafetera` | `283bdc1fdb81` | `CLOSED` | `0` | Ninguno (quemado) | Revocada (`14:28:16Z`) | `f9d4bbc1...` (`valid_contract: true`, retorno `10000000`, fee `591917`) |
| `NAVIDAD-2026-Lavarropas` | `7065c6e3d78e` | `CLOSED` | `0` | Ninguno (quemado) | Revocada (`14:36:28Z`) | `3aaabbed...` (`valid_contract: true`, retorno `10000000`, fee `591917`) |
| `NAVIDAD-2026-Televisor` | `ab820ed84a6b` | `CLOSED` | `0` | Ninguno (quemado) | Revocada (`14:39:39Z`) | `b7c87316...` (`valid_contract: true`, retorno `10000000`, fee `592348`) |
| `NAVIDAD-2026-Aire-Acondicionado` | `b04cb95cbebd` | `CLOSED` | `0` | Ninguno (quemado) | Revocada (`14:39:52Z`) | `a607e34d...` (`valid_contract: true`, retorno `10000000`, fee `591917`) |
| **`NAVIDAD-2026-Heladera`** | `e4470b4c3393` | **`ACTIVE`** | `10000000` | `c892b0ff0205...#1` (`UNSPENT`) | **Activa** | Pendiente (`ab4a8f01...:cascade:e4470b4c...` en `CREATED`, `tx_hash: null`) |
| **`NAVIDAD-2026-Licuadora`** | `efef278638fe` | **`ACTIVE`** | `10000000` | `34246653f6a9...#3` (`UNSPENT`) | **Activa** | Sin operación `CLOSE` previa |
| **`NAVIDAD-2026` (raíz)** | `964e9f80128f` | **`ACTIVE`** | `80000000` | `34246653f6a9...#0` (`UNSPENT`) | **Activa** | Pendiente (`d9dde384...` `UNKNOWN`, `01d052bd...` `UNKNOWN`, `ab4a8f01...` `CREATED`; todas con `tx_hash: null`) |

### Consistencia del Sponsor e impacto operativo
- El Sponsor conserva `4` UTxOs vivos y no gastados en `preprod` por un total de **`82,138,071` lovelace** (`5,000,000`, `5,000,000`, `2,528,732` y `69,609,339` lovelace, producto del cambio limpio de `a607e34d...`). No hay UTxOs obsoletos en el wallet del Sponsor ni transacciones huérfanas con `tx_hash` sin conciliar.
- Los `5` nodos cerrados ya devolvieron `50,000,000` lovelace (`50 ADA`) al Treasury y quemaron sus tokens correctamente.
- Los `3` nodos restantes (`Heladera`, `Licuadora`, `NAVIDAD-2026` raíz) suman **`100,000,000` lovelace (`100 ADA`)** bloqueados legítimamente en el validador, sin bloqueos en `utxo_locks` y sin `tx_hash` pendientes de envío previo.
- Las `4` filas históricas de `CLOSE` sin `tx_hash` (`d9dde384...`, `01d052bd...`, `ab4a8f01...`, y `ab4a8f01...:cascade:e4470b4c...`) corresponden a intentos previos abortados antes de transmitir/firmar; `listOperationClassification` las clasifica en `historicalUnsubmitted` (nunca en `requiresReview` ni `activeCascades`), por lo que ni la API ni el dashboard bloquearán la nueva cascada AL-10.

---

## 4. Estado histórico antes de la validación de preprod
- **Despliegue temporal sin SHA (a demanda):** pendiente de autorización del usuario para validar de punta a punta antes de generar el commit candidato final.
- **Commit candidato y despliegue final con SHA:** tras validar end-to-end, versionar en commit todos los archivos modificados y nuevos (`off-chain/src/api/cascade-coordinator.ts`, `off-chain/src/api/cascade-coordinator.test.ts`, `off-chain/frontend/src/features/payments/closeCascade.test.tsx`, `off-chain/src/chain/provider.ts`, `off-chain/tests/contract/utxo-state.test.ts` y este registro) para empaquetar con `git archive $SHA` en [deploy-vps.sh](file:///mnt/Datos/Proyectos/DevEx_Hackathon_2026/agent-leash/deploy-vps.sh#L102).
- **Ejecución del cierre asíncrono controlado** sobre la raíz `964e9f80128f314a843f10c34d06ea7884580289b4e7f38a70dcc3d89cc08e06` (`3/3` nodos restantes: `Heladera`, `Licuadora`, `NAVIDAD-2026`) una vez autorizado tras el despliegue.


## 5. Resultado posterior de NAVIDAD-2026

El corte de las secciones 3 y 4 correspondía a cinco cierres de ocho. La comprobación posterior del 12/12 encontró las ocho misiones cerradas, sin reserva, con las ocho credenciales revocadas y ocho transacciones válidas. Se devolvieron 150 tADA al Treasury en el conjunto de los ocho cierres.

| Última cascada | Tx en preprod | Bloque | Retorno en tADA | Comisión en lovelace |
|---|---|---:|---:|---:|
| Heladera | [bc4be66c9f](https://preprod.cardanoscan.io/transaction/bc4be66c9f2fdd2df2cbf32252250858fd18df18f21654e2d212e3148a36a4b6) | 5521213 | 10 | 592348 |
| Licuadora | [f821e12b27](https://preprod.cardanoscan.io/transaction/f821e12b27ae07a99ac7dc21dd2cb62366ca66f64842ef0a3fe796d03179b64b) | 5521216 | 10 | 591917 |
| Raíz | [ac32d79a7a](https://preprod.cardanoscan.io/transaction/ac32d79a7ae7e2cb7b4a3a707c61a69d1b32c4d6991ae170e82b082e84acd936) | 5521217 | 80 | 591856 |

La última cascada confirmó los tres nodos restantes en aproximadamente 126 segundos. Las filas de intentos anteriores se conservan como historial. La validación P1 posterior se realizó con pruebas locales y Yaci, sin repetir operaciones en esta rama.
