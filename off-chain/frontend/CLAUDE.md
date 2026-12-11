# C07 — Dashboard Web (React/Vite)

> Hereda las reglas de [`AGENTS.md`](../../AGENTS.md). SPA en `127.0.0.1:5173` con proxy `/api` hacia `C04`.

## Responsabilidad y alcance (P0)
- **Propiedad:** `off-chain/frontend/` (React, Vite, CSS simple; sin wallets en el navegador).
- **Pantallas mínimas:**
  1. Vista del cliente (ADR-001 D6): ADA disponibles, asignado por agente, comisiones, recargas; árbol de misiones (raíz/hijos/nietos, saldos, expiración, estado).
  2. Formulario `CreateRoot` y botón `Close`: los firma la API con claves custodiadas; el navegador no firma ni conecta wallets (CIP-30 eliminado).
  3. Panel de operaciones, exposición financiera y evidencias (`txHash`, enlaces/confirmación).
  4. Playground/estado P1 opcional solo si no bloquea P0.

## Reglas de seguridad y entorno
- Variables `VITE_*` son públicas: nunca incluir secretos, keys de Demeter ni tokens privados.
- MVP: la web **no pide token ni login**. El proxy de Vite (`vite.config.ts`) agrega el token admin del lado del servidor (lo lee de `data/private/<red>/admin-api-token` o `API_AUTH_TOKEN`); nunca va al bundle ni a `VITE_*`.

## Fronteras (trabajo en paralelo)
- Comunicarse únicamente con `C04` vía HTTP (`/api/...`); no construir transacciones ni leer SQLite desde el frontend.
