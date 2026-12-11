# ADR-001 — Modelo custodio: el cliente no maneja billeteras

**Fecha:** 11/12/2026
**Estado:** Aceptado (diseño). Implementación pendiente.
**Sustituye parcialmente a:** `docs/actividades/Agent-Leash_Wallets_Individuales_y_Recargas.md` v2.0, en todo lo referido a la *Treasury Wallet externa* conectada por CIP-30 (§1, §2, §4.1, §4.3, §6.3, §8, §9 W4, §10 WA-06/07/28/29 y la demo de aceptación). El resto de ese documento (sponsor HD por organización, recargas, recargo del 20%, CIP-20, x402, reconciliación, prohibición de saldos virtuales en SQLite) **sigue vigente**.

---

## 1. Contexto

El diseño v2.0 suponía que cada cliente (por ejemplo, la empresa **Triono**) trae su propia billetera Cardano (Lace, Eternl…), la conecta por CIP-30, conserva su llave y firma CreateRoot y Close desde el navegador.

El cliente objetivo no quiere eso. Triono **paga en USD** y solo quiere saber que tiene **X ADA disponibles para asignar a sus agentes**. No quiere instalar extensiones, guardar 24 palabras ni firmar transacciones.

## 2. Decisión

Agent-Leash pasa a ser **custodio**: la app crea y guarda **todas** las llaves de cada cliente. El cliente nunca ve una billetera.

```
 Lo que ve Triono (dashboard):          Lo que hay por debajo (lo maneja Agent-Leash):
 ┌──────────────────────────────┐       🏦 Treasury Triono  ← creada por la app, llave nuestra
 │ ADA disponibles:  100        │       ⛽ Sponsor Triono   ← creada por la app, llave nuestra
 │ Asignado a agentes: 40       │       🤖 Agente Compras   ← creada por la app, llave nuestra
 │  ├─ Agente Compras: 25       │       🤖 Agente Viajes    ← creada por la app, llave nuestra
 │  └─ Agente Viajes:  15       │       📜 Una caja fuerte (UTxO de misión) por presupuesto asignado
 └──────────────────────────────┘
```

### 2.1. Billeteras por cliente

| Billetera | Cuántas | La crea | Llave | Tiene plata | Para qué |
|---|---|---|---|---|---|
| **Treasury** (owner) | 1 por cliente | La app, **la primera vez** | Agent-Leash | ✅ Los ADA "disponibles" del cliente | Pone el capital en las misiones (CreateRoot) y recibe lo que vuelve (Close) |
| **Sponsor** | 1 por cliente | La app, **la primera vez** | Agent-Leash | ✅ Solo para comisiones y collateral | Paga los fees de CreateRoot/Pay/Delegate/Close de ese cliente |
| **Agente** | 1 por agente | La app, cuando se registra el agente | Agent-Leash | ❌ Nunca (salvo error, ver §5) | Solo **firma** los pagos (`agent_pkh` en el datum) |
| **Proveedor** | — | Terceros | Terceros | Recibe | Destinatario autorizado en la lista de la misión |
| **Distribuidora** | 1 global | Agent-Leash | Agent-Leash | ✅ Stock de ADA para vender | Entrega las recargas a Treasury/Sponsor de cada cliente |

### 2.2. Se crea una vez, se recarga siempre la misma

- **Primera compra de Triono:** se crean la Treasury Triono y el Sponsor Triono (`ensure…`, idempotente) y se cargan.
- **Compras siguientes:** se **reusan** las mismas billeteras. Cada recarga es un UTxO nuevo en la misma dirección; el saldo es la suma de los UTxOs confirmados.
- **Agentes:** una billetera por agente, creada una vez y reusada en todas sus misiones.
- **Única excepción:** si se filtra una llave, se crea una billetera nueva y se migran los fondos (procedimiento de emergencia, no flujo normal).

### 2.3. Flujo completo

```mermaid
sequenceDiagram
    autonumber
    participant T as 🏢 Triono (solo ve USD y "ADA disponibles")
    participant AL as Agent-Leash (API + firmante)
    participant D as 🏭 Distribuidora
    participant TR as 🏦 Treasury Triono
    participant SP as ⛽ Sponsor Triono
    participant C as 📜 Contrato (misión)
    participant P as 🏪 Proveedor

    T->>AL: Paga USD (ADA + 20% de recargo)
    AL->>AL: 1ª vez: ensureTreasury + ensureSponsor (derivación HD)
    D->>TR: ADA para asignar
    D->>SP: ADA para comisiones
    T->>AL: "Asigná 25 ADA al Agente Compras, máx 5 por pago, solo a P"
    AL->>C: CreateRoot (firma Treasury Triono + Sponsor, ambas del servidor)
    Note over C: datum: owner_pkh = Treasury Triono, agent_pkh = Agente Compras
    AL->>C: Pay (firma Agente Compras + Sponsor)
    C->>P: 2 ADA
    T->>AL: "Retirá el presupuesto del Agente Compras"
    AL->>C: Close (firma Treasury Triono + Sponsor)
    C->>TR: El resto vuelve a "ADA disponibles"
```

### 2.4. Reglas que se mantienen

- **El saldo vive on-chain, no en SQLite.** "ADA disponibles" = UTxOs confirmados de la Treasury del cliente; "asignado" = suma de los UTxOs de misión activos. La DB registra *lo que pasó*, nunca *cuánto hay*. Así el saldo de cada cliente es auditable en la blockchain.
- **Separación por cliente:** Treasury y Sponsor propias por cliente; nunca se usan fondos de un cliente para otro, ni una billetera común como reserva.
- **El contrato sigue siendo la correa** de los agentes: tope por pago, lista de destinatarios, vencimiento, delegación que solo restringe, y que solo el agente puede hacer Pay y solo el owner puede hacer Close.
- **El recargo del 20%** se cobra en USD al vender los ADA, nunca por transacción.

## 3. Gestión de llaves

| Secreto | Derivación | Almacenamiento |
|---|---|---|
| Raíz de **Treasuries** | HD CIP-1852, `m/1852'/1815'/<cuenta_cliente>'/0/0` | Archivo/secret **separado** (`TREASURY_ROOT_SECRET_FILE`), máxima protección (KMS/HSM en producción) |
| Raíz de **Sponsors** | HD CIP-1852, una cuenta por cliente | Secret separado (`SPONSOR_ROOT_SECRET_FILE`, ya previsto en v2.0) |
| Llaves de **Agentes** | Raíz HD propia, o una mnemónica por agente en `AGENT_KEY_DIRECTORY` | Separadas de treasury y sponsor |
| **Distribuidora** | Semilla independiente | `TEST_DISTRIBUTOR_SECRET_FILE` (test) |

- **Tres raíces distintas** (treasury, sponsor, agentes): si se filtra una, las otras siguen a salvo.
- **Índices de cuenta** asignados de forma atómica, únicos por `(red, raíz)` y nunca reciclados. La relación `cliente ↔ índice` se respalda junto con las raíces: sin ella, la raíz regenera las llaves pero no dice de quién es cada una.
- **Backup cifrado y fuera de línea** de las raíces, con restauración probada en testnet. **Perder la raíz de treasuries = perder la plata de todos los clientes.**
- **Ninguna llave sale del firmante:** ni por API, ni por MCP, ni en logs. El MCP no tiene herramientas para exportar llaves, firmar libremente ni mover fondos de la Treasury.

### 3.1. Implementación MVP (11/12/2026) y mejora pendiente CRUCIAL

- Las cuatro raíces (`hd-treasury-v1`, `hd-sponsor-v1`, `hd-agent-v1`, `hd-distributor-v1`) son mnemónicas BIP-39 de 24 palabras, generadas una vez por red y guardadas en la tabla SQLite **`key_roots`** (migración `007_custodial_key_roots`). Las cuentas se derivan con `m/1852'/1815'/<cuenta>'/0/0` (direcciones enterprise) por `CustodialKeyring` (`off-chain/src/chain/custody.ts`). Las variables `TREASURY_ROOT_SECRET_FILE`, `SPONSOR_KEY_FILE` y `AGENT_KEY_DIRECTORY` no se usan.
- **⚠️ MEJORA PENDIENTE CRUCIAL (decisión del 11/12/2026: "al momento en la BD"):** hoy las mnemónicas están **en texto plano dentro de la base**. Quien copie `data/agent-leash.sqlite` tiene todos los fondos custodiados. Antes de manejar valor real hay que:
  1. mover las raíces a un KMS/HSM, o como mínimo cifrarlas en reposo con una llave que **no** esté en la base;
  2. hacer backup cifrado y fuera de línea de raíces + tabla de índices (`treasury_wallets`, `sponsor_wallets`, `agents`), con restauración probada en testnet;
  3. definir rotación y respuesta ante incidentes.
- **Toda billetera real está en la base** (decisión 11/12/2026): semilla en `key_roots` y titular en `house_wallets` (Agent-Leash) o en `treasury_wallets` / `sponsor_wallets` / `agents` (cliente). La vista `custody_wallets` las junta. Las billeteras del smoke se importaron como de Agent-Leash (`house-wallets.ts import-smoke`); sus archivos `.mnemonic` siguen existiendo como copia.
- La API nunca devuelve ni loguea las mnemónicas; el debug muestra solo dirección, key hash, raíz y ruta de derivación.

## 4. Consecuencias

### Ganamos
- **Experiencia sin fricción:** el cliente no aprende Cardano; ve ADA disponibles, agentes y presupuestos.
- **Menos piezas frágiles:** desaparece la firma CIP-30 desde el navegador y la vinculación con `signData`/CIP-8. Todas las firmas son del servidor, el mismo camino que ya funciona en `off-chain/src/cli/smoke-preprod.ts`.
- **El contrato casi no cambia:** `owner_pkh` pasa a ser la llave de la Treasury del cliente, que maneja la app.

### Perdemos / aceptamos
1. **Ya no hay "no-custodia".** Se cae la invariante v2.0 *"el owner puede recuperar fondos aun cuando Agent-Leash deje de funcionar"*. El cliente debe **confiar** en Agent-Leash. Se presenta como decisión consciente, no se oculta.
2. **Riesgo concentrado:** un compromiso del servidor/firmante expone los fondos de **todos** los clientes, no solo los ADA de comisiones. Las llaves de treasury requieren protección reforzada (KMS/HSM, acceso restringido, auditoría).
3. **Regulatorio:** custodiar fondos de terceros a cambio de USD probablemente implique registro como proveedor de servicios de activos virtuales y controles KYC/AML. **Fuera de alcance del hackathon (solo tADA); consultar asesoría legal antes de operar con dinero real.**
4. **Volatilidad:** el cliente paga USD pero tiene ADA; su valor en USD fluctúa. El dashboard muestra el saldo en ADA y el valor en USD solo como referencia.

## 5. Cambios obligatorios derivados

| # | Componente | Cambio | Prioridad |
|---|---|---|---|
| D1 ✅ *hecho 11/12/2026* | **C01 contrato** | **Prohibir que la dirección del propio agente esté en `recipients`** (en `valid_root_datum` y `child_narrows`, `on-chain/lib/mission/policy.ak`), con test negativo `INV-*`. Hoy el contrato lo acepta y el agente podría pagarse a sí mismo. En modelo custodio es más grave, porque nadie del lado del cliente revisa las direcciones. Cambia el hash del script → recompilar, actualizar `config/preprod.json` y spec. | P0 — **Implementado**: `agent_not_recipient` en `policy.ak`, tests `create_root_fails_when_agent_is_recipient` y `delegate_fails_when_child_agent_is_recipient` (INV-07), spec en `spec/mission.md`, nuevo script `0dcd746e…d6e1` en `config/preprod.json`, smoke preprod OK. |
| D2 ✅ *hecho 11/12/2026* | C02 / C03 | `ensureTreasuryWallet(orgId)` idempotente con derivación HD real (MeshWallet), análogo a `ensureSponsorWallet`. Tabla `owner_wallets` pasa a ser "treasury gestionada" (se agrega `root_ref`, `account_index`). | P0 — **Implementado**: tabla `treasury_wallets`; en preprod la cuenta sale de `CustodialKeyring` (raíz `hd-treasury-v1`). |
| D3 ✅ *hecho 11/12/2026* | C02 | Reemplazar la derivación simulada de sponsor (`HdSponsorManager`, hash SHA-256/HMAC) y de agentes (`sha256("agent-leash:agent:<id>")`) por **llaves reales**. Usar `SPONSOR_KEY_FILE` / `AGENT_KEY_DIRECTORY` (hoy definidas en `.env` pero sin uso). | P0 — **Implementado** con raíces separadas en la DB (ver §3.1, no con archivos). Agentes: `agents.root_ref`/`account_index`. Los owners/agentes creados antes (claves simuladas) no pueden operar en preprod (`ORG_KEYS_SIMULATED`). La derivación simulada queda solo para el modo `memory` (tests). |
| D4 ✅ *hecho 11/12/2026* | C04 | La API firma CreateRoot y Close con la llave de Treasury del cliente autenticado. **Autenticación obligatoria** (`API_AUTH_TOKEN` hoy es opcional) y, a futuro, identidad por cliente y por agente, para que un agente no pueda operar misiones de otro. | P0 — **Implementado**: en preprod la API firma CreateRoot/Close con Treasury + Sponsor, Pay/Delegate con agente + Sponsor. Si falta `API_AUTH_TOKEN`, el server genera uno en `data/private/<red>/admin-api-token`; nunca corre abierta. Tokens por owner y por agente (Fase 1). |
| D5 ✅ *hecho 11/12/2026* | C04 | Usar `mesh-builder.ts` (real) en lugar de `builder.ts` (simulado) en la API. | P0 — **Implementado**: `off-chain/src/api/real-engine.ts` atiende todas las rutas que escriben en la cadena cuando `CHAIN_MODE=preprod`; las misiones se reconstruyen desde el datum confirmado. `builder.ts` sigue solo para `memory`. x402/purchase queda deshabilitado en preprod. |
| D6 ✅ *hecho 11/12/2026* | C07 | Eliminar el selector "CIP-30 Browser Wallet". Mostrar: ADA disponibles, asignado por agente, comisiones consumidas, recargas. Nunca direcciones ni llaves como requisito de uso (las direcciones pueden mostrarse como dato de auditoría). | P1 — **Implementado**: selector CIP-30 y "Local Demo Owner" eliminados; resumen del cliente en Operaciones; recarga por monto total; tarjeta del Distributor en Debug; token de acceso por pestaña (sessionStorage). |
| D7 ✅ *hecho 11/12/2026* (`off-chain/src/cli/close-mission.ts --org <orgId>`: firma con Treasury + Sponsor derivadas de las raíces de la DB; los archivos mnemónicos quedan para el smoke) | C09 / ops | **Recuperación operativa:** CLI independiente de la API/DB que, con la raíz de treasuries y el blueprint, pueda cerrar misiones y devolver fondos a la Treasury si la API cae. Reemplaza al "Close soberano del owner" de v2.0 §6.3. | P1 |
| D8 ⏸ *fuera del MVP (decisión 11/12/2026)* | Comercial | **Retiro de fondos:** procedimiento para que el cliente recupere sus ADA (a una dirección propia o reembolso), autorizado y auditado. | Futuro |

## 6. Decisiones abiertas

- ~~**Reparto de la recarga Treasury/Sponsor.**~~ **Decidido 11/12/2026:** 90% Treasury / 10% Sponsor, configurable con `topup_sponsor_share_bps` (runtime config, default `1000`). Las recargas salen de la **Distributor** real (raíz `hd-distributor-v1`, cuenta 0), que se fondea desde el faucet de preprod. Si al Sponsor le tocan ≥ 8 tADA se parte en dos UTxOs (5 tADA de collateral + resto).
- ~~**Retiro de fondos (D8).**~~ **Decidido 11/12/2026:** fuera del MVP por ahora.
- ~~**Dónde viven las raíces en el MVP.**~~ **Decidido 11/12/2026:** en la base, anotado como mejora pendiente crucial (§3.1).
- **Auto-custodia opcional futura:** como `owner_pkh` es solo un campo del datum, un cliente avanzado podría traer su propia billetera (modelo v2.0). Se deja la puerta abierta; no se implementa en el MVP.
- **Política de llaves en producción:** KMS/HSM concreto, rotación y respuesta ante incidentes.

## 7. Impacto en documentos

| Documento | Cambio |
|---|---|
| `docs/actividades/Agent-Leash_Wallets_Individuales_y_Recargas.md` | Banner de precedencia y notas `[ADR-001]` en las secciones afectadas |
| `docs/guia-preprod-paso-a-paso.md` | Aclaración del modelo custodio y de las billeteras del smoke |
| `docs/estados/handoff-estado-actual_11_12_26.md` | Referencia a esta decisión en próximos pasos |
| `docs/instalacion-local.md`, `docs/manual-test-step-by-step.md` | La wallet CIP-30 pasa a ser solo herramienta de desarrollo, no requisito del cliente |
| `spec/` | **Pendiente:** hoy solo contiene la especificación del ejemplo gift card; la spec del contrato `mission` debe reflejar D1 cuando se implemente |
