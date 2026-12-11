# Clients (organizaciones cliente), credenciales, claves y acceso — ADR-001 + ADR-002

Implementa la gestión del [ADR-001 — Modelo custodio](../docs/adr/ADR-001-modelo-custodio.md) y
el [ADR-002 — Tokens por misión](../docs/adr/ADR-002-tokens-por-mision.md):
Agent-Leash crea y custodia las wallets de cada cliente y entrega **credenciales de acceso**, nunca claves.

> **Claves.** En `CHAIN_MODE=preprod` las claves de Treasury, Sponsor, claves por misión (`hd-agent-v1`)
> y Distributor son **reales** (BIP-39 / CIP-1852), derivadas de **cuatro raíces separadas** guardadas
> en la tabla `key_roots`. ⚠️ **Mejora pendiente crucial:** hoy las raíces están en texto plano en SQLite;
> deben pasar a KMS/HSM antes de manejar valor real (ADR-001 §3.1).
> En modo `memory` (tests) las claves siguen siendo **simuladas** (HMAC, sin clave privada) y la API
> lo indica con `simulatedKeys: true`. Los clientes creados antes de las claves reales también quedan
> simulados y no pueden operar en preprod (`409 ORG_KEYS_SIMULATED`).

> **Nota sobre `owner_pkh` / `owner_return_address`:** en el datum y `blueprint/plutus.json` esos nombres
> se conservan estables (regla de oro 1) y representan la **clave y dirección de la Treasury del cliente**.

## Actores y credenciales

| Rol | Credencial | Alcance |
|---|---|---|
| **Operador Agent-Leash (admin)** | `API_AUTH_TOKEN` (bearer). En preprod es **obligatorio**: si no está configurado, el server genera uno en `data/private/<red>/admin-api-token`. Solo en `memory`/`devnet` sin token la API corre abierta (dev local). El dashboard local no lo pide: el proxy de Vite lo agrega solo (MVP). | Todo: alta/archivo de clientes, recargas, Distributor, config. |
| **Cliente** (ej. FRAVEGA) | `TOKEN_CLIENTE` (`al_cli_…`), uno activo por cliente. | Su organización: wallets (`/api/client/*`), crear/cerrar misiones, rotar/revocar tokens de misión, operaciones, fees, y MCP de cliente (`create_mission`, `list_missions`, `close_mission`, `revoke_mission_token`, `get_balance`). |
| **Misión** | `TOKEN_MISSION` (`al_msn_…`), uno activo por misión. | Lectura de *su* misión y descendientes; `pay`, `delegate` y `purchase` únicamente sobre *su* misión; MCP de misión (`get_mission`, `pay`, `delegate_budget`, `get_operation`). Vence con `expiry_ms` y se revoca al hacer `Close`. |
| **Agente (legacy ADR-001)** | `al_agt_…` (compatibilidad). | Misiones asignadas a su `agent_pkh`. |

- Los tokens son aleatorios (192 bits), se muestran **una sola vez** al emitirlos y se guardan
  solo como hash SHA-256 (`api_credentials`). Emitir uno nuevo revoca el anterior.
- Una credencial de cliente o misión fija la organización: `?orgId=` o `x-org-id` de otro cliente → `403`.
- Header opcional `x-agent-label` permite registrar qué agente ejecutó una operación (solo auditoría).

## Qué se le entrega al cliente

1. URL de la API.
2. Su `TOKEN_CLIENTE` (`al_cli_…`) + configuración MCP de cliente (con advertencia de que controla toda la Treasury).
3. Por cada misión (raíz o delegada): `TOKEN_MISSION` (`al_msn_…`) + configuración MCP lista para copiar (preferiblemente en header `Authorization: Bearer …`, nunca en el prompt).

**Nunca** se entregan claves privadas, frases semilla ni direcciones para gastar: los ADA solo se
mueven por la API y firma Agent-Leash.

## Ciclo de vida

- **Alta** (`POST /api/orgs`, admin): crea el cliente, deriva su Treasury (raíz `hd-treasury-v1`), su
  Sponsor (`hd-sponsor-v1`) y emite `TOKEN_CLIENTE` (`al_cli_…`). Los índices de cuenta se asignan
  atómica y secuencialmente y **nunca se reutilizan**.
- **Creación de misión** (`POST /api/missions/root`, admin o cliente): recibe el nombre libre de la
  misión (`name`), presupuesto, política y destinatarios; el servidor deriva una clave dedicada desde
  `hd-agent-v1`, confirma `CreateRoot` en la cadena y devuelve `TOKEN_MISSION` (`al_msn_…`).
- **Delegación** (`POST /api/missions/:id/delegate`, `TOKEN_MISSION` o admin): deriva una clave nueva
  por cada misión hija y devuelve un `TOKEN_MISSION` (`al_msn_…`) distinto por cada hija.
- **Rotación / Revocación sin tocar la cadena**: `POST /api/missions/:id/token` rota el `TOKEN_MISSION`;
  `POST /api/missions/:id/token/revoke` lo revoca de inmediato.
- **Cierre** (`POST /api/missions/:id/close`, admin o cliente): devuelve los fondos a la Treasury y
  revoca automáticamente el `TOKEN_MISSION`.
- **Archivo** (`POST /api/orgs/:orgId/archive`, admin) — no hay borrado físico:
  - bloqueado (`409 ORG_ARCHIVE_BLOCKED`) si hay misiones activas (primero hay que cerrarlas);
  - bloqueado si Treasury o Sponsor tienen saldo o no se pudo verificar, salvo `force: true`;
  - al archivar: estado `ARCHIVED`, credenciales revocadas, escrituras rechazadas (`403 ORG_ARCHIVED`),
    wallets e índices conservados para poder recuperar fondos; el `orgId` no se puede volver a usar.
- **Debug** (`GET /api/orgs/:orgId/debug`, admin o cliente): wallets (dirección, key hash, derivación,
  saldo on-chain), tokens de misión, historial de credenciales (solo prefijos) y paquete de entrega.

## Operaciones en la cadena (preprod)

Todas las firma la API con claves custodiadas (`off-chain/src/api/real-engine.ts`), las envía por
Demeter y espera la confirmación antes de marcar la operación `CONFIRMED`:

| Operación | Firmantes | Notas |
|---|---|---|
| CreateRoot | Treasury + Sponsor | `owner_return_address` es siempre la Treasury del cliente |
| Delegate | clave de la misión padre + Sponsor | cada hija recibe una clave HD nueva de `hd-agent-v1` |
| Pay | clave de la misión + Sponsor | se valida whitelist, tope, saldo y vencimiento antes de construir |
| Close (sponsored) | Treasury + Sponsor | los fondos vuelven a la Treasury (`owner_return_address`) |
| Recarga (`POST /api/admin/test-topups`) | Distributor | `totalLovelace` se reparte 90% Treasury / 10% Sponsor (`topup_sponsor_share_bps`, default `1000`) |

## Inventario de billeteras reales

Toda billetera real vive en la base con su semilla y su titular (`custody_wallets`):
- **Semillas:** tabla `key_roots` (⚠️ texto plano en SQLite en MVP → KMS/HSM pendiente).
- **Titular Agent-Leash:** `house_wallets` (Distributor, billeteras del smoke).
- **Titular cliente:** `treasury_wallets`, `sponsor_wallets` y `agents` (claves derivadas por misión y legacy).

## Invariantes

- CLI-01: ningún cliente o token de misión puede leer ni operar misiones fuera de su alcance (otro cliente, o fuera del subárbol de la misión).
- CLI-02: ningún token en texto plano se persiste ni se devuelve después de su emisión (incluidos replays idempotentes).
- CLI-03: Treasury y Sponsor de cada cliente son distintas entre sí y entre clientes.
- CLI-04: un cliente archivado no puede operar; sus wallets y su índice de derivación se conservan.
- CLI-05: las mnemónicas de las raíces nunca salen de la API (ni respuestas, ni logs, ni debug).
- CLI-06: en preprod ninguna operación se registra como confirmada sin una tx confirmada en la cadena.
- CLI-07: toda billetera real creada o usada por Agent-Leash está en `custody_wallets`, asignada a Agent-Leash o a un cliente.
- CLI-08: en preprod la API no expone nada simulado: ni clientes con claves simuladas, ni sus misiones, operaciones, exposición o agentes.
- CLI-09: un `TOKEN_MISSION` solo puede ejecutar `pay`/`delegate` sobre su propia misión, vence con `expiry_ms` y se revoca automáticamente al confirmarse `Close`.

Cubierto por `off-chain/src/api/orgs.test.ts`, `off-chain/src/api/real-engine.test.ts`,
`off-chain/src/mcp/http.test.ts`, `off-chain/tests/integration/mcp.test.ts` y `off-chain/src/chain/custody.test.ts`.
