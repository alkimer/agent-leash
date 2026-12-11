# C06 — Servidor MCP (stdio y HTTP remoto) y Agente de Demostración

> Hereda las reglas de [`AGENTS.md`](../../AGENTS.md). Dos transportes: stdio (`index.ts`, lanzado por el cliente MCP) y Streamable HTTP remoto (`http.ts`, conector público en `https://mcp-agentleash.neurentia.tech/mcp`, decisión del 11/12/2026).

## Responsabilidad y alcance (P1, habilitar tras F01–F05)
- **Propiedad:** `off-chain/src/mcp/` (servidor `@modelcontextprotocol/sdk` v1 por transporte `stdio`, definición de tools con Zod).
- **Tools mínimas:** listar/consultar misiones, consultar saldo/exposición, `pay`, `delegate_budget` y `purchase_hello` (cuando `X402_ENABLED=true`).
- **Comunicación:** Consume únicamente la API local de `C04` (`http://127.0.0.1:3001`) usando el bearer token de identidad del agente configurado.

## Reglas de seguridad
- stdio: un proceso por identidad de agente. HTTP: sin estado; cada pedido trae su `Authorization: Bearer al_agt_…` y se reenvía a `C04`. Solo se aceptan tokens de agente (nunca owner ni admin), y nginx no inyecta ningún token en ese host.
- El LLM nunca recibe claves privadas, mnemonics, tokens de owner ni CBOR.
- Propagar `operationId` (UUID v4) hacia `C04` para preservar idempotencia.
- Tests automáticos de MCP deben usar un cliente stdio determinista real (sin depender de un LLM en CI).

## Fronteras (trabajo en paralelo)
- No importar módulos internos de `C02` ni acceder directo a SQLite (`C03`).
