# Pendientes v1 — Agent-Leash (estado al 11/12/2026)

Lo que falta después de implementar el modelo custodio (ADR-001: D1–D7) en preprod.
Referencias: [ADR-001](docs/adr/ADR-001-modelo-custodio.md) · [spec/owners.md](spec/owners.md) · [spec/mission.md](spec/mission.md)

## Estado de partida

- **Claves reales:** cuatro raíces HD separadas (Treasury, Sponsor, agentes, Distributor), guardadas en SQLite (`key_roots`).
- **Motor de transacciones:** la API firma y envía transacciones reales en preprod con `off-chain/src/api/real-engine.ts`.
- **Inventario de billeteras:** todas las billeteras reales están en la base, con su titular, Agent-Leash o un cliente (vista `custody_wallets`).
- **Fondos al día de hoy:**
  - Distributor: 1.000 tADA.
  - Billeteras del smoke (Agent-Leash): ~8.995 tADA.
  - Cliente `fravega`: creado, sin fondos ni agentes.
- **Simulado:** en preprod no se muestra nada simulado. Esos datos quedan ocultos en la base, no se borraron.

---

## 🔴 Crítico (antes de manejar valor real)

1. **Semillas en texto plano en SQLite** (mejora pendiente crucial, ADR-001 §3.1).
   - Hoy, quien copie `off-chain/data/agent-leash.sqlite` tiene todos los fondos custodiados.
   - Pasar las raíces a KMS/HSM, o como mínimo cifrarlas en reposo con una llave que no esté en la base.
   - Backup cifrado y fuera de línea de `key_roots` + `treasury_wallets` + `sponsor_wallets` + `agents` + `house_wallets`, con restauración probada en testnet.
   - Política de rotación y respuesta ante incidentes.
2. **Copias duplicadas de las semillas del smoke.** Están en `data/private/preprod/*.mnemonic` y en `key_roots`.
   - Decidir una sola fuente de verdad.
   - `smoke-preprod.ts` sigue leyendo los archivos.

## 🟠 Verificación pendiente (implementado, no probado en la cadena)

4. **Flujo completo por la API en preprod.** Ninguna operación pasó todavía por `real-engine.ts` contra la red. Los tests cubren el cableado con la cadena simulada (sin red). Recorrido a probar:
   1. crear agente de `fravega`;
   2. «Recargar cliente» (90/10 desde la Distributor);
   3. CreateRoot;
   4. Pay al destinatario del smoke;
   5. Delegate a un segundo agente;
   6. Close (los fondos vuelven a la Treasury).
5. **CLI de recuperación con la base** (`close-mission.ts --org <orgId>`). Compila, pero no se corrió contra una misión real de un cliente custodiado.
6. **Agentes vía MCP.** El servidor MCP ya acepta `AGENT_LEASH_AGENT_TOKEN`. Falta probar que un agente pague o delegue por MCP contra el motor real.
7. **La web en el navegador.** Las vistas nuevas no se revisaron en un navegador. Solo se probaron la compilación y la API:
   - inventario de wallets reales;
   - resumen del cliente;
   - recarga por total;
   - sin login.

## 🟡 Funcional (MVP)

8. **Modal de delegación.** Propone hijos con IDs `B`, `C`, `D`, `E` (agentes simulados de antes). Debería listar los agentes reales del cliente.
9. **Billeteras de Agent-Leash en la pestaña Operación.** Hoy solo se ven en Debug · Wallets. Evaluar una opción "Agent-Leash" en el selector ORG.
10. **Reconciliación con la cadena.**
    - Si una operación queda `UNKNOWN` (timeout ambiguo), no hay un proceso que la resuelva después.
    - Una misión gastada fuera de la API (por ejemplo, cerrada con el CLI) sigue `ACTIVE` en la base. Hace falta un job que relea el script address y actualice las misiones.
11. **Misiones vencidas.** No se cierran solas; el dinero queda bloqueado hasta un Close manual.
12. **x402 / purchase.** Deshabilitado en preprod: el motor real no lo implementa.
13. **Close soberano.** No se soporta. Solo existe el Close pagado por el Sponsor, y se quitó el botón.
14. **Recargas.** Si al Sponsor le tocan menos de 8 tADA, recibe un solo UTxO y no alcanza para fee + collateral (necesita ≥ 5 tADA de collateral + otro UTxO). Definir un mínimo de recarga o un mínimo para el Sponsor.
15. **Precio de las recargas.** El cálculo en USD sigue simulado en la API (`topup_sim_usd_cents_per_ada`, `topup_markup_bps`). No hay cobro real ni facturación.
16. **Retiro de fondos del cliente (D8).** Fuera del MVP por decisión del 11/12/2026.

## 🟡 Seguridad / acceso

17. **La web sin login solo funciona con el proxy de Vite** (`./dev.sh`), que agrega el token admin del lado del servidor. Si el frontend se publica compilado, hace falta un proxy equivalente y autenticación real.
18. **Token admin** autogenerado en `data/private/preprod/admin-api-token`. Sin rotación ni vencimiento.
19. **Tokens de owner y agente** sin vencimiento. Solo existe rotación manual.

## 🟣 Despliegue (VPS)

- **Web pública abierta con acceso admin** (`agentleash.neurentia.tech`, decisión del 11/12/2026): cualquiera con la URL puede mover los tADA. Ver `docs/deploy-vps.md`.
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

25. **`docs/instalacion-local.md`.** Usa `API_PORT` / `API_HOST`, pero el server lee `PORT` / `HOST`.
26. **Guías desactualizadas.** `docs/guia-preprod-paso-a-paso.md` y `docs/manual-test-step-by-step.md` todavía describen la wallet CIP-30 y los owners simulados.
27. **Documento en Claude Docs** "Agent-Leash — Owners, wallets y credenciales (ADR-001 Fase 1)". Describe la Fase 1 (claves simuladas); actualizarlo con claves reales, motor real, inventario y Distributor. Queda pendiente la copia en markdown dentro de `docs/`.
28. **Handoff.** Actualizar `docs/estados/` con este estado.
