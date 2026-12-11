# Mission protocol (Agent-Leash)

> Human-readable specification of the `mission` validator
> (`on-chain/validators/mission.ak`, helpers in `on-chain/lib/mission/`).
> Keep it in step with the code: a change to the validator updates this file.

## Overview

An **owner** locks a budget at the mission script address together with a
unique **mission token** and a datum holding the spending rules. A designated
**agent** may spend from it only within those rules (per-payment cap, recipient
allowlist, expiry), may split it into stricter **child missions**, and only the
owner may close it and recover the remainder. A **sponsor** pays network fees
and collateral so neither the agent nor the mission budget pays them.

Under the custodial model ([ADR-001](../docs/adr/ADR-001-modelo-custodio.md),
[ADR-002](../docs/adr/ADR-002-tokens-por-mision.md))
`owner_pkh` / `owner_return_address` denote the per-client Treasury key held by
Agent-Leash, and `agent_pkh` is a per-mission key derived automatically for each
mission token (`TOKEN_MISSION`); the validator does not change with those
decisions, it only sees keys. See [`clients.md`](clients.md).

## Actors

| Actor     | Key in datum            | Role                                                          |
|-----------|-------------------------|---------------------------------------------------------------|
| Owner     | `owner_pkh`             | Funds and creates a root mission; the only one who can close. |
| Agent     | `agent_pkh`             | The only one who can `Pay` or `Delegate`. Holds no funds.     |
| Sponsor   | `fee_sponsor_address`   | Co-signs; supplies fee inputs and collateral.                 |
| Recipient | entry in `recipients`   | Allowed payee (verification-key address).                     |

## Assets

- **Mission token**: exactly one token per mission under the `mission` policy;
  asset name = `mission_id` (32 bytes). Root ids derive from the consumed seed
  UTxO; child ids from the parent UTxO and an ordinal (`identity.ak`), so ids
  are unique and root/child domains are disjoint.
- **Budget**: lovelace locked next to the token. ADA only in P0.

## Datum (`MissionDatum`, 15 fields, fixed order)

`version`, `mission_id`, `root_id`, `parent_id`, `owner_pkh`,
`owner_return_address`, `fee_sponsor_address`, `agent_pkh`, `asset`,
`max_payment`, `recipients`, `expiry_ms`, `may_delegate`, `depth`, `max_depth`.

## Redeemers

- Spend: `Pay { recipient, amount }`, `Delegate { child_count }`, `Close`.
- Mint: `CreateRoot { seed }`, `MintChildren { parent, child_count }`,
  `BurnMission { mission }`.

Any other script purpose fails.

## Transactions and rules

### CreateRoot (mint)

- Consumes the owner's `seed` UTxO; mints exactly 1 token named
  `root_mission_id(seed)`; spends no mission input.
- Produces one authentic mission output whose datum passes `valid_root_datum`:
  - `version == 1`, ids consistent, `parent_id == None`, `depth == 0`,
    `0 <= max_depth <= 4`, `max_payment > 0`, ADA asset.
  - Distinct roles: owner ≠ agent; sponsor credential ≠ owner and ≠ agent;
    `owner_return_address` is the owner's key address.
  - `recipients`: at most 16 distinct verification-key addresses, not the sponsor,
    and **not controlled by `agent_pkh`** (INV-07).
  - Validity range ends no later than `expiry_ms`.
- Signed by owner and sponsor.

### Pay (spend)

- Exactly one mission input (the one being spent), no mint, no extraneous
  effects (withdrawals, certificates, …).
- Signed by `agent_pkh`.
- `0 < amount <= max_payment`, `recipient ∈ recipients`, recipient ≠ sponsor.
- Validity range ends no later than `expiry_ms`.
- Outputs: `amount` to `recipient`; continuation at the script with the **same
  datum** and `in − amount`; at most one ADA-only change output to the sponsor.

### Delegate (spend) + MintChildren (mint)

- Parent has `may_delegate` and `depth < max_depth`; signed by the parent's
  agent; 1–4 children; mints exactly the derived child ids.
- Each child datum (`child_narrows`) keeps owner, return address, sponsor,
  asset, root and `max_depth`; sets `parent_id`, `depth + 1`; and only narrows:
  `max_payment <= parent`, `recipients ⊆ parent.recipients`,
  `expiry_ms <= parent`, `may_delegate` only if the parent may.
- Child agent ≠ owner and ≠ sponsor, and **no child recipient is controlled by
  the child's `agent_pkh`** (INV-07), even if the inherited parent allowlist
  contains it.
- Exact conservation: parent continuation + children = parent input.

### Close (spend) + BurnMission (mint)

- Exactly one mission input; burns its token (−1); signed by `owner_pkh`.
- The full mission lovelace goes to `owner_return_address`; fees come from the
  sponsor. (A self-funded close without sponsor is proposed in the wallet design doc §6.3 but **not implemented** in this validator.)

## Invariants

| Id     | Invariant |
|--------|-----------|
| INV-01 | One authentic mission input per spending transition. |
| INV-02 | Delegation never widens policy and never exceeds `max_depth`. |
| INV-03 | Only the agent can `Pay`/`Delegate`; only the owner can `Close`. |
| INV-04 | Payments respect cap, allowlist and expiry. |
| INV-05 | Exact lovelace conservation in Pay/Delegate; full return on Close. |
| INV-06 | Token identity: one token per mission, minted/burned exactly once. |
| INV-07 | The agent can never be its own payee: no recipient of a mission is controlled by that mission's `agent_pkh` (root and children). Added by ADR-001 D1. |

Limitation: INV-07 only detects the agent's *own key*. An agent controlling a
second, unrelated key cannot be detected on-chain; the owner must only allow
known recipients.

## Off-chain metadata (CIP-20)

Transaction metadata is never inspected by the Aiken validator, but off-chain
builders attach optional [CIP-20](https://cips.cardano.org/cip/CIP-20) label
`674` metadata (`{ "674": { "msg": [...] } }`) **only** when the caller sets
`details.publishOnChain = true` (private by default otherwise):

- Mandatory lines: `"Agent-Leash"`, `"operation:<operationId>"`, `"type:<CREATE_ROOT|PAY|DELEGATE|CLOSE>"`, `"description:<publicDescription>"` (`publicDescription` ≤ 52 UTF-8 bytes).
- Optional detail lines included when present: `"category:<category>"` (≤ 48 B), `"reference:<reference>"` (≤ 54 B), `"provider:<provider>"` (≤ 55 B), `"invoiceId:<invoiceId>"` (≤ 54 B).
- Every `msg` entry is strictly bounded to ≤ 64 UTF-8 bytes with no control characters. Both the API UI and direct REST/MCP callers reconcile the confirmed on-chain `674.msg` array against this exact structure (`VERIFIED` vs `MISMATCH`).
