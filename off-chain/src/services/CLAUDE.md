# C05 — Service Gateway (Cliente x402 v2 oficial)

> Hereda las reglas de [`AGENTS.md`](../../../AGENTS.md). Módulo interno del backend (`X402_ENABLED=true`, condicional a compuerta G1x).

## Responsabilidad y alcance (P1)
- **Propiedad:** `off-chain/src/services/` (cliente HTTP x402 v2 oficial para consumir proveedores externos como `C08`).
- **Estándar único:** Usar exclusivamente `@x402/core` y `@x402/cardano` (esquema `exact`, `cardano:preprod`). No inventar headers, cotizaciones ni protocolos HTTP alternativos.

## Flujo y reglas
1. Consultar recurso sin pago; al recibir `402 Payment Required`, parsear requisitos estándar y validar contra política local (`maxAmount`, `recipients`, red compatible).
2. Solicitar a `C02` la construcción y firma de la tx de gasto desde la misión **sin enviarla** a la cadena.
3. Reenviar el request con el payload de pago x402 firmado; registrar `ServiceState` en `C03` y aplicar idempotencia local por `operationId`.
4. Nunca mezclar DevNet con un facilitator `preprod` incompatible; ante fallo en G1x, mantener `X402_ENABLED=false` sin bloquear P0.

## Fronteras (trabajo en paralelo)
- No levantar servidor HTTP propio ni duplicar lógica de `C02` o `C08`.
