# Agent-Leash

**Autonomía financiera sin perder el control.**

En **Neurentia** desarrollamos Agent-Leash para que puedas asignarle un presupuesto a un agente de IA y decidir de antemano cuánto puede gastar, a quién puede pagar y hasta cuándo. El agente puede delegar parte de ese presupuesto y devolver el remanente cuando termina. Los contratos inteligentes de Cardano hacen cumplir las reglas, independientemente del modelo de IA que uses.

[Probar la demo](#demo-local) · [Conectar un agente](#agentes-y-mcp) · [Ver transacciones](#evidencia-en-preprod) · [Leer el pitch](docs/pitch/PITCH.md) · [Próximos pasos](#hoja-de-ruta)

## ¿Le confiarías a un agente de IA el presupuesto para los regalos de fin de año?

Imaginá que el equipo de Compras de una empresa le hace este pedido a su asistente de IA.

> «Para el sorteo de la fiesta de fin de año necesitamos un televisor, una cafetera y una licuadora. Compará ofertas entre los proveedores aprobados y coordiná la entrega en la oficina antes del viernes. Tenés un máximo de 2 millones de pesos, con envío incluido».

El asistente encuentra una oferta para el televisor. Al momento de pagar, la página del vendedor le pide que transfiera el dinero a una cuenta distinta de la que aprobó la empresa. ¿Qué impide que el agente siga esa instrucción?

**La inteligencia de un agente puede ser probabilística, pero sus límites financieros deben ser determinísticos.**

Con Agent-Leash, Compras crea una **misión** con el presupuesto, las direcciones de pago autorizadas, un máximo por pago y un vencimiento. El agente principal puede asignar hasta 1.200.000 pesos a un subagente para el televisor y 700.000 a otro para la cafetera y la licuadora. Le quedan 100.000 para el envío.

Aunque el agente acepte el cambio de cuenta, el contrato rechaza el pago a una dirección sin autorización. Cuando termina la compra, el agente puede cerrar la misión y el dinero sobrante vuelve a la Tesorería de la empresa. Verificar que lleguen los regalos correctos sigue siendo tarea de Compras.

**Estado del MVP.** Los importes en pesos son ilustrativos. El sistema opera con ADA de prueba (tADA) en la red pública de pruebas de Cardano, `preprod`. Agent-Leash custodia las claves y realiza transferencias directas. El procesamiento de pesos, las compras mediante x402 y la operación en mainnet quedan fuera del MVP.

## Por qué Cardano

El [portal de desarrolladores de Cardano](https://developers.cardano.org/x402/#spending-control) describe cómo un presupuesto depositado en un contrato inteligente puede imponer límites de gasto en la propia red. Agent-Leash aplica esa idea a una jerarquía de agentes. La delegación reduce el saldo de la misión padre y crea saldos independientes para las hijas. El validador comprueba cada transición.

## Demo local

Desde la raíz del repositorio, en Linux con Node.js 22 o superior, npm, `just`, `curl` y `setsid`, ejecutá el siguiente comando.

```bash
just frontend
```

Abrí el [portal del cliente](http://127.0.0.1:5173) y consultá el [estado de la API](http://127.0.0.1:3001/api/health). Sin configuración adicional se inicia el simulador en memoria. El lanzador instala las dependencias, prepara el módulo generado a partir del contrato compilado, comprueba los puertos y verifica que la API informe el modo y la red esperados. El [servidor MCP](#agentes-y-mcp) se inicia por separado.

### De una base vacía a la primera misión (RT-10)

Si la API pide una credencial de operador en preprod local, usá la configurada en `API_AUTH_TOKEN` o la generada en `data/private/preprod/admin-api-token`. Luego pulsá el **icono del insecto** para abrir el modo operador.

1. **Clients** → Escribí el nombre del cliente y pulsá **Crear cliente y wallets**. Se crean la Tesorería y el Sponsor. Pulsá **Copiar** y guardá el `TOKEN_CLIENTE` para configurar el conector MCP.
2. **Vendors** → Completá nombre y descripción. Pegá una dirección de prueba o pulsá **Generar wallet** y guardá la frase de recuperación. Pulsá **Crear vendor**. Repetí para cada proveedor. La URL x402 es opcional.
3. **Client Portal** → Elegí el cliente en **Select Client** e ingresá la clave de demo `1234`. Verificá los saldos de Tesorería y Sponsor. Si faltan fondos, usá **Operación → Recargar cliente**. En preprod, el distribuidor necesita tADA para realizar la recarga.
4. **+ New Mission** → Definí nombre, presupuesto, máximo por pago y vencimiento. Marcá los proveedores en **Allowed Vendors**. Si permitís delegar, elegí **Max Depth**. Pulsá **Create Root Mission** y esperá la confirmación.
5. **Tarjeta de la misión** → Pulsá **Copy** o **Issue & Copy Token** para obtener el `TOKEN_MISSION`. El agente lo usa para pagar, delegar y cerrar esa misión. **Rotate** invalida la credencial anterior.

Usá `just frontend-status` para consultar los procesos y `just frontend-stop` para detenerlos. Los registros se guardan en `logs/api.log` y `logs/frontend.log`. Si un puerto está ocupado, podés cambiarlo con `PORT` o `WEB_PORT`.

### Probar una misión sin fondear billeteras

Una vez instaladas las dependencias, abrí otra terminal en la raíz del repositorio.

```bash
cd off-chain
CHAIN_MODE=memory npx tsx src/cli/demo.ts
```

La demo reparte 100 tADA entre tres hijas y la raíz. Una hija delega a su vez 15 tADA. Después de tres pagos, las cinco misiones conservan **88 tADA** en total. El recorrido incluye seis rechazos previstos, entre ellos un pago por encima del límite y una delegación que intenta ampliar permisos.

La CLI usa su propia base en memoria y ejecuta transacciones individuales. Al cerrar la raíz en este ejemplo, las hijas siguen activas. Para comprobar el **cierre automático de la rama** que coordina la API, usá la [prueba de integración con Yaci](#compilación-y-pruebas).

## Agentes y MCP

El servidor admite `stdio` y HTTP (*Streamable HTTP*). Para levantar el conector HTTP local con la API de `just frontend` en el puerto 3001, ejecutá desde la raíz en otra terminal.

```bash
cd off-chain
AGENT_LEASH_API_URL=http://127.0.0.1:3001/api npx tsx src/mcp/http.ts
```

El servidor escucha por defecto en `http://127.0.0.1:3102/mcp`. Podés comprobar su [estado local](http://127.0.0.1:3102/health). Cada petición HTTP a `/mcp` presenta una credencial en `Authorization: Bearer <token>`. Para un conector remoto, usá la URL HTTPS del servidor desplegado.

### Qué autoriza cada credencial

El **token de cliente** permite mantener configurado el conector entre misiones. El **token de misión** autoriza a actuar sobre una misión concreta. Ambos son credenciales del servicio. El token que el contrato acuña en Cardano identifica la misión en la red y cumple una función distinta.

| Herramientas MCP | Conexión con `TOKEN_CLIENTE` (`al_cli_…`) | Conexión con `TOKEN_MISSION` (`al_msn_…`) |
|---|---|---|
| `get_mission`, `get_exposure`, `get_operation`, `list_operations`, `list_providers` | Consultas de la organización | Consultas dentro del alcance autorizado |
| `list_missions`, `get_balance` | Misiones y saldos del cliente | Sin acceso |
| `get_missions` | Usá `list_missions` | Misión propia y descendientes visibles |
| `pay`, `delegate_budget`, `close_mission` | Cada llamada requiere un `missionToken` válido de la misma organización | Usa por defecto el token de la conexión |
| `consolidate_treasury` | Agrupa UTxO de la Tesorería que contienen solo ADA. El Sponsor paga la comisión si se genera una transacción | Sin acceso |

La creación de raíces y la administración de credenciales se realizan desde el portal o la API, según los permisos. El [servidor MCP](off-chain/src/mcp/server.ts) obtiene el identificador de misión a partir de la credencial. Indicar un `missionId` por sí solo no concede autorización.

### Del pago a la delegación

- **Pago directo.** `list_providers` devuelve proveedores y direcciones. Para usar `pay`, la dirección debe figurar en la lista autorizada de la misión. El contrato transfiere el importe a la billetera del destinatario y conserva el resto en la misión. La confirmación acredita la transferencia. El registro de proveedores no comprueba la entrega de un servicio.
- **Delegación.** Cuando `delegate_budget` confirma la delegación y emite las credenciales, la respuesta incluye en `childMissions` el identificador y el token de cada hija. El agente padre puede entregar a cada subagente su propia credencial. Quien conserve una copia válida podrá usarla.
- **Respuesta perdida.** Conservá el mismo `operationId` y los mismos parámetros. En el motor de red, las credenciales emitidas pueden recuperarse durante cinco minutos si la respuesta sigue en la memoria del mismo proceso. Un reinicio elimina esa copia. Consultá la operación antes de solicitar otra delegación.

### Autocierre y recuperación

Un agente puede cerrar su misión cuando cumple el objetivo o decide que no puede continuar. Solo puede elegir como objetivo la misión de la credencial utilizada. Al cerrar una rama, el servicio incluye automáticamente a sus descendientes abiertos.

1. El coordinador empieza por las hojas y avanza hacia la raíz solicitada. Cada cierre consume una misión, quema su token en Cardano y devuelve el remanente a la dirección fijada al crear la raíz. El servicio firma con la clave del propietario y revoca la credencial de la misión cerrada.
2. Si el estado de una hija es incierto, sus antecesoras esperan. Los cierres ya confirmados se mantienen. El coordinador puede reanudar el trabajo tras un reinicio.
3. Con `async: true`, la API devuelve HTTP 202 si queda trabajo pendiente. Consultá el mismo UUID con `get_operation` o `GET /api/operations/:operationId`. Tras la revocación, el cliente autorizado puede seguir consultando el resultado.

El vencimiento impide nuevos pagos y delegaciones. Para recuperar el remanente hay que cerrar la misión. Ver [ADR-003](docs/adr/ADR-003-autocierre-de-mision.md).

## Configuración y redes (RT-11 a RT-13)

Para personalizar la instalación, copiá [`.env.example`](.env.example) a `.env`. La [guía de instalación](docs/instalacion-local.md) detalla las dependencias.

| Entorno | `CHAIN_MODE` | `NETWORK` | Uso |
|---|---|---|---|
| Simulador | `memory` | `devnet` | Demo local con comisiones y mínimos aproximados |
| Yaci DevKit | `yaci` | `devnet` | Integración en una red local descartable |
| Cardano preprod | `preprod` | `preprod` | Transacciones públicas con tADA |


## Arquitectura y reglas del protocolo

| Componente | Responsabilidad |
|---|---|
| [Validadores Aiken](on-chain/validators/mission.ak) | Verificar las reglas de gasto, delegación, emisión y cierre en Cardano |
| [Blueprint CIP-57](blueprint/plutus.json) | Compartir el contrato compilado con el motor TypeScript |
| [Motor de transacciones](off-chain/src/chain/) | Construir y firmar transacciones con MeshJS y comprobar su confirmación |
| [API REST](off-chain/src/api/) y [MCP](off-chain/src/mcp/) | Autorizar solicitudes, coordinar cierres y conectar agentes |
| [SQLite](off-chain/src/storage/) | Persistir misiones, operaciones, credenciales y claves raíz cifradas en preprod |
| [Portal React y Vite](off-chain/frontend/) | Administrar presupuestos y consultar movimientos |
| [Yaci DevKit](devnet/) | Ejecutar pruebas de integración en una red local |

## Compilación y pruebas

El entorno de referencia utilizó Node.js `24.13.1`, npm `11.8.0`, `just 1.59.0` y Aiken `v1.1.24+bacbeb3`. Para la integración se requieren Docker y Yaci DevKit.

Desde la raíz del repositorio, detené la demo antes de reinstalar las dependencias. Si la API o Vite mantienen archivos abiertos, `npm ci` puede fallar con `ENOTEMPTY`. Mantené la demo detenida hasta que termine `just test` porque la API y el nodo de Yaci usan el puerto 3001 por defecto. Después podés abrir el portal con `just frontend`.

```bash
just frontend-stop &&
  (cd off-chain && npm ci) &&
  (cd off-chain/frontend && npm ci) &&
  just build &&
  CHAIN_MODE=memory INDEXER_URL= just test
```

`just test` ya incluye `just test-integration`. Si dos ejecuciones coinciden, la segunda espera su turno para usar Yaci. Si tenés una red persistente abierta con `just dev`, detenela con Ctrl+C en su terminal antes de probar.

Para ejecutar únicamente una etapa (RT-05 a RT-07), elegí el comando correspondiente con las dependencias instaladas y la demo detenida.

```bash
just test-on-chain
CHAIN_MODE=memory INDEXER_URL= just test-off-chain
(cd off-chain && npm run typecheck)
(cd off-chain/frontend && npm run build)
CARDANO_INIT_REQUIRE_DEVNET=1 just test-integration
```

## Neurentia y el modelo de negocio (RT-14 y RT-17)

Somos **Ariel Niz y Marco Ustarroz**, los dos ingenieros detrás de **Neurentia**. 

Nuestro primer mercado son empresas que delegan compras o contratación de servicios en agentes. Un área de compras podría definir proveedores y presupuestos una vez, revisar los movimientos y recuperar los saldos sin aprobar cada pago manualmente.

Proponemos suscripciones SaaS por organización, suministro opcional de ADA y servicios de integración empresarial. La hipótesis comercial es que el ahorro en tiempo de supervisión justifique el precio del servicio. Para evaluar la rentabilidad necesitamos medir los ingresos por cliente y descontar las comisiones de red que absorbamos, la infraestructura, la custodia y el soporte. El MVP simula precios y recargas. Todavía falta validar la demanda comercial.

A largo plazo aspiramos a conectar compradores, proveedores y prestadores de servicios financieros en la economía de agentes, con un papel análogo al de Mercado Pago en la economía digital. [Leer el pitch completo](docs/pitch/PITCH.md).

## Alcance y límites actuales

- **Custodia.** Agent-Leash administra las claves de Tesorería, Sponsor, distribuidor y agentes. El servicio controla quién puede solicitar operaciones y conserva las claves raíz cifradas en preprod.
- **Política de gasto.** Varios pagos válidos pueden agotar el presupuesto. El propietario debe verificar las direcciones permitidas. El contrato puede excluir la clave del agente, pero desconoce si la misma persona controla otra dirección.
- **Confirmaciones.** Dos operaciones sobre la misma misión compiten por la misma salida. Si una creación, pago o delegación queda en estado incierto, consultá el identificador original antes de reintentar. La API permite conciliar mediante `POST /api/operations/:operationId/reconcile`.

## Hoja de ruta

Estas son las mejoras que queremos evaluar después del MVP.

| Área | Próximo paso |
|---|---|
| Pagos y servicios | Mantener `pay` para transferencias directas y probar `purchase_service` mediante x402 con un facilitador verificado en preprod. Aplicar las mismas reglas de misión y comprobar qué sucede si el pago se confirma y falla la entrega. |
| Credenciales de subagentes | Entregar la credencial directamente al subagente autorizado, reducir su exposición al agente padre y al historial del modelo, y permitir la recuperación tras reinicios. |
| Seguridad y custodia | Incorporar autenticación individual del portal, evaluar KMS o HSM para proteger claves, ensayar rotación y recuperación, y realizar una auditoría independiente antes de operar con valor real. |
| Integración comercial | Evaluar proveedores de pagos en moneda local y activos estables. Verificar cómo aplicar límites, calcular comisiones y devolver saldos para cada activo. |
| Validación del negocio | Ejecutar pilotos con empresas y medir tiempo de aprobación ahorrado, costo por misión, soporte y disposición a pagar por la suscripción. |

