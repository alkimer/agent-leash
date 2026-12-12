# Agent-Leash — Estado del Proyecto y Handoff Técnico

> ### 📌 DOCUMENTO HISTÓRICO — corte del 11/12/2026
>
> Se conserva como registro del estado de ese día. **No es la guía vigente** y parte de su
> contenido quedó superado el 12/12/2026:
>
> - El arranque local es **`just frontend`** desde la raíz (ver [README](../../README.md) y
>   [`docs/instalacion-local.md`](../instalacion-local.md)); los comandos manuales de la §4
>   fallan en un clon limpio porque falta el módulo generado del blueprint (hallazgo AL-33).
> - La política de cierre vigente es la de [ADR-003](../adr/ADR-003-autocierre-de-mision.md):
>   autocierre permitido y cascada automática pendiente de restaurar en el servicio (AL-10).
> - El acceso anónimo con privilegios de administrador **se retiró** (hallazgo AL-01); ver
>   [`docs/deploy-vps.md`](../deploy-vps.md#acceso-autenticado).
> - Las decisiones sobre wallet CIP-30 que menciona son anteriores al modelo custodio
>   ([ADR-001](../adr/ADR-001-modelo-custodio.md)).

**Fecha de corte:** 11/12/2026  
**Deadline del hackathon:** 13/12/2026 · 15:00 ART (18:00 UTC)  
**Repositorio:** raíz del repositorio `agent-leash` (las rutas de este documento son relativas a ella)  
**Especificaciones fuente:**
- Diseño maestro MVP: `../documentacion/idea/Agent-Leash_MVP_Diseno.md`
- Plan progresivo: `docs/plan-implementacion.md`
- Wallets individuales & recargas: `docs/Agent-Leash_Wallets_Individuales_y_Recargas.md`
- Metadata descriptiva & auditoría CIP-20: `docs/Agent-Leash_Metadata_y_Auditoria.md`
- Guía de prueba manual (sin IA): `docs/manual-test-step-by-step.md`

---

## 1. Arquitectura actual

```mermaid
flowchart TD
  U["Owner: browser wallet CIP-30 / Demo"] --> UI["C07 Frontend React (:5173)"]
  A["LLM / Cliente MCP"] --> M["C06 MCP stdio"]

  subgraph Core["Agent-Leash (Producto)"]
    UI --> API["C04 API Express (:3001)"]
    M --> API
    CLI["C09 CLI / Harness (demo.ts)"] --> API
    API --> DB[("C03 SQLite: estado operativo, locks, wallets, config")]
    API --> GW["C05 Service Gateway x402 (Pendiente)"]
    API --> TX["C02 Transaction Engine + HD Sponsor"]
    GW --> TX
  end

  subgraph Demo["Externo / Demo P1 (Pendiente)"]
    P["C08 Hello Provider: Express (mock)"]
    FAC["Facilitator x402 oficial"]
  end

  subgraph Chain["Red Cardano"]
    CH["Cardano provider: InMemory / Yaci DevNet / Demeter preprod"]
    SC["C01 Aiken: mission.ak (mint + spend)"]
    CH --> SC
  end

  GW -. "x402" .-> P
  TX --> CH
  P --> CH
  P --> FAC
  FAC --> CH
```

---

## 2. Estado por módulo (`C00`–`C10`)

| Módulo | Estado | Archivos principales | Notas clave |
|---|---|---|---|
| **C00** `off-chain/src/shared/` & `config/` | **Completo (P0)** | `types.ts`, `schemas.ts`, `ports.ts`, `errors.ts`, `config/{devnet,preprod}.json` | Tipos Zod estrictos (`BigInt` lovelace, `OperationDetails` por bytes UTF-8, `ClientWalletsView`, `TopUpRecord`, `FeeRecord`, bloqueo de `mainnet`). |
| **C01** `on-chain/` & `blueprint/` | **Completo (P0)** | `validators/mission.ak`, `lib/mission/{types,identity,policy,accounting}.ak`, `blueprint/plutus.json` | Plutus V3 + `contracts-library-aiken v0.2.0`. Soporta `CreateRoot`, `Pay`, `Delegate`/`MintChildren` (1–4 hijos, conservación exacta, narrowing) y `Close`/`BurnMission`. |
| **C02** `off-chain/src/chain/` | **Simulador completo; red real pendiente** | `provider.ts`, `builder.ts`, `signer.ts`, `sponsor-hd.ts`, `cip20.ts`, `codec.ts`, `settlement.ts` | `InMemoryChainProvider` + `HdSponsorManager` (CIP-1852) + `buildTopUpTx` + `Close` (`sponsored` y `sovereign`) + CIP-20 `674`. Falta cablear `MeshTxBuilder` (`@meshsdk/core`) real para Yaci/Demeter. |
| **C03** `off-chain/src/storage/` | **Completo (P0)** | `schema.ts`, `repository.ts`, `locks.ts`, `exposure.ts` | SQLite WAL (`better-sqlite3`). Tablas: `missions`, `operations`, `utxo_locks`, `organizations`, `owner_wallets`, `sponsor_wallets`, `topups`, `fee_records`, `runtime_config`, `agents`. **Sin saldos virtuales editables.** |
| **C04** `off-chain/src/api/` | **Completo (P0 + Wallets + Metadata)** | `app.ts`, `server.ts`, `index.ts` | Express `:3001`. Endpoints de misiones, `/api/owner/{wallets,wallets/link,sponsor/ensure,fees,topups}`, `/api/admin/test-topups`, `/api/config` (`GET`/`PATCH`), `/api/agents` (`GET`/`POST`). Rehidrata misiones `ACTIVE` y agentes al arrancar en `mode=memory`. |
| **C05** `off-chain/src/services/` | **Pendiente (P1 / G1x)** | `CLAUDE.md` | Falta cliente `@x402/core` + `@x402/cardano` y spike G1x. |
| **C06** `off-chain/src/mcp/` | **Completo (P1)** | `client.ts`, `server.ts`, `index.ts` | `@modelcontextprotocol/sdk v1.32.2` por `stdio`. Tools: `get_missions`, `get_mission`, `get_exposure`, `delegate_budget`, `pay` (con `details`), `get_operation`, `purchase_service` (`X402_DISABLED` mientras `X402_ENABLED=false`). |
| **C07** `off-chain/frontend/` | **Completo (P0 + Wallets + Auditoría)** | `src/App.tsx`, `src/api.ts`, `src/types.ts`, `src/utils.ts`, `src/styles.css` | React + Vite `:5173` (proxy `/api` → `:3001`). Dual wallets en vivo (`org-a`/`org-b`), Test Top-Up (simulación 20%), árbol jerárquico clicable, modal Pay, modal Delegate, Close (Sponsored y Sovereign), Payment Details (UTF-8 counter + CIP-20 preview) y modal de auditoría de operaciones. |
| **C08** `off-chain/provider/` | **Pendiente (P1 / G1x)** | `CLAUDE.md` | Falta mock externo Express (`:3002`) con `@x402/express`. |
| **C09** `off-chain/src/cli/` | **Completo (P0)** | `fixtures.ts`, `demo.ts` | Simulación end-to-end completa sin IA (`demo.ts`), checks `INV-01..06` y concurrencia/locks. |
| **C10** `devnet/`, `.github/` | **Parcial (P0)** | `.env`, `.env.example`, `docs/toolchain/toolchain.md` | Falta `.github/workflows/ci.yml`, recetas `Justfile` (`security`, `benchmark`, `smoke-preprod`), instalar `just`/`yaci-devkit` en el host y configurar cuenta Demeter `preprod`. |

---

## 3. Verificación actual (comandos ejecutados y pasando)

1. **Aiken (`on-chain/`):**
   ```bash
   ~/.local/bin/aiken check   # 24 checks, 0 errors, 0 warnings
   ~/.local/bin/aiken build   # Genera plutus.json (copiado a blueprint/plutus.json)
   ```
2. **Off-chain (`off-chain/`):**
   ```bash
   npm run typecheck          # tsc --noEmit: 0 errors
   npm run build              # Compila dist/ (incluye dist/mcp/index.js)
   npm test                   # Vitest: 15 archivos passed (63 tests passed), 1 skipped (src/contract.integration.test.ts - Yaci)
   npx tsx src/cli/demo.ts    # Simulación completa + INV-01..06 + concurrencia: exit 0
   ```
3. **Frontend (`off-chain/frontend/`):**
   ```bash
   npm run build              # tsc -b && vite build: 0 errors
   ```

---

## 4. Cómo ejecutar el entorno local ahora mismo

> Superado: usá `just frontend` desde la raíz. Lo que sigue se conserva como registro.

- **Base de datos SQLite:** `.env` apunta a `DB_PATH=./data/agent-leash.sqlite`, relativo a la raíz del repositorio (abrir en DBeaver; si se reinicia la API, usar **Disconnect → Connect** en DBeaver por el modo `WAL`).
- **Terminal 1 (API `:3001`):**
  ```bash
  cd <raíz-del-repo>/off-chain && npm run bundle-blueprint && npx tsx src/api/server.ts
  ```
- **Terminal 2 (Frontend `:5173`):**
  ```bash
  cd <raíz-del-repo>/off-chain/frontend && npm run dev
  ```
- **Configuración dinámica en caliente (`runtime_config`):**
  - `GET http://127.0.0.1:3001/api/config`
  - `PATCH http://127.0.0.1:3001/api/config` (`sim_fee_lovelace`, `sim_min_utxo_lovelace`, `topup_markup_bps`, `topup_sim_usd_cents_per_ada`, `sponsor_max_fee_lovelace`, `sponsor_low_liquidity_lovelace`, `allow_onchain_metadata`).

---

## 5. Próximos pasos recomendados para continuar

> ⚠️ **Decisión posterior a este corte — [ADR-001 Modelo custodio](../adr/ADR-001-modelo-custodio.md):** el cliente no maneja billeteras. Agent-Leash crea y custodia Treasury, Sponsor y agentes por cliente (una vez, luego se recargan). La firma CIP-30 desde el navegador deja de ser necesaria; CreateRoot/Close los firma el servidor. Ver los cambios D1–D8 del ADR, en especial **D1 (contrato: el agente no puede estar en su propia lista de destinatarios)**, que es P0 antes del smoke preprod definitivo.

1. **P0 — Cablear red Cardano real (`C02` + `C10`):**
   - Implementar el builder/submit real con `MeshTxBuilder` (`@meshsdk/core`) en `off-chain/src/chain/` para **Yaci DevNet** (`just test` / `src/contract.integration.test.ts`) y **Demeter `preprod`** (`DemeterBlockfrostProvider`).
   - ~~Probar firma parcial CIP-30 real (`wallet.signTx(txCbor, true)`) desde el navegador en `C07` para `CreateRoot` y `Close`.~~ **[ADR-001]** Reemplazado por: Treasury gestionada por cliente (`ensureTreasuryWallet`) y firma del servidor para `CreateRoot` y `Close`; llaves reales para sponsor y agentes (D2–D5).
   - Agregar un script CLI independiente de **Close soberano** (usando `blueprint/plutus.json` + provider directo, sin depender de API/DB).
2. **P1 (G1x) — x402 (`C05` + `C08`):**
   - Implementar `off-chain/provider/server.ts` (`@x402/express`, `:3002`, `GET /hello?name=Ada`) y `off-chain/src/services/` (`@x402/core`, `@x402/cardano`).
   - Ejecutar spike **GO/NO-GO** verificando si el facilitador oficial x402 acepta inputs de script Aiken con metadata CIP-20; conectar `purchase_service` en `C06` si es GO o marcar N/A si es NO-GO.
3. **C10 — CI, Playwright y Release:**
   - Instalar `just` y `yaci-devkit` en el entorno de CI/local.
   - Crear `.github/workflows/ci.yml` y tests E2E Playwright en `off-chain/tests/e2e/`.
   - Ejecutar smoke test en **Demeter `preprod`**, registrar hashes de transacciones reales en `config/preprod.json` y `README.md`, y hacer push antes del cierre (13/12/2026 · 15:00 ART).

---

## 6. Gotchas importantes para no romper nada
- **Bech32:** Las direcciones `addr_test1...` de test no pueden contener `1`, `b`, `i` ni `o` en el cuerpo de datos (el schema Zod `AddressSchema` las rechaza). Usar `encodeEnterpriseTestnetAddress(keyHash)` de `src/chain/sponsor-hd.ts`.
- **Zod v4 `.refine()`:** En `zod@^4.6.7`, `.refine()` corre aunque falle un `.regex()` previo; siempre validar formato antes de `BigInt(val)` o `Buffer.byteLength`.
- **Metadata CIP-20:** Máximo `64` bytes UTF-8 por elemento (`Buffer.byteLength`), máximo `52` bytes para `publicDescription` (por el prefijo `description:`). No filtrar campos privados (`category`, `reference`, `provider`, `invoiceId`) al ledger.
- **Secretos:** Nunca commitear `.env`, `data/*.sqlite*` ni llaves reales de Demeter/`preprod`.
