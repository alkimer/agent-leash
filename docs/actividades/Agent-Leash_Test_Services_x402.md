# Agent-Leash — Test Services x402

**Versión:** 1.0 · **Fecha:** 10/12/2026 · **Estado:** especificación para implementación.

**Destinatario:** agente desarrollador responsable de C08 (proveedor de servicios) y coordinación con C05 (cliente x402).

## 1. Objetivo y restricciones

Construir un proveedor HTTP independiente con seis servicios simulados, protegidos por el middleware oficial x402 sobre Cardano Preprod. El agente comprador podrá contratar servicios desde una misión de Agent-Leash, siempre que la integración real con el facilitador sea compatible.

**Simular el servicio, no el pago:** las respuestas son fixtures determinísticas, pero en las pruebas E2E de Preprod el dinero de prueba (tADA) debe transferirse realmente en Cardano. No utilizar mainnet, fiat, APIs comerciales, LLMs ni datos meteorológicos reales. No crear un protocolo, scheme, cabeceras de pago, comprobantes o facilitador propios. No modificar los contratos Aiken para acomodar el proveedor.

El presente documento amplía el proveedor Hello del diseño MVP. Respetar `Agent-Leash_Wallets_Individuales_y_Recargas.md` y `Agent-Leash_Metadata_y_Auditoria.md`: sponsor individual por cliente, capital de misión separado, metadata CIP-20 opcional antes de firmar, registro privado por defecto. Revisar el repositorio real y reutilizar C05/C08 existentes antes de crear componentes. El diseño MVP maestro no estaba disponible localmente para esta revisión; nombres de rutas y archivos nuevos son especificaciones de aplicación, no interfaces oficiales.

## 2. Base oficial y stack

- Node.js 22 (el template exige 20+), TypeScript, Express.
- SDK x402 v2: `@x402/core`, `@x402/express`, `@x402/cardano`; utilizar versiones compatibles con el template y facilitador fijados. No instalar versiones arbitrarias de distintas ramas.
- Red `cardano:preprod`, esquema `exact`, activo `lovelace`, método de transferencia `default` (destino con credencial de clave).
- Facilitador oficial Cardano, local o hospedado, según configuración documentada y compatibilidad comprobada. El proveedor no necesita clave privada para recibir pagos ordinarios. La wallet convencional de control y la wallet sponsor son componentes distintos del proveedor.

Template oficial: https://developers.cardano.org/templates/x402-express/

```bash
# Obtener referencia fuera del repo de entrega o en un directorio temporal.
npx giget@latest gh:cardano-foundation/developer-portal/examples/templates/x402-express test-services-reference
cd test-services-reference
npm install
cp .env.example .env
npm run wallet
# Configurar datos de prueba según README; fondear wallet de control en faucet.
# En terminales separadas, siguiendo el README de la versión descargada:
npm run facilitator
npm run demo
```

Estos son comandos del template documentado, no recetas que se presupongan existentes en Agent-Leash. Registrar commit de origen, versiones efectivas y lockfile; adaptar solo lo necesario. No regenerar el repositorio del hackathon ni alterar su primer commit de `cardano-init`. El template documenta un facilitador local; para uno hospedado usar URL y configuración oficiales verificadas mediante `/supported`. No asumir disponibilidad o soporte de scripts por el solo hecho de responder `/supported`.

## 3. Arquitectura mínima

```mermaid
flowchart LR
    A[Agente IA] --> M[MCP Agent-Leash]
    M --> G[C05 Cliente x402]
    G --> E[Transaction Engine / Signer]
    G <-->|HTTP 402 y reintento firmado| S[C08 Test Services Express]
    S <-->|verify / settle oficiales| F[Facilitador Cardano]
    F --> B[Cardano Preprod]
    E -.->|Lee UTxOs y confirma| B
    B -.-> V[Registro y dashboard Agent-Leash]
```

Un solo proceso Express, independiente del backend comprador; puerto inicial 3002 (adaptar si está ocupado). No acceder a SQLite, secretos, claves de agente, treasury ni sponsor de Agent-Leash. No añadir otra base financiera al proveedor. Mantener las protecciones oficiales de liquidación y replay del SDK/facilitador. Los handlers deben ser puros, rápidos, sin efectos externos y sin reloj, aleatoriedad o servicios externos. No enviar manualmente la respuesta HTTP 200 antes de que el middleware complete la liquidación exigida.

## 4. Catálogo de servicios

Todos son GET, sin body y con resultados fijos. GET evita efectos irreversibles si el middleware invoca el handler antes de liquidar el pago. Los resultados contienen `mock: true`, `service` y `data` (campos de respuesta propios de la aplicación, no extensiones x402).

| ID | Ruta | Servicio simulado | Precio tADA | Precio lovelace (string) | Vendedor |
|---|---|---|---:|---|---|
| hello | `/api/hello` | Saludo de prueba | 2 | `2000000` | A |
| weather | `/api/weather` | Pronóstico meteorológico ficticio | 3 | `3000000` | A |
| research | `/api/research` | Informe breve ficticio | 5 | `5000000` | A |
| analysis | `/api/analysis` | Análisis estadístico ficticio | 8 | `8000000` | A |
| translate | `/api/translate` | Traducción de frase fija | 2 | `2000000` | A |
| audit | `/api/audit` | Auditoría de código ficticia | 10 | `10000000` | B |

Vendedores A y B: dos direcciones de recepción Preprod controladas para pruebas, distintas entre sí, para demostrar whitelist. Pueden pertenecer a una wallet de prueba del proveedor; no se necesita crear seis wallets. No confundirlas con las wallets sponsor de los clientes. Usar importes exactos en el comprador y comprobar min-UTxO vigente al construir, sin redondeos de punto flotante ni conversión a USD. Las comisiones de red no están incluidas en el precio del servicio.

Rutas públicas de aplicación propuestas: `GET /health` (estado de configuración y dependencia, sin secretos) y `GET /api/services` (catálogo con ID, ruta, descripción, precio, activo, red, destinatario; marcado mock). El catálogo no autoriza pagos: siempre validar los requisitos x402 emitidos por la ruta protegida. El catálogo no entrega el contenido premium.

## 5. Fixtures de respuesta

Guardar fixtures versionadas en el proyecto; reutilizarlas para comparar respuestas exactas en tests. Ejemplos completos:

```json
{"mock":true,"service":"hello","data":{"message":"Hello, Agent-Leash!"}}
```

```json
{"mock":true,"service":"weather","data":{"location":"Parana (demo)","temperatureC":24,"condition":"clear","forecastDays":1}}
```

```json
{"mock":true,"service":"research","data":{"topic":"Autonomous agents (demo)","summary":"Illustrative research result.","findings":["Budget isolation","Restricted payments","On-chain traceability"]}}
```

```json
{"mock":true,"service":"analysis","data":{"samples":[2,4,6,8],"count":4,"mean":5,"min":2,"max":8}}
```

```json
{"mock":true,"service":"translate","data":{"sourceLanguage":"es","targetLanguage":"en","source":"Hola, mundo","translation":"Hello, world"}}
```

```json
{"mock":true,"service":"audit","data":{"target":"demo-module","status":"mock-only","findings":[{"severity":"info","message":"Illustrative finding; no real audit performed."}]}}
```

No anunciar resultados reales ni devolver claves, prompts, archivos del cliente, identificadores privados o información derivada de otros usuarios. No aceptar parámetros libres en el MVP (si llegan, rechazar de forma explícita antes del paywall o definir el comportamiento fijo documentado; preferir rechazo). No permitir URLs arbitrarias ni redirecciones de pago.

## 6. Integración x402

Configurar las seis rutas en el middleware del template. Reutilizar sus tipos y codecs oficiales. Para cada ruta configurar el requisito `exact`, red, `payTo` y precio explícito en lovelace, no un precio en dólares. Confirmar sintaxis concreta de `price`, `extra` y política de confirmación en la versión fijada del SDK; no inventar firmas de funciones. Usar política de confirmación positiva (al menos una confirmación según semántica documentada de la versión). Verificar que el estado canónico satisface esa política y no solo aceptación de broadcast. Mantener ventana de validez compatible con el plazo de la misión y el plazo de x402.

Flujo de aceptación:

1. Solicitud inicial `GET /api/research` sin pago → HTTP 402 y requisitos oficiales en `PAYMENT-REQUIRED`.
2. C05 decodifica con el SDK, contrasta red, activo, método, vendedor y cantidad con catálogo, maxAmount, whitelist, expiración, saldo gastable y política de misión. Una discrepancia no se resuelve modificando la oferta del vendedor.
3. Construye un Pay desde el UTxO auténtico de misión, con continuación y fee/collateral del sponsor individual. Agrega CIP-20 solo si fue solicitado y está permitido según documento de metadata. Evalúa, firma y guarda el hash y payload definitivo antes de enviarlo. La wallet de control convencional se utiliza únicamente para la prueba inicial.
4. Reintenta el mismo recurso con `PAYMENT-SIGNATURE` generado mediante el SDK, incluyendo la transacción firmada aún no difundida. El facilitador es el único submitter; el backend Agent-Leash no ejecuta otro submit para esta compra. El sponsor aporta sus inputs y firma antes de enviar el payload; no pedir al facilitador que patrocine el fee, porque el esquema no incluye ese flujo interactivo.
5. Middleware/facilitador verifican y liquidan. Solo se libera el resultado pagado según el éxito de liquidación y política de confirmación configurada; los handlers no producen efectos externos. Usar `PAYMENT-RESPONSE` oficial. C05 verifica hash, inclusión válida, outputs, saldo misión y fee del sponsor antes de marcar la compra confirmada.
6. Si hay timeout, pérdida de respuesta o settlement pendiente, conservar el mismo hash y reconciliar. No reconstruir una compra, volver a pagar ni reemplazarla por Pay directo. Reintentar únicamente según las reglas documentadas de la versión. Si el contenido no puede recuperarse sin nuevo pago, reportar pago confirmado / servicio pendiente o fallido por separado.

**Replay y recursos:** el scheme `default` no debe interpretarse como una prueba criptográfica del trabajo realizado ni del vínculo con un cuerpo HTTP arbitrario. Hay rutas con igual precio y destinatario. Verificar el control de duplicados por tx ID canónico del SDK/facilitador y la atribución de recursos en la versión real, incluida concurrencia y reintento cruzado entre `hello` y `translate`. No construir un nuevo formato de autorización. Los mocks no contienen recursos de valor ni efectos irreversibles. Si no se logra prevenir la reutilización entre recursos, documentarla como limitación de la demo; no afirmar exactamente-una-entrega ni aptitud comercial. La garantía de no duplicar pagos del comprador es independiente de la entrega del vendedor.

## 7. Puerta de compatibilidad: GO / NO-GO

La documentación del facilitador Java oficial indica que las transacciones con script execution, referencias o collateral requieren validación adicional completa mediante `Phase1Validator` suministrado por el operador; sin ella se rechazan. `assetTransferMethod: script` describe el destino del pago y no soluciona por sí mismo el gasto de un UTxO protegido por Aiken. El despliegue hospedado y el facilitador del template pueden diferir: verificar implementación y versión efectiva, no extrapolar compatibilidad.

| Puerta | Prueba | Evidencia exigida |
|---|---|---|
| G0 | Arranque, catálogo, requisitos v2 de cada ruta | HTTP 402 decodificado; red/asset/importe/destino correctos |
| G1 | Wallet convencional Preprod (control) | HTTP 200, respuesta de pago oficial, hash e inclusión válida, vendedor cobra |
| G2 | Compra desde misión real, sin metadata | verify/settle oficiales; continuación preservada; fee sponsor separado; confirmación |
| G3 | Compra desde misión con CIP-20 | Lo anterior + metadata real; firma y hash inmutables |

Si G2 falla, conservar los servicios como demo independiente de x402 convencional, deshabilitar `purchase_service` y documentar el diagnóstico. No desactivar validaciones ni desarrollar un facilitador o protocolo alternativo. Solo considerar una instancia oficial con mecanismo de validación completo y soporte real ya disponible. Si G3 falla, mantener compra sin publicación cuando la intención lo permita y no alterar silenciosamente una solicitud que exige metadata. No confundir G1 con prueba de G2. No bloquear el núcleo financiero P0 por esta integración P1.

## 8. Estructura y configuración propuestas

Adaptar al monorepo real sin duplicar C08:

```text
provider/
  src/
    server.ts          # Express + middleware oficial + handlers
    catalog.ts         # Configuración única de rutas y precios
    fixtures.ts        # Datos simulados determinísticos
    config.ts          # Validación de red, URL y direcciones
  test/
    catalog.test.ts
    routes.test.ts
    x402.integration.test.ts
  .env.example
  README.md
```

Variables propias del componente, no del SDK (adaptar nombres existentes):

```dotenv
TEST_SERVICES_PORT=3002
TEST_SERVICES_NETWORK=cardano:preprod
TEST_SERVICES_SELLER_A=
TEST_SERVICES_SELLER_B=
FACILITATOR_URL=
```

Utilizar direcciones reales de prueba y comprobar red/configuración contra proveedor Preprod. Preprod y Preview pueden compartir identificador CIP-30 de testnet: prefijo de dirección solo no demuestra red. Rechazar mainnet, URL inválida, falta de destinatarios y A=B. Configurar claves de proveedor solo donde el facilitador oficial las necesite; no comprometerlas al repositorio ni exponerlas en health. Escuchar loopback por defecto. No almacenar mnemonic de la wallet de control en el vendedor. No incluir el catálogo de producción ni reutilizar secretos de mainnet.

Comandos internos a implementar o adaptar: `just test-services` (arrancar), `just test-services-test` (suite aislada), `just test-services-smoke` (smoke Preprod opt-in). Si el repo emplea scripts npm, reutilizarlos y documentar equivalencias. El smoke requiere fondos tADA y configuración explícita; nunca hacer que las pruebas unitarias gasten en red.

## 9. Suite de pruebas automáticas

Usar Vitest y herramientas HTTP ya existentes en el repo. Test doubles solo para aislar la interfaz oficial del facilitador en CI, claramente identificados. Los tests negativos de scripts se ejecutan mediante evaluación real o DevNet, no difundiendo deliberadamente scripts inválidos en Preprod.

| ID | Caso | Resultado esperado |
|---|---|---|
| TS-01 | Configuración sin dirección o facilitator | Fallo de arranque explícito |
| TS-02 | Mainnet / red distinta / A=B | Rechazo de configuración |
| TS-03 | Catálogo público | Seis rutas, precios exactos, `mock` visible, sin secretos |
| TS-04 | Health y ruta desconocida | Health no cobra; desconocida 404, no contenido premium |
| TS-05 | Cada ruta sin pago | 402 estándar; no fixture premium |
| TS-06 | Decodificar ofertas de las seis rutas | v2, exact, lovelace, preprod, precio y destinatario correctos |
| TS-07 | Header de pago malformado | Rechazo conforme al middleware; sin resultado pagado |
| TS-08 | Payload con red, asset, destino o monto insuficiente | Verificación negativa; sin resultado pagado |
| TS-09 | Facilitador no disponible o timeout | Error/pendiente estándar; no falso éxito |
| TS-10 | Verify válido, settle fallido | No liberar fixture como compra completada |
| TS-11 | Settlement sin confirmación exigida | No tratar como éxito final |
| TS-12 | Fixtures | Respuestas exactas, determinísticas y mock; sin llamadas externas |
| TS-13 | Query/body no admitido y método incorrecto | Rechazo sin iniciar cobro |
| TS-14 | Pago válido con wallet convencional, cada ruta (Preprod) | Precio y destinatario correctos, hash e inclusión; 200 y fixture |
| TS-15 | Compra real desde misión (Preprod, G2) | Disminuye misión P, vendedor recibe P, sponsor paga fee, políticas intactas |
| TS-16 | Servicio más caro que maxAmount o cap | C05 rechaza antes de firmar; sin nuevo pago |
| TS-17 | Saldo gastable insuficiente, incluida continuación mínima | No firmar ni gastar capital de otra misión |
| TS-18 | Vendedor B fuera de whitelist | Rechazo por C05; prueba independiente de validador real confirma protección |
| TS-19 | Misión vencida | Sin compra; evaluación real rechaza transición adversarial |
| TS-20 | Sponsor sin fondos o collateral | Error explícito; sin usar otro cliente ni capital de misión |
| TS-21 | Compras concurrentes desde ramas independientes | Si G2 pasa, hashes diferentes y confirmados; inputs misión/fee/collateral disjuntos |
| TS-22 | Reintento con mismo operationId/payload | Un solo gasto; reconciliación por hash; no reconstrucción automática |
| TS-23 | Replay simultáneo del mismo tx ID / entre rutas iguales | Validar protección oficial y documentar cualquier límite de entrega |
| TS-24 | Pérdida de HTTP 200 tras liquidación | Pago confirmado, servicio separado; nunca pagar de nuevo |
| TS-25 | Compra con CIP-20 opcional (G3) | Metadata real antes de firma; campos privados no publicados |
| TS-26 | G2 o G3 incompatibles | Deshabilitar capacidad afectada; sin protocolo alternativo ni falsa demo |

Los tests TS-14/15/21/25 requieren red real Preprod y ejecución opt-in; TS-15/21/25 dependen de G2/G3. Los doubles de CI verifican comportamiento de rutas, no certifican compatibilidad con ledger o facilitador desplegado. Las pruebas de política TS-16–20 se coordinan con C01/C02/C05; no duplicar suites del contrato si existen. Archivar resultados y N/A justificados; no reportar pruebas omitidas como aprobadas.

## 10. Guion de demostración

Ejemplo (montos ilustrativos, ajustar mínimo de continuación, fee y collateral con parámetros reales): crear raíz de 100 tADA, cap por pago 8 tADA, whitelist A, expiry vigente. Delegar 30 tADA a Investigación, 25 a Datos y 20 a Traducción; raíz conserva 25. Utilizar tres identidades distintas y suficientes UTxOs sponsor del mismo cliente. Comprar research (5), weather (3) y translate (2) concurrentemente desde las hojas respectivas. Verificar que sus saldos quedan 25, 22 y 18 tADA; raíz conserva 25. Total reservado restante: 90 tADA; vendedor A recibió 10 tADA; fees externos a los 100 tADA iniciales. Probar análisis (8) en otra operación válida si hay tiempo. Demostrar rechazo de audit (10) por cap; repetir en misión de prueba con cap >=10 y whitelist sin B para aislar la causa. Probar también B autorizado en misión independiente para cubrir su ruta. No atribuir rechazo a whitelist si en realidad falló cap primero.

Dashboard: mostrar servicio, descripción privada, importe, misión, estado de pago y estado de servicio, tx hash, fee real y enlace al explorador Preprod. No contar delegaciones como pagos ni sumar saldos históricos duplicados. En las compras reales mostrar `mock service / real testnet payment`. Si no pasa G2, mostrar demo convencional separada y explicar que no usa capital de misión.

## 11. Entregables y Definition of Done

- [ ] Seis rutas protegidas y dos rutas públicas, con catálogo y fixtures versionados.
- [ ] Reutilización del template y middleware oficiales; versiones fijadas y README reproducible.
- [ ] Configuración de prueba sin secretos en Git; mainnet bloqueada.
- [ ] Pruebas aisladas ejecutadas y evidencia de G1 con hash Preprod por ruta; separar claramente G2/G3.
- [ ] Si se ofrece compra desde misión: evidencia G2 satisfactoria, integración con C05/MCP, reconciliación sin pago duplicado, tests correspondientes y dashboard. G3 obligatorio para ofrecer publicación CIP-20 en esa compra.
- [ ] Mantener `just build` / `just test` y requisitos de entrega del hackathon sin regressions. No añadir dependencias al núcleo P0 que lo bloqueen si cae el proveedor.
- [ ] Documentar límites, recursos no reales, estado del facilitador y tests pendientes.

Prioridad de implementación: primero un Hello oficial de control, después las otras cinco rutas (mismo middleware), luego G2 y G3 con el equipo comprador. No ampliar el alcance a marketplace, búsqueda dinámica, escrow, Masumi, APIs comerciales ni generación con IA.

## 12. Fuentes oficiales y límites de esta especificación

- Template Express: https://developers.cardano.org/templates/x402-express/
- Demo oficial: https://github.com/cardano-foundation/x402-cardano-demo
- Portal x402: https://developers.cardano.org/x402/
- Esquema exact Cardano: https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_cardano.md
- Facilitador: https://github.com/cardano-foundation/cardano-x402-facilitator
- Reglas de verificación (incluido Phase1Validator): https://github.com/cardano-foundation/cardano-x402-facilitator/blob/main/docs/verification.md
- API facilitador: https://github.com/cardano-foundation/cardano-x402-facilitator/blob/main/docs/api.md
- CIP-20: https://cips.cardano.org/cip/CIP-20
- Faucet: https://docs.cardano.org/cardano-testnets/tools/faucet/

Se verificaron documentalmente el template, demo, esquema exact y reglas de verificación. No se descargó ni ejecutó el template, ni se inspeccionó el repo activo del proyecto o el despliegue efectivo del facilitador; no hay pruebas ejecutadas ni transacciones generadas por esta especificación. El puerto, fixtures, dos vendedores, GET sin argumentos, configuración y prioridades son decisiones de diseño propuestas para simplicidad. Los precios son de prueba, no comerciales. Validar imports, versiones y capacidades efectivas antes de implementar; no inventar APIs de terceros ni debilitar políticas financieras.
