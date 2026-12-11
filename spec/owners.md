# Owners (organizaciones cliente), credenciales y acceso — ADR-001 Fase 1

Implementa la parte de gestión del [ADR-001 — Modelo custodio](../docs/adr/ADR-001-modelo-custodio.md):
Agent-Leash crea y custodia las wallets de cada cliente y le entrega **credenciales de acceso**, nunca claves.

> **Limitación de la Fase 1.** Las claves de Treasury, Sponsor y agentes son **simuladas**
> (derivación determinística HMAC, igual que el sponsor HD existente). Las direcciones son válidas
> pero no tienen una clave privada real: **no deben recibir fondos reales**. La API lo indica con
> `simulatedKeys: true` y el dashboard con el badge "SIMULADA". La Fase 2 (claves reales y firma
> real en la API) queda pendiente.

## Actores y credenciales

| Rol | Credencial | Alcance |
|---|---|---|
| **Operador Agent-Leash (admin)** | `API_AUTH_TOKEN` (bearer). Si no está configurado, cualquier llamada sin token es admin (modo dev local, compatible con lo anterior). | Todo: alta/archivo de owners, top-ups de prueba, config. |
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
  `default-treasury-root`, separada de la de sponsors), su Sponsor (`default-sponsor-root`) y emite la
  API key del owner. La Treasury queda vinculada como owner wallet (CreateRoot/Close usan esa dirección).
  Los índices de cuenta se asignan atómicamente y **nunca se reutilizan**.
- **Agentes** (`POST /api/orgs/:orgId/agents`, admin u owner): crea el agente ligado al owner
  (`agents.org_id`) y emite su token. Un agente de otra organización no puede recibir presupuesto
  (CreateRoot/Delegate → `403`).
- **Archivo** (`POST /api/orgs/:orgId/archive`, admin) — no hay borrado físico:
  - bloqueado (`409 ORG_ARCHIVE_BLOCKED`) si hay misiones activas (primero hay que cerrarlas);
  - bloqueado si Treasury o Sponsor tienen saldo o no se pudo verificar, salvo `force: true`;
  - al archivar: estado `ARCHIVED`, credenciales revocadas, escrituras rechazadas (`403 ORG_ARCHIVED`),
    wallets e índices conservados para poder recuperar fondos; el `orgId` no se puede volver a usar.
- **Debug** (`GET /api/orgs/:orgId/debug`, admin u owner): wallets (dirección, key hash, derivación,
  saldo on-chain), agentes, historial de credenciales (solo prefijos) y el paquete de entrega.

## Invariantes

- OWN-01: ningún owner/agente puede leer ni operar misiones de otra organización.
- OWN-02: ningún token en texto plano se persiste ni se devuelve después de su emisión.
- OWN-03: Treasury y Sponsor de cada owner son distintas entre sí y entre owners.
- OWN-04: un owner archivado no puede operar; sus wallets y su índice de derivación se conservan.

Cubierto por `off-chain/src/api/orgs.test.ts`.
