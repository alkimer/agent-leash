# Agent-Leash

**[Probar la demo en línea](https://agentleash.neurentia.tech/)** · En **Select Client**, elegí un cliente e ingresá la contraseña de demo `1234`.

[English](Readme_EN.md) · [Pitch PDF](documentacion/PITCH_ES.pdf) · [Pitch Markdown](documentacion/PITCH_ES.md) · [Demo local](#demo-local) · [Agentes y MCP](#agentes-y-mcp) · [Evidencia](#evidencia-en-preprod)

**Delegá el presupuesto. Limitá el riesgo.**

Una factura manipulada convence a un agente de cambiar la cuenta de pago. ¿Cuánto dinero queda expuesto?

Agent-Leash permite que un agente divida un presupuesto entre subagentes. En Cardano, cada misión hija conserva o restringe los permisos de su padre. El contrato verifica cada operación, incluso si el modelo obedece una instrucción maliciosa.

![Misión de 1.000 tADA. Datos recibe 200, Cómputo 700 y la raíz conserva 100.](documentacion/entrega/assets/mission-ES.png)

## El caso de los 1.000 tADA

Tesorería autoriza a un coordinador a pagar hasta 200 tADA por operación a los proveedores A y B hasta el viernes. El coordinador crea dos misiones hijas con `delegate_budget`. Cada subagente recibe solo su credencial.

El agente de Datos recibe una factura que le pide enviar 40 tADA a B. B está autorizado en la raíz, pero Datos solo puede pagar a A. El contrato rechaza el pago aunque el importe sea válido. Una dirección desconocida también quedaría excluida.

Una *prompt injection* aún podría inducir pagos repetidos a A. Con esa única credencial, el gasto queda limitado a **200 tADA de capital**. Los otros **800 tADA** quedan fuera de su alcance. El Sponsor paga las comisiones aparte. El contrato no valida facturas ni entregas.

## Por qué Cardano

El [portal de Cardano](https://developers.cardano.org/x402/#spending-control) describe un cliente Express que limita cada pago y propone imponer el presupuesto mediante un contrato. Un tope por pago deja abierta otra pregunta. ¿Cuánto pueden gastar varios agentes en conjunto?

Cada misión tiene su propia salida en Cardano. Al delegar, el contrato exige que el saldo retenido y las asignaciones sumen el saldo anterior. Verifica destinatarios, tope por pago, vencimiento y profundidad. Una hija puede volver a delegar solo si la política lo permite.

Consultá la [especificación de las misiones](spec/mission.md) y las [reglas de gasto y delegación](on-chain/lib/mission/).

## Evidencia en preprod

### Contrato de misiones (RT-09)

El [validador de misiones](on-chain/validators/mission.ak) controla el gasto y la emisión y quema de tokens. Como ambas funciones usan el mismo script, su hash coincide con el *policy ID*. Podés comparar estos valores con el [manifiesto de preprod](config/preprod.json).

| Identificador | Valor en Cardano preprod |
|---|---|
| Dirección del contrato | `addr_test1wqxu6arwn46zy6usrqm3t4kmdjd4ld0x3m6cg85qhv2adcge4xw3t` |
| Hash del script y *policy ID* | `0dcd746e9d74226b90183715d6db6c9b5fb5e68ef5841e80bb15d6e1` |

### Creación, pago y cierre (RT-08)

En esta prueba, la misión recibió 5 tADA, pagó 1 tADA a un proveedor autorizado y devolvió 4 tADA a la Tesorería.

| Operación | Bloque | Transacción en Cardanoscan |
|---|---:|---|
| Crear la raíz y emitir su token | 5517022 | [`e0cdb2a504…`](https://preprod.cardanoscan.io/transaction/e0cdb2a5048ee0bf8dd73298ade18c28a85e5754d742ff5becc7aa9b993b1fdf) |
| Pagar al proveedor | 5517023 | [`37d9fd787c…`](https://preprod.cardanoscan.io/transaction/37d9fd787cf8c487aca8ec8efe315d82f8c65a308e02fd27ffd9927eb74eda8f) |
| Cerrar la misión y quemar su token | 5517024 | [`e70433b158…`](https://preprod.cardanoscan.io/transaction/e70433b158f110514991778c4532cf7e911ef087369848e089b332f4b3605345) |

### Delegación y cierre de NAVIDAD-2026

En otra prueba, la raíz delegó 10 tADA por hija. La [primera transacción](https://preprod.cardanoscan.io/transaction/c892b0ff02059df54f50c7a93257b008a80e4d0f56e88e966824d258f9e97995) creó cuatro hijas y la [segunda](https://preprod.cardanoscan.io/transaction/34246653f6a948f0fbf6dbabad8540a160e4e73c2a6da9a12e9fdcf0c60eb3e6) creó otras tres. Cada hija recibió su propio token.

Al cerrar, las siete hijas devolvieron 10 tADA cada una y la raíz devolvió 80 tADA. La auditoría interna del 12 de diciembre de 2026 verificó **8 cierres en varias tandas, 150 tADA devueltos y 8 credenciales revocadas**. Las comisiones de cierre sumaron 4,736568 tADA.

| Misión | Bloque en preprod | Transacción en Cardanoscan |
|---|---:|---|
| Microondas | 5520797 | [`4ca125e158…`](https://preprod.cardanoscan.io/transaction/4ca125e15808ba0c0953d1e9ff13ac8f7d6f4724cd5139b564866bb87c2b3b9b) |
| Cafetera | 5520798 | [`f9d4bbc16a…`](https://preprod.cardanoscan.io/transaction/f9d4bbc16a3fd00e27f2212fd42928f8ed6915bd32255d49660a787a19a8dfdc) |
| Lavarropas | 5520824 | [`3aaabbedda…`](https://preprod.cardanoscan.io/transaction/3aaabbeddac6aee43a2336c04467642b3d0dcb9e7bb0e21a3c90e117cf5ed632) |
| Televisor | 5520847 | [`b7c8731685…`](https://preprod.cardanoscan.io/transaction/b7c8731685a00299258c571c2715935a7843320bc751ef4e2b290a4402c5c2ad) |
| Aire-Acondicionado | 5520848 | [`a607e34def…`](https://preprod.cardanoscan.io/transaction/a607e34defb901fccc7ee1e69caf60afa0a3173ae032f76e0cdcaec9b8631411) |
| Heladera | 5521213 | [`bc4be66c9f…`](https://preprod.cardanoscan.io/transaction/bc4be66c9f2fdd2df2cbf32252250858fd18df18f21654e2d212e3148a36a4b6) |
| Licuadora | 5521216 | [`f821e12b27…`](https://preprod.cardanoscan.io/transaction/f821e12b27ae07a99ac7dc21dd2cb62366ca66f64842ef0a3fe796d03179b64b) |
| NAVIDAD-2026 | 5521217 | [`ac32d79a7a…`](https://preprod.cardanoscan.io/transaction/ac32d79a7ae7e2cb7b4a3a707c61a69d1b32c4d6991ae170e82b082e84acd936) |

En una prueba separada con Yaci (T22), el validador `mission.spend` rechazó un pago excesivo. El constructor de transacciones detuvo un intento de usar una credencial hija contra la raíz. El caso de la factura es ilustrativo.

El MVP admite transferencias directas de tADA en preprod, con claves bajo custodia del servicio. El agente solicita el cierre y el servicio firma como propietario para devolver el saldo a la dirección preestablecida. La API coordina el cierre de cada rama desde las hojas.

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

El vencimiento impide nuevos pagos y delegaciones. Para recuperar el remanente hay que cerrar la misión.

## Configuración y redes (RT-11 a RT-13)

Para personalizar la instalación, copiá [`.env.example`](.env.example) a `.env`. En preprod configurá el acceso al proveedor, la autenticación administrativa y `KEY_ROOT_SECRET_FILE` con la ruta absoluta de la clave externa existente (0600). Respaldala por separado. Nunca la sobrescribas. Conservá los endpoints administrados por el proveedor.

| Entorno | `CHAIN_MODE` | `NETWORK` | Uso |
|---|---|---|---|
| Simulador | `memory` | `devnet` | Demo local con comisiones y mínimos aproximados |
| Yaci DevKit | `yaci` | `devnet` | Integración en una red local descartable |
| Cardano preprod | `preprod` | `preprod` | Transacciones públicas con tADA |


Un modo desconocido impide el arranque. Mainnet está deshabilitada. Si falta el blueprint, el módulo generado permite iniciar en modo degradado y se rechaza la firma real.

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

## Aportes del equipo y componentes reutilizados (RT-15)

Durante el hackathon, el equipo de Neurentia desarrolló el [contrato de misiones](on-chain/validators/mission.ak) y sus [reglas de delegación y gasto](on-chain/lib/mission/), el motor de transacciones, la API REST, el servidor MCP, el [cierre en cascada](off-chain/src/api/close-cascade.ts) con recuperación tras reinicios y el portal del cliente. También escribió las pruebas del protocolo, incluido el [recorrido completo en Yaci](off-chain/tests/e2e/mission-yaci.test.ts).

| Componente preexistente | Uso en Agent-Leash |
|---|---|
| [`cardano-init`](https://github.com/input-output-hk/cardano-init) | Generó la estructura inicial del proyecto, las recetas de `just` y el [ejemplo GiftCard](on-chain/validators/giftcard.ak) con su [código TypeScript](off-chain/src/contract.ts) y sus pruebas. |
| [Aiken y su biblioteca estándar](on-chain/aiken.toml) | Compilación y pruebas de los validadores, generación del blueprint CIP-57. |
| [ContractsLibrary](https://github.com/input-output-hk/contracts-library-aiken) v0.2.0 (Apache-2.0) | La [política de misión](on-chain/lib/mission/policy.ak) usa `is_authorized` para comprobar la autorización de las firmas. |
| [MeshJS](https://meshjs.dev) y [Demeter](https://demeter.run) | MeshJS permite construir y firmar transacciones. Demeter proporciona acceso a preprod mediante una API compatible con Blockfrost. |
| [Yaci DevKit](https://devkit.yaci.xyz) | Red local descartable para las pruebas de integración. |
| [SDK de MCP, TypeScript, Express, Zod y better-sqlite3](off-chain/package.json) | Conexión con agentes, API HTTP, validación de solicitudes y persistencia en SQLite. |
| [React, Vite, Vitest y Testing Library](off-chain/frontend/package.json) | Interfaz web, compilación y pruebas del portal. |

Consultá las versiones y licencias de los paquetes de npm en los archivos de bloqueo del [backend](off-chain/package-lock.json) y del [portal](off-chain/frontend/package-lock.json).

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

`just test` ya incluye `just test-integration`. Si dos ejecuciones coinciden, la segunda espera su turno para usar Yaci. Si tenés una red persistente abierta con `just -f devnet/Justfile dev`, detenela con Ctrl+C en su terminal antes de probar.

Para ejecutar únicamente una etapa (RT-05 a RT-07), elegí el comando correspondiente con las dependencias instaladas y la demo detenida.

```bash
just test-on-chain
CHAIN_MODE=memory INDEXER_URL= just test-off-chain
(cd off-chain && npm run typecheck)
(cd off-chain/frontend && npm run build)
CARDANO_INIT_REQUIRE_DEVNET=1 just test-integration
```

## Quién paga y por qué

Nuestro primer cliente objetivo es el responsable de Tesorería de una organización que ya paga en ADA a proveedores recurrentes y quiere delegar pagos en agentes. Hoy puede revisar cada solicitud manualmente. Con Agent-Leash define límites por misión y revisa excepciones y saldos.

Proponemos cobrar una suscripción por organización por la operación del servicio, las credenciales, la conciliación y el soporte. La integración inicial se cotizaría aparte. El modelo excluye el capital administrado y los ingresos por suministro de ADA.

## Economía por cliente

Ejercicio hipotético en USD por mes. Con una tarifa de 300 y un costo variable de 100 por cuenta, cada organización aporta 200 para cubrir 10.000 de costos fijos. El equilibrio se alcanza con **50 organizaciones**. Si el costo variable sube a 150, hacen falta 67.

| Organizaciones | Ingresos | Costos totales | Resultado operativo |
|---:|---:|---:|---:|
| 25 | 7 500 | 12 500 | −5 000 |
| 50 | 15 000 | 15 000 | 0 |
| 100 | 30 000 | 20 000 | +10 000 |

Proponemos contactar integradores de agentes del ecosistema Cardano para conseguir tres pilotos de 30 días en preprod. Mediremos horas ahorradas, comisiones absorbidas, soporte, costos de custodia e intención de contratar. A USD 30 por hora, el cliente debe ahorrar 10 horas al mes para cubrir la tarifa solo con tiempo.

## Alcance y próximos pasos

Antes de operar con valor real, priorizamos la conciliación tras fallos, la entrega segura de credenciales y una auditoría independiente. Las compras x402 y mainnet quedan fuera del MVP. Precios, costos y demanda siguen sin validar.

Si una operación queda en estado incierto, consultá su identificador antes de reintentar. La API admite `POST /api/operations/:operationId/reconcile`.

## Hoja de ruta

Estas son las mejoras que queremos evaluar después del MVP.

| Área | Próximo paso |
|---|---|
| Pagos y servicios | Mantener `pay` para transferencias directas y probar `purchase_service` mediante x402 con un facilitador verificado en preprod. Aplicar las mismas reglas de misión y comprobar qué sucede si el pago se confirma y falla la entrega. |
| Credenciales de subagentes | Entregar la credencial directamente al subagente autorizado, reducir su exposición al agente padre y al historial del modelo, y permitir la recuperación tras reinicios. |
| Seguridad y custodia | Incorporar autenticación individual del portal, evaluar KMS o HSM para proteger claves, ensayar rotación y recuperación, y realizar una auditoría independiente antes de operar con valor real. |
| Integración comercial | Evaluar proveedores de pagos en moneda local y activos estables. Verificar cómo aplicar límites, calcular comisiones y devolver saldos para cada activo. |
| Validación del negocio | Ejecutar pilotos con empresas y medir tiempo de aprobación ahorrado, costo por misión, soporte y disposición a pagar por la suscripción. |

**Neurentia** · Ariel Niz & Marco Ustarroz · Cardano DevX Hackathon 2026
