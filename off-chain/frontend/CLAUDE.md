# C07 — Dashboard Web (React/Vite) y Firma Owner CIP-30

> Hereda las reglas de [`AGENTS.md`](../../AGENTS.md). SPA en `127.0.0.1:5173` con proxy `/api` hacia `C04`.

## Responsabilidad y alcance (P0)
- **Propiedad:** `off-chain/frontend/` (React, Vite, CSS simple; adaptador wallet CIP-30 vía MeshJS).
- **Pantallas mínimas:**
  1. Conexión wallet CIP-30 del owner (`preprod` / mock CIP-30 en Playwright) y vista de árbol de misiones (raíz/hijos/nietos, saldos, expiración, estado).
  2. Formulario `CreateRoot` y botón `Close` con flujo de firma parcial CIP-30 (solicita tx preparada a `C04`, firma en browser wallet, devuelve testigo a `C04`).
  3. Panel de operaciones, exposición financiera y evidencias (`txHash`, enlaces/confirmación).
  4. Playground/estado P1 opcional solo si no bloquea P0.

## Reglas de seguridad y entorno
- Variables `VITE_*` son públicas: nunca incluir secretos, keys de Demeter ni tokens privados.
- La clave del owner permanece exclusivamente en la wallet CIP-30 del navegador.

## Fronteras (trabajo en paralelo)
- Comunicarse únicamente con `C04` vía HTTP (`/api/...`); no construir transacciones ni leer SQLite desde el frontend.
