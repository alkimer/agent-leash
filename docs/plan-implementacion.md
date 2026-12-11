# Plan de Implementación Progresivo — Agent-Leash MVP

**Plazo de cierre:** 13/12/2026 · 15:00 ART (18:00 UTC)  
**Fuente de diseño:** `../documentacion/idea/Agent-Leash_MVP_Diseno.md` (v1.1)  
**Regla base:** Cada módulo trabaja sobre su propia carpeta y rama leyendo su `CLAUDE.md` local y [`AGENTS.md`](../../AGENTS.md). Ningún componente importa código interno de otro; todo se compone vía `blueprint/plutus.json`, `off-chain/src/shared/` y `.env`.

---

## Visión general por puertas (Gates)

```mermaid
flowchart LR
  G0["G0: Setup & Freeze (0–3 h)"] --> G1["G1: Vertical Slice (3–12 h)"]
  G1 --> G2["G2: Protocolo Completo (12–26 h)"]
  G1 -. "Spike paralelo (2–3 h)" .-> G1x["G1x: Compatibilidad x402"]
  G2 --> G3["G3: Aplicación Integrada (26–40 h)"]
  G3 --> G4["G4: Demo Pública Preprod (40–54 h)"]
  G1x -. "Si GO" .-> G3
```

---

## Fase 0 — `G0`: Setup, contratos base y entorno (0–3 h)

**Objetivo:** Tener el scaffold verde, el ABI conceptual y los tipos compartidos congelados para desbloquear el trabajo en paralelo.

| Módulo | Tareas concretas | Criterio de salida |
|---|---|---|
| **C10** (`devnet/`, `Justfile`, `.github/`) | Verificar `just build` y `just test` del scaffold; levantar Yaci DevKit (`just -f devnet/Justfile dev`); activar cuenta **Demeter** (`demeter.run`, plan Flexible hackathon) y fondear wallet owner/sponsor en `preprod` con faucet. | DevNet local operativa; credenciales `preprod` probadas fuera de Git; `docs/toolchain/` con versiones fijadas. |
| **C00** (`off-chain/src/shared/`, `config/`) | Definir tipos TS, esquemas Zod (`Policy`, `RootRequest`, `DelegateRequest`, `PayRequest`, `PurchaseRequest`, `MissionView`, `Operation`, `ApiError`, `Result<T>`), interfaz `ChainPort` y manifiestos `config/devnet.json` / `config/preprod.json`. | Schemas congelados; `C03`–`C08` pueden compilar contra `shared/` y mocks. |
| **C01** (`on-chain/`) | Importar `contracts_library/authorization` (ContractsLibrary) y verificar compilación con `aiken check`; definir `MissionDatum` (15 campos) y esqueletos de redeemers (`Spend` y `Mint`). | Import real compilando en Aiken; ABI provisional publicado. |
| **C09** (`off-chain/src/cli/`) | Definir fixtures deterministas (owner, sponsor, agentes A–E, proveedores V/V2, atacante X) y casos positivos/negativos base. | Fixtures compartidos listos para `C01` y `C02`. |

**Si falla G0:** No avanzar a features extra ni x402 hasta tener Yaci DevKit, `just build` y `C00` verdes.

---

## Fase 1 — `G1`: Vertical Slice en DevNet real (3–12 h)

**Objetivo:** Primera transacción real de punta a punta (`CreateRoot`, `Pay` y `Close`) validada por el contrato Aiken real en Yaci DevNet.

| Módulo | Tareas concretas | Criterio de salida |
|---|---|---|
| **C01** (`on-chain/`) | Implementar `CreateRoot`, `Pay` y `Close` (regla de un solo input de misión, conservación de ADA, retorno al owner, burn en cierre); generar `blueprint/plutus.json` y golden vectors en `docs/abi/`. | `aiken check` verde; ABI congelado. |
| **C02** (`off-chain/src/chain/`) | Implementar `codec.ts` (desde `blueprint/plutus.json`), `provider.ts` (`ChainPort` para Yaci DevNet y Demeter `preprod`), `discovery.ts`, `builder.ts` (`CreateRoot`/`Pay`/`Close`) y `signer.ts` (firma parcial CIP-30 + sponsor). | `CreateRoot`, `Pay` y `Close` confirmados en Yaci DevNet con `C01` real y body hash verificado. |
| **C03** (`off-chain/src/storage/`) | Crear esquema SQLite (`better-sqlite3`), persistencia de `Operation` con idempotencia (`operationId`) y proyección básica de `MissionView` (inicialmente testeable con `ChainPort` mock). | Tests unitarios de DB e idempotencia verdes. |
| **C04** (`off-chain/src/api/`) | Levantar Express (`127.0.0.1:3001`), `/health`, endpoints de `CreateRoot`/`Close` (prepare + submit witness) y `Pay` con validación Zod. | Endpoints respondiendo contra `C02`/`C03` o mocks mientras cierra G1. |

**Si falla G1:** Corregir encoding CIP-57, orden de datum o firma parcial CIP-30 antes de abrir delegación ni x402.

---

## Fase 1b — `G1x`: Spike de compatibilidad x402 (en paralelo tras G1, máx. 2–3 h)

**Objetivo:** Decidir **GO / NO-GO** para la demo comercial P1 (`C05` + `C08`).

| Módulo | Tareas concretas | Criterio de salida |
|---|---|---|
| **C08** (`off-chain/provider/`) | Levantar mock externo Express (`127.0.0.1:3002`) basado en template `@x402/express` con `GET /health` y `GET /hello?name=Ada` (`5000000` lovelace). | Respuesta `402` estándar con requisitos `exact` en `cardano:preprod`. |
| **C05** (`off-chain/src/services/`) | Probar con `@x402/core` + `@x402/cardano` y el Facilitator x402 oficial si acepta una tx gastando un **script input** de misión (con redeemer y collateral de sponsor). | **GO:** settlement real confirmado en `preprod`. **NO-GO:** desactivar `X402_ENABLED=false` y marcar F13 como N/A sin bloquear P0. |

---

## Fase 2 — `G2`: Protocolo completo y seguridad adversarial (12–26 h)

**Objetivo:** Completar delegación recursiva atómica y demostrar que los invariantes de seguridad (`INV-01..06`) rechazan ataques on-chain.

| Módulo | Tareas concretas | Criterio de salida |
|---|---|---|
| **C01** (`on-chain/`) | Implementar `Delegate` / `MintChildren` (1–4 hijos, raíz/hijo/nieto, suma exacta, narrowing estricto de `max_payment`, `recipients`, `expiry_ms`, `max_depth`). | Tests positivos y negativos en `aiken check` cubriendo `INV-01..06`. |
| **C02** (`off-chain/src/chain/`) | Implementar `Delegate` en `builder.ts`, `settlement.ts` (reconciliación ante `UNKNOWN`) y soporte completo de `Demeter` en `provider.ts`. | Delegación multihijo y nieto confirmadas en Yaci DevNet. |
| **C09** (`off-chain/src/cli/`) | Implementar mutadores de seguridad (firma ausente/errónea, exceso de cap, destinatario no permitido, expiry vencido, mint inválido) y pruebas en DevNet. | Evidencia reproducible de rechazo real por el validador Aiken (`just security`). |

**Si falla G2:** Reducir cotas operativas de demo si hay límites de ex-units/tx size, nunca relajar invariantes de seguridad.

---

## Fase 3 — `G3`: Aplicación integrada, concurrencia y UI (26–40 h)

**Objetivo:** Eliminar mocks de la ruta crítica P0; integrar API, almacenamiento, locks de concurrencia, exposición financiera y dashboard web.

| Módulo | Tareas concretas | Criterio de salida |
|---|---|---|
| **C03** (`off-chain/src/storage/`) | Implementar locks exclusivos de UTxO de misión e inputs/collateral de sponsor, reconciliación de estados y cálculo de exposición financiera sin doble conteo. | Sin doble gasto en 3 pagos paralelos; cálculo de riesgo verificado. |
| **C04** (`off-chain/src/api/`) | Integrar `C02` + `C03` reales (y `C05` si G1x fue GO), auth por bearer token local, endpoints completos de árbol, operaciones y exposición. | Suite de integración HTTP + SQLite verde. |
| **C07** (`off-chain/frontend/`) | Implementar SPA React/Vite (`127.0.0.1:5173`): conexión CIP-30, árbol de misiones, `CreateRoot`, `Close`, operaciones y exposición. | Tests Playwright (`just ui-test`) pasando contra API real en DevNet. |
| **C06** (`off-chain/src/mcp/`) | *(P1 si P0 estable)* Implementar servidor MCP `stdio` consumiendo `C04` con identidad de agente y `operationId`. | Test automático con cliente MCP `stdio` determinista verde. |
| **C10** (`Justfile`, `.github/`) | Configurar CI completo (build, `just test-fast`, Yaci efímero, E2E y Playwright headless). | Pipeline reproducible en checkout limpio. |

**Si falla G3:** Priorizar CLI/harness (`C09`) y UI mínima (`C07`) funcional para P0; descartar extras visuales.

---

## Fase 4 — `G4`: Demo pública en Preprod (Demeter), Benchmark y Release (40–54 h)

**Objetivo:** Validación end-to-end en `preprod` vía Demeter, benchmark de concurrencia y entrega lista antes del deadline.

| Módulo | Tareas concretas | Criterio de salida |
|---|---|---|
| **C02 / C10** | Desplegar y verificar en `preprod` usando **Demeter** (`demeter.run`): `CreateRoot` con wallet CIP-30 real, `Delegate`, `Pay`, `Close` (burn). | Hashes de tx, `policyId` y `scriptAddress` documentados en `config/preprod.json` y `README.md`. |
| **C09** (`off-chain/src/cli/`) | Ejecutar escenario demo completo y benchmark de 3 ramas concurrentes (`just benchmark`) + prueba de conflicto sobre mismo input en DevNet. | Reporte de latencias, fees, ex-units y 3 confirmaciones disjuntas. |
| **C05 / C08 / C06** *(P1)* | Si G1x fue GO: ejecutar compra real `402` contra `C08` en `preprod` (`PP-06`) y demo reproducible de agente MCP. Si NO-GO: desactivar flags y documentar N/A. | Evidencia real registrada o N/A explícito. |
| **C10 (Release)** | Verificar `.env.example` sin secretos, `just build && just test` en checkout limpio, `just frontend` contra `preprod`, README final y push antes de las 15:00 ART del 13/12/2026. | SHA final entregado en el formulario del hackathon. |

---

## Reglas de coordinación para trabajo en paralelo
1. **Un módulo por rama/worktree:** usar las ramas sugeridas (`design/interfaces`, `feat/mission-contract`, `feat/tx-engine`, `feat/storage-risk`, `feat/rest-api`, `feat/dashboard`, `feat/service-gateway`, `feat/mcp`, `feat/hello-provider`, `test/security-demo`, `infra/release`).
2. **No romper el contrato:** ningún desarrollador modifica archivos fuera de su carpeta asignada sin coordinar con `C00`/`C10`.
3. **Nunca commitear secretos:** `.env`, llaves en `data/private/`, `.sqlite` y credenciales de Demeter quedan fuera de Git.
