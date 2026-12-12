# Registro de actividad — Restauración del cierre automático en cascada (AL-10 / ADR-003 §2.2)

**Fecha:** 12/12/2026  
**Base de partida:** `94a9a9b` (`main` local, más los ajustes documentales locales de `AL-10` y `ADR-003 §2.2`).  
**Alcance:** Restaurar el cierre automático en cascada de misiones de abajo hacia arriba (`hojas → … → M`) en ambos motores (`app.ts` y `real-engine.ts`), MCP, frontend y pruebas (`T03`, `T10`, `T22`), conservando todas las mejoras previas de autorización, confirmación, conciliación y bloqueo de `85f95b7` / `94a9a9b`.

---

## 1. Comportamiento restaurado

- **Autorización directa (`ADR-003 §2.1`, `AL-04`):** el `TOKEN_MISSION` de una misión `M` puede solicitar el cierre únicamente de `M` (y nunca indicar directamente a su padre, hijas, hermanas ni misiones de otra organización, ni usar `mode: 'sovereign'`). `TOKEN_CLIENTE` y el administrador autenticado pueden cerrar misiones de la organización autorizada.
- **Cascada automática (`ADR-003 §2.2`, `AL-10`):** al aceptarse el cierre sobre `M`, el servicio resuelve los descendientes no cerrados de `M`, valida que todo el subárbol pertenezca a la misma organización, `rootId`, `ownerPkh`, `ownerReturnAddress` y `sponsorAddress` (cuando es patrocinado), y los procesa desde las hojas hasta `M` en transacciones separadas (restricción on-chain de una misión por transacción).
- **Retorno inmutable al Treasury (`ADR-003 §2.3`):** cada transacción devuelve el saldo íntegro de esa misión al `owner_return_address` fijado en el datum.
- **Evidencia y recuperación ante fallos parciales (`ADR-003 §2.4`, `AL-10`):**
  - Ningún nodo pasa a `CLOSED` ni se revoca su `TOKEN_MISSION` sin confirmación y evidencia positiva de quema del token y retorno completo (`verifyCloseSettled`).
  - La ausencia de datos en cadena (`UNKNOWN`) o un gasto externo detectado (`SPENT`) detienen la cascada sin cerrar el nodo ni sus ancestros y sin revocar credenciales.
  - Si existe una operación `CLOSE` previa en estado incierto con `txHash`, se concilia antes de construir o enviar una nueva transacción.
  - Se bloquean operaciones concurrentes sobre toda la rama durante el cierre (`acquireBranchLocks` + verificación de `PAY`/`DELEGATE` en curso).
  - Un cierre externo aislado (por ejemplo mediante `cli/close-mission.ts`) exige conciliación individual vía `POST /api/missions/:id/reconcile` (verifica `txHash`, quema y retorno solo para ese nodo) antes de reanudar la cascada sobre sus ancestros.

---

## 2. Cambios realizados por archivo

| Archivo | Cambio realizado |
|---|---|
| `off-chain/src/shared/types.ts` | Agregados `CascadeNodeStatus`, `CascadeNodeProgress`, `CascadeProgress` y campo opcional `cascade` en `OperationResult`. |
| `off-chain/src/storage/repository.ts` | Acotada la recursión de `listActiveDescendants` (`lvl < 16`), agregado `DISTINCT` y deduplicación en JS excluyendo el propio `missionId`. |
| `off-chain/src/api/close-cascade.ts` *(nuevo)* | Módulo compartido para ambos motores: `verifyCloseSettled`, `inspectOutputState`, `resolveAndValidateCascadeBranch`, `hasPendingChildInBranch`, `findBranchInFlightSpend`, `findPendingCloseOperation`, `cascadeNodeOperationId`, `initCascadeNodes`, `buildCascadeProgress`, `acquireBranchLocks`. |
| `off-chain/src/api/access.ts` | Actualizado el comentario de `POST /missions/:id/close` según `ADR-003 §2.2` y registradas `POST /missions/:id/reconcile` y `POST /operations/:operationId/reconcile` para el rol `CLIENT`. |
| `off-chain/src/api/app.ts` | Restaurada la cascada en `POST /api/missions/:id/close` usando identificadores completos `${operationId}:cascade:${desc.id}`, conciliación previa de cierres pendientes, validación de estado de UTxO, progreso por nodo en `result.cascade` y conservación de locks ante resultados `UNKNOWN`. En `POST /api/operations/:operationId/reconcile` se incorporó registro idempotente de fee en cierres y liberación de locks al resolver. Agregada `POST /api/missions/:id/reconcile` para cierres externos individuales. |
| `off-chain/src/api/real-engine.ts` | Agregado lock por misión (`mission:<id>`) en `withOperation` y restaurada la cascada de abajo hacia arriba en `POST /api/missions/:id/close` con `inspectOutputState`, verificación del datum on-chain por nodo, lectura fresca de `sponsorUtxos` por transacción, `verifyCloseSettled` con `script.policyId` y reporte de progreso parcial en `result.cascade`. |
| `off-chain/src/mcp/server.ts` y `off-chain/src/mcp/CLAUDE.md` | Actualizada la descripción de la tool `close_mission` y su documentación para reflejar la cascada automática hacia los descendientes y la restricción de objetivo directo para `TOKEN_MISSION`. |
| `off-chain/frontend/src/types.ts` y `off-chain/frontend/src/App.tsx` | Agregado `CascadeProgress` al tipo `Operation` y actualizada `handleCloseMission` para contar todos los descendientes pendientes de la rama en la confirmación previa e informar nodos cerrados/pendientes en el banner de resultado. |
| `off-chain/src/api/api.test.ts` | Restauradas las expectativas de cascada en raíz y autocierre `TOKEN_MISSION`; agregada suite `AL-10 / T10` con tres casos: pausa por salidas ocultas en el segundo cierre y reanudación sin duplicar fees/envíos, seguridad ante `UNKNOWN` en UTxO de descendiente, y cierre externo simulado de CLI detenido hasta conciliación individual vía `POST /api/missions/:id/reconcile`. |
| `off-chain/src/api/real-engine.test.ts` | Agregada prueba `AL-10` sobre el motor real verificando el orden hojas→raíz con IDs completos y la conservación de estado `ACTIVE` cuando el proveedor responde `UNKNOWN`. |
| `off-chain/tests/security/authorization.test.ts` | Actualizados los casos `T03` para exigir cascada y revocación de credenciales de padre e hija; agregada prueba de rama intermedia (`A -> B -> D` y `A -> C`) con autocierre de `B` dejando activos `A`, `C` y `Beta` y rechazando cierres directos ajenos sin llamadas al signer. |
| `off-chain/tests/integration/dual-wallets.test.ts` | Actualizados los casos 5 y 6 para validar el retorno conjunto de raíz e hija en `mode: 'sovereign'` descontando ambas comisiones, y el rechazo `409 MISSION_NOT_ACTIVE` al intentar cerrar después la hija ya cascada. |
| `off-chain/tests/integration/full-flow.test.ts` | Actualizados los casos 6 y 8 para exigir cierre en cascada de `root`, `B`, `C`, `D` y `E`, y rechazo posterior de gasto en `D`. |
| `off-chain/tests/integration/mcp.test.ts` | Actualizada la aserción posterior a `close_mission` sobre la raíz para comprobar que la hija delegada queda `CLOSED` y con saldo `'0'`. |
| `off-chain/tests/e2e/mission-yaci.test.ts` | Actualizado `T22` para ejecutar la etapa de cierre mediante una única solicitud `POST /api/missions/:id/close` contra `createApp` / `real-engine` sobre Yaci devnet, verificando `Close(child)` y `Close(root)` en dos transacciones separadas, quema de ambos tokens y retorno íntegro a `owner_return_address`, conservando los rechazos on-chain adversariales. |

---

## 3. Verificaciones ejecutadas después del último cambio

| Comprobación | Comando | Resultado observado |
|---|---|---|
| Typecheck y blueprint | `cd off-chain && npm run typecheck` | `0` errores (`Bundled 7 validators from blueprint`). |
| Contratos Aiken | `just build-on-chain && just test-on-chain` | `Summary 83 checks, 0 errors, 0 warnings` (`77` en `mission`, `5` en `giftcard`, `1` en `mission/types`). |
| Suite off-chain (`memory`) + dashboard | `CHAIN_MODE=memory INDEXER_URL= just test-off-chain` | Off-chain: `23 passed \| 2 skipped (25)` (`173 passed \| 3 skipped (176)`). Dashboard: `4 passed (4)` (`27 passed (27)`). |
| Build del frontend | `cd off-chain/frontend && npm test && npm run build` | `27 passed` y build Vite (`332.04 kB`, `36 modules transformed`). |
| Integración E2E en Yaci devnet (`T22`) | `CARDANO_INIT_REQUIRE_DEVNET=1 just test-integration` | Off-chain + Yaci: `25 passed (25)` (`175 passed (175)`, `0` omitidas). Dashboard: `4 passed (4)` (`27 passed (27)`). |

### Evidencia de `T22` en Yaci devnet (`profile=yaci`, `magic=42`)

- `CreateRoot`: `1a27aa22d6fb5103dc1c5a3dbb4df2e2e26dc3250bf2717f8f75818a129e5dae` (`fee=584983`)
- `Pay(root)`: `1c27f19f48746e3d48a4b8e0b837d7dee291a1c8cf05cad4b269ae99fffc08a1` (`fee=578234`)
- `Delegate`: `812653dc81d90c994eef0c15f09d2703fcbf99b38779b8260876a63c48296677` (`fee=719057`)
- `Pay(child)`: `c030f9d141bd32825c67bb7f0064eb5c2666a0540120381ad9192afac3b54436` (`fee=575693`)
- `Close(child)` *(cascada automática)*: `fd5ee877d4d512130fe9cf4e59a44fc96a30c65b4f2f5e33672c65053c34aaf6` (`fee=586094`)
- `Close(root)` *(cascada automática)*: `3535ae1f140cf15af70f93a9bc1e38c81948955a6aeae6d257967b4594e4d8c0` (`fee=588569`)
- Rechazos preservados: `pay-over-child-cap` (`Plutus V3 mission.spend`) y `child-token-closes-root` (balanceo/evaluación).
- Total de comisiones observadas: `3632630` lovelace.

---

## 4. Nota de entorno y estado pendiente

- Al ejecutar `just test` sin fijar `CHAIN_MODE=memory`, la fase `test-off-chain` lee `CHAIN_MODE=preprod` desde `.env` y las suites de devnet (`contract.integration.test.ts` y `mission-yaci.test.ts`) abortan por diseño para no gastar tADA en `preprod`. Por eso la compuerta de la fase en memoria debe ejecutarse con `CHAIN_MODE=memory INDEXER_URL= just test-off-chain`, y la fase de devnet con `CARDANO_INIT_REQUIRE_DEVNET=1 just test-integration`.
- Todos los cambios permanecen en el árbol de trabajo local sin `git commit` ni `git push`.
