# C04 — REST API Agent-Leash (Express)

> Hereda las reglas de [`AGENTS.md`](../../AGENTS.md). Proceso principal del backend (`127.0.0.1:3001`), orquesta `C00`, `C02`, `C03` y `C05` en un único proceso Node.

## Responsabilidad y alcance (P0)
- **Propiedad:** `off-chain/src/api/` (servidor Express, validación Zod, middleware de auth local por bearer token, casos de uso y manejo de errores `ApiError` / `Result<T>`).
- **Flujos expuestos:**
  - Salud, manifest público por red y árbol/detalle de misiones (`GET`).
  - `CreateRoot` y `Close` firmados por la API con la Treasury custodiada del owner (ADR-001; en preprod vía `real-engine.ts`).
  - Operaciones autónomas de agente: `Pay`, `Delegate`, y `Purchase` (delegado a `C05` cuando `X402_ENABLED=true`).
  - Consulta de operaciones, reconciliación y exposición financiera.

## Reglas de seguridad
- Validar todos los payloads con esquemas Zod de `C00`.
- No aceptar CBOR arbitrario de agentes ni de owners.
- En preprod la autenticación es obligatoria y las rutas simuladas (`builder.ts`) no se alcanzan.
- No filtrar claves, tokens ni stack traces sensibles en respuestas HTTP o logs.

## Fronteras (trabajo en paralelo)
- No duplicar lógica de construcción de transacciones (`C02`) ni SQL directo fuera de `C03`.
- Usar Express (alineado con el template oficial x402).
