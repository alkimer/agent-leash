# C04 — REST API Agent-Leash (Express)

> Hereda las reglas de [`AGENTS.md`](../../../AGENTS.md). Proceso principal del backend (`127.0.0.1:3001`), orquesta `C00`, `C02`, `C03` y `C05` en un único proceso Node.

## Responsabilidad y alcance (P0)
- **Propiedad:** `off-chain/src/api/` (servidor Express, validación Zod, middleware de auth local por bearer token, casos de uso y manejo de errores `ApiError` / `Result<T>`).
- **Flujos expuestos:**
  - Salud, manifest público por red, `GET /api/auth/whoami` y árbol/detalle de misiones (`GET`).
  - `CreateRoot` y `Close` firmados por la API con la Treasury custodiada del cliente (ADR-001/002; en preprod vía `real-engine.ts`). `CreateRoot` deriva una clave por misión y emite `TOKEN_MISSION` (`al_msn_…`).
  - Operaciones autónomas de misión: `Pay`, `Delegate` (emite un `TOKEN_MISSION` por cada hija), y `Purchase` (delegado a `C05` cuando `X402_ENABLED=true`).
  - Gestión de tokens de misión: `POST /api/missions/:id/token` (rotar) y `POST /api/missions/:id/token/revoke` (revocar).
  - Consulta de operaciones, reconciliación, exposición financiera y detalle/historial de wallets propias de Agent-Leash (`GET /api/admin/wallets`, `GET /api/admin/distributor`, `GET /api/admin/house-wallets/transactions`, solo `admin`).

## Reglas de seguridad
- Validar todos los payloads con esquemas Zod de `C00`.
- No aceptar CBOR arbitrario de agentes ni de owners.
- En preprod la autenticación es obligatoria y las rutas simuladas (`builder.ts`) no se alcanzan.
- No filtrar claves, tokens ni stack traces sensibles en respuestas HTTP o logs.

## Fronteras (trabajo en paralelo)
- No duplicar lógica de construcción de transacciones (`C02`) ni SQL directo fuera de `C03`.
- Usar Express (alineado con el template oficial x402).
