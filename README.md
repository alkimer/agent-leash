# Agent-Leash

**A budget leash for autonomous agents: a client locks a budget on Cardano, and an AI agent can spend it only within rules the on-chain validator enforces — per-payment cap, recipient allowlist, expiry, delegation depth — and can never redirect the remainder.**

## The problem

Giving an autonomous agent a payment method today means giving it a key, an API key or a
card, and trusting prompt-level instructions to hold. Nothing stops a confused or
compromised agent from paying the wrong party, paying the wrong amount, or draining the
account. Reviewing every payment by hand removes the point of autonomy.

Agent-Leash replaces that trust with **budget-scoped authority enforced by a validator**. A
client locks tADA at a script address with a datum that states the rules. A per-mission key
can spend from it — a cap per payment, a closed recipient allowlist, an expiry, and the
right to split the budget into *stricter* child missions for sub-agents. The agent decides
*when* it is done and can close its own mission; it can never decide *where* the money goes,
because the return address lives in the datum
([ADR-003](docs/adr/ADR-003-autocierre-de-mision.md) §2.3).

> ### Honest status · read this first
>
> - **Cardano `preprod` testnet only.** Mainnet is prohibited in this MVP. No real value moves.
> - **Custodial MVP.** Agent-Leash holds the client's keys ([ADR-001](docs/adr/ADR-001-modelo-custodio.md)).
>   Preprod stores encrypted roots in SQLite and requires an external encryption key.
>   Hardware-backed custody, key rotation and independent review remain prerequisites for real value.
> - **x402 is not operational.** The `purchase` path returns `X402_DISABLED` and is disabled
>   for this delivery. The provider catalogue is a registry, not a marketplace.
> - **The in-memory chain is a simulator**, not Cardano. Results from `CHAIN_MODE=memory`
>   are not chain evidence.
> - See [Limitations](#limitations) for the full list. Nothing below is claimed as verified
>   unless a command or a transaction hash backs it.

---

## Quick start — one command (RT-11)

From the repository root:

```bash
just frontend
```

That single command prepares everything a clean clone needs and then reports availability:

1. checks prerequisites (Node.js >= 22, npm, curl);
2. installs backend and frontend dependencies if they are missing or stale;
3. **generates `off-chain/src/blueprint.generated.ts`** with the project's own recipe
   (`npm run bundle-blueprint`) — that module is a build artifact, is not in Git, and the
   chain codec imports it, so without this step a fresh clone cannot start at all;
4. validates the chain mode and **fails closed** on an unknown value (never silently falls
   back to the simulator);
5. checks for the blueprint, provider key and external custody encryption configuration in `preprod`,
6. checks that the ports are free **without killing any process it did not start**;
7. waits for `/api/health` and verifies the API reports the **expected network and mode**
   before announcing that the stack is up.

```
API        http://127.0.0.1:3001        (REST; /api/health)
Dashboard  http://127.0.0.1:5173        (Vite dev server, proxies /api to the API)
Stop       just frontend-stop           (stops only what it started)
Status     just frontend-status
Logs       tail -f logs/api.log logs/frontend.log
```

Override ports with `PORT=` / `WEB_PORT=`. If a port is taken by a foreign process the
command aborts and names the PID instead of killing it.

### Prerequisites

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
| `CHAIN_MODE` | `memory` (simulator, default), `yaci` (local devnet), `preprod` (real network). Any other value aborts the start. `mainnet` is rejected. |
| `NETWORK` | `devnet` or `preprod`; must agree with `CHAIN_MODE`. |
| `HOST` / `PORT` | API bind address. The dev proxy and the launcher read the same two keys. |
| `DEMETER_API_KEY` | **Externally supplied** preprod provider key (RT-13). Never committed, never printed. |
| `DEPLOYMENT_MANIFEST` | `./config/preprod.json` or `./config/devnet.json` — script hash, address and caps. |
| `DB_PATH` | SQLite file; `:memory:` for throwaway runs. |

### Local preprod setup

Start with the default simulator to check the dashboard. Use a separate installation and database for preprod. Set `CHAIN_MODE=preprod`, `NETWORK=preprod`, `DEPLOYMENT_MANIFEST=./config/preprod.json`, a persistent `DB_PATH`, your preprod `INDEXER_URL` and provider key. Set `KEY_ROOT_SECRET_FILE` to the absolute path of the external custody key file, readable only by its owner (0600).

For an existing installation, restore the matching external key. Replacing it prevents access to the encrypted roots. For a new installation, generate a random 32-byte key outside the repository and keep a separate offline copy. Never share custodial wallets between two running installations.

Run `just frontend`. When prompted locally, enter the operator credential configured via `API_AUTH_TOKEN` or generated at `data/private/preprod/admin-api-token`. The credential is held in browser memory until sign-out or reload. Never paste a provider key or custody key into the dashboard. A funded test Treasury and Sponsor are required to execute transactions. Use the Yaci integration command below for a disposable end-to-end run.

---

## Mission flow

```
  Client (custodial Treasury)                Agent (per-mission key)             Sponsor
          │                                           │                             │
          │ 1. CreateRoot ───────────────────────────────────────────────────────▶  │ pays fees
          │    locks budget + mints 1 mission token at the script address            │ + collateral
          │                                           │                             │
          │                       2. Pay ─────────────▶ recipient on the allowlist, ≤ cap
          │                                           │
          │                       3. Delegate ────────▶ child missions with STRICTER rules
          │                                           │   (new token each, depth+1)
          │                                           │
          │ 4. Close ◀──────────── or self-close ─────┤ remainder always returns to
          │    token burned        (ADR-003)          │ owner_return_address in the datum
```

- **One mission input per transaction.** The service closes the subtree from leaves to root.
  Each confirmed node burns one token, returns funds to its fixed beneficiary and revokes its
  credential. An uncertain child pauses its ancestors. An asynchronous request returns HTTP 202
  while work remains. Follow the same UUID with `get_operation` or `GET /api/operations/:operationId`.
  See [ADR-003 §2.2](docs/adr/ADR-003-autocierre-de-mision.md).
- **Self-close is deliberate** and is the product's differentiator: an autonomous agent
  finishes its own mission without a human in the loop, while the destination of the funds
  stays fixed by the datum.
- Protocol specification: [`spec/mission.md`](spec/mission.md) (validator rules and
  invariants) and [`spec/clients.md`](spec/clients.md) (credentials and custody).

### Invariants — one single numbering

`spec/mission.md` is the only authoritative numbering. Code and demos refer to these ids — the
CLI demo's negative checks are labelled `NEG-1…NEG-6` and each one names the spec invariant it
exercises, so no second numbering exists:

| Id | Invariant |
|---|---|
| INV-01 | One authentic mission input per spending transition. |
| INV-02 | Delegation never widens policy and never exceeds `max_depth`. |
| INV-03 | Only `agent_pkh` can `Pay`/`Delegate`; only `owner_pkh` can `Close`. *Which API principal may request a close is backend policy ([ADR-003](docs/adr/ADR-003-autocierre-de-mision.md) §2.1); on chain all of them sign with the same custodial owner key.* |
| INV-04 | Payments respect cap, allowlist and expiry. |
| INV-05 | Exact lovelace conservation in Pay/Delegate; full return on Close. |
| INV-06 | Token identity: one token per mission, minted and burned exactly once. |
| INV-07 | An agent can never be its own payee (ADR-001 D1). |

`npx tsx src/cli/demo.ts` prints, for example,
`[PASS] NEG-2 / INV-04 (Amount > cap): rejected (MAX_PAYMENT_EXCEEDED)`.

---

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

**What the chain enforces** (cannot be bypassed by the API, the UI or an agent): single
authentic mission input, per-payment cap, recipient allowlist, expiry, delegation that only
narrows policy, depth limit, exact value conservation, one-token-per-mission minting and
burning, and the agent-is-not-payee rule.

**What the off-chain service enforces** (and therefore must be trusted): authorization of
each API/MCP call, custody of client keys, idempotency of operations, and bookkeeping.
A defect here cannot move funds outside the datum's rules, but it can refuse service or
mis-record state.

**What is explicitly trusted today:** Agent-Leash as custodian of client Treasury, Sponsor,
per-mission and Distributor keys. That is the central limitation of the MVP, see
[ADR-001](docs/adr/ADR-001-modelo-custodio.md).

---

## Deployed contract on preprod (RT-09)

| Field | Value |
|---|---|
| Network | `preprod` |
| Script hash / policy id | `0dcd746e9d74226b90183715d6db6c9b5fb5e68ef5841e80bb15d6e1` |
| Script address | `addr_test1wqxu6arwn46zy6usrqm3t4kmdjd4ld0x3m6cg85qhv2adcge4xw3t` |
| Blueprint hash | `eea25dbd13e4c1d2f98edf51d10118a7dd34fd530ab621b600b1b9079c7c39c0` |
| Manifest | [`config/preprod.json`](config/preprod.json) |

**Verified on 12/12/2026 against the compiled artifact**, not just copied from a document:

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
> The validator includes INV-07 (an agent can never be its own payee), introduced by
> [ADR-001](docs/adr/ADR-001-modelo-custodio.md) D1.

## On-chain evidence (RT-08)

Verified against preprod on 12/12/2026 via a Demeter provider; every transaction below
exists with `valid_contract = true`.

| Step | Block | Fee (tADA) | Transaction |
|---|---|---|---|
| CreateRoot — locks budget, mints 1 mission token | 5517022 | 0.59–0.60 | [`e0cdb2a5…b1fdf`](https://preprod.cardanoscan.io/transaction/e0cdb2a5048ee0bf8dd73298ade18c28a85e5754d742ff5becc7aa9b993b1fdf) |
| Pay — agent pays an allowlisted recipient | 5517023 | 0.59–0.60 | [`37d9fd78…eda8f`](https://preprod.cardanoscan.io/transaction/37d9fd787cf8c487aca8ec8efe315d82f8c65a308e02fd27ffd9927eb74eda8f) |
| **Delegate — mints 4 child mission tokens** | 5518613 | 1.087024 | [`c892b0ff…97995`](https://preprod.cardanoscan.io/transaction/c892b0ff02059df54f50c7a93257b008a80e4d0f56e88e966824d258f9e97995) |
| **Delegate — mints 3 child mission tokens** | 5518615 | 0.969898 | [`34246653…eb3e6`](https://preprod.cardanoscan.io/transaction/34246653f6a948f0fbf6dbabad8540a160e4e73c2a6da9a12e9fdcf0c60eb3e6) |
| Close — remainder returns to the Treasury, token burned | 5517024 | 0.59–0.60 | [`e70433b1…05345`](https://preprod.cardanoscan.io/transaction/e70433b158f110514991778c4532cf7e911ef087369848e089b332f4b3605345) |
| Recovery CLI — closes a mission without API or database, token burned | 5517038 | 0.59–0.60 | [`2bfc5c8e…2189e`](https://preprod.cardanoscan.io/transaction/2bfc5c8e96f4406f58d123a5f224823a26a761233035aa2c7fa0641099c2189e) |

**Delegation is the differentiator**: the two transactions above split a budget into 4 and 3
child missions, each with its own token, its own key and strictly narrower rules.

**Evidence and scope**

- The smoke and recovery CLI runs above demonstrate ledger behavior. The [NAVIDAD-2026
  follow-up](docs/actividades/al-10-cascada-asincrona-durable-2026-12-12.md) records eight
  closed missions and 150 tADA returned. Five nodes had already closed when the last
  three-node cascade ran. The service revoked all eight mission credentials.
- The dashboard and MCP integration have separate automated tests. A transaction hash
  alone does not establish which user interface submitted it.
- The CreateRoot/Pay/Close run used a 5 tADA budget, a 2 tADA per-payment cap and a 1 tADA
  payment. The in-memory simulator **rejects that same 1 tADA payment** because it applies a
  fixed 1.5 tADA minimum (`off-chain/src/chain/builder.ts`); use >= 1.5 tADA when replaying
  the example against `CHAIN_MODE=memory`.

<details><summary>Earlier run on a previous script version (before INV-07)</summary>

Script `fd9e98f6379fa3fecc2cd5b0101329f06c375ab5a2c552263812034a`:
CreateRoot [`97ef0816…`](https://preprod.cardanoscan.io/transaction/97ef0816ccd916258b09f69575945816bdc71d2f33132c1196b262ebb26aa968),
Pay [`5afc7909…`](https://preprod.cardanoscan.io/transaction/5afc79098be69240c012fe5675d49136c117eff0c23b030639d4ff48bea2beb3),
Close [`598a40b4…`](https://preprod.cardanoscan.io/transaction/598a40b4c41c2c5f3fab4e3b1ae246835535417c6c68a923f6e0fe292efc2321).
These do **not** correspond to the script in the table above.
</details>

---

## Frontend and authorized access (RT-10)

The dashboard is a React + Vite application in `off-chain/frontend/`.

- **Demo Client Portal (default entry):** Opens on a client selector screen (`Select Client`). Choosing an organization prompts for the demo UI password (`1234`, for demo convenience only) and opens the minimalist **Client Portal** (`Simple View` by default, with an **Advanced Mode** toggle for Cardano addresses, UTxOs, and Cardanoscan explorer links). Clients can view Treasury & Sponsor balances, inspect hierarchical Root Mission / Sub-Mission cards, copy or issue `TOKEN_MISSION` credentials for AI agents, create Root Missions (including `Max Depth`), top up funds, inspect movements by mission/destination, and close missions. Direct `Pay` and `Delegate` buttons are hidden in Client Portal because autonomous AI agents execute payments and delegations using `TOKEN_MISSION`.
- **Debug / Operator Mode:** Clicking the bug icon in the top bar toggles full operator mode, revealing the `Operación`, `Clients`, `Vendors`, and `Debug · Wallets` tabs (as well as `?view=ops` / `#ops` direct URLs).

Run it locally with `just frontend` (above); it connects to whichever network `.env`
selects, and the launcher refuses to announce it as ready unless the API reports the
expected network.

**Evaluator access.** The local dashboard can use an explicit operator credential when the API requires Bearer auth.
For a hosted demo the team must separately verify the deployment's access controls before
sharing a URL or issuing credentials. See [deployment guide](docs/deploy-vps.md).
Do not assume that building this repository changes an existing reverse proxy.

---

## Build and test (RT-05, RT-06, RT-07)

```bash
just build    # Aiken validators → blueprint/plutus.json, then the off-chain library
just test     # blueprint, Aiken tests, off-chain suite, then the devnet integration test
```

Narrower targets: `just build-on-chain`, `just test-on-chain`, `just build-off-chain`,
`just test-off-chain`, `just test-integration` (needs Docker + Yaci DevKit).

Reproducing the off-chain suite without a local indexer:

```bash
cd off-chain && CHAIN_MODE=memory INDEXER_URL= npx vitest run --reporter=basic
npm run typecheck
CHAIN_MODE=memory npx tsx src/cli/demo.ts   # end-to-end walkthrough on the simulator
```

Validator tests written by the team live in `on-chain/lib/mission/*.ak` and
`on-chain/validators/mission.ak` (the 5 GiftCard tests belong to the scaffold's worked
example, not to this protocol). Off-chain tests cover the chain engine, API authorization,
storage, MCP, the security invariants and the full mission flow.

### Measured results

The [12 December verification record](docs/actividades/verificacion-p1-2026-12-12.md) identifies
the tested implementation commit and records build, dashboard, Aiken and Yaci results.
The run manifest in `devnet/.mission-yaci-run.json` must report `skipped: false`.
To require a live devnet on a separate integration run, use
`CARDANO_INIT_REQUIRE_DEVNET=1 just test-integration`.

---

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

## Team (RT-14)

<!-- PENDIENTE RT-14: completar con nombres y correos reales del equipo.
     No inventar datos. Rellenar una fila por integrante, con el mismo nombre y
     correo declarados en el formulario oficial del hackathon, y el nombre del equipo. -->

**Team name:** _pending_

| Member | Email | Role |
|---|---|---|
| _pending_ | _pending_ | _pending_ |

> This block is intentionally unfilled: the delivery front does not have the team's real
> names and emails and will not invent them. It must be completed, with the same data as the
> official entry form, before submission.

---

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

## Limitations

Stated so that nothing here is oversold:

1. **Custody.** Agent-Leash holds every key; preprod encrypts root seeds in SQLite.
   KMS/HSM, tested offline recovery and rotation are prerequisites for real
   value ([ADR-001](docs/adr/ADR-001-modelo-custodio.md) §3.1).
2. **x402 is not operational.** `purchase` returns `X402_DISABLED` with the flag either way;
   no verified facilitator, no idempotent service delivery. The provider registry
   (`off-chain/src/api/providers.ts`) and the sibling `test-services` catalogue are **not** a
   marketplace, and direct `Pay` is a different mechanism from an x402 purchase.
   Treasury consolidation is likewise hidden until it has a complete test.
3. **The simulator is not the chain.** `CHAIN_MODE=memory` approximates fees, minimums
   (fixed 1.5 tADA) and UTxO behaviour. Only preprod transaction hashes are evidence.
4. **Parallelism is not measured.** Execution is serialised per mission UTxO; no concurrency
   figure is claimed because none was measured.
5. **Recovery.** The close coordinator resumes durable work. Uncertain non-close operations
   may require `POST /api/operations/:operationId/reconcile`. Check the existing ID before
   submitting a new intent. Expired missions still require closure.
6. **Preprod only.** Mainnet needs the P0/P1 items closed, an independent audit and a
   compliance review.
7. **Pricing and billing are simulated.** Top-up prices in USD are computed from stored
   parameters; there is no real charge, invoicing or validated customer.
8. Open work items are tracked honestly in [`pendings-v1.md`](pendings-v1.md).

## Commercial case (RT-17)

The target customer hypothesis is organisations that delegate purchases or service
consumption to autonomous agents and need verifiable budgets. Revenue model under
evaluation: subscription per organisation and/or a fee per operation, with the sponsored
network fee shown transparently. **These are hypotheses, not validated customers or
revenue** — no interviews, letters of intent or booked revenue are claimed.

The full commercial case is [`docs/pitch/PITCH.md`](docs/pitch/PITCH.md), where every claim
is labelled **[measured]**, **[audited]**, **[assumption]** or **[hypothesis]** so a reader
can tell what was verified from what is still a bet.

## Documentation

| Document | Contents |
|---|---|
| [`spec/mission.md`](spec/mission.md) | Validator rules, datum, redeemers, invariants |
| [`spec/clients.md`](spec/clients.md) | Credentials, custody and access model (Spanish) |
| [`docs/adr/ADR-001-modelo-custodio.md`](docs/adr/ADR-001-modelo-custodio.md) | Custodial model (Spanish) |
| [`docs/adr/ADR-002-tokens-por-mision.md`](docs/adr/ADR-002-tokens-por-mision.md) | Per-mission tokens and scopes (Spanish) |
| [`docs/adr/ADR-003-autocierre-de-mision.md`](docs/adr/ADR-003-autocierre-de-mision.md) | Agent self-close (Spanish) |
| [`docs/pitch/PITCH.md`](docs/pitch/PITCH.md) | Commercial case, differentiation and limitations (RT-17) |
| [`docs/instalacion-local.md`](docs/instalacion-local.md) | Full local setup (Spanish) |
| [`docs/guia-preprod-paso-a-paso.md`](docs/guia-preprod-paso-a-paso.md) | Preprod walkthrough (Spanish) |
| [`docs/deploy-vps.md`](docs/deploy-vps.md) | Deployment, authenticated access, evaluator channel (Spanish) |
| [`AGENTS.md`](AGENTS.md) | Component contract and rules for coding agents |
| [`pendings-v1.md`](pendings-v1.md) | Open work items |
