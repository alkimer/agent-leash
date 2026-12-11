# Despliegue en el VPS (Hostinger)

Agent-Leash corre en el VPS `srv2053243` (179.199.157.214), **compartido con el proyecto `medios`**
(panel `medios.neurentia.tech`, Postgres, Redis). Está aislado de ese proyecto: no usa su usuario, su
nginx, su base ni sus puertos.

| Pieza | Dónde |
|---|---|
| URL pública (web) | `https://agentleash.neurentia.tech` (DNS A → 179.199.157.214, HTTPS con certbot) |
| MCP para agentes | `https://mcp-agentleash.neurentia.tech/mcp` (Streamable HTTP, systemd `agent-leash-mcp` en `127.0.0.1:3102`) |
| Usuario de servicio | `agentleash` (sin shell) |
| Código | `/home/agentleash/agent-leash` |
| Node | `/opt/node-v22.22.0` (tarball oficial, no toca apt) |
| API | systemd `agent-leash-api`, escucha solo en `127.0.0.1:3101`, `CHAIN_MODE=preprod` |
| Web | build estático `off-chain/frontend/dist`, servido por nginx |
| nginx | sitio propio `/etc/nginx/sites-available/agentleash.neurentia.tech` (el de `medios` no se toca) |
| Base | `off-chain/data/agent-leash.sqlite` (copiada del entorno local con `db-snapshot.sh`) |
| Secretos | `.env` (Demeter, chmod 600) y `data/private/preprod/` (token admin, mnemónicas) |

## Acceso: ABIERTO A TODOS (decisión del 11/12/2026)

nginx agrega el token admin a cada pedido `/api/`: **cualquiera con la URL tiene acceso de admin**.
Puede crear clientes, recargar desde la Distributor y crear misiones con destinatarios propios, o
sea, mover los tADA. Es testnet. Para cerrarlo, alcanza con agregar `auth_basic` en ese sitio de nginx.

## Operación

```bash
./deploy-vps.sh                                   # actualizar código + reiniciar (no toca base ni secretos)
ssh root@179.199.157.214 journalctl -u agent-leash-api -f      # logs
ssh root@179.199.157.214 systemctl restart agent-leash-api     # reiniciar
```

Reemplazar la base del servidor por la local: `./db-snapshot.sh export`, copiar el paquete,
`systemctl stop agent-leash-api`, `sudo -u agentleash API_PORT=3101 ./db-snapshot.sh import <paquete>`
en `/home/agentleash/agent-leash` y `systemctl start agent-leash-api`.

⚠️ **Una sola instancia operando.** La base del servidor tiene las mismas semillas que la local. Si se
opera a la vez desde la Mac y desde el VPS con las mismas billeteras, las operaciones chocan (UTxOs ya
gastados) y las dos bases quedan con datos distintos. El VPS es la instancia principal.

## MCP remoto (clientes y misiones)

- Endpoint: `POST https://mcp-agentleash.neurentia.tech/mcp`, sin estado. Cada pedido lleva
  `Authorization: Bearer al_msn_…` (`TOKEN_MISSION`) o `Authorization: Bearer al_cli_…`
  (`TOKEN_CLIENTE`). Ese sitio de nginx **no** inyecta el token admin. Tokens `al_adm_…`, `al_own_…`
  y `al_agt_…` son rechazados (401).
- Herramientas según token (ADR-002):
  - `TOKEN_CLIENTE` (`al_cli_…`): `create_mission`, `list_missions`, `get_mission`, `close_mission`, `revoke_mission_token`, `rotate_mission_token`, `get_balance`, `get_operation`.
  - `TOKEN_MISSION` (`al_msn_…`): `get_missions`, `get_mission`, `get_exposure`, `delegate_budget`, `pay`, `get_operation`, `purchase_service`.
- Claude Code: `claude mcp add --transport http agent-leash https://mcp-agentleash.neurentia.tech/mcp --header "Authorization: Bearer al_msn_…"`
- Conectores de claude.ai (web): requieren OAuth; no implementado todavía.

## Notas del servidor

- Los hooks de certbot (`/etc/letsencrypt/renewal-hooks/{pre,post}/haproxy.sh`) paran/arrancan `haproxy`,
  que no está instalado: dan error 5 en cada emisión/renovación pero no tienen efecto. Son previos a
  Agent-Leash (afectan también a `medios`); no se tocaron.
