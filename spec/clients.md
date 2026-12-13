# Clients (organizaciones cliente), credenciales, claves y acceso — ADR-001 + ADR-002

Implementa la gestión del ADR-001 — Modelo custodio y
el ADR-002 — Tokens por misión:
Agent-Leash crea y custodia las wallets de cada cliente y entrega **credenciales de acceso**, nunca claves.

> **Claves.** En `CHAIN_MODE=preprod` las claves de Treasury, Sponsor, claves por misión (`hd-agent-v1`)
> y Distributor son **reales** (BIP-39 / CIP-1852), derivadas de **cuatro raíces separadas** guardadas
> en la tabla `key_roots`. En preprod las raíces están cifradas con una clave externa y
> deben pasar a KMS/HSM antes de manejar valor real (ADR-001 §3.1).
> En modo `memory` (tests) las claves siguen siendo **simuladas** (HMAC, sin clave privada) y la API
> lo indica con `simulatedKeys: true`. Los clientes creados antes de las claves reales también quedan
> simulados y no pueden operar en preprod (`409 ORG_KEYS_SIMULATED`).

> **Nota sobre `owner_pkh` / `owner_return_address`:** en el datum y `blueprint/plutus.json` esos nombres
> se conservan estables (regla de oro 1) y representan la **clave y dirección de la Treasury del cliente**.

## Actores y credenciales

| Rol | Credencial | Alcance |
|---|---|---|
| **Operador** | `API_AUTH_TOKEN`. En preprod, si no se configura, el servidor genera la credencial en `data/private/preprod/admin-api-token`. | Administra clientes, recargas, Distributor y configuración. |
| **Cliente** | `TOKEN_CLIENTE` (`al_cli_…`), uno activo por cliente. | En la API administra las misiones y credenciales de su organización y consulta billeteras, operaciones y comisiones. |
| **Misión** | `TOKEN_MISSION` (`al_msn_…`), uno activo por misión. | Consulta su misión y los descendientes visibles. Puede pagar, delegar y solicitar el cierre de su propia misión. El servicio coordina el cierre de la rama. |
| **Agente heredado** | `al_agt_…` (compatibilidad con ADR-001). | Misiones asignadas a su `agent_pkh` en la API. |

Cuando la API local responde con HTTP 401, el portal solicita la credencial de operador y la mantiene en memoria hasta recargar o salir. El proxy de Vite no agrega esa credencial. La contraseña de demostración `1234` abre la vista del cliente y no concede permisos de operador.

- El servidor genera credenciales aleatorias de 192 bits y guarda su hash SHA-256 en `api_credentials`. Al rotar una credencial, la anterior queda revocada.
- Una credencial de cliente o misión fija la organización: `?orgId=` o `x-org-id` de otro cliente → `403`.
- Header opcional `x-agent-label` permite registrar qué agente ejecutó una operación (solo auditoría).

## Herramientas MCP

El [servidor MCP](../off-chain/src/mcp/server.ts) ofrece el mismo catálogo por stdio y HTTP para cada tipo de conexión. Los permisos de la [API REST](../off-chain/src/api/access.ts) se aplican en cada llamada.

| Herramienta | Conexión con `TOKEN_CLIENTE` | Conexión con `TOKEN_MISSION` |
|---|---|---|
| `get_mission`, `get_exposure`, `get_operation`, `list_operations`, `list_providers` | Consultas de la organización | Consultas dentro del alcance autorizado |
| `list_missions`, `get_balance` | Misiones y saldos del cliente | Sin acceso |
| `get_missions` | Usar `list_missions` | Misión propia y descendientes visibles |
| `pay`, `delegate_budget`, `close_mission` | Cada llamada requiere un `missionToken` válido de la misma organización | Usa por defecto la credencial de conexión |
| `consolidate_treasury` | El conector la anuncia, pero la ruta REST exige permisos de operador. El token de cliente no puede ejecutarla. | Sin acceso |

La creación de raíces, la rotación y la revocación de credenciales se realizan desde el portal o la API según los permisos del usuario. El conector admite pagos directos. Las compras mediante x402 quedan fuera del MVP.

## Qué se le entrega al cliente

1. URL de la API y configuración del [conector MCP](../Readme_ES.md#agentes-y-mcp).
2. `TOKEN_CLIENTE` para la conexión de la organización.
3. Un `TOKEN_MISSION` por misión para el agente correspondiente. En HTTP, la credencial de conexión se presenta en `Authorization: Bearer <token>`.

Agent-Leash custodia las claves privadas y firma las transacciones. El cliente recibe credenciales del servicio.

## Ciclo de vida

- **Alta** (`POST /api/orgs`, admin): crea el cliente, deriva su Treasury (raíz `hd-treasury-v1`), su
  Sponsor (`hd-sponsor-v1`) y emite `TOKEN_CLIENTE` (`al_cli_…`). Los índices de cuenta se asignan
  atómica y secuencialmente y **nunca se reutilizan**.
  - El `orgId` es **opcional**: si no se envía, el servicio lo genera a partir del nombre (slug sin
    acentos ni signos, p. ej. «Frávega S.A.» → `fravega-s-a`). Si ya existe —también archivado, porque
    los ids nunca se reutilizan— agrega un sufijo aleatorio (`fravega-1a2b3c`). La web ya no lo pide.
- **Creación de misión** (`POST /api/missions/root`, admin o cliente): recibe el nombre libre de la
  misión (`name`), presupuesto, política y destinatarios; el servidor deriva una clave dedicada desde
  `hd-agent-v1`, confirma `CreateRoot` en la cadena y devuelve `TOKEN_MISSION` (`al_msn_…`).
- **Delegación** (`POST /api/missions/:id/delegate`): deriva una clave nueva
  por cada misión hija y devuelve un `TOKEN_MISSION` (`al_msn_…`) distinto por cada hija.
  Si se pierde la respuesta, el motor de red puede devolver las credenciales de las hijas durante
  cinco minutos al repetir la misma operación con el mismo UUID y parámetros. La caché reside
  en memoria y se pierde al reiniciar el proceso.
- **Rotación / Revocación sin tocar la cadena**: `POST /api/missions/:id/token` rota el `TOKEN_MISSION`;
  `POST /api/missions/:id/token/revoke` lo revoca de inmediato.
- **Cierre** (`POST /api/missions/:id/close`, admin, cliente **o el propio `TOKEN_MISSION` de esa
  misión — autocierre, ADR-003 §2.1**): devuelve los
  fondos a la Treasury y revoca el `TOKEN_MISSION` de esa misión al confirmarse el cierre.
  - **Alcance de la solicitud** (ADR-003 §2.2). El token solo puede indicar su propia misión.
    El servicio deriva su rama y cierra automáticamente los descendientes pendientes
    antes del padre, con un `Close` por misión. El contrato impide cerrar dos nodos en una transacción
    (`close_fails_with_parent_and_child_in_one_transaction`).
  - El destino del remanente **no es elegible por el solicitante**: el validador exige que vaya al
    `owner_return_address` del datum, es decir la Treasury del cliente, y rechaza cualquier
    redirección o reparto (`on-chain/lib/mission/accounting.ak:367–381`, pruebas
    `close_fails_when_remainder_is_redirected` y
    `close_fails_when_remainder_is_split_with_a_third_party`). La garantía de ADR-003 §2.3 es
    **on-chain**, no sólo del esquema de la API. Ver
    [`mission.md`](mission.md#close-self-close-and-the-destination-of-the-funds).
  - La revocación exige evidencia del cierre (quema del token y retorno de fondos); la ausencia de
    información del indexador no es prueba de cierre (ADR-003 §2.4).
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
| Close (sponsored) | Treasury + Sponsor | los fondos vuelven a la Treasury (`owner_return_address`). El validador exige la firma de la **Treasury** (`owner_pkh`); la del Sponsor no es exigida por el contrato, se incluye porque aporta fee y colateral. La clave de la misión (`agent_pkh`) **no** puede cerrar en cadena: el autocierre de ADR-003 es una decisión de autorización de la API, que firma con la Treasury custodiada. |
| Recarga (`POST /api/admin/test-topups`) | Distributor | `totalLovelace` se reparte 90% Treasury / 10% Sponsor (`topup_sponsor_share_bps`, default `1000`) |

## Inventario de billeteras reales

Toda billetera real vive en la base con su semilla y su titular (`custody_wallets`):
- **Semillas:** tabla `key_roots` (cifradas en preprod, KMS/HSM pendiente).
- **Titular Agent-Leash:** `house_wallets` (Distributor, billeteras del smoke).
- **Titular cliente:** `treasury_wallets`, `sponsor_wallets` y `agents` (claves derivadas por misión y legacy).

## Invariantes

- CLI-01: ningún cliente o token de misión puede leer ni operar misiones fuera de su alcance (otro cliente, o fuera del subárbol de la misión).
- CLI-02: la base de credenciales conserva hashes. La recuperación temporal de credenciales de hijas se limita a la misma delegación y al proceso que las emitió.
- CLI-03: Treasury y Sponsor de cada cliente son distintas entre sí y entre clientes.
- CLI-04: un cliente archivado no puede operar; sus wallets y su índice de derivación se conservan.
- CLI-05: las mnemónicas de las raíces nunca salen de la API (ni respuestas, ni logs, ni debug).
- CLI-06: en preprod ninguna operación se registra como confirmada sin una tx confirmada en la cadena.
- CLI-07: toda billetera real creada o usada por Agent-Leash está en `custody_wallets`, asignada a Agent-Leash o a un cliente.
- CLI-08: en preprod la API no expone nada simulado: ni clientes con claves simuladas, ni sus misiones, operaciones, exposición o agentes.
- CLI-09: un `TOKEN_MISSION` solo puede ejecutar `pay`, `delegate` y `close` sobre **su propia**
  misión (autocierre, ADR-003 §2.1). No puede solicitar directamente el cierre de ninguna otra.
  Vence con `expiry_ms` y se revoca al confirmarse el `Close` de su misión.
- CLI-10: al cerrar M mediante el servicio, procesar toda la rama de M de abajo hacia arriba.
  Cada nodo requiere evidencia propia de cierre. Ante un fallo, mostrar el progreso parcial y
  reanudar sin duplicar transacciones. Preservar las demás ramas (ADR-003 §2.2, AL-10).
- CLI-11: ningún principal puede alterar el destino del remanente de un cierre. El destino es el
  `owner_return_address` del datum y lo impone el validador, además del esquema `strict` de la API
  (ADR-003 §2.3).

Cubierto por `off-chain/src/api/orgs.test.ts`, `off-chain/src/api/real-engine.test.ts`,
`off-chain/src/mcp/http.test.ts`, `off-chain/tests/integration/mcp.test.ts` y `off-chain/src/chain/custody.test.ts`.
