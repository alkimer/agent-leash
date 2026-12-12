# Pendientes v1 — Agent-Leash (estado al 11/12/2026, revisado el 12/12/2026)

Lo que falta después de implementar el modelo custodio (ADR-001: D1–D7) en preprod.
Referencias: [ADR-001](docs/adr/ADR-001-modelo-custodio.md) ·
[ADR-002](docs/adr/ADR-002-tokens-por-mision.md) ·
[ADR-003](docs/adr/ADR-003-autocierre-de-mision.md) ·
[spec/clients.md](spec/clients.md) · [spec/mission.md](spec/mission.md)

> **Nota del 12/12/2026.** El token de misión autoriza a seleccionar su propia misión. El servicio procesa sus descendientes primero y luego el objetivo. Cada transacción cierra un nodo y devuelve el remanente a la dirección del datum. Consultar ADR-003 y la [verificación del candidato](docs/actividades/verificacion-p1-2026-12-12.md).

## Estado de partida

- **Claves reales:** cuatro raíces HD separadas (Treasury, Sponsor, agentes, Distributor), guardadas en SQLite (`key_roots`).
- **Motor de transacciones:** la API firma y envía transacciones reales en preprod con `off-chain/src/api/real-engine.ts`.
- **Inventario de billeteras:** todas las billeteras reales están en la base, con su titular, Agent-Leash o un cliente (vista `custody_wallets`).
- **Inventario histórico del 11/12, anterior a las pruebas de preprod**
  - Distributor: 1.000 tADA.
  - Billeteras del smoke (Agent-Leash): ~8.995 tADA.
  - Cliente `fravega`: creado, sin fondos ni agentes.
- **Simulado:** en preprod no se muestra nada simulado. Esos datos quedan ocultos en la base, no se borraron.

---

## 🔴 Crítico (antes de manejar valor real)

1. **Custodia de raíces** (ADR-001 §3.1). En preprod se cifran con una clave externa.
   - Pasar las raíces a KMS/HSM.
   - Backup cifrado y fuera de línea de `key_roots` + `treasury_wallets` + `sponsor_wallets` + `agents` + `house_wallets`, con restauración probada en testnet.
   - Política de rotación y respuesta ante incidentes.
2. **Copias duplicadas de las semillas del smoke.** Están en `data/private/preprod/*.mnemonic` y en `key_roots`.
   - Decidir una sola fuente de verdad.
   - `smoke-preprod.ts` sigue leyendo los archivos.

## 🟠 Verificación de operación y cobertura

4. **Flujo de la API.** El coordinador de cierres funcionó en preprod. La evidencia de NAVIDAD-2026 está en [la bitácora](docs/actividades/al-10-cascada-asincrona-durable-2026-12-12.md). Verificar cada candidato con T22 y registrar por separado las pruebas de interfaz y MCP.
5. **CLI de recuperación con la base** (`close-mission.ts --org <orgId>`). Compila, pero no se corrió contra una misión real de un cliente custodiado.
6. **Agentes vía MCP.** El servidor MCP ya acepta `AGENT_LEASH_AGENT_TOKEN`. Falta probar que un agente pague o delegue por MCP contra el motor real.
7. **Navegador.** Se verificaron con jsdom el acceso local, el cambio de cliente y la recuperación de órdenes. Queda el ensayo de la sesión del evaluador en un navegador contra el despliegue definitivo.

## 🟡 Funcional (MVP)

8. **Modal de delegación.** Propone hijos con IDs `B`, `C`, `D`, `E` (agentes simulados de antes). Debería listar los agentes reales del cliente.
9. **Billeteras de Agent-Leash en la pestaña Operación.** Hoy solo se ven en Debug · Wallets. Evaluar una opción "Agent-Leash" en el selector ORG.
10. **Reconciliación con la cadena.**
    - Los cierres persistidos se reanudan automáticamente. Para una orden de creación, pago o delegación incierta, consultar y conciliar su UUID antes de emitir otra orden.
    - Una misión gastada fuera de la API (por ejemplo, cerrada con el CLI) sigue `ACTIVE` en la base. Hace falta un job que relea el script address y actualice las misiones.
11. **Misiones vencidas.** No se cierran solas; el dinero queda bloqueado hasta un Close manual.
12. **x402 / purchase — NO OPERATIVO (AL-22).** `purchase` devuelve `X402_DISABLED` con la
    bandera en cualquiera de sus dos valores, porque no hay facilitador verificado, y el motor
    real no lo implementa. Para esta entrega la herramienta queda **oculta/deshabilitada** y no
    se anuncia como capacidad. No se afirma integración x402 en README, UI ni pitch. El
    catálogo de proveedores (`api/providers.ts`) y el servicio hermano `test-services`
    **no equivalen a un marketplace**: son un registro y seis endpoints GET de prueba. El PAY
    directo con metadata es un mecanismo distinto de una compra 402 con entrega idempotente.
    Completar el spike con un facilitador antes de implementar otro rail.
13. **Close soberano.** No se soporta. Solo existe el Close pagado por el Sponsor, y se quitó el botón.
14. **Recargas.** Si al Sponsor le tocan menos de 8 tADA, recibe un solo UTxO y no alcanza para fee + collateral (necesita ≥ 5 tADA de collateral + otro UTxO). Definir un mínimo de recarga o un mínimo para el Sponsor.
15. **Precio de las recargas.** El cálculo en USD sigue simulado en la API (`topup_sim_usd_cents_per_ada`, `topup_markup_bps`). No hay cobro real ni facturación.
16. **Retiro de fondos del cliente (D8).** Fuera del MVP por decisión del 11/12/2026.

## 🟡 Seguridad / acceso

17. **Acceso del operador.** El panel local solicita la credencial ante un 401 y la mantiene en memoria. Revisar por separado el proxy alojado.
18. **Token admin** autogenerado en `data/private/preprod/admin-api-token`. Sin rotación ni vencimiento.
19. **Tokens de owner y agente** sin vencimiento. Solo existe rotación manual.

## 🟣 Despliegue (VPS)

- **Acceso de la consola alojada.** Verificar la configuración efectiva del proxy antes de difundir la URL. Los cambios del cliente local no modifican Nginx.
- **MCP remoto en conectores de claude.ai:** necesita OAuth; hoy solo funciona con clientes que envían el header (Claude Code, SDK).
- **Hooks de certbot de `haproxy`** en el VPS fallan (haproxy no instalado), heredados del servidor; revisar con el proyecto `medios`.
- **Dos instancias con las mismas semillas** (Mac y VPS): operar solo desde el VPS.

## 🔵 Datos e infraestructura

20. **Datos simulados en la base de preprod** (ocultos, no borrados). Opcional: limpiarlos o archivarlos.
    - orgs `org-a`, `org-b`, `demo-debug`;
    - la misión falsa "A" (100 tADA) y su operación;
    - los sponsors simulados.
21. **Modo `devnet` (Yaci).** El motor real solo se activa con `CHAIN_MODE=preprod`; con `devnet` la API usa la cadena en memoria. Conectar el motor real a Yaci permitiría tests de integración sin gastar tADA de preprod.
22. **Test de integración de Yaci.** Falla con el `.env` actual porque `INDEXER_URL` apunta a Demeter. La condición para saltearlo debería mirar otra cosa. Hoy se corre con `INDEXER_URL= npm test`.
23. **`.env` con claves duplicadas** (`CHAIN_MODE`, `CARDANO_NETWORK`, `INDEXER_URL`, `DEMETER_API_KEY`, `DEPLOYMENT_MANIFEST` aparecen dos veces).
24. **`npm audit`:** 12 vulnerabilidades sin revisar en `off-chain/`.

## 📄 Documentación

25. ~~**`docs/instalacion-local.md` usa `API_PORT` / `API_HOST`.**~~ **Resuelto (12/12/2026).**
    La guía usa `HOST` / `PORT`, las mismas claves que leen el servidor, `dev.sh` y el proxy de
    Vite. `.env.example` las documenta y conserva `API_HOST` / `API_PORT` solo como alias
    histórico que `dev.sh` acepta con aviso.
26. **Guías desactualizadas.** `docs/guia-preprod-paso-a-paso.md` y `docs/manual-test-step-by-step.md` todavía describen la wallet CIP-30 y los owners simulados.
27. **Documento en Claude Docs** "Agent-Leash — Owners, wallets y credenciales (ADR-001 Fase 1)". Describe la Fase 1 (claves simuladas); actualizarlo con claves reales, motor real, inventario y Distributor. Queda pendiente la copia en markdown dentro de `docs/`.
28. **Handoff.** Actualizar `docs/estados/` con este estado.
