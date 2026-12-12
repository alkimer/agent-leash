# Agent-Leash

**Financial autonomy without losing control.**

*Autonomía financiera sin perder el control.*

At **Neurentia**, we built Agent-Leash so you can give an AI agent a budget on Cardano and decide in advance how it can spend it. The agent can pay approved recipients, delegate part of the budget to other agents and return unused funds when it finishes. The same rules apply regardless of the model or framework running the agent.

[Run locally](#run-locally) · [See the preprod transactions](#preprod-evidence) · [Explore the protocol](spec/mission.md) · [Read Neurentia’s pitch in Spanish](docs/pitch/PITCH.md)

## Would you let an AI agent do your shopping?

> “Buy three litres of milk, two kilos of beef, rice and cleaning supplies. Compare supermarket offers, use the discounts and arrange delivery for tomorrow morning. Keep the total under 100,000 pesos.”

How much access to your money would you give that assistant? A pricing error could blow the budget. A prompt injection on a product page could tell it to pay a different account.

**An agent’s decisions can be probabilistic. Its financial limits should be deterministic.**

With Agent-Leash, the shopping assistant still chooses the offers. You define a **mission** with a total budget, a limit per payment, approved recipient addresses and a deadline. You can let one agent handle groceries and another handle cleaning supplies. Each gets a share of the original budget and can only keep or tighten the parent’s spending rules.

If the assistant tries to pay an unlisted address, the Cardano validator rejects the transaction. If it buys the wrong item from an approved store within budget, the payment can still succeed. The contract checks payment terms. The shopping application must check the order.

The shopping request illustrates the use case. **The MVP runs on Cardano preprod with test ADA (tADA)** and uses custodial keys. It does not process pesos, integrate with supermarkets or settle purchases through x402. Mainnet is disabled.

## Why Cardano?

The Cardano Developer Portal describes [spending control](https://developers.cardano.org/x402/#spending-control) as a use case for holding a budget in a smart contract. Agent-Leash extends that idea to a tree of agents. Each mission has its own locked balance and policy. Delegating funds reduces the parent’s balance, and every payment or delegation must satisfy the validator.

**A completed example on preprod** is the [NAVIDAD-2026 mission tree](docs/actividades/al-10-cascada-asincrona-durable-2026-12-12.md). Across eight closures, the Treasury received 150 tADA back and the service revoked eight mission credentials. The [final root transaction](https://preprod.cardanoscan.io/transaction/ac32d79a7ae7e2cb7b4a3a707c61a69d1b32c4d6991ae170e82b082e84acd936) returned the last 80 tADA.

## Run locally

From the repository root on Linux, with Node.js 22+, npm, `just`, `curl` and `setsid` installed, run

```bash
just frontend
```

Open the [dashboard](http://127.0.0.1:5173) and check [API health](http://127.0.0.1:3001/api/health). With no configuration, you get a local simulator. The launcher installs missing dependencies, bundles the committed blueprint, checks the ports and verifies the API’s network and mode. It starts the API and web app. MCP runs separately.

- Use the **client portal** (RT-10) to create a root mission, set a payment cap and maximum delegation depth, inspect Treasury and Sponsor balances and follow the mission tree.
- Use the **operator dashboard** to inspect wallets, payments, operations and fees. Follow a pending close by its operation ID.
- Run `just frontend-status` to check the processes or `just frontend-stop` to stop them. Logs are in `logs/api.log` and `logs/frontend.log`. Set `PORT` or `WEB_PORT` to change ports.

### Try a mission without funding a wallet

After the launcher installs dependencies, run this in a second terminal from the repository root.

```bash
cd off-chain
CHAIN_MODE=memory npx tsx src/cli/demo.ts
```

The demo starts with 100 tADA, allocates 40, 30 and 10 to three children and keeps 20 at the root. One child delegates 15 to a grandchild. After three payments the five missions hold **88 tADA** in total. Look for six rejected operations, including an over-limit payment and an attempt to widen a child’s policy.

The CLI uses its own in-memory database and exercises individual transactions. Its root close leaves children active. To see the **automatic branch closure** that the API coordinates, run the [Yaci integration test](#build-and-test) or follow the [preprod example](#preprod-evidence).

### Prerequisites and tested versions

| Tool | Version used | Needed for |
|---|---|---|
| Node.js | `v24.13.1` (>= 22 LTS required) | API, dashboard, tests, CLI |
| npm | `11.8.0` | dependencies |
| `just` | `1.59.0` | `just build` / `just test` / `just frontend` |
| Aiken | `v1.1.24+bacbeb3` | compiling the validators (`just build`) |
| Docker + Yaci DevKit | `yaci-devkit` CLI | local devnet integration test only |

`blueprint/plutus.json` is committed, so `just frontend` works **without Aiken**. Aiken is
needed to rebuild the validators. Full setup guide (Spanish):
[`docs/instalacion-local.md`](docs/instalacion-local.md).

### Configuration (RT-12, RT-13)

Copy [`.env.example`](.env.example) to `.env` and fill in only what you need. Without a
`.env` the launcher starts in the in-memory simulator with safe defaults.

```bash
cp .env.example .env
```

| Variable | Meaning |
|---|---|
| `CHAIN_MODE` | `memory` (simulator, default), `yaci` (local devnet), `preprod` (public testnet). Any other value aborts the start. `mainnet` is rejected. |
| `NETWORK` | `devnet` or `preprod`; must agree with `CHAIN_MODE`. |
| `HOST` / `PORT` | API bind address. The dev proxy and the launcher read the same two keys. |
| `DEMETER_API_KEY` | **Externally supplied** preprod provider key (RT-13). Never committed, never printed. |
| `DEPLOYMENT_MANIFEST` | `./config/preprod.json` or `./config/devnet.json` — script hash, address and caps. |
| `DB_PATH` | SQLite file; `:memory:` for throwaway runs. |

### Local preprod setup

Start with the default simulator to check the dashboard. Use a separate installation and database for preprod. Set `CHAIN_MODE=preprod`, `NETWORK=preprod`, `DEPLOYMENT_MANIFEST=./config/preprod.json`, a persistent `DB_PATH`, your preprod `INDEXER_URL` and provider key. Set `KEY_ROOT_SECRET_FILE` to the absolute path of the external custody key file, readable only by its owner (0600).

For an existing installation, restore the matching external key. Replacing it prevents access to the encrypted roots. For a new installation, generate a random 32-byte key encoded as hexadecimal outside the repository and keep a separate offline copy. Never share custodial wallets between two running installations.

Run `just frontend`. When prompted locally, enter the operator credential configured via `API_AUTH_TOKEN` or generated at `data/private/preprod/admin-api-token`. The credential is held in browser memory until sign-out or reload. Never paste a provider key or custody key into the dashboard. A funded test Treasury and Sponsor are required to execute transactions. Use the Yaci integration command below for a disposable end-to-end run.

---

## How a mission works

| Action | Who initiates it | Effect |
|---|---|---|
| `CreateRoot` | Client | The Treasury locks the budget. The contract records the policy and return address and mints a unique mission token. |
| `Pay` | Authorised client or agent | The agent key signs a payment to an approved address. The validator checks the amount, deadline and remaining balance. |
| `Delegate` | Authorised client or agent | A parent with delegation enabled can allocate funds to 1–4 children per transaction, up to depth 4. Each inherits the return address. |
| `Close` | Client or the mission’s own agent | The service closes open descendants first. Each confirmed closure burns that mission’s token, returns its remaining funds and triggers credential revocation. |

The **on-chain token** identifies a mission. The **API credential** lets an agent request actions. The service holds the signing keys. In a sponsored transaction the Sponsor supplies fee inputs and collateral.

### Autonomous closure and recovery

An agent can finish when its objective is complete or it cannot continue. Its credential can target only its own mission. Closing that mission also closes its open descendants. The agent cannot select a child, parent, sibling or another organisation’s mission as a separate close target.

1. The service checks the caller’s authority and plans the branch from the leaves up. The custodial owner key signs each close. The return address is fixed in the original mission data.
2. Each transaction consumes one mission. Confirmed closures stand even if a later node stalls. An uncertain child pauses its ancestors while the coordinator checks the chain.
3. With `async: true`, a pending request returns HTTP 202. Follow the same UUID with `GET /api/operations/:operationId` or MCP `get_operation`. The coordinator can resume after a restart. Once a mission credential is revoked, its authorised client can still check the outcome.

Expiry stops payments and delegation. The remaining balance stays locked until closure. See [ADR-003](docs/adr/ADR-003-autocierre-de-mision.md) and the [client access model](spec/clients.md).

### Validator invariants

The IDs below follow [the mission specification](spec/mission.md). The CLI labels its negative checks `NEG-1` through `NEG-6` and names the relevant invariant in each result.

| Id | Invariant |
|---|---|
| INV-01 | One authentic mission input per spending transition. |
| INV-02 | Delegation never widens policy and never exceeds `max_depth`. |
| INV-03 | Only `agent_pkh` can `Pay`/`Delegate`; only `owner_pkh` can `Close`. *Which API principal may request a close is backend policy ([ADR-003](docs/adr/ADR-003-autocierre-de-mision.md) §2.1); on chain all of them sign with the same custodial owner key.* |
| INV-04 | Payments respect cap, allowlist and expiry. |
| INV-05 | Exact lovelace conservation in Pay/Delegate; full return on Close. |
| INV-06 | Token identity: one token per mission, minted and burned exactly once. |
| INV-07 | The mission’s own agent key is excluded from the recipient list (ADR-001 D1). |

## Architecture and trust model

```
agent-leash/
├── on-chain/      Aiken validators — the enforcement boundary (mission.ak + lib/mission/)
├── blueprint/     CIP-57 blueprint (plutus.json): the on-chain → off-chain contract
├── off-chain/     TypeScript (MeshJS): chain engine, REST API, MCP server, CLI, dashboard
│   ├── src/chain/     transaction building, codec, custody, signing
│   ├── src/api/       REST API + authorization
│   ├── src/mcp/       MCP server (stdio + Streamable HTTP) for LLM agents
│   ├── src/storage/   SQLite (missions, operations, credentials, key roots)
│   └── frontend/      React + Vite dashboard
├── devnet/        Yaci DevKit local chain
├── spec/          Protocol specification (reviewed against the code)
└── docs/          ADRs, deployment, guides (mostly Spanish)
```

The Aiken validator checks spending rules against the mission data stored on Cardano. The service authenticates callers, manages signing keys, assigns a fresh agent key to each mission and tracks operations in SQLite. The [protocol specification](spec/mission.md) maps each guarantee to its enforcement layer.

## Deployed contract on preprod (RT-09)

| Field | Value |
|---|---|
| Network | `preprod` |
| Script hash / policy id | `0dcd746e9d74226b90183715d6db6c9b5fb5e68ef5841e80bb15d6e1` |
| Script address | `addr_test1wqxu6arwn46zy6usrqm3t4kmdjd4ld0x3m6cg85qhv2adcge4xw3t` |
| Blueprint hash | `eea25dbd13e4c1d2f98edf51d10118a7dd34fd530ab621b600b1b9079c7c39c0` |
| Manifest | [`config/preprod.json`](config/preprod.json) |

The team verified the compiled artifact on 12 December 2026.

- `just build` with Aiken `v1.1.24+bacbeb3` on a clean clone produces a `blueprint/plutus.json`
  that is **byte-identical** to the committed one (`sha256 3d417881…79799`) — the build is
  reproducible.
- The `mission.mission` validator in that blueprint reports script hash
  `0dcd746e9d74226b90183715d6db6c9b5fb5e68ef5841e80bb15d6e1`, matching the table and
  `config/preprod.json`.
- The script address in the table is exactly the bech32 enterprise-script address of that
  hash on a testnet (`addr_test`, header `0x70`), derived independently.

> `blueprintHash` uses the JSON serialization digest. The byte-for-byte comparison
> above uses the SHA-256 of the file produced by the Aiken build.
>
> The validator includes INV-07 (the agent key is excluded from its own mission’s payees), introduced by
> [ADR-001](docs/adr/ADR-001-modelo-custodio.md) D1.

## Preprod evidence

These transactions come from several runs on the script above (RT-08). The team verified their contract validity through Demeter on 12 December 2026.

| Step | Block | Fee (tADA) | Transaction |
|---|---|---|---|
| CreateRoot — locks budget, mints 1 mission token | 5517022 | 0.595557 | [`e0cdb2a5…b1fdf`](https://preprod.cardanoscan.io/transaction/e0cdb2a5048ee0bf8dd73298ade18c28a85e5754d742ff5becc7aa9b993b1fdf) |
| Pay — agent pays an allowlisted recipient | 5517023 | 0.593706 | [`37d9fd78…eda8f`](https://preprod.cardanoscan.io/transaction/37d9fd787cf8c487aca8ec8efe315d82f8c65a308e02fd27ffd9927eb74eda8f) |
| **Delegate — mints 4 child mission tokens** | 5518613 | 1.087024 | [`c892b0ff…97995`](https://preprod.cardanoscan.io/transaction/c892b0ff02059df54f50c7a93257b008a80e4d0f56e88e966824d258f9e97995) |
| **Delegate — mints 3 child mission tokens** | 5518615 | 0.969898 | [`34246653…eb3e6`](https://preprod.cardanoscan.io/transaction/34246653f6a948f0fbf6dbabad8540a160e4e73c2a6da9a12e9fdcf0c60eb3e6) |
| Close — remainder returns to the Treasury, token burned | 5517024 | 0.598424 | [`e70433b1…05345`](https://preprod.cardanoscan.io/transaction/e70433b158f110514991778c4532cf7e911ef087369848e089b332f4b3605345) |
| Recovery CLI — closes a mission without API or database, token burned | 5517038 | 0.59–0.60 | [`2bfc5c8e…2189e`](https://preprod.cardanoscan.io/transaction/2bfc5c8e96f4406f58d123a5f224823a26a761233035aa2c7fa0641099c2189e) |

### Closing a branch on preprod

The two delegations above created seven children under NAVIDAD-2026. Five nodes had already closed when the team requested closure of the remaining branch. The last three transactions took about 126 seconds in total.

| Mission | Block | Returned to Treasury | Fee | Transaction |
|---|---:|---:|---:|---|
| Heladera | 5521213 | 10 tADA | 0.592348 tADA | [bc4be66c…](https://preprod.cardanoscan.io/transaction/bc4be66c9f2fdd2df2cbf32252250858fd18df18f21654e2d212e3148a36a4b6) |
| Licuadora | 5521216 | 10 tADA | 0.591917 tADA | [f821e12b…](https://preprod.cardanoscan.io/transaction/f821e12b27ae07a99ac7dc21dd2cb62366ca66f64842ef0a3fe796d03179b64b) |
| Root | 5521217 | 80 tADA | 0.591856 tADA | [ac32d79a…](https://preprod.cardanoscan.io/transaction/ac32d79a7ae7e2cb7b4a3a707c61a69d1b32c4d6991ae170e82b082e84acd936) |

The [closure record](docs/actividades/al-10-cascada-asincrona-durable-2026-12-12.md) documents the eight credential revocations and the 150 tADA returned across all eight closures. Transaction hashes establish ledger activity. The dashboard and MCP have separate integration tests.

The separate CreateRoot/Pay/Close run used a 5 tADA budget, a 2 tADA per-payment cap and a 1 tADA payment. When replaying it in the simulator, use at least 1.5 tADA for the payment because the [simulated builder](off-chain/src/chain/builder.ts) uses a fixed minimum.

<details><summary>Earlier run on a previous script version (before INV-07)</summary>

Script `fd9e98f6379fa3fecc2cd5b0101329f06c375ab5a2c552263812034a`:
CreateRoot [`97ef0816…`](https://preprod.cardanoscan.io/transaction/97ef0816ccd916258b09f69575945816bdc71d2f33132c1196b262ebb26aa968),
Pay [`5afc7909…`](https://preprod.cardanoscan.io/transaction/5afc79098be69240c012fe5675d49136c117eff0c23b030639d4ff48bea2beb3),
Close [`598a40b4…`](https://preprod.cardanoscan.io/transaction/598a40b4c41c2c5f3fab4e3b1ae246835535417c6c68a923f6e0fe292efc2321).
These do **not** correspond to the script in the table above.
</details>

---

## Dashboard

The dashboard is a React + Vite application in `off-chain/frontend/`.

- **Demo Client Portal (default entry):** Opens on a client selector screen (`Select Client`, hiding active mission counts until signed in). Choosing an organization prompts for the demo UI password (`1234`, for demo convenience only) and opens the minimalist **Client Portal** (`Simple View` by default, with an **Advanced Mode** toggle for Cardano addresses, UTxOs, and Cardanoscan explorer links). Clients can view Treasury & Sponsor balances, inspect/rotate/copy their `TOKEN_CLIENTE` (`al_cli_…`), inspect hierarchical Root Mission / Sub-Mission cards (including **Spendable** and **Refundable deposit (min-UTxO)**), copy or issue `TOKEN_MISSION` credentials for AI agents, create Root Missions (including `Max Depth`), inspect movements by mission/destination, and close missions. Direct `Pay` and `Delegate` buttons are hidden in Client Portal because autonomous AI agents execute payments and delegations using `TOKEN_MISSION`.
- **Debug / Operator Mode:** Clicking the bug icon in the top bar toggles full operator mode, revealing the `Operación`, `Clients`, `Vendors`, `Debug · Client Wallets` (scoped to the selected client), and `Agent-Leash Wallets` (featured Distributor funding wallet, auxiliary house wallets, and on-chain/top-up transaction history via `GET /api/admin/house-wallets/transactions`) tabs, as well as `?view=ops` / `#ops` / `?view=house` direct URLs.

Run it locally with `just frontend` (above); it connects to whichever network `.env`
selects, and the launcher refuses to announce it as ready unless the API reports the
expected network.

**Evaluator access.** The local dashboard can use an explicit operator credential when the API requires Bearer auth.
For a hosted demo the team must separately verify the deployment's access controls before
sharing a URL or issuing credentials. See [deployment guide](docs/deploy-vps.md).
Do not assume that building this repository changes an existing reverse proxy.

---

## Build and test (RT-05, RT-06, RT-07)

For a clean clone, install both sets of dependencies first. The following commands cover RT-05 through RT-07.

```bash
(cd off-chain && npm ci)
(cd off-chain/frontend && npm ci)
just build    # Aiken validators → blueprint/plutus.json, then the off-chain library
just test     # blueprint, Aiken tests, off-chain suite, then the devnet integration test
```

Narrower targets: `just build-on-chain`, `just test-on-chain`, `just build-off-chain`,
`just test-off-chain`, `just test-integration` (needs Docker + Yaci DevKit).

To run the backend and dashboard checks without a local indexer, start at the repository root.

```bash
CHAIN_MODE=memory INDEXER_URL= just test-off-chain
(cd off-chain && npm run typecheck)
(cd off-chain/frontend && npm run build)
```

Validator tests written by the team live in `on-chain/lib/mission/*.ak` and
`on-chain/validators/mission.ak` (the 5 GiftCard tests belong to the scaffold's worked
example, not to this protocol). Off-chain tests cover the chain engine, API authorization,
storage, MCP, the security invariants and the full mission flow.

### Measured results

The [12 December 2026 verification record](docs/actividades/verificacion-p1-2026-12-12.md) reports the following results for commit `56b5df3` in a clean clone.

| Suite | Result |
|---|---|
| Aiken | 83 checks, including 5 from the GiftCard example |
| Backend in memory | 218 passed, 3 skipped |
| Backend with Yaci | 220 passed, none skipped |
| Dashboard | 43 passed in each phase |

Run `CARDANO_INIT_REQUIRE_DEVNET=1 just test-integration` to require a live Yaci devnet. Check `devnet/.mission-yaci-run.json` for `skipped: false`. In the recorded run, T22 received HTTP 202 and confirmed both nodes of the asynchronous branch. The validator rejected a payment above the child’s cap. The transaction builder rejected an attempt to close the root with the child’s token.

## Interfaces

**REST API** — `off-chain/src/api/`, served at `/api`. `GET /api/health` reports `ok`, the
network and the chain mode; the launcher uses it as a real readiness check.

**MCP server** — `off-chain/src/mcp/`, both stdio and Streamable HTTP, so an LLM agent can
operate a mission directly. Capabilities depend on the presented credential
([ADR-002](docs/adr/ADR-002-tokens-por-mision.md), [ADR-003](docs/adr/ADR-003-autocierre-de-mision.md)):

| Credential | Tools |
|---|---|
| `TOKEN_CLIENTE` (`al_cli_…`) | `create_mission`, `list_missions`, `get_mission`, `close_mission`, `revoke_mission_token`, `rotate_mission_token`, `get_balance`, `get_operation`, `get_exposure`, `delegate_budget`, `pay`, `list_operations`, `list_providers` |
| `TOKEN_MISSION` (`al_msn_…`) | `get_mission`, `get_exposure`, `delegate_budget`, `pay`, `close_mission` (own mission only), `get_operation`, `get_missions`, `list_operations`, `list_providers` |

For retryable `create_mission` calls, supply the same `operationId` and absolute `expiryMs`.
After a self-close revokes the mission token, the authorized client can read the final status.
The browser keeps outstanding creation and delegation requests in session storage, including
the absolute deadline. A lost response triggers a lookup using the original UUID.
Never include credentials in free-text fields.

Tokens are shown once, stored only as SHA-256 hashes, and scoped to one organization.
`purchase` / x402 is **disabled** for this delivery and is not offered as a capability.

---

## Neurentia and the business model (RT-14, RT-17)

We’re **Ariel Niz** and **Marco Ustarroz**, the two engineers behind **Neurentia**. We build tools that let AI agents act on behalf of people and businesses. We started this hackathon with little Cardano experience and used AI agents to help build Agent-Leash.

Our first prospective customers are businesses that let agents buy services or supplies. A purchasing team could approve vendors and budgets once, then review payments and recover unused funds across many agents. The value we want to test is how much manual approval work this saves while keeping spending within policy.

We plan to test **SaaS subscriptions per organisation**, optional ADA provisioning and enterprise integration services. A pilot would measure approval time saved, completed missions per customer, network fees, custody costs and support time. Subscriptions and services must cover those costs for the model to be sustainable. Pricing is simulated and commercial demand is unvalidated.

A root with four open children needs five close transactions. Using the [preprod samples](#preprod-evidence), creation (0.595557), one payment (0.593706), one four-child delegation (1.087024) and five closes at 0.598424 each total **5.268407 tADA across eight transactions**. This estimate combines different runs. Test ADA has no cash value. Returned funds belong to the client.

Our longer-term ambition is to connect buyers, suppliers and financial service providers in the agent economy, much as Mercado Pago connects participants in digital commerce. Our next steps are to validate the business with customers and work with Cardano specialists on production security.

[Read the original Neurentia pitch in Spanish](docs/pitch/PITCH.md).

## Pre-existing and open-source components (RT-15)

Everything below pre-existed this hackathon and is **not** work produced during the event.
It is listed so the jury can separate it from the team's contribution.

| Component | Version | License | What it provides | How it is used |
|---|---|---|---|---|
| [`cardano-init`](https://github.com/input-output-hk/cardano-init) scaffold | generator output of 10/12/2026 | Apache-2.0 (upstream) | Repository layout, root `Justfile`, `AGENTS.md`, the blueprint/`.env` interface contract | First commit of this repository (`aa94b982`); the structure and the interface contract are kept |
| GiftCard worked example | shipped with the scaffold | Apache-2.0 (upstream) | `on-chain/validators/giftcard.ak`, `off-chain/src/contract.ts`, `src/cli.ts` and their tests | **Left untouched as the scaffold's example.** The protocol is in `mission.ak`; the GiftCard tests are not ours |
| [`ContractsLibrary` (contracts-library-aiken)](https://github.com/input-output-hk/contracts-library) | `v0.2.0` | Apache-2.0 | `contracts_library/authorization.is_authorized` | Every signature check of the mission validator (`on-chain/lib/mission/policy.ak:7,19–23`) |
| [Aiken](https://aiken-lang.org) + `aiken-lang/stdlib` | `v1.1.24+bacbeb3`, stdlib `v4.0.0` | Apache-2.0 | Validator language, compiler, test runner, CIP-57 blueprint | All on-chain code |
| [MeshJS](https://meshjs.dev) (`@meshsdk/core`) | `2.0.1` | Apache-2.0 | Transaction building, serialization, providers, key derivation | `off-chain/src/chain/` |
| [Yaci DevKit](https://devkit.yaci.xyz) | `@bloxbean/yaci-devkit` | Apache-2.0 (upstream) | Local throwaway Cardano devnet | `devnet/`, `just test-integration` |
| [Model Context Protocol SDK](https://github.com/modelcontextprotocol) | `^1.32.2` | MIT | MCP server transports | `off-chain/src/mcp/` |
| Express, better-sqlite3, Zod, React, Vite, Vitest, tsx, TypeScript | see `package.json` | MIT | API, storage, validation, UI, tests | throughout `off-chain/` |
| [Demeter](https://demeter.run) | hosted service | — | Blockfrost-compatible preprod endpoints | preprod provider (key supplied externally) |

**Built by the team during the hackathon:** the `mission` validator and its library
(`on-chain/validators/mission.ak`, `on-chain/lib/mission/{accounting,identity,policy,types}.ak`)
with its Aiken tests; the whole off-chain protocol engine (codec, transaction builders,
custody, HD sponsor, settlement), the REST API and its authorization model, the MCP server,
the SQLite storage layer, the CLI tools (smoke, recovery, demo, fixtures), the React
dashboard, the specification in `spec/`, the ADRs, and the delivery tooling (`dev.sh`,
`deploy-vps.sh`, `db-snapshot.sh`).

Licenses are reproduced from each project's own metadata (`aiken.toml`, `package.json`,
bundled `LICENSE` files). This repository does not yet declare a license of its own.

---

## Trust and limitations

- **Custody.** Agent-Leash holds the Treasury, Sponsor, Distributor and mission keys. Preprod encrypts root seeds in SQLite with an external key. The service controls access to wallets outside the contract. Production use would require stronger key management, recovery and rotation procedures, and independent review. See [ADR-001](docs/adr/ADR-001-modelo-custodio.md).
- **Spending policy.** The cap applies to each payment. Repeated valid payments can consume the budget. The owner must vet recipient addresses. The validator excludes the mission’s own agent key but cannot identify a second address controlled by the same person.
- **Settlement.** Operations on the same mission compete for one unspent output. For an uncertain creation, payment or delegation, check the original ID before retrying. The service supports `POST /api/operations/:operationId/reconcile`. The simulator approximates fees and minimum outputs.
- **Service delivery.** Direct payments work. The provider catalogue is a registry. The `purchase` route returns `X402_DISABLED`. Treasury consolidation has a REST recovery test with a simulated provider and is absent from the MCP catalogue.
- **Deployment.** For a hosted demo, verify the deployment’s access controls before sharing the URL or credentials. See the [deployment guide](docs/deploy-vps.md).

## Documentation

| Document | Contents |
|---|---|
| [`spec/mission.md`](spec/mission.md) | Validator rules, datum, redeemers, invariants |
| [`spec/clients.md`](spec/clients.md) | Credentials, custody and access model (Spanish) |
| [`docs/adr/ADR-001-modelo-custodio.md`](docs/adr/ADR-001-modelo-custodio.md) | Custodial model (Spanish) |
| [`docs/adr/ADR-002-tokens-por-mision.md`](docs/adr/ADR-002-tokens-por-mision.md) | Per-mission tokens and scopes (Spanish) |
| [`docs/adr/ADR-003-autocierre-de-mision.md`](docs/adr/ADR-003-autocierre-de-mision.md) | Agent self-close (Spanish) |
| [`docs/pitch/PITCH.md`](docs/pitch/PITCH.md) | Neurentia’s pitch and business vision (Spanish) |
| [`docs/instalacion-local.md`](docs/instalacion-local.md) | Full local setup (Spanish) |
| [`docs/guia-preprod-paso-a-paso.md`](docs/guia-preprod-paso-a-paso.md) | Historical CLI walkthrough (Spanish, use the configuration above) |
| [`docs/deploy-vps.md`](docs/deploy-vps.md) | Deployment, authenticated access, evaluator channel (Spanish) |
| [`AGENTS.md`](AGENTS.md) | Component contract and rules for coding agents |
| [Verification record](docs/actividades/verificacion-p1-2026-12-12.md) | Clean-clone results and test scope (Spanish) |
| [NAVIDAD-2026](docs/actividades/al-10-cascada-asincrona-durable-2026-12-12.md) | Preprod branch closure and recovery (Spanish) |
