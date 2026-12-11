use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Address}
use cardano/transaction.{OutputReference}

/// Asset identifier (empty policy_id and asset_name represent ADA in P0).
pub type AssetClass {
  policy_id: ByteArray,
  asset_name: ByteArray,
}

/// On-chain datum for a Mission UTxO (15 fields in fixed ABI order per §4.3).
pub type MissionDatum {
  version: Int,
  mission_id: ByteArray,
  root_id: ByteArray,
  parent_id: Option<ByteArray>,
  owner_pkh: VerificationKeyHash,
  owner_return_address: Address,
  fee_sponsor_address: Address,
  agent_pkh: VerificationKeyHash,
  asset: AssetClass,
  max_payment: Int,
  recipients: List<Address>,
  expiry_ms: Int,
  may_delegate: Bool,
  depth: Int,
  max_depth: Int,
}

/// Spending redeemer for the `mission` validator (constructor order per §4.3).
pub type SpendRedeemer {
  Pay { recipient: Address, amount: Int }
  Delegate { child_count: Int }
  Close
}

/// Minting redeemer for the `mission` policy (constructor order per §4.3).
pub type MintRedeemer {
  CreateRoot { seed: OutputReference }
  MintChildren { parent: OutputReference, child_count: Int }
  BurnMission { mission: OutputReference }
}

/// Helper constructor for native ADA `AssetClass`.
pub fn ada_asset() -> AssetClass {
  AssetClass { policy_id: #"", asset_name: #"" }
}

test ada_asset_is_empty() {
  let a = ada_asset()
  a.policy_id == #"" && a.asset_name == #""
}
