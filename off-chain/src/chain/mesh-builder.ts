/**
 * C02 Mesh Transaction Builder — Real Cardano Plutus V3 transaction construction
 * using `@meshsdk/core` (`MeshTxBuilder`) for Yaci DevNet and Demeter `preprod`.
 *
 * Matches `on-chain/validators/mission.ak` ABI, validity bounds, and accounting.
 */

import {
  MeshTxBuilder,
  type Asset,
  type IEvaluator,
  type IFetcher,
  type ISubmitter,
  type Protocol,
  type UTxO,
} from '@meshsdk/core';
import {
  ErrorCodes,
  errCode,
  ok,
  type Address,
  type ChainUtxo,
  type DelegateRequest,
  type KeyHash,
  type Lovelace,
  type MissionId,
  type MissionView,
  type OutRef,
  type PayRequest,
  type Result,
  type RootRequest,
} from '../shared/index.js';
import { buildCip20Metadata, CIP20_LABEL, type Cip20ExtraDetails } from './cip20.js';
import type { MissionDatum } from './codec.js';
import {
  deriveOnChainChildMissionId,
  deriveOnChainRootMissionId,
  extractPaymentKeyHash,
  getAppliedMissionScript,
  plutusBurnMissionRedeemer,
  plutusCloseSpendRedeemer,
  plutusCreateRootMintRedeemer,
  plutusDelegateSpendRedeemer,
  plutusMintChildrenRedeemer,
  plutusMissionDatum,
  plutusPayRedeemer,
  preprodMsToSlot,
} from './mesh-codec.js';
import { DemeterBlockfrostProvider } from './provider.js';

const DEFAULT_VALIDITY_WINDOW_SLOTS = 900; // ~15 minutes on Cardano

function toMeshAssets(lovelace: Lovelace, assets: Record<string, Lovelace>): Asset[] {
  const result: Asset[] = [{ unit: 'lovelace', quantity: lovelace }];
  for (const [unit, quantity] of Object.entries(assets)) {
    result.push({ unit, quantity });
  }
  return result;
}

export function chainUtxoToMeshUtxo(u: ChainUtxo): UTxO {
  return {
    input: {
      txHash: u.ref.txHash,
      outputIndex: u.ref.outputIndex,
    },
    output: {
      address: u.address,
      amount: toMeshAssets(u.lovelace, u.assets),
      plutusData: u.inlineDatumCbor,
      scriptRef: u.scriptRef,
    },
  };
}

/**
 * Adapts `DemeterBlockfrostProvider` to MeshJS `IFetcher`, `IEvaluator`, and `ISubmitter`
 * so `MeshTxBuilder` works seamlessly with Demeter's `project_id` header auth.
 */
export class DemeterMeshProvider implements IFetcher, IEvaluator, ISubmitter {
  constructor(private readonly blockfrost: DemeterBlockfrostProvider) {}

  async fetchAccountInfo(): Promise<never> {
    throw new Error('fetchAccountInfo not implemented in DemeterMeshProvider');
  }

  async fetchAddressTxs(): Promise<never> {
    throw new Error('fetchAddressTxs not implemented in DemeterMeshProvider');
  }

  async fetchCostModels(): Promise<never> {
    throw new Error('fetchCostModels not implemented in DemeterMeshProvider');
  }

  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    const utxos = await this.blockfrost.listAddressUtxos(address);
    const mapped = utxos.map(chainUtxoToMeshUtxo);
    if (!asset) {
      return mapped;
    }
    return mapped.filter((u) => u.output.amount.some((a) => a.unit === asset));
  }

  async fetchAssetAddresses(): Promise<never> {
    throw new Error('fetchAssetAddresses not implemented in DemeterMeshProvider');
  }

  async fetchAssetMetadata(): Promise<never> {
    throw new Error('fetchAssetMetadata not implemented in DemeterMeshProvider');
  }

  async fetchBlockInfo(): Promise<never> {
    throw new Error('fetchBlockInfo not implemented in DemeterMeshProvider');
  }

  async fetchCollectionAssets(): Promise<never> {
    throw new Error('fetchCollectionAssets not implemented in DemeterMeshProvider');
  }

  async fetchHandle(): Promise<never> {
    throw new Error('fetchHandle not implemented in DemeterMeshProvider');
  }

  async fetchHandleAddress(): Promise<never> {
    throw new Error('fetchHandleAddress not implemented in DemeterMeshProvider');
  }

  async fetchProtocolParameters(): Promise<Protocol> {
    const p = (await this.blockfrost.protocolParams()) as Record<string, unknown>;
    return {
      epoch: Number(p.epoch ?? 0),
      minFeeA: Number(p.min_fee_a ?? 44),
      minFeeB: Number(p.min_fee_b ?? 155381),
      maxBlockSize: Number(p.max_block_size ?? 90112),
      maxTxSize: Number(p.max_tx_size ?? 16384),
      maxBlockHeaderSize: Number(p.max_block_header_size ?? 1100),
      keyDeposit: Number(p.key_deposit ?? 2000000),
      poolDeposit: Number(p.pool_deposit ?? 500000000),
      decentralisation: Number(p.decentralisation_param ?? 0),
      minPoolCost: String(p.min_pool_cost ?? '170000000'),
      priceMem: Number(p.price_mem ?? 0.0577),
      priceStep: Number(p.price_step ?? 0.0000721),
      maxTxExMem: String(p.max_tx_ex_mem ?? '14000000'),
      maxTxExSteps: String(p.max_tx_ex_steps ?? '10000000000'),
      maxBlockExMem: String(p.max_block_ex_mem ?? '62000000'),
      maxBlockExSteps: String(p.max_block_ex_steps ?? '20000000000'),
      maxValSize: Number(p.max_val_size ?? 5000),
      collateralPercent: Number(p.collateral_percent ?? 150),
      maxCollateralInputs: Number(p.max_collateral_inputs ?? 3),
      coinsPerUtxoSize: Number(p.coins_per_utxo_size ?? 4310),
      minFeeRefScriptCostPerByte: Number(p.min_fee_ref_script_cost_per_byte ?? 15),
    };
  }

  async fetchTxInfo(): Promise<never> {
    throw new Error('fetchTxInfo not implemented in DemeterMeshProvider');
  }

  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    if (index !== undefined) {
      const utxo = await this.blockfrost.getUtxo({ txHash: hash, outputIndex: index });
      return utxo ? [chainUtxoToMeshUtxo(utxo)] : [];
    }
    // MeshJS 2.x (CachedFetcher) asks for every output of a tx by hash alone.
    const outputs = await this.blockfrost.getTxOutputs(hash);
    return outputs.map(chainUtxoToMeshUtxo);
  }

  async fetchGovernanceProposal(): Promise<never> {
    throw new Error('fetchGovernanceProposal not implemented in DemeterMeshProvider');
  }

  async get(): Promise<never> {
    throw new Error('get() not implemented in DemeterMeshProvider');
  }

  async evaluateTx(tx: string) {
    const res = await this.blockfrost.evaluate(tx);
    if (!res.ok) {
      throw new Error(res.error ?? 'Script evaluation failed');
    }
    return (res.exUnits ?? []).map((eu) => ({
      index: eu.index,
      tag: (eu.purpose.toUpperCase() === 'MINT' ? 'MINT' : 'SPEND') as 'MINT' | 'SPEND',
      budget: {
        mem: eu.mem,
        steps: eu.steps,
      },
    }));
  }

  async submitTx(tx: string): Promise<string> {
    return this.blockfrost.submit(tx);
  }
}

export interface MeshBuiltTx {
  txHex: string;
  missionId: MissionId;
  childIds?: MissionId[];
  datum?: MissionDatum;
}

function selectAdaUtxo(utxos: ChainUtxo[], minLovelace: bigint): ChainUtxo | null {
  const adaOnly = utxos.filter((u) => Object.keys(u.assets).length === 0);
  const candidates = (adaOnly.length > 0 ? adaOnly : utxos)
    .filter((u) => BigInt(u.lovelace) >= minLovelace)
    .sort((a, b) =>
      BigInt(b.lovelace) > BigInt(a.lovelace) ? 1 : BigInt(b.lovelace) < BigInt(a.lovelace) ? -1 : 0,
    );
  return candidates[0] ?? null;
}

function selectAdaUtxos(
  utxos: ChainUtxo[],
  requiredLovelace: bigint,
  minChangeLovelace = 1_200_000n,
): { selected: ChainUtxo[]; total: bigint } | null {
  const adaOnly = utxos
    .filter((u) => Object.keys(u.assets).length === 0)
    .sort((a, b) =>
      BigInt(b.lovelace) > BigInt(a.lovelace) ? 1 : BigInt(b.lovelace) < BigInt(a.lovelace) ? -1 : 0,
    );
  const selected: ChainUtxo[] = [];
  let total = 0n;
  for (const u of adaOnly) {
    selected.push(u);
    total += BigInt(u.lovelace);
    const change = total - requiredLovelace;
    if (total >= requiredLovelace && (change === 0n || change >= minChangeLovelace)) {
      return { selected, total };
    }
  }
  return null;
}

function selectCollateralUtxo(utxos: ChainUtxo[]): ChainUtxo | null {
  // Pick the smallest ADA-only UTxO >= 5 tADA so larger UTxOs remain available for fee funding.
  const adaOnly = utxos
    .filter((u) => Object.keys(u.assets).length === 0 && BigInt(u.lovelace) >= 5_000_000n)
    .sort((a, b) =>
      BigInt(a.lovelace) > BigInt(b.lovelace) ? 1 : BigInt(a.lovelace) < BigInt(b.lovelace) ? -1 : 0,
    );
  return adaOnly[0] ?? selectAdaUtxo(utxos, 3_000_000n);
}

function selectSponsorFundingUtxo(
  utxos: ChainUtxo[],
  collateral: ChainUtxo | null,
  minLovelace: bigint,
): ChainUtxo | null {
  // Pick the largest non-collateral ADA-only UTxO to avoid failing on small leftover change UTxOs.
  const nonCollateral = utxos
    .filter(
      (u) =>
        Object.keys(u.assets).length === 0 &&
        BigInt(u.lovelace) >= minLovelace &&
        (u.ref.txHash !== collateral?.ref.txHash ||
          u.ref.outputIndex !== collateral?.ref.outputIndex),
    )
    .sort((a, b) =>
      BigInt(b.lovelace) > BigInt(a.lovelace) ? 1 : BigInt(b.lovelace) < BigInt(a.lovelace) ? -1 : 0,
    );
  return nonCollateral[0] ?? selectAdaUtxo(utxos, minLovelace);
}

function computeValidityWindow(
  currentSlot: number,
  expiryMs: number,
): Result<{ invalidBefore: number; invalidHereafter: number }> {
  const expirySlot = preprodMsToSlot(expiryMs);
  const invalidBefore = Math.max(0, currentSlot - 60);
  const invalidHereafter = Math.min(currentSlot + DEFAULT_VALIDITY_WINDOW_SLOTS, expirySlot);
  if (invalidHereafter <= invalidBefore) {
    return errCode(
      ErrorCodes.MISSION_EXPIRED,
      `Mission expiry slot (${expirySlot}) is not after current slot (${currentSlot})`,
    );
  }
  return ok({ invalidBefore, invalidHereafter });
}

function createBuilder(meshProvider: DemeterMeshProvider): MeshTxBuilder {
  return new MeshTxBuilder({
    fetcher: meshProvider,
    evaluator: meshProvider,
    submitter: meshProvider,
    verbose: false,
  });
}

export interface MeshCreateRootParams {
  meshProvider: DemeterMeshProvider;
  request: RootRequest;
  ownerAddress: Address;
  agentAddress: Address;
  sponsorAddress: Address;
  ownerUtxos: ChainUtxo[];
  sponsorUtxos: ChainUtxo[];
  currentSlot: number;
  blueprintPath?: string;
}

/**
 * Build an unsigned real Plutus V3 `CreateRoot` transaction.
 * Requires partial signature from `owner` and signature from `sponsor`.
 */
export async function buildMeshCreateRootTx(
  params: MeshCreateRootParams,
): Promise<Result<MeshBuiltTx>> {
  const script = getAppliedMissionScript(params.blueprintPath);
  const ownerPkh = extractPaymentKeyHash(params.ownerAddress);
  const agentPkh = extractPaymentKeyHash(params.agentAddress);
  const sponsorPkh = extractPaymentKeyHash(params.sponsorAddress);

  const amount = BigInt(params.request.amount);
  const ownerSelection = selectAdaUtxos(params.ownerUtxos, amount);
  if (!ownerSelection) {
    return errCode(
      ErrorCodes.INSUFFICIENT_FUNDS,
      `Owner has no UTxOs covering ${amount.toString()} lovelace`,
    );
  }
  const seedUtxo = ownerSelection.selected[0]!;

  const collateral = selectCollateralUtxo(params.sponsorUtxos);
  const sponsorFunding = selectSponsorFundingUtxo(params.sponsorUtxos, collateral, 3_500_000n);

  if (!collateral || !sponsorFunding) {
    return errCode(
      ErrorCodes.SPONSOR_INSUFFICIENT_UTXOS,
      'Sponsor needs funded ADA UTxO(s) for fee and collateral',
    );
  }

  const expiryMs = params.request.policy.expiryMs;
  const window = computeValidityWindow(params.currentSlot, expiryMs);
  if (!window.ok) {
    return window;
  }

  const missionId = deriveOnChainRootMissionId(seedUtxo.ref);
  const datum: MissionDatum = {
    version: 1,
    missionId,
    rootId: missionId,
    parentId: null,
    ownerPkh,
    ownerReturnAddress: params.ownerAddress,
    sponsorAddress: params.sponsorAddress,
    agentPkh,
    depth: 0,
    policy: {
      maxPayment: params.request.policy.maxPayment,
      recipients: [...params.request.policy.recipients],
      expiryMs,
      mayDelegate: params.request.policy.mayDelegate,
      maxDepth: params.request.policy.maxDepth,
    },
    asset: 'lovelace',
  };

  const tx = createBuilder(params.meshProvider);
  for (const ownerUtxo of ownerSelection.selected) {
    tx.txIn(
      ownerUtxo.ref.txHash,
      ownerUtxo.ref.outputIndex,
      toMeshAssets(ownerUtxo.lovelace, ownerUtxo.assets),
      ownerUtxo.address,
    );
  }
  tx.txIn(
      sponsorFunding.ref.txHash,
      sponsorFunding.ref.outputIndex,
      toMeshAssets(sponsorFunding.lovelace, sponsorFunding.assets),
      sponsorFunding.address,
    )
    .txInCollateral(
      collateral.ref.txHash,
      collateral.ref.outputIndex,
      toMeshAssets(collateral.lovelace, collateral.assets),
      collateral.address,
    )
    .mintPlutusScriptV3()
    .mint('1', script.policyId, missionId)
    .mintingScript(script.scriptCbor)
    .mintRedeemerValue(plutusCreateRootMintRedeemer(seedUtxo.ref), 'Mesh')
    .txOut(script.scriptAddress, [
      { unit: 'lovelace', quantity: amount.toString() },
      { unit: `${script.policyId}${missionId}`, quantity: '1' },
    ])
    .txOutInlineDatumValue(plutusMissionDatum(datum), 'Mesh');

  const ownerChange = ownerSelection.total - amount;
  if (ownerChange > 0n) {
    tx.txOut(params.ownerAddress, [{ unit: 'lovelace', quantity: ownerChange.toString() }]);
  }

  if (params.request.details?.publishOnChain && params.request.details.publicDescription) {
    const cip20 = buildCip20Metadata(
      params.request.operationId,
      'CREATE_ROOT',
      params.request.details.publicDescription,
      params.request.details,
    );
    if (!cip20.ok) return cip20;
    tx.metadataValue(CIP20_LABEL, cip20.data['674']);
  }

  tx.requiredSignerHash(ownerPkh)
    .requiredSignerHash(sponsorPkh)
    .invalidBefore(window.data.invalidBefore)
    .invalidHereafter(window.data.invalidHereafter)
    .changeAddress(params.sponsorAddress);

  const txHex = await tx.complete();
  return ok({ txHex, missionId, datum });
}

export interface MeshPayParams {
  meshProvider: DemeterMeshProvider;
  request: PayRequest;
  mission: MissionView;
  missionDatum: MissionDatum;
  missionUtxo: ChainUtxo;
  sponsorAddress: Address;
  sponsorUtxos: ChainUtxo[];
  currentSlot: number;
  blueprintPath?: string;
}

/**
 * Build an unsigned real Plutus V3 `Pay` transaction.
 * Requires signatures from `agent` and `sponsor`.
 */
export async function buildMeshPayTx(params: MeshPayParams): Promise<Result<MeshBuiltTx>> {
  const script = getAppliedMissionScript(params.blueprintPath);
  const sponsorPkh = extractPaymentKeyHash(params.sponsorAddress);

  const collateral = selectCollateralUtxo(params.sponsorUtxos);
  const sponsorFunding = selectSponsorFundingUtxo(params.sponsorUtxos, collateral, 3_500_000n);

  if (!collateral || !sponsorFunding) {
    return errCode(
      ErrorCodes.SPONSOR_INSUFFICIENT_UTXOS,
      'Sponsor needs funded ADA UTxO(s) for fee and collateral',
    );
  }

  const expiryMs = Number(params.missionDatum.policy.expiryMs);
  const window = computeValidityWindow(params.currentSlot, expiryMs);
  if (!window.ok) {
    return window;
  }

  const payAmount = BigInt(params.request.amount);
  const remaining = BigInt(params.missionUtxo.lovelace) - payAmount;
  if (remaining < 1_500_000n) {
    return errCode(
      ErrorCodes.INSUFFICIENT_FUNDS,
      `Remaining mission lovelace (${remaining.toString()}) below min-UTxO`,
    );
  }

  const tx = createBuilder(params.meshProvider)
    .spendingPlutusScriptV3()
    .txIn(
      params.missionUtxo.ref.txHash,
      params.missionUtxo.ref.outputIndex,
      toMeshAssets(params.missionUtxo.lovelace, params.missionUtxo.assets),
      params.missionUtxo.address,
    )
    .txInInlineDatumPresent()
    .txInRedeemerValue(plutusPayRedeemer(params.request.recipient, params.request.amount), 'Mesh')
    .txInScript(script.scriptCbor)
    .txIn(
      sponsorFunding.ref.txHash,
      sponsorFunding.ref.outputIndex,
      toMeshAssets(sponsorFunding.lovelace, sponsorFunding.assets),
      sponsorFunding.address,
    )
    .txInCollateral(
      collateral.ref.txHash,
      collateral.ref.outputIndex,
      toMeshAssets(collateral.lovelace, collateral.assets),
      collateral.address,
    )
    .txOut(script.scriptAddress, [
      { unit: 'lovelace', quantity: remaining.toString() },
      { unit: `${script.policyId}${params.mission.id}`, quantity: '1' },
    ])
    .txOutInlineDatumValue(plutusMissionDatum(params.missionDatum), 'Mesh')
    .txOut(params.request.recipient, [{ unit: 'lovelace', quantity: payAmount.toString() }]);

  if (params.request.details?.publishOnChain && params.request.details.publicDescription) {
    const cip20 = buildCip20Metadata(
      params.request.operationId,
      'PAY',
      params.request.details.publicDescription,
      params.request.details,
    );
    if (!cip20.ok) return cip20;
    tx.metadataValue(CIP20_LABEL, cip20.data['674']);
  }

  tx.requiredSignerHash(params.missionDatum.agentPkh)
    .requiredSignerHash(sponsorPkh)
    .invalidBefore(window.data.invalidBefore)
    .invalidHereafter(window.data.invalidHereafter)
    .changeAddress(params.sponsorAddress);

  const txHex = await tx.complete();
  return ok({ txHex, missionId: params.mission.id, datum: params.missionDatum });
}

export interface MeshDelegateParams {
  meshProvider: DemeterMeshProvider;
  request: DelegateRequest;
  parentMission: MissionView;
  parentDatum: MissionDatum;
  parentUtxo: ChainUtxo;
  childAgentPkhs: Record<string, KeyHash>;
  sponsorAddress: Address;
  sponsorUtxos: ChainUtxo[];
  currentSlot: number;
  blueprintPath?: string;
}

/**
 * Build an unsigned real Plutus V3 `Delegate` transaction (1..4 children).
 * Requires signatures from parent `agent` and `sponsor`.
 */
export async function buildMeshDelegateTx(
  params: MeshDelegateParams,
): Promise<Result<MeshBuiltTx>> {
  const script = getAppliedMissionScript(params.blueprintPath);
  const sponsorPkh = extractPaymentKeyHash(params.sponsorAddress);
  const childCount = params.request.children.length;

  const collateral = selectCollateralUtxo(params.sponsorUtxos);
  const sponsorFunding = selectSponsorFundingUtxo(params.sponsorUtxos, collateral, 3_500_000n);

  if (!collateral || !sponsorFunding) {
    return errCode(
      ErrorCodes.SPONSOR_INSUFFICIENT_UTXOS,
      'Sponsor needs funded ADA UTxO(s) for fee and collateral',
    );
  }

  const parentExpiryMs = Number(params.parentDatum.policy.expiryMs);
  const window = computeValidityWindow(params.currentSlot, parentExpiryMs);
  if (!window.ok) {
    return window;
  }

  let totalChildLovelace = 0n;
  for (const child of params.request.children) {
    totalChildLovelace += BigInt(child.amount);
  }
  const parentRemaining = BigInt(params.parentUtxo.lovelace) - totalChildLovelace;
  if (parentRemaining < 1_500_000n) {
    return errCode(
      ErrorCodes.INSUFFICIENT_FUNDS,
      `Parent remaining lovelace (${parentRemaining.toString()}) below min-UTxO`,
    );
  }

  const tx = createBuilder(params.meshProvider)
    .spendingPlutusScriptV3()
    .txIn(
      params.parentUtxo.ref.txHash,
      params.parentUtxo.ref.outputIndex,
      toMeshAssets(params.parentUtxo.lovelace, params.parentUtxo.assets),
      params.parentUtxo.address,
    )
    .txInInlineDatumPresent()
    .txInRedeemerValue(plutusDelegateSpendRedeemer(childCount), 'Mesh')
    .txInScript(script.scriptCbor)
    .txIn(
      sponsorFunding.ref.txHash,
      sponsorFunding.ref.outputIndex,
      toMeshAssets(sponsorFunding.lovelace, sponsorFunding.assets),
      sponsorFunding.address,
    )
    .txInCollateral(
      collateral.ref.txHash,
      collateral.ref.outputIndex,
      toMeshAssets(collateral.lovelace, collateral.assets),
      collateral.address,
    )
    .txOut(script.scriptAddress, [
      { unit: 'lovelace', quantity: parentRemaining.toString() },
      { unit: `${script.policyId}${params.parentMission.id}`, quantity: '1' },
    ])
    .txOutInlineDatumValue(plutusMissionDatum(params.parentDatum), 'Mesh');

  const childIds: MissionId[] = [];
  for (let i = 0; i < childCount; i += 1) {
    const childReq = params.request.children[i]!;
    const childId = deriveOnChainChildMissionId(params.parentUtxo.ref, i);
    childIds.push(childId);

    const childAgentPkh =
      (childReq.agentId ? params.childAgentPkhs[childReq.agentId] : undefined) ??
      params.childAgentPkhs[`__idx:${i}`];
    if (!childAgentPkh) {
      return errCode(
        ErrorCodes.VALIDATION_ERROR,
        `Missing agent keyHash for child agent '${childReq.agentId ?? `#${i}`}'`,
      );
    }

    const childDatum: MissionDatum = {
      version: 1,
      missionId: childId,
      rootId: params.parentDatum.rootId,
      parentId: params.parentDatum.missionId,
      ownerPkh: params.parentDatum.ownerPkh,
      ownerReturnAddress: params.parentDatum.ownerReturnAddress,
      sponsorAddress: params.parentDatum.sponsorAddress,
      agentPkh: childAgentPkh,
      depth: params.parentDatum.depth + 1,
      policy: {
        maxPayment: childReq.policy.maxPayment,
        recipients: [...childReq.policy.recipients],
        expiryMs: childReq.policy.expiryMs,
        mayDelegate: childReq.policy.mayDelegate,
        maxDepth: params.parentDatum.policy.maxDepth,
      },
      asset: 'lovelace',
    };

    tx.mintPlutusScriptV3()
      .mint('1', script.policyId, childId)
      .mintingScript(script.scriptCbor)
      .mintRedeemerValue(plutusMintChildrenRedeemer(params.parentUtxo.ref, childCount), 'Mesh')
      .txOut(script.scriptAddress, [
        { unit: 'lovelace', quantity: childReq.amount },
        { unit: `${script.policyId}${childId}`, quantity: '1' },
      ])
      .txOutInlineDatumValue(plutusMissionDatum(childDatum), 'Mesh');
  }

  if (params.request.details?.publishOnChain && params.request.details.publicDescription) {
    const cip20 = buildCip20Metadata(
      params.request.operationId,
      'DELEGATE',
      params.request.details.publicDescription,
      params.request.details,
    );
    if (!cip20.ok) return cip20;
    tx.metadataValue(CIP20_LABEL, cip20.data['674']);
  }

  tx.requiredSignerHash(params.parentDatum.agentPkh)
    .requiredSignerHash(sponsorPkh)
    .invalidBefore(window.data.invalidBefore)
    .invalidHereafter(window.data.invalidHereafter)
    .changeAddress(params.sponsorAddress);

  const txHex = await tx.complete();
  return ok({ txHex, missionId: params.parentMission.id, childIds });
}

export interface MeshCloseParams {
  meshProvider: DemeterMeshProvider;
  mission: MissionView;
  missionDatum: MissionDatum;
  missionUtxo: ChainUtxo;
  sponsorAddress: Address;
  sponsorUtxos: ChainUtxo[];
  operationId?: string;
  publicDescription?: string;
  publishOnChain?: boolean;
  extraDetails?: Cip20ExtraDetails;
  blueprintPath?: string;
}

/**
 * Build an unsigned real Plutus V3 `Close` transaction (burns mission token and
 * returns all mission ADA to `owner_return_address`).
 * Requires signatures from `owner` and `sponsor`.
 */
export async function buildMeshCloseTx(params: MeshCloseParams): Promise<Result<MeshBuiltTx>> {
  const script = getAppliedMissionScript(params.blueprintPath);
  const sponsorPkh = extractPaymentKeyHash(params.sponsorAddress);

  const collateral = selectCollateralUtxo(params.sponsorUtxos);
  const sponsorFunding = selectSponsorFundingUtxo(params.sponsorUtxos, collateral, 3_500_000n);

  if (!collateral || !sponsorFunding) {
    return errCode(
      ErrorCodes.SPONSOR_INSUFFICIENT_UTXOS,
      'Sponsor needs funded ADA UTxO(s) for fee and collateral',
    );
  }

  const tx = createBuilder(params.meshProvider)
    .spendingPlutusScriptV3()
    .txIn(
      params.missionUtxo.ref.txHash,
      params.missionUtxo.ref.outputIndex,
      toMeshAssets(params.missionUtxo.lovelace, params.missionUtxo.assets),
      params.missionUtxo.address,
    )
    .txInInlineDatumPresent()
    .txInRedeemerValue(plutusCloseSpendRedeemer(), 'Mesh')
    .txInScript(script.scriptCbor)
    .mintPlutusScriptV3()
    .mint('-1', script.policyId, params.mission.id)
    .mintingScript(script.scriptCbor)
    .mintRedeemerValue(plutusBurnMissionRedeemer(params.missionUtxo.ref), 'Mesh')
    .txIn(
      sponsorFunding.ref.txHash,
      sponsorFunding.ref.outputIndex,
      toMeshAssets(sponsorFunding.lovelace, sponsorFunding.assets),
      sponsorFunding.address,
    )
    .txInCollateral(
      collateral.ref.txHash,
      collateral.ref.outputIndex,
      toMeshAssets(collateral.lovelace, collateral.assets),
      collateral.address,
    )
    .txOut(params.missionDatum.ownerReturnAddress, [
      { unit: 'lovelace', quantity: params.missionUtxo.lovelace },
    ]);

  if (params.publishOnChain && params.publicDescription) {
    const cip20 = buildCip20Metadata(
      params.operationId ?? params.mission.id,
      'CLOSE',
      params.publicDescription,
      params.extraDetails,
    );
    if (!cip20.ok) return cip20;
    tx.metadataValue(CIP20_LABEL, cip20.data['674']);
  }

  tx.requiredSignerHash(params.missionDatum.ownerPkh)
    .requiredSignerHash(sponsorPkh)
    .changeAddress(params.sponsorAddress);

  const txHex = await tx.complete();
  return ok({ txHex, missionId: params.mission.id });
}

export interface MeshTransferParams {
  meshProvider: DemeterMeshProvider;
  fromAddress: Address;
  fromUtxos: ChainUtxo[];
  outputs: ReadonlyArray<{ address: Address; lovelace: Lovelace }>;
  /** Optional CIP-20 (label 674) message lines. */
  messageLines?: string[];
}

/**
 * Build an unsigned plain ADA transfer from one key address (e.g. the Distributor top-up to a
 * client's Treasury and Sponsor). Coin selection over `fromUtxos`, change back to `fromAddress`.
 * Requires the signature of `fromAddress`'s payment key.
 */
export async function buildMeshTransferTx(params: MeshTransferParams): Promise<Result<string>> {
  if (params.outputs.length === 0) {
    return errCode(ErrorCodes.VALIDATION_ERROR, 'A transfer needs at least one output');
  }
  const total = params.outputs.reduce((acc, o) => acc + BigInt(o.lovelace), 0n);
  const available = params.fromUtxos
    .filter((u) => Object.keys(u.assets).length === 0)
    .reduce((acc, u) => acc + BigInt(u.lovelace), 0n);
  if (available < total + 1_000_000n) {
    return errCode(
      ErrorCodes.INSUFFICIENT_FUNDS,
      `Source ${params.fromAddress} holds ${available} lovelace; needs ${total} plus fees`,
    );
  }
  const tx = createBuilder(params.meshProvider).selectUtxosFrom(
    params.fromUtxos.filter((u) => Object.keys(u.assets).length === 0).map(chainUtxoToMeshUtxo),
  );
  for (const out of params.outputs) {
    tx.txOut(out.address, [{ unit: 'lovelace', quantity: out.lovelace }]);
  }
  if (params.messageLines && params.messageLines.length > 0) {
    tx.metadataValue(CIP20_LABEL, { msg: params.messageLines.map((l) => l.slice(0, 64)) });
  }
  tx.changeAddress(params.fromAddress);
  const txHex = await tx.complete();
  return ok(txHex);
}

export interface MeshConsolidateTreasuryParams {
  meshProvider: DemeterMeshProvider;
  treasuryAddress: Address;
  treasuryUtxos: ChainUtxo[];
  sponsorAddress: Address;
  sponsorUtxos: ChainUtxo[];
  /** Maximum number of Treasury UTxOs to merge in a single transaction (default 40). */
  maxInputs?: number;
}

/**
 * Consolidate multiple ADA-only UTxOs at `treasuryAddress` into a single UTxO at the same
 * `treasuryAddress`. The Sponsor pays the transaction fee so the Treasury balance is preserved 100%.
 * Requires signatures from both `treasuryAddress` and `sponsorAddress`.
 */
export async function buildMeshConsolidateTreasuryTx(
  params: MeshConsolidateTreasuryParams,
): Promise<Result<{ txHex: string; inputUtxoCount: number; totalLovelace: Lovelace }>> {
  const maxInputs = Math.min(Math.max(params.maxInputs ?? 40, 2), 80);
  const adaOnly = params.treasuryUtxos
    .filter((u) => Object.keys(u.assets).length === 0)
    .slice(0, maxInputs);

  if (adaOnly.length < 2) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      'Treasury needs at least 2 ADA-only UTxOs to consolidate',
    );
  }

  const sponsorFunding = selectSponsorFundingUtxo(params.sponsorUtxos, null, 2_000_000n);
  if (!sponsorFunding) {
    return errCode(
      ErrorCodes.SPONSOR_INSUFFICIENT_UTXOS,
      'Sponsor needs a funded ADA UTxO (>= 2 ADA) to pay consolidation fee',
    );
  }

  const totalTreasury = adaOnly.reduce((acc, u) => acc + BigInt(u.lovelace), 0n);
  const tx = createBuilder(params.meshProvider);
  for (const u of adaOnly) {
    tx.txIn(u.ref.txHash, u.ref.outputIndex, toMeshAssets(u.lovelace, u.assets), u.address);
  }
  tx.txIn(
    sponsorFunding.ref.txHash,
    sponsorFunding.ref.outputIndex,
    toMeshAssets(sponsorFunding.lovelace, sponsorFunding.assets),
    sponsorFunding.address,
  )
    .txOut(params.treasuryAddress, [{ unit: 'lovelace', quantity: totalTreasury.toString() }])
    .changeAddress(params.sponsorAddress);

  const txHex = await tx.complete();
  return ok({
    txHex,
    inputUtxoCount: adaOnly.length,
    totalLovelace: totalTreasury.toString(),
  });
}
