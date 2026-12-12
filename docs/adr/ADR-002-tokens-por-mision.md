# ADR-002 — Tokens por misión (`TOKEN_MISSION`) y terminología unificada «Client»

**Fecha:** 11/12/2026  
**Estado:** Aceptado e implementado. **Enmendado por [`ADR-003`](ADR-003-autocierre-de-mision.md)** (12/12/2026) en §2.1 y §2.4: el `TOKEN_MISSION` **sí** puede cerrar su propia misión.  
**Complementa / reemplaza parcialmente a:** [`ADR-001`](ADR-001-modelo-custodio.md) (Fase 1 de credenciales por agente `al_agt_…`) y `spec/owners.md` (renombrada a `spec/clients.md`).

---

## 1. Contexto

El modelo inicial de credenciales (ADR-001 Fase 1) ataba los permisos a una **identidad fija de agente** (`al_agt_…` → `agent_pkh`): primero se daba de alta el agente y luego se le asignaban misiones. En la práctica, los agentes de IA y subagentes son efímeros y se crean por tarea. Además, la palabra «owner» en la API, los tokens (`al_own_…`) y la documentación se superponía con «client / cliente», generando confusión.

## 2. Decisiones

### 2.1. Dos tipos de token: `TOKEN_CLIENTE` y `TOKEN_MISSION`

| Token | Prefijo | Quién lo usa | Alcance y capacidades |
|---|---|---|---|
| **`TOKEN_CLIENTE`** | `al_cli_…` | La organización cliente o un agente orquestador de confianza | Controla **toda la Treasury del cliente**: crea misiones raíz (`POST /api/missions/root` → devuelve `TOKEN_MISSION`), lista/consulta misiones, cierra misiones (`POST /api/missions/:id/close`), rota/revoca tokens de misión y consulta saldos. |
| **`TOKEN_MISSION`** | `al_msn_…` | El agente asignado a una misión concreta | Scoped a **esa misión**: puede leer su misión y sus descendientes, y ejecutar `pay`, `delegate`, `purchase` y `close` **únicamente sobre su propia misión** (el autocierre se incorpora en [ADR-003](ADR-003-autocierre-de-mision.md) §2.1; no puede alterar el destino del remanente, §2.3). |

### 2.2. Clave derivada por misión (transparente para el cliente)

El contrato on-chain (`on-chain/validators/mission.ak`, `blueprint/plutus.json`) **no cambia**: el datum sigue exigiendo `agent_pkh` (INV-03, INV-07).

Cuando se crea una misión (raíz o hija) sin `agentId`:
- El servidor deriva automáticamente una clave nueva por misión desde la raíz HD `hd-agent-v1` (en `preprod`, vía `CustodialKeyring`; en `memory`, clave simulada).
- El cliente solo ingresa el **nombre de la misión** (texto libre guardado off-chain en SQLite) y nunca ve ni administra `agent_pkh` ni `agentId`.
- Cada misión queda aislada criptográficamente de las demás.

### 2.3. Subagentes y delegación (`delegate_budget`)

Cuando un agente delega presupuesto a 1–4 sub-misiones (`POST /api/missions/:id/delegate` o herramienta MCP `delegate_budget`), el servidor deriva una clave distinta y emite un **`TOKEN_MISSION` (`al_msn_…`) nuevo por cada misión hija**:
- Cada subagente queda restringido por el datum de su misión hija (menor presupuesto, tope por pago más bajo, subconjunto de destinatarios, vencimiento menor o igual, `may_delegate` / `max_depth` — INV-02).
- Cada misión hija tiene su propio UTxO y su propia clave, lo que permite pagos concurrentes sin contención (`utxo_locks`) y revocación individual.

### 2.4. Un solo servidor MCP con herramientas separadas por token

Tanto el transporte `stdio` (`off-chain/src/mcp/server.ts`) como Streamable HTTP (`off-chain/src/mcp/http.ts`) inspeccionan el token (`al_cli_…` vs `al_msn_…`) y exponen conjuntos de herramientas disjuntos:

- **`TOKEN_CLIENTE` (`al_cli_…`)**: `create_mission`, `list_missions`, `get_mission`, `close_mission`, `revoke_mission_token`, `rotate_mission_token`, `get_balance`, `get_operation`.
- **`TOKEN_MISSION` (`al_msn_…`)**: `get_missions`, `get_mission`, `get_exposure`, `delegate_budget`, `pay`, `get_operation`, `purchase_service`, `close_mission` (solo la propia; ver [ADR-003](ADR-003-autocierre-de-mision.md) §2.1).

> ⚠️ **Alcance recortado para la entrega del hackathon (12/12/2026).** `purchase_service` / x402 y
> `consolidate_treasury` **no se registran** como herramientas MCP y sus rutas REST quedan
> reservadas al administrador: x402 no está operativo (devuelve `X402_DISABLED`) y la
> consolidación firma por fuera del control de reintentos. Las menciones a `purchase` en §2.1 y
> §2.4 describen la capacidad de diseño, no una función disponible en esta versión.

> ⚠️ **Advertencia de seguridad:** `TOKEN_CLIENTE` puede crear misiones con cualquier presupuesto de la Treasury del cliente. Debe quedar en manos de una persona o un orquestador de confianza; los agentes trabajadores deben recibir únicamente un `TOKEN_MISSION`.

### 2.5. Ciclo de vida y seguridad de `TOKEN_MISSION`

- Se almacena únicamente como hash SHA-256 en `api_credentials` (`kind = 'mission'`, `mission_id`, `expires_at`). El texto plano se muestra **una sola vez** al crear o rotar.
- Vence automáticamente con `expiry_ms` de la misión.
- El servicio revoca cada credencial al confirmar la quema y el retorno de la misión correspondiente. El token solo puede pedir el cierre de su propia misión. El servicio procesa automáticamente toda la rama de abajo hacia arriba ([ADR-003](ADR-003-autocierre-de-mision.md) §2.2 y §2.4). El cliente autorizado puede consultar el UUID una vez revocado el token del agente.
- Puede rotarse (`POST /api/missions/:id/token`) o revocarse (`POST /api/missions/:id/token/revoke`) sin tocar el UTxO on-chain.
- Header opcional `x-agent-label` para registrar en la operación qué instancia de agente usó el token (dato de auditoría, no control de seguridad).

### 2.6. Terminología unificada: «Client», no «Owner»

Se reemplaza `owner` por `client` en tokens (`al_cli_…`), rutas (`/api/client/*`, `/api/orgs/:orgId/client-credential`), tipos (`ClientTreasuryRecord`, `clientCredential`), código y especificaciones (`spec/clients.md`, invariantes `CLI-01…09`).

**Única excepción:** los campos del datum y del blueprint on-chain (`owner_pkh`, `owner_return_address`) conservan su nombre para mantener estable la ABI de `blueprint/plutus.json` (regla de oro 1). Significan «la clave de la Treasury del cliente».
