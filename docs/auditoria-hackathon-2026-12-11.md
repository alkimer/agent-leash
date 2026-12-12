# Auditoría de Agent-Leash para Cardano DevX Hackathon 2026

**Corte del 11 de diciembre de 2026 · Revisión técnica y de entrega · Uso interno del equipo**

## Dictamen

**Corregir antes de presentar este SHA.** El validador tiene una base sólida y el proyecto compila desde una copia limpia. El principal problema es que la API, el panel y las pruebas sostienen reglas distintas sobre el mismo dinero. La suite obligatoria falla y el panel puede enviar una orden de pago para una misión diferente de la visible.

La propuesta más defendible ante el jurado es **reservar un presupuesto por tarea y poder subdividirlo sin ampliar permisos**, con una prueba de pago permitido, otra de rechazo y devolución del remanente. El equipo ya tiene evidencia para parte de ese recorrido. La prueba publicada de preprod cubre creación, pago y cierre por CLI. Todavía falta demostrar la delegación y el recorrido desde la interfaz con el motor custodio.

| Orden | Decisión para la entrega | Evidencia de que quedó resuelta |
|---|---|---|
| 1 | Fijar quién autoriza el cierre y qué ocurre con las hijas | REST, MCP, demo y pruebas coinciden. Pasan los cuatro casos en rojo. |
| 2 | Fijar la misión del modal y distinguir los estados de pago | Un refresco nunca cambia el origen de una orden abierta. Un resultado incierto conserva el identificador. |
| 3 | Aislar la administración y exigir una base persistente en preprod | Una visita pública carece de privilegios de operador. Tras reiniciar se recuperan las mismas direcciones. |
| 4 | Corregir publicación, vigencia y manifiesto | Una delegación cumple la política de privacidad y el plazo más corto. API y Mesh anuncian el mismo script. |
| 5 | Ensayar el SHA desde cero | `just build`, `just test` con Yaci, frontend con un comando y una misión completa con evidencias verificables. |

## Alcance y método

Revisé `agent-leash/` en **`517a5cb50aea08ea607840e32fc1dc4c5ea02e44`** y su árbol de trabajo. El ZIP de evaluación coincide byte a byte con los **141 archivos versionados** en su estado local al inicio. Incluye además `off-chain/src/blueprint.generated.ts`, documentación externa y `test-services/`. La consolidación de Treasury ocupa cinco archivos modificados sin commit en API, Mesh y MCP. **El SHA y el ZIP difieren.** No asumí que el ZIP sea la entrega oficial.

Tres revisiones en paralelo cubrieron contrato y transacciones, API y persistencia, e interfaz e integraciones. Contrasté los resultados con [la especificación de misiones](../spec/mission.md), [clientes](../spec/clients.md), [ADR-001](adr/ADR-001-modelo-custodio.md), [ADR-002](adr/ADR-002-tokens-por-mision.md), [el plan](plan-implementacion.md), [pendientes](../pendings-v1.md), las guías operativas y los documentos del directorio hermano `documentacion/`. Para el alcance del producto tomé como referencia `idea/Agent-Leash_MVP_Diseno.md` y `Agent-Leash_v2.md`, dando prioridad a las decisiones posteriores de custodia y tokens. Para la entrega usé las diapositivas 10 y 15 del kickoff y la síntesis local de requisitos RT-01 a RT-17.

Las rutas con líneas parten de `agent-leash/`. **Reproducido** significa observado en pruebas locales. **Lectura** indica una conclusión del código. **Documentado** señala una declaración del equipo. Las prioridades P0, P1 y P2 expresan urgencia para la demo y la entrega. No constituyen una puntuación oficial ni una certificación de seguridad. No accedí a la base operativa, secretos, VPS ni a la red preprod. Las pruebas de cadena usaron una devnet local desechable.

## Qué se ejecutó

Entorno de prueba con Node 24.13.1, Aiken 1.1.24, Just 1.59.0 y Yaci DevKit 0.12.0. Usé copias temporales sin `.env`, datos del operador ni claves reales. Repetí la compilación con los archivos versionados actuales sin `node_modules` ni `on-chain/build` previos.

| Comprobación | Resultado observado |
|---|---|
| `just build` | Pasa. El blueprint regenerado coincide byte a byte con las dos copias versionadas. La receta no compila el frontend. |
| Aiken dentro de `just test` | 27 comprobaciones correctas, 0 advertencias. 21 de `mission`, 1 de `mission/types` y 5 de GiftCard. |
| `INDEXER_URL= just test` | **Falla** en off-chain antes de iniciar la fase de devnet. De 83 pruebas, 78 pasan, 4 fallan y 1 se omite. Mismo resultado de Vitest sobre el SHA limpio. |
| `CARDANO_INIT_REQUIRE_DEVNET=1 just test-integration` por separado | Yaci y el smoke básico pasaron en tres ejecuciones. En el SHA pasó GiftCard y quedaron los 4 fallos. En dos repeticiones del árbol actual hubo 5 fallos, incluidos los mismos 4 y un `Topup failed` del faucet de GiftCard, una vez en 10.000 y otra en 10 ADA. No se aisló la causa de esa variación. |
| `off-chain` · `npm run typecheck` y `npx tsx src/cli/demo.ts` | Pasan. La demo deja cuatro descendientes activos tras cerrar la raíz. Su lógica de cierre difiere de la API. |
| `off-chain/frontend` · `npm ci` y `npm run build` | Pasan. En Chromium con respuestas controladas reproduje el cambio de misión y el aviso de éxito para `UNKNOWN`. |
| `../test-services` · `npm run build` y `npm test` | Pasan 13 pruebas en 4 archivos del proveedor independiente. El facilitador de pruebas es simulado. |
| TypeScript con `--noEmit --noUnusedLocals --noUnusedParameters` | Frontend sin diagnósticos. En off-chain aparecen 3 importaciones sin usar. Es un control adicional. |

### Los cuatro fallos estables y su causa

| Prueba en `off-chain/` | Esperado | Observado |
|---|---|---|
| `src/api/orgs.test.ts:251–261` | El token de misión recibe 403 al solicitar cierre | HTTP 200 |
| `tests/integration/full-flow.test.ts:238–260` | Cerrar raíz deja hijas activas | La primera hija ya figura `CLOSED` |
| `tests/integration/full-flow.test.ts:263–273` | El primer pago desde D da 200 antes de probar el reintento | 409. El escenario anterior ya cerró D |
| `tests/integration/dual-wallets.test.ts:507–512` | El retorno neto por B es menor que 80 tADA por la comisión | 94,5 tADA al incluir el cierre de la descendiente |

**Experimento de diagnóstico.** En una copia descartable quité únicamente el recorrido de descendientes del simulador. Se resolvieron los tres fallos de integración y pasó a fallar `src/api/api.test.ts:473–551`, que exige la cascada. Al restringir también el cierre a cliente y administrador pasó `orgs.test.ts` y falló `tests/integration/mcp.test.ts:422–440`, que exige autocierre. Ambas variantes dieron 80 aprobadas, 2 fallidas y 1 omitida. Esto confirma dos contradicciones independientes. El código del repositorio quedó intacto.

## P0 · Antes de la demo

### 01. El cierre mezcla permisos y alcance · Reproducido

El diseño F05, E2E-07 y la línea 333 del MVP definen cierre individual. `spec/clients.md:20–25,49–54` y ADR-002 §2.4 reservan el cierre al cliente o administrador. En cambio, `off-chain/src/api/access.ts:68–76,265–275` admite la ruta para misión y agente legado. `src/mcp/server.ts:186–204` dentro de off-chain expone `close_mission` y dice que la misión cierra solo la propia.

Los controladores recorren el subárbol en `off-chain/src/api/app.ts:2017–2121` y `real-engine.ts:932–1024`. Pueden revocar varias credenciales y generar varias comisiones. Un fallo intermedio puede dejar solo parte de la rama cerrada. La interfaz ofrece un único botón `Close` en `off-chain/frontend/src/App.tsx:1107–1110`. La Treasury sigue firmando y recibiendo el remanente. El problema es **quién puede pedir al servidor que firme y cuántas misiones afecta**. Aiken limita cada transacción individual en `on-chain/validators/mission.ak:127–157`.

**Recomendación histórica sustituida el 12/12.** [ADR-003](adr/ADR-003-autocierre-de-mision.md) permite el autocierre y exige al servicio cerrar automáticamente la rama. En `94a9a9b` falta restaurar la cascada. Probar por separado el objetivo directo autorizado, el efecto en hijas y nietas y la recuperación tras un fallo parcial. Dar a la prueba de idempotencia su propia misión activa.

### 02. El panel puede pagar desde otra misión · Reproducido en Chromium

Abrí el pago de A con dos misiones activas, ambas con el mismo proveedor y saldo suficiente. En el refresco de seis segundos la respuesta pasó a contener únicamente B. El diálogo seguía mostrando A y su saldo. Al confirmar, el navegador generó **`POST /api/missions/<id de B>/pay`**. Intercepté la solicitud en el navegador. No hubo transferencia.

`off-chain/frontend/src/App.tsx:329–359,889–894,2298–2335` conserva la misión visible en `payModalTarget` y cambia automáticamente `payMissionId` y el destinatario si desaparece la selección. `handlePay` envía `selectedPayMission.id` en la línea 635.

**Corrección y prueba.** Fijar organización, misión y destinatario al abrir. Leer los datos actualizados de esa misma identidad. Si deja de estar activa o cambia el cliente, bloquear la confirmación y explicar el motivo. Repetir el escenario esperando cero solicitudes. Descartar también respuestas tardías de otra organización en `App.tsx:264–323`.

### 03. Una respuesta exitosa puede esconder un pago incierto · Reproducido y lectura

Ante una respuesta `ok: true` con `paymentState: UNKNOWN`, Chromium mostró **“Payment UNKNOWN” con estilo de éxito**, cerró el modal y renovó el UUID. Ocurre en `off-chain/frontend/src/App.tsx:635–654`. Creación, delegación y cierre presentan el mismo patrón en 512–516, 755–760 y 877–880. El motor real puede devolver `ok` con estado `REJECTED` o `UNKNOWN` en `off-chain/src/api/real-engine.ts:369–422,715–716`.

**Corrección y prueba.** Mostrar éxito solo para `CONFIRMED`. Para estados pendientes o ambiguos, conservar `operationId`, monto, destino y hash, consultar el estado y evitar nuevos envíos automáticos. Para rechazo, explicar el motivo. Cubrir los tres resultados en navegador y MCP. No observé un cobro duplicado.

### 04. Administración pública y custodia recuperable · Documentado y lectura

- `docs/deploy-vps.md:20–24` declara que el proxy público agrega privilegios administrativos a cada visitante. El proxy local hace algo similar en `off-chain/frontend/vite.config.ts:9–42`. Si el despliegue conserva esa configuración, un visitante puede alterar la demo y mover tADA. Separar una demostración limitada con datos descartables de la consola autenticada. Probar acceso anónimo denegado a escrituras administrativas. [Guía de autorización de OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html).
- Sin `DB_PATH`, `off-chain/src/api/server.ts:207–213,245–252` usa SQLite en memoria incluso en preprod. `chain/custody.ts:63–79` y `storage/repository.ts:1711–1724` crean las raíces ausentes. Un reinicio de esa configuración pierde la capacidad de derivar las mismas claves. La plantilla sí trae una ruta relativa. Exigir almacenamiento persistente y verificar las mismas direcciones tras reiniciar, sin imprimir secretos.
- `off-chain/src/storage/schema.ts:202–214` guarda semillas en claro. `db-snapshot.sh:7–15,23–40` empaqueta base y datos privados sin cifrar y presupone una ruta fija distinta de la ruta propuesta en `docs/instalacion-local.md:94`. Para clientes custodiados, `off-chain/src/cli/close-mission.ts:5–9,66–96` necesita SQLite. La recuperación independiente de la base del README se limita a claves externas del smoke. Unificar la ruta, separar la gestión de secretos, cifrar copias y ensayar restauración aislada. [Guía de recuperación de OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html#29-downtime-break-glass-backup-and-restore).

### 05. Delegate puede publicar información que el registro considera privada · Lectura

`off-chain/src/shared/schemas.ts:201–208` acepta `details`. El controlador real en `api/real-engine.ts:725–833` pasa la solicitud al constructor, pero omite `checkPublication` y no pasa los detalles al registro ni a la reconciliación. `chain/mesh-builder.ts:644–652` adjunta CIP-20 cuando se solicita. Así, si el solicitante pide publicar y la configuración lo prohíbe, la transacción puede llevar metadatos mientras la API registra `NOT_REQUESTED`. El simulador sí controla la política en `api/app.ts:1353–1374`.

Además, `real-engine.ts:400–420` guarda la verificación sin copiar `publishedMetadata`, que devuelve `app.ts:676–704`. Las recargas agregan identificadores de cliente y recarga por una vía separada en `real-engine.ts:1202–1208`. Allí `mesh-builder.ts:782–784` corta caracteres con `slice` aunque el límite interno se mide en bytes UTF-8.

**Corrección y prueba.** Aplicar una única política previa al armado, pasar el mismo objeto a registro y reconciliación y guardar lo observado. Cubrir en ambos motores publicación prohibida, privada, verificada y discrepante, con texto multibyte. Acordar explícitamente la visibilidad de los identificadores de recarga.

### 06. El manifiesto combina un hash real con una dirección simulada · Reproducido

Consulté `GET /api/manifest` con el proveedor de prueba del motor real y comparé el resultado con `getAppliedMissionScript()` ejecutado localmente. El hash de política y el del blueprint coinciden con el archivo. La dirección y los límites difieren.

| Dato | `config/preprod.json:8–18` | API | Mesh aplicado |
|---|---|---|---|
| Dirección del script, abreviada | `addr_test1wqxu…4xw3t` | `addr_test1wqag…t2kla` | `addr_test1wqxu…4xw3t` |
| Máximo raíz anunciado | 1.000 tADA | 50.000 tADA | No corresponde |
| Comisión máxima anunciada | 5 tADA | 2 tADA | No corresponde |

`off-chain/src/api/app.ts:247–255,883–904` toma la dirección por defecto de `chain/codec.ts:23–27`. El servidor no le inyecta la aplicada. La ruta real de construcción usa `chain/mesh-codec.ts:37–56`. Esto afecta el descubrimiento del script por terceros. No encontré evidencia de que el constructor enviara allí los fondos.

**Corrección y prueba.** Derivar dirección y política del mismo script, validar la configuración al arrancar y aplicar los límites antes de firmar. Ampliar `off-chain/tests/contract/manifests.test.ts:9–30` para comparar valores efectivos y probar una operación justo por encima del límite.

## P1 · Fiabilidad de las operaciones

En esta sección, las rutas cortas parten de `off-chain/src/`. Los casos son de lectura de código salvo donde se indica una reproducción.

### 07. Un reintento vuelve a crear cuentas · Reproducido

Extendí temporalmente el escenario de `api/real-engine.test.ts:20–84` con billeteras vacías. Repetí dos veces el mismo `CreateRoot` de 10 tADA sin `agentId`, con un destinatario válido, vencimiento absoluto y el mismo UUID.

| Momento | Respuesta | Filas devueltas por `store.listAgents(orgId)` |
|---|---|---:|
| Inicial | Un agente del escenario | 1 |
| Primer intento | HTTP 400 · `INSUFFICIENT_FUNDS` | 2 |
| Mismo pedido | HTTP 200 · operación `FAILED` | 3 |

No se envió ninguna transacción. `api/real-engine.ts:187–199,494–512,763–790` asigna cuentas antes de comprobar idempotencia en 442–460. El cierre llama a `liveMission` antes de consultar el resultado previo en 891–917, de modo que un cierre ya confirmado puede responder que la misión está inactiva. En MCP, `mcp/server.ts:253–276` recalcula el vencimiento relativo y cambia el contenido del pedido aunque se reutilice el UUID.

**Corrección.** Tras autorizar, identificar la intención por actor, operación y contenido estable. Devolver el resultado previo antes de derivar claves o comprobar saldos mutables. Asociar cuentas a operación y ordinal. Persistir una única fecha absoluta. Exigir que un reintento no cree cuentas, comisiones ni tokens adicionales y que nunca vuelva a mostrar un secreto emitido.

### 08. La confirmación puede dejar a SQLite y la cadena en desacuerdo

| Punto del flujo | Comportamiento observado en el código | Prueba de aceptación propuesta |
|---|---|---|
| Envío y espera | `chain/settlement.ts:77–129` convierte errores de envío en fallo y una serie de ausencias en rechazo. `api/real-engine.ts:369–422,462–472` guarda el hash después de sondear y reconciliar, y libera el bloqueo en `finally`. No encontré llamadas a `reconcileOperation`. | Simular pérdida de respuesta después de aceptar la transacción y reinicio durante el sondeo. Conservar hash, estado incierto y reserva. Resolver sin reenviar. |
| Confirmación | `chain/provider.ts:663–696` interpreta HTTP 200 como confirmación sin comprobar el resultado de ejecución. `settlement.ts:94–100` admite incluso datos confirmados nulos. | Con una respuesta incompleta o un contrato inválido, impedir que se registre un pago exitoso. Registrar por separado el efecto sobre garantía y comisión. |
| Salida vigente | `chain/provider.ts:523–597` consulta las mismas salidas históricas para `getUtxo` y `getTxOutputs`. No comprueba consumo y solo hace una consulta por dirección. | Modelar una salida gastada por la CLI y varias páginas. Reconciliar la misión por token y referencia vigente. |
| Cierre y actualización | `api/real-engine.ts:932–948` convierte falta de información de una descendiente en cierre con saldo cero y revocación. En 290–334, 567–588 y 844–856 puede faltar una salida tras confirmar. Se emiten credenciales de hijas por IDs esperados. | Simular demora del índice. Exigir evidencia del cierre y todas las salidas esperadas antes de emitir credenciales. Mantener visible la sincronización pendiente. |

El diseño MVP ya prevé DB-08 y DB-12. Usar una operación persistente por etapas y un proceso de reconciliación al arrancar. El contrato de referencia de [Blockfrost](https://raw.githubusercontent.com/blockfrost/openapi/master/openapi.yaml) distingue `valid_contract` y `consumed_by_tx`. Verificar qué expone el proveedor efectivo y definir qué hacer si falta esa información. No se observó pérdida de fondos.

### 09. Una política hija válida puede producir una transacción fuera de plazo

`chain/mesh-builder.ts:51,267–280,550–552,626,657–658` fija el fin de validez con el vencimiento del padre y una ventana de 900 slots. `on-chain/lib/mission/policy.ak:72–76,123–126` exige que el intervalo termine a tiempo para cada hija. Con un padre que vence en una hora y una hija en cinco minutos, el constructor puede superar el plazo de la hija.

**Corrección.** Usar el mínimo entre la ventana de red y todos los vencimientos, y rechazar un límite ya pasado respecto del slot actual. Probar dos hijas en ambos órdenes, una próxima a vencer y otra ya vencida. El contrato está aplicando la restricción esperada.

### 10. La promesa de paralelismo excede lo que permite el Sponsor

ADR-002 §2.3 promete pagos concurrentes entre hijas. `api/real-engine.ts:462–472` bloquea la dirección completa del Sponsor hasta terminar la operación. Dos hijas del mismo cliente pueden competir aunque tengan UTxOs separados. `api/app.ts:493–508` calcula reservas buscando referencias de UTxO y no reconoce ese bloqueo por dirección.

El reparto en `api/real-engine.ts:1152–1163` considera suficiente dividir 8 tADA en 5 + 3. El constructor busca 3,5 para financiar, y su alternativa en `chain/mesh-builder.ts:237–265,326–334` puede volver a elegir la garantía. Se trata de umbrales internos inconsistentes. Falta probar su resultado efectivo en red.

**Corrección.** Reservar entradas concretas de misión, financiación y garantía en una transacción SQLite. Mantener la serialización explícita si el inventario es insuficiente. Ensayar 8 y 8,5 tADA, una única salida y tres pagos simultáneos con entradas disjuntas. Hasta entonces presentar el paralelismo como resultado del simulador.

### 11. La exposición mezcla dos magnitudes

`storage/exposure.ts:73–111,182–195` suma filas `ACTIVE` sin contrastar el vencimiento con el reloj. `api/app.ts:2293–2299` devuelve `maxSinglePayment` también como `spendable`. El cálculo alternativo del panel en `off-chain/frontend/src/App.tsx:382–436` suma el disponible.

Una misión con 8,5 tADA utilizables y tope de 2 puede mostrar 2 como disponible por agente. Separar **reservado, disponible vigente, máximo por pago y saldo vencido recuperable**. Fijar el reloj de prueba y comparar panel, API y MCP antes y después de expirar.

## Redundancias, valores fijos y deuda de diseño

Los siguientes puntos son observaciones de mantenimiento y operación. La prioridad es eliminar las diferencias de comportamiento que ya produjeron fallos.

| Área | Evidencia | Cambio acotado |
|---|---|---|
| Dos implementaciones de las mismas rutas | `off-chain/src/api/app.ts` tiene 2.759 líneas y registra el motor real antes de las rutas simuladas. `real-engine.ts` tiene 1.348. Se repiten hash, etiquetas y credenciales en `app.ts:129–131,557–591` y `real-engine.ts:135–185`. | Compartir autorización, idempotencia, metadatos, emisión y actualización de estado. Elegir el adaptador de cadena al iniciar. Empezar por Delegate y ensayar ambos motores con los mismos casos. |
| Identidad y formato del datum | `off-chain/src/chain/codec.ts:129–144` usa texto y Blake2b-512 truncado. `mesh-codec.ts:59–78` usa datos Plutus. Con hash de 32 bytes cero e índice 0 dan `2315e916…` y `a060e766…`. `codec.ts:175–206` exporta un codificador de 10 campos frente a los 15 de `mesh-codec.ts:107–125`. | Compartir derivación o declarar explícitamente IDs ficticios. Retirar el codificador sin usos internos y fijar vectores de raíz, hija y datum contra Aiken. |
| Ajustes que no gobiernan el comportamiento | `off-chain/src/storage/schema.ts:319–360` registra `sim_min_utxo_lovelace`, `sponsor_max_fee_lovelace` y `sponsor_low_liquidity_lovelace` sin consumidores por clave. `api/app.ts:732–761` acepta booleanos y enteros indistintamente. `real-engine.ts:1167–1168` convierte ajustes comerciales a `BigInt`. | Definir tipo, rango, unidad y consumidor por ajuste. Rechazar claves desconocidas. Probar que modificar cada una cambia el resultado o quitarla del panel. |
| Datos reales precargados en la interfaz | `off-chain/frontend/src/App.tsx:145–148,463,499–509` incluye al receptor del smoke en la lista inicial. El formulario acepta profundidad 5 en 492–494 frente al máximo 4 de Zod y Aiken. | Comenzar con lista vacía. Hacer explícita la carga de datos de ejemplo. Compartir los límites del manifiesto y verificar su paridad con el contrato. |
| Componentes demasiado grandes | `App.tsx` reúne 2.743 líneas de formularios, consulta, cálculos y auditoría. `off-chain/src/storage/repository.ts` concentra 2.171 líneas. `frontend/src/api.ts:149–155` descarta el árbol que devuelve la API y `utils.ts:85–115` lo reconstruye. | Extraer primero el flujo de pago y el estado por organización. Elegir un solo cálculo de árbol y exposición. Separar almacenamiento por misiones, credenciales y contabilidad después de estabilizar la demo. |
| Ejemplo original y artefactos | `off-chain/package.json`, `src/index.ts`, `src/cli.ts` y `off-chain/Justfile` aún presentan GiftCard como producto principal. Se versionan `on-chain/plutus.json` y `blueprint/plutus.json`. El ZIP también contiene el módulo generado. | Identificar GiftCard como ejemplo preexistente y conservar su prueba separada. Generar una única fuente del blueprint y detectar diferencias en CI. |
| Limpieza menor | TypeScript detectó `encodeEnterpriseTestnetAddress` en `api/app.ts:34`, `OutRef` en `chain/mesh-builder.ts:28` y `ok` en `chain/sponsor-hd.ts:14`. | Retirar importaciones sin uso y habilitar el control en CI. Conservar las constantes de protocolo justificadas y probar su correspondencia. |

### Arranque y despliegue

- **Reproducido.** Con dependencias instaladas, el blueprint JSON presente y sin el módulo generado ignorado por Git, `tsx src/api/server.ts` terminó en `ERR_MODULE_NOT_FOUND` por `chain/codec.ts:21`. `just build` genera el módulo. `dev.sh:59–62` arranca directamente y `deploy-vps.sh:23–33` compila solo el frontend. Añadir una preparación explícita y probar desde un clon vacío.
- **Configuración.** El README indica `CARDANO_NETWORK=preview` y menciona mainnet. `.env.example:7–9,32–36` indica `CHAIN_MODE=devnet`, `CARDANO_NETWORK=preprod` y `API_PORT`. `off-chain/src/api/server.ts:44–56,207–245` lee `CHAIN_MODE`, `NETWORK`, `HOST` y `PORT`. En modo devnet crea el proveedor en memoria. El proxy Vite apunta a 3001. Separar los perfiles y mostrar en la interfaz el proveedor efectivo.
- **Procesos y distribución.** `dev.sh:20–32,48–49` termina procesos según el puerto, aunque sean ajenos. Con `pipefail`, la búsqueda opcional del token en la línea 71 puede hacer fallar el arranque. `deploy-vps.sh:11–21` fija un destino remoto y copia el directorio mediante exclusiones que omiten `credenciales/`, aunque Git lo ignora. Exigir destino explícito, desplegar solo archivos seleccionados del SHA y detener únicamente procesos propios. No ejecuté estos scripts.

### Integraciones y cambios fuera del SHA

- **Consolidación de Treasury.** `off-chain/src/api/real-engine.ts:1250–1337` firma y envía por fuera de `withOperation`. La ruta carece de reserva compartida e identificador de reintento. El constructor limita el lote a 2–80 entradas en `chain/mesh-builder.ts:805–847`. `mcp/http.test.ts:75,101` verifica que la herramienta se anuncia. Antes de incluirla, probar 0, 1 y varias entradas, reintento, timeout y competencia con una creación de raíz. Ocultarla en los modos donde la ruta no existe.
- **x402.** Es un P1 condicionado por diseño. `off-chain/src/mcp/server.ts:380–409` devuelve `X402_DISABLED` en ambos valores de la bandera. Pide `hello` con nombre. El proveedor hermano ofrece seis servicios GET simulados y rechaza parámetros en `test-services/src/app.ts:15–46`. Ocultar la herramienta hasta verificar una compra completa y unificar catálogo y esquema. Mantener los 13 tests del vendedor como evidencia independiente.
- **MCP HTTP.** `off-chain/src/mcp/http.ts:20,48–69` guarda tokens como claves de un mapa con vigencia lógica de 30 segundos y sin limpieza periódica. Limitar tamaño, purgar vencidos y guardar una huella. La API vuelve a validar las operaciones. Esta observación no demuestra que se pueda gastar tras una revocación.

## Evaluación para el hackathon

### Qué defender ante el jurado

| Criterio del kickoff | Evaluación cualitativa | Evidencia y límite |
|---|---|---|
| Ejecución técnica | Buena base, integración desigual | Aiken valida autenticidad de salidas, acuñación exacta y conservación en `on-chain/lib/mission/accounting.ak:40–63,115–143,234–381`. Los motores divergen en identidad, cierre y mínimos. |
| Innovación | Diferencial claro por demostrar | Reservar capital por tarea y estrechar permisos de cada hija es fácil de explicar con un pago permitido y otro rechazado. El valor diferencial depende de mostrar la delegación real. |
| Completitud | Insuficiente para congelar la entrega | Existe frontend compilable, CLI, API y MCP. Falla la suite, faltan instrucciones de arranque y falta una evidencia reproducible del flujo completo. |
| Seguridad | Controles de contrato concretos, operación de riesgo alto | `policy.ak:59–77,82–127` y `validators/mission.ak:688–737` cubren el autopago por la misma clave. La custodia concentra autoridad en el servidor. El acceso del operador, las copias y la selección de misión necesitan atención inmediata. |
| Herramientas | Integración acreditable con brecha de pruebas | El primer commit contiene el scaffold. `on-chain/aiken.toml` fija ContractsLibrary v0.2.0 y `policy.ak:7,19–23` usa su autorización. Yaci ejercita GiftCard. Falta una prueba equivalente para `mission`. |

No asigné pesos ni nota global. La documentación local no publica ponderaciones. Para el pitch, priorizar a un operador de agentes que ya paga servicios con fondos en cadena. Medir cuánto presupuesto puede comprometer cada tarea, cuánto recupera el cliente y qué cuesta cada transacción. El margen del 20 % de `storage/schema.ts:330–340` es ilustrativo. La suscripción de monitoreo de `Agent-Leash_v2.md` §17 sigue siendo una hipótesis. Los nombres de clientes de prueba no prueban demanda.

### Matriz de requisitos

| Referencia local | Estado al corte | Evidencia o acción faltante |
|---|---|---|
| RT-01 y RT-03 · inicio y scaffold | Compatible con el historial | `aa94b98` del 10/12 a las 11:25 ART, posterior a la apertura local de las 09:00. Mensaje y archivos coherentes con `cardano-init`. |
| RT-02 · repositorio público desde el inicio | Sin verificar | El historial Git local no prueba la visibilidad histórica en GitHub. |
| RT-04 · ContractsLibrary | Verificado | Dependencia compilada e invocada en la política. |
| RT-05 · compilación | Verificado | `just build` pasó desde una copia limpia. |
| RT-06 · pruebas y devnet | **Bloqueado** | `just test` sale con código 1. El smoke de Yaci confirma cadena y blueprint. `off-chain/src/contract.integration.test.ts:88–143` opera GiftCard. |
| RT-07 · pruebas propias | Verificado | Pruebas positivas y negativas de misión en `on-chain/validators/mission.ak:427–737`. |
| RT-08 y RT-09 · preprod e identificadores | Evidencia documental | [README](../README.md#preprod-evidence) contiene dirección, policy ID y hashes de CreateRoot, Pay y Close. Coinciden los identificadores del script aplicado y el archivo de configuración. No verifiqué inclusión en un explorador. |
| RT-10 · frontend en preprod | Parcial | Compila. `off-chain/src/api/real-engine.test.ts:13–38` sustituye las lecturas del proveedor. Falta demostrar desde la UI una operación real y su confirmación. |
| RT-11 y RT-14 · arranque, integrantes y resumen | **Faltante en README** | Añadir equipo, caso de uso, componentes propios y un comando documentado que prepare y levante API y frontend. `just frontend` es un ejemplo posible. |
| RT-12 y RT-13 · entorno y clave externa | Presentes en código | `.env.example` y `off-chain/src/chain/provider.ts:867–901` admiten URL y clave. Alinear las variables y probar con configuración externa. |
| RT-15 · atribución | Parcial | El README identifica el generador. Distinguir GiftCard y librerías incorporadas del trabajo del equipo. |
| RT-16 y RT-17 · envío y pitch | Fuera de lo comprobable | No inferir el estado del formulario. No encontré un pitch PDF en el SHA. Verificar la modalidad y el plazo aplicables en la documentación de entrega. |

### Documentación que hoy puede inducir errores

1. El [handoff](estados/handoff-estado-actual_11_12_26.md) aún muestra pendiente la conexión real y dice que los campos adicionales son privados. [La especificación vigente](../spec/mission.md#off-chain-metadata-cip-20) incluye los campos adicionales cuando se solicita publicación. Archivar el handoff como corte histórico y enlazar la decisión posterior.
2. [La instalación local](instalacion-local.md) ya usa `PORT`, aunque `pendings-v1.md` dice lo contrario. Actualizar sus resultados de pruebas, el enlace roto a `spec/owners.md` y las referencias a `AGENTS.md` del plan y de los siete `CLAUDE.md` en `off-chain/src/*/`.
3. `off-chain/src/cli/demo.ts:528–593` llama INV-01 a una firma ausente e INV-02 al exceso del tope. En `spec/mission.md` corresponden a INV-03 e INV-04. Adoptar una única tabla de identificadores. Aclarar que el simulador rechaza el pago de 1 tADA del ejemplo preprod por su mínimo fijo de 1,5 en `chain/builder.ts:48,517–522`.

## Orden de trabajo recomendado

**Primero, recuperar una base de pruebas coherente.** Resolver los dos contratos de cierre, separar los escenarios que comparten estado, corregir el modal y detener la presentación de estados ambiguos como éxitos. Aislar el acceso administrativo antes de exponer otra demo.

**Después, demostrar una sola misión completa.** Desde una organización de prueba, recargar Treasury y Sponsor, crear una raíz, delegar a una hija con vencimiento más próximo, hacer un pago permitido, demostrar un rechazo por política, cerrar según el alcance acordado y conciliar saldos y comisiones. Registrar red, SHA, referencia de cada salida, hash de transacción y resultado. Omitir tokens y semillas.

**Finalmente, ensayar el paquete que verá el jurado.** Congelar un SHA que incluya solo las funciones probadas. Desde un clon nuevo, con Node, Just, Aiken y Yaci instalados y sin credenciales de preprod, verificar lo siguiente.

```bash
just build
INDEXER_URL= CARDANO_INIT_REQUIRE_DEVNET=1 just test
# Diagnóstico independiente si la suite anterior no alcanzó la fase de devnet
CARDANO_INIT_REQUIRE_DEVNET=1 just test-integration
(cd off-chain && npm run typecheck && npx tsx src/cli/demo.ts)
(cd off-chain/frontend && npm ci && npm run build)
```

`devnet/scripts/devnet-test.sh:24–36` permite omitir Yaci sin la variable estricta. El test de GiftCard usa cualquier `INDEXER_URL` no vacía para decidir si corre. Separar el entorno de pruebas del de preprod y esperar evidencia del fondeo antes de continuar. Incorporar a CI el recorrido de misión y la prueba de navegador. Dejar para después las ampliaciones de x402 y la reorganización grande de archivos.

**Criterio de salida.** Entregar cuando el mismo SHA pase las pruebas obligatorias, el panel corresponda con el estado confirmado y otra persona pueda repetir el flujo documentado desde un entorno limpio. Hasta entonces, presentar el avance como prototipo custodio en testnet con evidencia parcial.
