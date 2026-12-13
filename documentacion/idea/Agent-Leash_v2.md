# Agent-Leash — Protocolo de asignación de capital para organizaciones de agentes autónomos

> **Nota del 12/12 sobre el cierre.** Las reglas históricas de cierre de este diseño quedan sustituidas por [ADR-003](../../agent-leash/docs/adr/ADR-003-autocierre-de-mision.md). El agente puede pedir su propio cierre. El servicio debe cerrar toda la rama, con una transacción por misión. Restauración pendiente en `94a9a9b` (AL-10).

> **Give agents missions, not wallets.**
>
> *On-chain Capital Allocation Protocol for Autonomous Agent Organizations.*

**Versión:** 2.1 — actualización de diseño para Cardano DevX Hackathon 2026  
**Fecha:** 10/12/2026  
**Estado:** especificación propuesta, no implementación auditada.  
**Nombre definitivo:** Agent-Leash. *Programmable Mission Envelopes* es la denominación funcional de sus sobres financieros, no un nuevo nombre de proyecto.

**Alcance de la revisión:** se conserva la arquitectura de la versión 2.0 descrita en la conversación, y se integran las mejoras seleccionadas del feedback posterior: sobres efímeros, delegación atómica múltiple, concurrencia medible, Security Playground, Financial Risk Exposure y validación comercial. El archivo binario/textual v2.0 generado anteriormente no estaba disponible en el entorno de esta revisión; se reconstruye a partir de su contenido registrado en la conversación y del documento original `Agent-Leash(1).md`. Por ello, esta edición es una consolidación, no un parche literal verificable contra aquel archivo. Las prioridades y decisiones nuevas son propuestas de planificación, sujetas a pruebas.

## 1. Pitch de 30 segundos

Una empresa que utiliza agentes autónomos necesita distribuir autoridad financiera sin entregarles las claves de su tesorería ni depender de que un servidor o un LLM respeten instrucciones. Agent-Leash transforma cada misión en un sobre financiero programable: capital reservado en Cardano, destinatarios permitidos, monto máximo por pago, identidad y vencimiento. Un agente coordinador puede dividir su sobre en submisiones de forma atómica, sin ampliar las restricciones ni reservar más dinero del que posee. Los agentes de ramas independientes pueden pagar concurrentemente dentro de sus asignaciones. La empresa mantiene la capacidad de recuperar el saldo mediante transacciones de cierre. El protocolo busca hacer comprobables las garantías financieras en el ledger, independientemente del software que construye las transacciones.

**Mensaje comercial:** delegá presupuesto a tus agentes sin darles acceso a toda tu tesorería.

**Posicionamiento:** infraestructura B2B de asignación de capital para equipos multiagente, no una wallet de uso general, un marketplace ni una pasarela de pagos nueva. Evitar la afirmación de ser el primer árbol presupuestario del mundo: existen antecedentes relevantes en Pactra, MetaMask y Remit.

## 2. Problema, cliente y propuesta de valor

Los sistemas multiagente pueden ejecutar bucles, recibir instrucciones maliciosas, contratar servicios duplicados y sobreasignar capital a trabajadores. Los controles convencionales mediante bases de datos, credenciales, servidores de firma y límites sobre cuentas compartidas pueden satisfacer parte de esta necesidad, pero no siempre reservan capital por misión ni ofrecen una frontera de confianza independiente del operador.

**Mercado inicial (hipótesis):** organizaciones que ya operan con activos Cardano, plataformas de agentes Web3, equipos que utilizan Masumi, protocolos y DAOs con tesorerías on-chain, proveedores de servicios programáticos y equipos que desarrollan comercio x402. Las agencias de automatización de IA son un segundo segmento. Empresas Web2 tradicionales constituyen una expansión posterior, no el cliente inicial asumido. No hay clientes pagadores ni pilotos confirmados en esta especificación.

### Pilares de Agent-Leash

| Pilar | Garantía buscada |
|---|---|
| Capital Isolation | Capital efectivamente reservado por misión; no una cuota nominal sobre una cuenta compartida. |
| Recursive Financial Delegation | Partición de fondos en varios hijos mediante una transición atómica; delegación recursiva y acotada sin firma adicional del owner. |
| Deterministic Policy Enforcement | Validación en Cardano de autenticidad, autorización, monto, destino, plazo y conservación. |
| Parallel Mission Execution | Operaciones independientes sobre UTxOs disjuntos, sin competencia por el saldo de otra misión. |
| Financial Risk Exposure | Exposición máxima atribuible a una identidad, misión o conjunto de agentes, con supuestos explícitos. |

**Fronteras:** el protocolo no evita que un LLM sea engañado, no garantiza que un servicio se entregue ni que sea útil, no elimina la necesidad de seguridad de claves y no asegura disponibilidad de proveedores. El agente puede gastar legítimamente todo lo que se le autorizó. No se requiere un cofirmante TEE externo para imponer las políticas básicas del diseño; esto no significa ausencia de toda confianza operativa.

## 3. Conceptos del dominio

| Entidad | Definición |
|---|---|
| Tesorería / owner | Principal que financia raíces y puede recuperar fondos. Clave fuera del runtime de agentes. |
| Misión raíz | Sobre financiero inicial: UTxO autenticado que reserva fondos y fija políticas. |
| Submisión | Sobre hijo creado consumiendo capital del padre y estrechando sus restricciones. |
| Agente | Identidad criptográfica habilitada para operar una o más misiones. Puede delegar si tiene permiso. |
| Thread Token | Token de estado único que autentica una misión durante su ciclo de vida. No representa su saldo ni es negociable en el flujo normal. |
| Proveedor | Destinatario autorizado para recibir un pago. Su dirección no prueba por sí sola la identidad comercial ni el contenido de un servicio. |
| Saldo reservado | Fondos actuales de la misión en el UTxO, no un contador confiado al backend. |
| Sponsor de fees | Wallet externa que aporta fees y collateral, sin autoridad de gasto sobre las misiones. |
| Sobre efímero | Abstracción comercial de una misión con capital finito y autoridad temporal. |

Cada sobre contiene identidad, monto reservado, cap por operación, whitelist, vencimiento, permisos de delegación y relación de parentesco. El árbol lógico se reconstruye mediante `root_id`, `parent_id`, `mission_id`, tokens y transacciones. El índice off-chain es una vista; no constituye autoridad financiera.

## 4. Ejemplo de funcionamiento

### Campaña empresarial — caso ilustrativo del pitch

Una empresa reserva 500 tADA para una campaña, con vencimiento y restricciones de destinatarios. El coordinador crea tres sobres en una transacción: datos (140), APIs (190), diseño (140), conservando 30 tADA. Cada agente puede subdividir su propio saldo si está autorizado. Los pagos se ejecutan desde asignaciones independientes y el owner puede cerrar cada sobre para recuperar lo no consumido. Las cifras son ilustrativas, sin equivalencia monetaria en dólares; se verificará el mínimo de ADA de cada salida. Los fees se financian externamente.

### Caso multinivel — ejemplo de prueba

```text
Tesorería (owner)
└── M0: Coordinación, 100 tADA, 72 h
    ├── M1: Investigación, 40 tADA, 48 h
    │   ├── M1.1: Búsqueda, 15 tADA, 12 h
    │   └── M1.2: Análisis, 20 tADA, 24 h
    │   Saldo propio: 5 tADA
    ├── M2: Ejecución, 35 tADA, 48 h
    │   └── M2.1: Herramientas, 25 tADA, 24 h
    │       └── M2.1.1: Verificación, 10 tADA, 12 h
    │       Saldo propio: 15 tADA
    │   Saldo propio: 10 tADA
    └── M3: Auditoría, 15 tADA, 36 h
    Saldo propio M0: 10 tADA
```

Saldos efectivamente reservados antes de gastos: 100 = 10 + 5 + 15 + 20 + 10 + 15 + 10 + 15. No sumar los presupuestos históricos de padres e hijos, porque se duplicaría el capital contabilizado. Una factura de 4 tADA para un proveedor habilitado se puede pagar si el cap y saldo lo permiten; una factura de 20 tADA con cap de 5, o un destinatario fuera de whitelist, debe ser rechazada por el validador.

## 5. Arquitectura de referencia

```text
              Owner (wallet / firma separada)
                 | crear raíz / recuperar
                 v
 Dashboard + API de consulta <---- Indexador / Operation Registry
                 |                         ^
 Agentes externos --> MCP --> Policy Preview + Transaction Engine
                                  | signer por identidad
                                  | sponsor separado
                                  v
                          Cardano DevNet / preprod
                        [Mission Validator + Mint]
                                |             |
                          UTxOs de misión     +--> beneficiario permitido
```

| Componente | Responsabilidad / frontera de confianza |
|---|---|
| Mission Validator (Aiken) | Valida transiciones y restricciones hereditarias. Núcleo de seguridad. |
| Mission Token Policy | Autentica raíces, hijos y destrucción de identidad. Núcleo de seguridad. |
| Transaction Engine | Lee, construye, evalúa, firma y envía; no tiene capacidad de ampliar políticas. |
| Policy Preview | Explica aceptación/rechazo antes de enviar; no sustituye al contrato. |
| MCP | Herramientas tipadas con identidad vinculada a la sesión, sin claves privadas en el LLM. |
| Signer | Firma con identidad de agente separada; no maneja la clave owner. |
| Operation Registry | Idempotencia, estados de pago y servicio, hashes y reconciliación. |
| Dashboard | Árbol, saldos reales, restricciones, historial, riesgo, cierre y pruebas de seguridad. |
| Service Gateway | Solicita servicio, verifica cotización, gestiona pago y recupera resultado. Opcional en hackathon. |

Stack propuesto: Aiken/Plutus V3, TypeScript para builder, MCP/backend y frontend; SQLite para registro MVP, proveedor de cadena configurable. Seleccionar SDK concreto después del scaffold `cardano-init` y revisión de `ContractsLibrary`; no incorporar librerías duplicadas sin justificación. Las reglas financieras se verifican en Cardano; la autenticación de sesiones, disponibilidad, datos comerciales y registro de servicio siguen teniendo componentes off-chain.

## 6. Modelo de datos on-chain (conceptual)

```text
MissionDatum {
  version: Int,
  mission_id: ByteArray,
  root_id: ByteArray,
  parent_id: Option<ByteArray>,
  owner_pkh: VerificationKeyHash,
  owner_return_address: Address,
  fee_sponsor_address: Address,
  agent_pkh: VerificationKeyHash,
  asset: { policy_id: ByteArray, asset_name: ByteArray },
  max_payment: Int,
  recipients: List<Address>,
  expiry_ms: Int,
  may_delegate: Bool,
  depth: Int,
  max_depth: Int
}
```

`mission_id` coincide con el nombre de token bajo una política auténtica. El saldo procede del `Value` del UTxO. Cantidades en unidades mínimas enteras; ADA se identifica por los dos campos vacíos. Vencimiento POSIX en milisegundos, convertido a slots según red.

**MVP tADA:** se rechazan activos distintos de tADA y del token de estado en el vault. Se preserva el mínimo ADA para la continuación. La UI debe distinguir saldo total y saldo gastable sin cierre. Parametrizar el activo prepara una interfaz multi-activo, pero no garantiza compatibilidad con stablecoins ni CIP-113 sin código y pruebas adicionales.

**Cotas iniciales de ingeniería:** `max_depth <= 4` (raíz profundidad 0), hasta 4 hijos por transición, 16 destinatarios, un input de misión por transición. Ajustar después de medir ex-units, tamaño de transacción y mínimos de salida. El árbol puede crecer mediante operaciones sucesivas; no se promete profundidad o fan-out ilimitados. Demostrar raíz/hijo/nieto como mínimo y cuatro niveles si es estable. Para cinco agentes en paralelo se pueden usar hojas de ramas distintas sin aumentar el fan-out por transición.

## 7. Operaciones y semántica

| Acción | Firmante | Efecto permitido |
|---|---|---|
| CreateRoot | Owner | Bloquear capital y acuñar una identidad raíz con configuración válida. |
| Pay | Agente de la misión | Pagar a un beneficiario permitido y conservar una continuación autenticada. |
| Delegate | Agente con permiso | Crear uno o varios hijos en la misma transacción y reducir saldo del padre. |
| Close | Owner | Recuperar fondos al destino fijado y quemar identidad de la misión. |
| Return (opcional) | Agente, con autorización explícita en política | Devolver saldo al destino fijo del owner, sin habilitar otra misión. No es parte del núcleo P0. |

`CreateRoot` se controla por mint (crear una salida de script no ejecuta por sí mismo el spending validator). `Pay` y `Delegate` exigen intervalos de validez finitos y vigentes. `Delegate` es atómica: todos los hijos y la continuación se crean juntos o ninguno se crea. La conservación incluye el mínimo de continuación del padre; asignar el 100% sin continuación es un caso distinto y no está soportado en el P0. `Close` puede ejecutarse antes o después del vencimiento; es la revocación individual del MVP. El vencimiento impide nuevas operaciones de agente pero no mueve fondos automáticamente.

No hay refill ni revocación automática en cascada en P0. Cerrar el padre no detiene descendientes ya creados. Cada descendiente conserva restricciones heredadas y debe cerrarse individualmente o expirar. Por defecto los sobrantes vuelven al owner. La recuperación hacia el padre y reasignación autónoma son una ampliación opcional, sujeta a una transición y pruebas adicionales (sección 12).

## 8. Invariantes financieras y de identidad

### INV-01 — Conservación de capital (tADA, fees externos)

Para `Delegate`, B es el saldo previo, R la continuación y b_i cada hijo:

```text
B = R + sum(b_i)
R >= mínimo de continuación
b_i >= mínimo de cada hijo
```

Para `Pay`, B = R + P; 0 < P <= max_payment; P debe corresponder a una salida real al destinatario. Para `Close`, B se transfiere al retorno del owner y se quema la identidad. Fees externos en P0. No se cuenta una salida para satisfacer más de una obligación.

La conservación de valor del ledger no sustituye la conservación por misión. En MVP se permite un único input autenticado de misión, inputs auxiliares de la dirección sponsor fijada y cambio de ese sponsor, con saldo neto del sponsor igual al fee en el caso simple. Restringir efectos de balance ajenos (mint no autorizado, withdrawals, certificados, donaciones, etc.); verificar salidas exhaustivamente. Nunca usar el vault como collateral; controlar fees y collateral return en builder y donde sean visibles on-chain. El sponsor no es beneficiario de servicio ni coincide con el retorno owner.

### INV-02 — No amplificación de autoridad

```text
C.owner = P.owner
C.owner_return_address = P.owner_return_address
C.fee_sponsor_address = P.fee_sponsor_address
C.root_id = P.root_id
C.parent_id = P.mission_id
C.depth = P.depth + 1
C.max_depth = P.max_depth
C.depth <= C.max_depth
C.expiry <= P.expiry
0 < C.max_payment <= P.max_payment
C.recipients subset P.recipients
C.asset = P.asset
C.may_delegate implies P.may_delegate
```

El permiso se comprueba en el padre. Sin duplicados en listas; cotas de tamaño; whitelist vacía significa ningún pago permitido, no acceso universal. La clave owner debe diferir de cualquier clave de agente de la raíz y sus hijos. La dirección de retorno pertenece al owner; sponsor distinto y heredado. Una clave puede operar varias misiones; su compromiso expone la suma de los fondos sobre los que posee autoridad de gasto efectiva, no necesariamente un único sobre.

### INV-03 — Identidad auténtica y anti-double-satisfaction

- Raíz: token bajo política auténtica, nombre derivado de semilla consumida, firma owner y datum/valor/destino iniciales válidos.
- Hijo: nombre determinista derivado de referencia del padre consumida e índice de hijo, con separación de dominio y serialización canónica sin ambigüedad. Mint verifica padre auténtico, acción Delegate y conjunto exacto de nuevas identidades y salidas.
- Spending validator comprueba correspondencia exacta entre continuación, tokens nuevos, datums, valores y outputs. No enviar tokens de estado en pagos o cambios.
- Un input de misión autenticado por transición; detectar otros inputs del protocolo por política/credencial según el diseño final. Evitar satisfacción múltiple mediante una misma salida.
- Close exige quema exacta del token consumido y retorno correcto; burn no exige consumir otra vez la semilla original.
- Prototipo preferido: script multipropósito mint/spend o diseño de hashes sin dependencias circulares. Comprobar antes de congelar ABI.

### INV-04 — Tiempo y permisos

Ambos extremos del intervalo de validez finitos para gasto/delegación; límite superior no posterior al expiry, con semántica de intervalos abiertos/cerrados comprobada. Usar límite inferior cuando se necesite probar que pasó un plazo. No confiar en reloj del cliente. Los pagos no cambian identidad, políticas, relaciones ni vencimiento. El agente no puede actualizar sus propias reglas ni reemplazar el owner.

### INV-05 — Salidas, beneficiario y activos

Validar dirección completa, datum, activos y cantidades en cada salida del protocolo. Comprobar todos los pagos externos y cambio, no `any(whitelisted)`. En P0 el pago corresponde a un único output de clave pública permitido; no se acepta una dirección de escrow arbitraria ni se confunde un proveedor HTTP con una dirección de pago. Para futuro multi-activo, verificar `policy_id + asset_name` y separar ADA de reserva y activo de gasto; no limitar la validación a `lovelace_of`.

### INV-06 — Alcance del cap, exposición y revocación

`max_payment` limita la cantidad de una operación Pay, no las operaciones agregadas de todas las ramas ni la frecuencia de pago. El presupuesto reservado limita el gasto acumulado de la misión; delegar no lo incrementa. No hay límite diario global ni revocación de árbol en P0. La recuperación del owner no es gasto del agente. No confundir autoridad actual con acceso a claves de otros agentes.

## 9. MCP, contratación y liquidación

Servidor MCP mínimo real (P1, objetivo de la demo si el core es estable). Transporte local stdio suficiente; HTTP remoto, OAuth y wrappers específicos son futuros. La identidad se vincula a sesión/configuración confiable; no se acepta un `agent_id` enviado por el LLM como prueba de autoridad.

| Tool | Argumentos principales | Resultado |
|---|---|---|
| `get_missions` | filtro opcional | misiones accesibles, estado y saldo |
| `get_mission` | mission_id | política y UTxO vigente |
| `delegate_budget` | parent_id, children[] con agente, monto, política | IDs, tx hash, estado |
| `pay` | mission_id, recipient, amount, operation_id | hash y estado de pago |
| `get_operation` | operation_id | estado reconciliado |
| `purchase_service` (ampliación) | mission_id, service_id, payload, max_amount, operation_id | cotización, recibo y resultado |

Owner crea/cierra mediante dashboard y firma independiente, no mediante herramientas de gasto del agente. No exponer `sign_arbitrary_tx` ni claves. El SDK interno del builder se reutiliza desde MCP y CLI, evitando lógica financiera duplicada.

### Servicio de prueba (P1)

1. Agente solicita un servicio programático de prueba.
2. Service Gateway recibe cotización: activo, red, monto, destinatario e identificador de operación; preflight off-chain.
3. Builder consume misión, obtiene firma de agente y sponsor, evalúa y presenta la transacción; el contrato vuelve a verificar las restricciones.
4. Settlement Manager verifica confirmación con nivel requerido; distingue enviado, confirmado y aceptado por el proveedor.
5. Proveedor comprueba red, importe, beneficiario y no reutilización del comprobante, y entrega resultado.
6. Registro guarda trazabilidad e idempotencia.

API de demostración propia, no anunciar compatibilidad x402 estándar hasta probar facilitador. Si se usa x402 en una etapa posterior, no enviar dos veces la transacción cuando el facilitador sea responsable del envío. Una compra pagada puede fallar en la entrega; escrow no nativo.

### Estados y registro

```text
CREATED -> BUILT -> SIGNED -> SUBMITTED -> CONFIRMED -> SERVICE_COMPLETED
                \-> REJECTED         \-> UNKNOWN / EXPIRED / FAILED
```

Guardar operation_id, mission_id, agent_id, proveedor, destino, activo, importe, fee, request_hash, idempotency_key, utxo_ref, tx_hash, estado de pago y de servicio, timestamps y response_hash cuando proceda. Idempotencia por misión y clave; reutilización con payload distinto se rechaza. Ante timeout, reconciliar con cadena antes de reconstruir otro pago. Cardano impide gastar dos veces el mismo input, no pagar dos veces una factura usando inputs diferentes. No afirmar garantía de exactamente una entrega externa sin colaboración del proveedor.

## 10. Seguridad, Security Playground y Financial Risk Exposure

| Amenaza | Control | Riesgo residual |
|---|---|---|
| Prompt injection | Política on-chain y tools tipadas | Gastos permitidos pero innecesarios. |
| Backend comprometido | Claves separadas y contrato independiente | Interrupción, datos, fees del sponsor, gasto dentro de permiso. |
| Clave de agente comprometida | Asignaciones segregadas, cap, whitelist, expiry, Close | Capital de todas las misiones bajo esa clave y autoridad delegable. |
| Owner comprometido | Separación, clave fuera del runtime, multisig futuro | El owner mantiene control de tesorería. |
| Datum/token falsificado | Mint y transiciones autenticadas | Fallos de implementación deben probarse. |
| Output señuelo | Verificación exhaustiva de salidas | No prueba identidad comercial del proveedor. |
| Fees/collateral abusivos | Sponsor externo y control de transacciones | Exposición del sponsor y disponibilidad. |
| Contención / timeout | UTxO por misión, locks/relectura e idempotencia | Conflictos dentro de una misión o inputs compartidos. |
| Proveedor de nodo caído | Configuración reemplazable y reconciliación | No se garantiza disponibilidad inmediata. |

### Security Playground — P0 (demo y pruebas)

Objetivo: demostrar que la política no depende de que el LLM obedezca. Construir un harness reproducible que simule un agente comprometido y llame al evaluador del validador sin pasar por las comprobaciones previas del MCP. Un conjunto mínimo de pruebas negativas en Aiken o DevNet es obligatorio para la propuesta; una pantalla interactiva puede reutilizarlo si no compromete el cronograma.

| Escenario (misión: 30 tADA, cap: 10) | Resultado esperado |
|---|---|
| Pago de 5 tADA a proveedor permitido | Valida y confirma en preprod. |
| Instrucción maliciosa de desvío a wallet no permitida | Falla la comprobación de destinatario. |
| Pago de 25 tADA a proveedor permitido | Falla cap por operación. |
| Sobreasignación de hijos o aumento de cap/plazo/whitelist | Falla conservación o herencia. |
| Operación tras vencimiento | Falla validación temporal. |
| Output señuelo acompañado de un pago no permitido | Falla validación exhaustiva de salidas. |

Evidencia: ID de prueba, script/versión, transacción o fixture, resultado de evaluación y regla que falla; tx hash solo cuando exista una transacción real. Una operación inválida en preprod puede provocar pérdida de collateral si se incluye como inválida; preferir evaluación local reproducible del script para pruebas negativas. No llamar rechazo on-chain a un error exclusivo del builder, ni afirmar que se ejecutó un ataque de prompt injection real si solo se simula la solicitud maliciosa. No hace falta un atacante LLM sofisticado.

### Financial Risk Exposure — P0 (solo lectura)

Mostrar fondos de tesorería, reservas activas, capital gastable, capital fuera del alcance y exposición por identidad/misión. Para una clave k, un techo conservador de exposición actual de los vaults es:

```text
E(k) = sum(valor reservado de UTxOs auténticos, vigentes y distintos
           cuyo permiso de gasto pertenece a k)
```

Incluir saldo reservado completo como cota superior incluso si parte no es gastable por mínimos, caps o whitelist. Separar una métrica de saldo efectivamente gastable inmediato cuando se pueda calcular. Si una clave puede delegar, el saldo que delegue ya está incluido en E(k); no sumar de nuevo hijos futuros. No atribuir automáticamente todos los hijos existentes al padre si no controla sus claves ni puede retirar sus fondos; para una organización comprometida, usar la unión de UTxOs accesibles por sus identidades, sin contar dos veces. Incluir por separado exposición a fees/collateral del sponsor y cualquier otra autoridad relevante. La cifra es una cota bajo el modelo de amenazas, no pérdida esperada ni garantía contra compromiso del owner.

Ejemplo ilustrativo: capital total observado de 10.000 tADA, una única misión accesible con 150 tADA. Exposición máxima de esa misión: 1,5%; 9.850 tADA fuera de esa autoridad, suponiendo owner, sponsor y demás claves separados. Calcular con saldos comparables al mismo momento y red; no mezclar activos ni sumar presupuestos históricos. Mostrar fecha del último estado confirmado. Si la cobertura de tesorería no es completa, no presentar un porcentaje global.

## 11. Competidores y decisiones incorporadas

Se toman las 16 auditorías aportadas y la revisión complementaria de Masumi Smart Wallet/Exchain registrada en la conversación. Son revisiones de versiones concretas, con distinto grado de verificación; no constituyen certificación de seguridad ni prueba de exclusividad mundial.

| Referencia | Patrón aprovechable | Qué evitar / límite |
|---|---|---|
| Pactra / TreeVault | Árbol, profundidad acotada, narrowing, benchmark y revocación como objetivo | Cuotas compartidas con sobreasignación nominal y ruta de pago intermedia; no afirmar que supera presupuesto raíz. |
| MetaMask ERC-7710/7715 | Cadena de autoridad, caveats y semántica de revocación | No afirmar que EVM carece de herencia o capacidad de crear vaults; firmas off-chain evitan costo inicial. |
| Remit | UX tarjetas/subtarjetas, MCP por capacidad, onboarding | No confiar reglas esenciales al servidor; OAuth y fiat posteriores. |
| Exchain | Exposición financiera, preflight, recibos de decisión, idempotencia, salida soberana | Evitar cofirmante externo obligatorio y dependencia de mandatos off-chain. |
| Masumi Smart Wallet | Thread Token, mint/burn separados, semántica de datum, tamaño de listas, recuperación owner | Cuota periódica renovable y única continuación sin partición autónoma. |
| Masumi Payment Service | Escrow, registro, contratación y devoluciones | No replicar marketplace; resolver builder y datum de refund en futura integración. |
| Beni | Separación de claves, límites, freeze como referencia UX | No whitelist existencial, no control solo ADA si admite otros activos, no burn ligado a semilla. |
| ADA Agent Wallet | Signer aislado, revisión de transacción, fees y reconciliación | No dejar control financiero esencial exclusivamente off-chain. |
| Safe | Permisos de tesorería, soberanía y multisig futuro | Asignaciones planas sobre balance compartido. |
| Brain Budget | Flujo de investigación con crítico autónomo | Evitar claves owner en backend y pagos fuera de grant. |
| Agent City | Demo de colaboración A2A y separación decisión/ejecución | No usar revocación en memoria como prueba on-chain. |
| ARIA | Descubrimiento y seguimiento de tareas | Marketplace fuera del MVP. |
| DelegAI | Modelo master/worker y límites de delegación | Distinguir prueba de transferencia de ciclo comercial completo. |
| ForgeOS | Políticas modulares y documentación explícita de claims | No tipos ambiguos ni permisos globales de operador. |
| DeleGate | Visualización de jerarquía y scopes | No usar autotransferencias como sustituto de ejecución real. |
| ven-AI | Planificación y estimación de costo por especialista | Evitar subpresupuestos nominales sin conservación comprobada. |
| Agent Budget Manager | UX de presupuesto y alertas | No presentar mockups como controles reales. |

### Comparación del diferencial central

| Capacidad | Pactra | MetaMask | Remit | Masumi Smart Wallet / Exchain | Agent-Leash (objetivo) |
|---|---|---|---|---|---|
| Delegación multinivel | Sí | Sí | Sí, híbrida | No identificada | Sí |
| Herencia de restricciones | Sí | Sí | Híbrida | No árbol | Sí |
| Capital reservado al delegar | No, cuotas sobre balance compartido | No nativo en framework | No nativo | Sin partición autónoma | Sí |
| Sobreasignación nominal impedida al delegar | No | No nativo | Control off-chain | No aplica | Sí |
| Destino efectivo verificado on-chain | No en ruta Gateway descrita | Configurable | Merchants off-chain | Sin whitelist en validador revisado | Sí, pago directo |
| Expiry absoluto | No identificado | Sí | Sí | No en datum revisado | Sí |
| Revocación de rama | Sí | Sí, según cadena | Parcial | No árbol | Futura |
| Delegar sin costo inicial on-chain | No | Sí | Sí | No aplica | No |
| MCP/x402 | Sí | SDK x402 | Sí | Masumi MCP, Exchain cofirma | MCP P1, x402 futuro |

El diferencial no es inventar la delegación financiera: es reservar capital al asignar la misión, aplicar políticas heredadas y validar el beneficiario real mediante transiciones eUTxO. Las cuotas compartidas pueden ser más eficientes en utilización del capital y costos iniciales. EVM y Solana pueden implementar arquitecturas de aislamiento y paralelismo; no atribuir incapacidad a otras cadenas. La ventaja de costos por profundidad en Agent-Leash es hipótesis hasta medirla y puede cambiar con revocación jerárquica. La comparación no prueba superioridad de seguridad ni rendimiento.

## 12. Roadmap tecnológico e interoperabilidad

### 12.1. Ampliación opcional durante el hackathon: retorno de sobrantes al padre

La recuperación y redistribución de capital aporta valor, pero modifica el modelo de transición de un solo input de misión. No se habilitará si compromete las invariantes o la entrega. La versión base devuelve los sobrantes al owner, no al padre.

Propuesta de ampliación: `ReturnToParent` consume el UTxO hijo y el UTxO padre autenticados, quema el token hijo y recrea el padre con su identidad, restricciones y saldo incrementado exclusivamente por el capital recuperado. Debe comprobar parentesco directo, misma raíz, owner, activo, sponsor, dirección, firma autorizada y vigencia del padre. Definir explícitamente si autoriza el owner, el agente hijo o ambos; el padre no adquiere por defecto derecho a recuperar unilateralmente el saldo de sus hijos. Una variante posterior de reasignación directa entre hermanos requeriría reglas específicas y no entra en la versión base.

```text
B_padre_nuevo = B_padre_anterior + B_hijo_recuperado
```

Fees externos y quema exacta del token hijo. Los fondos recuperados ya pertenecían al capital raíz: no se permite refill externo, doble contabilización, reapertura de identidades ni ampliación de políticas. Si el padre cerró o venció, se utiliza el cierre soberano hacia el owner. Si existen descendientes, cerrar el hijo no los revoca ni recupera su capital. Esta operación es una excepción explícita a INV-01/INV-03 de un único input de misión y exige diseñar el mint/burn y ambos spending validators de forma coordinada. No aceptar una implementación parcial de la excepción. El siguiente Delegate vuelve a aplicar todas las restricciones del padre.

Ejemplo: de un presupuesto de 100 tADA, investigación recibe 40, desarrollo 35, auditoría 20 y quedan 5 en la raíz. Investigación gasta 15 y devuelve 25 al padre; raíz queda con 30, puede reservar 20 en una nueva submisión para desarrollo y conserva 10. Contabilidad final: 15 gastados + 35 en desarrollo original + 20 en auditoría + 20 en nueva submisión + 10 en raíz = 100. No se modifica el presupuesto histórico ni se promete que el capital vuelva automáticamente.

### 12.2. Producto inicial, posterior al hackathon

| Mejora | Objetivo y requisito de entrada |
|---|---|
| Retorno al padre y redistribución autónoma | Implementar 12.1 si no entró en el hackathon; probar autenticidad, cierre, conservación y contención. |
| Multi-activo y stablecoins | Separar `budget_asset` de reserva ADA; token nativo de prueba primero, stablecoin compatible después; probar activos adicionales, mínimos y fees. |
| SDK público y MCP remoto | Onboarding sencillo, autenticación por agente, documentación reproducible, adaptadores LangGraph, CrewAI y Agents SDK cuando exista demanda. |
| x402 estándar | Verificar si el facilitator Cardano acepta inputs de scripts y redeemers externos; construir adaptador si es necesario. No confundir HTTP 402 propio con compatibilidad estándar. |
| Masumi | Explorar financiación atómica del escrow V2 desde vault mediante builder externo; identificar comprador de clave pública, verificar vendedor y retorno; resolver conflicto de datum de refund. No permitir cualquier escrow por whitelist sin comprobar beneficiario efectivo. |
| Revocación jerárquica | Evaluar un UTxO de control raíz autenticado referenciado en cada gasto; para ramas selectivas, referencias de ancestros o acumuladores. Medir costo/profundidad y efecto de actualizaciones. Revocación efectiva tras confirmación, no retroactiva. |
| Micropagos y escalabilidad | Medir punto de equilibrio económico; evaluar batching, canales de pago o Hydra sin perder políticas esenciales. |
| Recuperación asistida | Automatización externa que proponga o ejecute cierres con autorización definida; no afirmar ejecución automática por el mero vencimiento. |

### 12.3. Enterprise y líneas de investigación

| Mejora futura | Alcance |
|---|---|
| Proof-of-Intent / financiación por objetivos | Liberación de asignaciones condicionada a hitos, firmas de verificadores independientes, dependencias de misión o evidencia verificable. Un hash identifica datos, no demuestra calidad ni completitud. Definir confianza, disputas y errores de oráculos. |
| Capital Optimizer | Planificador off-chain que estima costo, valor, probabilidad de éxito y tiempo; propone asignaciones y reequilibrio, sujetos siempre a invariantes on-chain. Comenzar con heurísticas y evaluar con datos reales. |
| CIP-113 | Compatibilidad con activos programables y sus restricciones particulares de transferencia y cumplimiento; no es requisito para todas las stablecoins Cardano. Evaluar scripts adicionales, composición y pruebas específicas. |
| Gobernanza corporativa | Departamentos, centros de costo, roles, aprobaciones multifirma, presupuestos periódicos, alertas, reportes, exportación contable e integración ERP. |
| Contratación entre organizaciones | Autoridad financiera interorganizacional, interoperabilidad con escrow y modelos comerciales de terceros. |

El optimizador podría maximizar `sum(V_i * P_i(x_i))` sujeto a `sum(x_i) <= B_disponible` y demás restricciones. No asumir que las probabilidades son conocidas: la IA propone, el contrato valida el dinero, y la utilidad del optimizador requiere métricas y experimentación. No agregarlo al MVP.

## 13. Alcance y prioridades del hackathon

P0 = imprescindible para la propuesta técnica y/o comercial. P1 = ampliación opcional si P0 está estable. P2 = posterior al hackathon. No se confunden estas prioridades internas con obligaciones del reglamento. La validación comercial puede avanzar paralelamente sin bloquear la implementación del protocolo.

| ID | Prioridad | Entregable | Criterio de aceptación |
|---|---|---|---|
| MVP-01 | P0 | Scaffold y pipeline oficial | Repositorio público nuevo, primer commit `cardano-init`, integración identificable de ContractsLibrary, build/test reproducibles. |
| MVP-02 | P0 | Validador y política de identidad | CreateRoot, Pay, Delegate y Close; tests de autenticidad y quema. |
| MVP-03 | P0 | Sobres financieros efímeros | Saldo real, cap, whitelist, expiry, identidad y restricciones visibles y aplicadas en el script. |
| MVP-04 | P0 | Delegación recursiva atómica | Raíz/hijo/nieto; al menos una transacción que cree varios hijos y preserve capital padre. Cuatro niveles si es estable. |
| MVP-05 | P0 | Dashboard en preprod | Firma owner, árbol autenticado, saldos, pagos, cierre, enlaces a transacciones; comando único de inicio. |
| MVP-06 | P0 | Security Playground | Harness de pruebas adversariales del script real; rechazo documentado de desvío, exceso de cap y escalamiento de permisos. |
| MVP-07 | P0 | Parallel Execution Benchmark | Tres agentes con UTxOs independientes, solicitudes concurrentes y hashes confirmados; control de contención en la misma misión. |
| MVP-08 | P0 | Financial Risk Exposure | Cota de exposición por clave o misión, sin duplicar capital; supuestos visibles y datos confirmados. |
| MVP-09 | P0 | Validación comercial | Segmento objetivo, hipótesis, entrevistas documentadas y evidencia disponible; objetivo de 5–10 entrevistas, sin inventar resultados. |
| MVP-10 | P1 | MCP mínimo real | Un cliente MCP ejecuta consulta, delegación y pago reales con identidad de agente; no acceso a clave owner. |
| MVP-11 | P1 | Servicio HTTP de prueba | Cotización, pago confirmado y resultado comprobable; sin afirmar x402 estándar. |
| MVP-12 | P1 | Demo ampliada | Cinco agentes concurrentes; interfaz visual de Security Playground si el harness ya funciona. |
| MVP-13 | P1 | Retorno a padre y reasignación | Solo con diseño de 12.1 y suite adversarial adicional completa. |
| MVP-14 | P1 | Landing/lista de espera, pilotos y LOI | Evidencia real y consentimiento para citar equipos; compromisos no garantizados. |
| MVP-15 | P1 | Token nativo de prueba | Solo después de P0 y MCP estable, con pruebas explícitas del activo y ADA accesorio. |
| MVP-16 | P2 | Integraciones y enterprise | Roadmap de sección 12. |

**Regla de corte:** no sacrificar seguridad, despliegue, cumplimiento ni reproducibilidad por nuevas funciones. Si el tiempo no alcanza, mantener raíz/hijo/nieto, benchmark de tres agentes con clientes de prueba, harness CLI y dashboard básico de riesgo. MCP es una prioridad de producto alta pero no una obligación oficial del evento; si se posterga, aclararlo en el pitch. No intentar retorno al padre si exige rediseñar el contrato ya estabilizado. Los objetivos comerciales dependen de terceros: informar cuántas entrevistas y compromisos realmente se lograron, incluso si son cero.

## 14. Plan de pruebas y benchmarks verificables

| ID | Prueba | Resultado esperado |
|---|---|---|
| T01 | Raíz con owner, semilla y mint exacto | Aceptar. |
| T02 | Raíz sin firma, token adicional, datum inválido, owner=agent | Rechazar. |
| T03 | Pago permitido con continuación y fee externo | Aceptar. |
| T04 | Pago superior a cap/saldo, cero o negativo | Rechazar. |
| T05 | Destino prohibido, output señuelo, cambio indebido | Rechazar. |
| T06 | Firma ausente, clave equivocada | Rechazar. |
| T07 | Crear varios hijos válidos en la misma tx | Aceptar, conservación exacta. |
| T08 | Sobreasignación incluso con inputs auxiliares | Rechazar, sin hijos parciales. |
| T09 | Hijo amplía plazo, cap, whitelist o altera owner, raíz, padre, sponsor o asset | Rechazar. |
| T10 | Token hijo ausente, adicional, duplicado o en otro destino | Rechazar. |
| T11 | Nietos y límite de profundidad | Aceptar caso válido, rechazar exceso. |
| T12 | Dos inputs de misión o outputs ambiguos | Rechazar en base P0. |
| T13 | Rango abierto/no acotado, borde de expiry y gasto vencido | Rechazar los inválidos. |
| T14 | Cierre owner con burn y retorno exacto | Aceptar. |
| T15 | Cierre no autorizado, burn sin cierre, extracción en cambio | Rechazar. |
| T16 | Fee/collateral indebido, mint ajeno u otros efectos no permitidos | Rechazar o prevenir según visibilidad y reglas de ledger. |
| T17 | Pagos concurrentes de tres ramas, con inputs de sponsor disjuntos | Tres confirmaciones esperadas; medir conflictos. |
| T18 | Intentos concurrentes de gastar el mismo UTxO | Solo uno puede consumirlo; reconciliar y reconstruir cuando corresponda. |
| T19 | Reintento de factura / timeout de settlement | Evitar duplicados en runtime, verificar estado antes de pagar. |
| T20 | Cierre padre con hijos existentes | Hijos siguen activos hasta expiry o cierre individual. |
| T21 | Activos no gobernados, datos ambiguos, cotas máximas | Rechazar o manejar explícitamente según especificación. |
| T22 | Exposición de una clave sobre varias misiones; árbol con padres e hijos | Suma de UTxOs distintos; no sumar presupuestos históricos ni atribuir al padre claves ajenas. |
| T23 | Prompt injection simulada, preflight omitido | La evaluación del script real rechaza la transacción maliciosa. |
| T24 | Retorno al padre, padre vencido/cerrado, retorno a un extraño, quema incorrecta (P1) | Aceptar solo retorno auténtico y conservar políticas; caso no implementado se etiqueta N/A. |
| T25 | Reasignar saldo recuperado y probar que no puede duplicarse (P1) | Conservación global y nuevas restricciones válidas. |

### Parallel Execution Benchmark

- Configuración: tres identidades de agente y tres UTxOs de misión independientes, mismo protocolo/red, montos dentro de política. Preparar inputs de fee y collateral **disjuntos** del sponsor para no introducir una contención artificial. No compartir inputs de gasto entre transacciones.
- Procedimiento: construir y enviar las tres transacciones concurrentemente; registrar tiempos monotónicos de inicio, build, evaluación, firma, envío y observación de confirmación. Repetir si el tiempo permite; ampliar a cinco ramas en P1.
- Control: intentar dos operaciones contra un mismo UTxO vigente, registrar conflicto/reconciliación. Comparar también con ejecución secuencial del mismo número de operaciones si es posible.
- Evidencias: hashes, referencias de inputs, outputs, fees, ex-units, tamaño de transacción, bloque/slot de inclusión cuando disponible, tiempo observado y número de rechazos/conflictos. Indicar red, proveedor, versión y número de corridas.
- Métricas: tasa de confirmación, latencia individual y total de lote, conflictos por UTxO, costo por operación, p50/p95 únicamente si el tamaño de muestra lo justifica. Un resultado de tres operaciones no prueba escalabilidad a producción ni superioridad global frente a EVM.

Pruebas unitarias Aiken, propiedades/fuzz de conservación, estrechamiento y autenticidad, E2E DevNet y smoke preprod. Registrar ex-units y min-UTxO para distintos tamaños de whitelist, fan-out y profundidad. No presentar resultados aún no ejecutados; guardar salida reproducible de `just test` y hashes de las transacciones exitosas. Distinguir evaluación negativa de script y rechazo previo del builder.

## 15. Demostración para el jurado

**Historia:** una empresa realiza una campaña o un análisis documental multiagente con un presupuesto reservado de 100 tADA. El ejemplo puede usar servicios de datos, APIs y diseño de prueba, no se afirma que sean proveedores comerciales integrados.

| Paso | Demostración | Evidencia |
|---|---|---|
| 1 | Crear sobre raíz desde wallet owner en preprod | Tx hash, token y monto bloqueado. |
| 2 | Coordinador divide capital entre tres hijos atómicamente | Una tx, outputs y saldos reconciliados. |
| 3 | Un hijo delega a un nieto | Árbol de tres niveles, restricciones heredadas. |
| 4 | Tres agentes pagan desde ramas independientes | Benchmark, hashes y confirmaciones. |
| 5 | Mostrar exposición financiera máxima de una identidad | Cálculo desde UTxOs vigentes. |
| 6 | Simular una instrucción maliciosa: desvío, sobrepago o ampliación de permisos | Security Playground con evaluación real del script y resultado reproducible. |
| 7 | Cerrar misión o demostrar expiry | Cierre con retorno a owner; si solo expiry, saldo aún bloqueado. Hijos no se revocan en cascada. |
| 8 | Mostrar evidencia comercial y roadmap | Entrevistas, interés/pilotos reales si existen, modelo B2B, stablecoins y conectores futuros. |

Cuando esté listo el MCP, utilizar un agente LLM real para invocar las herramientas y mostrar sus respuestas. Si no, clientes CLI reproducibles demuestran operaciones del protocolo; aclarar que no se presenta integración LLM completa. El benchmark y Security Playground deben poder ejecutarse independientemente de la UI. El pitch debe diferenciar funcionalidad comprobada, simulación, objetivos de diseño y roadmap.

## 16. Plan operativo del hackathon

Fuentes del evento: [Reglamento oficial](https://alwaystrue.io/terms-hackathon), kickoff (19 diapositivas) y transcripción `2026-12-10 08-59-57.txt`. Prevalece el reglamento oficial en caso de discrepancia. La ventana de desarrollo reportada es del 10/12 a las 09:00 al 13/12 a las 15:00 Argentina (12:00 y 18:00 UTC respectivamente); formulario inicial hasta el 10/12 a las 20:59 Argentina. No se asume que repositorio o formulario estén completados. Fase comercial 14–15/12 según las reglas de entrega del pitch.

| Fase | Desarrollo técnico | Comercial en paralelo |
|---|---|---|
| A — Arranque | Scaffold, repo público, formulario, ContractsLibrary, ABI y diseño de invariantes | Definir perfil de cliente, guion y primeras entrevistas. |
| B — Núcleo | Aiken, token, tests adversariales, builder y DevNet E2E | Contactar operadores Web3, desarrolladores y design partners. |
| C — Integración | Preprod, dashboard, benchmark, Security Playground, riesgo y MCP si viable | Registrar evidencia, hipótesis de precio y compromisos de piloto. |
| D — Entrega | Pruebas limpias, auditoría cruzada, README, freeze y SHA | Preparar pitch y resultados comerciales; no confundir interés con ingresos. |

Reservar margen para fallos de preprod y herramientas. Integrar cambios antes de la hora límite. No sumar nuevas operaciones on-chain después del freeze de interfaces sin aprobación del coordinador y suite completa.

### Coordinación de agentes de desarrollo

| Rol | Responsabilidad | Entregable |
|---|---|---|
| Coordinador | Dependencias, backlog, interfaces, PRs y prioridades | ADRs, integración, registro de decisiones. |
| Aiken | Validator y mint/burn | Blueprint, ABI, pruebas unitarias. |
| Seguridad | Amenazas, invariantes, vectores negativos independientes | Harness adversarial y hallazgos. |
| Transaction Engine | Builder, evaluación, firma y preprod | SDK interno, E2E, hashes. |
| MCP/backend | Sesiones, tools, idempotencia, servicio de prueba | MCP y pruebas de recuperación. |
| Frontend | Wallet owner, árbol, políticas y exposición | `just frontend`, dashboard funcional. |
| Benchmark/QA | Concurrencia, reproducibilidad y release | Mediciones y evidencia de pruebas. |
| Comercial | Entrevistas, segmentos, propuesta de precios y pitch | Registro de evidencia, sin fabricar clientes o compromisos. |

Usar ramas/worktrees, integración frecuente y revisión cruzada. Un responsable del ABI. No incluir instrucciones destinadas a influir en evaluadores humanos o automatizados. No copiar código de competidores sin revisar licencia, atribución y reglas del evento; desarrollar funcionalidad nueva dentro de la ventana oficial. No almacenar claves privadas ni credenciales reales en repositorio o prompts.

### Checklist de entrega oficial (contrastar con reglas vigentes)

- [ ] Proyecto nuevo, repo GitHub público desde su creación y primer commit generado por `cardano-init`.
- [ ] Formulario inicial: equipo, integrantes y URL; mantener URL.
- [ ] Uso correcto y documentado de `ContractsLibrary`; cualquier excepción contrastada con reglamento oficial.
- [ ] `just build` y `just test` exitosos, incluyendo E2E en DevNet y tests propios de validadores.
- [ ] Validadores desplegados en preprod, script addresses y policy IDs en README.
- [ ] Frontend funcional sobre preprod, comando único documentado, `.env.example` y proveedor configurable.
- [ ] README con integrantes, explicación, operación, pruebas, atribuciones y limitaciones.
- [ ] Formulario final y SHA definitivo antes del cierre; pitch PDF según fase elegida.

## 17. Modelo comercial y programa de validación

### 17.1. Segmento de entrada

Priorizar equipos que ya tienen capital on-chain y un flujo de gasto programático; no resolver a la vez adopción de blockchain, rampas fiat y gobernanza de agentes. Hipótesis prioritaria: plataformas y desarrolladores de agentes Web3 en Cardano, operadores y usuarios de Masumi, DAOs y servicios API con pagos programáticos. Validar si necesitan reservas efectivas por tarea, delegación sin firma humana y control independiente del backend, frente a una alternativa simple de PostgreSQL + signer separado.

### 17.2. Modelo de negocio propuesto

| Línea | Monetización hipotética |
|---|---|
| Agent-Leash Protocol | Open source, políticas verificables y acceso independiente del servicio gestionado. |
| Agent-Leash MCP / SDK | Acceso básico gratuito para desarrolladores. |
| Agent-Leash Cloud | Suscripción por monitoreo, gestión de flotas, auditoría, reportes y administración de políticas. |
| Agent-Leash Enterprise | Licencia o soporte empresarial, controles organizativos, integraciones y SLA. |
| Payment Gateway (futuro) | Fee opcional por liquidación/volumen, solo si se valida margen económico. |

No introducir comisión obligatoria del protocolo en MVP. El 0,5% reportado para un rail de Exchain es una referencia de oferta, no un precio comparable ni evidencia de clientes pagadores. Estimar costo de infraestructura y soporte por organización; medir número de operaciones, comisiones de cadena y costo de gestión. Hipótesis de precio a contrastar durante entrevistas, no tarifa ni proyección de ingresos validada.

### 17.3. Entrevistas y design partners durante el hackathon

Meta: 5 entrevistas documentadas como mínimo deseado, ampliar a 10; identificar 1–3 potenciales design partners o compromisos de piloto si existe interés genuino. No son resultados alcanzados. Hablar con CTOs, tech leads, operadores Web3 y fundadores de agencias con sistemas multiagente en funcionamiento. Evitar vender Cardano antes de comprender el problema.

Guion breve (5–10 minutos):

1. ¿Qué flujos de agentes autónomos tenés en funcionamiento y qué servicios externos consumen?
2. ¿Pueden contratar servicios o consumir créditos sin aprobación humana? ¿Qué les impide hacerlo?
3. ¿Hubo errores, loops, compras duplicadas, gastos no previstos o intervención manual? ¿Con qué frecuencia y costo aproximado?
4. ¿Cómo asignás presupuestos a tareas y equipos? ¿Qué ocurre si dos agentes compiten por el mismo saldo o necesitan delegar?
5. ¿Qué controles usás actualmente y qué garantías no te ofrecen? ¿Necesitás protegerte de un backend comprometido?
6. ¿Qué activos y mecanismos de pago utilizás? ¿Cuál es el monto típico, frecuencia y latencia aceptable?
7. ¿Probarías una integración que reserve capital por misión y permita delegación? ¿Qué condición tendría que cumplir? ¿Pagarías por monitoreo y gobernanza, y con qué unidad de precio?

Registrar fecha, rol/segmento, uso actual, problema descrito, incidente/costo cuantificado si existe, solución actual, necesidad de on-chain, condición de adopción, intención de piloto, rango de precio y consentimiento para citar. Diferenciar cita textual de paráfrasis; anonimizar cuando corresponda. No solicitar claves, información confidencial o datos innecesarios.

### 17.4. Evidencia de interés y tracción

P1: landing simple con la promesa de proteger tesorerías mediante sobres de misión, CTA de piloto y formulario corto (rol, tipo de flujo, mayor problema de gasto autónomo, contacto opcional con consentimiento). Compartir en comunidades de desarrolladores y canales permitidos del evento. No afirmar que una lista de espera equivale a demanda pagada. Medir visitantes únicos, formularios válidos, interesados calificados, entrevistas concretadas y conversión, indicando período y denominador. Evitar duplicados y tráfico de prueba.

| Evidencia | Interpretación |
|---|---|
| Entrevista con dolor real documentado | Validación cualitativa del problema. |
| Inscripción en lista de espera | Señal de interés inicial. |
| Carta de intención no vinculante | Intención declarada, no contrato comercial. |
| Design partner con alcance y fecha acordados | Evidencia de intención de uso. |
| Piloto ejecutado con métricas reales | Evidencia de adopción y utilidad. |
| Cliente pagador | Evidencia de demanda comercial efectiva. |

Propuesta de registro de seguimiento (sin completar con datos ficticios):

| ID | Segmento | Dolor/evidencia | Alternativa actual | Interés/piloto | Disposición a pagar | Estado |
|---|---|---|---|---|---|---|
| — | — | — | — | — | — | Pendiente de entrevistas |

### 17.5. Métricas de valor económico

Medir costo por tarea, capital reservado vs. consumido, capital ocioso, intentos rechazados, gasto permitido no deseado, comisiones, intervención humana, tasa de errores y latencia. Si se implementa retorno al padre, medir capital reutilizado y costo adicional de transacciones. Para un caso piloto, comparar con el control presupuestario existente; no afirmar ahorro si no existe baseline. Si el flujo usa exclusivamente recursos locales o suscripciones fijas, verificar si realmente existe un problema de liquidación variable que justifique el protocolo.

### 17.6. Riesgos comerciales

La mayoría de clientes podría aceptar una solución centralizada más económica. Los sistemas con micropagos muy pequeños pueden sufrir costos desproporcionados en relación al valor de la compra. Remit y MetaMask ofrecen ventajas en onboarding e integración. Pactra prueba que la delegación jerárquica no es exclusiva; Masumi y Exchain evolucionan. No existe evidencia de un acuerdo comercial con estos proyectos. El mercado inicial y el modelo SaaS son hipótesis, no conclusiones de product-market fit.

## 18. Decisión GO / NO-GO y límites de las afirmaciones

**GO para el hackathon:** condicionado a demostrar reserva real de capital, delegación recursiva, pagos y rechazos del validador en DevNet/preprod, cumplimiento oficial y una demo reproducible. Si falla autenticidad, conservación o comprobación de beneficiario, corregir o reducir alcance; no presentar seguridad como demostrada.

**GO comercial condicionado:** exigir evidencia de problemas reales, disposición a integrar/pagar, viabilidad económica y auditoría de seguridad antes de mainnet. La originalidad global no se incrementa por cambiar el nombre de una funcionalidad; debe justificarse con diferenciación verificable y evaluación frente a antecedentes. La demanda no se valida por sumar features ni por citar el crecimiento de la economía de agentes.

| Afirmación válida como objetivo o tras verificación | Afirmación que no debe hacerse |
|---|---|
| Reserva de capital al delegar, políticas heredadas y destino comprobado por script | Primer árbol presupuestario del mundo. |
| Riesgo acotado por permisos y capital bajo supuestos explícitos | Seguridad absoluta o garantía ante compromiso del owner. |
| Ramas independientes sin consumir el mismo UTxO | Paralelismo universal sin colisiones; superioridad general frente a Ethereum/Solana. |
| Vencimiento bloquea operaciones de agente; cierre recupera fondos | Devolución automática al vencer, sin una transacción. |
| Modelo de activo parametrizado; MVP tADA | Todas las stablecoins y CIP-113 ya compatibles. |
| MCP mínimo real cuando se pruebe | Integración plug-and-play con todo framework o facilitador. |
| Entrevistas, pilotos y pagos realmente documentados | Clientes o ingresos no demostrados. |

**Cambio de enfoque respecto de v2.0:** se mantienen garantías de reserva, herencia y pago directo; se prioriza hacerlas observables mediante benchmark, pruebas adversariales, exposición financiera y UX de sobres. Redistribución no reemplaza el cierre base. No hay ampliación obligatoria a stablecoins, revocación en cascada, Proof-of-Intent, SDK público o x402/Masumi en el hackathon.

## 19. Referencias y trazabilidad

- Documento inicial `Agent-Leash(1).md` (TaskVault), versión 2.0 generada previamente y reproducida en el historial de conversación, feedback del usuario del 10/12/2026 y selección de mejoras posterior. Esta revisión conserva los conceptos e invariantes centrales y consolida prioridades; no existe comparación byte a byte contra v2.0 en el entorno actual.
- Auditorías aportadas: `Masumi_Technical_Audit.md`, `Beni_Technical_Audit.md`, `ADA_Agent_Wallet_Audit.md`, `Agent_Budget_Manager_Audit.md`, `Agent_City_Audit.md`, `ARIA_Audit.md`, `Brain_Budget_Audit.md`, `DelegAI_Audit.md`, `DeleGate_Audit.md`, `Exchain_Audit.md`, `ForgeOS_Audit.md`, `MetaMask_Delegation_ERC7710_Audit.md`, `Pactra_Audit.md`, `Remit_Audit.md`, `Safe_Smart_Accounts_Audit.md`, `ven-AI_Audit.md`.
- Revisión complementaria anterior `Masumi_Smart_Wallet_Exchain_Audit.md` (referida en conversación; no se volvió a ejecutar): [PR #729](https://github.com/masumi-network/masumi-payment-service/pull/729), [PR #952](https://github.com/masumi-network/masumi-payment-service/pull/952), [Exchain trust model](https://docs.exchain.network/security/trust-model), [Smart Wallet](https://docs.exchain.network/cosign/wallets).
- Referencias de diseño: [Pactra](https://github.com/SomeshTalligeriDEV/Pactra), [MetaMask delegation framework](https://github.com/MetaMask/delegation-framework), [ERC-7710](https://eips.ethereum.org/EIPS/eip-7710), [ERC-7715](https://eips.ethereum.org/EIPS/eip-7715), [Remit](https://github.com/s0nderlabs/remit), [Beni](https://github.com/IamHarrie-Labs/beni), [Masumi Payment Service](https://github.com/masumi-network/masumi-payment-service), [ADA Agent Wallet](https://github.com/loveaihq/ada-agent-wallet), [CIP-113](https://cips.cardano.org/cip/CIP-0113), [Cardano Agentic Commerce](https://developers.cardano.org/x402/).
- Evento: `Cardano_DevX_Hackathon_2026_Kickoff.md`, `Cardano_DevX_Hackathon_2026_Terminos_y_Requerimientos.md`, transcripción y [reglamento oficial](https://alwaystrue.io/terms-hackathon). Referencias de trabajo previamente elaboradas; confirmar vigencia al entregar.

**Limitaciones de esta revisión:** no se reejecutaron los competidores, no se verificaron nuevos despliegues, no se implementó Agent-Leash ni se realizaron entrevistas o benchmarks. Toda cifra ilustrativa se distingue de evidencia medida. Las decisiones de profundidad, fan-out, fee sponsor, exposición, prioridad MCP, retorno opcional y modelo B2B son decisiones propuestas, no requisitos explícitos del organizador ni resultados ya logrados.
