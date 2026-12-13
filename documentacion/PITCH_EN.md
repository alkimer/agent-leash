# Agent-Leash

[Español](PITCH_ES.md) · [Pitch PDF](PITCH_EN.pdf) · [README](../Readme_EN.md)

**Delegate the budget. Limit the risk.**

A malicious invoice convinces an agent to change the payment address. How much money is at risk?

Agent-Leash lets an agent split a budget among subagents. On Cardano, each child mission inherits or narrows its parent’s permissions. The contract checks each operation even if the model follows a malicious instruction.

![1,000 tADA mission. Data gets 200, Compute gets 700 and the root retains 100.](entrega/assets/mission-EN.png)

## The 1,000 tADA example

Treasury authorizes a coordinator to pay vendors A and B up to 200 tADA per payment through Friday. The coordinator creates two child missions with `delegate_budget`. Each subagent receives only its own credential.

The Data agent receives an invoice asking it to send 40 tADA to B. The root allows B, but Data can only pay A. The contract rejects the payment even though the amount is valid. An unknown address would also fail.

A *prompt injection* could still induce repeated payments to A. With that credential alone, spending is bounded by **200 tADA of principal**. The other **800 tADA** remain out of reach. The Sponsor pays fees separately. The contract cannot verify invoices or delivery.

## Why Cardano

The [Cardano developer portal](https://developers.cardano.org/x402/#spending-control) describes an Express client that caps individual payments and proposes enforcing a budget on-chain. A per-payment cap leaves one question open. How much can several agents spend together?

Each mission has its own Cardano output. On delegation, the contract requires the retained balance and child allocations to add up to the original balance. It checks recipients, payment cap, expiry and depth. A child can delegate again only when its policy allows it.

Scaffolded with `cardano-init`. The [Aiken policy](../on-chain/lib/mission/policy.ak) uses ContractsLibrary’s `is_authorized`. See the [mission specification](../spec/mission.md) and [validator](../on-chain/validators/mission.ak).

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

**Neurentia** · Ariel Niz & Marco Ustarroz · Cardano DevX Hackathon 2026
