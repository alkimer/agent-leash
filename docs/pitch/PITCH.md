# Agent-Leash — Pitch (RT-17)

**Cardano DevX Hackathon 2026 · preprod MVP**

> **Status of this document.** Every claim below is labelled. **[measured]** = observed on Cardano preprod or in a test run, with a command or transaction hash behind it. **[audited]** = taken from our source-level audit of a competitor's public code (see `competidores/`). **[assumption]** = a modelling input we chose, not a validated fact. **[hypothesis]** = a belief about the market we have not yet tested with customers.
>
> We have **no signed customers, no revenue and no letters of intent**. Nothing here should be read as traction.

---

## 1. One line

**A budget leash for autonomous agents: a client locks a budget on Cardano, and an agent can spend it only within rules the validator enforces — per-payment cap, recipient allowlist, expiry, delegation depth — and can never redirect the remainder.**

## 2. The problem

Giving an autonomous agent the ability to pay means giving it a key, an API key or a card, and then trusting prompt-level instructions to hold. A confused or prompt-injected agent can pay the wrong party, the wrong amount, or drain the account. Reviewing every payment by hand removes the point of autonomy.

The industry's answer so far is to put the limit in the *application*: a spend counter in a database, an allowlist in a config file, a mutex around a balance. That moves the trust, it does not remove it. Whoever controls the application controls the limit.

**Agent-Leash puts the limit where the agent cannot reach it: in the validator that must approve the transaction.**

## 3. What we built

A mission is a budget with rules, living in its own UTxO at a script address, identified by a minted NFT:

| Operation | What the validator enforces |
|---|---|
| **CreateRoot** | Locks the budget, mints exactly one mission token, writes the policy into the datum |
| **Pay** | Recipient must be on the allowlist, amount ≤ per-payment cap, mission not expired, exact lovelace conservation, and the agent can never be its own payee |
| **Delegate** | 1–4 child missions, each with *stricter or equal* policy — smaller budget, lower cap, subset allowlist, earlier expiry — and depth ≤ 4 |
| **Close** | Token burned, remainder returned to the address fixed in the datum |

A client drives it over REST; an agent drives it over **MCP**, so any MCP-capable AI tool can hold a mission token and spend inside the leash without custom integration.

**Self-close is deliberate, and it is the point.** An autonomous agent finishes its own mission and releases the remainder without a human in the loop. It decides *when* it is done; it can never decide *where* the money goes, because the return address is in the datum, not in the request ([ADR-003](../adr/ADR-003-autocierre-de-mision.md) §2.3).

### Evidence on preprod [measured]

Verified against the network on 12/12/2026, all with `valid_contract = true`:

| Operation | Transaction | Fee |
|---|---|---|
| CreateRoot (locks budget, mints 1 token) | `e0cdb2a5…b1fdf` | 0.595557 tADA |
| Pay (to an allowlisted recipient) | `37d9fd78…eda8f` | 0.593706 tADA |
| Close (remainder returned, token burned) | `e70433b1…05345` | 0.598424 tADA |
| Delegate into 4 child missions | `c892b0ff…97995` | 1.087024 tADA |
| Delegate into 3 child missions | `34246653…eb3e6` | 0.969898 tADA |

Script: `addr_test1wqxu6arwn46zy6usrqm3t4kmdjd4ld0x3m6cg85qhv2adcge4xw3t`, policy `0dcd746e9d74226b90183715d6db6c9b5fb5e68ef5841e80bb15d6e1`.

## 4. Why eUTXO wins here, structurally

This is not a preference for Cardano. It is the reason the guarantee is cheap for us and expensive for everyone else.

When a mission delegates, the parent UTxO is **consumed and physically partitioned** into `parent_remainder + child`. The budget is split in the ledger, not tracked in a counter.

| Consequence | Agent-Leash (eUTXO) | Account-based delegation |
|---|---|---|
| Can two sibling sub-agents together outspend their parent? | **Impossible** — their budgets are disjoint UTxOs | MetaMask Delegation / ERC-7710 does **not** conserve budget across siblings: two sub-agents can sign off-chain delegations summing to more than the parent's balance and race for it **[audited]** |
| Cost of validating a deep delegation | **O(1)** — narrowing is checked once, at partition time | Pactra debits ancestors on every spend: `O(depth)`, ~2.57M gas at depth 24 **[audited]** |
| Cost of a prompt-injected invalid attempt | Fails in validation before touching funds | Pays gas to revert |
| Assets | ADA in the tested MVP | Typically USDC-only **[audited]** |
| Allowlist & expiry | In the datum, enforced by the validator | Pactra: allowlist declarative in its gateway only, `expiresAt` absent **[audited]** |

## 5. The market gap

We audited 15 competing projects at source level. The following comparisons refer to the projects and versions reviewed during the event:

- **Masumi** — bilateral escrow *after* purchase, with per-API-key limits in PostgreSQL. Complementary, not competing.
- **Beni** — a permanent `1 owner ↔ 1 agent` smart wallet, ADA only, no delegation, and a whitelist bypass in `any_whitelisted`.
- **ADA Agent Wallet** — a local off-chain daemon holding the mnemonic in RAM.
- **Exchain** — a closed centralised co-signer that never validates the mandate on-chain, charging 0.5% **[audited]**.

The real technical benchmark is **Pactra** on EVM, whose own tagline is "one budget for a tree of agents, enforced on chain". It is the closest thing conceptually, and the comparison above is where we differ. We do not claim to be first in the world, and we have not verified global novelty.

## 6. Who would pay, and why [hypothesis]

The buyer we think exists, and have **not** yet validated: **a team running autonomous agents that already spend money** — procurement and data-purchase automation, research agents buying API calls and datasets, operations agents paying suppliers.

Their problem today is not "can my agent pay"; it is **"what is the worst my agent can do before I notice"**. Agent-Leash gives a number: the mission budget, and nothing more.

What we must test before believing this: interviews with automation owners, agent operators and service providers; whether the limit is bought as insurance or as compliance; and whether per-mission budgeting fits how they actually assign work. That is the next step, not a result we have.

## 7. Revenue model [assumption]

Two lines, to be validated:

1. **Per-organisation subscription** — the custody, dashboard, recovery tooling and MCP endpoint.
2. **Per-operation fee** — charged on missions created or operations executed.

The honest part is the cost side, because we measured it:

```
margin = subscription revenue + per-operation revenue
       − sponsored on-chain fees        [measured: see below]
       − infrastructure
       − custody and support
```

**Network fees measured on preprod.** A branch with four open children requires five closes. Using the sample fees in §3 gives an illustrative eight-transaction lifecycle:

| Step | Transactions | Fee in tADA |
|---|---:|---:|
| Create root | 1 | 0.595557 |
| Pay | 1 | 0.593706 |
| Delegate to four children | 1 | 1.087024 |
| Close four leaves and their parent | 5 | 5 × 0.598424 |
| **Illustrative total** | **8** | **5.268407** |

These fees come from different transactions. The number of open descendants determines the number of additional closes. On the NAVIDAD-2026 branch, the last three closes cost 1.776121 tADA and returned 100 tADA to the client. Returned principal belongs to the client. Test tokens have no cash value.

**Two hypothetical break-even scenarios.** For illustration, assume a $10 service charge per completed lifecycle, $1 variable support cost per lifecycle and $600 monthly fixed costs. Assume no subscription revenue and a future ADA-denominated network fee numerically equal to the example above. These are planning assumptions. We have no validated price, billing or revenue.

| Hypothetical USD per ADA | Contribution per lifecycle | Lifecycles per month to cover $600 |
|---|---:|---:|
| $0.50 | $10 − $1 − $2.6342 ≈ $6.37 | 95 |
| $1.00 | $10 − $1 − $5.2684 ≈ $3.73 | 161 |

The break-even volume rounds up using the unrounded fee. Larger branches and more payments increase network costs. Before a commercial trial, measure actual costs by branch size and validate willingness to pay.

## 8. What is not true yet

Stating this plainly is part of the pitch, because a custody product that oversells is not investable.

- **Custodial.** Agent-Leash holds the client's keys. Root seeds are in SQLite; moving them to KMS/HSM is a **blocking prerequisite** before real value. The validator's guarantee is real under its own model, but it does not protect the client from the operator.
- **preprod only.** Mainnet is prohibited in this MVP. No real value has moved.
- **x402 is not operational.** The purchase path returns `X402_DISABLED`. The provider catalogue is a registry, not a marketplace.
- **Parallelism is not measured.** Sibling missions have disjoint UTxOs, which is what makes concurrency *possible*; we have not benchmarked it, so we do not claim it.
- **No customers, no revenue, no pricing validation.**

## 9. Road to mainnet

1. Segregated key management (KMS/HSM), encrypted backups, rehearsed restore, rotation and incident response.
2. Durable reconciliation: no financial operation left in an unresolved state after a crash.
3. Independent security review of the validator and the custody service.
4. Compliance assessment for holding client funds.
5. Only then: real value, and a priced product.

## 10. The ask

Judge the guarantee, not the dashboard. The question worth asking us is:

**"What is the most an agent of mine can take, and who decides where it goes?"**

Our answer is a number fixed at mission creation, and an address fixed in the datum — and we can show you the transaction where the validator refuses anything else.
