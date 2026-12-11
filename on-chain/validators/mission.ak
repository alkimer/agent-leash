use aiken/collection/list
use aiken/interval
use cardano/address.{Address, Script, VerificationKey, from_verification_key}
use cardano/assets.{PolicyId, from_asset, from_lovelace, zero}
use cardano/script_context.{ScriptContext, Withdrawing}
use cardano/transaction.{
  InlineDatum, Input, Mint, NoDatum, Output, OutputReference, Redeemer,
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
use mission/policy.{max_child_count, signed_by, valid_until, vkey_hash_of}
use mission/types.{
  BurnMission, Close, CreateRoot, Delegate, MintChildren, MintRedeemer,
  MissionDatum, Pay, SpendRedeemer, ada_asset,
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

fn valid_create_root_tx(seed: OutputReference, lovelace: Int) -> Transaction {
  let root_id = root_mission_id(seed)
  let d = sample_datum(root_id)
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
    mint: from_asset(test_policy_id, root_id, 1),
    validity_range: interval.between(1_000_000_000_000, 1_500_000_000_000),
    extra_signatories: [owner_pkh, sponsor_pkh],
  }
}

fn valid_pay_tx(
  mission_ref: OutputReference,
  d: MissionDatum,
  in_lovelace: Int,
  amount: Int,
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
      ada_output(vendor_addr(), amount),
      ada_output(sponsor_addr(), 4_700_000),
    ],
    mint: zero,
    validity_range: interval.between(1_000_000_000_000, 1_500_000_000_000),
    extra_signatories: [agent_pkh, sponsor_pkh],
  }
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
