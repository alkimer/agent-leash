# C06 — Servidor MCP (stdio y HTTP remoto) y Agente de Demostración

> Hereda las reglas de [`AGENTS.md`](../../../AGENTS.md). Dos transportes: stdio (`index.ts`, lanzado por el cliente MCP) y Streamable HTTP remoto (`http.ts`, conector público en `https://mcp-agentleash.neurentia.tech/mcp`, decisión del 11/12/2026).

## Responsabilidad y alcance (P1, habilitar tras F01–F05)
- **Propiedad:** `off-chain/src/mcp/` (servidor `@modelcontextprotocol/sdk` v1 por transporte `stdio`, definición de tools con Zod).
- **Catálogo.** Mantener las herramientas de `server.ts` alineadas con la [matriz por credencial](../../../spec/clients.md#herramientas-mcp).
- **Comunicación.** El conector consume la API configurada mediante `AGENT_LEASH_API_URL`.

## Reglas de seguridad
- Ambos transportes usan `createMcpServer`. Las consultas respetan el alcance de la credencial de conexión.
- Para `pay`, `delegate_budget` y `close_mission`, una conexión de cliente requiere un `missionToken` de su organización por llamada. Una conexión de misión usa su propia credencial por defecto.
- `consolidate_treasury` figura en el catálogo de cliente, pero la API reserva la ejecución al operador. La creación de raíces y la gestión de credenciales se realizan fuera de MCP. `purchase_service` sigue deshabilitada.
- `close_mission` sigue la [política de autocierre](../../../spec/mission.md#close-self-close-and-the-destination-of-the-funds) (ADR-003 §2.1 y §2.2): el token de misión puede solicitar el cierre de **su propia** misión (autocierre deliberado). REST ata el objetivo directo a la identidad del token (no puede indicar padre, hija, hermana ni misión de otra organización) y el remanente siempre vuelve a `owner_return_address` (§2.3). Al aceptarse el cierre de `M`, el servicio cierra en cascada todos sus descendientes pendientes de hojas a `M` (una transacción por nodo), dejando intactos ancestros y ramas hermanas.
- HTTP: sin estado; cada pedido trae su `Authorization: Bearer al_cli_… | al_msn_…` y se reenvía a `C04` (opcionalmente con `x-agent-label`). La caché de validación del handshake guarda **hash SHA-256** del bearer (nunca el bearer), está acotada en tamaño, purga vencidos y solo cachea respuestas positivas por 30 s con timeout de 5 s; la API reautentica cada acción, así que una revocación surte efecto inmediato sobre la operación y como máximo el handshake puede atrasarse ese TTL (AL-24). Nunca se aceptan tokens de admin (`al_adm_…`) ni heredados (`al_own_…` / `al_agt_…`), y nginx no inyecta ningún token en ese host.
- El LLM nunca recibe claves privadas, mnemonics ni CBOR; un agente trabajador solo recibe su `TOKEN_MISSION` (nunca `TOKEN_CLIENTE`).
- Propagar `operationId` (UUID v4) hacia `C04` para preservar idempotencia.
- Tests automáticos de MCP deben usar un cliente stdio determinista real (sin depender de un LLM en CI).

## Fronteras (trabajo en paralelo)
- No importar módulos internos de `C02` ni acceder directo a SQLite (`C03`).
