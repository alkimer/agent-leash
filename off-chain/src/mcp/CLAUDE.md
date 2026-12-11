# C06 — Servidor MCP (stdio y HTTP remoto) y Agente de Demostración

> Hereda las reglas de [`AGENTS.md`](../../AGENTS.md). Dos transportes: stdio (`index.ts`, lanzado por el cliente MCP) y Streamable HTTP remoto (`http.ts`, conector público en `https://mcp-agentleash.neurentia.tech/mcp`, decisión del 11/12/2026).

## Responsabilidad y alcance (P1, habilitar tras F01–F05)
- **Propiedad:** `off-chain/src/mcp/` (servidor `@modelcontextprotocol/sdk` v1 por transporte `stdio`, definición de tools con Zod).
- **Tools mínimas:** listar/consultar misiones, consultar saldo/exposición, `pay`, `delegate_budget` y `purchase_hello` (cuando `X402_ENABLED=true`).
- **Comunicación:** Consume únicamente la API local de `C04` (`http://127.0.0.1:3001`) usando el bearer token de identidad del agente configurado.

## Reglas de seguridad
- stdio y HTTP: un mismo servidor MCP (`createMcpServer`) que separa herramientas según el token:
  - `TOKEN_CLIENTE` (`al_cli_…`): `create_mission`, `list_missions`, `get_mission`, `close_mission`, `revoke_mission_token`, `rotate_mission_token`, `get_balance`, `get_operation`.
  - `TOKEN_MISSION` (`al_msn_…`): `get_missions`, `get_mission`, `get_exposure`, `delegate_budget`, `pay`, `get_operation`, `purchase_service`.
- HTTP: sin estado; cada pedido trae su `Authorization: Bearer al_cli_… | al_msn_…` y se reenvía a `C04` (opcionalmente con `x-agent-label`). Nunca se aceptan tokens de admin (`al_adm_…`) ni heredados (`al_own_…` / `al_agt_…`), y nginx no inyecta ningún token en ese host.
- El LLM nunca recibe claves privadas, mnemonics ni CBOR; un agente trabajador solo recibe su `TOKEN_MISSION` (nunca `TOKEN_CLIENTE`).
- Propagar `operationId` (UUID v4) hacia `C04` para preservar idempotencia.
- Tests automáticos de MCP deben usar un cliente stdio determinista real (sin depender de un LLM en CI).

## Fronteras (trabajo en paralelo)
- No importar módulos internos de `C02` ni acceder directo a SQLite (`C03`).
