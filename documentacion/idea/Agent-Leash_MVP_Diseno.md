# Agent-Leash — Diseño técnico y plan de implementación del MVP

> **Nota del 12/12 sobre el cierre.** Las reglas históricas de cierre de este diseño quedan sustituidas por [ADR-003](../../agent-leash/docs/adr/ADR-003-autocierre-de-mision.md). El agente puede pedir su propio cierre. El servicio debe cerrar toda la rama, con una transacción por misión. Restauración pendiente en `94a9a9b` (AL-10).

**Cardano DevX Hackathon 2026 · Versión de diseño 1.1 — revisión de estándares · 10/12/2026**  
**Fuente funcional:** `Agent-Leash_v2.md`, versión 2.1, 579 líneas, adjuntada en esta conversación.  
**Estado:** especificación de implementación y pruebas por ejecutar; no certificación de seguridad ni código ejecutado.

> Give agents missions, not wallets.

## 0. Cómo usar este documento

El objetivo es que los agentes desarrolladores implementen módulos en paralelo sin inventar interfaces distintas. Este documento fija el alcance, las fronteras de confianza, los contratos de integración, el orden de trabajo y la suite automática. Cada agente debe leer las secciones 1–5, su componente, los casos de prueba asociados y las puertas de integración. Los nombres de archivos, funciones, endpoints y comandos que aquí se definen son **interfaces objetivo que el equipo debe crear**, no afirmaciones de que existen en el scaffold.

Se mantiene la propuesta adjunta: sobres con capital reservado, delegación recursiva atómica, validación en Cardano, tres ramas concurrentes, exposición financiera y recuperación por owner. Se da prioridad práctica a MCP y a un proveedor Hello World de pago porque explican el uso del protocolo; en el documento original son P1 y aquí siguen siendo ampliaciones condicionadas a P0. x402 oficial es el único protocolo de compra autorizado. La integración queda condicionada a G1x; no se presupone compatible. Esta revisión prevalece sobre las alternativas HTTP propias sugeridas en la fuente funcional, que no se modifica.

**Decisiones de diseño propuestas:** TypeScript/Node 22, npm, Aiken / Plutus V3, MeshJS del scaffold, Express para ambas APIs HTTP, React/Vite, SQLite, MCP stdio, wallet CIP-30 para owner y llaves de agentes/sponsor locales. Se elige Express en vez de Fastify para aprovechar el mismo framework que el ejemplo oficial x402 y evitar dos stacks. No hace falta una arquitectura de microservicios. Las decisiones no habían sido confirmadas individualmente y son reversibles antes de fijar el ABI; no cambiar herramientas durante la implementación sin evidencia de bloqueo. Se conservan las versiones de herramientas que funcionen juntas, no se actualiza todo a `latest`.

### Regla de interoperabilidad y alcance de esta revisión

No crear estándares paralelos. Reutilizar protocolos, formatos y SDK publicados; cuando el proyecto necesita su propio modelo de misión, datum, redeemer, REST de administración, herramientas MCP, estados internos, DB o comandos `just`, se trata de código de aplicación explícitamente propio, no de normas externas. Usar HTTP y JSON estándar, esquemas Zod/JSON Schema, CBOR y tipos de ledger mediante el SDK, CIP-30 y CIP-57, MCP oficial por stdio, x402 v2. Las pruebas con mocks no sustituyen integraciones reales. El transporte local y bearer de demo no son autenticación empresarial ni un proveedor OAuth. No inventar dependencias, firmas de librería o endpoints de terceros; obtenerlos del scaffold/README/blueprint de la versión fijada. Los comandos/variables internos son objetivos a implementar, no comandos oficiales existentes salvo donde se indique fuente.

**Plazo de referencia:** cierre de código el 13/12/2026, 15:00 Argentina (18:00 UTC), según la fuente. Formulario inicial el 10/12 a las 20:59 Argentina. Verificar cumplimiento antes de iniciar trabajo que no sea scaffold. Las horas del plan son presupuestos de esfuerzo relativos al comienzo, no tiempos garantizados. Los componentes pueden tener más de un agente; no son diez servidores.

---

## 1. Alcance y Definition of Done del producto

### 1.1. Funcionalidades comprometidas para P0

| ID | Funcionalidad | Aceptación observable | Fuente v2.1 |
|---|---|---|---|
| F01 | Creación de misión | Owner firma, UTxO auténtico contiene capital y token único | MVP-02/03, INV-03 |
| F02 | Consulta y árbol | Saldos y políticas de UTxOs vigentes; parentesco y expiración | MVP-03/05 |
| F03 | Pago directo | Beneficiario permitido recibe importe exacto; continuación conserva identidad y reglas | MVP-02/03, INV-01/05 |
| F04 | Delegación recursiva | Una tx crea 1–4 hijos; raíz/hijo/nieto; suma exacta, restricciones no se amplían | MVP-04, INV-01/02 |
| F05 | Cierre individual | Solo owner; retorno completo a su dirección, burn; hijos permanecen activos | MVP-02, INV-03/06 |
| F06 | Controles de seguridad | Script real rechaza firma, monto, destino, expiry, mint y delegación inválidos | MVP-06, INV-01 a 06 |
| F07 | Concurrencia | Tres pagos válidos en paralelo desde inputs de misión y sponsor disjuntos; control sobre un mismo input | MVP-07 |
| F08 | Exposición financiera | Cota por clave y organización observada sin doble conteo, timestamp y supuestos | MVP-08 |
| F09 | Frontend reproducible y preprod | Wallet owner, árbol, cierre y evidencias de transacción; un comando | MVP-05 |
| F10 | Runtime financiero confiable | Idempotencia, reconciliación, segregación de firmas; seguridad ante errores de red | §9, T19 |
| F11 | Entrega hackathon | `cardano-init`, ContractsLibrary, `just build/test`, pruebas DevNet, README y SHA | MVP-01, §16 |

### 1.2. P1: demostración integrada preferida

| ID | Funcionalidad | Aceptación | Decisión |
|---|---|---|---|
| F12 | MCP real | Cliente stdio lista misiones, delega y paga con identidad propia | Implementar en paralelo, habilitar tras F01–F05 |
| F13 | Hello World de pago | Proveedor independiente devuelve 402; tras pago confirmado devuelve respuesta y recibo | Solo x402 v2 estándar; GO de §10.2 requerido |
| F14 | Agente LLM externo | Usa MCP real, no conoce claves ni CBOR; acción autónoma verificable | Un ejemplo reproducible; tests sin LLM |
| F15 | Dashboard ampliado | Playground visual, 5 ramas si hay margen | No bloquea P0 |

**Fuera de este diseño de implementación:** ReturnToParent (aunque v2.1 lo contempla como opción P1, se posterga para evitar romper la regla de un input); refill, tokens nativos de prueba, stablecoins, CIP-113, revocación de ramas, escrow/Masumi, Hydra, políticas condicionales, firma remota/HSM, OAuth, optimizador de capital y múltiples organizaciones de producción. No se ofrecerán ni se anunciarán como funcionalidades operativas. Si se decide incorporar alguna, crear ADR, nuevos criterios y tests antes de desarrollar. La validación comercial de MVP-09 tiene una pista separada: registrar entrevistas reales, no pruebas automatizadas de demanda.

## 2. Arquitectura mínima

```mermaid
flowchart TD
  U["Owner: browser wallet CIP-30"] --> UI["C07 Frontend React"]
  A["LLM o cliente de pruebas"] --> M["C06 MCP stdio"]

  subgraph Core["Agent-Leash (Producto)"]
    UI --> API["C04 API Agent-Leash: Express"]
    M --> API
    CLI["C09 CLI / benchmark / harness"] --> API
    API --> DB[("C03 SQLite: operaciones y proyección")]
    API --> GW["C05 Service Gateway"]
    API --> TX["C02 Transaction Engine + signer"]
    GW --> TX
  end

  subgraph Demo["Externo / Demo P1"]
    P["C08 Hello Provider: Express (mock demo)"]
    FAC["Facilitator x402 oficial, P1"]
  end

  subgraph Chain["Red Cardano"]
    CH["Cardano provider: Yaci DevNet / Demeter preprod"]
    SC["C01 Aiken: mint + spend"]
    CH --> SC
  end

  GW -. "x402" .-> P
  TX --> CH
  P --> CH
  P --> FAC
  FAC --> CH
```

### Procesos a ejecutar

1. **API Agent-Leash** (`127.0.0.1:3001`): módulos de dominio, builder, signer local, persistencia, consultas y gateway en un único proceso Node. Sin HTTP entre módulos internos.
2. **Hello Provider** (`127.0.0.1:3002`): proceso Node independiente, middleware x402 oficial y configuración del facilitador; sin DB propia de pago, claves de agentes ni acceso a la base de Agent-Leash.
3. **Frontend** (`127.0.0.1:5173` en desarrollo): Vite proxy `/api` al backend local. Compilación estática servible si se desea; no hace falta Next.js.
4. **MCP stdio**: un proceso por identidad, lanzado por el host/cliente MCP, usa API local con credencial de agente. No escucha puerto público.
5. **DevNet Yaci y Demeter (preprod)**: Yaci DevKit es la infraestructura local del scaffold para pruebas rápidas y E2E. En `preprod` se utiliza **Demeter** (`demeter.run`, operado por TxPipe y Blink Labs, patrocinador del hackathon) como proveedor gestionado (Blockfrost API compatible, Ogmios, Kupo, UTxO RPC) sin instalar ni mantener nodo propio. Facilitador oficial hospedado o instancia oficial compatible exclusivamente para x402; no desarrollar uno propio.

SQLite, Risk Exposure, índice, signer, gateway y playground son módulos, no servidores nuevos. No Redis, Kafka, Kubernetes, WebSockets, cron de liquidación separado, ORM pesado ni balanceadores. Un único escritor de operaciones por DB de Agent-Leash; las escrituras concurrentes se coordinan dentro del proceso y con restricciones únicas SQLite. Si se cambia a múltiples instancias, se requiere otro diseño de coordinación.

### Stack y pinning

| Área | Tecnología | Motivo |
|---|---|---|
| Scaffold y tareas | cardano-init, just, Git | Requisito y ejecución reproducible |
| On-chain | Aiken/Plutus V3, stdlib compatible, ContractsLibrary | Lenguaje del protocolo y reutilización de autorización |
| Off-chain | TypeScript estricto, Node.js 22 LTS como baseline, npm | Una sola toolchain; Node 22 satisface el requisito publicado de la librería oficial |
| Cardano | MeshJS en la versión del scaffold; un solo SDK de serialización | No migrar a otro builder a mitad del evento |
| Redes | Yaci DevKit (DevNet local); Demeter (`demeter.run`: Blockfrost API / Ogmios / Kupo / UTxO RPC) para `preprod` | E2E local sin red externa y prueba pública en `preprod` sin nodo propio (patrocinio hackathon; compatible con Blockfrost estándar) |
| HTTP | Express y fetch nativo, Zod | Backend y proveedor simples, ejemplo x402 reutilizable |
| Persistencia | SQLite, `better-sqlite3` (verificar instalación Node 22); SQL directo | Una DB por proceso, transacciones y unicidad |
| Frontend | React, Vite, CSS simple; Tailwind solo si disponible | No dedicar tiempo a un sistema visual complejo |
| Wallet owner | CIP-30 vía adaptador de Mesh, wallet preprod | Firma y clave owner fuera del backend |
| MCP | SDK oficial TS v1 `@modelcontextprotocol/sdk`, Zod compatible, stdio | Evitar migraciones v1/v2 y autenticación remota |
| x402 (P1) | Template oficial Express, `@x402/core`, `@x402/cardano`, `@x402/express` | Única integración de compra; compatibilidad del script pendiente |
| Tests | `aiken check`, Vitest, Playwright, clientes MCP/HTTP reales, Yaci | Sin LLM ni red pública en el test rápido |
| CI | GitHub Actions + recetas `just` | Pipeline con lockfiles y sin secretos preprod en PRs |

Registrar versiones concretas de Node, Aiken, cardano-init, Yaci, MeshJS, MCP SDK, ContractsLibrary y x402 en `docs/toolchain.md` y lockfiles. Comprobar compatibilidad del builder con el blueprint CIP-57 y los paquetes off-chain que efectivamente se usen; no asumir que una biblioteca Aiken exige por sí misma una versión concreta de Mesh. No hay información local sobre el scaffold creado por el equipo, por lo que los paths exactos se adaptan una sola vez en G0.

### Bootstrap y reutilización de ContractsLibrary (G0)

```bash
# Solo si todavía no se creó el repositorio oficial:
cardano-init --name agent-leash --on-chain aiken --off-chain meshjs --devnet yaci
cd agent-leash
git log --oneline --max-count=3
just build
just test
# Publicar el repo nuevo con el commit de scaffold como primer commit,
# sin reescribir historia ni añadir archivos antes de ese primer commit.
```

Usar la misma URL registrada. Si ya existe, no regenerar ni alterar el primer commit. El repositorio oficial de ContractsLibrary expone consumo por composición de predicados Aiken. Integración recomendada y concreta: reutilizar `contracts_library/authorization` para el caso de autorización por clave del owner/agente en C01. Confirmar la firma exacta de la función y su semántica en la versión fijada (la documentación pública lista el módulo; no se inspeccionó/compiló esa firma en este turno). Probar firma ausente y equivocada. No sustituir el modelo de misión por la Smart Wallet completa si no admite partición. En G0 comprobar una importación funcional real en el validador, no solo una dependencia decorativa. Si la versión no compila, el coordinador debe probar una versión compatible o un fork atribuido de un módulo útil, registrar fuente/licencia y resolver con las reglas oficiales cualquier excepción. La librería es pre-release: no asumir contratos auditados. Documentar módulo, commit/tag, cómo se llama y tests que demuestran su uso.

## 3. Repositorio y propiedad de archivos

Mantener nombres de carpetas realmente generados por `cardano-init`. Este árbol usa `on-chain/` y `off-chain/` como referencias lógicas; G0 adapta paths si difieren. Aprovechar `off-chain/package.json` y su lockfile si ya existen; añadir workspaces solo si simplifica, no crear varios lockfiles que incluyan las mismas dependencias. `apps/` y `packages/` pueden ser subdirectorios de `off-chain/`.

```text
agent-leash/
├── on-chain/                         C01 (scaffold)
│   ├── validators/mission.ak
│   ├── lib/mission/{types,identity,policy,accounting}.ak
│   └── ... tests Aiken
├── blueprint/                        C01 publica ABI generado; no editar manualmente
├── off-chain/                        scaffold TypeScript; estructura objetivo
│   ├── src/shared/                   C00 (tipos, esquemas y codecs)
│   ├── src/chain/                    C02 (provider, builder, signer, tx decode)
│   ├── src/storage/                  C03 (SQLite, proyección, exposición)
│   ├── src/api/                      C04 (HTTP, casos de uso)
│   ├── src/services/                 C05 (gateway x402 y requisitos estándar)
│   ├── src/mcp/                      C06 (server stdio)
│   ├── src/cli/                      C09 (demo y harness)
│   ├── frontend/                     C07 (React/Vite)
│   ├── provider/                     C08 (Hello, middleware x402)
│   └── tests/{unit,contract,integration,devnet,preprod,security,e2e}/
├── devnet/                           C10 (scaffold Yaci)
├── config/                           C00/C10 (manifiesto público por red)
├── docs/{design,abi,toolchain,adr,evidence}/
├── .github/workflows/ci.yml           C10
├── .env.example                      C10 (sin secretos)
├── .gitignore
├── Justfile                          C10 (extiende, no reemplaza recetas oficiales)
└── README.md                         C10 + coordinador
```

`docs/abi/` contiene `mission-schema.md`, golden vectors, IDs de constructor y manifiesto de hash; `docs/design` conserva contratos REST/MCP. `data/`, `.env`, archivos de llaves, bases SQLite, logs privados y artefactos con secretos fuera de Git. Solo fixtures deterministas de DevNet pueden ser públicos, claramente marcados TEST ONLY, jamás reutilizados en preprod. La versión del documento y los planes privados de agentes no deben contener instrucciones dirigidas al jurado o a su evaluador.

## 4. Contratos compartidos (congelar en G0/G1)

### 4.1. Convenciones

- `Lovelace` es string decimal canónico sin signo, sin espacios, sin decimal ni exponente. Convertir con `BigInt`; nunca `Number` para dinero. Positivo para pagos/delegaciones y no negativo para saldos. Cota de representación: máximo valor permitido por ledger/SDK y máximo de entrada configurable de demo; rechazar overflow antes de construir. Un tADA = 1.000.000 lovelace; ejemplo `"5000000"` representa 5 tADA.
- `MissionId`: hex lowercase de 32 bytes (64 caracteres) bajo una **policy ID conocida** de 28 bytes. Clave global `network:policyId:missionId`. Nunca confiar en ID aislado de otra política/red.
- `KeyHash`: hex de 28 bytes de credencial de pago, no clave privada, no dirección. `OutRef`: `{ txHash: hex32, outputIndex: entero >=0 }`. `TxHash`: hex32. `Address`: bech32 normalizada a bytes canónicos para comparar direcciones completas. En scripts usar tipos Cardano `Address`, no string.
- `Network`: `devnet | preprod`. Mainnet bloqueada en la configuración MVP. No inferir preprod vs preview por prefijo `addr_test`; comprobar identidad de red del provider y config, genesis y despliegue conocidos. DevNet puede compartir network ID con otras redes.
- `expiryMs`: Unix epoch UTC en milisegundos, entero seguro JS; convertir slots con parámetros de la red. No comparar solo el reloj local para autoridad. Timestamps ISO UTC para logs.
- `operationId`: UUID v4 (RFC 9562) de cliente para cambios de estado; ámbito identidad autenticada + operación. Mismo ID y mismo request canónico devuelve operación existente. Mismo ID y distinto contenido: conflicto, nunca nuevo pago.
- No enviar claves, mnemonics, tokens API ni material sensible al LLM, en URL o logs. No recibir CBOR arbitrario de un agente vía REST/MCP. Solo la ruta owner de firma acepta testigos de una transacción preparada por el backend.

### 4.2. Tipos TypeScript (interfaz objetivo; C00 publica Zod schemas)

```ts
type Lovelace = string;
type MissionId = string;
type Address = string;
type KeyHash = string;
type Network = 'devnet' | 'preprod';
type OutRef = { txHash: string; outputIndex: number };
type Policy = {
  maxPayment: Lovelace; recipients: Address[]; expiryMs: number;
  mayDelegate: boolean; maxDepth: number;
};
type ChildPolicy = Omit<Policy, 'maxDepth'>;
type RootRequest = {
  operationId: string; ownerAddress: Address; agentId: string;
  amount: Lovelace; policy: Policy;
};
type ChildRequest = { agentId: string; amount: Lovelace; policy: ChildPolicy };
type DelegateRequest = { operationId: string; children: ChildRequest[] };
type PayRequest = { operationId: string; recipient: Address; amount: Lovelace };
type PurchaseRequest = { operationId: string; serviceId: 'hello';
  maxAmount: Lovelace; input: { name: string } };
type MissionView = {
  id: MissionId; rootId: MissionId; parentId: MissionId | null;
  ownerPkh: KeyHash; ownerReturnAddress: Address; sponsorAddress: Address;
  agentPkh: KeyHash; agentId?: string; depth: number; policy: Policy;
  asset: 'lovelace'; reserved: Lovelace; minContinuation: Lovelace;
  spendable: Lovelace; utxo: OutRef | null;
  status: 'ACTIVE' | 'EXPIRED' | 'CLOSED' | 'UNKNOWN';
  observedAt: string; asOfBlock?: string;
};
type PaymentState = 'CREATED'|'BUILT'|'SIGNED'|'SUBMITTED'|'CONFIRMED'|
  'REJECTED'|'EXPIRED'|'FAILED'|'UNKNOWN';
type ServiceState = 'NOT_REQUESTED'|'REQUIREMENTS_RECEIVED'|'PENDING'|'COMPLETED'|'FAILED';
type Operation = {
  operationId: string; kind: 'CREATE_ROOT'|'PAY'|'DELEGATE'|'CLOSE'|'PURCHASE';
  missionId?: MissionId; childIds?: MissionId[];
  paymentState: PaymentState; serviceState: ServiceState;
  txHash?: string; fee?: Lovelace; amount?: Lovelace;
  rail?: 'direct'|'x402'; // etiqueta interna de transporte, no protocolo nuevo
  result?: { message: string }; error?: ApiError;
  createdAt: string; updatedAt: string;
};
type ApiError = { code: string; message: string; retryable: boolean };
type Result<T> = { ok: true; data: T } | { ok: false; error: ApiError };
```

`spendable = max(0,reserved-minContinuation)` es estimación para una continuación específica; cap, whitelist y validez se aplican aparte. El builder recalcula el min-UTxO exacto para el output real y el protocolo vigente; no ofrecer garantía de gasto de ese valor si cambia el tamaño del datum o los parámetros de red. `CLOSED` requiere evidencia de burn/tx de cierre; que un UTxO no aparezca temporalmente no basta. Vista puede mostrar nodo padre cerrado con hijos activos. `UNKNOWN` o snapshot desactualizado bloquea nuevas operaciones hasta relectura. Para P0 catálogo local fijo de agentes y proveedor; `agentId` es alias del registry, se resuelve a pkh en backend; un hijo no puede elegir un pkh arbitrario no registrado mediante un alias. El validador no depende del catálogo (puede aceptar cualquier clave válida distinta de owner/sponsor que cumpla su política); la restricción adicional de catálogo es de la aplicación demo.

### 4.3. ABI on-chain y serialización

Fuente de verdad: `MissionDatum` de v2.1 (§6), representado por un record Aiken con exactamente los campos siguientes y mismo orden inicial. El ABI final sale de `aiken build` (CIP-57). El orden/constructor debe verificarse con golden vectors; no adivinar CBOR a mano.

| Orden | Campo Aiken | Tipo/semántica |
|---:|---|---|
| 0 | version | Int, 1 |
| 1 | mission_id | ByteArray de 32 bytes |
| 2 | root_id | ByteArray de 32 bytes |
| 3 | parent_id | Option<ByteArray>, None para raíz |
| 4 | owner_pkh | VerificationKeyHash |
| 5 | owner_return_address | Address, payment key del owner |
| 6 | fee_sponsor_address | Address con key credential distinta |
| 7 | agent_pkh | VerificationKeyHash, distinto de owner y sponsor |
| 8 | asset | record con policy_id, asset_name; ambos vacíos P0 |
| 9 | max_payment | Int > 0 |
| 10 | recipients | List<Address> de clave pública, únicas, <=16 |
| 11 | expiry_ms | Int epoch ms |
| 12 | may_delegate | Bool |
| 13 | depth | Int, raíz 0 |
| 14 | max_depth | Int 0–4, fijo en la rama |

Spending redeemer objetivo, en orden de constructores: `Pay { recipient: Address, amount: Int }`, `Delegate { child_count: Int }`, `Close`. Mint redeemer objetivo: `CreateRoot { seed: OutputReference }`, `MintChildren { parent: OutputReference, child_count: Int }`, `BurnMission { mission: OutputReference }`. C01 define el orden final de constructor y publica JSON y CBOR de ejemplo para los dos propósitos. La lista de hijos se deduce de identidades deterministas y outputs auténticos; no se confía en índices de output elegidos por un LLM. La acción de mint y la acción de spend deben corresponder en la misma transacción. Todos los otros propósitos del script fallan. C02 no escribe una segunda definición de datum: consume blueprint/codec C00+C01. Cambiar un campo después de G1 requiere nueva versión/ADR y actualizar todos los fixtures.

### 4.4. Interfaces internas (inyección para mocks y tests)

```ts
interface ChainPort {
  getUtxo(ref: OutRef): Promise<ChainUtxo | null>;
  listScriptUtxos(): Promise<ChainUtxo[]>;
  listAddressUtxos(address: Address): Promise<ChainUtxo[]>;
  protocolParams(): Promise<unknown>;
  chainTip(): Promise<{ slot: number; timeMs: number; block?: string }>;
  evaluate(txCbor: string): Promise<EvalResult>;
  submit(txCbor: string): Promise<string>;
  transactionStatus(hash: string): Promise<TxStatus>;
  getConfirmedTx(hash: string): Promise<ConfirmedTx | null>;
}
interface TransactionEngine {
  buildRoot(req: RootRequest, ctx: OwnerContext): Promise<BuiltTx>;
  buildClose(id: MissionId, ctx: OwnerContext): Promise<BuiltTx>;
  buildPay(mission: MissionView, req: PayRequest, ctx: AgentContext): Promise<BuiltTx>;
  buildDelegate(mission: MissionView, req: DelegateRequest, ctx: AgentContext): Promise<BuiltTx>;
  signAgent(tx: BuiltTx, ctx: AgentContext): Promise<SignedTx>;
  completeOwner(tx: BuiltTx, witnessSetCbor: string): Promise<SignedTx>;
}
// Puerto interno: PaymentRequired, PaymentRequirements y PaymentPayload
// son tipos del SDK oficial @x402/core, no esquemas definidos por Agent-Leash.
interface X402Gateway {
  requirements(input: PurchaseRequest): Promise<PaymentRequired>;
  purchase(requirement: PaymentRequirements, tx: SignedTx, op: Operation): Promise<SettlementResult>;
  recover(op: Operation): Promise<SettlementResult>;
}
```

Los tipos auxiliares (`ChainUtxo`, `BuiltTx`, `SignedTx`, `ConfirmedTx`) se definen en C00/C02: los dos últimos incluyen hash del body, red, referencias consumidas, outputs decodificados, fee, validity bounds, CBOR interno y estado. `BuiltTx` además contiene resumen a mostrar y los firmantes esperados. `OwnerContext` contiene credencial de owner validada y sesión local; `AgentContext` identidad desde bearer token, no desde request. No transmitir objetos del SDK por HTTP. `ChainPort` debe distinguir no encontrado definitivo, aún no indexado y error de red; `null` no se interpreta como confirmación de gasto. Para tests, usar implementación fake de estos tipos y un fixture JSON de ABI. El mock no demuestra validación on-chain.

---

## 5. C00 — Contratos de interfaz y coordinación de integración

**Responsable:** coordinador/arquitecto. **Prioridad:** P0. **Dependencias:** ninguna salvo scaffold.

Entregables: Zod schemas de §4, tipos de puertos, fixture raíz/hijo/nieto, contrato REST/MCP, catálogo de errores, manifiesto de red, archivo de asignaciones. Congelar forma del JSON antes de que frontend, MCP y provider programen. C01 es dueño del ABI Aiken; C00 y C02 verifican codecs contra el blueprint generado. Fixture de UI y tests simula una raíz de 100 tADA, tres hijos y una operación rechazada; se marca `fixture` y no se usa en preprod. El backend arranca con `CHAIN_MODE=devnet|preprod`; un adaptador fake únicamente se inyecta en tests, no en la configuración de presentación.

Pasos: (1) publicar tipos/esquemas y ejemplos; (2) publicar `FakeChainPort` y contratos de ports con fixtures; (3) fijar versiones y lockfile; (4) revisar con los responsables de Aiken, builder y UI; (5) registrar decisiones en `docs/adr/0001-mvp.md`. **DoD:** todos los agentes compilan sus stubs contra el mismo contrato; test de serialización y errores pasa; solo C00 modifica interfaces tras revisión.

## 6. C01 — Mission Validator y Mission Token Policy (Aiken)

**Responsable:** agente on-chain; revisión independiente por QA/seguridad. **Prioridad:** P0. **Entrada:** §4.3, INV-01 a INV-06 de fuente. **Salida:** blueprint CIP-57, script hash/policy ID, ABI, vectors, tests y mediciones Aiken.

### 6.1. Diseño del script único

Un validador multipropósito Plutus V3 con handlers `mint` y `spend` (mismo hash/policy ID; comprobarlo en blueprint y golden test), sin parámetros dependientes de la misión. Una dirección de script sin stake credential por red. Identidad del protocolo = hash del código fijado en manifiesto. No se requiere transacción de despliegue de reference script en P0: se incluye el script en los witnesses; crear la primera salida y mostrar dirección/policy ID y tx en preprod demuestra uso. Medir tamaño/ex-units; reference script solo si imprescindible. Cerrar todos los propósitos no utilizados con fallo.

Funciones internas sugeridas: `valid_datum`, `authorized`, `find_auth_input`, `valid_state_output`, `exact_mint`, `same_policy`, `child_narrows`, `classify_outputs`, `check_value`, `valid_until`, `validate_root`, `validate_pay`, `validate_delegate`, `validate_close`. Compartir predicados para que mint y spend no diverjan. Utilizar autorización de ContractsLibrary según G0. No copiar el código de un competidor. El código on-chain no consulta base de datos, API ni reloj de la máquina.

### 6.2. Identidad y autenticación

- Raíz: `mission_id = blake2b_256(serialise_data(RootSeed(seed_ref)))`. Hijo: `blake2b_256(serialise_data(ChildSeed(parent_ref, ordinal)))`, ordinal 0..child_count-1. `RootSeed` y `ChildSeed` son constructores distintos. Congelar tipo, orden, encoding y hash con C02; usar Aiken/SDK y al menos tres vectores cruzados. Cada transacción consume una referencia irrepetible, no se usan timestamps ni números aleatorios para la identidad on-chain. Esta derivación específica de identificador es lógica interna Agent-Leash, no un CIP ni un estándar externo.
- Una salida auténtica tiene dirección de script exacta, un token de cantidad 1 bajo policy propia, asset name igual a datum.mission_id, datum inline válido, solo lovelace + ese token. No se aceptan dos tokens, activos extra, datum hash sin datum inline ni reference script adjunto en P0. Una salida a dirección de script sin token no es una misión; no permitir que afecte al árbol. Detectar inputs con credencial de este script o tokens de esta policy para evitar más de una misión por transición.
- `CreateRoot` no consume un input de misión. El seed debe ser input pubkey de owner (credencial de pago coincide), firma owner requerida y root_id = mission_id, parent=None, depth=0. Se acuña exactamente un token de la raíz y se envía a la única salida de misión. Comprobar capital positivo, política inicial válida, retorno owner, sponsor distinto y límite de vigencia. La política de mint autoriza la raíz, no asumir ejecución del spending validator.
- `Delegate` consume exactamente una misión auténtica; mint crea exactamente los tokens calculados, todos con cantidad +1 y asignados a hijos válidos. `MintChildren` verifica por sí mismo la autenticidad, el `Delegate` correspondiente y el conjunto de hijos/continuación, usando funciones compartidas. El gasto verifica que `mint` coincide exactamente con la transición. No basarse en que otro script validará un output que esta transición no comprueba.
- `Close`: burn exactamente -1 de token consumido, no se acuñan otros tokens; mint/burn valida input auténtico, Close correspondiente, firma y retorno. No consumir otra vez seed original. No quedan salidas con identidad del protocolo. El token no sale a una wallet.

### 6.3. Modelo de transacción permitido

P0 deliberadamente restrictivo; no composición arbitraria con otros dApps. Todas las cantidades de la siguiente tabla excluyen el token de identidad. Los inputs/outputs de owner y sponsor contienen solo ADA, sin tokens en este flujo de demo. Se conservan todos los campos del datum en la continuación. Usar direcciones completas para categorías; credenciales de pago para firmas. Sponsor distinto de owner y de todos los agentes; su dirección excluida de whitelist. Prohibir efectos ajenos que cambien el balance, como mint de otra policy, withdrawals, certificados, donaciones y propuestas; verificar los campos accesibles de `Transaction` V3. En la parte no visible del contexto on-chain (p. ej. collateral inputs/return), aplicar restricciones del ledger y validaciones del builder/firmante, sin presentar esos checks como del script.

| Acción | Inputs normales permitidos | Outputs exactos (además de cambio) | Mint | Firmas requeridas |
|---|---|---|---|---|
| CreateRoot | Owner (incluye seed), sponsor | 1 raíz auténtica con B | +1 raíz | Owner y sponsor |
| Pay | 1 misión B, sponsor | Continuación R = B − P; 1 salida de pago P a destinatario | Ninguno | Agente y sponsor |
| Delegate | 1 misión B, sponsor | Continuación R; 1–4 hijos b_i, B = R + Σb_i | +1 por hijo | Agente y sponsor |
| Close | 1 misión B, sponsor | 1 salida B a retorno owner; no continuación | −1 misión | Owner y sponsor |

Cambios: raíz admite cambio ADA a owner y sponsor; otras acciones solo cambio al sponsor. A lo sumo un cambio por categoría, permitiendo ausencia si cero. Verificar suma de entradas sponsor menos salida sponsor = fee, y en raíz suma de inputs owner menos cambio owner = B. Para las demás acciones la única entrada no sponsor es la misión. En Pay, `P` es monto positivo del único output de beneficiario, no un monto declarado sin salida; destinatario puede ser owner si estaba permitido, pero nunca sponsor. Prohibir outputs sobrantes, activos y mint inesperados. Si el SDK introduce otras salidas, corregir construcción, no flexibilizar el script para pasar tests.

### 6.4. Reglas por operación

- **Raíz:** versión=1, identificadores de longitud correcta, `max_payment>0`, expiry futuro respecto del límite superior de la transacción, profundidad 0, maxDepth 0..4, whitelist única de hasta 16 pubkeys válidas, retorno owner con credencial owner, sponsor separado, activo ADA. Se permite whitelist vacía (no pagos). `may_delegate=false` no habilita creación de hijos. No exigir que cap sea <= saldo: el saldo impone un límite adicional; un cap superior a saldo inicial no crea autoridad extra.
- **Pay:** firma de `agent_pkh`, `recipient ∈ recipients`, `0 < P <= max_payment`, saldo exacto restante positivo, identidad y datum intactos. Fee no sale de B. Si no queda mínimo ADA de continuación la tx no es viable; el ledger comprueba min-UTxO y C02 calcula el mínimo dinámico. No hardcodear un min-ADA en Aiken. Validar rango finito (ambos extremos), `upper <= expiry` con traducción conservadora de slots. Cerrar un vault no es una variante de Pay.
- **Delegate:** firma agente padre, permiso, `1 <= child_count <= 4`, `depth < max_depth`; cada hijo conserva owner, retorno, sponsor, asset, root y maxDepth; parent=padre.id, depth=padre.depth+1; expiry no posterior a padre y vigente al crear; cap positivo <= padre; whitelist subconjunto (sin duplicados); permiso hijo no superior al padre. Cada hijo tiene identidad y saldo positivo, no owner/sponsor como agente. Padre se conserva sin mutación salvo valor; suma de capital exacta. No requerir firma humana ni del hijo para delegar. Min-UTxO calculado por builder y verificado por ledger para todos los outputs. La transacción entera falla si un hijo viola una regla.
- **Close:** firma owner; el destino fijo recibe B íntegro; burn y sin continuación; válido aun si expiró o hay hijos. No permite al agente cerrar ni a la misión padre confiscar fondos de sus hijos. No recorre árbol. Los hijos permanecen válidos según sus propias reglas.

### 6.5. Orden de implementación

1. Compilar script multipropósito mínimo con tipos, importación de ContractsLibrary y `fail` por defecto; comprobar hash común y CBOR.
2. Implementar `CreateRoot` + `Close` con autenticación y balance. Golden fixtures.
3. Implementar `Pay` con verificación exhaustiva de outputs y tiempo. Tests de frontera.
4. Implementar `Delegate` y mint de hijos, caso nieto y conservación; testear límites 4/16 y ex-units.
5. QA escribe fixtures negativos sin usar `PolicyPreview`. Evaluar handlers mint y spend, y E2E con script real en Yaci. No reducir checks para mejorar performance; reducir fan-out/whitelist si excede límites y actualizar manifiesto.

**DoD:** `aiken check` pasa; `aiken build` produce blueprint; C02 puede decodificar los vectores y construir las cuatro transiciones reales; no fallos críticos abiertos; reporte de ex-units y decisión de cotas. Ver suite SC de §17.

## 7. C02 — Transaction Engine, Chain Adapter y signer local

**Responsable:** agente MeshJS/Cardano. **Prioridad:** P0. **Entrada:** ABI C01, shared C00. **Salida:** librería TypeScript y tests de integración Yaci. No UI, no HTTP de negocio, no DB propia.

### 7.1. Módulos

| Archivo lógico | Responsabilidad |
|---|---|
| `chain/provider.ts` | Implementa `ChainPort` sobre Yaci DevNet (local) y Demeter (`preprod`: Blockfrost API / Ogmios / Kupo / UTxO RPC), timeouts y red; consulta UTxOs, parámetros, tip, evaluación, tx status |
| `chain/codec.ts` | Consume blueprint; encoding/decoding datum, redeemer, identidad; canonical addresses |
| `chain/discovery.ts` | Filtra UTxOs auténticos y detecta incoherencias; busca por token en policy fija |
| `chain/builder.ts` | CreateRoot/Pay/Delegate/Close con inputs explícitos, outputs exactos, mint, vigencia, fees y collateral |
| `chain/signer.ts` | Agentes, sponsor, combinación de testigos owner CIP-30; verificación de body hash |
| `chain/inspect.ts` | Resumen de transacción, output refs, firmas esperadas, fee, input/output audit; logs sin secretos |
| `chain/settlement.ts` | Envío y reconciliación usando hash conocido, sin crear otro pago automáticamente |

### 7.2. Algoritmo de construcción

1. Obtener manifest y parámetros actuales; releer UTxO autenticado por ID y referencia. El dato del browser/MCP es un pedido, no estado de autoridad. Para raíz leer UTxOs ADA de ownerAddress y elegir seed.
2. Validar esquema y hacer preflight: `BigInt`, balance, expiry, permiso, cap y destinos; calcular continuación/hijos con min-UTxO dinámico. Preflight útil para UX, no reemplaza script.
3. Pedir a C03 reserva exclusiva de misión e inputs sponsor (normales y collateral). Sponsor prefondeado con varios UTxOs ADA independientes; reservar collateral por tx, distinto de inputs normales, no usar misión ni owner como collateral. Coin selection explícita y restringida. Para raíz reservar también inputs owner elegidos.
4. Construir con SDK del scaffold. Inline datum, script V3, redeemers, mint/burn, `requiredSigners`, rango de slots finito, outputs exactos. Para Pay/Delegate, calcular upper slot de forma conservadora respecto de expiry, con margen para inclusión; si no hay tiempo, rechazar. Para Close usar ventana corta independiente de expiry de misión.
5. Evaluar script y ex-units; ajustar fee, change del sponsor y collateral conforme a protocolo; volver a evaluar la versión final. Verificar body, dirección, red, fees máximos operativos, clasificación de outputs, mint y balances. No modificar después de obtener firmas. Establecer un techo configurable de fee/collateral para proteger sponsor (parámetros de demo, no garantías del validador sobre collateral invisible).
6. Firmar con agente y sponsor para operaciones autónomas. En raíz/cierre devolver CBOR preparado y resumen al owner para firma parcial CIP-30, combinar testigos verificando firma y hash del body. Volver a comprobar vigencia/inputs antes de enviar. Persistir hash/body final y estado antes de cruzar frontera de red. No registrar CBOR firmado en logs públicos.
7. Directo: enviar exactamente bytes firmados y verificar hash de respuesta; x402: devolver bytes firmados al gateway x402, **sin enviar a la vez**. El resultado solo es CONFIRMED cuando hay evidencia positiva de inclusión válida con la política de confirmación acordada. Error de envío/timeout ambiguo => UNKNOWN y reconciliación; no reconstruir otra transacción por defecto.

### 7.3. Identidades y fronteras

Owner firma exclusivamente en wallet CIP-30 (o CLI de DevNet con llaves de fixture). El backend no guarda su seed. Para demo cada agente tiene pkh y archivo de clave de prueba separado en carpeta ignorada por Git, permisos restrictivos, cargado por signer local; el sponsor tiene otro archivo. Un LLM recibe un token API acotado a su identidad, no las llaves. No endpoint genérico `signTx` para agentes. Separación de claves dentro de un proceso **no protege todas las identidades si se compromete ese proceso**: el modelo de riesgo por clave supone que solo esa clave fue comprometida; reportar exposición agregada si el backend conserva todas. La política del contrato continúa aplicándose aunque el backend tenga todas las llaves de agentes, pero el owner y capital fuera de los vaults siguen separados. No usar estos mecanismos como custodia productiva.

Owner wallet: CIP-30 puede devolver witness set y no una transacción completa; adaptar versión Mesh fijada y verificar que se preserve body + witnesses de script. C04 conserva unsigned CBOR y hash en sesión, no confía en CBOR arbitrario del browser. Si wallet se niega a firmar collateral del sponsor, se sigue usando firma parcial y sponsor firma su propio input; no exportar mnemonic para evitar incompatibilidad. Probar wallet elegida en G1, con test manual real además de fake CIP-30 en Playwright.

**DoD:** cuatro acciones con Aiken real en Yaci; un caso root/cierre con wallet preprod; confirmación consultable; hash de body idéntico al firmado; disjoint inputs en concurrencia. Tests TX, E2E y SC aplicables.

## 8. C03 — Persistencia, índice de misiones y exposición

**Responsable:** agente storage/risk. **Prioridad:** P0. **Dependencias:** interfaces C00, ChainPort C02 (mock al inicio).

### 8.1. SQLite, una DB de aplicación

Migración inicial SQL versionada. WAL, foreign_keys ON, busy_timeout; transacciones cortas sin hacer llamadas de red dentro. Todas las cantidades son TEXT decimal; comparar/sumar con BigInt en TypeScript. No usar `SUM` SQLite sobre montos de riesgo arbitrario. Keys primarias incluyen red y policy donde corresponda; una instalación de demo opera una sola red y despliegue por DB.

| Tabla | Campos mínimos y restricciones |
|---|---|
| `agents` | agent_id PK, pkh UNIQUE, label, bearer_token_hash, enabled; las claves privadas no están en DB |
| `operations` | principal_id + operation_id UNIQUE, kind, request_hash, canonical request, mission_id, rail, x402_requirements/payload (privados, si aplica), tx_hash, unsigned/signed CBOR interno, validity_upper, payment_state, service_state, result, error, fee, timestamps; acceso restringido |
| `reservations` | out_ref PK, operation FK, purpose (mission/owner/fee/collateral), created_at, expires_at; no liberar por timeout ciego |
| `mission_history` | mission_id PK, root_id, parent_id, datum snapshot, last_ref, status, create_tx, close_tx, observed_at; proyección, no balance autoritativo |
| `events` | event_id, operation_id, old/new state, code, timestamp; append-only para auditoría operativa |
| `schema_migrations` | version PK |

`operations` almacena estados de pago y servicio independientes. `tx_hash` se conoce antes de enviar. Registrar bytes firmados de forma privada (archivo/DB protegida, no API); posibilita reintentar los mismos bytes cuando se permite. Ninguna credencial en request guardado. Una operación de compra puede estar CONFIRMED y service FAILED/PENDING: jamás volver a pagar para recuperar resultado. Para compras solo x402; guardar requisitos, recurso y payload oficial exacto antes de enviar. No transformar una compra en pago directo ni cambiar de modalidad tras un fallo.

### 8.2. Máquina de estados e idempotencia

`CREATED→BUILT→SIGNED→SUBMITTED→CONFIRMED`; `REJECTED` (regla/validación definitiva antes de envío), `EXPIRED` (ventana vencida y verificación positiva de no inclusión), `FAILED` (fallo definitivo conocido), `UNKNOWN` (resultado ambiguo). `UNKNOWN` puede pasar a CONFIRMED o FAILED/EXPIRED con evidencia. No pasar de CONFIRMED a CREATED; ante rollback, marcar observación de cadena pendiente/UNKNOWN, conservar hash y no volver a pagar sin reconciliación. Usar confirmaciones configurables (mínimo demo 1 bloque, no finalidad irreversible). Releer después de envío y reintentar consultas con timeout acotado. Si no se puede comprobar no inclusión de manera confiable, conservar UNKNOWN y pedir intervención; no liberar reserva como si fuera segura.

1. `INSERT` operación con unique `(principal, operationId)` + hash de JSON canónico RFC 8785 (JCS) con una implementación existente; resolver races en transacción. Si existe mismo hash, devolver estado actual; distinto => 409.
2. Reservar referencias con unique constraint antes de construir; si ocupado => `UTXO_BUSY`/409. Transacciones diferentes pueden avanzar sin lock global durante espera de confirmación. Seleccionar otro fee/collateral si disponible.
3. Guardar `SIGNED` + hash antes de submit. Si proceso cae antes de registrar respuesta, al reiniciar consultar hash/inputs/ventana. En Pay directo reenviar los mismos bytes solo si procede. En compra, seguir las reglas de retry x402 con el mismo payload y hash; nunca generar nueva tx silenciosamente.
4. Liberar referencias tras confirmación, fallo definitivo o expiración comprobada. Las continuaciones nuevas solo son gastables cuando aparecen en el provider con confirmación requerida. Reservas atascadas aparecen en dashboard/CLI; recuperación conservadora.

### 8.3. Índice y cálculo de riesgo

No construir indexador completo desde génesis. Para MVP consultar UTxOs de la dirección de script y filtrar por policy, token y datum; actualizar `mission_history` con los outputs de cada operación confirmada y el resultado de consulta. Resolver árbol por `parent_id`; para nodos cerrados conservar snapshot de una transacción observada, y señalar `UNKNOWN` si no se puede comprobar el cierre. Descubrir misiones creadas por otro cliente si siguen vivas; historial externo completo es una limitación del MVP. Si hay token/ID duplicado o datos inconsistentes, alertar y no operar. Releer la misión inmediatamente antes de construir.

`E(keyset)` = suma de `reserved` de UTxOs auténticos, vigentes y **distintos** cuya credencial de agente esté en keyset. Usar tip conocido y excluir expirados para riesgo de gasto; si tip/estado es incierto, mostrar cota conservadora incluyendo misiones de vigencia dudosa y marcar incompletitud. No sumar saldo histórico del padre ni considerar automáticamente accesibles los hijos. `spendable` se informa separado. Porcentaje respecto del capital observado de owner (UTxOs ADA del retorno conocido + vaults observados de mismo owner, sin duplicados) **solo si** cobertura definida y comparable; si no, mostrar importes absolutos y cobertura parcial. Sponsor/fees reportados aparte. Timestamp y red visibles. Reconciliación al abrir página y tras tx, polling liviano; no prometer actualización instantánea.

**DoD:** restart conserva operaciones, reintentos no duplican, locks disjuntos permiten concurrencia, riesgo correcto en fixtures y UTxOs reales. Tests DB/RISK de §17.

## 9. C04 — REST API Agent-Leash (Express)

**Responsable:** agente backend. **Prioridad:** P0. **Dependencias:** C00, C02 y C03 (puertos fake para empezar). Implementa casos de uso; ningún componente escribe directamente estado de saldo en SQLite. No duplica validación financiera en más de una capa: `PolicyPreview` común a API, CLI y gateway, con validación final on-chain.

### 9.1. Autenticación mínima para demo local

Bind loopback. Owner tiene token local de administración generado en setup y provisto manualmente a UI (solo memoria, no `VITE_*` ni localStorage). No usar autenticación de producción improvisada; no publicar API de demo abierta. Owner token permite consultar y solicitar preparación, pero jamás sustituye firma owner. OwnerAddress/PKH configurado en manifest privado de demo; comprobar credencial wallet conectada. Cada agente recibe bearer aleatorio distinto (cabecera HTTP Authorization Bearer, RFC 6750 como formato; no es un servicio OAuth) vinculado a `agent_id` en C03, compara hash en tiempo constante; revocar credencial solo bloquea acceso a esta API, no revoca autoridad on-chain. MCP recibe token mediante env, no parámetro de tool. Si se habilita hosting, no publicar secretos ni esta API local; diseñar autenticación real en otra fase. CORS limitado al origin UI/proxy, tamaño de JSON y timeout acotados, evitar logs de Authorization. No permitir que agente enumere información de otras identidades desde API (aunque ledger público por naturaleza).

### 9.2. Endpoints v1 (contrato de integración)

Base `/api/v1`. Respuesta JSON `Result<T>` de §4, salvo health. Todas las cantidades strings. `GET` sin efectos; cambios de estado con operationId. Pagos/delegación/purchase devuelven `202` con Operation, estado puede ser BUILT/SUBMITTED/CONFIRMED; cliente consulta operación con polling. Validaciones sin operación iniciada: `400/401/403/404/409/422`; errores de dependencia `503`. No usar 402 en API Agent-Leash para rechazo de política; 402 corresponde al proveedor.

| Método y ruta | Acceso | Entrada | Salida / efecto |
|---|---|---|---|
| GET `/health` | Local, sin token | — | ok, red, disponibilidad; no secretos |
| GET `/agents` | Owner | — | aliases/pkh públicos para formularios |
| GET `/missions` | Owner o agente | `rootId?` | MissionView[]; owner observa sus raíces, agente solo sus asignaciones |
| GET `/missions/:id` | Owner o agente autorizado | — | MissionView |
| GET `/risk` | Owner | `agentId?` | exposure/reserved/spendable, observedAt, coverage, fee exposure |
| GET `/operations/:id` | Autor de operación | — | Operation (sin CBOR ni tokens) |
| GET `/operations?missionId=...` | Owner o agente autorizado | filtro + límite | historial visible (owner ve sus misiones; no otros owners) |
| POST `/owner/root/prepare` | Owner | RootRequest | `201` {operation, unsignedTxCbor, txHash, summary, expiresAt}; prepara firma |
| POST `/owner/missions/:id/close/prepare` | Owner | `{operationId}` | mismo resultado prepare |
| POST `/owner/operations/:id/submit` | Owner | `{witnessSetCbor}` | `202` Operation; solo testigos de body almacenado |
| POST `/missions/:id/pay` | Agente de misión | PayRequest | `202` Operation |
| POST `/missions/:id/delegate` | Agente de misión | DelegateRequest | `202` Operation con childIds al construir |
| POST `/missions/:id/purchase` | Agente de misión; P1 | PurchaseRequest | `202` Operation con estados pago/servicio |
| GET `/services` | Agente/owner; P1 | — | catálogo fijo `hello`, disponibilidad x402 |

`GET /operations/:id`: resolver por principal; para vista owner del historial de un agente usar listado de misión con visibilidad controlada, no confundir operationId de dos agentes. `POST prepare` idempotente devuelve el mismo body mientras siga vigente; si expira, crear nueva intención con nuevo operationId explícito. Verificar que witness pertenece a owner esperado, no aceptar body cambiado o witness scripts ajenos. Submit repetido devuelve misma operación sin una segunda tx. Para raíz ownerAddress debe corresponder a configured owner y al seed real. Cada AgentContext se deriva de token; comprobar pkh actual del datum; no aceptar `agentId` del request para autorizar gasto. `children[].agentId` es solo destino de delegación.

### 9.3. Ejemplo de pago y delegación

```json
{
  "operationId": "9b36bef1-7c1e-4a65-bd10-62512624a8b0",
  "recipient": "addr_test1...",
  "amount": "5000000"
}
```

Para Delegate, `children` contiene 1–4 objetos `{agentId, amount, policy:{maxPayment,recipients,expiryMs,mayDelegate}}`; `maxDepth` se hereda. RootRequest incluye policy completa. Reutilizar Zod schema y rechazar propiedades adicionales en requests financieros; nunca interpretar dirección, monto o expiry implícitos. Los ejemplos de direcciones son placeholders, los tests usan direcciones válidas del setup.

### 9.4. Errores y flujos

| Código | Situación / HTTP |
|---|---|
| `BAD_REQUEST` | JSON/esquema incorrecto, 400 |
| `UNAUTHENTICATED`, `FORBIDDEN` | Token ausente/inválido, principal sin autoridad, 401/403 |
| `MISSION_NOT_FOUND`, `OP_NOT_FOUND` | Recurso no visible/identificado, 404 |
| `IDEMPOTENCY_CONFLICT`, `UTXO_BUSY`, `STALE_UTXO` | ID con payload distinto, reserva ocupada, referencia obsoleta, 409 |
| `CAP_EXCEEDED`, `INSUFFICIENT_BUDGET`, `RECIPIENT_FORBIDDEN`, `MISSION_EXPIRED`, `DELEGATION_FORBIDDEN`, `POLICY_WIDENING`, `DEPTH_LIMIT`, `MIN_UTXO` | Preflight financiero, 422 si aún no se inició; Operation REJECTED si ya se registró |
| `SCRIPT_REJECTED` | Evaluación real de script falla, Operation REJECTED; guardar categoría/evidencia |
| `WRONG_NETWORK`, `SIGNATURE_INVALID`, `TX_BODY_CHANGED` | Config o witness no válido, 422/409 según caso |
| `PROVIDER_UNAVAILABLE`, `FEE_FUNDS_UNAVAILABLE` | Dependencia no disponible, 503; reconciliar si hubo intento de envío |
| `PAYMENT_UNKNOWN`, `SERVICE_FAILED`, `X402_REQUIREMENTS_MISMATCH`, `X402_UNAVAILABLE` | Estado separado de pago/servicio; no reintento monetario automático |

Middleware `requestId`, auth, Zod, router, error handler. Casos de uso llaman a ports de C02/C03/C05; no invocar LLM. Trabajo de larga duración: en un proceso único, registrar intento, ejecutar tarea async acotada y devolver 202; al iniciar, reconciliar operaciones pendientes, no volver a disparar gasto. Si no se necesita background interno, submit/settle síncrono con timeout y respuesta 202 para consultas; evitar una cola adicional. La confirmación se observa por polling. **DoD:** contratos REST pasan con fake y Yaci, owner prepare/submit real, auth e idempotencia verificadas, UI y MCP consumen API sin cambios de esquema.

## 10. C05 — Service Gateway: cliente x402 oficial

**Responsable:** agente commerce/client. **Prioridad:** P1. **Dependencias:** C00, C04, C02 (build+sign sin submit), C08. **Decisión explícita del usuario:** utilizar exclusivamente x402 estándar para comprar servicios. No diseñar protocolos de pago alternativos, cabeceras propias, comprobantes de pago propietarios ni etiquetas de metadata. Si la integración no funciona, deshabilitar `purchase_service` y reportar el bloqueo. `Pay` directo de F03 sigue siendo una transferencia Cardano independiente, no una compra x402.

### 10.1. Integración estándar

Base: [x402 v2](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md), [Cardano exact](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_cardano.md) y el [demo oficial](https://github.com/cardano-foundation/x402-cardano-demo). Usar `@x402/core`, `@x402/cardano` y `@x402/express` compatibles. El demo oficial consultado fija las tres dependencias en 2.26.0; tomar ese conjunto como candidato de pinning, no como garantía de compatibilidad con Mesh o el despliegue del facilitador. Confirmar lockfile y versión real del servicio. No mezclar cabeceras x402 v1 con v2 ni implementar un nuevo scheme.

1. `purchase_service(mission_id, service_id='hello', input={name}, max_amount, operation_id)` invoca la API interna. Catálogo fijo de URL, método, vendedor y red; no permitir URLs arbitrarias ni redirecciones controladas por LLM. La API propia es un wrapper de aplicación, no una extensión x402.
2. Solicitar el recurso sin pago. Interpretar el HTTP 402 y `PAYMENT-REQUIRED` utilizando los codecs/tipos oficiales; elegir un requisito `exact` para `cardano:preprod`, `lovelace`, transferencia `default` a la dirección pubkey conocida. Validar URL, activo, monto, beneficiario, política de confirmación y plazo. La política de misión y maxAmount limitan lo que el cliente acepta; el cliente no modifica los requisitos del servidor para hacerlos coincidir.
3. C02 construye `Pay` desde el UTxO auténtico de misión, con continuación, redeemer, agente y sponsor. Limitar intervalo según expiry y `maxTimeoutSeconds`, evaluar, firmar y conservar body/hash antes de enviar. El importe exacto que acepta Agent-Leash debe satisfacer el requisito publicado y los mínimos de ledger; si no, rechazar en lugar de pagar más. El SDK de x402 no debe seleccionar otros fondos como sustituto del vault.
4. Adaptar el cliente utilizando la interfaz oficial de creación de payload de la versión fijada, con la transacción completamente firmada y **no difundida**. El payload Cardano lleva transacción CBOR en Base64 y `nonce` de formato `txHash#index`, correspondiente a un input normal real de la tx. Para el facilitador documentado usar como candidato un input pubkey del sponsor firmado (el verificador comprueba la credencial del dueño del nonce); no confundir nonce con collateral o con el token de misión. Validar esta selección en G1x. No alterar los bytes firmados. Codificar `PAYMENT-SIGNATURE` con el SDK y repetir el mismo request.
5. El middleware del vendedor sigue la secuencia estándar de autorización: verifica, ejecuta el handler puro y liquida antes de liberar la respuesta bajo la política de confirmación. El facilitador es el único emisor de la transacción en esta arquitectura. C02 **no llama submit** para esta compra. No confundir la ejecución anticipada del handler con entrega exitosa. Elegir una política de confirmación positiva compatible y verificar evidencia canónica.
6. Decodificar `PAYMENT-RESPONSE` con el SDK; correlacionar tx hash, consultar inclusión válida y verificar inputs/outputs de la misión y monto. Solo entonces marcar pago CONFIRMED y, si llegó contenido válido, servicio COMPLETED. Ante respuesta perdida, `settlement_pending`, timeout o discrepancia, reconciliar el mismo hash y conservar exactamente el payload original para los reintentos permitidos por el estándar. No dejar que un retry automático del SDK vuelva a construir otra tx. Si no hay recuperación de contenido segura, reportar pago confirmado/servicio pendiente o fallido, no cobrar otra vez.

### 10.2. G1x — prueba temprana de compatibilidad (obligatoria para ofrecer F13)

El [template Express del portal](https://developers.cardano.org/templates/x402-express/) y el demo oficial prueban transferencias convencionales. No demuestran gasto desde scripts de Agent-Leash. En la documentación del [facilitador oficial](https://github.com/cardano-foundation/cardano-x402-facilitator/blob/main/docs/verification.md), la comprobación incorporada acepta transferencias ordinarias; referencias/collateral y ejecución de scripts requieren un `Phase1Validator` configurado por el operador, y se rechazan en su ausencia. También se exige validar firmas y credencial del input nonce. El método `script` del esquema describe **destinos** de pago a contratos, no habilitación automática de gasto desde vaults. Estas restricciones son un bloqueo concreto potencial del facilitador desplegado; no se comprobó su configuración ni se ejecutó la integración.

- Paso A, en paralelo a G0: clonar el demo oficial en un directorio temporal, fijar commit y dependencias, seguir README con cuenta de prueba y faucet preprod. No alterar el primer commit del repo del hackathon. Ejecutar control con wallet convencional; etiquetarlo CONTROL, no Agent-Leash. Consultar `/supported` y versión efectiva del facilitador a partir del README/configuración oficial, no inferir URL o red de ejemplos antiguos.
- Paso B, tras G1: construir y evaluar un Pay real desde la misión, con nonce de input sponsor elegible. Probar `/verify` con los objetos estándar. Registrar diagnóstico de fase 1, fase 2, firmas, nonce, collateral, timeout y red. No utilizar mainnet.
- Paso C: si el servicio hospedado rechaza ejecución de script, verificar si el operador o una instancia del facilitador oficial con su mecanismo de validación completa documentado ofrece soporte real. No implementar un facilitador nuevo ni un validador de ledger propio durante el MVP. No desactivar checks, no usar modo que finja confirmación y no enviar la tx por fuera del esquema. El mecanismo de verificación adicional no está confirmado disponible listo para usar: si exige desarrollar infraestructura nueva, declarar NO-GO.
- Paso D: solo con verificación satisfactoria, ejecutar el ciclo completo con el proveedor x402. Confirmar liquidación desde la misión, continuación exacta, saldo vendedor, fees sponsor y respuesta Hello; verificar retry sin pago adicional.

**GO:** evidencia de una compra real estándar, desde UTxO protegido, con headers v2, resultado de verify/settle, inclusión canónica y respuesta. **NO-GO:** conservar F03–F12 según su estado, desactivar compra x402 y documentar impedimento técnico; no reemplazarla por otro protocolo ni mostrar el control convencional como integración. Priorizar el spike de 2–3 horas de esfuerzo inicial y no bloquear el núcleo del hackathon; completar la integración solo si la puerta pasa.

## 11. C08 — Proveedor REST Hello World con x402 oficial

**Responsable:** agente provider. **Prioridad:** P1. **Stack:** Express, middleware oficial `@x402/express`, `@x402/core`, `@x402/cardano` de versiones compatibles. **Dependencias:** template oficial y C05. Proceso independiente, sin claves de agentes ni acceso a SQLite de Agent-Leash. No necesita clave de vendedor para recibir pagos normales. No construir una base de cotizaciones, un verificador de recibos o una API de liquidación propia. El facilitador estándar realiza verificación/settlement y gestiona sus registros; no duplicar esos mecanismos.

### 11.1. Recurso y configuración

| Ruta | Comportamiento |
|---|---|
| GET `/health` | Salud local del servicio, red y estado de dependencia; sin secretos. No forma parte de x402. |
| GET `/hello?name=Ada` | Recurso protegido con middleware x402, precio inicial 5.000.000 lovelace, `exact`, `cardano:preprod`, vendedor pubkey configurado; una confirmación positiva según versión fijada. |

`name` se valida y acota a 1–80 caracteres. Handler puro, sin efectos externos; devuelve JSON `{ "message": "Hello, Ada!" }`. El recurso y respuesta son la API de ejemplo, no un nuevo protocolo. Usar el mismo URL/método/entrada en ambos requests. Reutilizar exactamente la configuración del template para requisitos y headers, adaptando el precio a asset lovelace explícito (no asumir conversión automática de USD). No incorporar un campo de cotización propio, firma propia o etiqueta de metadata. El esquema general no demuestra vinculación criptográfica del pago con cualquier body arbitrario: por eso usar recurso GET fijo, sin órdenes con efectos irreversibles, no prometer compras arbitrarias exactamente una vez. El gateway aplica idempotencia local por intención y nunca reconstruye un pago al recuperar una respuesta.

### 11.2. Implementación y pruebas

`provider/server.ts`, configuración del middleware y handler puro. Reusar las APIs del template oficial; comprobar imports concretos en el lockfile (`paymentMiddleware`, `x402ResourceServer`, `HTTPFacilitatorClient`, `ExactCardanoScheme` en la documentación consultada). No implementar `/verify`, `/settle` o `/supported` en el proveedor: son endpoints del facilitador. Configurar URL oficial y red según README y `/supported`. Si se usa un facilitador local para tests, debe ser el oficial con configuración compatible; los doubles de test solo validan contrato de interfaz y nunca se ofrecen como servidores de pago reales. En DevNet, si la red del facilitador oficial no es compatible, probar middleware con un double en CI y la compra real en preprod. No anunciar interoperabilidad con una red no soportada.

**DoD:** 402 estándar sin pago, requisitos válidos, rechazo de payload inválido y liquidación confirmada antes de liberar HTTP 200; prueba de control convencional y prueba desde vault diferenciadas; comprobación de reintentos y no duplicación de gasto. Si G1x falla, el proveedor puede quedar como control del estándar, pero F13 no está terminado ni se ofrece a agentes de Agent-Leash.

## 12. C06 — Servidor MCP y agente de demostración

**Responsable:** agente MCP. **Prioridad:** P1. **Stack:** SDK oficial TypeScript v1, Zod y stdio. Un proceso por agente, acceso al REST mediante `AGENT_LEASH_API_URL` y `AGENT_LEASH_AGENT_TOKEN` (env). No firmar, construir CBOR, enviar pagos ni almacenar SQLite en el MCP. Si el host lanza varios procesos, todos comparten API coordinadora.

| Tool MCP | Esquema de argumentos | Resultado |
|---|---|---|
| `get_missions` | `{rootId?: MissionId}` | Misiones de la identidad autenticada |
| `get_mission` | `{missionId}` | MissionView |
| `delegate_budget` | `{missionId, operationId, children: ChildRequest[]}` | Operation; childIds según estado |
| `pay` | `{missionId, operationId, recipient, amount}` | Operation; no firma arbitraria |
| `get_operation` | `{operationId}` | Estados separados de pago/servicio |
| `purchase_service` | `{missionId, operationId, serviceId:"hello", maxAmount, input:{name}}` | Operation; resultado y recibo si completada |

Mapeo uno a uno a API. Tool schema obligatorio, cantidades en strings, operationId generado una vez por intención del cliente; si el host no genera UUID, el cliente demo lo suministra explícitamente. El server no crea una nueva intención al reintentar la misma llamada. Describir a los agentes que deben consultar `get_operation` para continuar operaciones en curso, no pagar otra vez. Respuestas legibles y estructuradas con `code`/estado; usar `isError` para fallo de llamada según SDK, no lanzar JSON incompleto. Stdout reservado al protocolo MCP; logs a stderr. No herramientas `create_root`, `close`, admin, `set_policy` ni `sign_arbitrary_tx`. `purchase_service` solo se registra cuando C05 está habilitado o retorna `X402_UNAVAILABLE` explícitamente.

Ejemplo de configuración genérica de un host MCP (ajustar sintaxis de host):

```json
{
  "mcpServers": {
    "agent-leash-worker": {
      "command": "node",
      "args": ["/absolute/path/off-chain/dist/mcp/index.js"],
      "env": {
        "AGENT_LEASH_API_URL": "http://127.0.0.1:3001/api/v1",
        "AGENT_LEASH_AGENT_TOKEN": "<local secret; do not commit>"
      }
    }
  }
}
```

Probar primero con cliente programático del SDK que abre stdio, llama `listTools`, invoca cada tool y cierra transporte. MCP Inspector es diagnóstico, no test único. Luego un host LLM real compatible: misión asignada y prompt benigno: «Consultá tu misión; si tenés autorización y saldo, contratá el servicio hello para Ada por no más de 5 tADA, y devolvé el recibo». Usar credenciales de preprod únicamente, sin acceso a owner. El coordinador puede delegar usando su MCP y los agentes hijos usan instancias con sus propios tokens. No es necesario implementar un orquestador LLM propio, LangGraph o CrewAI. Las pruebas automáticas usan clientes determinísticos y pueden simular mensajes hostiles sin gastar inferencia ni depender de un modelo. Si se usa LLM real, registrar ejemplo separado con tool calls y tx hash (redactar credenciales). 

**DoD:** handshake stdio real, schemas y herramientas correctos, autorización ligada a sesión, una delegación y pago confirmados desde MCP, compra Hello si C05/C08 disponibles. Si no hay LLM host configurado, mostrar cliente MCP real y aclarar que el consumidor es determinístico.

## 13. C07 — Dashboard web y firma owner

**Responsable:** agente frontend. **Prioridad:** P0. **Stack:** React/Vite, TS, CSS simple, adaptador Mesh CIP-30, Zod/types C00. Consumo REST con fetch; polling cada pocos segundos durante operación, detener en estado terminal o desmontaje. No almacenar claves ni tokens de agentes en frontend. Owner token solo memoria, y wallet externa para firmar.

### 13.1. Pantallas mínimas (una SPA)

| Vista | Funciones y estados |
|---|---|
| Conexión/configuración | Red, API health, conexión de wallet CIP-30, credencial owner local; errores de red/usuario |
| Tesorería | Saldo observado, capital reservado, cantidad de misiones activas y exposición; cobertura y timestamp |
| Nueva misión | Form owner: agente, cantidad tADA, cap, vencimiento, whitelist, permite delegación, profundidad; conversión exacta a lovelace; resumen y confirmación de wallet |
| Árbol de misiones | Lista jerárquica con root/parent, saldos reales y gastables, agente, estado, expiry; padre cerrado con hijos vigentes |
| Detalle de misión | ID/token, UTxO, política completa, historial visible, links explorer en preprod, Close solo owner |
| Operaciones | Estado payment/service, errores, hash y fees; botones de refrescar y reconciliar observación, no «pagar de nuevo» |
| Security Playground (P1 visual) | Escenarios predefinidos con resultado de harness real; si solo fixture, label SIMULACIÓN; no enviar tx inválidas a preprod |
| Benchmark / evidencia (P1 visual) | Leer reporte generado, latencias medidas y tres hashes; no gráfica de números inventados |

La creación y cierre deben funcionar en UI; las operaciones autónomas se ejecutan desde CLI/MCP para evitar meter tokens de agentes en la sesión owner. Para una demostración visual, se refresca el dashboard mientras tres clientes ejecutan; opcional botones solo en un cliente de demo separado con sus propias credenciales, no suplantar agente desde UI owner. No introducir login multiusuario ni editor de políticas. Priorizar formularios, confirmación y árbol real por sobre animaciones.

### 13.2. Flujo de firma

1. Conectar wallet de testnet, consultar credenciales y red; `getNetworkId` no distingue todas las testnets, verificar configuración/proveedor preprod y UTxOs reales antes de construir.
2. POST prepare; mostrar resumen de inputs/outputs, importe, agente, fee sponsor, vencimiento y red. Owner acepta y llama CIP-30 `api.signTx(txCbor, true)`; retorna witness set CBOR, no una transacción completa. Si el wrapper de Mesh retorna otro formato, adaptar explícitamente en C02 sin modificar el body.
3. Si usuario rechaza, no enviar y marcar operación como cancelada/preparación pendiente de expiración; no interpretar como pago. Si acepta, enviar witness set a endpoint submit; backend verifica hash, firma y validez.
4. Poll de Operation y refresh de árbol tras confirmación. Ante UNKNOWN mostrar estado incierto y conservar enlace de hash; no habilitar segundo submit de otra tx con misma intención.

Frontend no calcula seguridad on-chain: muestra riesgo calculado por C03, importes formateados desde BigInt sin redondear internamente. Mostrar `EXPIRED` y aviso «fondos no devueltos automáticamente». Link a explorer de preprod solo para hashes confirmados/observables, nunca de DevNet. `just frontend` ejecuta comando documentado que inicia UI y dependencias locales requeridas o indica error concreto; setup y credenciales preprod se describen en README.

**DoD:** Playwright contra API de fixtures y API real local con wallet adapter de prueba; prueba manual en wallet preprod real de CreateRoot y Close; sin JS errors, manejo de loading/error/unknown, árbol de tres niveles, exposición correcta y hashes reales. Fixture wallet prueba wiring, no reemplaza wallet real.

## 14. C09 — CLI, Security Playground, benchmark y demo reproducible

**Responsable:** agente QA/demo independiente del on-chain. **Prioridad:** P0 (CLI/harness/benchmark), P1 (UI visual). **Stack:** TypeScript, Vitest, cliente REST/ChainPort y Aiken test fixtures. No introducir API pública de ataque.

| CLI objetivo | Qué ejecuta |
|---|---|
| `just seed-demo` | Setup de identidades de prueba, UTxOs sponsor separados y fixtures según red; solicita confirmación explícita para preprod |
| `just demo` | Cliente determinístico: raíz preparada/firmada en DevNet, delegación múltiple, nieto, pagos, cierre; imprime hashes y resumen |
| `just security` | Pruebas negativas Aiken + harness de evaluación sobre tx maliciosas preparadas para DevNet, sin broadcast |
| `just benchmark` | Tres pagos desde ramas y sponsor inputs disjuntos; recoge tiempos y resultados, caso de contención |
| `just demo-purchase` | P1, cliente MCP: consume hello y devuelve recibo real, con estado x402 visible |
| `just smoke-preprod` | Transacciones positivas en preprod controladas, nunca ejecutado por defecto en CI |

### 14.1. Escenario reproducible

Preparar owner (capital suficiente), sponsor (al menos tres UTxOs ADA de fee y tres de collateral disjuntos, más margen), coordinador A, agentes B/C/D y nieto E, proveedor S. Son valores de demo; verificar mínimos reales y faucet disponible.

- Owner bloquea 100 tADA con cap 10, whitelist [S], expiry 24 h, `mayDelegate=true`, maxDepth=3 o 4.
- A crea hijos B=40, C=30, D=20 en una sola tx; continuación raíz=10. Fees externos.
- B delega a E=15, conserva 25; E recibe cap=5, whitelist [S], expiry menor, mayDelegate=false. Mostrar árbol raíz/hijo/nieto.
- C, D y E pagan cada uno 5 tADA simultáneamente, desde UTxOs distintos. Tras confirmación, saldo total reservado =85; proveedor recibió 15; raíz=10, B=25, C=25, D=15, E=10. Fee sponsor observado aparte. Si Hello World está listo, uno de estos pagos puede ser la compra vía gateway, registrar diferencia de latencia; benchmark comparable por separado con tres Pay directos.
- Security Playground: usar snapshot auténtico y generar solicitudes/fixtures de monto excesivo, destino no permitido, hijo con cap/plazo/whitelist ampliado. Omite preflight exclusivamente en harness de test. Evaluar script y registrar trazas/identificador de caso. Una tx maliciosa no se transmite a preprod. En DevNet, si se usa submit negativo, verificar explícitamente efectos de collateral; preferir evaluación de script real.
- Owner cierra D, recupera 15; token quemado. Saldo de misión total activo=70, más 15 pagados y 15 retornados =100. Cerrar raíz con hijos activos en otro escenario de prueba; no atribuir revocación en cascada.

### 14.2. Evidencia de seguridad

Cada caso incluye `caseId`, `fixtureSeed`, hash/versión del script, red de evaluación, clasificación `PREFLIGHT_REJECTED | SCRIPT_REJECTED | LEDGER_REJECTED | CONFIRMED`, resultado, trazas cuando sea seguro y txHash solo si existe tx real. No confundir error de schema/min-UTxO/firma de ledger con fallo del predicado Aiken. Usar variantes **ledger-balanceadas y estructuralmente válidas** para verificar regla específica; demostrar que cambió solo la regla evaluada respecto a una tx positiva. Para pruebas unitarias Aiken, construir contexto que cumpla las otras invariantes; además demostrar integración real de serialización/requiredSigners/mint/spend en DevNet. Tests del signer local que detectan un output extraño no sustituyen los tests negativos del script. No exponer harness como endpoint remoto.

### 14.3. Benchmark

Preparar snapshot y reservar inputs disjuntos; construir/send concurrentemente con `Promise.allSettled`. Cronómetro monotónico por fase (build/evaluate/sign/submit/observed confirmation). Guardar `run_id`, red, provider, versión/hash, caso secuencial/paralelo, agentes, input refs normales/collateral, tx hashes, `fee`, bytes, ex-units, slot/bloque si disponible, estados y conflictos. Comparar lote paralelo vs secuencial si tiempo. Medir conflicto sobre mismo UTxO mediante dos clientes: API puede bloquear el segundo con lock; para demostrar propiedad ledger, construir dos tx válidas contra el mismo input en DevNet y comprobar que como máximo una consume ese input; no realizarlo en preprod. No exigir que las tres tx entren en el mismo bloque. Aceptación = tres confirmadas con inputs realmente disjuntos y no doble gasto. Reportar n y valores crudos; percentiles solo con muestra suficiente. Limitar test automatizado de benchmark a corrección, no SLA de latencia (varía por red).

Artefactos bajo `docs/evidence/<run-id>/` (JSON/CSV/resumen), sin claves, tokens ni CBOR firmado reutilizable. Guardar SHA y hash del script para reproducibilidad. **DoD:** ejecución limpia en DevNet; preprod positivo con evidencia de al menos tres ramas si se logra disponibilidad; si no, reportar alcance real y no inventar resultados.

## 15. C10 — Infraestructura, setup, despliegue, CI y release

**Responsable:** agente DevOps/release. **Prioridad:** P0. Mantener scaffold y pipeline oficial. `cardano-init` se ejecuta una vez, y se publica repo correcto desde el inicio. Preservar just targets de los componentes generados; integrar nuevas recetas en top-level. No introducir Docker Compose de toda la aplicación si Yaci ya resuelve DevNet y Node corre local; opcional wrapper solo si resulta necesario y reproducible.

### 15.1. Configuración mínima

`.env.example` no contiene secretos ni llaves reales. Usar nombres estándar del scaffold para provider; el siguiente mapa define configuración de aplicación y se adapta a ellos, no duplicar valores de red inconsistentes.

```dotenv
CHAIN_MODE=devnet
# Provider URL/key según variables reales generadas por cardano-init
# En preprod: configurar endpoint/API key de Demeter (demeter.run — Blockfrost API / Ogmios / Kupo / UTxO RPC)
INDEXER_URL=
# Clave del proveedor remoto: reutilizar nombre real del scaffold/SDK (p. ej. BLOCKFROST_PROJECT_ID / DEMETER_API_KEY), no inventar otro
DEPLOYMENT_MANIFEST=./config/devnet.json
API_HOST=127.0.0.1
API_PORT=3001
HELLO_HOST=127.0.0.1
HELLO_PORT=3002
HELLO_PROVIDER_URL=http://127.0.0.1:3002
HELLO_PRICE_LOVELACE=5000000
HELLO_SELLER_ADDRESS=
X402_ENABLED=false
FACILITATOR_URL=
# Completar desde README/config oficial y verificar /supported
CONFIRMATIONS_REQUIRED=1
X402_MAX_TIMEOUT_SECONDS=600
OWNER_TOKEN_FILE=./data/private/owner-token
AGENT_KEY_DIRECTORY=./data/private/agents
SPONSOR_KEY_FILE=./data/private/sponsor.key
DB_PATH=./data/agent-leash.sqlite

```

El valor `FACILITATOR_URL` solo se usa con `X402_ENABLED=true`, G1x aprobado y red compatible (preprod para smoke real); nunca mezclar DevNet con facilitator preprod. Manifest público por red: protocolVersion, scriptHash, policyId, scriptAddress, blueprint hash, network identity, owner/sponsor/seller addresses públicas de demo cuando proceda, cotas aceptadas. Nunca incluir credenciales. Variables `VITE_*` son públicas: solo base URL/config pública. Probar clean startup con credenciales faltantes: error legible y no fallback a mainnet. Las llaves de agentes y sponsor se crean por script local e instrucciones, nunca se reutilizan entre DevNet/preprod. Usar faucet testnet para owner/sponsor; agente que solo firma no necesita fondos propios si sponsor aporta fee/collateral. Vendedor puede recibir sin tener seed en el provider.

### 15.2. Comandos objetivo y pipeline

| Comando | Resultado esperado |
|---|---|
| `just build` | Compila Aiken, blueprint, TS y frontend; mantiene pasos de scaffold |
| `just test` | Aiken, unit/contract/integration tests y E2E DevNet obligatorios; falla si DevNet requerido no corre; no usa preprod |
| `just test-fast` | Aiken + Vitest unit/contract, sin red |
| `just devnet` / receta generada | Arranque/parada/reset Yaci documentado; no resetear sin pedirlo fuera de test |
| `just api` | API local y migraciones |
| `just provider` | Hello provider, si P1 habilitado |
| `just frontend` | Arranque documentado del frontend contra backend/preprod configurado; verificar dependencias y no requerir conocimiento interno |
| `just e2e` | Yaci + flujo real del protocolo; teardown controlado |
| `just ui-test` | Playwright local y fixtures; suite DevNet cuando habilitada |
| `just security`, `just benchmark` | C09 |
| `just smoke-preprod` | Opt-in manual con credenciales y tADA; jamás en PR público |

Alinear nombre real del target DevNet con scaffold. Usar `CARDANO_INIT_REQUIRE_DEVNET=1` si la versión instalada lo soporta (modo estricto documentado en https://input-output-hk.github.io/devx-updates/updates/2026-w32/); asegurar que `just test` no reporte verde por saltar E2E. Registrar outputs Aiken/TS, JUnit o JSON, y publicar artefactos de CI sin secretos. CI: checkout, instalación versions pin, npm ci, build, tests fast, levantar DevNet efímera, E2E y Playwright headless, teardown. Timeouts explícitos y fail-closed; guardar logs en fallo. Opcionales P1 deshabilitados con flags y N/A explícito en manifest; si se anuncian en README/pitch deben pasar suite correspondiente. Nunca marcar skip P0 como success. Si el runner no admite Yaci, proporcionar prueba local reproducible y corregir CI; no afirmar que E2E pasó allí.

### 15.3. Preprod y release

- Validar disponibilidad temprano de proveedor Demeter (`preprod`, verificando activación del plan Flexible patrocinado por el hackathon) y faucet. Generar blueprint reproducible y comparar hash con manifiesto. Crear primera raíz real, demostrar Pay, Delegate, Close y operación de concurrencia. Documentar policy ID y script address, tx de creación y burn; no anunciar reference script desplegado si solo se usan witnesses inline.
- Owner wallet compatible y red correctas, sponsor con UTxOs separados; no usar mainnet. README incluye cómo financiar, configurar provider, levantar frontend y MCP opcional, ejecutar pruebas y demo; incluye equipo, atribución ContractsLibrary y template x402, limitaciones y evidencias.
- Verificar commit inicial, repo público, formulario inicial, `just build/test` en checkout limpio, frontend preprod desde un comando, `.env.example`, docs. Confirmar reglas oficiales y entregar SHA final antes de deadline, no confiar en commit local no push. No alterar código tras freeze salvo lo permitido por reglas del evento.

**DoD:** otra persona/agente reproduce build y test con checkout limpio, sin credenciales privadas del desarrollador; preprod requiere solo sus propias credenciales de prueba según README. Checklist oficial y manifest de features actualizados.

---

## 16. Plan de implementación paralela y puertas de integración

### 16.1. Asignaciones y dependencias

Los siguientes son roles de trabajo, no una obligación de disponer de once personas. Un agente coordinador puede asignar varios módulos a un mismo desarrollador. Abrir ramas/worktrees desde el mismo commit de interfaces, usar PRs pequeños y revisar con un agente independiente antes de merge. Ningún agente escribe fuera de sus paths acordados sin coordinación.

| Componente | Rama sugerida | Puede iniciar con | Entrega que desbloquea |
|---|---|---|---|
| C00 Interfaces | `design/interfaces` | Scaffold | Types, schemas, ABI conceptual, fixtures, ports |
| C01 Aiken | `feat/mission-contract` | §4 y scaffold | Blueprint/hash, vectors, validador real |
| C02 Engine | `feat/tx-engine` | Fake ABI y provider scaffold | Build/sign/submit y E2E |
| C03 Storage/Risk | `feat/storage-risk` | Types y fake ChainPort | Registro, reservas, índice y riesgo |
| C04 API | `feat/rest-api` | Ports fake de C02/C03 | REST funcional y auth |
| C05 Gateway | `feat/service-gateway` | Tipos oficiales x402, fake builder | Cliente x402; spike de compatibilidad |
| C06 MCP | `feat/mcp` | Mock HTTP conforme §9 | Cliente/servidor MCP real |
| C07 Frontend | `feat/dashboard` | Fixtures y fake wallet | UI owner y árbol |
| C08 Provider | `feat/hello-provider` | Template/middleware oficial, double de facilitator para tests | Servicio Hello x402 independiente |
| C09 QA/demo | `test/security-demo` | Fixtures C00, Aiken ABI | Tests adversariales, benchmark, guion |
| C10 DevOps | `infra/release` | Scaffold | DevNet, CI, preprod setup, recipes |
| Comercial | Fuera del código crítico | Fuente v2.1 §17 | Entrevistas reales, hipótesis y pitch |

El coordinador integra primero C00 y C10 básico; C01 publica ABI provisional y después hash final; C02 y C01 trabajan juntos sobre la primera tx real. C03–C08 deben usar fixtures/ports temporales con el mismo contrato y eliminar mocks de la ruta de ejecución real en G3/G4. C09 no espera al frontend para probar contratos; empieza diseñando fixtures positivos y negativos. No hacer merge de cambios de ABI incompletos. No construir interfaces distintas para DevNet/preprod: solo provider/config diferentes.

### 16.2. Puertas (criterios para avanzar, no promesas de duración)

| Gate | Ventana de esfuerzo sugerida desde T0 | Requisito de salida | Si falla |
|---|---|---|---|
| G0 — Setup/freeze inicial | 0–3 h | Repo oficial/formulario, scaffold verde, versiones fijadas, ContractsLibrary import, interfaces compartidas, Yaci listo; verificar fondos preprod | Resolver antes de desarrollar extras; preservar primer commit |
| G1 — Vertical slice | 3–12 h | Raíz + Close y Pay en DevNet con validador real; golden vectors, firma owner/sponsor, ABI congelado | No x402 complejo; corregir firma/encoding primero |
| G1x — Comercio | En paralelo: control al inicio; spike de script al pasar G1, máximo 2–3 h de agente | GO/NO-GO x402 con evidencia | Desactivar compra ante NO-GO; no bloquear núcleo |
| G2 — Protocolo | 12–26 h | Delegate multihijo y nieto reales; suite SC adversarial y E2E conservación | Reducir cotas medidas si es necesario, nunca quitar invariantes |
| G3 — Aplicación | 26–40 h | API, storage, UI, riesgo y auth integrados; DevNet tests completos | Mantener CLI/harness y UI mínima; descartar P1 visual |
| G4 — Demo pública | 40–54 h | Preprod operativo, creación/pago/delegación/cierre; benchmark; MCP y hello si P0 estable | Desactivar features no probadas; documentar estado real |
| G5 — Release | 54 h–cierre | Checkout limpio, tests, README, evidencia, pitch, SHA y formulario | Freeze anticipado, corrección de blockers únicamente |

Hay que comenzar el registro y setup inmediatamente; no esperar tres horas para presentar formulario inicial. Reservar una ventana sustancial antes del domingo 13/12 a las 15:00 Argentina para problemas de testnet, CI y entrega. En el momento de la solicitud quedan aproximadamente 70 h de reloj hasta ese cierre según las fechas aportadas; verificar tiempo efectivo y disponibilidad de agentes. Si ya se avanzó en el repo, reubicar T0 según estado real, no reiniciar. La pista comercial realiza 5–10 entrevistas en paralelo según v2.1, con objetivo de piloto; no bloquea tests técnicos y nunca se completan cifras ficticias.

### 16.3. Reglas de integración y Definition of Done por PR

- Cada PR referencia Cxx, Fxx, casos de prueba y decisión ABI si aplica. No se mezclan refactors globales y lógica financiera.
- El autor agrega pruebas positivas/negativas de su módulo; QA independiente prueba el comportamiento real y los límites de integración. Los tests de otro módulo usan fakes solo en unit/contract. Una funcionalidad no está lista por tener UI de fixture.
- `npm ci` y `just build` pasan; tests del módulo sin depender de credenciales preprod; cada cambio en Aiken publica blueprint actualizado. No secrets, no mnemonics, no archivos `.env` reales. Verificar licencias y atribuciones.
- Revisiones cruzadas: C01 ↔ C02 (ABI/tx), C02 ↔ C03 (reservas/confirmación), C03 ↔ C04 (idempotencia), C04 ↔ C06/C07 (API), C05 ↔ C08 (requisitos y payload x402 oficiales), C09 ↔ todos (evidencias). Un coordinador decide conflictos y mantiene un solo backlog.
- Habilitar P1 mediante feature flag solo después de pasar tests asociados. Si x402 no es compatible, deshabilitar compra de servicios y reportar el bloqueo; conservar Pay directo como operación distinta. No activar ReturnToParent por presión de plazo.

## 17. Suite de pruebas automáticas — catálogo de implementación

### 17.1. Estrategia, aislamiento y fixtures

La suite es una especificación para desarrollar, no un reporte de ejecución. Se separan **unitarias**, **contract/interface**, **integración local**, **E2E ledger DevNet**, **seguridad**, **browser** y **smoke preprod opt-in**. Los tests P0 deben ejecutarse en `just test`; P1 solo cuando el feature se habilite y debe reportarse N/A en caso contrario. No depender de LLM, faucet público, facilitator externo ni reloj de red pública para la suite rápida. En CI DevNet nueva con llaves deterministas de test, DB temporal por escenario, puertos configurados, teardown. No correr tests que modifican el mismo ledger/DB en paralelo salvo benchmark explícito. El test e2e usa transacciones reales (no un fake de Aiken). Preprod smoke es separado y manualmente autorizado con tADA. Ningún test usa mainnet ni credenciales de producción.

**Fixtures comunes:** owner O, sponsor S0, agentes A/B/C/D/E, proveedor V, destinatario no autorizado X; todas claves distintas. Dos proveedores permitidos para tests de narrowing; root 100 tADA, cap 10, maxDepth 3, expiry futuro, mayDelegate=true, whitelist [V,V2]. Para fixtures de cap y expiry usar saldo suficiente y transacciones balanceadas, evitar que falle antes por otro motivo. `fixtures/golden` contiene datum raíz e hijo, redeemers, salida de script, nombres de tokens, muestras de CBOR, epoch-slot por red. Reloj controlado para tests off-chain; para Aiken fixture de intervalo finito. Para DevNet expiry usar un plazo corto a partir del tip y esperar un slot confirmado con timeout; no sleeps arbitrarios ni modificación global de reloj. C02 aporta constructor válido de baseline; C09 muta transacción/contexto omitiendo preflight solo en tests. En tests negativos de mint/spend comprobar **ambos propósitos relevantes** cuando corresponda; si un builder se niega a generar datos inválidos, probar directamente el contexto Aiken, y documentar qué capa rechazó cada caso.

Cada test ID identifica un grupo; variantes enumeradas se implementan como casos parametrizados separados. Para caso negativo usar `expect ... fail`/aserción equivalente de Aiken con fixture válido, no considerar una excepción de test setup como rechazo esperado. Registrar caso, seed, inputs, expected/actual y tipo de rechazo. Ejecutar properties con semilla reproducible y al menos 100 muestras válidas por propiedad en CI (ajustar a costo medido, documentar); en revisión profunda 1.000 si el tiempo permite. No usar porcentaje de cobertura como sustituto de pruebas de invariantes.

### 17.2. Smart contracts Aiken (C01 + C09, P0)

Archivo lógico `on-chain/lib/mission/*.test.ak` y `validators` según scaffold. Herramienta `aiken check`, golden vectors y pruebas de integración de §17.6. `SC` comprueba predicado real, no el preflight.

| ID | Operación / caso | Resultado esperado | Fuente v2.1 |
|---|---|---|---|
| SC-01 | Root: seed owner auténtico, firma, datum correcto, +1 token, capital y sponsor correctos | mint acepta | T01 |
| SC-02 | Root: firma ausente/incorrecta; seed inexistente o pertenece a otra key | rechaza | T02 |
| SC-03 | Root: token nombre incorrecto, cantidad 2, mint extra, token en wallet o output sin token | rechaza | T02/10 |
| SC-04 | Root: versión, longitud de IDs, root_id, parent, depth incorrectos; datum ausente/hash/no decodifica | rechaza | T02 |
| SC-05 | Root: owner=agent, agent=sponsor, sponsor=owner, retorno no pertenece owner, sponsor en whitelist | rechaza | T02/09 |
| SC-06 | Root: cap cero/negativo, expiry vencido, maxDepth fuera de [0,4], 17 destinatarios o duplicados | rechaza; whitelist vacía válida con pagos imposibles | T02/21 |
| SC-07 | Root: output script distinto, tokens externos, input ajeno, cambio owner/sponsor errado o saldo no reservado | rechaza | T02/16/21 |
| SC-08 | Pay: importe 5 permitido, cap 10, R=B−P, dato y token intactos, fee sponsor | spend acepta | T03 |
| SC-09 | Pay: importe igual al cap; importe 1 lovelace en contexto de script válido | predicado acepta si saldo y salida correctos; ledger min-UTxO se prueba aparte | T03/04 |
| SC-10 | Pay: cap excedido (cap+1), monto 0/negativo, saldo insuficiente o R no positivo | rechaza | T04 |
| SC-11 | Pay: destinatario no permitido, whitelist vacía, dirección misma payment key pero stake diferente no autorizada | rechaza | T05 |
| SC-12 | Pay: output señuelo a autorizado y segundo output no permitido; dos salidas de pago; importe del output no coincide | rechaza | T05 |
| SC-13 | Pay: cambio falso al sponsor, extra output a owner/atacante, fee tomado del vault | rechaza | T05/16 |
| SC-14 | Pay: firma agente ausente, owner solamente, hijo/otro agente; sponsor requerido ausente | rechaza | T06 |
| SC-15 | Pay: altera cualquiera de los campos de datum continuación, mueve token, pierde token, 2 continuaciones | rechaza | T10/12 |
| SC-16 | Pay: mint/burn no permitido, activos externos, input de otro protocolo, dos inputs del script | rechaza | T12/16/21 |
| SC-17 | Pay y Delegate: límites finitos correctos, upper=expiry según semántica acordada | acepta solo intervalo enteramente válido | T13 |
| SC-18 | Pay y Delegate: upper posterior, intervalo sin límite inferior/superior, transacción posterior a expiry | rechaza | T13 |
| SC-19 | Delegate: 1 hijo con reserva exacta y política igual/reducida | mint y spend aceptan | T07 |
| SC-20 | Delegate: 2–4 hijos, B=R+sum, outputs en distinto orden válido si clasificación inequívoca | acepta ambos handlers | T07 |
| SC-21 | Delegate: monto total>B, capital auxiliar intenta inflar hijos, R incorrecto o hijo no positivo | rechaza ambos | T08 |
| SC-22 | Delegate: cero hijos, 5 hijos (o límite final+1), child_count no coincide | rechaza | T07/10/21 |
| SC-23 | Delegate: hijo amplía cap, expiry, whitelist, mayDelegate, depth o maxDepth | cada variante rechaza | T09/11 |
| SC-24 | Delegate: cambia owner, retorno, sponsor, asset, root, parent o version; agente=owner/sponsor | cada variante rechaza | T09 |
| SC-25 | Delegate: hijo expirado al crear; lista duplicada; destinatario no heredado; cap=0 | rechaza | T09/13/21 |
| SC-26 | Delegate: padre no permite delegar, firma no válida, depth máximo alcanzado | rechaza | T06/11 |
| SC-27 | Delegate: nieto y nivel máximo válido; intento nivel siguiente | acepta límite; rechaza exceso | T11 |
| SC-28 | Delegate: token hijo falso, ordinal fuera de rango, token repetido, cantidad distinta, token extra, output no-auth | rechaza | T10 |
| SC-29 | Delegate: continuación padre alterada, token padre acuñado/quemado, falta continuación, mint redeemer no coincide | rechaza | T10/12 |
| SC-30 | Delegate: dos padres en una tx comparten salida; fake token en input script alterno | rechaza, no double satisfaction | T12 |
| SC-31 | Close: owner y sponsor, retorno exacto, burn único, antes/después expiry | acepta | T14 |
| SC-32 | Close: firma agente/otro owner/ausente, destino distinto, retorno parcial, fee extraído de B | rechaza | T15/16 |
| SC-33 | Close: burn ausente, burn sin input, burn token diferente, mint extra, continuación/token fuera de script | rechaza | T15 |
| SC-34 | Cierre del padre con hijos existentes | close del padre válido; no depende de presencia de hijos | T20 |
| SC-35 | Mint/spend: handler inesperado, datum malformado, token/datum incongruentes, propósito no admitido | falla cerrado | T10/21 |
| SC-36 | Efectos ajenos: withdrawals/certificates/donations/mint ajeno/inputs externos según campos visibles V3 | rechaza los efectos prohibidos; registrar límites de visibilidad | T16 |
| SC-37 | Cotas máximas: 4 hijos, 16 whitelist, profundidad 4, tamaño de datum | ex-units y tamaño medidos, dentro de límites fijados o reducir cotas con ADR | T11/21 |
| SC-38 | Módulo de autorización reutilizado de ContractsLibrary | firma correcta acepta; ausente/equivocada rechaza; import real verificada | MVP-01 |

### 17.3. Properties y modelo financiero

| ID | Generador / propiedad | Aserción |
|---|---|---|
| PROP-01 | B y particiones aleatorias de 1..N hijos con continuación válida | suma exacta y token único por misión; mutar +1 lovelace en hijo sin ajuste debe fallar |
| PROP-02 | Árbol aleatorio de profundidad acotada, pagos y cierres válidos | `capital inicial = pagos acumulados + retornos owner + reservas vivas`, fees externos separados |
| PROP-03 | Políticas hijo subconjunto de padre | ninguna secuencia de delegaciones amplía cap, plazo, destinatarios, owner o depth permitido |
| PROP-04 | Mutación de un campo de política o token | falla si viola invariant; no asumir que todas las mutaciones válidas son rechazadas |
| PROP-05 | Semillas/ref y ordinales distintos, raíz vs hijo | nombres deterministas de 32 bytes y sin colisiones en conjunto de muestras; no prueba criptográfica absoluta |
| PROP-06 | Permutar outputs/inputs donde orden no tiene significado de negocio | misma decisión de política; índices de redeemer reales se recalculan según ledger |
| PROP-07 | Secuencia de estados y expiraciones | sin refill ni reapertura; cierre individual no altera hijos; autoridad temporal no se amplía |

PROP-02 puede combinar un modelo puro TypeScript que genera secuencias y tests de predicados Aiken; validar una muestra representativa de secuencias con tx reales en DevNet. Modelo puro no reemplaza pruebas del script.

### 17.4. Transaction Engine, codecs, persistencia y riesgo (Vitest)

| ID | Componente / caso | Aserción |
|---|---|---|
| TX-01 | Shared money schemas: decimales, exponentes, negativo, overflow, NaN, espacios, BigInt | rechazar inválidos; conversión 5 tADA = `5000000`, sin precisión perdida |
| TX-02 | Golden ABI: raíz/hijo, None/Some, Bool, Address, spend/mint redeemers | round-trip y CBOR compatible con blueprint; hash común mint/spend |
| TX-03 | Identidades raíz/hijo y ordinal | hash coincide con Aiken vector, cambia con ref/ordinal; sin hash de texto improvisado |
| TX-04 | DevNet/preprod config y slots | network identity correcta, mainnet/preview/config cruzada rechazada; conversión expiry conservadora |
| TX-05 | Discovery: output sin token, token de otra policy, datum incongruente, extra asset | no considerar misión; detectar duplicado auténtico y bloquear |
| TX-06 | Selección de inputs | solo misión/owner/sponsor permitidos; collateral distinto y nunca vault; UTxOs ADA disponibles |
| TX-07 | Builder Pay/Delegate/Close | outputs exactos, cambios/fees sponsor, mint exacto; min-UTxO dinámico en todas las salidas |
| TX-08 | Balance insuficiente o min-UTxO de continuación/hijo/pago | rechazo previo legible; no construir tx inviable |
| TX-09 | Intervalo expiry y TTL de requisitos x402 | cota superior no supera ninguna restricción; vencido rechaza |
| TX-10 | Firmante | agente correcto + sponsor, owner ausente en gastos; no exponer llave ni firma arbitraria |
| TX-11 | Owner witness | aceptar testigos válidos para body guardado; rechazar firma ajena, CBOR/body modificado o sesión vencida |
| TX-12 | Fee/collateral bounds y outputs inesperados | signer/builder rechaza configuración excesiva o tx alterada; distinguir del script |
| TX-13 | Evaluation error / provider timeout | clasificar SCRIPT_REJECTED vs error de dependencia vs LEDGER_REJECTED; sin falso confirmado |
| TX-14 | Submit devuelve otro hash, tx fase-2 inválida, tx no indexada | no CONFIRMED; conservar estado coherente |
| TX-15 | Build final y firmas | hash del body inmutable y signed tx incluye witnesses y ex-units correctos |
| DB-01 | Migración SQLite en DB vacía y restart | esquema reproducible, datos conservados, sin duplicar migraciones |
| DB-02 | Idempotencia mismo principal/id/request | devuelve misma Operation, una construcción/envío |
| DB-03 | Mismo ID con request distinto / diferentes principales | 409 para mismatch; scope por identidad; no fuga entre agentes |
| DB-04 | Dos requests iguales concurrentes | unique constraint, una sola operación creada |
| DB-05 | Dos operaciones sobre misma misión | una reserva; otra `UTXO_BUSY`; no doble submit |
| DB-06 | Tres operaciones disjuntas | reservas distintas, no lock global en espera de red |
| DB-07 | Caída entre SIGNED y SUBMITTED | reinicio conserva hash/bytes, consulta cadena, no tx nueva |
| DB-08 | Timeout después de submit o settle | UNKNOWN; reconsulta; no liberar refs ni iniciar nuevo pago sin evidencia |
| DB-09 | Confirmación, fallo definitivo, expiración comprobada | liberar reservas conforme transición; estado terminal no vuelve a CREATED |
| DB-10 | Reorg/consulta ambigua | marcar incierto y reconciliar hash; no recompra automática |
| DB-11 | Pago confirmado y servicio fallido | pago sigue CONFIRMED, servicio FAILED/PENDING; no duplicar importe |
| DB-12 | Índice padre cerrado con hijo activo / UTxO no visible | snapshot padre, hijo activo; desaparición sin burn => UNKNOWN |
| RISK-01 | Una key, una misión 150/tesorería observada 10.000 | exposición 150, 1,5% solo con cobertura completa |
| RISK-02 | Una key con varias misiones / padre e hijos | suma UTxOs actuales distintos, no presupuestos históricos |
| RISK-03 | Dos keys con conjunto solapado | unión de refs sin duplicados; no incluir hijo de otra key por parentesco |
| RISK-04 | Expirados, datos inciertos, cobertura parcial, ausencia de denominador | flags/timestamp, cota conservadora; no porcentaje inventado |
| RISK-05 | Sponsor fees/collateral y spendable estimado | exposición sponsor separada; saldo reservado vs mínimo correcto |
| RISK-06 | Assets no soportados/varias redes | no sumar valores incompatibles; filtrar policy/red configurada |

### 17.5. Contratos REST, MCP, gateway y proveedor (Vitest + HTTP real local)

REST usa `supertest` o fetch contra Express local, DB temporal y puertos inyectados para aislar la lógica; E2E posterior reemplaza fake. No agregar ambos frameworks de test si uno basta. MCP utiliza cliente stdio real, no invocación directa de handler solamente. Provider arranca separado; usar middleware real y double de la interfaz oficial del facilitador en tests aislados, y facilitador oficial real en E2E cuando la red sea compatible.

| ID | Caso | Aserción |
|---|---|---|
| API-01 | Health/manifest y config sin provider | health correcto o error concreto; no secretos |
| API-02 | Token owner/agente correcto, ausente, revocado o equivocado | permisos acordes; no autorizar por `agentId` del JSON |
| API-03 | Agente consulta propia misión y ajena; historial de operaciones | solo vistas autorizadas, no información privada o CBOR |
| API-04 | Owner lista misiones/agentes/risk y prepara raíz | schema correcto, owner no firma automáticamente |
| API-05 | Owner prepara cierre y submit válido | body almacenado, witness correcto, mismo op |
| API-06 | Agente llama prepare/submit/close o intenta actuar como owner | 403, cero construcción de gasto owner |
| API-07 | Pay válido, monto/destino/expiry inválidos | 202 válido, 422 o estado REJECTED con código correcto, cero submit inválido |
| API-08 | Delegate válido; hijo amplía política; child_count fuera de límites | schema y preflight coherentes, cero submit inválido |
| API-09 | JSON extra, monto número en vez de string, UUID inválido, path inválido | 400, ninguna mutación |
| API-10 | Prepare repetido, submit repetido, idempotency conflict | mismo hash/body; una tx; 409 mismatch |
| API-11 | Provider unavailable, stale UTxO, timeout | status y retryable correctos; no duplicar |
| API-12 | Response schema y logs | Zod contracts, errores consistentes, sin mnemonic/authorization/CBOR privado |
| API-13 | Red incorrecta, CORS no permitido, payload demasiado grande | bloquea operación; servicio permanece local |
| API-14 | Purchase feature desactivado/activado | no anuncia compra x402 no disponible; respuesta coherente |
| MCP-01 | `initialize`, `listTools`, cierre stdio | handshake real; tools exactas; stdout limpio |
| MCP-02 | `get_missions`, `get_mission`, `get_operation` | mapeo de payload y estado de REST; identidad de sesión |
| MCP-03 | `pay` y `delegate_budget` válidos | REST recibe mismo operationId y schemas; prueba DevNet en E2E |
| MCP-04 | Argumento inválido, otro agente, misión ajena, admin inexistente | falla sin firma/llamada monetaria; no tool de owner |
| MCP-05 | Retry mismo operationId, timeout, 409 | devuelve estado/error, no genera nuevo ID ni pago |
| MCP-06 | `purchase_service` y resultado | costo, tx, estado y mensaje coherentes; feature flag respetado |
| MCP-07 | Dos procesos con tokens distintos | identidades independientes; no fuga de token en logs/salida |
| GW-01 | GET hello sin pago; requisitos x402 v2 | decode oficial PAYMENT-REQUIRED; acepta exact, red, asset, importe, payTo, timeout |
| GW-02 | Requisitos superan maxAmount, cap o saldo | rechaza antes de construir, sin firma ni pago |
| GW-03 | Red, activo, destino o requisito incompatible; URL alterada | rechaza antes de construir; no modifica requisitos |
| GW-04 | serviceId no registrado, URL/redirect no permitido, respuesta excesiva | bloquea solicitud; no SSRF |
| GW-05 | Compra x402 válida | C02 firma Pay desde vault; SDK genera payload; no submit C02; resultado tras liquidación |
| GW-06 | Timeout antes de enviar o tras settle | estado coherente; reconciliar mismo hash, no nuevo pago |
| GW-07 | Pago confirmado y contenido perdido | recuperación permitida por estándar con mismo payload o servicio pendiente/fallido; no nuevo gasto |
| GW-08 | Idempotency key repetida/payload distinto | mismo resultado o 409; nunca otro cargo |
| GW-09 | Compra deshabilitada o G1x NO-GO | X402_UNAVAILABLE; sin intento de compra ni sustituto de pago |
| GW-10 | Payload Cardano exact | CBOR Base64, nonce de input válido, requisitos aceptados, un único submitter; headers del SDK |
| GW-11 | Facilitador rechaza, settlement_pending o HTTP 200 sin confirmación válida | no marcar CONFIRMED; conservar payload/hash sin reconstruir |
| PV-01 | GET hello sin PAYMENT-SIGNATURE | HTTP 402 con PAYMENT-REQUIRED v2 válido, no libera contenido |
| PV-02 | Middleware y ruta de recurso | mismo GET y requisitos estándar; JSON Hello solo si settlement válido |
| PV-03 | Pago real confirmado por facilitador oficial | 200 + PAYMENT-RESPONSE y contenido; evidencia cadena |
| PV-04 | Tx inexistente, pendiente, fase 2 inválida o red incorrecta | no entrega antes de umbral; respuesta estándar |
| PV-05 | Beneficiario/asset incorrectos o monto inferior al requisito | verificación oficial rechaza; no entrega |
| PV-06 | Payload/nonce inválido, firma ausente o accepted incompatible | rechazo según SDK/facilitador; no modificar esquema |
| PV-07 | TTL vencido y no inclusión | fallo terminal según estándar; confirmar pending solo con evidencia auténtica |
| PV-08 | Retry concurrente del mismo payload | comprobar no segundo cargo; mismo hash; no garantizar recuperación de contenido si versión no la soporta |
| PV-09 | Replay de input gastado o nonce que no es input | rechaza nuevo settlement; distinguir retry del mismo tx ya aceptado |
| PV-10 | Facilitador indisponible | fallo/pending según middleware; no liberar servicio como pago confirmado |
| PV-11 | Restart del proveedor y retry idéntico | usar estado/reconciliación oficial del facilitador; no nuevo pago; documentar si no recupera contenido |
| PV-12 | Control con wallet y prueba desde vault | verificar G1x, fase 1/2, nonce, firmas y collateral; solo prueba de vault habilita F13 |

### 17.6. Pruebas end-to-end con Yaci DevNet (ledger real)

Estas pruebas son la condición de integración; `just test` debe incluirlas. Mantener secuencia conocida y datos de red controlados. Verificar saldos y tokens consultando la cadena, no solo respuesta del backend. Reusar fixtures de claves de DevNet y scripts reales compilados; no depender de API externa. En tests de x402 con facilitator local oficial, si no es compatible con DevNet, usar test de contrato de payload en CI y smoke preprod opt-in; no anunciar E2E estándar local si no existe.

| ID | Flujo | Aserciones concretas |
|---|---|---|
| E2E-01 | Setup + CreateRoot via engine/API con signer de fixture | tx confirmada, policy hash, +1 token, datum íntegro, B exacto, owner/sponsor neto esperado |
| E2E-02 | Pay desde raíz | proveedor saldo aumenta P; R=B−P; misma identidad y datum; sponsor paga fee |
| E2E-03 | Delegate multihijo en una tx | outputs padre/hijos, tokens únicos, suma exacta, relaciones y políticas verificadas |
| E2E-04 | Nieto y límite de profundidad | nuevo hijo auténtico; exceso rechazado por script/evaluación real |
| E2E-05 | Pay de hijo sin owner | solo agente/sponsor firman; fondos de root/otras ramas no cambian |
| E2E-06 | Close antes y después de expiry | owner recupera B íntegro, burn, sin continuación; agente no puede cerrar |
| E2E-07 | Cerrar padre con descendientes activos | hijo permanece operable si sigue vigente, cierre independiente posterior |
| E2E-08 | Validez temporal | una misión vencida no puede Pay/Delegate; no auto-retorno; owner puede cerrar |
| E2E-09 | Tres pagos concurrentes | refs disjuntos incluyendo fee/collateral; tres tx confirmadas, saldos correctos, cero doble consumo |
| E2E-10 | Dos tx válidas del mismo input (directo al ledger DevNet) | como máximo una inclusión válida; API lock/reconciliación por separado |
| E2E-11 | Script eval malicioso: destino, cap, hijo amplía, mint/continuación falsificada | falla evaluación del script real con transacciones balanceadas; no basta rechazo del preflight |
| E2E-12 | Min-UTxO/collateral/fee y red | ledger/builder rechaza casos inviables; sponsor y fondos misión protegidos conforme límites visibles |
| E2E-13 | Operación caída/timeout simulado entre submit y confirmación real | restart consulta hash, no segundo gasto, balance final correcto |
| E2E-14 | Snapshot índice/risk desde cadena | árbol y exposición por key coinciden con UTxOs reales, padre histórico no contado |
| E2E-15 | MCP cliente real (P1) | consulta, delega y paga por stdio → API → ledger; firma agente correcto |
| E2E-16 | Compra Hello x402 (P1, facilitador oficial compatible; si no, PP-06) | 402 → PAYMENT-SIGNATURE → verify/settle → 200 + PAYMENT-RESPONSE; vendedor aumenta P, misión disminuye P |
| E2E-17 | Compra x402 prohibida por política (P1) | no firma/settlement; intento adversarial se verifica en script real por E2E-11; no pago sustituto |
| E2E-18 | Retry de compra x402 tras pérdida de respuesta (P1; facilitador compatible o PP-06) | mismo payload/hash; una transferencia; recuperación segura o servicio pendiente/fallido |
| E2E-19 | Secuencia de demo completa | 100=pagos+retornos+reservas actuales; token burn y logs reproducibles |

**Prueba crítica:** construir una tx maliciosa que se balancee, tenga firmas/collateral adecuados y se rechace específicamente por la whitelist o el cap; demostrar que la validación financiera está en Aiken. Los unit tests SC y `evaluate` son evidencia, pero no afirmar que una tx rechazada fue incluida on-chain. No publicar CBOR firmado reutilizable. La evaluación del nodo puede fallar por fase 1; clasificar correctamente. Las pruebas de doble gasto solo se hacen en la cadena local de test.

### 17.7. Frontend Playwright y smoke pública

| ID | Caso | Aserción |
|---|---|---|
| UI-01 | Arranque, health y wallet ausente | carga, error claro, no secret en bundle |
| UI-02 | Conectar fake CIP-30, red/config incorrecta | owner correcto; bloqueo si mismatch |
| UI-03 | Form de raíz, validación de montos/expiry/cap | request correcto en lovelace, errores no envían |
| UI-04 | Prepare, firma parcial aceptada/rechazada | submit solo con testigo; rechazo no mueve fondos |
| UI-05 | Poll de tx pending/confirmed/UNKNOWN | no falso éxito, hash y mensajes correctos, no nuevo pago |
| UI-06 | Árbol raíz/hijos/nietos, padre cerrado, expiry | relaciones/saldos reales; advertencia sin retorno automático |
| UI-07 | Close owner y refresh | muestra burn/retorno luego de confirmación, no oculta hijos |
| UI-08 | Risk Exposure y cobertura parcial | cantidad, porcentaje solo si soportado, fecha y supuestos |
| UI-09 | Historial de servicio (P1) | pago confirmado/service failed diferenciados, modo x402 visible |
| UI-10 | Playground/benchmark visual (P1) | datos del harness/evidencia etiquetados; fixture dice SIMULACIÓN |
| UI-11 | API offline, recarga, navegación y polling | errores legibles, no fugas ni llamadas repetidas de mutación |
| UI-12 | Browser + API real en DevNet | root/close con test signer y árbol actualizado; no fake ledger |

| ID | Smoke preprod (opt-in, no CI por defecto) | Evidencia requerida |
|---|---|---|
| PP-01 | Crear raíz mediante wallet CIP-30 real | tx hash, script addr/policy, datum y saldo |
| PP-02 | Delegate múltiple y nieto, luego Pay | hashes y UTxOs reales, restricciones heredadas |
| PP-03 | Tres ramas concurrentes | refs disjuntos, hashes, estados y métricas observadas |
| PP-04 | Cierre owner real | burn y retorno, hijos independientes |
| PP-05 | MCP si habilitado | tool calls de consulta, delegación y Pay directo con identidad propia |
| PP-06 | x402 estándar (solo G1x GO) | requirements, signed payload redactado, verify/settle y tx confirmada desde vault |
| PP-07 | Reproducibilidad de README/config | frontend sobre preprod por comando documentado, credenciales externas |

Preprod: no tests de transacciones deliberadamente inválidas; negativos se prueban con Aiken/DevNet/evaluación. PP-01/04 con wallet de usuario requieren intervención humana, por lo que no son completamente automatizables en CI; `smoke-preprod` automatiza consultas y aserciones tras firma. Un LLM real y su host también se validan manualmente, no se requiere inferencia automática para cada commit. Las pruebas automáticas de MCP usan cliente determinístico real. Registrar lo que se pudo ejecutar y por qué un caso depende de firma, fondos o red.

### 17.8. Trazabilidad de requisitos, cobertura y gate de release

| Funcionalidad | Suites mínimas que la cubren |
|---|---|
| F01 CreateRoot | SC-01..07, TX-02/03/11, API-04, E2E-01, UI-03/04, PP-01 |
| F02 Consultas y árbol | TX-05, DB-12, API-03, RISK-02, E2E-14, UI-06 |
| F03 Pay | SC-08..18, TX-06..15, API-07, E2E-02/05, PP-02 |
| F04 Delegate | SC-19..30, PROP-01..07, API-08, E2E-03/04 |
| F05 Close | SC-31..34, TX-11, API-05/06, E2E-06/07, UI-07, PP-04 |
| F06 Seguridad | SC-02..07/10..18/21..30/32..38, PROP, E2E-11/12, `just security` |
| F07 Concurrencia | DB-04..06, E2E-09/10, `just benchmark`, PP-03 |
| F08 Exposición | RISK-01..06, E2E-14, UI-08 |
| F09 Frontend/preprod | UI-01..12 (P1 condicional), PP-01..04/07 |
| F10 Runtime financiero | TX-13..15, DB-01..12, API-10..12, E2E-13 |
| F11 Entrega | SC-38, clean checkout `just build/test`, PP-07, checklist §18 |
| F12 MCP | MCP-01..07, E2E-15, PP-05 |
| F13 Hello provider | GW-01..11, PV-01..12, E2E-16..18, PP-06 (x402 exclusivamente) |
| F14 Agente LLM | MCP tests determinísticos + smoke manual host/recibo real |
| F15 Dashboard ampliado | UI-09/10, benchmark de 5 ramas opcional, evidencia correspondiente |

Mapeo al plan original: T01→SC-01/E2E-01; T02→SC-02..07; T03→SC-08/09/E2E-02; T04→SC-10/TX-08; T05→SC-11..13; T06→SC-14/26; T07→SC-19/20/E2E-03; T08→SC-21; T09→SC-23..25; T10→SC-03/15/28/29/35; T11→SC-26/27/37; T12→SC-16/30; T13→SC-17/18/E2E-08; T14→SC-31/E2E-06; T15→SC-32/33; T16→SC-13/36/TX-12/E2E-12; T17→DB-06/E2E-09; T18→DB-05/E2E-10; T19→DB-02..11/E2E-13/18; T20→SC-34/E2E-07; T21→SC-06/07/16/22/37; T22→RISK-01..06; T23→E2E-11 y harness; T24–25→N/A por ReturnToParent fuera del diseño, no omitir silenciosamente ni considerar aprobados.

**Salida de pruebas:** producir reporte JSON/JUnit con `test_id`, prioridad, suite, feature flag, resultado `PASS|FAIL|SKIP|N/A`, duración, seed, script hash/commit, causa y evidenceRef. Los N/A solo se permiten para features no ofrecidas y declaradas fuera de alcance. Si un test P0 falla, no hay release candidato hasta resolverlo o documentar una limitación que no contradiga las reglas ni garantías principales; fallos de conservación, autorización, identidad o destinatario son bloqueantes absolutos. P1 ofrecido exige todas sus pruebas correspondientes; cuando el facilitador oficial no soporte DevNet, el smoke preprod PP-06 es obligatorio como evidencia E2E de x402, con E2E-16/18 locales marcados N/A justificado y aserciones equivalentes en preprod. Los tests de middleware con doubles no equivalen a esa evidencia. No inflar métricas con tests skip; separar resultado de CI, DevNet, preprod y manual. `just test` devuelve código distinto de cero si un test P0 falla o DevNet requerido no se ejecuta. La validación comercial es evidencia externa y no puede ser reemplazada por una suite automática.

## 18. Checklist final de aceptación y demo

- [ ] Repo público nuevo, primero `cardano-init`, URL registrada, formulario inicial enviado.
- [ ] Toolchain fijada, ContractsLibrary utilizada realmente y atribuida.
- [ ] Cuatro transiciones Aiken reales en Yaci y preprod; política y script hash publicados.
- [ ] Delegación múltiple atómica y al menos raíz/hijo/nieto.
- [ ] Capital segregado, conservación comprobada, cap, whitelist, expiry, firmas y mint/burn; adversarial tests sin bypass de script.
- [ ] Tres ramas en benchmark, control de conflicto en mismo UTxO; informe con hashes y costos medidos.
- [ ] Dashboard con owner wallet, árbol, saldos, riesgo y cierre; no datos ficticios ni auto-retorno.
- [ ] API local y SQLite con idempotencia, reconciliación y separación de claves; secretos fuera del repo.
- [ ] Si se ofrece MCP: stdio real, tool calls, pago y delegación confirmados.
- [ ] Si se ofrece compra: proveedor x402 oficial independiente, pago desde vault, respuesta estándar y resultado; nunca un protocolo alternativo.
- [ ] Si se ofrece x402: G1x GO, PP-06, sin gasto de hot wallet como sustituto ni fallback tras pago incierto.
- [ ] `just build` y `just test` desde checkout limpio, E2E DevNet incluida, pruebas P0 sin skips.
- [ ] `just frontend` operativo contra preprod, `.env.example`, claves de provider externas, direcciones/policy IDs/tx hashes en README.
- [ ] Evidencia comercial real: entrevistas, alcance de piloto/interés si disponible; ningún cliente/ingreso inventado.
- [ ] Freeze, revisión independiente, SHA final publicado, formulario de entrega y pitch PDF según reglas vigentes.

**Historia recomendada:** owner crea sobre de 100 tADA; coordinador divide y un hijo redelega; tres clientes pagan; dashboard muestra capital reservado y cota de exposición; se demuestra evaluación negativa de script malicioso; owner cierra una misión; si el gateway funciona, un agente MCP consume Hello y recibe el resultado. Mantener la demo técnica reproducible sin LLM ni facilitador externo para contingencia; mostrar solo capacidades efectivamente verificadas. El valor no es el Hello World, sino que el servicio recibe un pago autorizado desde un presupuesto aislado y el agente no puede cambiar sus restricciones.

## 19. Referencias técnicas verificadas y decisiones abiertas

Fuente primaria: `Agent-Leash_v2.md` v2.1 (adjunto de esta conversación, §5–10, §13–16 y §19). No se cambió su archivo; la decisión posterior del usuario de usar únicamente x402 prevalece sobre cualquier sugerencia de protocolo alternativo en la fuente funcional. Las siguientes referencias se consultaron el 10/12/2026 para seleccionar herramientas e identificar contratos de integración; no se ejecutó código, no se descargaron dependencias ni se probaron versiones compatibles en el entorno real del hackathon.

| Tema | Referencia |
|---|---|
| Reglas oficiales | https://alwaystrue.io/terms-hackathon — referencia de la fuente adjunta; volver a verificar al entregar |
| Scaffold y quick start | https://input-output-hk.github.io/cardano-init/user-guide/quick-start.html |
| Estructura y tareas generadas | https://input-output-hk.github.io/cardano-init/user-guide/generated-project.html |
| ContractsLibrary y módulos | https://github.com/input-output-hk/contracts-library ; https://github.com/input-output-hk/contracts-library-aiken |
| Aiken handlers multipropósito | https://aiken-lang.org/language-tour/validators ; https://aiken-lang.org/faq |
| Aiken patrones de validación | https://aiken-lang.org/fundamentals/common-design-patterns |
| Mesh builder | https://developers.cardano.org/docs/developers/curriculum/start-building/transaction-building/ |
| Mesh firmas / wallet | https://meshjs.dev/apis/txbuilder/signing ; https://meshjs.dev/apis/wallets/browserwallet |
| MCP SDK v1 | https://ts.sdk.modelcontextprotocol.io/ ; https://ts.sdk.modelcontextprotocol.io/server |
| Cardano x402 | https://developers.cardano.org/x402/ |
| Template oficial Hello/API | https://developers.cardano.org/templates/x402-express/ |
| Especificación exact Cardano | https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_cardano.md |
| Facilitator y verificación | https://github.com/cardano-foundation/cardano-x402-facilitator ; https://github.com/cardano-foundation/cardano-x402-facilitator/blob/main/docs/verification.md |
| Demeter (IaaS `preprod`) | https://demeter.run/docs ; https://console.demeter.run/ ; https://demeter.run/pricing |

**Decisiones a validar temprano sin ampliar el producto:** (1) versiones concretas y paths generados por el repo real; (2) firma exacta del módulo de autorización ContractsLibrary y compatibilidad de stdlib; (3) encoding CIP-57 y nombres de tokens en golden vectors; (4) owner wallet CIP-30 + sponsor en preprod; (5) activación del beneficio de Demeter para el hackathon (plan Flexible gratuito), compatibilidad del endpoint elegido (Blockfrost API / Ogmios / Kupo / UTxO RPC) con MeshJS, disponibilidad de faucet y consulta de inclusión canónica; (6) aceptación de input script por facilitator x402. Los cuatro primeros se resuelven en G0/G1. El quinto debe funcionar para las pruebas públicas. El sexto es obligatorio para ofrecer compra x402, aunque no bloquea el núcleo P0; ante NO-GO se desactiva esa funcionalidad. Cotas y precios de demo se ajustan tras medir parámetros. No afirmar que la compatibilidad, rendimiento o seguridad están verificados solo por estar especificados aquí.

**Resumen de alcance aprobado por fuente vs. propuesta de implementación:** P0 se mantiene según v2.1, más controles operativos necesarios para ejecución. P1 MCP y consumo de Hello se priorizan por el pedido del usuario, pero no se convierten en requisito oficial del hackathon. Se propone posponer ReturnToParent y multi-activo para asegurar un solo input de misión por transición. El diseño mantiene un backend monolítico modular, un proveedor independiente y MCP stdio. No hay decisiones sobre mainnet, custodia productiva, comercialización o auditoría certificada. Las decisiones propuestas no requieren añadir complejidad al MVP; si el equipo prefiere Fastify u otro framework ya instalado, cambiarlo en G0 preservando interfaces, nunca a mitad de la integración.


### 19.1. Registro de revisión de estándares (10/12/2026)

| Área | Fuente primaria y resultado | Pendiente de ejecución |
|---|---|---|
| x402 | [Especificación v2](https://github.com/x402-foundation/x402/blob/main/specs/x402-specification-v2.md), [exact Cardano](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_cardano.md), [demo oficial](https://github.com/cardano-foundation/x402-cardano-demo): se elimina íntegramente el protocolo alternativo, cabeceras/cotizaciones propietarias, metadata no registrada y DB propia de comprobantes. | G1x con UTxO de misión y SDK/facilitador reales. |
| Facilitador | [Reglas de verificación](https://github.com/cardano-foundation/cardano-x402-facilitator/blob/main/docs/verification.md): nonce de input y firmas; ejecución de scripts/collateral exige `Phase1Validator` adicional en la implementación documentada. | Confirmar configuración efectiva y validación completa; NO-GO si no está disponible. |
| Wallet / ABI | [CIP-30](https://cips.cardano.org/cip/CIP-30), [CIP-57](https://cips.cardano.org/cip/CIP-57), [Mesh Browser Wallet](https://meshjs.dev/apis/wallets/browserwallet). | Golden vectors y firma parcial con wallet real. |
| MCP | [SDK TS v1, server](https://ts.sdk.modelcontextprotocol.io/server): transporte stdio y paquete oficial; nombres de tools son lógica de dominio propia. | Pinning, cliente real, negociación y tools schema. |
| Scaffold | [Quick start](https://input-output-hk.github.io/cardano-init/user-guide/quick-start.html) y [proyecto generado](https://input-output-hk.github.io/cardano-init/user-guide/generated-project.html). | Verificar repo real, recetas y toolchain; no regenerar primer commit. |
| ContractsLibrary | [Repositorio oficial](https://github.com/input-output-hk/contracts-library): reutilizar un módulo publicado que corresponda al caso de autorización; no presumir API o seguridad de una versión no compilada. | Import real y pruebas de firmas. |
| Convenciones internas | [RFC 9562](https://www.rfc-editor.org/rfc/rfc9562) UUID, [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785) JCS, [RFC 6750](https://www.rfc-editor.org/rfc/rfc6750) sintaxis bearer; no inventar formato criptográfico. | Usar librerías existentes y probar. |

**Conclusión de auditoría:** revisión documental del diseño completo, no auditoría de implementación. Se retira el mecanismo de compra propietario, se simplifica el proveedor y se ajustan interfaces, configuración, persistencia, roadmap, pruebas y checklist. Se conservan los contratos y garantías originales del MVP. Las interfaces internas (REST de dominio, tipos de misión, token de estado, política Aiken) son propuestas necesarias para Agent-Leash, no estándares publicados ni APIs disponibles. El stack, versiones y compatibilidad de dependencias requieren G0; el único bloqueo de interoperabilidad detectado de especial impacto es el gasto de scripts mediante el facilitador. No se ejecutaron pruebas ni se validó el despliegue del facilitador. No se afirma que no puedan aparecer otros bloqueos.
