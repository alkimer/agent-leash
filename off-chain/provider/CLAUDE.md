# C08 — Hello Provider (Mock / Demo Externo x402, P1)

> Hereda las reglas de [`AGENTS.md`](../../AGENTS.md). **Nota de arquitectura:** `C08` es un proveedor ficticio externo de demostración (mock de un servicio pago real) para mostrar la idea end-to-end. No forma parte del núcleo de Agent-Leash, aunque se desarrolla en este repo para la demo P1.

## Responsabilidad y alcance (P1)
- **Propiedad:** `off-chain/provider/` (`server.ts`, proceso Express independiente en `127.0.0.1:3002`).
- **Stack:** Express + middleware oficial `@x402/express`, `@x402/core`, `@x402/cardano` (basado en el template oficial `x402-express`).
- **Endpoints:**
  - `GET /health`: salud del servicio y red.
  - `GET /hello?name=Ada`: recurso protegido por middleware x402 (precio inicial `5000000` lovelace, esquema `exact`, red `cardano:preprod`); devuelve `{ "message": "Hello, Ada!" }` tras verificación/settlement del facilitador oficial.

## Fronteras estrictas (aislamiento de servicio externo)
- **Sin acceso** a claves de agentes, llaves de sponsor ni SQLite de Agent-Leash.
- **No implementar** `/verify`, `/settle` ni `/supported`: delegar al Facilitator x402 oficial configurado (`FACILITATOR_URL`).
- No crear DB propia de cotizaciones o comprobantes.
