# Agent-Leash — Dos wallets por cliente, recargas y sponsoring individual

**Especificación de implementación para el agente desarrollador · v2.0 · 10/12/2026**  
**Estado:** diseño aprobado en sus decisiones de arquitectura; implementación y pruebas pendientes.

> ⚠️ **Actualización 11/12/2026 — [ADR-001 Modelo custodio](../adr/ADR-001-modelo-custodio.md).** El cliente **ya no trae ni conecta una billetera propia**: Agent-Leash crea y custodia la Treasury de cada cliente (una vez por cliente, derivación HD, raíz separada), además del Sponsor y los agentes. El cliente solo paga USD y ve "ADA disponibles" para asignar a sus agentes. Toda mención a *Treasury Wallet externa*, CIP-30, `signData`/CIP-8 o *Close soberano del owner sin Agent-Leash* queda **sustituida por el ADR-001** (ver notas `[ADR-001]` en cada sección). El resto del documento sigue vigente.

**Precedencia:** este documento sustituye íntegramente `Agent-Leash_Sponsor_Compartido_y_Billing.md` v1.0. En `Agent-Leash_MVP_Diseno.md` y `Agent-Leash_v2.md`, sustituye únicamente las decisiones incompatibles sobre sponsor compartido, créditos monetarios off-chain, recargos por transacción y recuperación de fondos. El resto del núcleo financiero, sus invariantes y requisitos de entrega se conservan. La revisión se realizó sobre el documento anterior de sponsor disponible en esta sesión; no sobre el código fuente del repositorio ni una copia local del diseño MVP actualizado.

## 1. Decisiones y alcance obligatorio

Implementar dos wallets convencionales de Cardano por organización, con autoridades criptográficas distintas, y un único dashboard:

| Componente | Decisión |
|---|---|
| Treasury Wallet | ~~Wallet externa del cliente, quien conserva exclusivamente su clave privada. Conexión por CIP-30.~~ **[ADR-001]** Wallet **gestionada por Agent-Leash**, una por cliente, creada la primera vez (HD, raíz de treasuries separada) y reutilizada en cada recarga. El cliente no ve llaves ni direcciones. |
| Sponsor Wallet | Cuenta HD exclusiva de esa organización, gestionada por el firmante de Agent-Leash. |
| Derivación sponsor | CIP-1852 / CIP-3, raíz independiente de la tesorería comercial y de las claves de agentes. |
| Fondos de misión | UTxOs autenticados en el contrato Aiken; no son otra wallet. |
| Saldo financiero | Cardano es la fuente de verdad. No mantener crédito monetario, saldo virtual ni débitos de clientes en SQLite. |
| Ingreso comercial | Suscripción SaaS + recargo configurable del 20% al suministrar ADA, cobrado por adelantado. |
| Network Fees | Se financian con ADA del sponsor individual; no se cobra otro recargo al ejecutar una tx. |
| Metadata | CIP-20, etiqueta 674 para trazabilidad de operaciones. |
| Pagos por servicios | x402 oficial exclusivamente, si supera la prueba de integración. |
| Hackathon | Solo tADA, recargas de demostración, sin procesar USD ni vender ADA real. |

**Invariantes:** ~~ningún agente, backend o sponsor obtiene la clave de la Treasury Wallet~~; ningún cliente utiliza fondos sponsor **ni treasury** de otro; la creación/delegación/pago/cierre conserva el capital de las misiones sin comisión comercial on-chain; ~~el owner puede recuperar fondos aun cuando Agent-Leash deje de funcionar~~.

> **[ADR-001]** Invariantes nuevas: la llave de Treasury solo la usa el firmante de Agent-Leash, nunca la reciben agentes, MCP ni logs/DB; las raíces de treasury, sponsor y agentes son distintas; el saldo del cliente se obtiene de UTxOs on-chain (nunca de SQLite); Agent-Leash puede recuperar fondos de misiones con una herramienta independiente de la API/DB (ver §6.3).

No implementar otra wallet de usuario, token de crédito, contrato de facturación, protocolo de pagos alternativo, sistema fiat propio o saldo virtual. Reutilizar el stack y el scaffold existente.

## 2. Arquitectura

```mermaid
flowchart TD
  C[Organización cliente] --> T[Treasury Wallet gestionada por Agent-Leash - ADR-001]
  C --> UI[Dashboard y API]
  C -. compra comercial / demo .-> R[Recarga]
  R --> T
  R --> S[Sponsor Wallet individual - CIP-1852]
  T -->|CreateRoot: capital| V[UTxOs de misión - Aiken]
  UI --> E[Transaction Engine]
  M[MCP y agentes] --> E
  E --> G[Signer de agente]
  E --> H[Signer sponsor aislado]
  H --> S
  S -->|Fee y collateral| L[Cardano]
  V -->|Pay / Delegate / Close| L
  V -->|Close: retorno| T
  E -. x402 oficial .-> X[Facilitador oficial]
  X --> L
  L --> I[Provider / reconciliación]
  I --> UI
  I --> D[(SQLite: registro operativo, no saldos)]
```

Ejemplo de dos clientes:

```text
Cliente A: Treasury A (owner A) + Sponsor A (cuenta HD 1)
Cliente B: Treasury B (owner B) + Sponsor B (cuenta HD 2)

Agent-Leash: tesorería comercial / wallet de distribución separada
             raíz HD de sponsors (no es la tesorería comercial)
             identidades de agentes (no son sponsors ni owners)
```

Una wallet por organización para fees no significa un único UTxO: preparar múltiples inputs normales y collateral independientes para permitir concurrencia. No asignar UTxOs de A a B, ni siquiera temporalmente. No usar una wallet pool común como fallback.

## 3. Modelo comercial y recargas

### 3.1. Separación de conceptos

| Concepto | Fuente | Destino |
|---|---|---|
| Capital para nuevas misiones | Treasury Wallet | UTxO de misión raíz |
| Pago al proveedor | UTxO de misión | Beneficiario autorizado |
| Delegación | UTxO padre | UTxOs hijos + continuación |
| Network Fee | Sponsor Wallet de esa organización | Ledger Cardano |
| Recargo comercial | USD pagados por adelantado al adquirir ADA | Agent-Leash (fuera de cadena) |
| Suscripción SaaS | Facturación comercial separada | Agent-Leash |
| Saldo recuperado | UTxO de misión | Dirección de retorno del owner |

La comisión de Cardano es un campo de la transacción; no existe una cuenta especial que se debite automáticamente. El builder debe seleccionar inputs del sponsor correcto, incluir su firma y devolver cambio al sponsor. El precio del proveedor no se confunde con la comisión de red. El collateral es una reserva de seguridad, no un fee normal.

### 3.2. Recarga comercial propuesta

El cliente adquiere una cantidad de ADA y decide cuánto enviar a su tesorería y cuánto a su sponsor. Una única orden comercial puede distribuir ambos importes en una misma transacción ordinaria con dos outputs. Se admite recargar solo una de las dos wallets. No imponer reparto fijo ni mezclar los fondos posteriormente.

Ejemplo hipotético (no precio actual):

| Concepto | Valor |
|---|---:|
| ADA solicitados | 1.000 ADA |
| Precio base de adquisición supuesto | USD 0,50/ADA |
| Costo base | USD 500 |
| Recargo 20% | USD 100 |
| Total pagado | USD 600 |
| Entrega Treasury | 900 ADA |
| Entrega Sponsor | 100 ADA |

El recargo se cobra al vender/suministrar los ADA, no al gastarlos. El 20% sobre costo equivale a un margen bruto sobre venta de 16,67% antes de costos adicionales; no es beneficio neto. No confundir un cliente que compra USD 100 de ADA base (paga USD 120) con uno que dispone de USD 100 totales (recibe menos ADA). No volver a cobrar el 20% sobre los fees ni sobre las delegaciones. Transferencias directas de ADA por el cliente a su dirección son técnicamente posibles; no generan automáticamente ingreso por recarga ni deben falsear su saldo.

**Propuesta de implementación:** el distribuidor paga el fee de la transacción de entrega desde sus propios inputs y entrega las cantidades pactadas completas. Cualquier coste adicional deberá explicitarse comercialmente en el futuro. No financiar recargas a crédito. Para una implementación comercial, fijar quote de precio, moneda, caducidad, redondeo, fuente de precio, confirmación de cobro e idempotencia antes de transferir; utilizar pasarela existente y no gestionar tarjetas. No integrar pasarela en el hackathon.

### 3.3. Demo sin dinero real

- Generar una operación de recarga de prueba con `topupId` único y cantidades enteras de lovelace de test, utilizando wallet distribuidora de prueba separada o financiación manual de testnet registrada.
- Mostrar simulación del precio USD y del 20% como información comercial, claramente marcada SIMULACIÓN. No crear saldo USD canjeable ni saldo de créditos ficticio.
- Enviar tADA a Treasury y/o Sponsor; esperar confirmación real. La operación no incrementa un saldo en SQL: el saldo se obtiene de los UTxOs confirmados.
- Repetir `topupId` no crea otra transferencia. Si el resultado es incierto, reconciliar el mismo hash antes de intentar otra orden. No confiar en un formulario como comprobante de pago.
- Recargas administrativas solo en DevNet/preprod. En mainnet, deshabilitar la función demo. No reutilizar seeds de test en producción.

Usar `bigint` en TS, strings decimales en API, 1 ADA = 1.000.000 lovelace. Si se simulan importes USD, utilizar enteros en centavos o librería decimal existente y redondeo explícito; no floats para cantidades monetarias. No incorporar un oráculo ni cotizaciones de mercado reales para la demo.

## 4. Claves y autoridades

### 4.1. Treasury Wallet externa (C07/C04/C02)

> **[ADR-001]** **Sección sustituida.** La Treasury es una wallet gestionada: `ensureTreasuryWallet(orgId)` la crea de forma idempotente la primera vez (derivación CIP-1852 desde `TREASURY_ROOT_SECRET_FILE`, índice de cuenta único por cliente) y la reutiliza siempre. CreateRoot y Close los firma el servidor con esa llave, para el cliente autenticado. No hay CIP-30, `signData` ni vinculación de wallet. El texto original se conserva abajo solo como referencia histórica (modelo no custodio, posible opción futura de auto-custodia).

El cliente conecta una wallet existente mediante CIP-30. Agent-Leash no genera ni pide su seed, no la importa en el servidor y nunca la almacena. Leer dirección/credencial de pago y UTxOs autorizados de la wallet; validar red y que `owner_pkh` corresponde a la credencial elegida. Una wallet puede tener varias direcciones: no asumir que todo el balance reside en `owner_return_address`. En el MVP seleccionar una credencial de pago owner y dirección de retorno explícitas y estables por misión; obtener consentimiento con la firma de CreateRoot.

La sesión de organización no se autentica por una dirección enviada sin prueba. Reutilizar la autenticación existente y, si se necesita vincular una dirección, verificar una prueba de posesión mediante el flujo CIP-30 `signData` / CIP-8 y challenge de sesión de un solo uso (nonce, dominio, red, vencimiento). Si el proyecto ya cuenta con un mecanismo equivalente verificado, reutilizarlo. No inventar criptografía ni un proveedor OAuth. La firma de una tx owner sigue siendo obligatoria para CreateRoot y Close.

El frontend llama `api.signTx(txCbor, true)` según CIP-30 para firma parcial y devuelve únicamente el witness set. El servidor verifica body/hash esperado, vkey, firma y autorización, y combina testigos sin eliminar los del script ni modificar el body. Los wrappers de Mesh pueden devolver formatos distintos: adaptar según la versión fijada. No aceptar una tx distinta en lugar de los testigos solicitados.

### 4.2. Sponsor Wallet individual HD (C02)

Derivar una cuenta hardened por organización de una raíz Cardano exclusiva de sponsors, usando CIP-1852 y la generación de raíz Icarus descrita en CIP-3. Ejemplo (ruta de pago):

```text
m / 1852' / 1815' / account' / 0 / 0

Cliente A: m/1852'/1815'/1'/0/0
Cliente B: m/1852'/1815'/2'/0/0
Cliente N: m/1852'/1815'/N'/0/0
```

`account` pertenece al rango de índices hardened del estándar; asignar de forma atómica un índice único dentro de cada raíz/red y nunca reciclarlo. `role=0`, `index=0` para la dirección de pago fija del MVP. La tesorería comercial NO es la cuenta 0 de esa raíz: tiene semilla independiente. La raíz de sponsors tampoco deriva claves de agentes ni owners.

Propuesta simple: dirección enterprise de pago sin staking, formada con la credencial derivada y la red correcta (CIP-19). Si el SDK fijado requiere una dirección base, escoger una dirección base canónica y registrar su credencial; usar siempre esa misma dirección para inputs y cambio, conforme al validador. No mezclar ambos formatos sin actualizar pruebas. No asumir que Mesh expone los mismos nombres de métodos en todas sus versiones. Comprobar con vectores de derivación que cuenta, role, índice, PKH y dirección son reproducibles; verificar la API real del lockfile antes de codificar. No implementar Ed25519-BIP32 manualmente.

La raíz maestra permite derivar todas las cuentas sponsor. Las claves de cada cliente son distintas; un compromiso de la clave de pago individual no equivale a revelar la raíz, pero un compromiso de raíz o del firmante con acceso a ella puede exponer todas las cuentas. No anunciar aislamiento total ante compromiso del backend/firmante.

### 4.3. Almacenamiento y firmante

| Dato | Ubicación |
|---|---|
| Seed owner | ~~Solo wallet externa del cliente~~ **[ADR-001]** Raíz HD de treasuries, secret separado de sponsor y agentes; KMS/HSM en producción; nunca en DB |
| Seed/raíz HD sponsor | Secret file restringido para test; secret manager/firmante dedicado en producción |
| Clave sponsor derivada | Memoria del firmante, no persistir por cliente |
| Semillas comerciales/distribuidor | Secret distinto, acceso restringido |
| Claves agentes | Mecanismo de signer existente, separado de sponsor y owner |
| Dirección, PKH, índice, root_id lógico, network | SQLite |
| Saldo | Ledger Cardano |

Para hackathon: proceso firmante local aislado si es viable, secreto montado como archivo fuera del repo con permisos mínimos (0600 en sistemas POSIX); `.env.example` sin valores privados; no pasar seed por argumentos CLI, URLs, MCP, logs ni frontend. Si se reutiliza el proceso firmante actual en lugar de uno separado, declararlo explícitamente como limitación de test, no producción. No introducir un servicio cloud/HSM sin compatibilidad demostrada con Cardano. En producción, usar secret manager y firmante aislado con mínimo privilegio, evaluar HSM compatible, auditoría y rotación. JS no garantiza borrado seguro de strings en memoria: no prometerlo.

Interfaz interna sugerida, no API de Mesh:

```ts
interface SponsorSigner {
  derivePublicAccount(network: Network, rootRef: string, accountIndex: number): Promise<SponsorPublicAccount>;
  signAuthorizedOperation(operationId: string, txCbor: string): Promise<string>;
}
```

El signer resuelve organización, cuenta y operación desde registros autenticados, no desde un `accountIndex` elegido por el LLM/cliente. Verifica el body completo, inputs reales, outputs, fee/collateral, red, operación permitida y reservas, y solo firma con la clave que corresponde. Verifica su propia derivación frente a la dirección persistida; falla cerrado ante discrepancia. No habilitar un endpoint público de firma arbitraria ni devolver clave privada. La respuesta es el witness (o adaptación al tipo de SDK fijado). El acceso al signer debe estar restringido al engine.

### 4.4. Backup y recuperación

Backup cifrado y protegido fuera de línea de raíz sponsor y registro de asignación de índices, identificadores y versión de raíz; probar restauración en test. No reutilizar índices borrados. Ante pérdida de DB, la raíz permite reconstruir claves con los índices conocidos, pero no identifica por sí sola qué cliente corresponde a cada índice. Conservar esa relación en backup. No escanear toda la derivación suponiendo recuperación automática. Si raíz/dirección cambia, las misiones ya existentes tienen sponsor fijo: no modificar la DB para aparentar migración. Cerrar con owner y volver a crear con nuevo sponsor, o diseñar una migración futura auditada. La recuperación del capital no depende de recuperar la raíz sponsor.

## 5. Persistencia y API (C00, C03, C04)

Adaptar las entidades existentes en vez de crear un subsistema de identidad duplicado. El nombre de las tablas es una propuesta de dominio, no un esquema oficial de Cardano.

| Entidad | Campos mínimos |
|---|---|
| `organizations` | `org_id`, estado, referencia de suscripción y owner asociado |
| `owner_wallets` | `org_id`, `network`, `owner_pkh`, `return_address`, fecha/vínculo autenticado |
| `sponsor_wallets` | `org_id`, `network`, `root_ref`, `account_index`, `address`, `payment_pkh`, estado, timestamps |
| `topups` | `topup_id`, `org_id`, `network`, destinos y lovelace pactados, precio/markup de demo si aplica, `tx_hash`, estado y timestamps |
| `operations` | Reutilizar tabla MVP: principal, org, mission_id, action, operation_id, audit_id, body_hash, bytes/payload protegido, estado |
| `utxo_reservations` | `network`, `tx_hash`, `output_index`, `operation_id`, `org_id`, propósito, estado |
| `fee_records` | `network`, `tx_hash`, `org_id`, `operation_id`, sponsor, fee real, estado de confirmación, tipo de costo, evidencia |

Restricciones: sponsor activo único por `(network, org_id)`; índice de derivación único por `(network, root_ref, account_index)` (raíces distintas por red obligatorias); dirección y credencial sponsor únicas por red y sin colisión con owners/agents del ámbito MVP; referencias de UTxO únicas mientras estén reservadas; unicidad de `topup_id` en su ámbito y de `(network, tx_hash)` para fee normal. Las claves históricas/índices retirados se conservan sin reutilizarlos. Asignación de cuenta dentro de transacción SQL; si la derivación falla, no publicar un registro inválido y no reutilizar el índice reservado. No exponer root_ref/índice a agentes si no es necesario.

**Prohibido:** tablas de `credit_balance`, saldo USD/ADA editable, `debit_fee_plus_markup`, créditos equivalentes a lovelace o reservas de crédito monetario. No trasladar esas entidades del diseño anterior. Si ya se implementaron, deshabilitar/migrar con respaldo y revisión: los créditos de servicio históricos no equivalen a ADA en cadena y no pueden convertirse silenciosamente en depósitos de clientes. Un caché de UTxOs o balance puede existir para rendimiento con red/altura/frescura explícitas; nunca autoriza gasto sin verificar inputs reales. SQLite registra lo que sucedió, no cuánto dinero existe.

### API interna / REST propuesta

Reutilizar `/api/v1` y auth del proyecto. Estos paths son de nuestra aplicación, no endpoints estándar de Cardano.

| Método y ruta relativa | Responsable y resultado |
|---|---|
| `POST /owner/wallets/link` | Owner autenticado; vínculo verificado con wallet y red. Reutilizar flujo existente si ya existe. |
| `POST /owner/sponsor/ensure` | Owner autorizado; obtiene/crea cuenta sponsor de su organización de forma idempotente. No entrega claves. |
| `GET /owner/wallets` | Direcciones públicas, balances confirmados, saldo libre, reservado/collateral, estado y frescura. |
| `GET /owner/fees` | Fees y operaciones de su organización con hashes y totales por período; distinguir costo ordinario y collateral. |
| `POST /admin/test-topups` | Operador autorizado y solo red test; crea recarga reproducible e idempotente. |
| `GET /owner/topups` | Historial de recargas, importe enviado a cada destino, confirmación y hash; no es un saldo. |
| `GET /owner/topups/:id` | Estado de una recarga propia. |

Conservar endpoints actuales para CreateRoot, Pay, Delegate, Close y operations. No otorgar al MCP herramientas de asignación de cuentas, recarga, exportación de claves, firma libre ni acceso a wallets ajenas. El backend resuelve org desde identidad autenticada, no confía en un org_id recibido. Autorizar por rol y tenant cada lectura y mutación. En un MVP local con credenciales estáticas documentar su límite; no declarar soporte multi-tenant comercial listo.

## 6. Integración con Transaction Engine / validador (C01/C02/C09)

### 6.1. Selección de sponsor y construcción

Al crear raíz, resolver sponsor activo de la organización desde registro autenticado y comprobar derivación, red y autoridad owner. Guardar su dirección en el campo `fee_sponsor_address` ya previsto en MissionDatum. Hijos heredan exactamente sponsor, owner y dirección de retorno. No aceptar sponsor de otro cliente ni sustituirlo silenciosamente cuando falta liquidez. Para un Pay/Delegate, resolver el sponsor autenticado asociado a la misión real y comprobar que coincide con el datum. La DB por sí sola no prueba la misión: verificar token, script, datum y inputs según diseño MVP.

| Operación | Inputs normales / autoridad | Salidas y conservación |
|---|---|---|
| CreateRoot | Owner + sponsor asignado; firma owner y firmas necesarias de sponsor | Capital B aportado por owner, UTxO de raíz + cambio owner/sponsor; fee externo |
| Pay | Una misión + sponsor; autorización agente y sponsor | R = B − P; P al destinatario permitido; cambio sponsor, fee externo |
| Delegate | Una misión + sponsor; autorización agente y sponsor | B = R + suma hijos; herencia estricta; cambio sponsor, fee externo |
| Close patrocinado | Una misión + sponsor; autorización owner y sponsor | Retorno íntegro B al owner, burn del token; fee sponsor |
| Close autofinanciado | Una misión + inputs del owner; autorización owner sin sponsor | Retorno íntegro del capital B, fee aportado por owner, burn |
| Recarga | Wallet distribuidora separada; firma operador | Transferencia normal a destinos acordados y cambio distribuidor; sin tocar scripts |

`B` es lovelace real en la misión, `R` residual y `P` importe del pago. Preservar autenticidad del token, mint/burn exactos, caps, allowlist, expiración, límites de profundidad y clasificación exhaustiva de inputs/outputs del diseño existente. No introducir una segunda fuente de capital de misión. Ni el markup ni el fee de red se deducen de B. Para un cierre con aportes del owner, usar la invariante específica de §6.3.

### 6.2. Gestión de UTxOs, fees y collateral

1. Consultar UTxOs confirmados de la dirección sponsor exacta del cliente (solo ADA para inputs de fee/collateral en MVP). No utilizar coin selection sin filtro que mezcle cuentas. No reutilizar un input reservado ni usar un mismo UTxO como collateral e input normal. Reservar también el input de misión, y owner inputs cuando se prepara firma parcial.
2. Seleccionar conjuntos suficientes y disjuntos. Para demo de 3 Pay concurrentes, disponer de 3 conjuntos normales y, cuando se ejecutan scripts, 3 conjuntos de collateral independientes. La división de UTxOs debe realizarse mediante transacciones estándar y sus costos se muestran por separado. No reusar cambio todavía no confirmado en MVP.
3. Construir con params vigentes de protocolo, estimar fee y ex-units mediante SDK, validar min-ADA de outputs y collateral. Agregar CIP-20 antes de evaluar/firmar. Prever tamaño final con todos los witnesses; fee exacto no se calcula como tarifa fija.
4. Verificar `sum(inputs_sponsor) − sum(cambio_sponsor) = fee` para operaciones normales patrocinadas, de acuerdo con las categorías del contrato. Collateral no forma parte de esa suma en ejecución exitosa; verificar `total_collateral` y retorno de collateral según ledger y SDK. En caso de fase 2 inválida se registra pérdida real aparte. No cargarla dos veces como fee ordinario.
5. Aplicar límites de fee por tx, collateral por tx, máximo de operaciones en curso por org/mission y rate limit. Son controles operativos del signer, no políticas on-chain nuevas. El signer debe verificar input normal/collateral de sponsor exacto, credencial, cambio y outputs autorizados, no firmar retiros arbitrarios ni operaciones para otra org. Limitar saldo en cuentas calientes.
6. Persistir body/hash firmado antes de difusión. Mantener reservas desde preparación hasta finalización, con transacciones SQL cortas; no mantener un lock global durante I/O blockchain. Ante timeout o crash no soltar inputs ya firmados por un mero TTL local; reconciliar evidencia de inclusión, expiración y estado de UTxOs. No generar otra tx automáticamente en estado UNKNOWN.

**Saldo total** = suma de lovelace confirmados en UTxOs del sponsor. **Saldo libre** = subset de UTxOs aptos, no reservados, considerando liquidez, min-ADA de cambio, collateral y límites. No presentar `saldo libre` como garantía de que una tx arbitraria es construible; si el provider falla, mostrar desconocido/desactualizado, no cero. Una wallet con 100 ADA en un único UTxO no garantiza concurrencia. El registro operativo permite reservas exclusivas de inputs, no reservas monetarias de crédito.

### 6.3. Close soberano: cambio de seguridad obligatorio

> **[ADR-001]** Con el modelo custodio, el "owner" es la Treasury que custodia Agent-Leash, así que esta sección se reinterpreta como **recuperación operativa**: debe existir una CLI independiente de API/DB/suscripción que, con la raíz de treasuries y el blueprint, cierre misiones y devuelva el capital a la Treasury del cliente aunque el servicio esté caído. El Close autofinanciado (owner paga su fee sin sponsor) sigue siendo útil para cuando el sponsor no tiene liquidez.

El owner debe poder cerrar una misión sin saldo sponsor, suscripción, API, DB, firma de Agent-Leash ni permiso de agente. No introducir dependencia circular del servicio para recuperar fondos. Revisar el validador real: si hoy exige la dirección sponsor para todas las ramas, separar explícitamente Close autofinanciado y Close patrocinado. Mantener el resto de transiciones sin cambios. El modo puede inferirse por categorías de inputs, o requerir una variante de redeemer si la implementación lo necesita; documentar ABI, tests y cambio de hash de script antes de desplegar. No relajar indiscriminadamente la validación del sponsor en Pay/Delegate.

Diseño mínimo de Close autofinanciado (propuesto para adaptar a C01):

- Único input de misión auténtico, firma obligatoria del `owner_pkh`, token de misión quemado exactamente una vez, sin continuación ni nuevos tokens. No exigir que la misión siga activa. Sin otras operaciones de mint, withdrawals, certificados, donaciones, inputs script ajenos o salidas no autorizadas.
- Inputs auxiliares normales exclusivamente ADA bajo credencial de pago owner autorizada; para el MVP usar el owner_pkh de datum, no un conjunto de direcciones arbitrarias. El owner puede preparar un UTxO elegible desde su wallet si hace falta. El collateral es del owner, validado por ledger y builder independiente, no por el sponsor.
- Todas las salidas normales de ADA deben ir a `owner_return_address` fijada por el datum, con el total `B + I_owner − F`, donde `I_owner` es suma de inputs auxiliares normales y `F` fee de la tx. Exigir `I_owner >= F`, por lo que el retorno total es al menos B y la comisión no sale del capital reservado. Permitir que el retorno y cambio owner compartan la misma salida/dirección. Validar política de activos y min-ADA con parámetros del ledger. No aceptar inputs de un tercero solo porque añadan fondos. No cambiar el destinatario de retorno por solicitud del servidor.
- Mantener Close patrocinado con las verificaciones separadas de capital y cambio sponsor de diseño original. En caso de coincidencia ambigua de direcciones, fallar cerrado o aplicar clasificación inequívoca probada; registrar owner y sponsor con credenciales diferentes desde CreateRoot.
- Proveer receta/CLI o script local de cierre que utilice el blueprint publicado, la dirección script, provider elegible, input de misión y firma de wallet owner sin depender del servicio Agent-Leash. Puede usar wallet local de test o CIP-30; en producción no importar semilla owner a una herramienta de terceros. Publicar instrucciones y hashes de script/policy. La metadata CIP-20 es opcional en este modo independiente y no puede ser condición para recuperar fondos.

La firma owner no necesita la clave sponsor ni la del agente. La protección exige validar Aiken y ejecutar al menos un cierre real con API apagada. Una modificación del validador cambia su hash/dirección y puede requerir recrear misiones de test; coordinar antes de despliegue y nunca asumir que sustituir un archivo modifica scripts ya desplegados. Si el cierre independiente no puede verificarse, marcar bloqueo de seguridad: no ofrecer custodia ni mainnet.

## 7. CIP-20, reconciliación y x402 (C02/C03/C05)

CIP-20 usa el label 674, `msg` como array y máximo 64 bytes UTF-8 por string. No agregar una etiqueta inventada para facturación. Usar el helper de mensajes/metadata de la versión de Mesh fijada (la API legacy tiene `metadataValue`; versiones nuevas ofrecen helpers de metadata/mensaje, verificar lockfile y compilar). Ejemplo de metadata de operación:

```json
{
  "674": {
    "msg": [
      "Agent-Leash",
      "operation:550e8400-e29b-41d4-a716-446655440000",
      "type:Pay"
    ]
  }
}
```

`operation` es auditId UUID aleatorio global (RFC 9562), vinculado a org/mission/agent en DB; `type` puede ser CreateRoot, Pay, Delegate, Close, TopUp o SponsorMaintenance según operación. Son convenciones internas dentro de CIP-20, no ampliación del estándar. No poner nombre de cliente, email, saldo, precio, seed, prompt o token secreto. La metadata es pública, no garantiza anonimato ni autenticidad del cliente; se pueden copiar mensajes. El ledger ya tiene hash y fee: no duplicarlos. Los UTxOs y direcciones son públicos y correlacionables.

Reconciliar por `(network, tx_hash)`, verificar body esperado, credenciales y fuentes de inputs históricos, sponsor correcto, outputs, token/operación y validez/inclusión. Confirmar según política de confirmaciones configurable del proyecto, no asumir finalidad instantánea. Extraer fee del ledger; guardar slot/bloque o evidencia equivalente y estado. Separar operaciones administrativas, recargas, mantenimiento y pérdida real de collateral. No descontar un saldo en SQL ni aplicar markup a fee. Para transacción fase 2 inválida, verificar evidencia de pérdida de collateral y no contar efectos normales como ejecutados. Si el proveedor no permite obtener inputs históricos o estado requerido, indicar limitación de reconciliación; no inferir atribución solo desde metadata.

Estados operativos: reusar máquina de estados del MVP (CREATED/BUILT/SIGNED/SUBMITTED/CONFIRMED/REJECTED/EXPIRED/FAILED/UNKNOWN u otros equivalentes). Repetir consulta y notificación no crea otro pago ni registro de costo. Rollbacks: actualizar estado del registro, recalcular vista de saldos desde UTxOs y tratar inputs conflictivos de forma conservadora; no crear dinero compensatorio en la DB. Guardar historial para auditoría, no sobrescribir evidencia anterior.

**x402**: solo esquema oficial v2 Cardano `exact`, SDK y facilitador oficial compatibles. Prueba de control wallet convencional primero; después gasto desde misión con sponsor individual, witnesses y CIP-20. Verificar si nonce, script inputs, collateral, metadata y configuración de `Phase1Validator` son admitidos por el facilitador desplegado. El facilitador es único submitter de la compra; el engine no difunde paralelamente. Persistir payload/hash antes de enviar, confirmar por cadena y reconciliar ante timeout sin reconstruir un pago. Si no pasa la prueba, no ofrecer `purchase_service`, no inventar protocolo sustituto ni bypass de seguridad. Pay directo es independiente y no se presenta como compra x402. Referencias en §12. El cambio de sponsor no demuestra compatibilidad x402 por sí mismo.

## 8. Dashboard y errores (C07/C04)

Una sola pantalla por cliente con dos bloques separados: Treasury (externa, disponible en wallet conectada) y Sponsor (administrada, dirección de recarga).

> **[ADR-001]** El cliente ve **"ADA disponibles"** (UTxOs de su Treasury gestionada), **asignado por agente** (misiones activas), **comisiones de red consumidas** (sponsor) y **recargas**. Sin botón de conectar wallet ni requisito de conocer direcciones (pueden mostrarse como dato de auditoría). Se elimina el selector "CIP-30 Browser Wallet".
 Mostrar además capital reservado en misiones, árbol de presupuestos, pagos a proveedores, fees confirmados y operaciones pendientes. No sumar presupuesto histórico de padres/hijos ni contabilizar dos veces retornos. Saldo total consolidado, si se muestra, debe explicar qué direcciones y UTxOs abarca y si falta información de wallet externa.

- Treasury: ~~conectar, dirección/red, saldo de wallet conectada con alcance visible,~~ **[ADR-001]** ADA disponibles, crear misión (asignar a agente), retirar presupuesto (Close) ~~y guía de cierre independiente~~.
- Sponsor: dirección, copiar, saldo confirmado, inputs libres/reservados, estado de collateral, fees acumulados, alerta de baja liquidez.
- Recarga de prueba: selector de cantidades Treasury/Sponsor, resumen de costo y markup ilustrativo y enlace al hash confirmado; estado de prueba claramente identificado.
- Costos: separar fees de red, collateral perdido, recargas y recargo comercial de demo. No mostrar un cargo comercial por tx ni un saldo de crédito fiat. No representar el recargo como ADA transferidos a una tercera dirección.

Errores internos sugeridos (adaptar existentes): `SPONSOR_NOT_CONFIGURED`, `SPONSOR_MISMATCH`, `SPONSOR_INSUFFICIENT_UTXOS`, `FEE_LIMIT_EXCEEDED`, `COLLATERAL_UNAVAILABLE`, `UTXO_RESERVED`, `WALLET_NETWORK_MISMATCH`, `OWNER_SIGNATURE_REQUIRED`, `TOPUP_NOT_ALLOWED`, `OPERATION_UNKNOWN`, `X402_UNAVAILABLE`. En caso de sponsor insuficiente, instruir recarga o Close autofinanciado; no tomar fondos de otra organización ni del vault. Suscripción inactiva puede impedir nuevos servicios gestionados, pero nunca el cierre independiente.

## 9. Plan de implementación y dependencias

Conservar módulos Cxx del diseño MVP. Antes de crear archivos o APIs, inspeccionar estructura real y lockfile. No duplicar engine, API, proveedor de cadena, signer, repositorio de operaciones o recetas `just`.

| Paso | Prioridad | Responsable sugerido | Entregable |
|---|---|---|---|
| W0 | P0 | Coordinador/C00 | ADR de reemplazo; confirmar ABI, versiones, modelo owner y migraciones; retirar crédito compartido |
| W1 | P0 | C02/C03 | Derivación HD, asignación por org, persistencia pública y pruebas de claves/red |
| W2 | P0 | C01/C02/C09 | Sponsor correcto en CreateRoot/Pay/Delegate; Close patrocinado e independiente; pruebas Aiken |
| W3 | P0 | C02/C03 | Selección/reservas por org, CIP-20, reconciliación fees y recuperación tras timeout |
| W4 | P0 | C04/C07 | ~~Conexión owner,~~ **[ADR-001]** Treasury gestionada (`ensureTreasuryWallet`), firma servidor de CreateRoot/Close, auth obligatoria, API de balances, recarga de prueba autorizada, dashboard sin wallets |
| W5 | P0 | C09/C10 | E2E 2 clientes, concurrencia, salida independiente, documentación y smoke preprod |
| W6 | P1 | C05/C08 | Integración x402 oficial con sponsor/metadata; solo habilitar si pasa prueba |
| W7 | Futuro | Comercial/seguridad | Venta real de ADA, pasarela, SaaS, cumplimiento, pricing, seguridad de custodia y rotación |

W1 y diseño/pruebas W2 pueden avanzar en paralelo con contratos de C00; W3 depende de W1 y builder real; W4 puede usar fixtures tipados mientras se implementa el engine, sin confundir fixtures con saldos reales. Si el tiempo es limitado, priorizar separación de wallets, Close independiente, Pay/Delegate real y evidencia de saldos sobre simulación comercial sofisticada. No agregar checkout ni gestión de suscripciones al core.

Configuración propuesta (nombres internos, adaptar a la configuración existente; no son variables oficiales de Mesh):

```dotenv
# Solo rutas/referencias, jamás valores secretos en .env.example
SPONSOR_ROOT_SECRET_FILE=
SPONSOR_ROOT_REF=
TEST_DISTRIBUTOR_SECRET_FILE=
TEST_TOPUPS_ENABLED=false
TOPUP_MARKUP_BPS=2000
SPONSOR_MAX_FEE_LOVELACE=
SPONSOR_MAX_COLLATERAL_LOVELACE=
SPONSOR_MAX_IN_FLIGHT_PER_ORG=3
```

Validar red, correspondencia de raíz, límites y permisos al iniciar; valores numéricos definitivos después de medir fees reales. El 20% se configura en recargas de demo, no en ejecución del validador. Usar una raíz sponsor distinta por entorno y no incluir fondos reales. Para tests usar seeds determinísticas exclusivamente de test aislado, nunca financiadas en mainnet.

## 10. Suite de pruebas automáticas

> **[ADR-001]** WA-06 (vinculación de owner) y WA-07 (firma parcial CIP-30) quedan **N/A**. Se agregan: **WA-35** `ensureTreasuryWallet` idempotente (misma dirección en recargas sucesivas, índice nunca reciclado); **WA-36** un cliente no puede operar la Treasury ni las misiones de otro; **WA-37** el contrato rechaza CreateRoot/Delegate si la dirección del agente está en `recipients` (D1 del ADR). WA-28/29 se ejecutan con la CLI de recuperación operativa.

Añadir/extender los siguientes casos en Aiken, Vitest, SQLite temporal y E2E DevNet; Playwright para UI si ya está integrado; smoke preprod opt-in. Aprovechar casos existentes, no duplicar suites. No enviar transacciones intencionalmente inválidas a preprod; usar evaluación local/Aiken/DevNet. Estos IDs sustituyen los SP-01..26 de la especificación anterior.

| ID | Caso | Aserción de aceptación |
|---|---|---|
| WA-01 | Asignación de dos organizaciones | Índices, claves públicas, PKH y direcciones diferentes; misma raíz sponsor de test, redes correctas |
| WA-02 | Derivación conocida y restart | Vectores cross-SDK o fixture verificado; misma raíz/índice produce misma dirección; no derivación propia |
| WA-03 | Alta simultánea e idempotencia | Una cuenta activa por org/red, índices nunca duplicados ni reciclados |
| WA-04 | DevNet/preprod y raíz incorrecta | Rechazo de discrepancia; no reusar claves entre entornos |
| WA-05 | Inspección DB/config/logs/API | No seed, xprv, mnemonic ni testigos privados expuestos; secrets fuera de frontend/MCP/repo |
| WA-06 | Vinculación de owner | Dirección sin prueba, challenge repetido o firma de tercero no autorizan vínculo |
| WA-07 | Firma parcial CIP-30 | Witness válido, body intacto; rechazo body alterado, firma incorrecta o red errónea |
| WA-08 | Signer con cuenta de otra org | Rechazo antes de firmar, incluso con CBOR construido y datos de cliente manipulados |
| WA-09 | CreateRoot con sponsor individual | B sale de Treasury, fee sale de Sponsor de la misma org, datum correcto, cambio correcto |
| WA-10 | Delegate multinivel | Conservación exacta de B y herencia de sponsor; mutación de sponsor/owner rechazada por Aiken |
| WA-11 | Pay válido y Pay adversarial | Solo P sale de misión; fee externo; destinatario/cap y todas las invariantes previas se conservan |
| WA-12 | Sponsor de otra org en Pay/Delegate | Rechazo builder/signer y violación de restricciones del contrato comprobada según ABI |
| WA-13 | Sin saldo sponsor A | A no firma ni gasta vault o sponsor B; B opera normalmente |
| WA-14 | Tres transacciones paralelas | Inputs misión, fee y collateral disjuntos; tres confirmaciones reales; locks por input |
| WA-15 | Contención input normal/collateral | No doble reserva, no firma conflictiva; selección alternativa elegible o error |
| WA-16 | Fee/collateral fuera de cota | No firma; fee calculado con witnesses y metadata final; min-ADA respetado |
| WA-17 | CIP-20 | 674/msg, UUID opaco, tipos permitidos y límite 64 bytes UTF-8; body firmado después de metadata |
| WA-18 | Metadata copiada o hash ajeno | No atribución ni costo basado solo en texto; verificar inputs y tx registrada |
| WA-19 | Fee confirmado y cambio | Fee extraído del ledger coincide con pérdida normal sponsor; no markup por tx ni débito DB |
| WA-20 | Reconciliación repetida | Un registro normal por red/hash, mismos totales; no se altera saldo on-chain |
| WA-21 | Timeout, restart y rollback | Mantiene reservas e incertidumbre; reconcilia sin repetir pago ni asumir no inclusión |
| WA-22 | Fase 2 inválida local | Registrar pérdida efectiva collateral separada; no contar pago válido ni duplicar fee |
| WA-23 | TopUp de prueba ambos destinos | Tx real con cantidades exactas a Treasury/Sponsor, fee distribuidor, saldos desde chain |
| WA-24 | Recarga de prueba repetida o no autorizada | Sin segunda transferencia; no endpoint habilitado en mainnet |
| WA-25 | Recargo simulado 20% | Ejemplo 500 USD base → 600 total; margen sobre venta correcto; enteros/redondeo; ningún cargo por gasto |
| WA-26 | Recarga externa directa | Saldos reflejan UTxOs aunque no exista topup comercial; no inventar ingreso |
| WA-27 | Close patrocinado | B íntegro al owner, burn correcto, fee sponsor; sin firma de agente |
| WA-28 | Close autofinanciado con API/DB/sponsor fuera de servicio | Cierre real desde CLI/herramienta independiente; owner cubre F, retorno ≥ B, sin firma sponsor |
| WA-29 | Close autofinanciado adversarial | Rechazar owner incorrecto, inputs ajenos, outputs externos, I_owner < F, burn/mint indebidos o retorno reducido |
| WA-30 | Dashboard/API entre tenants | No fuga de datos ni acceso a recargas/operaciones ajenas; stale/unknown visible, no saldo falso |
| WA-31 | Backup/restore de raíz e índices | Derivación y relación org reproducibles con backup de test; sin exposición de secreto |
| WA-32 | x402 oficial con misión y metadata (P1) | Verify/settle reales, único submitter, hash confirmado, servicio entregado y fee atribuido; si no pasa, compra deshabilitada |
| WA-33 | x402 no compatible / timeout | Sin protocolo alternativo, sin submit directo de esa compra, sin segundo pago; evidencia de bloqueo |
| WA-34 | E2E financiero completo | B_inicial = suma reservas actuales + pagos + retornos del capital; fees/sponsor/recarga separados; no saldo monetario en DB |

Para WA-12, el validador puede comprobar la dirección sponsor fijada en datum y los inputs correspondientes, pero no conoce la organización de la base de datos. No afirmar que Aiken autentica la identidad comercial. La prueba on-chain debe alterar la dirección/inputs respecto del datum; el aislamiento de tenants es responsabilidad del backend/signer.

### Demo de aceptación reproducible

1. ~~Conectar dos owners de prueba independientes A y B.~~ **[ADR-001]** Dar de alta dos clientes A y B: la app crea Treasury y Sponsor de cada uno mediante CIP-1852 (raíces separadas) y muestra direcciones distintas. Probar que ninguna seed aparece en DB.
2. Recargar A: por ejemplo 100 tADA de Treasury y 20 tADA de Sponsor; recargar B: 100 y 20 tADA. Distribuidor de prueba paga sus propias comisiones. Ajustar cantidades/min-ADA y número de inputs al ledger real. Mostrar hashes y balances confirmados.
3. A crea misión de 60 tADA, B crea misión de 40 tADA. Delegar tres ramas independientes y pagar desde ellas, registrando inputs y fees. Mostrar que ninguna tx de A consume sponsor B. Los fees medidos, no valores supuestos, se presentan como evidencia.
4. Mostrar que A/B conservan el saldo Treasury y capital de misiones según movimientos reales, y sponsor disminuye solo por fees normales y costos operativos identificados. Repetir consulta de fee sin doble registro. Simular sponsor A sin inputs elegibles; B permanece operativo.
5. **[ADR-001]** Desactivar API/DB de Agent-Leash y cerrar una misión de A desde la CLI de recuperación operativa (con la raíz de treasuries) y fee propio de la Treasury. Verificar retorno de capital, burn, hash y saldo final. No depender del sponsor para este paso.
6. Si supera prueba x402, comprar Hello desde una misión con sponsor individual y metadata CIP-20. Si no, declarar NO-GO y mostrar Pay directo como tal.

## 11. Definition of Done y entregables

- ADR firmado por el coordinador: sponsor por organización, sin créditos monetarios, markup en recarga, autoridades separadas y cierre soberano.
- Código integrado con scaffold existente y migraciones reproducibles; versión exacta de SDK, Aiken y dependencias registrada. Sin introducir formatos criptográficos/protocolos propios.
- Tests WA P0 ejecutados y resultados archivados; `just build` y `just test` verdes según requerimientos del proyecto, incluyendo E2E DevNet real. Preprod: direcciones/policy IDs y hashes de operaciones positivas, según checklist del hackathon. WA-32/33 obligatorios para ofrecer compra x402, no bloquear el núcleo si no se ofrece.
- Manual corto: ~~onboarding wallet externa,~~ **[ADR-001]** alta de cliente (treasury + sponsor gestionados), asignación sponsor, recarga test, consulta saldos, configuración de secretos, backup y procedimiento de cierre independiente. `.env.example` sin secretos.
- Entregar commit/PR, resultados de tests, evidencias de tx y limitaciones reales. No marcar tests no ejecutados como aprobados. El documento es diseño, no evidencia de implementación o seguridad auditada.

**Fuera de alcance de hackathon:** venta real de ADA, conversión automática fiat/crypto, custodias con dinero real, facturación fiscal, suscripciones cobrables, exportación/rotación automática de cuentas sponsor, HSM productivo y migración on-chain de sponsor en misiones activas. Antes de producción, definir titularidad legal de los ADA sponsor, retiro/reembolso de sobrantes, continuidad ante insolvencia, protección de keys y obligaciones de venta/custodia de cripto en las jurisdicciones aplicables; consultar profesionales. Los fondos sponsor gestionados no tienen las mismas garantías de no-custodia que la Treasury y las misiones. Si Agent-Leash retiene la clave sponsor, controla esos ADA. Debe existir procedimiento de devolución autorizado en producción. El markup del 20% y los ingresos SaaS son hipótesis, no demanda validada ni margen neto garantizado.

## 12. Referencias y limitaciones

Estándares y documentación externa; verificar versiones concretas contra el lockfile antes de codificar:

- [CIP-1852 — HD wallets](https://cips.cardano.org/cip/CIP-1852) y [CIP-3 — Wallet Key Generation](https://cips.cardano.org/cip/CIP-0003): derivación y generación de raíz.
- [CIP-19 — Cardano addresses](https://cips.cardano.org/cip/CIP-19): tipos de direcciones de pago.
- [CIP-30 — dApp-Wallet Web Bridge](https://cips.cardano.org/cip/CIP-30) y [CIP-8 — Message Signing](https://cips.cardano.org/cip/CIP-8): firma de transacciones y mensajes de wallet externa.
- [CIP-20 — Transaction message/comment metadata](https://cips.cardano.org/cip/CIP-20): label 674 y límite de bytes.
- [MeshJS — Headless Wallet](https://meshjs.dev/apis/wallets/meshwallet), [Browser Wallet](https://meshjs.dev/apis/wallets/browserwallet), [Signing and Submitting](https://meshjs.dev/apis/txbuilder/signing), [migración de metadata](https://meshjs.dev/apis/txbuilder/migration/basics): reutilizar métodos reales de versión instalada.
- [Cardano — Transaction costs and determinism](https://docs.cardano.org/about-cardano/learn/transaction-costs-determinism), [collateral](https://docs.cardano.org/about-cardano/learn/collateral-mechanism).
- [x402 — esquema exact Cardano](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_cardano.md), [facilitador oficial](https://github.com/cardano-foundation/cardano-x402-facilitator), [verificación](https://github.com/cardano-foundation/cardano-x402-facilitator/blob/main/docs/verification.md).
- [RFC 9562 — UUID](https://www.rfc-editor.org/rfc/rfc9562).

**Decisiones nuevas de implementación propuestas:** dirección sponsor enterprise fija (o base si el SDK existente lo requiere), raíz separada de tesorería comercial, asignación hardened por org, recarga de test por distribuidor, fee de distribución a cargo de operador, Close autofinanciado con inputs de credencial owner, autenticación de vínculo y API/DB de dominio. Son detalles a validar con el repo. Se verificaron documentalmente CIP-1852/CIP-3, CIP-30, CIP-20 y documentación Mesh pertinente; no se ejecutó derivación, código, tests, ni integración x402. El documento anterior de sponsor compartido se revisó directamente; el diseño maestro MVP no estaba localmente disponible y no fue editado. El agente debe verificar el estado real del código antes de aplicar cambios y reportar conflictos. Este documento no autoriza debilitar las invariantes financieras por cumplir el plazo.
