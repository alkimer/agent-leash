# Agent-Leash — Metadata descriptiva de operaciones y auditoría financiera

**Versión:** 1.0  
**Fecha:** 10/12/2026  
**Destinatario:** agente desarrollador de Agent-Leash  
**Estado:** especificación de implementación; no implica código implementado ni pruebas ejecutadas.

## 1. Objetivo y alcance

Agregar información descriptiva a los pagos y demás operaciones financieras, visible en el dashboard y disponible para agentes vía REST y MCP. Permitir publicar voluntariamente una descripción en Cardano utilizando CIP-20. Conservar la trazabilidad entre la intención de pago, la transacción confirmada y el costo real de red.

La captura de descripciones en PAY, su visualización y la publicación opcional CIP-20 son la prioridad del cambio. Extender el mecanismo a CREATE_ROOT, DELEGATE, CLOSE y TOP_UP cuando sus flujos estén disponibles. Para PURCHASE (compra x402), integrar solamente si la transacción con metadata es admitida por la versión real del facilitador oficial. No desarrollar un protocolo de pagos alternativo.

Este documento complementa el diseño MVP y el diseño de wallets individuales. No cambia el modelo de negocio: SaaS más recargo del 20% al suministro de ADA, no por transacción; tesorería controlada por el cliente, sponsor individual gestionado por Agent-Leash y saldos consultados en Cardano. Los nuevos campos son descriptivos, no una autorización de gasto.

## 2. Requisitos funcionales

| ID | Requisito | Prioridad |
|---|---|---|
| MD-01 | Recibir descripción obligatoria en nuevos pagos iniciados por UI, REST y MCP. | P0 de esta mejora |
| MD-02 | Recibir categoría, referencia, proveedor e identificador de factura opcionales. | P0 |
| MD-03 | Guardar descripción y campos opcionales de forma privada por defecto. | P0 |
| MD-04 | Publicar texto CIP-20 únicamente mediante consentimiento explícito y política de organización habilitada. | P0 |
| MD-05 | Mostrar columna Description y detalle de operación en el historial existente. | P0 |
| MD-06 | Mantener idempotencia, aislamiento por organización y vinculación entre operación y tx hash. | P0 |
| MD-07 | Mostrar fee real, estado de confirmación y estado de publicación. | P0 |
| MD-08 | Reutilizar la misma estructura para creación, delegación, cierre y recarga. | P1 |
| MD-09 | Integrar publicación opcional con el flujo x402 oficial, únicamente tras prueba de compatibilidad. | P1 |

Las prioridades son relativas a esta mejora: no deben desplazar los requisitos obligatorios del hackathon ni las pruebas del núcleo financiero.

## 3. Contrato de datos de aplicación

Reutilizar el esquema Zod y los tipos compartidos existentes. Los siguientes nombres son una propuesta de API interna de Agent-Leash, no campos normativos de CIP-20 o x402.

| Campo | Tipo | Reglas implementadas | Ejemplo |
|---|---|---|---|
| `description` | string | Obligatorio para PAY nuevo; 1–240 bytes UTF-8 luego de trim | Análisis de imágenes satelitales |
| `category` | string opcional | 1–48 bytes UTF-8 | Data Processing |
| `reference` | string opcional | 1–64 bytes UTF-8 (máx. 54 bytes si `publishOnChain=true`) | TASK-0042 |
| `provider` | string opcional | 1–80 bytes UTF-8 (máx. 55 bytes si `publishOnChain=true`) | Satellite API |
| `invoiceId` | string opcional | 1–64 bytes UTF-8 (máx. 54 bytes si `publishOnChain=true`) | INV-2026-001 |
| `publishOnChain` | boolean | Opcional; default false | false |
| `publicDescription` | string opcional | Máximo 52 bytes UTF-8 (más prefijo `description:` = 64); requerido si se solicita publicación | Análisis satelital |

Todos los límites son de aplicación, excepto el máximo de 64 bytes por elemento de metadata de Cardano. Medir bytes con `Buffer.byteLength(text, 'utf8')` en backend, no `string.length`. Rechazar controles, CR/LF y texto vacío tras trim; aceptar acentos y Unicode válidos. No truncar silenciosamente ni romper caracteres multibyte. No asumir que una factura o referencia es única globalmente. No aceptar HTML como contenido ejecutable.

**Privacidad por defecto y publicación explícita (actualizado 11/12/2026):** `description`, `category`, `reference`, `provider` e `invoiceId` son privados por defecto (`publishOnChain=false`: no se escribe metadata `674` en Cardano). Cuando el usuario marca `Publish details on-chain (CIP-20)` (`publishOnChain=true`), **todos los campos ingresados** (`publicDescription`/`description`, `category`, `reference`, `provider`, `invoiceId`) se transfieren a la blockchain en la etiqueta CIP-20 `674` respetando el tope de 64 bytes UTF-8 por línea. En el dashboard se utiliza un **único** campo `Description` (privado hasta 240 bytes; al tildar publicación on-chain pasa a validarse en 52 bytes y enviarse como `description` y `publicDescription`); en REST/MCP sigue admitiéndose `publicDescription` separado para integraciones automatizadas. No publicar nombres personales, secretos, API keys o tokens; la organización debe tener `allow_onchain_metadata` habilitado.

### 3.1. Ejemplo REST/MCP

Conservar el endpoint y los parámetros reales del repositorio. Ejemplo conceptual de extensión del body de PAY (el destinatario de ejemplo es un placeholder, no una dirección válida):

```json
{
  "operationId": "550e8400-e29b-41d4-a716-446655440000",
  "recipient": "<dirección Cardano válida>",
  "amount": "2000000",
  "details": {
    "description": "Análisis de imágenes satelitales",
    "category": "Data Processing",
    "reference": "TASK-0042",
    "provider": "Satellite API",
    "invoiceId": "INV-2026-001",
    "publishOnChain": true,
    "publicDescription": "Análisis satelital"
  }
}
```

El monto se mantiene en lovelace como string decimal si esa es la convención del API actual. No modificar el ABI del contrato ni los parámetros de autorización existentes. El campo `details` se agrega al esquema compartido y a la herramienta MCP `pay`, manteniendo sus demás argumentos. Para operaciones antiguas sin descripción, mostrar «Sin descripción». Si existen clientes automáticos previos, coordinar su actualización antes de hacer obligatorio el campo; si hace falta transición, aceptar temporalmente la omisión con un indicador de legado, no fabricar un motivo de pago.

### 3.2. Idempotencia

Incluir los detalles normalizados y la elección de publicación en el hash de petición que ya usa Operation Registry. El mismo `operationId`, principal y payload devuelve la misma operación; cambiar descripción, monto o publicación con el mismo identificador produce conflicto según el manejo existente (HTTP 409 en REST). Congelar los datos al aceptar la operación; no permitir modificar la descripción original de una transacción ya construida o firmada. Las correcciones futuras, si se implementan, serán anotaciones privadas separadas, nunca una alteración de la intención original ni de la metadata publicada.

## 4. Metadata on-chain — CIP-20

Utilizar la especificación publicada [CIP-20](https://cips.cardano.org/cip/CIP-20), etiqueta `674`, mapa con `msg` como arreglo de strings. El estándar permite hasta 64 bytes UTF-8 por string. Los textos prefijados del ejemplo son convenciones de Agent-Leash para lectura humana, no un nuevo esquema interoperable de facturas ni una extensión normativa del CIP.

Ejemplo de metadata cuando se habilitó la publicación:

```json
{
  "674": {
    "msg": [
      "Agent-Leash",
      "operation:550e8400-e29b-41d4-a716-446655440000",
      "type:PAY",
      "description:Análisis satelital",
      "category:Data Processing",
      "reference:TASK-0042",
      "provider:Satellite API",
      "invoiceId:INV-2026-001"
    ]
  }
}
```

- Cuando `publishOnChain=true`, se incluyen las líneas base (`Agent-Leash`, `operation:<uuid>`, `type:<CREATE_ROOT|PAY|DELEGATE|CLOSE>`, `description:<publicDescription>`) seguidas de cada campo opcional completado (`category:`, `reference:`, `provider:`, `invoiceId:`), validando cada string ≤ 64 bytes UTF-8.
- Si `publishOnChain=false`, no añadir metadata descriptiva Agent-Leash, ni siquiera el UUID. Mantener intacta cualquier metadata requerida por otro componente legítimo. Nunca borrar ni sobrescribir una etiqueta 674 existente sin coordinar su composición; una etiqueta tiene una sola entrada. Si existe una colisión no compatible, devolver un error explícito antes de firmar.
- Validar límite por cadena y tamaño de transacción antes de construir/firmar.
- La metadata incrementa el tamaño de la transacción y puede aumentar el network fee. Calcularlo nuevamente con parámetros de red vigentes.
- El identificador de operación permite correlación, pero no demuestra identidad comercial, autenticidad del proveedor, cumplimiento de una factura ni entrega del servicio. Los metadatos son visibles públicamente y no se pueden editar después de confirmados. Una transacción confirmada no implica una prestación satisfactoria.
- No guardar amount, fee, txHash o saldo en metadata: están disponibles en la transacción o ledger; el hash definitivo depende del cuerpo construido, incluida la vinculación de auxiliary data.

### 4.1. Integración MeshJS

Inspeccionar el `package.json`, lockfile y constructor actual de transacciones. Reutilizar la versión instalada; no migrar el builder por esta mejora. La documentación de Mesh describe tanto `MeshTxBuilder` legado como el nuevo `TxBuilder`.

Para un flujo existente basado en `MeshTxBuilder`:

```typescript
// Ejemplo del patrón implementado en off-chain/src/chain/mesh-builder.ts (antes de complete()):
const cip20 = buildCip20Metadata(
  operationId,
  'PAY',
  publicDescription,
  { category, reference, provider, invoiceId },
);
if (!cip20.ok) return cip20;
tx.metadataValue('674', cip20.data['674']);
```

Para `TxBuilder` nuevo, usar las partes `message` o `metadata` según el API documentado de la versión fijada, preservando el arreglo de mensajes. No combinar ambas para la misma etiqueta. No implementar serialización CBOR ni hashing de auxiliary data manualmente; delegar en SDK.

La metadata debe incorporarse **antes** de balancear, evaluar, calcular fees, obtener el body definitivo y recolectar todas las firmas. Verificar el hash y el auxiliary data antes de firmar y al reconciliar. No agregar metadata a una transacción firmada ni reutilizar testigos anteriores tras cambiar el body. El validador Aiken y el MissionDatum no necesitan cambios por esta mejora descriptiva; volver a ejecutar las pruebas de las reglas financieras.

## 5. Backend, persistencia y reconciliación

Extender Operation Registry en lugar de crear un segundo registro de operaciones. Aplicar una migración compatible con datos existentes. Campos lógicos sugeridos (adaptar al ORM y nombres actuales):

| Campo | Tipo lógico | Observación |
|---|---|---|
| `details_json` | JSON nullable | Datos descriptivos originales normalizados, acceso por organización |
| `publication_requested` | boolean | Default false; auditar consentimiento/política |
| `publication_state` | enum interno | NOT_REQUESTED, PENDING, VERIFIED, NOT_CONFIRMED, MISMATCH |
| `confirmed_fee_lovelace` | entero/string nullable | Según tx canónica confirmada, no estimación del builder |
| `metadata_verified_at` | timestamp nullable | Momento de última verificación |

Reutilizar los campos existentes de operación, principal, organización, misión, txHash, red, estado y timestamps. No duplicar saldos monetarios, no almacenar claves privadas y no reemplazar el registro de confirmación actual. SQLite contiene información operativa, no autoridad sobre fondos.

Flujo:

1. Autenticar principal; verificar acceso a la misión y organización; normalizar detalles y evaluar política de publicación.
2. Crear o recuperar operación idempotente; reservar inputs con mecanismos existentes.
3. Construir el pago con o sin CIP-20, verificar política financiera y ajustar fee. No cambiar monto al proveedor ni consumir presupuesto de misión para cubrir costo extra de metadata.
4. Firmar y enviar con flujo existente; registrar hash/bytes de forma segura antes del submit. No recrear otra tx por timeout.
5. Obtener tx canónica por hash y red mediante el proveedor/indexador ya configurado. Verificar éxito de ejecución, inputs/outputs de misión y sponsor, fee real y, si se solicitó, el contenido CIP-20 esperado. El `msg` por sí solo no autoriza imputación de costos a una organización.
6. Actualizar estado financiero y estado de publicación separadamente. Si la metadata no está disponible temporalmente, mantener PENDING y reintentar consulta; si no coincide, marcar MISMATCH y alertar. No repetir un pago confirmado para corregir metadata. Si la tx fue rechazada, expirada o reemplazada según el mecanismo existente, no presentar metadata como confirmada.
7. Ante rollback, revertir estado de confirmación y volver a reconciliar según la política existente. Distinguir fees de ejecución normal de pérdidas de collateral; nunca sumar estas últimas como si fueran fee ordinario.

Los campos privados deben respetar autorización por organización en lectura, listado, detalle, exportación y logs. Evitar volcar el payload completo a logs. El resultado de API/MCP puede mostrar estado de publicación y fee confirmado sin exponer datos de otros clientes. No usar metadata como prueba de derechos o permisos.

## 6. Dashboard

### 6.1. Formulario de pago

Mantener los campos actuales de misión, destinatario y monto. Agregar sección **Payment details**:

- `Description` único (requerido, privado por defecto), más sección expandible **+ Optional fields** con `Category`, `Reference`, `Provider` e `Invoice ID`.
- Checkbox **Publish details on-chain (CIP-20)**, desactivado por defecto. Al activarlo, muestra contador de bytes UTF-8 (`X / 52 bytes`) sobre `Description`, valida los límites on-chain de todos los campos completados, muestra advertencia «Público y permanente en Cardano» y envía todo en label `674`.
- Mostrar costo estimado de red cuando el flujo existente lo permita, distinguiéndolo del fee confirmado. No agregar comisión comercial por tx.
- Mostrar errores de validación y de permisos sin perder texto ingresado. Escapar todo texto al renderizar. Si falla la publicación solicitada antes de enviar, no enviar silenciosamente una tx sin ella; pedir corrección o consentimiento para una intención diferente.

### 6.2. Historial y detalle

Extender la tabla actual sin eliminar columnas:

| Kind | Mission | Description | Amount | State | TxHash | Updated |
|---|---|---|---|---|---|---|
| PAY | 23b0c3…b2fe | Análisis satelital | 2 tADA | CONFIRMED | 26fd0139…f41a41 | hora local |

Fila ilustrativa, no datos adicionales verificados de una transacción existente. Truncar visualmente la descripción larga, con acceso al detalle completo. En mobile, mostrar descripción dentro de la fila expandible si falta espacio. Para datos históricos, mostrar «Sin descripción».

Al seleccionar la fila, mostrar todos los campos privados autorizados, monto, misión, agente cuando esté disponible, destinatario, tx hash completo, estado, timestamps, network fee real y estado de publicación. Mostrar únicamente como metadata confirmada los mensajes realmente recuperados y verificados. Agregar enlace al explorador compatible con la red usando la configuración existente; no asumir mainnet. Indicar claramente «No publicado», «Pendiente de verificación» o «Verificado on-chain».

## 7. MCP y x402

- Actualizar schema/descripción de la herramienta `pay` para que el agente indique qué compra o por qué paga. Ejemplo: «Compra de datos satelitales para la misión de investigación». La metadata no sustituye el motivo real ni una factura.
- `publishOnChain` por defecto false también desde MCP. La política de organización se impone en backend; no confiar en el LLM para autorizar publicación o proteger secretos. Si falta capacidad, rechazar publicación solicitada antes de construir.
- Para `purchase_service`, usar los mismos campos de auditoría internos cuando corresponda. No agregar campos propios a `PaymentRequired`, `PaymentPayload`, headers ni al esquema de x402. Conservar el contrato oficial de la versión fijada.
- Probar primero una compra x402 válida desde misión sin metadata. Luego con CIP-20, comprobar verificación, liquidación, inclusión válida, saldo del proveedor, continuación y fee del sponsor. El facilitador debe recibir el CBOR final completamente firmado; no modificarlo posteriormente.
- Si el facilitador no acepta la metadata o el gasto desde script, mantener el registro privado y deshabilitar explícitamente esa capacidad on-chain para compra x402. No sustituir el protocolo ni alterar automáticamente una intención que requería publicar; no realizar una segunda compra tras un estado incierto. PAY directo sigue siendo una operación independiente.

## 8. Extensión a otras operaciones

| Operación | Descripción ilustrativa | Nota |
|---|---|---|
| CREATE_ROOT | Presupuesto de campaña de marketing | Incluir antes de solicitar firma CIP-30 |
| DELEGATE | Subpresupuesto para investigación | No cambiar restricciones ni conservación |
| PAY | Compra de análisis satelital | Prioridad inicial |
| CLOSE | Finalización de investigación | Nunca bloquear recuperación por falta de descripción, crédito o sponsor |
| TOP_UP | Recarga sponsor | Si existe flujo de recargas; no publicar datos comerciales sensibles |

Reutilizar el mismo esquema, adaptando obligatoriedad según operación. Para CLOSE y cualquier salida de emergencia, la descripción y publicación son siempre opcionales; la recuperación del propietario no debe depender del servicio de metadata ni de la disponibilidad de SQLite. Mantener el mecanismo independiente de recuperación especificado en el documento de wallets.

## 9. Plan de implementación y entregables

1. Inspeccionar código real y pruebas, identificar schemas, API/MCP, builder, persistencia y tabla de operaciones. No inventar rutas o funciones que no existen.
2. Implementar tipos compartidos, normalización/validación, migración y autorización de publicación; adaptar clientes actuales.
3. Integrar CIP-20 en builder PAY y el registro de confirmación, conservando la firma y el fee sponsor actuales.
4. Actualizar REST/MCP y dashboard; incluir pruebas automáticas y datos de demo.
5. Ejecutar tests unitarios, integración DevNet y smoke preprod. Verificar metadata real en explorador/indexador de red correcta. Extender otros flujos solo si el núcleo está estable.

Entregar código, migración, pruebas, README con ejemplo REST/MCP válido, instrucciones para reproducir demo, hash de una tx con metadata y una sin metadata, resultado de pruebas y limitaciones encontradas. No crear dependencias nuevas si las actuales cubren la necesidad.

## 10. Suite de pruebas automáticas

| ID | Caso | Resultado esperado |
|---|---|---|
| MD-T01 | PAY nuevo con descripción válida | Operación aceptada, detalle persistido |
| MD-T02 | PAY nuevo sin descripción o solo espacios | Error de validación; sin tx |
| MD-T03 | Opcionales ausentes o completos | Esquema y persistencia coherentes |
| MD-T04 | Campo excede límite de bytes | Rechazo explícito, sin truncamiento |
| MD-T05 | Acentos y emoji cerca del límite | UTF-8 íntegro; cada mensaje <=64 bytes |
| MD-T06 | Mensaje CIP-20 exactamente 64 bytes y otro de 65 | Acepta 64; rechaza 65 |
| MD-T07 | Publicación omitida o false | No agrega metadata Agent-Leash; privado por defecto |
| MD-T08 | Publicación true sin permiso de organización | Rechazo antes de construir/firmar |
| MD-T09 | Publicación true sin texto público válido | Rechazo antes de firmar |
| MD-T10 | Publicación true con opcionales (`category`, `reference`, `provider`, `invoiceId`) | Se publican junto con `publicDescription`; `description` interna distinta no se filtra |
| MD-T11 | Etiqueta 674 ya presente | No sobrescribir; conflicto explícito si no hay composición segura |
| MD-T12 | PAY con metadata, inspección de CBOR | Etiqueta 674 y `msg` correctos, fee recalculado |
| MD-T13 | Intento de modificar metadata tras firma | No aceptar testigos obsoletos; no emitir tx modificada |
| MD-T14 | Pago real DevNet con metadata | Ledger confirma; monto y conservación intactos |
| MD-T15 | Pago real DevNet sin metadata | Ledger confirma; ningún mensaje Agent-Leash |
| MD-T16 | Pago fuera de cap/whitelist con metadata | Contrato rechaza igual que sin metadata |
| MD-T17 | Repetición mismo operationId y payload | Misma operación; no segundo pago |
| MD-T18 | Mismo operationId con descripción o publicación diferente | Conflicto idempotente |
| MD-T19 | Timeout tras submit | Reconciliar hash existente; no duplicar pago |
| MD-T20 | Confirmación con indexador metadata temporalmente ausente | Estado de publicación pendiente, no falsear éxito |
| MD-T21 | Metadata distinta de la esperada | MISMATCH; alerta, no nuevo pago |
| MD-T22 | Acceso cruzado entre organizaciones | Denegación de lista/detalle/datos privados |
| MD-T23 | Descripción con HTML, controles o contenido malicioso | Validación y renderizado seguro; sin ejecución |
| MD-T24 | Registro legado sin detalles | Migración conserva operación; UI Sin descripción |
| MD-T25 | Dashboard con publicación deshabilitada/habilitada | Contador UTF-8, advertencia y validaciones correctos |
| MD-T26 | Fee real vs estimado y pérdida de collateral | Mostrar conceptos separados; no cobrar recargo nuevo |
| MD-T27 | CLOSE de emergencia sin detalles o sponsor | Recuperación no bloqueada por esta funcionalidad |
| MD-T28 | Rollback de una tx con metadata | Reconciliar estado financiero y publicación |
| MD-T29 | Compra x402 real con CIP-20 (P1 condicional) | Facilitador oficial acepta y liquida; evidencia en cadena |
| MD-T30 | Compra x402 incompatible o estado incierto | Capacidad deshabilitada o reconciliación; sin protocolo alternativo ni pago duplicado |

Usar la infraestructura de tests existente (`just test` y suites del proyecto cuando correspondan). Los doubles sirven para fallos de proveedor y estados, pero MD-T14/15/16 requieren ejecución de ledger o evaluación real del script según caso. No enviar intencionalmente transacciones inválidas a preprod. MD-T29 requiere facilitador real y red soportada; si falla, documentar NO-GO y no anunciar compatibilidad. Las pruebas son especificaciones, no resultados ejecutados.

## 11. Criterios de aceptación (Definition of Done)

- Los pagos nuevos describen su finalidad desde UI, REST y MCP, con compatibilidad de registros anteriores.
- Los datos privados nunca se publican automáticamente; el consentimiento y la política se verifican antes de firmar.
- Una tx real de prueba contiene CIP-20 correcto y otra demuestra privacidad por defecto. Se muestran hashes y fee real.
- Las transacciones mantienen las garantías financieras y separación de claves/tesorería/sponsor.
- Historial y detalle muestran descripción, estado de publicación y metadata verificada.
- Idempotencia y aislamiento por cliente permanecen funcionales; no se altera la recuperación de fondos.
- No se introducen protocolos de pago, etiquetas metadata propias ni nuevos contratos para describir pagos.

## 12. Referencias y decisiones pendientes

Fuentes primarias consultadas el 10/12/2026:

- [CIP-20: Transaction message/comment metadata](https://cips.cardano.org/cip/CIP-20) — etiqueta 674, estructura msg, máximo 64 bytes por string UTF-8.
- [CIP-10: Transaction Metadata Label Registry](https://cips.cardano.org/cip/CIP-10) — registro de etiquetas.
- [Mesh SDK: Transaction Builder Basics (legacy)](https://meshjs.dev/apis/txbuilder/legacy/basics) — `metadataValue`.
- [Mesh SDK: Transaction Basics](https://meshjs.dev/apis/txbuilder/basics) y [Migration Basics](https://meshjs.dev/apis/txbuilder/migration/basics) — API moderna `message`/`metadata`; no mezclar etiquetas.
- [x402 oficial](https://github.com/x402-foundation/x402) y [facilitador Cardano](https://github.com/cardano-foundation/cardano-x402-facilitator) — mantener integración estándar; compatibilidad específica con script y metadata pendiente de ejecución.

Decisiones de implementación propuestas: límites de campos, objeto `details`, texto público separado y prioridades. Deben ajustarse al código real sin relajar privacidad ni semántica financiera. No se inspeccionó ni modificó el repositorio actual en esta tarea; los nombres de endpoints, tipos y columnas son instrucciones de diseño, no confirmación de que existan. No se ejecutaron tests ni se verificó una tx x402 con metadata. La publicación opcional en PAY directo es independiente de dicha compatibilidad.
