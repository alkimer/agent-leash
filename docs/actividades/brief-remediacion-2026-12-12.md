# Brief de remediación — 12/12/2026

**SHA base:** `f0f46c949c825304ea5f94be26714f1f9a83934d` (tag local `baseline-auditoria-f0f46c9`).
**Documento rector:** `../../../documentacion/Agent-Leash_Auditoria_Integral_y_Plan_Preseleccion.md` (34 fichas AL, 23 pruebas T).
**Deadline de entrega:** 13/12/2026 15:00 ART.

## Línea de base medida (12/12 00:17 ART)

- `node v24.13.1`, `npm 11.8.0`, `aiken v1.1.24+bacbeb3`, `just 1.59.0` (instalado en `~/.local/bin`), `yaci-devkit` instalado (`~/.local/bin`), Docker 29.9.2 accesible.
- Subconjunto de regresión: **4 fallos / 21 aprobadas / 25 totales**, reproducidos exactamente como describe la auditoría:
  1. `src/api/orgs.test.ts:261` — espera 403 al cerrar con token de misión, recibe 200.
  2. `tests/integration/full-flow.test.ts:257` — espera hija `ACTIVE`, recibe `CLOSED`.
  3. `tests/integration/full-flow.test.ts:273` — espera 200 en el primer pago de D, recibe 409.
  4. `tests/integration/dual-wallets.test.ts:507` — retorno neto de B 94,5 tADA en lugar de < 80.
- Requisitos ya verificados por Coordinación: **RT-01** (scaffold 10/12 11:25 ART, posterior a la apertura 09:00), **RT-02** (repo `alkimer/agent-leash` público, creado 10/12 11:26 ART), **RT-03** (`aa94b982` con el scaffold de `cardano-init`).
- `origin/main` está en `517a5cb`; `f0f46c9` **no está publicado**. La publicación la hace Coordinación.

## Decisiones vinculantes (§9 del documento rector)

Aprobadas por el equipo el 12/12. No reabrirlas; implementarlas de forma coherente en REST, MCP, panel, CLI, tests y ADR/spec **en el mismo cambio**.

1. **Cierre.** *(Revisada el 12/12 tras aclaración del equipo — ver [ADR-003](../adr/ADR-003-autocierre-de-mision.md), que reemplaza la versión anterior de este punto.)*
   - El **autocierre es una decisión de diseño intencional, no una vulnerabilidad**: el agente debe poder finalizar su propia misión y liberar el remanente sin intervención humana.
   - Pueden cerrar la misión `M`: el **cliente propietario** de su organización, un **administrador autenticado**, y el **`TOKEN_MISSION` de `M`**. Un token de agente legado solo si `M` le está asignada. Anónimo nunca.
   - Un `TOKEN_MISSION` solo puede indicar su propia misión como objetivo directo. Denegar pedidos dirigidos a su padre, hijas, hermanas, otras raíces u organizaciones.
   - **AL-10 reabierto · P1/A.** Restaurar la cascada automática retirada por `85f95b7` en ambos motores. Al aceptar el cierre de M, el servicio procesa exclusivamente sus descendientes pendientes y luego M. La relación de descendencia la determina el servicio. Conservar el límite de una misión por transacción y las mejoras de conciliación.
   - El agente **no controla el destino de los fondos**: el remanente va al `owner_return_address` del datum. Ningún parámetro de la solicitud puede alterarlo para un `TOKEN_MISSION`.
   - La revocación posterior al cierre exige **evidencia** (quema del token y retorno de fondos), y afecta solo a esa misión. Falta de información del indexador no es prueba de cierre.
   - Probar rama intermedia, varias generaciones, interrupción y reanudación idempotente. Conservar rechazos de objetivos directos ajenos. Sustituir la expectativa de hijas activas tras el cierre por el servicio. T22 debe cubrir además una solicitud con varias transacciones.
   - **AL-04 se reclasifica**: la contradicción con ADR-002 era documental (P2, resuelta por ADR-003). Lo que sigue siendo P0 hasta demostrarse con pruebas adversariales es el **aislamiento entre misiones** y la **inmutabilidad del destino del remanente**.
2. **Administración.** Ningún usuario anónimo obtiene privilegios de escritura. El panel de administración queda detrás de autenticación independiente. No se publican tokens.
3. **Publicación de metadata.** Privado por defecto. Solo se publica con solicitud explícita **y** política habilitada, verificada **antes** de armar la transacción. Si el flujo no puede garantizar la política, se rechaza la solicitud de publicar.
4. **Red.** Tres etiquetas inequívocas y separadas: `memory`, `yaci`, `preprod`. Un valor desconocido **falla cerrado**, nunca cae a memory en silencio. Mainnet prohibido en este MVP.
5. **Concurrencia.** Ejecución serial comprobable. No se afirma paralelismo sin medición.
6. **Alcance recortado para la entrega.** Se ocultan/deshabilitan `purchase`/x402 y la consolidación de Treasury hasta que tengan prueba completa. No se añaden funciones nuevas.
7. **Refactors AL-23 y AL-27 postergados.** No reorganizar la arquitectura ahora.

## Contratos compartidos

1. **Autorización.** Una política por `(principal, organización, recurso, acción)`, deny-by-default. La denegación se resuelve **antes** de asignar cuentas, derivar claves o firmar. REST y MCP exponen las mismas capacidades.
2. **Estado de UTxO.** Distinción explícita entre salida **vigente**, **gastada** y **desconocida**. Nunca interpretar una salida histórica como viva.
3. **Estados de operación.** `CONFIRMED` es el único éxito. `UNKNOWN`/pendiente conserva `operationId`, monto, destino y hash, y **no** dispara reenvíos automáticos. Tipos compartidos en `src/shared/types.ts`.
4. **Arranque.** Una sola preparación desde cero, documentada, que funciona en un clon sin archivos ignorados ni dependencias instaladas.

## Propiedad exclusiva de archivos

Editá **solo** los archivos de tu frente. Si necesitás un cambio fuera de tu lote, pedilo a Coordinación; no lo hagas por tu cuenta.

| Frente | Archivos propios |
|---|---|
| Acceso | `off-chain/src/api/access.ts`, `off-chain/src/api/orgs.ts`, `off-chain/src/mcp/**`, `off-chain/src/api/orgs.test.ts`, `off-chain/tests/integration/mcp.test.ts`, `off-chain/tests/security/authorization.test.ts` (nuevo) |
| Ops-core | `off-chain/src/api/app.ts`, `off-chain/src/api/real-engine.ts`, `off-chain/src/api/api.test.ts`, `off-chain/src/api/real-engine.test.ts`, `off-chain/tests/integration/full-flow.test.ts`, `off-chain/tests/integration/dual-wallets.test.ts`, `off-chain/tests/integration/metadata-audit.test.ts`, `off-chain/src/shared/**` |
| Ops-infra | `off-chain/src/api/server.ts`, `off-chain/src/storage/**`, `off-chain/src/chain/custody.ts`, `off-chain/src/chain/settlement.ts`, `off-chain/src/chain/custody.test.ts`, `off-chain/src/cli/close-mission.ts`, `off-chain/src/cli/house-wallets.ts`, `off-chain/src/cli/smoke-preprod.ts`, `off-chain/src/cli/fixtures.ts` |
| Ledger | `off-chain/src/chain/provider.ts`, `mesh-builder.ts`, `mesh-codec.ts`, `codec.ts`, `builder.ts`, `signer.ts`, `sponsor-hd.ts`, `mesh-wallet.ts`, `cip20.ts`, `off-chain/config/**`, `off-chain/tests/contract/**` |
| Frontend | `off-chain/frontend/src/**`, `off-chain/frontend/package.json`, `off-chain/tests/e2e/pay-*.test.*` (nuevos) |
| Entrega | `README.md`, `Justfile` (raíz), `.env.example`, `dev.sh`, `deploy-vps.sh`, `db-snapshot.sh`, `docs/**`, `pendings-v1.md`, `AGENTS.md`, `off-chain/frontend/vite.config.ts`, `off-chain/src/cli/demo.ts` |
| E2E | `devnet/**`, `off-chain/Justfile`, `on-chain/Justfile`, `off-chain/src/contract.integration.test.ts`, `off-chain/tests/e2e/mission-*.test.*` (nuevos), `off-chain/vitest.config.*` |
| Contrato | `on-chain/validators/**`, `on-chain/lib/**`, `on-chain/aiken.toml`, `spec/**` |

`off-chain/src/shared/**` lo integra Ops-core. Otros frentes pueden **agregar** tipos/campos, releyendo el archivo antes de editar; nunca renombrar ni quitar lo que otro usa.

## Método obligatorio por tarea

1. Reproducir el defecto con un comando concreto y guardar la salida.
2. Escribir la **regresión** que falla por el defecto.
3. Aplicar el **cambio mínimo** de la ficha AL.
4. Correr primero la prueba específica, después todas las pruebas de tu lote.
5. Registrar en el informe: AL, RT, archivos, comportamiento antes/después, ID de prueba T, comando exacto, resultado, omisiones y riesgo residual.

Estados permitidos: `Verificado` (cumple la aceptación de la ficha con su regresión), `Mitigado` (función restringida o deshabilitada, tarea permanece abierta), `Bloqueado`, `Postergado`. **Nunca marcar `Verificado` sin prueba ejecutada.**

## Prohibiciones

- No hacer `git commit`, `git push`, `git reset`, `git checkout` ni `git stash`. Coordinación integra y publica.
- No tocar `.env`, `off-chain/data/**`, `credenciales/**`, ni ninguna base operativa.
- No imprimir ni registrar semillas, tokens, CBOR firmado ni cabeceras de autorización.
- No ejecutar transacciones en preprod ni gastar tADA. Las pruebas usan `memory` o Yaci.
- No reescribir historia, no ampliar alcance funcional, no romper la ABI del datum sin defecto demostrado.
- No desactivar ni relajar una prueba ajena para que pase la propia. Si una prueba ajena contradice tu cambio, reportalo.

## Comandos de referencia

```bash
export PATH="$HOME/.local/bin:$PATH"

# Regresión rápida sin indexador
cd off-chain && CHAIN_MODE=memory INDEXER_URL= npx vitest run <tus-archivos> --reporter=basic

# Typecheck
cd off-chain && npm run typecheck
cd off-chain/frontend && npm run build

# Suite completa (la corre Coordinación en los puntos de integración)
INDEXER_URL= CARDANO_INIT_REQUIRE_DEVNET=1 just test
```
