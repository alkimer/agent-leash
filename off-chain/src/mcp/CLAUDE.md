# C06 — Servidor MCP (stdio y HTTP remoto) y Agente de Demostración

> Hereda las reglas de [`AGENTS.md`](../../../AGENTS.md). Dos transportes: stdio (`index.ts`, lanzado por el cliente MCP) y Streamable HTTP remoto (`http.ts`, conector público en `https://mcp-agentleash.neurentia.tech/mcp`, decisión del 11/12/2026).

## Responsabilidad y alcance (P1, habilitar tras F01–F05)
- **Propiedad:** `off-chain/src/mcp/` (servidor `@modelcontextprotocol/sdk` v1 por transporte `stdio`, definición de tools con Zod).
- **Tools mínimas:** listar/consultar misiones, consultar saldo/exposición, `pay`, `delegate_budget` y `close_mission`. `purchase_service` (x402) y `consolidate_treasury` quedan **sin registrar** (decisión 6 del 12/12/2026): están deshabilitadas hasta tener prueba completa, así que no se ofrecen como capacidad disponible.
- **Comunicación:** Consume únicamente la API local de `C04` (`http://127.0.0.1:3001`) usando el bearer token de identidad del agente configurado.

## Reglas de seguridad
- stdio y HTTP: un mismo servidor MCP (`createMcpServer`) que separa herramientas según el token. El catálogo refleja **exactamente** la matriz de autorización REST de `src/api/access.ts` (AL-24): ninguna tool anuncia una capacidad que la API rechace.
  - Compartidas: `get_mission`, `get_exposure`, `delegate_budget`, `pay`, `close_mission`, `get_operation`, `list_operations`, `list_providers`.
  - `TOKEN_CLIENTE` (`al_cli_…`), además: `create_mission`, `list_missions`, `revoke_mission_token`, `rotate_mission_token`, `get_balance`.
  - `TOKEN_MISSION` (`al_msn_…`), además: `get_missions` (su misión y descendientes).
  - `close_mission` es compartida por la [política de autocierre](../../../spec/mission.md#close-self-close-and-the-destination-of-the-funds) (ADR-003 §2.1 y §2.2): el token de misión puede solicitar el cierre de **su propia** misión (autocierre deliberado). REST ata el objetivo directo a la identidad del token (no puede indicar padre, hija, hermana ni misión de otra organización) y el remanente siempre vuelve a `owner_return_address` (§2.3). Al aceptarse el cierre de `M`, el servicio cierra en cascada todos sus descendientes pendientes de hojas a `M` (una transacción por nodo), dejando intactos ancestros y ramas hermanas.
  - No registradas: `purchase_service`, `consolidate_treasury` (decisión 6 del 12/12/2026).
- HTTP: sin estado; cada pedido trae su `Authorization: Bearer al_cli_… | al_msn_…` y se reenvía a `C04` (opcionalmente con `x-agent-label`). La caché de validación del handshake guarda **hash SHA-256** del bearer (nunca el bearer), está acotada en tamaño, purga vencidos y solo cachea respuestas positivas por 30 s con timeout de 5 s; la API reautentica cada acción, así que una revocación surte efecto inmediato sobre la operación y como máximo el handshake puede atrasarse ese TTL (AL-24). Nunca se aceptan tokens de admin (`al_adm_…`) ni heredados (`al_own_…` / `al_agt_…`), y nginx no inyecta ningún token en ese host.
- El LLM nunca recibe claves privadas, mnemonics ni CBOR; un agente trabajador solo recibe su `TOKEN_MISSION` (nunca `TOKEN_CLIENTE`).
- Propagar `operationId` (UUID v4) hacia `C04` para preservar idempotencia.
- Tests automáticos de MCP deben usar un cliente stdio determinista real (sin depender de un LLM en CI).

## Fronteras (trabajo en paralelo)
- No importar módulos internos de `C02` ni acceder directo a SQLite (`C03`).
