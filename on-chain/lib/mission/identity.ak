use aiken/cbor
use aiken/crypto
use cardano/transaction.{OutputReference}

/// Deterministic seed types for mission identity derivation (§6.2).
/// `RootSeed` and `ChildSeed` are distinct constructors so root and child IDs
/// live in disjoint domains.
pub type MissionSeed {
  RootSeed(OutputReference)
  ChildSeed(OutputReference, Int)
}

/// Derive the 32-byte `mission_id` for a root mission from its consumed seed UTxO.
pub fn root_mission_id(seed: OutputReference) -> ByteArray {
  crypto.blake2b_256(cbor.serialise(RootSeed(seed)))
}

/// Derive the 32-byte `mission_id` for a child mission from the parent UTxO and ordinal.
pub fn child_mission_id(parent: OutputReference, ordinal: Int) -> ByteArray {
  crypto.blake2b_256(cbor.serialise(ChildSeed(parent, ordinal)))
}

/// Derive the ordered list of `child_count` deterministic child mission IDs
/// for ordinals `0 .. child_count - 1`.
pub fn derive_child_ids(
  parent: OutputReference,
  child_count: Int,
) -> List<ByteArray> {
  derive_child_ids_loop(parent, 0, child_count, [])
}

fn derive_child_ids_loop(
  parent: OutputReference,
  idx: Int,
  limit: Int,
  acc: List<ByteArray>,
) -> List<ByteArray> {
  if idx >= limit {
    acc
  } else {
    derive_child_ids_loop(
      parent,
      idx + 1,
      limit,
      concat_one(acc, child_mission_id(parent, idx)),
    )
  }
}

fn concat_one(xs: List<a>, item: a) -> List<a> {
  when xs is {
    [] -> [item]
    [head, ..tail] -> [head, ..concat_one(tail, item)]
  }
}
