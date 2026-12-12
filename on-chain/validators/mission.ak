use aiken/collection/list
use aiken/interval
use cardano/address.{Address, Script, VerificationKey, from_verification_key}
use cardano/assets.{PolicyId, from_asset, from_lovelace, zero}
use cardano/script_context.{ScriptContext, Withdrawing}
use aiken/primitive/bytearray
use cardano/transaction.{
  Datum, InlineDatum, Input, Mint, NoDatum, Output, OutputReference, Redeemer,
  ScriptPurpose, Spend, Transaction, placeholder,
}
use helpers.{mock_output_reference, test_policy_id}
use mission/accounting.{
  exact_children_mint, exact_single_mint, find_single_mission_input,
  has_mint_redeemer, has_no_mission_inputs, has_spend_redeemer,
  no_extraneous_effects, script_address_of, validate_close_outputs,
  validate_delegate_outputs, validate_pay_outputs, validate_root_outputs,
}
use mission/identity.{derive_child_ids, root_mission_id}
use mission/policy.{
  max_allowed_depth, max_child_count, max_recipients, signed_by, valid_until,
  vkey_hash_of,
}
use mission/types.{
  AssetClass, BurnMission, Close, CreateRoot, Delegate, MintChildren,
  MintRedeemer, MissionDatum, Pay, SpendRedeemer, ada_asset,
}

/// Validate `CreateRoot { seed }` minting transition.
fn validate_create_root(
  seed: OutputReference,
  policy_id: PolicyId,
  tx: Transaction,
) -> Bool {
  let script_address = script_address_of(policy_id)
  let root_id = root_mission_id(seed)
  expect Some(root_datum) = validate_root_outputs(
    tx.outputs,
    script_address,
    policy_id,
    root_id,
    tx,
  )
  expect Some(seed_input) = list.find(
    tx.inputs,
    fn(inp) { inp.output_reference == seed },
  )
  expect Some(sponsor_pkh) = vkey_hash_of(root_datum.fee_sponsor_address)
  no_extraneous_effects(tx) && has_no_mission_inputs(
    tx.inputs,
    script_address.payment_credential,
    policy_id,
  ) && exact_single_mint(tx.mint, policy_id, root_id, 1) && seed_input.output.address.payment_credential == VerificationKey(
    root_datum.owner_pkh,
  ) && signed_by(root_datum.owner_pkh, tx) && signed_by(sponsor_pkh, tx)
}

/// Validate `Pay { recipient, amount }` spending transition.
fn validate_pay(
  mission_datum: MissionDatum,
  utxo: OutputReference,
  recipient: Address,
  amount: Int,
  tx: Transaction,
) -> Bool {
  expect Some(self_input) = list.find(
    tx.inputs,
    fn(inp) { inp.output_reference == utxo },
  )
  let script_address = self_input.output.address
  expect Script(policy_id) = script_address.payment_credential
  let (single_input, in_datum, in_lovelace) = find_single_mission_input(
    tx.inputs,
    script_address,
    policy_id,
  )
  script_address.stake_credential == None && no_extraneous_effects(tx) && single_input.output_reference == utxo && in_datum == mission_datum && assets.is_zero(
    tx.mint,
  ) && signed_by(mission_datum.agent_pkh, tx) && amount > 0 && amount <= mission_datum.max_payment && list.has(
    mission_datum.recipients,
    recipient,
  ) && recipient != mission_datum.fee_sponsor_address && valid_until(
    tx.validity_range,
    mission_datum.expiry_ms,
  ) && validate_pay_outputs(
    tx.outputs,
    script_address,
    policy_id,
    mission_datum,
    in_lovelace,
    recipient,
    amount,
  )
}

/// Shared validation for `Spend(Delegate)` and `Mint(MintChildren)`.
fn validate_delegate(
  parent_utxo: OutputReference,
  child_count: Int,
  policy_id: PolicyId,
  tx: Transaction,
) -> Bool {
  let script_address = script_address_of(policy_id)
  let (single_input, parent_datum, in_lovelace) = find_single_mission_input(
    tx.inputs,
    script_address,
    policy_id,
  )
  let child_ids = derive_child_ids(parent_utxo, child_count)
  no_extraneous_effects(tx) && child_count >= 1 && child_count <= max_child_count && single_input.output_reference == parent_utxo && parent_datum.may_delegate && parent_datum.depth < parent_datum.max_depth && signed_by(
    parent_datum.agent_pkh,
    tx,
  ) && exact_children_mint(tx.mint, policy_id, child_ids) && has_spend_redeemer(
    tx.redeemers,
    parent_utxo,
    Delegate { child_count },
  ) && has_mint_redeemer(
    tx.redeemers,
    policy_id,
    MintChildren { parent: parent_utxo, child_count },
  ) && validate_delegate_outputs(
    tx.outputs,
    script_address,
    policy_id,
    parent_datum,
    in_lovelace,
    child_ids,
    tx,
  )
}

/// Shared validation for `Spend(Close)` and `Mint(BurnMission)`.
fn validate_close(
  mission_utxo: OutputReference,
  policy_id: PolicyId,
  tx: Transaction,
) -> Bool {
  let script_address = script_address_of(policy_id)
  let (single_input, mission_datum, in_lovelace) = find_single_mission_input(
    tx.inputs,
    script_address,
    policy_id,
  )
  no_extraneous_effects(tx) && single_input.output_reference == mission_utxo && signed_by(
    mission_datum.owner_pkh,
    tx,
  ) && exact_single_mint(tx.mint, policy_id, mission_datum.mission_id, -1) && has_spend_redeemer(
    tx.redeemers,
    mission_utxo,
    Close,
  ) && has_mint_redeemer(
    tx.redeemers,
    policy_id,
    BurnMission { mission: mission_utxo },
  ) && validate_close_outputs(
    tx.outputs,
    script_address,
    policy_id,
    mission_datum,
    in_lovelace,
  )
}

/// Multi-purpose validator for Agent-Leash missions (`spend` + `mint`).
/// All other script purposes fail.
validator mission {
  spend(
    datum: Option<MissionDatum>,
    redeemer: SpendRedeemer,
    utxo: OutputReference,
    tx: Transaction,
  ) {
    expect Some(mission_datum) = datum
    when redeemer is {
      Pay { recipient, amount } ->
        validate_pay(mission_datum, utxo, recipient, amount, tx)
      Delegate { child_count } -> {
        expect Some(self_input) = list.find(
          tx.inputs,
          fn(inp) { inp.output_reference == utxo },
        )
        expect Script(policy_id) = self_input.output.address.payment_credential
        validate_delegate(utxo, child_count, policy_id, tx)
      }
      Close -> {
        expect Some(self_input) = list.find(
          tx.inputs,
          fn(inp) { inp.output_reference == utxo },
        )
        expect Script(policy_id) = self_input.output.address.payment_credential
        validate_close(utxo, policy_id, tx)
      }
    }
  }

  mint(redeemer: MintRedeemer, policy_id: PolicyId, tx: Transaction) {
    when redeemer is {
      CreateRoot { seed } -> validate_create_root(seed, policy_id, tx)
      MintChildren { parent, child_count } ->
        validate_delegate(parent, child_count, policy_id, tx)
      BurnMission { mission: mission_utxo } ->
        validate_close(mission_utxo, policy_id, tx)
    }
  }

  else(_ctx: ScriptContext) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const owner_pkh = #"11111111111111111111111111111111111111111111111111111111"

const sponsor_pkh = #"22222222222222222222222222222222222222222222222222222222"

const agent_pkh = #"33333333333333333333333333333333333333333333333333333333"

const child_agent_pkh =
  #"44444444444444444444444444444444444444444444444444444444"

const vendor_pkh = #"55555555555555555555555555555555555555555555555555555555"

const other_vendor_pkh =
  #"66666666666666666666666666666666666666666666666666666666"

fn vendor_addr() -> Address {
  from_verification_key(vendor_pkh)
}

fn other_vendor_addr() -> Address {
  from_verification_key(other_vendor_pkh)
}

fn owner_addr() -> Address {
  from_verification_key(owner_pkh)
}

fn sponsor_addr() -> Address {
  from_verification_key(sponsor_pkh)
}

fn sample_datum(mission_id: ByteArray) -> MissionDatum {
  MissionDatum {
    version: 1,
    mission_id,
    root_id: mission_id,
    parent_id: None,
    owner_pkh,
    owner_return_address: owner_addr(),
    fee_sponsor_address: sponsor_addr(),
    agent_pkh,
    asset: ada_asset(),
    max_payment: 10_000_000,
    recipients: [vendor_addr()],
    expiry_ms: 2_000_000_000_000,
    may_delegate: True,
    depth: 0,
    max_depth: 3,
  }
}

fn mission_output(
  policy_id: PolicyId,
  datum: MissionDatum,
  lovelace: Int,
) -> Output {
  Output {
    address: script_address_of(policy_id),
    value: assets.merge(
      from_lovelace(lovelace),
      from_asset(policy_id, datum.mission_id, 1),
    ),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

fn ada_output(addr: Address, lovelace: Int) -> Output {
  Output {
    address: addr,
    value: from_lovelace(lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

/// Build a `CreateRoot` transaction carrying an arbitrary root datum `d`.
/// The minted asset name always follows `d.mission_id`, so a datum with a
/// forged id produces a transaction whose mint no longer matches
/// `root_mission_id(seed)` -- which is exactly what the validator must catch.
fn create_root_tx_with_datum(
  seed: OutputReference,
  d: MissionDatum,
  lovelace: Int,
) -> Transaction {
  let seed_in = Input {
    output_reference: seed,
    output: ada_output(owner_addr(), lovelace + 2_000_000),
  }
  let sponsor_in = Input {
    output_reference: mock_output_reference(1),
    output: ada_output(sponsor_addr(), 5_000_000),
  }
  Transaction {
    ..placeholder,
    inputs: [seed_in, sponsor_in],
    outputs: [
      mission_output(test_policy_id, d, lovelace),
      ada_output(owner_addr(), 2_000_000),
      ada_output(sponsor_addr(), 4_500_000),
    ],
    mint: from_asset(test_policy_id, d.mission_id, 1),
    validity_range: interval.between(1_000_000_000_000, 1_500_000_000_000),
    extra_signatories: [owner_pkh, sponsor_pkh],
  }
}

fn valid_create_root_tx(seed: OutputReference, lovelace: Int) -> Transaction {
  create_root_tx_with_datum(seed, sample_datum(root_mission_id(seed)), lovelace)
}

fn pay_tx_to(
  mission_ref: OutputReference,
  d: MissionDatum,
  in_lovelace: Int,
  amount: Int,
  recipient: Address,
) -> Transaction {
  let mission_in = Input {
    output_reference: mission_ref,
    output: mission_output(test_policy_id, d, in_lovelace),
  }
  let sponsor_in = Input {
    output_reference: mock_output_reference(9),
    output: ada_output(sponsor_addr(), 5_000_000),
  }
  Transaction {
    ..placeholder,
    inputs: [mission_in, sponsor_in],
    outputs: [
      mission_output(test_policy_id, d, in_lovelace - amount),
      ada_output(recipient, amount),
      ada_output(sponsor_addr(), 4_700_000),
    ],
    mint: zero,
    validity_range: interval.between(1_000_000_000_000, 1_500_000_000_000),
    extra_signatories: [agent_pkh, sponsor_pkh],
  }
}

fn valid_pay_tx(
  mission_ref: OutputReference,
  d: MissionDatum,
  in_lovelace: Int,
  amount: Int,
) -> Transaction {
  pay_tx_to(mission_ref, d, in_lovelace, amount, vendor_addr())
}

fn valid_close_tx(
  mission_ref: OutputReference,
  d: MissionDatum,
  in_lovelace: Int,
) -> Transaction {
  let mission_in = Input {
    output_reference: mission_ref,
    output: mission_output(test_policy_id, d, in_lovelace),
  }
  let sponsor_in = Input {
    output_reference: mock_output_reference(9),
    output: ada_output(sponsor_addr(), 5_000_000),
  }
  let spend_red: Redeemer = Close
  let mint_red: Redeemer = BurnMission { mission: mission_ref }
  let redeemers: Pairs<ScriptPurpose, Redeemer> = [
    Pair(Spend(mission_ref), spend_red),
    Pair(Mint(test_policy_id), mint_red),
  ]
  Transaction {
    ..placeholder,
    inputs: [mission_in, sponsor_in],
    outputs: [
      ada_output(owner_addr(), in_lovelace),
      ada_output(sponsor_addr(), 4_700_000),
    ],
    mint: from_asset(test_policy_id, d.mission_id, -1),
    validity_range: interval.between(1_000_000_000_000, 2_500_000_000_000),
    extra_signatories: [owner_pkh, sponsor_pkh],
    redeemers,
  }
}

fn valid_delegate_tx(
  parent_ref: OutputReference,
  parent_datum: MissionDatum,
  in_lovelace: Int,
  parent_out_lovelace: Int,
  child_lovelaces: List<Int>,
) -> Transaction {
  let child_count = list.length(child_lovelaces)
  let child_ids = derive_child_ids(parent_ref, child_count)
  let child_outputs = list.map2(
    child_ids,
    child_lovelaces,
    fn(cid, lovelace) {
      let cd = MissionDatum {
        ..parent_datum,
        mission_id: cid,
        parent_id: Some(parent_datum.mission_id),
        agent_pkh: child_agent_pkh,
        max_payment: parent_datum.max_payment / 2,
        depth: parent_datum.depth + 1,
      }
      mission_output(test_policy_id, cd, lovelace)
    },
  )
  let mint_val = list.foldl(
    child_ids,
    zero,
    fn(cid, acc) { assets.merge(acc, from_asset(test_policy_id, cid, 1)) },
  )
  let mission_in = Input {
    output_reference: parent_ref,
    output: mission_output(test_policy_id, parent_datum, in_lovelace),
  }
  let sponsor_in = Input {
    output_reference: mock_output_reference(9),
    output: ada_output(sponsor_addr(), 5_000_000),
  }
  let spend_red: Redeemer = Delegate { child_count }
  let mint_red: Redeemer = MintChildren { parent: parent_ref, child_count }
  let redeemers: Pairs<ScriptPurpose, Redeemer> = [
    Pair(Spend(parent_ref), spend_red),
    Pair(Mint(test_policy_id), mint_red),
  ]
  Transaction {
    ..placeholder,
    inputs: [mission_in, sponsor_in],
    outputs: list.concat(
      [mission_output(test_policy_id, parent_datum, parent_out_lovelace)],
      list.concat(child_outputs, [ada_output(sponsor_addr(), 4_500_000)]),
    ),
    mint: mint_val,
    validity_range: interval.between(1_000_000_000_000, 1_500_000_000_000),
    extra_signatories: [agent_pkh, sponsor_pkh],
    redeemers,
  }
}

test mission_datum_data_roundtrip() {
  let d = sample_datum(root_mission_id(mock_output_reference(0)))
  let raw: Data = d
  expect decoded: MissionDatum = raw
  decoded == d
}

test create_root_succeeds() {
  let seed = mock_output_reference(0)
  let tx = valid_create_root_tx(seed, 50_000_000)
  mission.mint(CreateRoot { seed }, test_policy_id, tx)
}

test create_root_fails_without_owner_sig() fail {
  let seed = mock_output_reference(0)
  let base = valid_create_root_tx(seed, 50_000_000)
  let tx = Transaction { ..base, extra_signatories: [sponsor_pkh] }
  mission.mint(CreateRoot { seed }, test_policy_id, tx)
}

test pay_succeeds() {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = valid_pay_tx(utxo, d, 50_000_000, 5_000_000)
  mission.spend(
    Some(d),
    Pay { recipient: vendor_addr(), amount: 5_000_000 },
    utxo,
    tx,
  )
}

// INV-01: Single mission input per transition
test pay_fails_with_two_mission_inputs() fail {
  let utxo = mock_output_reference(0)
  let extra_utxo = mock_output_reference(2)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_pay_tx(utxo, d, 50_000_000, 5_000_000)
  let extra_in = Input {
    output_reference: extra_utxo,
    output: mission_output(test_policy_id, d, 10_000_000),
  }
  let tx = Transaction { ..base, inputs: [extra_in, ..base.inputs] }
  mission.spend(
    Some(d),
    Pay { recipient: vendor_addr(), amount: 5_000_000 },
    utxo,
    tx,
  )
}

// INV-03: Wrong signer (owner cannot Pay, only agent)
test pay_fails_with_wrong_signer() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_pay_tx(utxo, d, 50_000_000, 5_000_000)
  let tx = Transaction { ..base, extra_signatories: [owner_pkh, sponsor_pkh] }
  mission.spend(
    Some(d),
    Pay { recipient: vendor_addr(), amount: 5_000_000 },
    utxo,
    tx,
  )
}

// INV-04: Over max_payment cap
test pay_fails_over_cap() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = valid_pay_tx(utxo, d, 50_000_000, 15_000_000)
  mission.spend(
    Some(d),
    Pay { recipient: vendor_addr(), amount: 15_000_000 },
    utxo,
    tx,
  )
}

// INV-04: Unauthorized recipient
test pay_fails_unauthorized_recipient() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = valid_pay_tx(utxo, d, 50_000_000, 5_000_000)
  mission.spend(
    Some(d),
    Pay { recipient: other_vendor_addr(), amount: 5_000_000 },
    utxo,
    tx,
  )
}

// INV-04: Expired validity range
test pay_fails_when_expired() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_pay_tx(utxo, d, 50_000_000, 5_000_000)
  let tx = Transaction {
    ..base,
    validity_range: interval.between(1_000_000_000_000, 2_100_000_000_000),
  }
  mission.spend(
    Some(d),
    Pay { recipient: vendor_addr(), amount: 5_000_000 },
    utxo,
    tx,
  )
}

// INV-05: Conservation violation in Pay
test pay_fails_conservation_violation() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_pay_tx(utxo, d, 50_000_000, 5_000_000)
  // Continuation steals 1 ADA (44M instead of 45M)
  let bad_outputs = [
    mission_output(test_policy_id, d, 44_000_000),
    ada_output(vendor_addr(), 5_000_000),
    ada_output(sponsor_addr(), 4_700_000),
  ]
  let tx = Transaction { ..base, outputs: bad_outputs }
  mission.spend(
    Some(d),
    Pay { recipient: vendor_addr(), amount: 5_000_000 },
    utxo,
    tx,
  )
}

test delegate_two_children_succeeds() {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = valid_delegate_tx(
    utxo,
    d,
    50_000_000,
    30_000_000,
    [10_000_000, 10_000_000],
  )
  mission.spend(Some(d), Delegate { child_count: 2 }, utxo, tx) && mission.mint(
    MintChildren { parent: utxo, child_count: 2 },
    test_policy_id,
    tx,
  )
}

// INV-05: Conservation violation in Delegate
test delegate_fails_conservation_violation() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  // 30M + 10M + 11M = 51M != 50M
  let tx = valid_delegate_tx(
    utxo,
    d,
    50_000_000,
    30_000_000,
    [10_000_000, 11_000_000],
  )
  mission.spend(Some(d), Delegate { child_count: 2 }, utxo, tx)
}

// INV-02: Depth > max_depth
test delegate_fails_depth_exceeds_max() fail {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    depth: 3,
    max_depth: 3,
  }
  let tx = valid_delegate_tx(utxo, d, 50_000_000, 30_000_000, [20_000_000])
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx)
}

// INV-02: Widening policy (child max_payment > parent max_payment)
test delegate_fails_widening_policy() fail {
  let utxo = mock_output_reference(0)
  let parent_datum = sample_datum(root_mission_id(utxo))
  let child_ids = derive_child_ids(utxo, 1)
  expect [cid] = child_ids
  let bad_child = MissionDatum {
    ..parent_datum,
    mission_id: cid,
    parent_id: Some(parent_datum.mission_id),
    agent_pkh: child_agent_pkh,
    max_payment: parent_datum.max_payment + 1,
    depth: 1,
  }
  let mission_in = Input {
    output_reference: utxo,
    output: mission_output(test_policy_id, parent_datum, 50_000_000),
  }
  let sponsor_in = Input {
    output_reference: mock_output_reference(9),
    output: ada_output(sponsor_addr(), 5_000_000),
  }
  let spend_red: Redeemer = Delegate { child_count: 1 }
  let mint_red: Redeemer = MintChildren { parent: utxo, child_count: 1 }
  let redeemers: Pairs<ScriptPurpose, Redeemer> = [
    Pair(Spend(utxo), spend_red),
    Pair(Mint(test_policy_id), mint_red),
  ]
  let tx = Transaction {
    ..placeholder,
    inputs: [mission_in, sponsor_in],
    outputs: [
      mission_output(test_policy_id, parent_datum, 30_000_000),
      mission_output(test_policy_id, bad_child, 20_000_000),
      ada_output(sponsor_addr(), 4_500_000),
    ],
    mint: from_asset(test_policy_id, cid, 1),
    validity_range: interval.between(1_000_000_000_000, 1_500_000_000_000),
    extra_signatories: [agent_pkh, sponsor_pkh],
    redeemers,
  }
  mission.spend(Some(parent_datum), Delegate { child_count: 1 }, utxo, tx)
}

// INV-06: Close succeeds with owner signature, burn, and full return (even if expired)
test close_succeeds() {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = valid_close_tx(utxo, d, 50_000_000)
  mission.spend(Some(d), Close, utxo, tx) && mission.mint(
    BurnMission { mission: utxo },
    test_policy_id,
    tx,
  )
}

// INV-03/06: Close fails if agent tries to close instead of owner
test close_fails_without_owner_signature() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_close_tx(utxo, d, 50_000_000)
  let tx = Transaction { ..base, extra_signatories: [agent_pkh, sponsor_pkh] }
  mission.spend(Some(d), Close, utxo, tx)
}

// INV-06: Close fails if return output is below in_lovelace
test close_fails_short_return() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_close_tx(utxo, d, 50_000_000)
  let tx = Transaction {
    ..base,
    outputs: [
      ada_output(owner_addr(), 49_000_000),
      ada_output(sponsor_addr(), 4_700_000),
    ],
  }
  mission.spend(Some(d), Close, utxo, tx)
}

test else_purpose_always_fails() fail {
  let ctx = ScriptContext {
    transaction: placeholder,
    redeemer: "",
    info: Withdrawing(VerificationKey(owner_pkh)),
  }
  mission.else(ctx)
}

// INV-07 (ADR-001 D1): the agent's own key cannot be a recipient of its mission
test create_root_fails_when_agent_is_recipient() fail {
  let seed = mock_output_reference(0)
  let base = valid_create_root_tx(seed, 50_000_000)
  let bad_datum = MissionDatum {
    ..sample_datum(root_mission_id(seed)),
    recipients: [vendor_addr(), from_verification_key(agent_pkh)],
  }
  let tx = Transaction {
    ..base,
    outputs: [
      mission_output(test_policy_id, bad_datum, 50_000_000),
      ada_output(owner_addr(), 2_000_000),
      ada_output(sponsor_addr(), 4_500_000),
    ],
  }
  mission.mint(CreateRoot { seed }, test_policy_id, tx)
}

// INV-07 (ADR-001 D1): a child mission cannot list its own agent as recipient,
// even when the parent whitelist (inherited) contains that address.
test delegate_fails_when_child_agent_is_recipient() fail {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    recipients: [vendor_addr(), from_verification_key(child_agent_pkh)],
  }
  let tx = valid_delegate_tx(utxo, d, 50_000_000, 30_000_000, [20_000_000])
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx) && mission.mint(
    MintChildren { parent: utxo, child_count: 1 },
    test_policy_id,
    tx,
  )
}

// Control for the test above: same parent whitelist, but the child's agent is
// not in it, so delegation still succeeds.
test delegate_succeeds_when_child_agent_not_recipient() {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    recipients: [vendor_addr(), other_vendor_addr()],
  }
  let tx = valid_delegate_tx(utxo, d, 50_000_000, 30_000_000, [20_000_000])
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx) && mission.mint(
    MintChildren { parent: utxo, child_count: 1 },
    test_policy_id,
    tx,
  )
}

// ==============================================================================
// T13 — Property / limit cases, and T05 — explicit validator-level rejections
// ==============================================================================
//
// Every test in this block calls `mission.spend` / `mission.mint` DIRECTLY.
// There is no API, no builder and no off-chain policy in the path: a `fail`
// test here proves that **the Aiken validator** rejects the transaction, and a
// passing test proves the validator *accepts* it (so if the product still
// forbids that case, the barrier is the backend, not the contract).
//
// Tests named `..._is_not_enforced_on_chain` / `..._succeeds_without_...` are
// deliberate evidence of a NON-guarantee, backing the guarantee table in
// `spec/mission.md`. They must keep passing: if one starts failing, the
// validator changed and the spec table is stale.

const foreign_policy_id =
  #"abababababababababababababababababababababababababababab"

/// 28-byte vkey hash `i ++ 0x77*27`, distinct for each `i` in `0..255` and
/// distinct from every named actor above (0x11/0x22/0x33/0x44/0x55/0x66).
fn vendor_n_pkh(i: Int) -> ByteArray {
  bytearray.push(#"777777777777777777777777777777777777777777777777777777", i)
}

fn vendor_n_addr(i: Int) -> Address {
  from_verification_key(vendor_n_pkh(i))
}

/// `n` distinct allowlist entries (`n <= 256`).
fn vendor_allowlist(n: Int) -> List<Address> {
  list.map(list.range(0, n - 1), vendor_n_addr)
}

/// Mission output whose datum is supplied as a raw `Datum` (used to feed the
/// validator a missing / undecodable datum while keeping the token authentic).
fn mission_output_with_datum(
  policy_id: PolicyId,
  mission_id: ByteArray,
  datum: Datum,
  lovelace: Int,
) -> Output {
  Output {
    address: script_address_of(policy_id),
    value: assets.merge(
      from_lovelace(lovelace),
      from_asset(policy_id, mission_id, 1),
    ),
    datum,
    reference_script: None,
  }
}

/// Mission output that additionally carries a foreign native token.
fn mission_output_with_extra_token(
  policy_id: PolicyId,
  datum: MissionDatum,
  lovelace: Int,
) -> Output {
  Output {
    address: script_address_of(policy_id),
    value: assets.merge(
      assets.merge(
        from_lovelace(lovelace),
        from_asset(policy_id, datum.mission_id, 1),
      ),
      from_asset(foreign_policy_id, "USDM", 100),
    ),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

/// Single-child `Delegate` + `MintChildren` transaction whose child datum is
/// `mutate(base_child)`. Used to probe each widening dimension in isolation.
/// The minted asset name is always the *derived* child id, so a mutation of
/// `mission_id` is caught as an identity mismatch rather than silently minting
/// a different token.
fn delegate_tx_one_child(
  parent_ref: OutputReference,
  parent_datum: MissionDatum,
  in_lovelace: Int,
  parent_out_lovelace: Int,
  child_lovelace: Int,
  mutate: fn(MissionDatum) -> MissionDatum,
) -> Transaction {
  expect [cid] = derive_child_ids(parent_ref, 1)
  let base_child =
    MissionDatum {
      ..parent_datum,
      mission_id: cid,
      parent_id: Some(parent_datum.mission_id),
      agent_pkh: child_agent_pkh,
      max_payment: parent_datum.max_payment / 2,
      depth: parent_datum.depth + 1,
    }
  let child = mutate(base_child)
  let mission_in = Input {
    output_reference: parent_ref,
    output: mission_output(test_policy_id, parent_datum, in_lovelace),
  }
  let sponsor_in = Input {
    output_reference: mock_output_reference(9),
    output: ada_output(sponsor_addr(), 5_000_000),
  }
  let spend_red: Redeemer = Delegate { child_count: 1 }
  let mint_red: Redeemer = MintChildren { parent: parent_ref, child_count: 1 }
  let redeemers: Pairs<ScriptPurpose, Redeemer> = [
    Pair(Spend(parent_ref), spend_red),
    Pair(Mint(test_policy_id), mint_red),
  ]
  Transaction {
    ..placeholder,
    inputs: [mission_in, sponsor_in],
    outputs: [
      mission_output(test_policy_id, parent_datum, parent_out_lovelace),
      mission_output(test_policy_id, child, child_lovelace),
      ada_output(sponsor_addr(), 4_500_000),
    ],
    mint: from_asset(test_policy_id, cid, 1),
    validity_range: interval.between(1_000_000_000_000, 1_500_000_000_000),
    extra_signatories: [agent_pkh, sponsor_pkh],
    redeemers,
  }
}

fn id_mutation(d: MissionDatum) -> MissionDatum {
  d
}

// ------------------------------------------------------------------------------
// T13.1 — Identity: deterministic, collision-free, domain-separated ids
// ------------------------------------------------------------------------------

// INV-06: child ids are deterministic, 32 bytes, pairwise distinct, and live in
// a domain disjoint from root ids (distinct `MissionSeed` constructors).
test child_ids_are_deterministic_distinct_and_domain_separated() {
  let parent = mock_output_reference(0)
  let other_parent = mock_output_reference(1)
  let ids = derive_child_ids(parent, max_child_count)
  expect [i0, i1, i2, i3] = ids
  let all_32 =
    list.all(ids, fn(b) { bytearray.length(b) == 32 })
  let pairwise_distinct =
    !list.has([i1, i2, i3], i0) && !list.has([i2, i3], i1) && i2 != i3
  all_32 && pairwise_distinct && ids == derive_child_ids(
    parent,
    max_child_count,
  ) && !list.has(ids, root_mission_id(parent)) && !list.has(
    derive_child_ids(other_parent, max_child_count),
    i0,
  )
}

// INV-06: the child output must carry the *derived* id; a forged child id is
// rejected (its token is not among the minted child ids / `child_narrows`).
test delegate_fails_with_forged_child_id() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = delegate_tx_one_child(
    utxo,
    d,
    50_000_000,
    30_000_000,
    20_000_000,
    fn(c) { MissionDatum { ..c, mission_id: root_mission_id(utxo) } },
  )
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx)
}

// ------------------------------------------------------------------------------
// T13.2 — Fan-out limit: 4 children (`max_child_count`)
// ------------------------------------------------------------------------------

// INV-02/05/06: the maximum fan-out of a single Delegate must validate, with
// exact conservation across 1 parent continuation + 4 children.
test delegate_four_children_succeeds() {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = valid_delegate_tx(
    utxo,
    d,
    50_000_000,
    10_000_000,
    [10_000_000, 10_000_000, 10_000_000, 10_000_000],
  )
  mission.spend(Some(d), Delegate { child_count: max_child_count }, utxo, tx) && mission.mint(
    MintChildren { parent: utxo, child_count: max_child_count },
    test_policy_id,
    tx,
  )
}

// INV-02: one more than `max_child_count` is rejected by the validator.
test delegate_fails_with_five_children() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = valid_delegate_tx(
    utxo,
    d,
    50_000_000,
    10_000_000,
    [8_000_000, 8_000_000, 8_000_000, 8_000_000, 8_000_000],
  )
  mission.spend(Some(d), Delegate { child_count: 5 }, utxo, tx)
}

// INV-02: `child_count == 0` is rejected (`child_count >= 1`).
test delegate_fails_with_zero_children() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = valid_delegate_tx(utxo, d, 50_000_000, 50_000_000, [])
  mission.spend(Some(d), Delegate { child_count: 0 }, utxo, tx)
}

// INV-05: a Delegate cannot hand 100% of the budget to the children: the parent
// continuation is an authentic mission output and therefore needs lovelace > 0.
test delegate_fails_with_empty_parent_continuation() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = valid_delegate_tx(utxo, d, 50_000_000, 0, [50_000_000])
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx)
}

// ------------------------------------------------------------------------------
// T13.3 — Depth limit: `max_allowed_depth == 4`
// ------------------------------------------------------------------------------

// INV-02: a root may declare the maximum allowed depth (4).
test create_root_succeeds_with_max_allowed_depth() {
  let seed = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(seed)),
    max_depth: max_allowed_depth,
  }
  mission.mint(
    CreateRoot { seed },
    test_policy_id,
    create_root_tx_with_datum(seed, d, 50_000_000),
  )
}

// INV-02: `max_depth` beyond `max_allowed_depth` is rejected at creation.
test create_root_fails_above_max_allowed_depth() fail {
  let seed = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(seed)),
    max_depth: max_allowed_depth + 1,
  }
  mission.mint(
    CreateRoot { seed },
    test_policy_id,
    create_root_tx_with_datum(seed, d, 50_000_000),
  )
}

// INV-02: the last legal hop (depth 3 -> 4) with `max_depth == 4` validates.
test delegate_succeeds_at_last_allowed_depth() {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(mock_output_reference(7))),
    mission_id: root_mission_id(utxo),
    parent_id: Some(root_mission_id(mock_output_reference(7))),
    depth: max_allowed_depth - 1,
    max_depth: max_allowed_depth,
  }
  let tx = valid_delegate_tx(utxo, d, 50_000_000, 30_000_000, [20_000_000])
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx) && mission.mint(
    MintChildren { parent: utxo, child_count: 1 },
    test_policy_id,
    tx,
  )
}

// INV-02: at `depth == max_depth` the chain stops (`depth < max_depth` fails).
test delegate_fails_at_max_allowed_depth() fail {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    depth: max_allowed_depth,
    max_depth: max_allowed_depth,
  }
  let tx = valid_delegate_tx(utxo, d, 50_000_000, 30_000_000, [20_000_000])
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx)
}

// INV-02: `max_depth` is immutable along the chain -- a child cannot raise it.
test delegate_fails_when_child_raises_max_depth() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = delegate_tx_one_child(
    utxo,
    d,
    50_000_000,
    30_000_000,
    20_000_000,
    fn(c) { MissionDatum { ..c, max_depth: c.max_depth + 1 } },
  )
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx)
}

// ------------------------------------------------------------------------------
// T13.4 — Allowlist limit: 16 recipients (`max_recipients`)
// ------------------------------------------------------------------------------

// INV-04: a full 16-entry allowlist is accepted at creation.
test create_root_succeeds_with_sixteen_recipients() {
  let seed = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(seed)),
    recipients: vendor_allowlist(max_recipients),
  }
  mission.mint(
    CreateRoot { seed },
    test_policy_id,
    create_root_tx_with_datum(seed, d, 50_000_000),
  )
}

// INV-04: 17 entries exceed `max_recipients` and are rejected.
test create_root_fails_with_seventeen_recipients() fail {
  let seed = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(seed)),
    recipients: vendor_allowlist(max_recipients + 1),
  }
  mission.mint(
    CreateRoot { seed },
    test_policy_id,
    create_root_tx_with_datum(seed, d, 50_000_000),
  )
}

// INV-04: duplicate entries are rejected (the allowlist must be a set).
test create_root_fails_with_duplicate_recipients() fail {
  let seed = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(seed)),
    recipients: [vendor_n_addr(0), vendor_n_addr(1), vendor_n_addr(0)],
  }
  mission.mint(
    CreateRoot { seed },
    test_policy_id,
    create_root_tx_with_datum(seed, d, 50_000_000),
  )
}

// INV-04: worst-case Pay scan -- 16-entry allowlist, paying the LAST entry.
test pay_succeeds_with_sixteen_recipients_paying_the_last() {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    recipients: vendor_allowlist(max_recipients),
  }
  let last = vendor_n_addr(max_recipients - 1)
  let tx = pay_tx_to(utxo, d, 50_000_000, 5_000_000, last)
  mission.spend(Some(d), Pay { recipient: last, amount: 5_000_000 }, utxo, tx)
}

// INV-02/04: a 16-entry allowlist delegated down to a 16-entry subset (worst
// case for the `recipients subset-of parent.recipients` check).
test delegate_succeeds_with_sixteen_recipient_subset() {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    recipients: vendor_allowlist(max_recipients),
  }
  let tx = valid_delegate_tx(utxo, d, 50_000_000, 30_000_000, [20_000_000])
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx) && mission.mint(
    MintChildren { parent: utxo, child_count: 1 },
    test_policy_id,
    tx,
  )
}

// ------------------------------------------------------------------------------
// T13.5 — Extra inputs
// ------------------------------------------------------------------------------

// Extra plain-ADA inputs (sponsor funding / collateral top-ups) do not break a
// Pay: the single-mission-input rule only counts script or policy-token inputs.
test pay_succeeds_with_extra_plain_ada_inputs() {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_pay_tx(utxo, d, 50_000_000, 5_000_000)
  let extras =
    list.map(
      list.range(20, 22),
      fn(i) {
        Input {
          output_reference: mock_output_reference(i),
          output: ada_output(sponsor_addr(), 2_000_000),
        }
      },
    )
  let tx = Transaction { ..base, inputs: list.concat(base.inputs, extras) }
  mission.spend(
    Some(d),
    Pay { recipient: vendor_addr(), amount: 5_000_000 },
    utxo,
    tx,
  )
}

// INV-01: a loose mission token carried by an ordinary (non-script) input still
// counts as a mission input, so the transaction is rejected.
test pay_fails_with_extra_input_holding_a_mission_token() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_pay_tx(utxo, d, 50_000_000, 5_000_000)
  let token_in = Input {
    output_reference: mock_output_reference(30),
    output: Output {
      address: other_vendor_addr(),
      value: assets.merge(
        from_lovelace(2_000_000),
        from_asset(test_policy_id, root_mission_id(mock_output_reference(31)), 1),
      ),
      datum: NoDatum,
      reference_script: None,
    },
  }
  let tx = Transaction { ..base, inputs: [token_in, ..base.inputs] }
  mission.spend(
    Some(d),
    Pay { recipient: vendor_addr(), amount: 5_000_000 },
    utxo,
    tx,
  )
}

// INV-01: `CreateRoot` must not consume any mission input or policy token.
test create_root_fails_with_extra_input_holding_a_mission_token() fail {
  let seed = mock_output_reference(0)
  let base = valid_create_root_tx(seed, 50_000_000)
  let token_in = Input {
    output_reference: mock_output_reference(30),
    output: Output {
      address: other_vendor_addr(),
      value: assets.merge(
        from_lovelace(2_000_000),
        from_asset(test_policy_id, root_mission_id(mock_output_reference(31)), 1),
      ),
      datum: NoDatum,
      reference_script: None,
    },
  }
  let tx = Transaction { ..base, inputs: [token_in, ..base.inputs] }
  mission.mint(CreateRoot { seed }, test_policy_id, tx)
}

// INV-01: two authentic mission inputs in a Delegate are rejected (this is also
// why a cascade close / multi-mission transaction cannot be built).
test delegate_fails_with_two_mission_inputs() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_delegate_tx(utxo, d, 50_000_000, 30_000_000, [20_000_000])
  let other = MissionDatum {
    ..d,
    mission_id: root_mission_id(mock_output_reference(40)),
  }
  let extra_in = Input {
    output_reference: mock_output_reference(40),
    output: mission_output(test_policy_id, other, 10_000_000),
  }
  let tx = Transaction { ..base, inputs: [extra_in, ..base.inputs] }
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx)
}

// ------------------------------------------------------------------------------
// T13.6 — Invalid asset
// ------------------------------------------------------------------------------

// INV-04: P0 is ADA-only; a non-ADA `asset` in the root datum is rejected.
test create_root_fails_with_non_ada_asset() fail {
  let seed = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(seed)),
    asset: AssetClass { policy_id: foreign_policy_id, asset_name: "USDM" },
  }
  mission.mint(
    CreateRoot { seed },
    test_policy_id,
    create_root_tx_with_datum(seed, d, 50_000_000),
  )
}

// INV-06: an authentic mission output carries ONLY lovelace plus its own token;
// a foreign native token smuggled into the root output is rejected.
test create_root_fails_with_foreign_token_in_mission_output() fail {
  let seed = mock_output_reference(0)
  let d = sample_datum(root_mission_id(seed))
  let base = valid_create_root_tx(seed, 50_000_000)
  let tx = Transaction {
    ..base,
    outputs: [
      mission_output_with_extra_token(test_policy_id, d, 50_000_000),
      ada_output(owner_addr(), 2_000_000),
      ada_output(sponsor_addr(), 4_500_000),
    ],
  }
  mission.mint(CreateRoot { seed }, test_policy_id, tx)
}

// INV-06: the same rule on the Pay continuation -- no token may be added to or
// removed from the mission UTxO.
test pay_fails_with_foreign_token_in_continuation() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_pay_tx(utxo, d, 50_000_000, 5_000_000)
  let tx = Transaction {
    ..base,
    outputs: [
      mission_output_with_extra_token(test_policy_id, d, 45_000_000),
      ada_output(vendor_addr(), 5_000_000),
      ada_output(sponsor_addr(), 4_700_000),
    ],
  }
  mission.spend(
    Some(d),
    Pay { recipient: vendor_addr(), amount: 5_000_000 },
    utxo,
    tx,
  )
}

// INV-04/06: the payment leg must be ADA-only; a tokenised payout is rejected.
test pay_fails_when_payment_output_carries_a_token() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_pay_tx(utxo, d, 50_000_000, 5_000_000)
  let tx = Transaction {
    ..base,
    outputs: [
      mission_output(test_policy_id, d, 45_000_000),
      Output {
        address: vendor_addr(),
        value: assets.merge(
          from_lovelace(5_000_000),
          from_asset(foreign_policy_id, "USDM", 1),
        ),
        datum: NoDatum,
        reference_script: None,
      },
      ada_output(sponsor_addr(), 4_700_000),
    ],
  }
  mission.spend(
    Some(d),
    Pay { recipient: vendor_addr(), amount: 5_000_000 },
    utxo,
    tx,
  )
}

// ------------------------------------------------------------------------------
// T13.7 — Invalid datum
// ------------------------------------------------------------------------------

// A spend with no datum attached is rejected (`expect Some(mission_datum)`).
test pay_fails_with_missing_spend_datum() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = valid_pay_tx(utxo, d, 50_000_000, 5_000_000)
  mission.spend(
    None,
    Pay { recipient: vendor_addr(), amount: 5_000_000 },
    utxo,
    tx,
  )
}

// INV-01: the datum passed to the spend must be the datum actually stored in
// the mission input (`in_datum == mission_datum`), so a relaxed copy cannot be
// substituted to widen the cap.
test pay_fails_when_spend_datum_differs_from_input_datum() fail {
  let utxo = mock_output_reference(0)
  let real = sample_datum(root_mission_id(utxo))
  let forged = MissionDatum { ..real, max_payment: 50_000_000 }
  let tx = pay_tx_to(utxo, real, 50_000_000, 30_000_000, vendor_addr())
  mission.spend(
    Some(forged),
    Pay { recipient: vendor_addr(), amount: 30_000_000 },
    utxo,
    tx,
  )
}

// INV-06: a mission output must carry an inline datum; `NoDatum` is rejected.
test pay_fails_when_continuation_has_no_datum() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_pay_tx(utxo, d, 50_000_000, 5_000_000)
  let tx = Transaction {
    ..base,
    outputs: [
      mission_output_with_datum(
        test_policy_id,
        d.mission_id,
        NoDatum,
        45_000_000,
      ),
      ada_output(vendor_addr(), 5_000_000),
      ada_output(sponsor_addr(), 4_700_000),
    ],
  }
  mission.spend(
    Some(d),
    Pay { recipient: vendor_addr(), amount: 5_000_000 },
    utxo,
    tx,
  )
}

// INV-06: an inline datum that does not decode as a `MissionDatum` is rejected.
test pay_fails_when_continuation_datum_is_undecodable() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let garbage: Data = 42
  let base = valid_pay_tx(utxo, d, 50_000_000, 5_000_000)
  let tx = Transaction {
    ..base,
    outputs: [
      mission_output_with_datum(
        test_policy_id,
        d.mission_id,
        InlineDatum(garbage),
        45_000_000,
      ),
      ada_output(vendor_addr(), 5_000_000),
      ada_output(sponsor_addr(), 4_700_000),
    ],
  }
  mission.spend(
    Some(d),
    Pay { recipient: vendor_addr(), amount: 5_000_000 },
    utxo,
    tx,
  )
}

// INV-06: the root datum id must equal `root_mission_id(seed)`.
test create_root_fails_with_forged_mission_id() fail {
  let seed = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(seed)),
    mission_id: root_mission_id(mock_output_reference(5)),
    root_id: root_mission_id(mock_output_reference(5)),
  }
  mission.mint(
    CreateRoot { seed },
    test_policy_id,
    create_root_tx_with_datum(seed, d, 50_000_000),
  )
}

// ABI guard: the datum `version` is pinned to 1 at creation and on every child.
test create_root_fails_with_unknown_datum_version() fail {
  let seed = mock_output_reference(0)
  let d = MissionDatum { ..sample_datum(root_mission_id(seed)), version: 2 }
  mission.mint(
    CreateRoot { seed },
    test_policy_id,
    create_root_tx_with_datum(seed, d, 50_000_000),
  )
}

// ==============================================================================
// T05 — The four required rejections, proved at the validator
// ==============================================================================
// (1) payment above the cap          -> `pay_fails_over_cap` (above)
// (2) recipient outside the allowlist -> `pay_fails_unauthorized_recipient`
// (3) expired mission                 -> `pay_fails_when_expired`
// (4) Delegate with a WIDENED policy  -> the four tests below, one per
//     dimension: budget, cap, allowlist, expiry.

// T05.4a — INV-05: widened BUDGET. The children cannot receive more than the
// parent input held: `in_lovelace == parent_out + sum(children)` is exact.
test delegate_fails_when_child_budget_exceeds_parent_input() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  // 10M parent continuation + 45M child = 55M out of a 50M input.
  let tx = delegate_tx_one_child(
    utxo,
    d,
    50_000_000,
    10_000_000,
    45_000_000,
    id_mutation,
  )
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx)
}

// T05.4b — INV-02: widened per-payment CAP.
test delegate_fails_when_child_cap_exceeds_parent_cap() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = delegate_tx_one_child(
    utxo,
    d,
    50_000_000,
    30_000_000,
    20_000_000,
    fn(c) { MissionDatum { ..c, max_payment: d.max_payment + 1 } },
  )
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx)
}

// T05.4c — INV-02: widened ALLOWLIST (an address the parent could not pay).
test delegate_fails_when_child_allowlist_is_broader() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = delegate_tx_one_child(
    utxo,
    d,
    50_000_000,
    30_000_000,
    20_000_000,
    fn(c) {
      MissionDatum { ..c, recipients: [vendor_addr(), other_vendor_addr()] }
    },
  )
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx)
}

// T05.4d — INV-02: widened EXPIRY (a child outliving its parent).
test delegate_fails_when_child_expiry_is_later_than_parent() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = delegate_tx_one_child(
    utxo,
    d,
    50_000_000,
    30_000_000,
    20_000_000,
    fn(c) { MissionDatum { ..c, expiry_ms: d.expiry_ms + 1 } },
  )
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx)
}

// T05.4e — INV-02: a non-delegating parent cannot grant delegation rights.
test delegate_fails_when_child_gains_delegation_right() fail {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    may_delegate: False,
  }
  let tx = delegate_tx_one_child(
    utxo,
    d,
    50_000_000,
    30_000_000,
    20_000_000,
    fn(c) { MissionDatum { ..c, may_delegate: True } },
  )
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx)
}

// ------------------------------------------------------------------------------
// T05 — Close: the destination of the remainder is fixed by the validator
// ------------------------------------------------------------------------------

// INV-05/06: the whole mission balance must land on `owner_return_address`
// (taken from the authenticated input datum). Redirecting it to an
// agent-chosen address is rejected ON CHAIN, not by the API.
test close_fails_when_remainder_is_redirected() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_close_tx(utxo, d, 50_000_000)
  let tx = Transaction {
    ..base,
    outputs: [
      ada_output(other_vendor_addr(), 50_000_000),
      ada_output(sponsor_addr(), 4_700_000),
    ],
  }
  mission.spend(Some(d), Close, utxo, tx)
}

// INV-05: splitting the remainder (part to the owner, part elsewhere) is also
// rejected: the only non-return output allowed is one ADA-only sponsor change.
test close_fails_when_remainder_is_split_with_a_third_party() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_close_tx(utxo, d, 50_000_000)
  let tx = Transaction {
    ..base,
    outputs: [
      ada_output(owner_addr(), 30_000_000),
      ada_output(other_vendor_addr(), 20_000_000),
      ada_output(sponsor_addr(), 4_700_000),
    ],
  }
  mission.spend(Some(d), Close, utxo, tx)
}

// INV-03: Close requires the OWNER key. The mission's agent key alone cannot
// close the mission on chain -- "self-close by the agent" is a backend
// behaviour executed with the custodial owner key, not an on-chain capability.
test close_by_agent_key_alone_is_rejected_on_chain() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_close_tx(utxo, d, 50_000_000)
  let tx = Transaction { ..base, extra_signatories: [agent_pkh] }
  mission.spend(Some(d), Close, utxo, tx)
}

// INV-01/05: a Close must consume exactly one mission UTxO, so a cascade close
// (parent + child in one transaction) cannot be built at all.
test close_fails_with_parent_and_child_in_one_transaction() fail {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let child = MissionDatum {
    ..d,
    mission_id: root_mission_id(mock_output_reference(41)),
    parent_id: Some(d.mission_id),
    agent_pkh: child_agent_pkh,
    depth: 1,
  }
  let base = valid_close_tx(utxo, d, 50_000_000)
  let child_in = Input {
    output_reference: mock_output_reference(41),
    output: mission_output(test_policy_id, child, 10_000_000),
  }
  let tx = Transaction { ..base, inputs: [child_in, ..base.inputs] }
  mission.spend(Some(d), Close, utxo, tx)
}

// ==============================================================================
// Documented NON-guarantees (passing tests that pin what Aiken does NOT check)
// ==============================================================================

// The Sponsor signature is required ONLY by `CreateRoot`. Pay validates with
// the mission agent's signature alone. Deliberate: the Sponsor's consent is
// still needed in practice because it must supply fee inputs and collateral,
// which the ledger enforces, not this validator.
test pay_succeeds_without_sponsor_signature() {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_pay_tx(utxo, d, 50_000_000, 5_000_000)
  let tx = Transaction { ..base, extra_signatories: [agent_pkh] }
  mission.spend(
    Some(d),
    Pay { recipient: vendor_addr(), amount: 5_000_000 },
    utxo,
    tx,
  )
}

// Same for Delegate: only the parent agent's signature is required.
test delegate_succeeds_without_sponsor_signature() {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_delegate_tx(utxo, d, 50_000_000, 30_000_000, [20_000_000])
  let tx = Transaction { ..base, extra_signatories: [agent_pkh] }
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx)
}

// Same for Close: only the owner's signature is required.
test close_succeeds_without_sponsor_signature() {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_close_tx(utxo, d, 50_000_000)
  let tx = Transaction { ..base, extra_signatories: [owner_pkh] }
  mission.spend(Some(d), Close, utxo, tx)
}

// Close ignores `expiry_ms` on purpose: the owner must always be able to
// recover the remainder, including long after the mission expired.
test close_succeeds_after_expiry() {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let base = valid_close_tx(utxo, d, 50_000_000)
  let tx = Transaction {
    ..base,
    validity_range: interval.between(2_100_000_000_000, 2_200_000_000_000),
  }
  mission.spend(Some(d), Close, utxo, tx) && mission.mint(
    BurnMission { mission: utxo },
    test_policy_id,
    tx,
  )
}

// A child may KEEP the parent's agent key: `child_narrows` requires that
// authority is not widened, not that the key is cryptographically distinct.
// Per-mission key separation is an ADR-002 backend policy, not an invariant of
// this validator.
test delegate_succeeds_when_child_keeps_parent_agent_key_is_not_enforced_on_chain() {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = delegate_tx_one_child(
    utxo,
    d,
    50_000_000,
    30_000_000,
    20_000_000,
    fn(c) { MissionDatum { ..c, agent_pkh: d.agent_pkh } },
  )
  mission.spend(Some(d), Delegate { child_count: 1 }, utxo, tx) && mission.mint(
    MintChildren { parent: utxo, child_count: 1 },
    test_policy_id,
    tx,
  )
}

// INV-07 only knows the mission's OWN `agent_pkh`. A second key the same actor
// controls is indistinguishable from an honest vendor: here the agent is paid
// through `vendor_n_addr(3)`, an allowlisted address, and the payment passes.
// The barrier is the owner curating the allowlist, not the validator.
test pay_to_a_second_key_of_the_same_actor_is_not_enforced_on_chain() {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    recipients: vendor_allowlist(max_recipients),
  }
  let second_key = vendor_n_addr(3)
  let tx = pay_tx_to(utxo, d, 50_000_000, 5_000_000, second_key)
  mission.spend(
    Some(d),
    Pay { recipient: second_key, amount: 5_000_000 },
    utxo,
    tx,
  )
}

// `max_payment` is a PER-PAYMENT cap, not a per-period or per-transaction-count
// budget: the datum holds no counter, so the agent may repeat payments at the
// cap until the budget is exhausted. Aggregate/velocity limits are backend
// policy. Here the same datum pays the cap twice, in two transitions.
test cap_is_per_payment_not_per_period() {
  let utxo1 = mock_output_reference(0)
  let utxo2 = mock_output_reference(1)
  let d = sample_datum(root_mission_id(utxo1))
  let first = pay_tx_to(utxo1, d, 50_000_000, d.max_payment, vendor_addr())
  let second = pay_tx_to(utxo2, d, 40_000_000, d.max_payment, vendor_addr())
  mission.spend(
    Some(d),
    Pay { recipient: vendor_addr(), amount: d.max_payment },
    utxo1,
    first,
  ) && mission.spend(
    Some(d),
    Pay { recipient: vendor_addr(), amount: d.max_payment },
    utxo2,
    second,
  )
}

// ------------------------------------------------------------------------------
// exUnits baselines
// ------------------------------------------------------------------------------
// `aiken check` reports the execution units of the WHOLE test expression, which
// includes building the Transaction fixture in Aiken (and, for Delegate, the
// blake2b_256 derivations inside `derive_child_ids`). These two tests build the
// exact same fixtures as the two heaviest cases and then do nothing, so
// `heavy test - baseline` brackets the cost attributable to the validator
// itself. They are measurements of this test harness, not of a ledger
// evaluation: the authoritative per-redeemer cost comes from the node.

test bench_fixture_only_four_children() {
  let utxo = mock_output_reference(0)
  let d = sample_datum(root_mission_id(utxo))
  let tx = valid_delegate_tx(
    utxo,
    d,
    50_000_000,
    10_000_000,
    [10_000_000, 10_000_000, 10_000_000, 10_000_000],
  )
  tx.inputs != []
}

test bench_fixture_only_sixteen_recipient_delegate() {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    recipients: vendor_allowlist(max_recipients),
  }
  let tx = valid_delegate_tx(utxo, d, 50_000_000, 30_000_000, [20_000_000])
  tx.inputs != []
}

test bench_fixture_only_sixteen_recipient_pay() {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    recipients: vendor_allowlist(max_recipients),
  }
  let last = vendor_n_addr(max_recipients - 1)
  let tx = pay_tx_to(utxo, d, 50_000_000, 5_000_000, last)
  tx.inputs != []
}

// Absolute worst case the protocol admits in one transaction: the maximum
// fan-out (4 children) where the parent AND every child carry a full 16-entry
// allowlist, so `child_narrows` runs 16x16 subset checks per child on top of
// four blake2b_256 id derivations. Both redeemers are evaluated, which is what
// the ledger charges against a single transaction budget.
test delegate_worst_case_four_children_sixteen_recipients() {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    recipients: vendor_allowlist(max_recipients),
  }
  let tx = valid_delegate_tx(
    utxo,
    d,
    50_000_000,
    10_000_000,
    [10_000_000, 10_000_000, 10_000_000, 10_000_000],
  )
  mission.spend(Some(d), Delegate { child_count: max_child_count }, utxo, tx) && mission.mint(
    MintChildren { parent: utxo, child_count: max_child_count },
    test_policy_id,
    tx,
  )
}

test bench_fixture_only_worst_case() {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    recipients: vendor_allowlist(max_recipients),
  }
  let tx = valid_delegate_tx(
    utxo,
    d,
    50_000_000,
    10_000_000,
    [10_000_000, 10_000_000, 10_000_000, 10_000_000],
  )
  tx.inputs != []
}

// Scaling grid for the Delegate path. `validate_delegate` is the hot path
// because `child_narrows` runs, per child, an O(n^2) duplicate scan inside
// `valid_recipients` plus an O(n*m) subset scan against the parent allowlist.
// These points let the exUnits curve be read against the protocol budget.

test delegate_four_children_eight_recipients() {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    recipients: vendor_allowlist(8),
  }
  let tx = valid_delegate_tx(
    utxo,
    d,
    50_000_000,
    10_000_000,
    [10_000_000, 10_000_000, 10_000_000, 10_000_000],
  )
  mission.spend(Some(d), Delegate { child_count: max_child_count }, utxo, tx) && mission.mint(
    MintChildren { parent: utxo, child_count: max_child_count },
    test_policy_id,
    tx,
  )
}

test bench_fixture_only_four_children_eight_recipients() {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    recipients: vendor_allowlist(8),
  }
  let tx = valid_delegate_tx(
    utxo,
    d,
    50_000_000,
    10_000_000,
    [10_000_000, 10_000_000, 10_000_000, 10_000_000],
  )
  tx.inputs != []
}

test delegate_two_children_sixteen_recipients() {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    recipients: vendor_allowlist(max_recipients),
  }
  let tx = valid_delegate_tx(
    utxo,
    d,
    50_000_000,
    30_000_000,
    [10_000_000, 10_000_000],
  )
  mission.spend(Some(d), Delegate { child_count: 2 }, utxo, tx) && mission.mint(
    MintChildren { parent: utxo, child_count: 2 },
    test_policy_id,
    tx,
  )
}

test bench_fixture_only_two_children_sixteen_recipients() {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    recipients: vendor_allowlist(max_recipients),
  }
  let tx = valid_delegate_tx(
    utxo,
    d,
    50_000_000,
    30_000_000,
    [10_000_000, 10_000_000],
  )
  tx.inputs != []
}

// `validate_delegate` is evaluated IN FULL twice per transaction: once for the
// `Spend` redeemer and once for the `Mint` redeemer. This bench isolates the
// spend leg of the worst case so the duplication is visible in the numbers.
test bench_worst_case_spend_leg_only() {
  let utxo = mock_output_reference(0)
  let d = MissionDatum {
    ..sample_datum(root_mission_id(utxo)),
    recipients: vendor_allowlist(max_recipients),
  }
  let tx = valid_delegate_tx(
    utxo,
    d,
    50_000_000,
    10_000_000,
    [10_000_000, 10_000_000, 10_000_000, 10_000_000],
  )
  mission.spend(Some(d), Delegate { child_count: max_child_count }, utxo, tx)
}
