# C03 — Persistencia SQLite, Índice de Misiones y Exposición

> Hereda las reglas de [`AGENTS.md`](../../../AGENTS.md). Implementa la base única de aplicación (`better-sqlite3`, SQL directo).

## Responsabilidad y alcance (P0)
- **Propiedad:** `off-chain/src/storage/` (esquema/migraciones SQLite, repositorio de operaciones, proyección del árbol de misiones, reserva/lock de inputs y cálculo de exposición financiera).
- **Máquina de estados e idempotencia:**
  - `PaymentState`: `CREATED | BUILT | SIGNED | SUBMITTED | CONFIRMED | REJECTED | EXPIRED | FAILED | UNKNOWN`.
  - `ServiceState` (x402): `NOT_REQUESTED | REQUIREMENTS_RECEIVED | PENDING | COMPLETED | FAILED`.
  - Mismo `(actor, operationId)` + mismo request canónico devuelve operación existente; distinto contenido devuelve conflicto.
- **Concurrencia y riesgo:**
  - Un único escritor de operaciones por DB; locks exclusivos sobre UTxO de misión e inputs/collateral del sponsor para evitar doble gasto en paralelo.
  - Exposición financiera por clave y organización observada sin doble conteo, con `observedAt` y supuestos explícitos.

## Fronteras (trabajo en paralelo)
- Sin servidor HTTP propio ni llamadas directas a la red Cardano (`C02`).
- Los archivos `.sqlite` viven en `data/` (ignorado por Git).
