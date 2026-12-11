use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite}
use aiken/primitive/bytearray
use cardano/address.{Address, VerificationKey}
use cardano/transaction.{Transaction, ValidityRange}
use contracts_library/authorization.{is_authorized}
use mission/types.{MissionDatum, ada_asset}

/// Maximum number of recipients allowed in a mission whitelist (P0 bound).
pub const max_recipients: Int = 16

/// Maximum delegation depth allowed in P0.
pub const max_allowed_depth: Int = 4

/// Maximum number of children created in a single `Delegate` transaction.
pub const max_child_count: Int = 4

/// Check whether a `VerificationKeyHash` has authorized the transaction via
/// `contracts_library/authorization.is_authorized`.
pub fn signed_by(pkh: VerificationKeyHash, tx: Transaction) -> Bool {
  is_authorized(VerificationKey(pkh), tx.extra_signatories, tx.withdrawals)
}

/// Extract the `VerificationKeyHash` from a pubkey `Address`, or fail.
pub fn vkey_hash_of(addr: Address) -> Option<VerificationKeyHash> {
  when addr.payment_credential is {
    VerificationKey(pkh) -> Some(pkh)
    _ -> None
  }
}

/// Check that an address uses a `VerificationKey` payment credential.
pub fn is_vkey_address(addr: Address) -> Bool {
  when addr.payment_credential is {
    VerificationKey(_) -> True
    _ -> False
  }
}

/// Check that all addresses in a list are distinct `VerificationKey` addresses
/// and the list length is at most `max_recipients` (16).
pub fn valid_recipients(recipients: List<Address>) -> Bool {
  list.length(recipients) <= max_recipients && valid_recipients_loop(recipients)
}

fn valid_recipients_loop(xs: List<Address>) -> Bool {
  when xs is {
    [] -> True
    [head, ..tail] ->
      is_vkey_address(head) && !list.has(tail, head) && valid_recipients_loop(
        tail,
      )
  }
}

/// Check that none of the `recipients` is controlled by the mission's own
/// agent key (ADR-001 D1). Otherwise the agent could `Pay` itself and move the
/// budget out of the mission's rules.
pub fn agent_not_recipient(
  agent_pkh: VerificationKeyHash,
  recipients: List<Address>,
) -> Bool {
  !list.any(
    recipients,
    fn(r) { r.payment_credential == VerificationKey(agent_pkh) },
  )
}

/// Validate that the transaction validity range is finite on both ends and its
/// upper bound is at or before `expiry_ms`.
pub fn valid_until(range: ValidityRange, expiry_ms: Int) -> Bool {
  when (range.lower_bound.bound_type, range.upper_bound.bound_type) is {
    (Finite(lower), Finite(upper)) -> lower <= upper && upper <= expiry_ms
    _ -> False
  }
}

/// Validate a newly created root `MissionDatum` against `expected_id` and `tx`.
pub fn valid_root_datum(
  d: MissionDatum,
  expected_id: ByteArray,
  tx: Transaction,
) -> Bool {
  let distinct_roles = d.owner_pkh != d.agent_pkh && d.owner_return_address != d.fee_sponsor_address && d.owner_return_address.payment_credential == VerificationKey(
    d.owner_pkh,
  ) && d.fee_sponsor_address.payment_credential != VerificationKey(d.owner_pkh) && d.fee_sponsor_address.payment_credential != VerificationKey(
    d.agent_pkh,
  )
  d.version == 1 && bytearray.length(d.mission_id) == 32 && d.mission_id == expected_id && d.root_id == d.mission_id && d.parent_id == None && is_vkey_address(
    d.owner_return_address,
  ) && is_vkey_address(d.fee_sponsor_address) && distinct_roles && d.asset == ada_asset() && d.max_payment > 0 && valid_recipients(
    d.recipients,
  ) && !list.has(d.recipients, d.fee_sponsor_address) && agent_not_recipient(
    d.agent_pkh,
    d.recipients,
  ) && d.depth == 0 && d.max_depth >= 0 && d.max_depth <= max_allowed_depth && valid_until(
    tx.validity_range,
    d.expiry_ms,
  )
}

/// Validate that a `child` datum strictly narrows or preserves `parent` policy
/// rules and carries `expected_child_id`.
pub fn child_narrows(
  parent: MissionDatum,
  child: MissionDatum,
  expected_child_id: ByteArray,
  tx: Transaction,
) -> Bool {
  let same_immutable_fields = child.version == 1 && child.mission_id == expected_child_id && child.root_id == parent.root_id && child.parent_id == Some(
    parent.mission_id,
  ) && child.owner_pkh == parent.owner_pkh && child.owner_return_address == parent.owner_return_address && child.fee_sponsor_address == parent.fee_sponsor_address && child.asset == parent.asset && child.max_depth == parent.max_depth
  let valid_agent = child.agent_pkh != parent.owner_pkh && VerificationKey(
    child.agent_pkh,
  ) != parent.fee_sponsor_address.payment_credential
  let narrowed_spend = child.max_payment > 0 && child.max_payment <= parent.max_payment && valid_recipients(
    child.recipients,
  ) && list.all(child.recipients, fn(r) { list.has(parent.recipients, r) }) && !list.has(
    child.recipients,
    child.fee_sponsor_address,
  ) && agent_not_recipient(child.agent_pkh, child.recipients)
  let narrowed_time_and_depth = child.expiry_ms <= parent.expiry_ms && valid_until(
    tx.validity_range,
    child.expiry_ms,
  ) && ( !child.may_delegate || parent.may_delegate ) && child.depth == parent.depth + 1 && child.depth <= child.max_depth
  same_immutable_fields && valid_agent && narrowed_spend && narrowed_time_and_depth
}
