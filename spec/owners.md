# Owners (organizaciones cliente), credenciales, claves y acceso — ADR-001

Implementa la parte de gestión del [ADR-001 — Modelo custodio](../docs/adr/ADR-001-modelo-custodio.md):
Agent-Leash crea y custodia las wallets de cada cliente y le entrega **credenciales de acceso**, nunca claves.

> **Claves.** En `CHAIN_MODE=preprod` las claves de Treasury, Sponsor, agentes y Distributor son
> **reales** (BIP-39 / CIP-1852), derivadas de **cuatro raíces separadas** guardadas en la tabla
> `key_roots`. ⚠️ **Mejora pendiente crucial:** hoy las raíces están en texto plano en SQLite; deben
> pasar a KMS/HSM antes de manejar valor real (ADR-001 §3.1).
> En modo `memory` (tests) las claves siguen siendo **simuladas** (HMAC, sin clave privada) y la API
> lo indica con `simulatedKeys: true`. Los owners creados antes de las claves reales también quedan
> simulados y no pueden operar en preprod (`409 ORG_KEYS_SIMULATED`).

## Actores y credenciales

| Rol | Credencial | Alcance |
|---|---|---|
| **Operador Agent-Leash (admin)** | `API_AUTH_TOKEN` (bearer). En preprod es **obligatorio**: si no está configurado, el server genera uno en `data/private/<red>/admin-api-token`. Solo en `memory`/`devnet` sin token la API corre abierta (dev local). El dashboard local no lo pide: el proxy de Vite lo agrega solo (MVP). | Todo: alta/archivo de owners, recargas, Distributor, config. |
| **Owner** (ej. FRAVEGA) | API key `al_own_…`, una activa por owner. | Solo su organización: wallets, agentes, misiones, operaciones, fees. No puede crear/archivar owners, ni `admin/*`, ni vincular wallets, ni `PATCH /config`. |
| **Agente** | Token `al_agt_…`, uno activo por agente. | Solo lectura de *sus* misiones/operaciones/exposición y `pay`/`delegate`/`purchase` sobre misiones asignadas a él. |

- Los tokens son aleatorios (192 bits), se muestran **una sola vez** al emitirlos y se guardan
  solo como hash SHA-256 (`api_credentials`). Emitir uno nuevo revoca el anterior.
- Una credencial de owner/agente fija la organización: `?orgId=` o `x-org-id` de otra org → `403`.

## Qué se le entrega al owner

1. URL de la API.
2. Su API key de owner.
3. Por cada agente: token + configuración MCP (`AGENT_LEASH_API_URL`, `AGENT_LEASH_ORG_ID`,
   `AGENT_LEASH_AGENT_TOKEN`).

**Nunca** se entregan claves privadas, frases semilla ni direcciones para gastar: los ADA solo se
mueven por la API y firma Agent-Leash.

## Ciclo de vida

- **Alta** (`POST /api/orgs`, admin): crea la organización, deriva su Treasury (raíz
  `hd-treasury-v1`), su Sponsor (`hd-sponsor-v1`) y emite la API key del owner (en `memory`:
  `default-treasury-root` / `default-sponsor-root`, simuladas). La Treasury queda vinculada como owner wallet (CreateRoot/Close usan esa dirección).
  Los índices de cuenta se asignan atómicamente y **nunca se reutilizan**.
- **Agentes** (`POST /api/orgs/:orgId/agents`, admin u owner): crea el agente ligado al owner
  (`agents.org_id`), deriva su clave de la raíz `hd-agent-v1` (`agents.root_ref`, `account_index`)
  y emite su token. Un agente de otra organización no puede recibir presupuesto
  (CreateRoot/Delegate → `403`).
- **Archivo** (`POST /api/orgs/:orgId/archive`, admin) — no hay borrado físico:
  - bloqueado (`409 ORG_ARCHIVE_BLOCKED`) si hay misiones activas (primero hay que cerrarlas);
  - bloqueado si Treasury o Sponsor tienen saldo o no se pudo verificar, salvo `force: true`;
  - al archivar: estado `ARCHIVED`, credenciales revocadas, escrituras rechazadas (`403 ORG_ARCHIVED`),
    wallets e índices conservados para poder recuperar fondos; el `orgId` no se puede volver a usar.
- **Debug** (`GET /api/orgs/:orgId/debug`, admin u owner): wallets (dirección, key hash, derivación,
  saldo on-chain), agentes, historial de credenciales (solo prefijos) y el paquete de entrega.

## Operaciones en la cadena (preprod)

Todas las firma la API con claves custodiadas (`off-chain/src/api/real-engine.ts`), las envía por
Demeter y espera la confirmación antes de marcar la operación `CONFIRMED`:

| Operación | Firmantes | Notas |
|---|---|---|
| CreateRoot | Treasury + Sponsor | `ownerAddress` es siempre la Treasury del owner |
| Delegate | agente padre + Sponsor | los hijos deben ser agentes HD del mismo owner |
| Pay | agente + Sponsor | se valida whitelist, tope, saldo y vencimiento antes de construir |
| Close (sponsored) | Treasury + Sponsor | los fondos vuelven a la Treasury (`owner_return_address`) |
| Recarga (`POST /api/admin/test-topups`) | Distributor | `totalLovelace` se reparte 90% Treasury / 10% Sponsor (`topup_sponsor_share_bps`, default `1000`) |

Las misiones se reconstruyen desde el datum de las salidas confirmadas, nunca desde lo enviado.
Una misión sin UTxO vivo (ya gastada o registrada por el motor simulado anterior) responde
`MISSION_NOT_FOUND`. El retiro de fondos de la Treasury (D8) está fuera del MVP. Recuperación sin
API: `npx tsx src/cli/close-mission.ts --org <orgId> --list`.

## Inventario de billeteras reales

Toda billetera real vive en la base con su semilla y su titular:

- **Semillas:** tabla `key_roots` (una fila por raíz o por billetera importada). ⚠️ En texto plano: mejora
  pendiente crucial (ADR-001 §3.1).
- **Titular Agent-Leash:** tabla `house_wallets` (Distributor, billeteras del smoke importadas con
  `src/cli/house-wallets.ts import-smoke`).
- **Titular cliente:** `treasury_wallets`, `sponsor_wallets` y `agents` (con `org_id`).
- **Vista única:** `custody_wallets` (`holder` = `agent-leash` | `client`, `org_id`, rol, raíz, cuenta,
  dirección). La API la expone sin semillas en `GET /api/admin/wallets` (solo admin), y el CLI con
  `house-wallets.ts list`.

## Invariantes

- OWN-01: ningún owner/agente puede leer ni operar misiones de otra organización.
- OWN-02: ningún token en texto plano se persiste ni se devuelve después de su emisión.
- OWN-03: Treasury y Sponsor de cada owner son distintas entre sí y entre owners.
- OWN-04: un owner archivado no puede operar; sus wallets y su índice de derivación se conservan.
- OWN-05: las mnemónicas de las raíces nunca salen de la API (ni respuestas, ni logs, ni debug).
- OWN-07: toda billetera real creada o usada por Agent-Leash está en `custody_wallets`, asignada a Agent-Leash o a un cliente.
- OWN-08: en preprod la API no expone nada simulado: ni owners con claves simuladas, ni sus misiones, operaciones, exposición o agentes (los datos quedan en la base, ocultos).
- OWN-06: en preprod ninguna operación se registra como confirmada sin una tx confirmada en la cadena.

Cubierto por `off-chain/src/api/orgs.test.ts`, `off-chain/src/api/real-engine.test.ts` y
`off-chain/src/chain/custody.test.ts`.
