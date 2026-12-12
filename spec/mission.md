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

- Exactly one mission input; burns its token (−1); signed by `owner_pkh`
  (`mission.ak:143–146`).
- The remainder goes to `owner_return_address`, **taken from the datum of the
  authenticated input** — the transaction cannot name a destination
  (`accounting.ak:367–381`). The check is a floor, `lovelace >= in_lovelace`
  (`accounting.ak:375`), so paying the owner *more* is allowed and paying less
  is not. The only other permitted output is at most one ADA-only change output
  to `fee_sponsor_address` (`accounting.ak:102–112`).
- `Close` does **not** check `expiry_ms`: the owner must be able to recover the
  remainder at any time, including long after the mission expired
  (test `close_succeeds_after_expiry`).
- Fees come from the sponsor in practice, but the validator does not require the
  sponsor's signature (test `close_succeeds_without_sponsor_signature`).
  (A self-funded close without sponsor is proposed in the wallet design doc §6.3 but **not implemented** in this validator.)

## Close, self-close, and the destination of the funds

[ADR-003](../docs/adr/ADR-003-autocierre-de-mision.md) makes agent self-close a
deliberate product decision. Because that lets the agent choose *when* a mission
ends, the question that matters is whether it can also choose *where the money
goes*. It cannot, and the barrier is the validator — not only the API.

| Question | Answer at the contract level | Code |
|---|---|---|
| Does `Close` force the remainder to a fixed address, or does it only check conservation and burn? | **It forces it.** The remainder must land on `owner_return_address` read from the datum of the authenticated input. A transaction carries no destination parameter, and a redirected or split remainder fails. | `accounting.ak:367–381`; tests `close_fails_when_remainder_is_redirected`, `close_fails_when_remainder_is_split_with_a_third_party` |
| Can that address be changed? | **No.** At creation `valid_root_datum` pins it to the owner's own key address (`owner_return_address.payment_credential == VerificationKey(owner_pkh)`), and every child inherits it unchanged. | `policy.ak:85–87`, `policy.ak:113` |
| Which signature does `Close` require? | **`owner_pkh` only.** The mission's `agent_pkh` alone cannot close on chain. The sponsor's signature is not required. | `mission.ak:143–146`; tests `close_by_agent_key_alone_is_rejected_on_chain`, `close_succeeds_without_sponsor_signature` |
| What stops one mission's token from spending another mission's UTxO? | A transition admits **exactly one** mission input, counting anything that touches the script credential *or* carries a policy token; and an authentic mission UTxO must hold exactly one token whose **asset name equals its own datum's `mission_id`**. So mission A's token cannot authenticate mission B's datum. The spend is further bound to the UTxO the redeemer names, and the datum argument must equal the input's stored datum. | `accounting.ak:89` and `accounting.ak:40–62`; `mission.ak:76` (`single_input.output_reference == utxo && in_datum == mission_datum`); tests `pay_fails_with_extra_input_holding_a_mission_token`, `pay_fails_when_spend_datum_differs_from_input_datum` |
| Does closing the root affect the children? | **No, and it cannot.** A `Close` consumes one mission input, burns exactly one token and must leave **zero** mission outputs, so a parent and a child can never be closed in one transaction. `parent_id` / `root_id` are inert labels that no rule reads, so a child remains spendable under its own rules even after the root is closed and its token burned. | `accounting.ak:89`, `accounting.ak:378`, `mission.ak:146`; test `close_fails_with_parent_and_child_in_one_transaction` |

Consequence for ADR-003 §2.3: the guarantee that makes self-close safe is
**on-chain**, so it holds even against a caller who bypasses the API and builds
the transaction itself. The API's `strict` schema rejecting destination fields is
a second, independent layer, not the only one.

Consequence for ADR-003 §2.2: the single-mission-input rule is why cascade close
could never be atomic. That is a property of the contract, not a limitation of
the implementation.

## On-chain guarantees vs. backend policies

This is the honest split between what the Aiken validator enforces and what
depends on the custodial backend. Every row was checked against the code; line
references are to `on-chain/validators/mission.ak`,
`on-chain/lib/mission/policy.ak` and `on-chain/lib/mission/accounting.ak`.
Rows marked **No** are enforced, if at all, by the API, the ledger, or nothing.

### Enforced by the validator

| Rule | Code | What is still left to the backend |
|---|---|---|
| One authentic mission UTxO per transition (script-credential *or* policy-token inputs are both counted) | `accounting.ak:78–93` | — |
| A mission UTxO holds only lovelace plus exactly one token whose name is its own `mission_id` | `accounting.ak:40–62` | — |
| Ids are deterministic and root/child domains are disjoint | `identity.ak:14–21` | — |
| `Pay`/`Delegate` require `agent_pkh` | `mission.ak:78`, `mission.ak:109` | — |
| `Close` requires `owner_pkh` | `mission.ak:143–146` | *Which API principal may request a close* — ADR-003 §2.1. On chain they all sign with the same custodial owner key. |
| `CreateRoot` requires owner **and** sponsor | `mission.ak:54` | — |
| Per-payment cap `0 < amount <= max_payment` | `mission.ak:78` | Per-period caps, transaction counts, aggregate exposure: **none exist in the datum.** |
| Recipient ∈ `recipients`, and recipient ≠ sponsor | `mission.ak:78–81` | Curating who goes on the allowlist. |
| `Pay`/`Delegate` validity range is finite on both ends and ends at or before `expiry_ms` | `policy.ak:72–77` | — |
| Exact lovelace conservation on `Pay` (`out == in − amount`) | `accounting.ak:254` | Ledger min-UTxO on the continuation (validator only requires `> 0`). |
| Exact lovelace conservation on `Delegate` (`in == parent_out + Σ children`), parent continuation `> 0` | `accounting.ak:344`, `accounting.ak:51` | — |
| Close returns `>= in_lovelace` to `owner_return_address` and nowhere else | `accounting.ak:367–381` | — |
| Delegation never widens cap, allowlist, expiry, `may_delegate` or `max_depth` | `policy.ak:105–128` | — |
| `depth <= max_depth <= 4`, fan-out `1..4` | `policy.ak:14,17,97`, `mission.ak:109` | — |
| Allowlist: ≤ 16 entries, pairwise distinct, verification-key addresses only | `policy.ak:11,43–55` | — |
| ADA only (`asset == ada_asset()`, no foreign token in a mission output) | `policy.ak:92`, `accounting.ak:51` | — |
| Datum `version == 1`; the output datum must decode as a `MissionDatum` | `policy.ak:90`, `accounting.ak:48` | — |
| No certificates, withdrawals, votes, proposals or treasury effects | `accounting.ak:19–21` | — |
| A mission's `agent_pkh` is never in its own `recipients` | `policy.ak:60–68` | Only the agent's *own* key — see below. |
| Every datum on chain passed `valid_root_datum` or `child_narrows` (a token can only exist via `CreateRoot`/`MintChildren`) | `mission.ak:195–203` | — |

### Not enforced by the validator

| Rule the product claims or implies | Status on chain | Where it actually lives |
|---|---|---|
| Sponsor consent on `Pay`, `Delegate`, `Close` | **No.** Only `CreateRoot` requires the sponsor's signature. Tests `pay_succeeds_without_sponsor_signature`, `delegate_succeeds_without_sponsor_signature`, `close_succeeds_without_sponsor_signature` pin this. | The sponsor must still supply fee inputs and collateral, which the **ledger** balance rules enforce; and the API builds the transaction. This is a deliberate design choice, not an omission — see the decision note below. |
| A child mission gets a cryptographically distinct agent key | **No.** `child_narrows` only requires the child agent to differ from the owner and the sponsor; a child may keep its parent's key. Test `delegate_succeeds_when_child_keeps_parent_agent_key_is_not_enforced_on_chain`. | ADR-002: the API derives a fresh `hd-agent-v1` key per mission. Backend policy. |
| The agent can never pay itself | **Partly.** Only the mission's own `agent_pkh` is excluded. A second key the same actor controls, or another mission's agent, is indistinguishable from an honest vendor. Test `pay_to_a_second_key_of_the_same_actor_is_not_enforced_on_chain`. | The owner curating the allowlist. |
| Spending limits per period / per number of transactions / aggregate per client | **No.** The datum holds no counter; the cap is per payment and may be repeated until the budget is exhausted. Test `cap_is_per_payment_not_per_period`. | API accounting and the `get_exposure` surface. |
| `Close` is blocked after expiry | **No, deliberately.** `Close` ignores `expiry_ms`. | — (intentional: the owner must always recover funds). |
| `TOKEN_MISSION` revocation | **Does not exist on chain.** There is no field, redeemer or state for it, and the validator cannot know a mission was marked closed in SQLite or archived off chain. | API `api_credentials`, ADR-002 §2.5. |
| A closed mission's children are closed too | **No, and impossible.** See the Close section. | API must *not* mark children `CLOSED` (AL-10). |
| Minimum UTxO on the remainder | **No.** The validator only requires `lovelace > 0`. | The ledger rejects it; the backend applies `MIN_UTXO_LOVELACE`. |
| Who requested the signature (human or API identity) | **No.** The validator sees keys, never principals. | API authorization + custody. |
| Protection of the key seeds | **No.** | Today plaintext in SQLite — ADR-001 §3.1, KMS/HSM pending. |
| The service was actually delivered, the invoice is truthful | **No.** | Out of scope for P0. |

Dust sent to the script address without a valid token can never be spent: it is
counted as a mission input but fails authentication (`accounting.ak:89–92`). It
is permanently locked, not stealable.

### Decision note: the sponsor signature on Pay, Delegate and Close

The asymmetry with `CreateRoot` is **deliberate and is kept**. `CreateRoot` is
where the roles are established, so both parties must consent. On the spending
paths the sponsor's role is economic, not authorising: it supplies fees and
collateral, which the ledger already forces it to consent to, and the validator
already bounds where value may go (the only non-mission outputs allowed are the
payee, the owner's return address, and one ADA-only sponsor change output). Adding
`signed_by(sponsor_pkh, tx)` to the three spending paths would give the sponsor a
veto over every agent payment, which contradicts the autonomy ADR-003 is built on.
Recorded as a decision, not an omission.

## Invariants

This table is **canonical**. Where another document numbers invariants
differently, this file wins.

| Id     | Invariant |
|--------|-----------|
| INV-01 | One authentic mission input per spending transition, bound to the UTxO the redeemer names and to its own stored datum. |
| INV-02 | Delegation never widens policy (cap, allowlist, expiry, `may_delegate`, `max_depth`) and never exceeds `max_depth`; fan-out is 1–4 and depth ≤ 4. |
| INV-03 | Only `agent_pkh` can `Pay`/`Delegate`; only `owner_pkh` can `Close`. *Which API principal may request a close is backend policy (ADR-003 §2.1); on chain all of them sign with the same custodial owner key.* |
| INV-04 | Payments respect the per-payment cap, the allowlist and the expiry. The cap is per payment: there is no per-period or per-count limit on chain. |
| INV-05 | Exact lovelace conservation in `Pay` and `Delegate`; on `Close` the remainder goes to `owner_return_address` with `lovelace >= in_lovelace` and nowhere else. |
| INV-06 | Token identity: exactly one token per mission, named after its `mission_id`, minted and burned exactly once; root and child id domains are disjoint. |
| INV-07 | The agent can never be its own payee: no recipient of a mission is controlled by that mission's `agent_pkh` (root and children). Added by ADR-001 D1. |

Limitation: INV-07 only detects the agent's *own key*. An agent controlling a
second, unrelated key cannot be detected on-chain; the owner must only allow
known recipients.

### Numbering drift to fix elsewhere

`off-chain/tests/security/invariants.test.ts` uses INV numbers with different
meanings. The mapping to the canonical ids above (to be applied by the front
that owns that file) is:

| In the test today | Canonical |
|---|---|
| INV-01 (cap, allowlist) | INV-04 |
| INV-02 (expiry on Pay/Delegate; Close allowed after expiry) | INV-04, plus INV-03/INV-05 for the close-after-expiry leg |
| INV-03 (`mayDelegate=false`, `depth >= maxDepth`) | INV-02 |
| INV-04 (delegation widening) | INV-02 |
| INV-05 (conservation, min-UTxO floor, tampered body, double-spend) | INV-05; the min-UTxO floor is a backend/ledger rule, and tampering/double-spend are ledger rules, not validator invariants |
| INV-06 (owner bodyHash mismatch, missing required signers) | INV-03 |

## Execution cost

Measured with `aiken check` on `aiken v1.1.24+bacbeb3`, which reports
`execution_units` per test. The reported figure covers the whole test
expression, so each case is paired with a `bench_fixture_only_*` test that
builds the identical transaction and does not validate; the difference is the
cost attributable to the validator. For `Delegate` both redeemers are evaluated,
which is what the ledger charges against one transaction budget. Percentages are
against the standard Plutus limits of 14,000,000 memory units and 10,000,000,000
CPU steps per transaction — **confirm these against the live protocol
parameters before quoting them.** These are harness measurements, not a ledger
evaluation.

| Case | mem | % budget | CPU | % budget |
|---|---:|---:|---:|---:|
| `Pay`, allowlist 1 | 785,610 | 5.6% | 292,502,432 | 2.9% |
| `Pay`, allowlist 16, paying the last entry | 1,384,563 | 9.9% | 509,663,301 | 5.1% |
| `Close` | 1,070,404 | 7.6% | 408,094,529 | 4.1% |
| `CreateRoot`, allowlist 16 | 1,863,259 | 13.3% | 831,592,056 | 8.3% |
| `Delegate` 4 children, allowlist 1 | 5,294,501 | 37.8% | 1,987,995,231 | 19.9% |
| `Delegate` 1 child, allowlist 16 | 6,586,853 | 47.0% | 2,964,339,447 | 29.6% |
| `Delegate` 4 children, allowlist 8 | 10,126,741 | 72.3% | 4,319,709,819 | 43.2% |
| `Delegate` 2 children, allowlist 16 | 10,494,701 | 75.0% | 5,017,105,739 | 50.2% |
| `Delegate` 4 children, allowlist 16 | **18,431,381** | **131.7%** | 9,159,487,131 | 91.6% |

**The protocol's own documented maximum does not fit in one transaction.** A
`Delegate` with the maximum fan-out (4) where parent and children all carry a
full 16-entry allowlist needs about 132% of the memory budget. `Pay`, `Close`
and `CreateRoot` are comfortable at every size; only the `Delegate` path is
affected.

Two compounding causes, both measured:

1. `validate_delegate` is evaluated **in full twice** per transaction, once for
   the `Spend` redeemer and once for the `Mint` redeemer. Isolating the spend leg
   of the worst case gives 9,164,589 mem / 4,573,043,817 CPU against
   18,431,381 / 9,159,487,131 for both — a ratio of 2.01x.
2. `child_narrows` is quadratic in the allowlist size: per child,
   `valid_recipients` does an O(n²) duplicate scan and the subset check does an
   O(n·m) scan against the parent's list (`policy.ak:43–55,117–122`).

Safe operating envelope under these measurements: fan-out × allowlist size up to
roughly 4×8 or 2×16. Both fixes (having the mint handler rely on the already
verified spend redeemer, and making the subset check cheaper) change the
validator, so they are **out of scope for this delivery** and are recorded as
the first on-chain work item after it.

## Off-chain metadata (CIP-20)

Transaction metadata is never inspected by the Aiken validator, but off-chain
builders attach optional [CIP-20](https://cips.cardano.org/cip/CIP-20) label
`674` metadata (`{ "674": { "msg": [...] } }`) **only** when the caller sets
`details.publishOnChain = true` (private by default otherwise):

- Mandatory lines: `"Agent-Leash"`, `"operation:<operationId>"`, `"type:<CREATE_ROOT|PAY|DELEGATE|CLOSE>"`, `"description:<publicDescription>"` (`publicDescription` ≤ 52 UTF-8 bytes).
- Optional detail lines included when present: `"category:<category>"` (≤ 48 B), `"reference:<reference>"` (≤ 54 B), `"provider:<provider>"` (≤ 55 B), `"invoiceId:<invoiceId>"` (≤ 54 B).
- Every `msg` entry is strictly bounded to ≤ 64 UTF-8 bytes with no control characters. Both the API UI and direct REST/MCP callers reconcile the confirmed on-chain `674.msg` array against this exact structure (`VERIFIED` vs `MISMATCH`).
