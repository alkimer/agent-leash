# Despliegue y acceso autorizado

Agent-Leash corre en un VPS propio del equipo (Hostinger), **compartido con el proyecto
`medios`** (panel propio, Postgres, Redis). Está aislado de ese proyecto: no usa su usuario,
su nginx, su base ni sus puertos. Ese aislamiento está documentado, no auditado de forma
independiente.

| Pieza | Dónde |
|---|---|
| URL pública (web) | `https://agentleash.neurentia.tech` (HTTPS con certbot) |
| MCP para agentes | `https://mcp-agentleash.neurentia.tech/mcp` (Streamable HTTP, systemd `agent-leash-mcp` en `127.0.0.1:3102`) |
| Usuario de servicio | `agentleash` (sin shell) |
| Código | `/home/agentleash/agent-leash/current` → `releases/<fecha>-<sha>` |
| Datos y secretos | `/home/agentleash/agent-leash/shared/` (fuera del directorio reemplazable) |
| Node | `/opt/node-v22.22.0` (tarball oficial, no toca apt) |
| API | systemd `agent-leash-api`, escucha solo en `127.0.0.1:3101`, `CHAIN_MODE=preprod` |
| Web | build estático `off-chain/frontend/dist`, servido por nginx |
| nginx | sitio propio `/etc/nginx/sites-available/agentleash.neurentia.tech` (el de `medios` no se toca) |
| Base | la que indica `DB_PATH` en `shared/.env` (por defecto `data/agent-leash.sqlite`) |

---

## Acceso autenticado

> **Esto cambió el 12/12/2026 (hallazgo AL-01, decisión 2 del brief de remediación).**
>
> La configuración anterior hacía que **nginx agregara el token admin a cada pedido `/api/`**:
> cualquier visitante anónimo de la URL pública actuaba como operador — podía crear clientes,
> recargar desde la Distributor y crear misiones con destinatarios propios, es decir, mover los
> tADA. Era una decisión explícita de demo, no una filtración, pero convertía tráfico anónimo
> en autoridad administrativa. **Se retira.**

**Requisito operativo.** Esta guía describe la configuración objetivo. La auditoría del 12/12 detectó una diferencia en la configuración alojada. Cambiar el repositorio no modifica el proxy existente. Verificarlo por separado antes de habilitar una demostración.

1. **Ningún usuario anónimo obtiene privilegios de escritura.** La consola de administración
   requiere autenticación independiente compatible con el mecanismo de la API.
2. **El proxy no inyecta credenciales.** Ni nginx en el servidor ni el proxy de Vite en local
   (`off-chain/frontend/vite.config.ts`) agregan el token admin a un pedido sin autorización.
   Quien quiera escribir presenta su propia credencial.
3. **No se publican tokens** en el repositorio, en esta documentación, en capturas ni en el
   pitch. El token admin vive en `shared/data/private/<red>/admin-api-token` con permisos
   `0600` y nunca se imprime en los logs.
4. El endpoint MCP se reserva a tokens acotados (`al_msn_…`, `al_cli_…`); los tokens
   `al_adm_…`, `al_own_…` y `al_agt_…` se rechazan con 401.

### Configuración de nginx para la consola

El siguiente fragmento ilustra una barrera de acceso al sitio. La autenticación Basic y la credencial Bearer de la API comparten la cabecera `Authorization`. Para la consola alojada se necesita una sesión de portal independiente compatible con la identidad que recibe la API. Verificar el flujo efectivo de extremo a extremo antes de distribuir accesos.

```nginx
# /etc/nginx/sites-available/agentleash.neurentia.tech  (extracto)
location / {
    auth_basic           "Agent-Leash";
    auth_basic_user_file /etc/nginx/agentleash.htpasswd;   # htpasswd -c … (fuera del repo)
    root                 /home/agentleash/agent-leash/current/off-chain/frontend/dist;
    try_files            $uri /index.html;
}

location /api/ {
    auth_basic           "Agent-Leash";
    auth_basic_user_file /etc/nginx/agentleash.htpasswd;
    proxy_pass           http://127.0.0.1:3101;
    proxy_set_header     Host $host;
    # NO se agrega ninguna cabecera Authorization acá.
}
```

El cierre de la API en sí (autorización por principal, deny-by-default) lo implementa el
frente Acceso; esta guía cubre el proxy y el despliegue.

### Canal de acceso para evaluadores

El jurado puede evaluar el proyecto de dos maneras, ambas sin que publiquemos secretos:

1. **Instancia propia, sin pedirnos nada** — `just frontend` desde un clon limpio levanta
   el simulador sin archivos privados. Para preprod configurar el proveedor, la base persistente,
   la clave externa de custodia y la credencial del operador según el README.
2. **Consola alojada del equipo** — una vez validado el despliegue se entregan credenciales de duración acotada,
   **a pedido y por un canal privado** (el correo de contacto declarado en el formulario
   oficial del hackathon). No se publican en el repositorio. La organización de demostración
   es desechable y los fondos son tADA de preprod.

---

## Operación

```bash
# Empaquetar localmente desde un SHA y revisar el contenido (no abre conexión):
./deploy-vps.sh package --ref <sha>

# Desplegar a un destino EXPLÍCITO (ya no hay host fijo en el script):
./deploy-vps.sh deploy --target <usuario@host> --ref <sha>

ssh <usuario@host> journalctl -u agent-leash-api -f      # logs
ssh <usuario@host> systemctl restart agent-leash-api     # reiniciar
```

`deploy-vps.sh` (reescrito el 12/12/2026 por los hallazgos AL-34 y AL-25):

- construye el paquete **desde el SHA elegido** con `git archive`, de modo que un archivo
  local ignorado no puede viajar con el código;
- selecciona **explícitamente** las rutas de aplicación y genera dentro del paquete el
  artefacto `off-chain/src/blueprint.generated.ts`, que no está en Git y sin el cual la API
  no arranca (AL-33);
- **aborta** si detecta material sensible —credenciales, `.env` real, bases, respaldos, logs,
  semillas, tokens emitidos— tanto en el commit como en la lista final del paquete, incluso
  si alguien lo versionó por error;
- conserva `.env.example`;
- despliega una **release versionada** en `releases/<fecha>-<sha>` y mueve el enlace
  `current` de forma atómica, con `RELEASE_SHA` dentro de la release;
- mantiene datos y secretos en `shared/` (`.env`, `data/`, `off-chain-data/`), enlazados a
  cada release: el directorio reemplazable no contiene estado;
- comprueba que el usuario de cada unidad pueda ejecutar `tsx` tras instalar dependencias de producción. El ejecutor figura en `dependencies`,
- guarda el destino de `current` antes de cambiarlo, valida las unidades de systemd y analiza el JSON de salud de API y MCP. La URL de MCP se configura con `AGENT_LEASH_MCP_HEALTH_URL` y por defecto apunta a `http://127.0.0.1:3102/health`. Ante un fallo restaura el destino anterior y comprueba ambos servicios otra vez. La reversión del código conserva la base compartida.

### Preparación del servidor (una sola vez)

```bash
mkdir -p /home/agentleash/agent-leash/{releases,shared/data,shared/off-chain-data}
# shared/.env lo crea el operador a mano (chmod 600), nunca se copia desde el repo.
```

### Reemplazar la base del servidor por la local

```bash
./db-snapshot.sh export --encrypted            # paquete cifrado (AES-256-CBC + PBKDF2)
# copiar archivo y .sha256; la frase viaja por otro canal
ssh <usuario@host> systemctl stop agent-leash-api
ssh <usuario@host> 'cd /home/agentleash/agent-leash/current && ./db-snapshot.sh import <paquete>'
ssh <usuario@host> systemctl start agent-leash-api
```

El paquete completo contiene **todas las semillas y el token admin**: quien lo tenga junto
con la frase controla esos fondos. Para compartir solo estado de aplicación usá
`./db-snapshot.sh export --sanitized`, que quita `key_roots` y no incluye `data/private`.

> ⚠️ **Una sola instancia operando.** La base del servidor tiene las mismas semillas que la
> local. Si se opera a la vez desde la máquina de desarrollo y desde el VPS con las mismas
> billeteras, las operaciones chocan (UTxOs ya gastados) y las dos bases divergen. El VPS es
> la instancia principal.

---

## MCP remoto (clientes y misiones)

- Endpoint: `POST https://mcp-agentleash.neurentia.tech/mcp`, sin estado. Cada pedido lleva
  `Authorization: Bearer al_msn_…` (`TOKEN_MISSION`) o `Authorization: Bearer al_cli_…`
  (`TOKEN_CLIENTE`). Ese sitio de nginx **no** inyecta ninguna credencial.
- Herramientas según token ([ADR-002](adr/ADR-002-tokens-por-mision.md),
  [ADR-003](adr/ADR-003-autocierre-de-mision.md)):
  - `TOKEN_CLIENTE` (`al_cli_…`): `create_mission`, `list_missions`, `get_mission`,
    `close_mission`, `revoke_mission_token`, `rotate_mission_token`, `get_balance`,
    `get_operation`.
  - `TOKEN_MISSION` (`al_msn_…`): `get_mission`, `get_exposure`, `delegate_budget`, `pay`,
    `close_mission` (solo la propia misión, ADR-003), `get_operation`.
- `purchase_service` / x402 está **deshabilitado** en esta entrega y no se anuncia como
  capacidad (AL-22): no hay facilitador verificado y el motor real no lo implementa. La
  consolidación de Treasury también queda oculta hasta tener prueba completa (AL-25).
- Claude Code: `claude mcp add --transport http agent-leash https://mcp-agentleash.neurentia.tech/mcp --header "Authorization: Bearer <tu-token>"`
- Conectores de claude.ai (web): requieren OAuth; no implementado todavía.

## Notas del servidor

- Los hooks de certbot (`/etc/letsencrypt/renewal-hooks/{pre,post}/haproxy.sh`) paran/arrancan
  `haproxy`, que no está instalado: dan error 5 en cada emisión/renovación pero no tienen
  efecto. Son previos a Agent-Leash (afectan también a `medios`); no se tocaron.
- No hay CI versionada ni unidades systemd/nginx en el repositorio todavía: siguen siendo
  configuración manual del servidor. Pendiente para producción, junto con rollback ensayado.
