# C07 — Dashboard Web (React/Vite)

> Hereda las reglas de [`AGENTS.md`](../../AGENTS.md). SPA en `127.0.0.1:5173` con proxy `/api` hacia `C04`.

## Responsabilidad y alcance (P0)
- **Propiedad:** `off-chain/frontend/` (React, Vite, CSS simple; sin wallets en el navegador).
- **Flujo por defecto (Demo / Client Portal):**
  1. Pantalla inicial de selección de cliente (`client-gate`, sin mostrar conteo de misiones activas antes de autenticarse) con contraseña de prueba `1234` (solo para la demo de UI; la autenticación real contra la API sigue usando credencial Bearer cuando corresponde).
  2. Vista **Client Portal** (`Simple View` / `Advanced Mode`): resumen patrimonial sin doble conteo, `TOKEN_CLIENTE` (prefijo o token completo tras emitir/rotar con `Copy` / `Rotate`), `Treasury Wallet` y `Sponsor Wallet`, árbol jerárquico de `Root Mission` / `Sub-Mission` con `Spendable` + `Refundable deposit (min-UTxO)` y `TOKEN_MISSION` + botón `Copy` (e `Issue & Copy Token`), creación de misiones (`New Mission` con `Max Depth`), historial de recargas en `Movements` con detalle por destino/misión y cierre (`Close`). No expone botones manuales de `Pay` ni `Delegate` porque los ejecutan los agentes vía `TOKEN_MISSION`, ni `Top-Up`: recargar es una acción del operador (`POST /api/admin/test-topups`, solo admin, fondos del Distributor) y el botón solo aparece en modo Debug / Operador.
  3. **Modo Debug / Operador:** el ícono de debug en la barra superior (`debug-mode-toggle`) habilita las pestañas completas (`Client Portal`, `Operación`, `Clients`, `Vendors`, `Debug · Client Wallets` —acotado únicamente al cliente seleccionado y sin sección de entrega—, y `Agent-Leash Wallets` con el Distributor destacado arriba e historial de transacciones de wallets propias vía `GET /api/admin/house-wallets/transactions`) además de los controles técnicos (selector de cliente, `Auto-sync`, pagos manuales, delegación manual y exposición detallada).
- **Pantallas mínimas de operador (`Operación`):**
  1. Vista del cliente (ADR-001 D6): ADA disponibles, asignado por agente, comisiones, recargas; árbol de misiones (raíz/hijos/nietos, saldos, expiración, estado).
  2. Formulario `CreateRoot`, `Pay`, `Delegate` y botón `Close`: los firma la API con claves custodiadas; el navegador no firma ni conecta wallets (CIP-30 eliminado).
  3. Panel de operaciones, exposición financiera y evidencias (`txHash`, enlaces/confirmación).

## Reglas de seguridad y entorno
- Variables `VITE_*` son públicas: nunca incluir secretos, keys de Demeter ni tokens privados.
- El proxy de Vite (`vite.config.ts`) no inyecta credenciales admin (AL-01). Cuando la API responde `401`, la web solicita la credencial de operador y la conserva únicamente en memoria hasta recargar o salir (`setSessionToken`).

## Fronteras (trabajo en paralelo)
- Comunicarse únicamente con `C04` vía HTTP (`/api/...`); no construir transacciones ni leer SQLite desde el frontend.

- **Nombre en la UI y código:** se usa **Clients / cliente** (`client`) en UI, API y docs (ADR-002). Solo los campos del datum on-chain (`owner_pkh`, `owner_return_address`) conservan su nombre por estabilidad del blueprint.
- **Tokens por misión (ADR-002):** `CreateRoot` pide **Nombre de la misión** (sin selector de agente) y muestra el `TOKEN_MISSION` (`al_msn_…`) + configuración MCP una sola vez en un modal. `Delegate` emite un `TOKEN_MISSION` distinto por cada sub-misión.
