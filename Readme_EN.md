# Agent-Leash

**[Try the live demo](https://agentleash.neurentia.tech/)** · Choose a client in **Select Client** and enter the demo password `1234`.

[Español](Readme_ES.md) · [Pitch PDF](documentacion/PITCH_EN.pdf) · [Pitch Markdown](documentacion/PITCH_EN.md) · [Local demo](#local-demo) · [Agents and MCP](#agents-and-mcp) · [Evidence](#preprod-evidence)

**Delegate the budget. Limit the risk.**

A malicious invoice convinces an agent to change the payment address. How much money is at risk?

Agent-Leash lets an agent split a budget among subagents. On Cardano, each child mission inherits or narrows its parent’s permissions. The contract checks each operation even if the model follows a malicious instruction.

![1,000 tADA mission. Data gets 200, Compute gets 700 and the root retains 100.](documentacion/entrega/assets/mission-EN.png)

## The 1,000 tADA example

Treasury authorizes a coordinator to pay vendors A and B up to 200 tADA per payment through Friday. The coordinator creates two child missions with `delegate_budget`. Each subagent receives only its own credential.

The Data agent receives an invoice asking it to send 40 tADA to B. The root allows B, but Data can only pay A. The contract rejects the payment even though the amount is valid. An unknown address would also fail.

A *prompt injection* could still induce repeated payments to A. With that credential alone, spending is bounded by **200 tADA of principal**. The other **800 tADA** remain out of reach. The Sponsor pays fees separately. The contract cannot verify invoices or delivery.

## Why Cardano

The [Cardano developer portal](https://developers.cardano.org/x402/#spending-control) describes an Express client that caps individual payments and proposes enforcing a budget on-chain. A per-payment cap leaves one question open. How much can several agents spend together?

Each mission has its own Cardano output. On delegation, the contract requires the retained balance and child allocations to add up to the original balance. It checks recipients, payment cap, expiry and depth. A child can delegate again only when its policy allows it.

Scaffolded with `cardano-init`. The [Aiken policy](on-chain/lib/mission/policy.ak) uses ContractsLibrary’s `is_authorized`. See the [mission specification](spec/mission.md) and [validator](on-chain/validators/mission.ak).

## Preprod evidence

In the NAVIDAD-2026 trial, seven missions returned 10 tADA each and the root returned 80. The internal review on December 12, 2026 verified **8 closures across several batches, 150 tADA returned and 8 credentials revoked**. Closing fees totaled 4.736568 tADA.

| Mission | Preprod block | Transaction prefix |
|---|---:|---|
| Microondas | 5520797 | `4ca125e158` |
| Cafetera | 5520798 | `f9d4bbc16a` |
| Lavarropas | 5520824 | `3aaabbedda` |
| Televisor | 5520847 | `b7c8731685` |
| Aire-Acondicionado | 5520848 | `a607e34def` |
| Heladera | 5521213 | `bc4be66c9f` |
| Licuadora | 5521216 | `f821e12b27` |
| NAVIDAD-2026 | 5521217 | `ac32d79a7a` |

In a separate Yaci test (T22), the `mission.spend` validator rejected an excessive payment. The transaction builder stopped an attempt to use a child credential against the root. The invoice scenario is illustrative.

The MVP supports direct tADA transfers on preprod. The service holds the keys. An agent requests closure and the service signs as owner to return the balance to the preset address. The API coordinates branch closure from the leaves up.

## Local demo

From the repository root on Linux with Node.js 22+, npm, `just`, `curl` and `setsid`, run

```bash
just frontend
```

Open the [client portal](http://127.0.0.1:5173) and [API health check](http://127.0.0.1:3001/api/health). The default is an in-memory simulation. The launcher installs dependencies, generates the blueprint module, checks ports and verifies the API mode and network. Start MCP separately.

### From an empty database to a mission (RT-10)

For local preprod, use the configured `API_AUTH_TOKEN` or the operator credential generated in `data/private/preprod/admin-api-token` when prompted. Open operator mode with the bug icon.

1. **Clients** — Create a client and its Treasury and Sponsor wallets. Copy and securely store the client credential for MCP.
2. **Vendors** — Add names, descriptions and test addresses or generate test wallets and secure their recovery phrases. Save each vendor. The x402 URL is optional.
3. **Client Portal** — Choose the client in **Select Client**. Use the local demo PIN `1234`. Check both balances and top up if necessary. On preprod the distributor needs tADA.
4. **+ New Mission** — Set a budget, payment cap, expiry and **Allowed Vendors**. If delegation is enabled, set **Max Depth**. Select **Create Root Mission** and wait for confirmation.
5. **Mission card** — Use **Copy** or **Issue & Copy Token**. Give the agent only its own mission credential. **Rotate** invalidates the previous credential.

Run `just frontend-status` or `just frontend-stop` to inspect or stop the processes. See `logs/api.log` and `logs/frontend.log`. Use `PORT` or `WEB_PORT` for port conflicts.

### Try delegation without funding wallets

After installing dependencies, run in a separate terminal from the repository root.

```bash
cd off-chain
CHAIN_MODE=memory npx tsx src/cli/demo.ts
```

The CLI splits 100 tADA across the root and three children. One child delegates 15 tADA again. Three payments leave **88 tADA** across five missions. Six expected failures include an excessive payment and an attempt to expand permissions. The CLI uses isolated memory and individual closures. Closing the root here leaves children open. Use the Yaci integration test for API-managed cascading closure.

## Agents and MCP

The server supports stdio and Streamable HTTP. With the API on port 3001, start HTTP from the repository root.

```bash
cd off-chain
AGENT_LEASH_API_URL=http://127.0.0.1:3001/api npx tsx src/mcp/http.ts
```

Default endpoint — `http://127.0.0.1:3102/mcp` · [Health](http://127.0.0.1:3102/health). Send `Authorization: Bearer <token>` with each MCP request. Use HTTPS remotely.

| MCP tools | Client credential | Mission credential |
|---|---|---|
| `get_mission`, `get_exposure`, `get_operation`, `list_operations`, `list_providers` | Organization scope | Authorized scope |
| `list_missions`, `get_balance` | Client missions and balances | Unavailable |
| `get_missions` | Use `list_missions` | Own mission and visible descendants |
| `pay`, `delegate_budget`, `close_mission` | Supply a valid same-organization `missionToken` per call | Defaults to connected mission |
| `consolidate_treasury` | Consolidates ADA-only Treasury outputs, Sponsor pays transaction fees | Unavailable |

Use the portal or API to create roots and manage credentials. The [MCP server](off-chain/src/mcp/server.ts) derives authority from credentials. A mission ID alone grants no access. The on-chain mission token identifies the mission separately.

- **Pay.** Pick an allowed address from `list_providers`. Confirmation proves the transfer. Service delivery needs separate verification.
- **Delegate.** After confirmation, `childMissions` contains child IDs and issued tokens. Anyone retaining a valid copy can use it, including the parent.
- **Lost response.** Check the original operation before retrying. Reuse its `operationId` and parameters. In network mode the same process can recover issued credentials for five minutes if the response remains cached. Restarting clears the cache.

### Closure and recovery

An agent can request closure only for its credential’s mission. The service includes open descendants, burns each mission token, returns the balance to the fixed address and revokes the credential. Ancestors wait for uncertain child outcomes. The coordinator can resume after restart.

With `async: true`, HTTP 202 means work remains. Poll `get_operation` or `GET /api/operations/:operationId` using the same UUID. An authorized client can check after revocation. Expiry prevents payments and delegation. Recovery still requires closure.

## Configuration and networks (RT-11 to RT-13)

Use [the environment template](.env.example) for a fresh setup. Keep provider-managed endpoints intact. For preprod configure provider access, operator authentication and `KEY_ROOT_SECRET_FILE` pointing to the existing external key with mode 0600. Back it up separately. Never overwrite it.

| Environment | CHAIN_MODE | NETWORK | Purpose |
|---|---|---|---|
| Simulation | memory | devnet | Approximate fees and minimums |
| Yaci DevKit | yaci | devnet | Disposable integration chain |
| Cardano preprod | preprod | preprod | Public tADA transactions |

Unknown modes fail closed. Mainnet is disabled. The [Aiken validator](on-chain/validators/mission.ak) produces the contract through the build. [MeshJS](../../off-chain/src/chain/) uses the generated module for `blueprint/plutus.json`. Without the blueprint the stack can start in degraded mode and must refuse real signing. The [API](../../off-chain/src/api/) coordinates operations, [SQLite](../../off-chain/src/storage/) persists state and the [React dashboard](../../off-chain/frontend/) manages budgets.

## Build and tests

Reference toolchain — Node.js 24.13.1, npm 11.8.0, just 1.59.0, Aiken v1.1.24+bacbeb3. Integration requires Docker and Yaci DevKit. Stop the demo before reinstalling dependencies and testing. The API and Yaci share default port 3001.


```bash
just frontend-stop &&
  (cd off-chain && npm ci) &&
  (cd off-chain/frontend && npm ci) &&
  just build &&
  CHAIN_MODE=memory INDEXER_URL= just test
```

`just test` includes Yaci integration. Stop any persistent devnet first. To run stages separately, use these commands.

```bash
just test-on-chain
CHAIN_MODE=memory INDEXER_URL= just test-off-chain
(cd off-chain && npm run typecheck)
(cd off-chain/frontend && npm run build)
CARDANO_INIT_REQUIRE_DEVNET=1 just test-integration
```

## Who pays and why

Our first target buyer is a treasury lead at an organization that already pays recurring suppliers in ADA and wants agents to handle payments. Instead of reviewing each request manually, the team could set mission policies and review exceptions and balances.

We propose a subscription per organization covering managed operations, credentials, reconciliation and support. Initial integration would be priced separately. The model excludes customer funds and revenue from supplying ADA.

## Unit economics

Hypothetical monthly figures in USD. At a price of 300 and a variable cost of 100 per account, each organization contributes 200 toward 10,000 in fixed costs. Break-even requires **50 organizations**. If variable cost rises to 150, it takes 67.

| Organizations | Revenue | Total costs | Operating result |
|---:|---:|---:|---:|
| 25 | 7 500 | 12 500 | −5 000 |
| 50 | 15 000 | 15 000 | 0 |
| 100 | 30 000 | 20 000 | +10 000 |

We plan to recruit three 30-day preprod pilots through Cardano agent integrators. We will measure time saved, absorbed fees, support, custody costs and willingness to buy. At USD 30 per hour, a customer needs to save 10 hours a month to cover the fee through time savings alone.

## Scope and next steps

Before handling real value, we plan to improve reconciliation after failures and credential delivery, then seek an independent audit. The MVP excludes x402 purchases and mainnet. Pricing, costs and demand remain unvalidated.

If an operation has an uncertain outcome, check its original ID before retrying. The API supports `POST /api/operations/:operationId/reconcile`.

## Roadmap

- Test x402 service purchases, including payment followed by failed delivery.
- Deliver child credentials directly and support recovery after restart.
- Add individual portal authentication, evaluate KMS or HSM custody and rehearse key rotation.
- Assess local currency and stable assets, including fees and refunds.
- Measure approval time, cost per mission and willingness to pay in pilots.

**Neurentia** · Ariel Niz & Marco Ustarroz · Cardano DevX Hackathon 2026
