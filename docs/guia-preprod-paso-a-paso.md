# 🧭 Guía paso a paso: probar Agent-Leash en Preprod

> Escrita para que la pueda seguir alguien de 14 años: cada paso dice **qué hacer** y **por qué**.
> Tiempo estimado: 30–45 minutos (lo que más tarda es esperar al faucet y a los bloques).

---

## 0. La idea en una imagen

Antes de tocar nada, entendamos el juego.

```
   TU COMPUTADORA                         INTERNET                      LA BLOCKCHAIN
 ┌──────────────────────┐            ┌──────────────┐            ┌──────────────────────┐
 │  Agent-Leash         │  pregunta  │   DEMETER    │  lee/escribe│   Cardano PREPROD    │
 │  (script smoke)      │ ─────────▶ │ (la ventana) │ ──────────▶ │  (red de prueba,     │
 │                      │ ◀───────── │              │ ◀────────── │   dinero de juguete) │
 │  🔑 4 billeteras     │  responde  └──────────────┘             │                      │
 │  (archivos secretos) │                                         │  📜 Contrato Aiken   │
 └──────────────────────┘                                         └──────────────────────┘
            ▲                                                                ▲
            │  le pedís tADA gratis                                          │
            └──────────────────────────  🚰 FAUCET  ─────────────────────────┘
                                     (la canilla de tADA)
```

- **Cardano Preprod** = una copia de Cardano para practicar. Funciona igual que la real, pero el dinero (**tADA**, "test ADA") **no vale nada**. Si te equivocás, no perdés plata.
- **Demeter** = tu "ventana" a la blockchain. Tu compu no tiene un nodo de Cardano propio, así que le pregunta a Demeter ("¿cuánta plata tiene esta dirección?") y le pide que envíe transacciones. **Esto ya lo tenés configurado y funcionando** (lo verifiqué: Demeter respondió con el último bloque de preprod).
- **Billetera (wallet)** = un llavero. Tiene una frase secreta de 24 palabras (*mnemonic*) que es la llave maestra, y una **dirección** (`addr_test1...`) que es como tu CBU/alias: la podés compartir para que te manden plata.
- **Faucet** = una canilla pública que regala tADA para que puedas probar. Sin tADA no podés pagar las comisiones (*fees*), así que **sí, lo necesitamos**.
- **Contrato (validador Aiken)** = una caja fuerte con reglas. La plata que entra solo puede salir si se cumplen las reglas (quién firma, cuánto como máximo, a quién, hasta cuándo).

---

## 1. ¿Qué vamos a probar exactamente?

Agent-Leash es una "correa" para agentes de IA: un humano (el **owner**) le da un presupuesto a un agente, con límites, y el agente solo puede gastar dentro de esos límites. Lo garantiza el contrato en la blockchain, no la buena voluntad del agente.

La prueba real en preprod la hace el script **`off-chain/src/cli/smoke-preprod.ts`**, que manda **3 transacciones reales**:

```mermaid
sequenceDiagram
    autonumber
    participant O as 👤 Owner (dueño de la plata)
    participant S as ⛽ Sponsor (paga las comisiones)
    participant C as 📜 Contrato (caja fuerte)
    participant A as 🤖 Agente
    participant R as 🏪 Recipient (proveedor)

    Note over O,C: Tx 1 — CreateRoot
    O->>C: Deposita 5 tADA + reglas (máx 2 por pago, solo a R, vence en 1 h)
    S-->>C: Paga la comisión
    Note over A,R: Tx 2 — Pay
    A->>C: "Quiero pagarle 1 tADA a R"
    C->>R: ✅ Las reglas se cumplen → 1 tADA a R
    S-->>C: Paga la comisión
    Note over O,C: Tx 3 — Close
    O->>C: "Cierro la misión"
    C->>O: Devuelve lo que sobró (~4 tADA)
    S-->>C: Paga la comisión
```

### ¿Por qué 4 billeteras?

Cada personaje firma cosas distintas, y el contrato chequea **quién firmó**. Si usáramos una sola billetera para todo, no estaríamos probando nada.

| Billetera | Rol | ¿Necesita tADA del faucet? | Por qué |
|---|---|---|---|
| `owner` | El dueño: pone el presupuesto y cierra la misión | **Sí, mínimo 7 tADA** | Pone los 5 tADA de la misión (+ un margen) |
| `sponsor` | El "tanque de nafta": paga comisiones y la garantía (*collateral*) | **Sí, mínimo 10 tADA** | Toda transacción con contrato necesita fee + collateral |
| `agent` | El agente de IA que gasta | No | Solo **firma**; la plata sale del contrato |
| `recipient` | El proveedor que cobra | No | Solo **recibe** |

### ¿Y en el producto real? (modelo custodio, [ADR-001](adr/ADR-001-modelo-custodio.md))

Estas 4 billeteras son **solo de la prueba**: viven en `data/private/preprod/` y la app no las ve. En el producto, el cliente (por ejemplo, la empresa **Triono**) **no tiene billeteras**: paga en USD y ve "ADA disponibles" para asignar a sus agentes. Agent-Leash crea y guarda todas las llaves:

| En la prueba | En el producto | Quién la crea | ¿Cuándo? |
|---|---|---|---|
| `owner` | 🏦 **Treasury Triono** (los "ADA disponibles") | La app | La primera vez que Triono compra; después se recarga siempre la misma |
| `sponsor` | ⛽ **Sponsor Triono** (paga las comisiones) | La app | La primera vez; después se recarga la misma |
| `agent` | 🤖 **Agente Compras**, **Agente Viajes**… (uno por agente, sin plata) | La app | Cuando Triono registra el agente |
| `recipient` | 🏪 Proveedores de la lista | Terceros | — |

> Hoy la app todavía **no** crea billeteras reales (usa direcciones simuladas). Este script es la única parte que firma con llaves de verdad. Ver los pendientes D1–D8 del ADR-001.

---

## 2. Pre-chequeo de herramientas (2 min)

Abrí una terminal en la carpeta del proyecto y corré:

```bash
cd ~/PycharmProjects/agent-leash
node -v      # tiene que decir v22 o más  (vos tenés v22.22.0 ✅)
aiken --version
just --version
```

**Por qué:** `node` corre el código TypeScript, `aiken` compila el contrato, `just` es un atajo para correr varios comandos juntos. Los tres ya están instalados en tu Mac.

---

## 3. Compilar el contrato y preparar el código (3 min)

```bash
cd ~/PycharmProjects/agent-leash
just build
```

**Qué hace:**

```
on-chain/validators/mission.ak ──aiken build──▶ blueprint/plutus.json ──▶ off-chain lo lee
        (las reglas, en Aiken)                    (el contrato "compilado")   (para armar transacciones)
```

**Por qué:** la blockchain no entiende Aiken, entiende *Plutus* (código compilado). El archivo `blueprint/plutus.json` es el "plano" que el código off-chain usa para saber la dirección del contrato y cómo escribirle datos. Si cambiás el contrato, la dirección cambia, así que siempre compilá antes de probar.

✅ **Esperado:** termina con `✓ Build complete`.

---

## 4. Revisar la conexión con Demeter (2 min)

Tu `.env` (en la raíz) tiene **dos bloques**: uno de local arriba y uno `##PREPROD` abajo. Cuando una variable aparece dos veces, **gana la de más abajo**, así que hoy estás en preprod. Las que importan:

```dotenv
CHAIN_MODE=preprod
CARDANO_NETWORK=preprod
DEPLOYMENT_MANIFEST=./config/preprod.json
INDEXER_URL=https://cardano-preprod.blockfrost-m1.dmtr.host   # la "ventana" de Demeter
DEMETER_API_KEY=********                                      # tu contraseña para Demeter
```

Para confirmarlo vos mismo (pregunta "¿cuál es el último bloque?"):

```bash
cd ~/PycharmProjects/agent-leash
set -a; source <(grep -E '^(INDEXER_URL|DEMETER_API_KEY)=' .env); set +a
curl -s -H "project_id: $DEMETER_API_KEY" "$INDEXER_URL/blocks/latest" | head -c 300; echo
```

✅ **Esperado:** un JSON con `"slot"`, `"height"`, `"hash"`…
❌ Si dice `Forbidden` o `Invalid project token` → la API key está mal o es de otra red (tiene que ser **Preprod**, no Preview ni Mainnet).

> 🔒 **Nunca** compartas la `DEMETER_API_KEY` ni subas el `.env` a git (ya está en `.gitignore`).

---

## 5. Crear las 4 billeteras (1 min)

No hace falta instalar nada: el propio script crea las billeteras la primera vez que lo corrés.

```bash
cd ~/PycharmProjects/agent-leash/off-chain
npx tsx src/cli/smoke-preprod.ts
```

**Qué pasa:**

1. Como no existen, genera 4 frases secretas de 24 palabras y las guarda en:
   ```
   agent-leash/data/private/preprod/
   ├── owner.mnemonic
   ├── sponsor.mnemonic
   ├── agent.mnemonic
   └── recipient.mnemonic
   ```
2. Le pregunta a Demeter cuánta plata tiene cada una → **0**.
3. Como no alcanza, **se detiene** y te muestra algo así:

```
=== Agent-Leash Preprod Smoke ===
Slot: 141315328
Owner    : addr_test1qz...abc (0 lovelace, 0 UTxOs)
Sponsor  : addr_test1qp...xyz (0 lovelace, 0 UTxOs)
Agent    : addr_test1q9...
Recipient: addr_test1qr...

[ACTION REQUIRED] Fund these preprod addresses with tADA from the Cardano Faucet:
  - Owner (>= 7 tADA):    addr_test1qz...abc
  - Sponsor (>= 10 tADA): addr_test1qp...xyz
```

📝 **Copiá las direcciones de Owner y Sponsor**, las vas a necesitar en el paso siguiente.

**Por qué así:** una billetera nueva es solo un número secreto al azar. No hay que "registrarse" en ningún lado; la blockchain se entera de que existe cuando le llega plata.

> 💡 *Lovelace* es la unidad más chica: **1 tADA = 1.000.000 lovelace**. Por eso 7 tADA aparece como `7000000`.

### 🔐 Reglas de seguridad de las frases secretas

- Quien tiene las 24 palabras **controla la billetera**. Son de prueba, pero acostumbrate a tratarlas como reales.
- La carpeta `data/private/` está en `.gitignore` → **no se sube a git**. Verificalo con `git status` (no tiene que aparecer).
- **Nunca** uses estas palabras en mainnet, ni pongas tus palabras de mainnet acá.
- Si borrás esos archivos, perdés esas billeteras (y sus tADA). No es grave en preprod: se crean otras y se pide más faucet.

---

## 6. Cargar tADA con el Faucet (5–10 min)

```
 🚰 Faucet ──10.000 tADA──▶ 👤 Owner
 🚰 Faucet ──10.000 tADA──▶ ⛽ Sponsor
```

1. Entrá a **https://docs.cardano.org/cardano-testnets/tools/faucet**
2. En **Environment** elegí **Preprod Testnet** (¡no Preview!).
3. En **Action** dejá **Receive test ADA**.
4. Pegá la dirección del **Owner**, resolvé el captcha y apretá **Request funds**.
5. Repetí con la dirección del **Sponsor**.

**Por qué:** cada transacción cuesta una comisión: ~0,2 tADA una transferencia común y ~0,6 tADA las que usan el contrato (medido en preprod el 11/12/2026; son más caras porque hoy cada una lleva el contrato completo adentro, ~7 KB). Las que usan contratos además piden una garantía (*collateral*, ~3–5 tADA) que **solo se pierde si el contrato falla ya en la red**; si falla en la simulación previa, no se envía nada y no se gasta nada. Sin saldo, la red rechaza todo.

### ¿Cómo sé que llegó?

Pegá la dirección en el explorador de bloques: **https://preprod.cardanoscan.io** (buscador de arriba). En 1–2 minutos deberías ver el saldo. Es como mirar el extracto del banco, pero público.

O simplemente volvé a correr el script (paso 7): si todavía falta plata, te lo vuelve a decir y no hace nada.

### ⚠️ Si el faucet te dice que ya pediste hoy

El faucet limita cuántas veces podés pedir. Si te bloquea para la segunda dirección, cargá solo el Owner y pasale plata al Sponsor con una billetera de navegador:

> Esto es solo una herramienta para vos como desarrollador; los clientes nunca usan Lace (ADR-001).

1. Instalá la extensión **Lace** (o Eternl) en Chrome.
2. Elegí **Restore / Import wallet** y pegá las 24 palabras de `data/private/preprod/owner.mnemonic`.
3. En la configuración de Lace, cambiá la red a **Preprod**.
4. Enviá **50 tADA** a la dirección del Sponsor.

(Bonus: así también *ves* con tus ojos la billetera del owner y sus transacciones.)

---

## 7. Correr la prueba real (3–5 min) 🚀

Con Owner y Sponsor cargados:

```bash
cd ~/PycharmProjects/agent-leash/off-chain
npx tsx src/cli/smoke-preprod.ts
```

✅ **Esperado** (cada paso tarda ~20–60 s porque espera a que se confirme en un bloque):

```
=== Agent-Leash Preprod Smoke ===
Owner    : addr_test1... (10000000000 lovelace, 1 UTxOs)
Sponsor  : addr_test1... (10000000000 lovelace, 1 UTxOs)
...
1) Building CreateRoot...
   CONFIRMED CreateRoot txHash: 4f3a...
   Mission ID: 9c1e...

2) Building Pay (1 tADA)...
   CONFIRMED Pay txHash: a81b...

3) Building Close...
   CONFIRMED Close txHash: d02c...

✓ Preprod end-to-end smoke test completed!
```

### Qué pasó en cada transacción, en criollo

```mermaid
flowchart LR
    subgraph T1["Tx 1: CreateRoot"]
      O1["👤 Owner<br/>5 tADA"] -->|firma owner + sponsor| M1["📜 Caja fuerte<br/>5 tADA<br/>+ reglas (datum)<br/>+ ficha de misión (token)"]
    end
    subgraph T2["Tx 2: Pay"]
      M1 -->|firma agente + sponsor| M2["📜 Caja fuerte<br/>4 tADA"]
      M1 -->|1 tADA| R["🏪 Recipient"]
    end
    subgraph T3["Tx 3: Close"]
      M2 -->|firma owner + sponsor<br/>se quema la ficha| O2["👤 Owner<br/>recupera ~4 tADA"]
    end
```

- **CreateRoot:** el owner mete 5 tADA en la caja fuerte (la **dirección del contrato**) junto con las reglas escritas en un *datum* (máx. 2 tADA por pago, solo al recipient, vence en 1 hora). También se "acuña" (*mint*) un token único que identifica a la misión.
- **Pay:** el agente pide pagar 1 tADA. La blockchain ejecuta el contrato y revisa: ¿firmó el agente correcto? ¿1 ≤ 2? ¿el destino está en la lista? ¿no venció? Todo ✅ → pago aceptado. Si alguna regla fallara, **la red rechaza la transacción entera** y no se mueve ni un lovelace.
- **Close:** el owner cierra, se quema el token y el resto vuelve a su billetera.
- El **sponsor** firma las tres porque paga las comisiones: así el agente no necesita tener plata propia para "nafta".

### Mirá tus transacciones en el explorador

Para cada `txHash` abrí:

```
https://preprod.cardanoscan.io/transaction/<txHash>
```

Vas a ver las entradas, salidas, el token acuñado/quemado y la **metadata 674** (CIP-20) con textos como `smoke preprod pay`. Esa metadata es pública: cualquiera la ve, por eso el proyecto nunca pone datos privados ahí.

### Guardá la evidencia

El plan del hackathon (fase G4) pide dejar registrados los hashes reales. Anotá los 3 `txHash` en el `README.md` (sección de evidencia preprod). Si querés, decime y lo agrego yo.

---

## 7.5 ¿Cómo hace un agente para gastar? ¿Y cómo sé que solo MI agente puede?

Hay dos niveles: lo que **la blockchain** exige (no se puede saltear) y lo que hace **la API** de Agent-Leash por encima.

### Una misión ES un billete en la caja fuerte

La misión no es una fila en una base de datos. Es **un UTxO en la dirección del contrato**, con las reglas pegadas (el *datum*):

```
📜 Dirección del contrato
 └── 💵 UTxO de la misión   ← "la misión" ES esto
      ├── 10 tADA
      ├── token único de la misión
      └── datum (las reglas):
           owner_pkh      = huella del dueño
           agent_pkh      = huella del ÚNICO agente que puede pagar   ⭐
           max_payment    = 5 tADA
           recipients     = [proveedor V, proveedor V2]
           expiry_ms      = vence a tal hora
           fee_sponsor_address, may_delegate, depth, max_depth...
```

### Qué pone el agente en la transacción para decir "sacá 2 tADA de ESTA misión"

| Qué pone | Para qué |
|---|---|
| **Qué UTxO gasta** (`txHash#índice` de la misión) | Así dice "de *esta* misión": es la dirección exacta del billete |
| **Redeemer `Pay { recipient, amount }`** | La orden: "pagale 2 tADA a V" |
| **Salidas**: 2 tADA → V, y el resto **de vuelta al contrato con el mismo datum** | El vuelto vuelve a la caja fuerte con las mismas reglas |
| **Firma del agente** (+ la del sponsor, que paga la comisión) | La prueba de que es *ese* agente |
| **Rango de validez** (desde/hasta) | Para que el contrato pueda chequear el vencimiento |

O sea, se necesita: **referencia del UTxO de la misión + destinatario + monto + la llave privada del agente** para firmar.

### Lo que chequea el contrato (cada nodo de Cardano lo ejecuta)

En `on-chain/validators/mission.ak` (función `validate_pay`). Si **una sola** condición falla, se rechaza la transacción entera:

```aiken
signed_by(mission_datum.agent_pkh, tx)                 -- ¿firmó la llave del agente anotado en el datum?
&& amount > 0 && amount <= mission_datum.max_payment   -- ¿no se pasa del tope?
&& list.has(mission_datum.recipients, recipient)       -- ¿el destino está en la lista?
&& recipient != mission_datum.fee_sponsor_address
&& valid_until(tx.validity_range, mission_datum.expiry_ms)  -- ¿no venció?
&& validate_pay_outputs(...)                           -- ¿el vuelto vuelve al contrato con las mismas reglas?
```

### La clave: `agent_pkh` + la firma

```mermaid
flowchart LR
    K["🔐 Llave privada del agente<br/>(secreta, solo la tiene el agente)"] -->|genera| P["Llave pública"]
    P -->|hash| H["agent_pkh"]
    H -->|"VOS lo escribís en el datum<br/>al crear la misión (CreateRoot)"| D["📜 datum de la misión"]
    K -->|firma la tx Pay| T["Transacción"]
    T --> V{"Contrato:<br/>¿la firma corresponde<br/>a agent_pkh?"}
    D --> V
    V -- Sí + reglas OK --> OK["✅ Pago aceptado"]
    V -- No --> NO["❌ Rechazada por toda la red"]
```

- **Al crear la misión** (CreateRoot, firmada por el owner) se decide qué `agent_pkh` va en el datum. En esta prueba el owner es `owner.mnemonic`; en el producto es la Treasury del cliente, que firma la app cuando el cliente dice "asigná X ADA a tal agente" ([ADR-001](adr/ADR-001-modelo-custodio.md)). **Ese es el momento en que elegís al agente.**
- Para gastar, la transacción tiene que llevar una **firma** hecha con la llave privada que corresponde a esa huella. Una firma no se puede falsificar sin la llave.
- Otro agente puede armar la misma transacción, pero no puede firmarla como el tuyo, y la red la rechaza. Hay un test que lo prueba (`mission.ak`, "INV-03: Wrong signer"): **ni siquiera el owner** puede hacer `Pay`.
- Las reglas no se pueden cambiar a mitad de camino: el vuelto tiene que volver con **el mismo datum**. Solo el owner puede cerrar (Close exige su firma).
- **Delegar** crea misiones hijas, cada una con su propio `agent_pkh`, y solo con reglas **iguales o más estrictas** que las del padre: tope ≤ al del padre, destinatarios dentro de la lista del padre, vencimiento ≤ al del padre (`on-chain/lib/mission/policy.ak`). Un agente puede repartir su presupuesto, pero nunca darle a otro más poder del que tiene él.

> **En una frase:** quien tiene la llave privada del agente puede gastar, pero solo dentro de las reglas. Nadie más puede gastar nada.

### ⚠️ Lo que te toca cuidar a vos: dónde vive la llave del agente

La seguridad on-chain es tan buena como la custodia de esa llave privada:

- **En `smoke-preprod.ts`:** la llave es `data/private/preprod/agent.mnemonic`. Quien lea ese archivo **es** el agente.
- **En la API / dashboard / MCP:** el agente de IA **no tiene la llave**. Llama a `POST /api/missions/:id/pay`, y es el servidor el que tiene las llaves de los agentes (`LocalKeyRegistry`) y firma por ellos. En la práctica, "quién puede pagar" = **quién puede llamar a la API**.
  - Hoy la protección de la API es opcional: si `API_AUTH_TOKEN` no está definido, no pide autenticación. Está bien mientras escuche solo en `127.0.0.1` (tu compu), pero cualquier programa de tu máquina podría pedir un pago de cualquier misión (eso sí, siempre dentro de las reglas del contrato).
  - **Con el modelo custodio ([ADR-001](adr/ADR-001-modelo-custodio.md)) esto es todavía más importante:** el servidor también guarda la llave de la Treasury de cada cliente, así que puede crear y cerrar misiones. La autenticación obligatoria (por cliente y por agente) pasa a ser P0.

### ✅ Hueco cerrado: el agente en su propia lista de destinatarios

> **Arreglado el 11/12/2026 (D1 / INV-07).** Desde esa versión el contrato rechaza crear o delegar una misión si algún destinatario tiene la llave del propio agente. Lo que sigue explica el problema original.

Antes el contrato **no impedía** que la dirección del propio agente esté en `recipients`. Si pasara (por error al crear la misión), el agente podría hacer `Pay` **a sí mismo** de a `max_payment` hasta vaciar la misión, y esa plata quedaría fuera de la correa. Se resolvió con la regla `agent_not_recipient` en `valid_root_datum` y `child_narrows` (`on-chain/lib/mission/policy.ak`), con sus tests negativos (INV-07, ver `spec/mission.md`). Como cambió el contrato, cambió su dirección: la actual está en `config/preprod.json`.

Fuera de ese caso, la billetera del agente **nunca recibe plata** del protocolo: Pay va al proveedor, Delegate a cajas fuertes hijas, Close vuelve a la Treasury y las comisiones las paga el sponsor. (Lo único que no se puede evitar en Cardano es que un tercero le transfiera ADA a esa dirección por su cuenta.)

```
 Nivel                  Quién decide                      Estado
 ─────────────────────  ────────────────────────────────  ─────────────────────────────
 On-chain (contrato)    agent_pkh en el datum + firma     ✅ Resuelto e inviolable
 Off-chain (API)        quién puede llamar a la API       ⚠️ API_AUTH_TOKEN opcional;
                                                             no hay token por agente
 Custodia de llaves     archivos en data/private/         🔒 Cuidalos (no van a git)
```

**Checklist para que solo tus agentes gasten:**
1. **On-chain (ya está):** `agent_pkh` en el datum + firma obligatoria.
2. **Off-chain:** proteger las llaves privadas, y si exponés la API fuera de tu compu, definir `API_AUTH_TOKEN`. Lo ideal sería además un token **por agente**, para que el agente A no pueda pedir pagos de la misión de B (hoy eso no existe en el código).
3. **Límite de daño:** aunque roben la llave de un agente, solo pueden pagar a los destinatarios de la lista, de a `max_payment` como máximo por pago, hasta el vencimiento y hasta vaciar esa misión. Y vos podés cerrarla en cualquier momento con Close. **Esa es la "correa".**

---

## 8. Mapa completo de lo que hiciste

```mermaid
flowchart TD
    A["1️⃣ just build<br/>compila el contrato"] --> B["2️⃣ .env con Demeter<br/>(ya lo tenías)"]
    B --> C["3️⃣ smoke-preprod.ts (1ª vez)<br/>crea 4 billeteras y se frena"]
    C --> D["4️⃣ Faucet<br/>tADA → Owner y Sponsor"]
    D --> E{"¿Owner ≥ 7 y<br/>Sponsor ≥ 10 tADA?"}
    E -- "No, esperá 1–2 min" --> D
    E -- "Sí" --> F["5️⃣ smoke-preprod.ts (2ª vez)<br/>CreateRoot → Pay → Close"]
    F --> G["6️⃣ Ver en preprod.cardanoscan.io<br/>y anotar los txHash"]
```

Podés correr el paso 5 todas las veces que quieras. Cada corrida gasta **~1,8 tADA en comisiones** (3 transacciones de ~0,6 tADA, medido en preprod); el capital vuelve al owner y el 1 tADA del pago queda en la billetera `recipient`, que también es nuestra. Con 10.000 tADA del faucet alcanza para más de mil corridas.

---

## 9. ¿Y el dashboard web en preprod?

Podés levantarlo con `./dev.sh` mientras `CHAIN_MODE=preprod`: la API se conecta a Demeter y verás el badge **PREPROD**.

**Pero ojo (estado del código al 11/12/2026):** los botones del dashboard (Create Root, Pay, Delegate, Close) usan todavía el armador de transacciones *simulado* (`off-chain/src/chain/builder.ts`), no el real con MeshJS (`mesh-builder.ts`). O sea: **en preprod esos botones no van a producir transacciones válidas en la red** (esperá errores al enviarlas). Es el pendiente "P0 — Cablear red Cardano real" del handoff (`docs/estados/handoff-estado-actual_11_12_26.md`, sección 5).

Hoy, **la prueba real en preprod es el script del paso 7.** Para la demo con el dashboard, usá modo local.

---

## 10. Problemas comunes

| Síntoma | Qué significa | Solución |
|---|---|---|
| `DEMETER_API_KEY is not configured` | El `.env` no tiene la key (o quedó vacía la última aparición) | Revisá que el bloque `##PREPROD` tenga `DEMETER_API_KEY=...` |
| `INDEXER_URL is not configured` | Falta la URL de Demeter | Igual que arriba, con `INDEXER_URL` |
| `403` / `Forbidden` / `Invalid project token` | Key equivocada o de otra red | Generá una key del puerto Blockfrost **Preprod** en Demeter |
| Se frena con `[ACTION REQUIRED]` | Falta tADA | Paso 6 (faucet). Esperá 1–2 min y reintentá |
| Mandaste tADA del faucet y sigue en 0 | Elegiste **Preview** en vez de **Preprod**, o todavía no se confirmó | Mirá la dirección en preprod.cardanoscan.io; si no está, pedí de nuevo en Preprod |
| `Timed out waiting for UTxO` o `not found on chain after N poll attempt(s)` | La red tardó más de lo que el script espera (hoy 3 min) | Mirá el txHash en el explorador: puede haber entrado igual. Si quedó una misión abierta sin cerrar, cerrala con `npx tsx src/cli/close-mission.ts --list` y después `... <txHash#index> --yes` (desde `off-chain/`). Sin `--yes` solo prueba, no envía nada |
| `BadInputsUTxO` / `Unknown transaction input` | Usaste una "moneda" (UTxO) que ya se gastó | Esperá 1 minuto (a que Demeter se actualice) y reintentá |
| `Cannot find module ... blueprint.generated` | No se compiló el blueprint | `just build` (paso 3) |
| Error de script / `ScriptFailure` | El contrato rechazó la transacción | ¡Esto es el contrato defendiéndose! Revisá si cambiaste reglas o el contrato sin recompilar |

---

## 11. Volver a modo local

En el `.env` de la raíz, comentá (con `#`) las 5 líneas del bloque `##PREPROD`. Así vuelven a ganar las de arriba (`CHAIN_MODE=devnet`, sin Demeter). No borres las billeteras de `data/private/preprod/`: las vas a reusar la próxima vez sin pedir faucet otra vez.

---

## 12. Mini-glosario

| Palabra | En criollo |
|---|---|
| **Preprod** | Cardano "de práctica", igual a la real pero con plata de juguete |
| **tADA / lovelace** | La plata de juguete. 1 tADA = 1.000.000 lovelace |
| **Mnemonic** | Las 24 palabras secretas = la llave maestra de una billetera |
| **Dirección (`addr_test1…`)** | Tu "CBU": se comparte para recibir |
| **UTxO** | Un "billete" en la blockchain. Para pagar, gastás billetes enteros y recibís vuelto |
| **Transacción (tx)** | Un movimiento firmado: qué billetes gasto, a quién van, quién firma |
| **txHash** | El número de comprobante de una transacción |
| **Fee** | La comisión que cobra la red |
| **Collateral** | Garantía que solo se pierde si el contrato falla (para que nadie spamee contratos rotos) |
| **Validador / contrato** | Programa en la blockchain que decide si se puede sacar plata de su dirección |
| **Datum** | Las reglas/datos pegados a la plata guardada en el contrato |
| **Redeemer** | La "orden" que se le da al contrato: *Pay*, *Close*, *Delegate*… |
| **Firma** | Prueba matemática de que el dueño de una llave privada aprobó la transacción. No se puede falsificar sin la llave |
| **pkh (`agent_pkh`, `owner_pkh`)** | La "huella" (hash) de una llave pública. El contrato la usa para saber quién tiene que firmar |
| **Mint / burn** | Crear / destruir un token. Acá el token es la "ficha" de cada misión |
| **Blueprint (`plutus.json`)** | El plano del contrato compilado que usa el código off-chain |
| **Demeter** | Servicio que te presta un nodo de Cardano por internet |
| **Faucet** | Canilla que regala tADA para pruebas |
| **Explorador (Cardanoscan)** | La página donde se ve todo lo que pasa en la blockchain |
