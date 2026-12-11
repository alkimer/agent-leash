use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets.{Assets, PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Mint, Output, OutputReference, Redeemer, ScriptPurpose,
  Spend, Transaction,
}
use mission/policy.{child_narrows, valid_root_datum}
use mission/types.{MintRedeemer, MissionDatum, SpendRedeemer}

/// Construct the canonical P0 script address (no stake credential).
pub fn script_address_of(policy_id: PolicyId) -> Address {
  Address { payment_credential: Script(policy_id), stake_credential: None }
}

/// Prohibit extraneous ledger effects that could alter balance or authority in P0.
pub fn no_extraneous_effects(tx: Transaction) -> Bool {
  tx.certificates == [] && tx.withdrawals == [] && tx.proposal_procedures == [] && tx.votes == [] && tx.current_treasury_amount == None && tx.treasury_donation == None
}

/// Check whether an output touches the mission script credential or carries
/// any token under `policy_id`.
pub fn is_mission_or_token_output(
  out: Output,
  script_cred: Credential,
  policy_id: PolicyId,
) -> Bool {
  out.address.payment_credential == script_cred || !dict.is_empty(
    assets.tokens(out.value, policy_id),
  )
}

/// Parse and verify an authentic mission output:
/// - exact `script_address`
/// - no `reference_script`
/// - `InlineDatum` decoding to `MissionDatum`
/// - value contains ONLY lovelace (> 0) and 1 token `(policy_id, datum.mission_id, 1)`.
pub fn parse_authentic_mission_output(
  out: Output,
  script_address: Address,
  policy_id: PolicyId,
) -> Option<(MissionDatum, Int)> {
  if out.address == script_address && out.reference_script == None {
    when out.datum is {
      InlineDatum(raw_datum) -> {
        expect parsed: MissionDatum = raw_datum
        let expected_tokens = assets.from_asset(policy_id, parsed.mission_id, 1)
        let lovelace = assets.lovelace_of(out.value)
        if assets.without_lovelace(out.value) == expected_tokens && lovelace > 0 {
          Some((parsed, lovelace))
        } else {
          None
        }
      }
      _ -> None
    }
  } else {
    None
  }
}

/// Verify that no transaction input belongs to `script_cred` or carries `policy_id` tokens.
pub fn has_no_mission_inputs(
  inputs: List<Input>,
  script_cred: Credential,
  policy_id: PolicyId,
) -> Bool {
  !list.any(
    inputs,
    fn(inp) { is_mission_or_token_output(inp.output, script_cred, policy_id) },
  )
}

/// Find the single authentic mission input in `tx.inputs`. Fails if 0 or >1
/// inputs touch `script_cred` or `policy_id`, or if the input is not authentic.
pub fn find_single_mission_input(
  inputs: List<Input>,
  script_address: Address,
  policy_id: PolicyId,
) -> (Input, MissionDatum, Int) {
  let script_cred = script_address.payment_credential
  let mission_inputs =
    list.filter(
      inputs,
      fn(inp) { is_mission_or_token_output(inp.output, script_cred, policy_id) },
    )
  expect [single_input] = mission_inputs
  expect Some((datum, lovelace)) =
    parse_authentic_mission_output(single_input.output, script_address, policy_id)
  (single_input, datum, lovelace)
}

/// Verify that an output carries only ADA (no native tokens, no reference script).
pub fn only_ada_output(out: Output) -> Bool {
  assets.without_lovelace(out.value) == assets.zero && out.reference_script == None
}

/// Verify that all remaining non-mission outputs are at most 1 ADA-only change
/// output to `sponsor_addr`.
pub fn valid_sponsor_change_outputs(
  outputs: List<Output>,
  sponsor_addr: Address,
) -> Bool {
  when outputs is {
    [] -> True
    [only_out] ->
      only_out.address == sponsor_addr && only_ada_output(only_out)
    _ -> False
  }
}

/// Verify that `tx.mint` contains exactly `(policy_id, asset_name, qty)` and nothing else.
pub fn exact_single_mint(
  mint: Assets,
  policy_id: PolicyId,
  asset_name: ByteArray,
  qty: Int,
) -> Bool {
  assets.flatten(mint) == [(policy_id, asset_name, qty)]
}

/// Verify that `tx.mint` contains `+1` for each ID in `child_ids` under `policy_id`
/// and no other minted/burned assets.
pub fn exact_children_mint(
  mint: Assets,
  policy_id: PolicyId,
  child_ids: List<ByteArray>,
) -> Bool {
  let flat = assets.flatten(mint)
  list.length(flat) == list.length(child_ids) && list.all(
    flat,
    fn(entry) {
      let (p, name, qty) = entry
      p == policy_id && qty == 1 && list.has(child_ids, name)
    },
  ) && list.all(
    child_ids,
    fn(cid) { assets.quantity_of(mint, policy_id, cid) == 1 },
  )
}

/// Check that the `Spend(utxo)` redeemer in `tx.redeemers` matches `expected`.
pub fn has_spend_redeemer(
  redeemers: Pairs<ScriptPurpose, Redeemer>,
  utxo: OutputReference,
  expected: SpendRedeemer,
) -> Bool {
  when pairs.get_first(redeemers, Spend(utxo)) is {
    Some(raw) -> {
      expect r: SpendRedeemer = raw
      r == expected
    }
    None -> False
  }
}

/// Check that the `Mint(policy_id)` redeemer in `tx.redeemers` matches `expected`.
pub fn has_mint_redeemer(
  redeemers: Pairs<ScriptPurpose, Redeemer>,
  policy_id: PolicyId,
  expected: MintRedeemer,
) -> Bool {
  when pairs.get_first(redeemers, Mint(policy_id)) is {
    Some(raw) -> {
      expect r: MintRedeemer = raw
      r == expected
    }
    None -> False
  }
}

/// Validate outputs for `CreateRoot`:
/// - exactly 1 authentic root mission output at `script_address`
/// - non-mission outputs: at most 1 ADA-only change to owner and at most 1 ADA-only change to sponsor.
pub fn validate_root_outputs(
  outputs: List<Output>,
  script_address: Address,
  policy_id: PolicyId,
  root_id: ByteArray,
  tx: Transaction,
) -> Option<MissionDatum> {
  let script_cred = script_address.payment_credential
  let (mission_outs, other_outs) =
    list.partition(
      outputs,
      fn(o) { is_mission_or_token_output(o, script_cred, policy_id) },
    )
  when mission_outs is {
    [root_out] ->
      when parse_authentic_mission_output(root_out, script_address, policy_id) is {
        Some((root_datum, _lovelace)) ->
          if valid_root_datum(root_datum, root_id, tx) && valid_root_change_outputs(
            other_outs,
            root_datum.owner_pkh,
            root_datum.fee_sponsor_address,
          ) {
            Some(root_datum)
          } else {
            None
          }
        None -> None
      }
    _ -> None
  }
}

fn valid_root_change_outputs(
  outputs: List<Output>,
  owner_pkh: ByteArray,
  sponsor_addr: Address,
) -> Bool {
  let (owner_outs, non_owner_outs) =
    list.partition(
      outputs,
      fn(o) { o.address.payment_credential == VerificationKey(owner_pkh) },
    )
  let (sponsor_outs, unknown_outs) =
    list.partition(non_owner_outs, fn(o) { o.address == sponsor_addr })
  unknown_outs == [] && list.length(owner_outs) <= 1 && list.all(
    owner_outs,
    only_ada_output,
  ) && list.length(sponsor_outs) <= 1 && list.all(
    sponsor_outs,
    only_ada_output,
  )
}

/// Validate outputs for `Pay`:
/// - 1 authentic continuation mission output with identical datum and `in_lovelace - amount`
/// - 1 ADA-only payment output to `recipient` with exact `amount`
/// - at most 1 ADA-only change output to `fee_sponsor_address`.
pub fn validate_pay_outputs(
  outputs: List<Output>,
  script_address: Address,
  policy_id: PolicyId,
  expected_datum: MissionDatum,
  in_lovelace: Int,
  recipient: Address,
  amount: Int,
) -> Bool {
  let script_cred = script_address.payment_credential
  let (mission_outs, other_outs) =
    list.partition(
      outputs,
      fn(o) { is_mission_or_token_output(o, script_cred, policy_id) },
    )
  let valid_continuation =
    when mission_outs is {
      [cont_out] ->
        when parse_authentic_mission_output(cont_out, script_address, policy_id) is {
          Some((out_datum, out_lovelace)) ->
            out_datum == expected_datum && out_lovelace == in_lovelace - amount
          None -> False
        }
      _ -> False
    }
  let (pay_outs, rest_outs) =
    list.partition(other_outs, fn(o) { o.address == recipient })
  let valid_payment =
    when pay_outs is {
      [pay_out] ->
        only_ada_output(pay_out) && assets.lovelace_of(pay_out.value) == amount
      _ -> False
    }
  valid_continuation && valid_payment && valid_sponsor_change_outputs(
    rest_outs,
    expected_datum.fee_sponsor_address,
  )
}

/// Validate outputs for `Delegate` / `MintChildren`:
/// - 1 authentic parent continuation output with identical datum and `parent_out > 0`
/// - `child_count` authentic child outputs matching `child_ids` with `child_narrows`
/// - exact lovelace conservation: `in_lovelace == parent_out + sum(children)`
/// - at most 1 ADA-only change output to `fee_sponsor_address`.
pub fn validate_delegate_outputs(
  outputs: List<Output>,
  script_address: Address,
  policy_id: PolicyId,
  parent_datum: MissionDatum,
  in_lovelace: Int,
  child_ids: List<ByteArray>,
  tx: Transaction,
) -> Bool {
  let script_cred = script_address.payment_credential
  let (mission_outs, other_outs) =
    list.partition(
      outputs,
      fn(o) { is_mission_or_token_output(o, script_cred, policy_id) },
    )
  let parsed_missions =
    list.filter_map(
      mission_outs,
      fn(o) { parse_authentic_mission_output(o, script_address, policy_id) },
    )
  // Every mission output must have parsed authentically
  let all_authentic =
    list.length(parsed_missions) == list.length(mission_outs) && list.length(
      parsed_missions,
    ) == 1 + list.length(child_ids)
  let (parent_outs, child_outs) =
    list.partition(
      parsed_missions,
      fn(pair) {
        let (d, _) = pair
        d.mission_id == parent_datum.mission_id
      },
    )
  let (valid_parent, parent_out_lovelace) =
    when parent_outs is {
      [(p_datum, p_lovelace)] -> (p_datum == parent_datum, p_lovelace)
      _ -> (False, 0)
    }
  let valid_children =
    list.all(
      child_ids,
      fn(cid) {
        let matches =
          list.filter(
            child_outs,
            fn(pair) {
              let (c_datum, _) = pair
              c_datum.mission_id == cid
            },
          )
        when matches is {
          [(c_datum, _c_lovelace)] ->
            child_narrows(parent_datum, c_datum, cid, tx)
          _ -> False
        }
      },
    )
  let children_sum =
    list.foldl(
      child_outs,
      0,
      fn(pair, acc) {
        let (_, l) = pair
        acc + l
      },
    )
  all_authentic && valid_parent && valid_children && in_lovelace == parent_out_lovelace + children_sum && valid_sponsor_change_outputs(
    other_outs,
    parent_datum.fee_sponsor_address,
  )
}

/// Validate outputs for `Close` / `BurnMission`:
/// - 0 mission-or-token outputs
/// - 1 ADA-only return output to `owner_return_address` with `lovelace >= in_lovelace`
/// - at most 1 ADA-only change output to `fee_sponsor_address`.
pub fn validate_close_outputs(
  outputs: List<Output>,
  script_address: Address,
  policy_id: PolicyId,
  mission_datum: MissionDatum,
  in_lovelace: Int,
) -> Bool {
  let script_cred = script_address.payment_credential
  let (mission_outs, other_outs) =
    list.partition(
      outputs,
      fn(o) { is_mission_or_token_output(o, script_cred, policy_id) },
    )
  let (return_outs, rest_outs) =
    list.partition(
      other_outs,
      fn(o) { o.address == mission_datum.owner_return_address },
    )
  let valid_return =
    when return_outs is {
      [ret_out] ->
        only_ada_output(ret_out) && assets.lovelace_of(ret_out.value) >= in_lovelace
      _ -> False
    }
  mission_outs == [] && valid_return && valid_sponsor_change_outputs(
    rest_outs,
    mission_datum.fee_sponsor_address,
  )
}
