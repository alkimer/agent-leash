/**
 * C02 Mesh Codec — Plutus V3 Data (Constr) encoders and script/ID helpers
 * matching `on-chain/lib/mission/types.ak` and `on-chain/lib/mission/identity.ak`.
 */

import {
  applyParamsToScript,
  deserializeAddress,
  deserializeDatum,
  mConStr0,
  mConStr1,
  mConStr2,
  mPubKeyAddress,
  mScriptAddress,
  resolveDataHash,
  resolveScriptHash,
  serializeAddressObj,
  serializePlutusScript,
  SLOT_CONFIG_NETWORK,
  unixTimeToEnclosingSlot,
  type Data,
} from '@meshsdk/core';
import type { Address, KeyHash, Lovelace, MissionId, OutRef } from '../shared/index.js';
import { loadBlueprint, type MissionDatum } from './codec.js';

export interface AppliedMissionScript {
  scriptCbor: string;
  scriptHash: string;
  policyId: string;
  scriptAddress: Address;
}

/**
 * Load `mission.mission.spend` from `blueprint/plutus.json` and apply empty params
 * so MeshJS receives the exact CBOR-wrapped Plutus V3 script bytes.
 */
export function getAppliedMissionScript(blueprintPath?: string): AppliedMissionScript {
  const bp = loadBlueprint(blueprintPath);
  const validator =
    bp.validators.find((v) => v.title === 'mission.mission.spend') ??
    bp.validators.find((v) => v.title === 'mission.mission.mint');

  if (!validator?.compiledCode) {
    throw new Error('mission.mission.spend compiledCode not found in blueprint');
  }

  const scriptCbor = applyParamsToScript(validator.compiledCode, []);
  const scriptHash = resolveScriptHash(scriptCbor, 'V3');
  const { address } = serializePlutusScript({ code: scriptCbor, version: 'V3' }, undefined, 0);

  return {
    scriptCbor,
    scriptHash,
    policyId: scriptHash,
    scriptAddress: address,
  };
}

/** Encode `OutputReference { transaction_id, output_index }` as Plutus Data. */
export function plutusOutputReference(ref: OutRef): Data {
  return mConStr0([ref.txHash.toLowerCase(), ref.outputIndex]);
}

/**
 * Derive on-chain `root_mission_id(seed)` matching Aiken:
 * `blake2b_256(cbor.serialise(RootSeed(seed)))`.
 */
export function deriveOnChainRootMissionId(seed: OutRef): MissionId {
  return resolveDataHash(mConStr0([plutusOutputReference(seed)]));
}

/**
 * Derive on-chain `child_mission_id(parent, ordinal)` matching Aiken:
 * `blake2b_256(cbor.serialise(ChildSeed(parent, ordinal)))`.
 */
export function deriveOnChainChildMissionId(parent: OutRef, ordinal: number): MissionId {
  return resolveDataHash(mConStr1([plutusOutputReference(parent), ordinal]));
}

/** Encode a Bech32 Cardano address into Aiken's `cardano/address.Address` Plutus Data. */
export function plutusAddress(bech32Address: Address): Data {
  const parsed = deserializeAddress(bech32Address);
  const stake = parsed.stakeCredentialHash || undefined;
  if (parsed.pubKeyHash) {
    return mPubKeyAddress(parsed.pubKeyHash, stake);
  }
  if (parsed.scriptHash) {
    return mScriptAddress(parsed.scriptHash, stake);
  }
  throw new Error(`Unsupported Cardano address for Plutus Data: ${bech32Address}`);
}

/** Encode `Option<ByteArray>` (`Some` = Constr 0, `None` = Constr 1). */
export function plutusOptionByteArray(value: string | null): Data {
  return value === null ? mConStr1([]) : mConStr0([value.toLowerCase()]);
}

/** Encode Aiken `Bool` (`False` = Constr 0, `True` = Constr 1). */
export function plutusBool(value: boolean): Data {
  return value ? mConStr1([]) : mConStr0([]);
}

/**
 * Encode `MissionDatum` in the exact 15-field ABI order defined in
 * `on-chain/lib/mission/types.ak`.
 */
export function plutusMissionDatum(datum: MissionDatum): Data {
  return mConStr0([
    datum.version,
    datum.missionId.toLowerCase(),
    datum.rootId.toLowerCase(),
    plutusOptionByteArray(datum.parentId),
    datum.ownerPkh.toLowerCase(),
    plutusAddress(datum.ownerReturnAddress),
    plutusAddress(datum.sponsorAddress),
    datum.agentPkh.toLowerCase(),
    mConStr0(['', '']), // ada_asset()
    BigInt(datum.policy.maxPayment),
    datum.policy.recipients.map((addr) => plutusAddress(addr)),
    BigInt(datum.policy.expiryMs),
    plutusBool(datum.policy.mayDelegate),
    datum.depth,
    datum.policy.maxDepth,
  ]);
}

/** Encode `SpendRedeemer::Pay { recipient, amount }`. */
export function plutusPayRedeemer(recipient: Address, amount: Lovelace): Data {
  return mConStr0([plutusAddress(recipient), BigInt(amount)]);
}

/** Encode `SpendRedeemer::Delegate { child_count }`. */
export function plutusDelegateSpendRedeemer(childCount: number): Data {
  return mConStr1([childCount]);
}

/** Encode `SpendRedeemer::Close`. */
export function plutusCloseSpendRedeemer(): Data {
  return mConStr2([]);
}

/** Encode `MintRedeemer::CreateRoot { seed }`. */
export function plutusCreateRootMintRedeemer(seed: OutRef): Data {
  return mConStr0([plutusOutputReference(seed)]);
}

/** Encode `MintRedeemer::MintChildren { parent, child_count }`. */
export function plutusMintChildrenRedeemer(parent: OutRef, childCount: number): Data {
  return mConStr1([plutusOutputReference(parent), childCount]);
}

/** Encode `MintRedeemer::BurnMission { mission }`. */
export function plutusBurnMissionRedeemer(missionRef: OutRef): Data {
  return mConStr2([plutusOutputReference(missionRef)]);
}

/** Convert a UNIX timestamp (ms) to a `preprod` slot number. */
export function preprodMsToSlot(timeMs: number): number {
  return unixTimeToEnclosingSlot(timeMs, SLOT_CONFIG_NETWORK.preprod);
}

/** Extract the 28-byte payment key hash from a Bech32 pubkey address. */
export function extractPaymentKeyHash(address: Address): KeyHash {
  const parsed = deserializeAddress(address);
  if (!parsed.pubKeyHash) {
    throw new Error(`Address does not have a VerificationKey payment credential: ${address}`);
  }
  return parsed.pubKeyHash.toLowerCase();
}

type OnChainPlutusData =
  | { bytes: string }
  | { int: number | bigint }
  | { list: OnChainPlutusData[] }
  | { constructor: number | bigint; fields: OnChainPlutusData[] };

const pdBytes = (d: OnChainPlutusData): string => (d as { bytes: string }).bytes;
const pdInt = (d: OnChainPlutusData): bigint => BigInt((d as { int: number | bigint }).int);
const pdConstr = (d: OnChainPlutusData) =>
  d as { constructor: number | bigint; fields: OnChainPlutusData[] };
const pdBool = (d: OnChainPlutusData): boolean => Number(pdConstr(d).constructor) === 1;
const pdAddress = (d: OnChainPlutusData, networkId: 0 | 1): string =>
  serializeAddressObj(d as unknown as Parameters<typeof serializeAddressObj>[0], networkId);

/**
 * Decode the on-chain inline `MissionDatum` CBOR (15 fields, see spec/mission.md),
 * the inverse of `plutusMissionDatum`.
 */
export function decodeOnChainMissionDatum(cbor: string, networkId: 0 | 1 = 0): MissionDatum {
  const f = pdConstr(deserializeDatum(cbor) as OnChainPlutusData).fields;
  const parent = pdConstr(f[3]!);
  return {
    version: 1,
    missionId: pdBytes(f[1]!),
    rootId: pdBytes(f[2]!),
    parentId: Number(parent.constructor) === 0 ? pdBytes(parent.fields[0]!) : null,
    ownerPkh: pdBytes(f[4]!),
    ownerReturnAddress: pdAddress(f[5]!, networkId),
    sponsorAddress: pdAddress(f[6]!, networkId),
    agentPkh: pdBytes(f[7]!),
    policy: {
      maxPayment: pdInt(f[9]!).toString() as Lovelace,
      recipients: (f[10] as { list: OnChainPlutusData[] }).list.map((a) => pdAddress(a, networkId)),
      expiryMs: Number(pdInt(f[11]!)),
      mayDelegate: pdBool(f[12]!),
      maxDepth: Number(pdInt(f[14]!)),
    },
    depth: Number(pdInt(f[13]!)),
    asset: 'lovelace',
  };
}
