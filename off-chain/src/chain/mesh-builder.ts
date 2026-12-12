/**
 * C02 Mesh Transaction Builder — Real Cardano Plutus V3 transaction construction
 * using `@meshsdk/core` (`MeshTxBuilder`) for Yaci DevNet and Demeter `preprod`.
 *
 * Matches `on-chain/validators/mission.ak` ABI, validity bounds, and accounting.
 */

import {
  getUtxoMinLovelace,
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
import {
  buildCip20Metadata,
  CIP20_LABEL,
  CIP20_MAX_LINE_BYTES,
  enforceUtf8ByteLimit,
  type Cip20ExtraDetails,
} from './cip20.js';
import {
  assertWithinOperationalCaps,
  effectiveOperationalCaps,
  getAppliedMissionScript,
  type MissionDatum,
  type OperationalCaps,
} from './codec.js';
import {
  deriveOnChainChildMissionId,
  deriveOnChainRootMissionId,
  extractPaymentKeyHash,
  plutusBurnMissionRedeemer,
  plutusCloseSpendRedeemer,
  plutusCreateRootMintRedeemer,
  plutusDelegateSpendRedeemer,
  plutusMintChildrenRedeemer,
  plutusMissionDatum,
  plutusPayRedeemer,
  preprodMsToSlot,
} from './mesh-codec.js';
import { ChainAdapterError, DemeterBlockfrostProvider, extractMissingInputRefs } from './provider.js';

export type MeshEvalFailureKind = 'MISSING_INPUT' | 'SCRIPT_FAILURE' | 'TRANSPORT';

/** Structured evaluation error thrown inside MeshTxBuilder so builders never lose phase/missing input details. */
export class MeshEvaluationError extends Error {
  readonly failureKind: MeshEvalFailureKind;
  readonly missingInputs: OutRef[];

  constructor(
    message: string,
    failureKind: MeshEvalFailureKind = 'SCRIPT_FAILURE',
    missingInputs: OutRef[] = [],
  ) {
    super(message);
    this.name = 'MeshEvaluationError';
    this.failureKind = failureKind;
    this.missingInputs = missingInputs;
  }
}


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

  /**
   * Resolve transaction outputs for serialization. This is deliberately the *historical*
   * read: MeshTxBuilder needs the value and datum of inputs the caller already validated
   * as live. Liveness is decided by `getUnspentOutput` / `getOutputState`, never here (AL-07).
   */
  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    if (index !== undefined) {
      const utxo = await this.blockfrost.getHistoricalOutput({
        txHash: hash,
        outputIndex: index,
      });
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
      throw new MeshEvaluationError(
        res.error ?? 'Script evaluation failed',
        res.failureKind ?? 'SCRIPT_FAILURE',
        res.missingInputs ?? extractMissingInputRefs(res.error ?? ''),
      );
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
  sponsorFundingRefs?: OutRef[];
}

/**
 * ADA-only lovelace the sponsor must hold, across disjoint inputs, to fund a Plutus
 * transaction fee plus the change output it leaves behind.
 */
const SPONSOR_FEE_FUNDING_LOVELACE = 3_500_000n;

/** ADA-only lovelace needed to pay a plain (no-script) consolidation transfer fee. */
const CONSOLIDATION_FEE_FUNDING_LOVELACE = 2_000_000n;

/** Lovelace reserved above the transfer total to cover the fee of a plain ADA transfer. */
const TRANSFER_FEE_RESERVE_LOVELACE = 1_000_000n;

/**
 * Fallback min-UTxO for a mission output (script address + mission token + inline datum)
 * when the SDK cannot serialize the output. Measured with `getUtxoMinLovelace` at
 * `coinsPerUtxoByte=4310`: 1_189_560 lovelace for a minimal datum, so 1.5 tADA is a
 * conservative floor.
 */
export const MIN_UTXO_MISSION_OUTPUT_FALLBACK_LOVELACE = 1_500_000n;

/**
 * Fallback min-UTxO for a plain ADA-only output to a vkey address. Measured with
 * `getUtxoMinLovelace` at `coinsPerUtxoByte=4310`: 849_070 lovelace.
 */
export const MIN_UTXO_ADA_ONLY_FALLBACK_LOVELACE = 849_070n;

/**
 * Default network validity window. The effective upper bound is always the *minimum* of
 * this window and every expiry involved in the transaction (AL-15).
 */
const DEFAULT_VALIDITY_WINDOW_SLOTS = 900; // ~15 minutes on Cardano

/**
 * Slack subtracted from the tip for the lower validity bound, absorbing the drift between
 * the indexer tip and the slot the block producer will use.
 */
const VALIDITY_LOWER_BOUND_SLACK_SLOTS = 60;

/**
 * Fee assumed when selecting collateral, before `MeshTxBuilder` computes the real fee.
 * The real fee and the real collateral are re-checked against the caps after `complete()`.
 */
const ESTIMATED_PLUTUS_FEE_LOVELACE = 1_200_000n;

/** Cardano `collateralPercentage` protocol parameter on preprod/mainnet. */
const DEFAULT_COLLATERAL_PERCENT = 150;

/** Minimum change a sponsor funding selection may leave behind (ADA-only vkey output). */
const MIN_SPONSOR_CHANGE_LOVELACE = 1_200_000n;

/**
 * Collateral a transaction must expose for `feeLovelace`, i.e.
 * `ceil(fee * collateralPercentage / 100)`.
 */
export function requiredCollateralLovelace(
  feeLovelace: bigint,
  collateralPercent: number = DEFAULT_COLLATERAL_PERCENT,
): bigint {
  const percent = BigInt(Math.max(Math.ceil(collateralPercent), 100));
  return (feeLovelace * percent + 99n) / 100n;
}

const isAdaOnly = (u: ChainUtxo): boolean => Object.keys(u.assets).length === 0;
const refKey = (u: ChainUtxo): string => `${u.ref.txHash.toLowerCase()}#${u.ref.outputIndex}`;
const byLovelaceDesc = (a: ChainUtxo, b: ChainUtxo): number =>
  BigInt(b.lovelace) > BigInt(a.lovelace) ? 1 : BigInt(b.lovelace) < BigInt(a.lovelace) ? -1 : 0;
const byLovelaceAsc = (a: ChainUtxo, b: ChainUtxo): number => -byLovelaceDesc(a, b);

/**
 * Select owner inputs covering `requiredLovelace`. ADA-only in every branch: an input
 * carrying native tokens would force an extra token output the validator does not expect.
 */
export function selectAdaUtxos(
  utxos: ChainUtxo[],
  requiredLovelace: bigint,
  minChangeLovelace = MIN_SPONSOR_CHANGE_LOVELACE,
): { selected: ChainUtxo[]; total: bigint } | null {
  const adaOnly = [...utxos].filter(isAdaOnly).sort(byLovelaceDesc);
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

export interface SponsorInputSelection {
  /** The collateral input. Never appears in `funding`. */
  collateral: ChainUtxo;
  /** Fee-funding inputs, disjoint from `collateral`. */
  funding: ChainUtxo[];
  totalFunding: bigint;
  /** Collateral the chosen fee estimate requires. */
  requiredCollateral: bigint;
}

export interface SelectSponsorInputsParams {
  utxos: ChainUtxo[];
  /** Lovelace the funding inputs must cover (fee plus any min-UTxO the builder adds). */
  minFundingLovelace: bigint;
  /** Fee used to size the collateral; defaults to `ESTIMATED_PLUTUS_FEE_LOVELACE`. */
  estimatedFeeLovelace?: bigint;
  collateralPercent?: number;
  /** Operational cap on total collateral (lovelace). */
  maxCollateralLovelace?: bigint;
  maxFundingInputs?: number;
}

/**
 * Strict, disjoint sponsor input selection (AL-14).
 *
 * Every branch requires ADA-only UTxOs and the collateral is removed from the candidate
 * set before funding is chosen, so no path can reuse it or admit a token-bearing input.
 * Insufficient liquidity is a clear error, never a fallback that violates the
 * precondition. The collateral size comes from the protocol percentage applied to the fee
 * estimate, not from a fixed guarantee amount.
 */
export function selectSponsorInputs(
  params: SelectSponsorInputsParams,
): Result<SponsorInputSelection> {
  const estimatedFee = params.estimatedFeeLovelace ?? ESTIMATED_PLUTUS_FEE_LOVELACE;
  const requiredCollateral = requiredCollateralLovelace(
    estimatedFee,
    params.collateralPercent ?? DEFAULT_COLLATERAL_PERCENT,
  );

  if (
    params.maxCollateralLovelace !== undefined &&
    requiredCollateral > params.maxCollateralLovelace
  ) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      `Collateral required for a ${estimatedFee} lovelace fee is ${requiredCollateral} lovelace, above the ${params.maxCollateralLovelace} lovelace cap`,
    );
  }

  const adaOnly = params.utxos.filter(isAdaOnly);
  const withTokens = params.utxos.length - adaOnly.length;
  if (adaOnly.length === 0) {
    return errCode(
      ErrorCodes.SPONSOR_INSUFFICIENT_UTXOS,
      `Sponsor has no ADA-only UTxO (${withTokens} token-bearing UTxO(s) are not eligible for fee or collateral)`,
    );
  }

  // Smallest ADA-only UTxO that covers the collateral, so the larger ones stay for fees.
  const collateral = [...adaOnly]
    .filter((u) => BigInt(u.lovelace) >= requiredCollateral)
    .sort(byLovelaceAsc)[0];
  if (!collateral) {
    return errCode(
      ErrorCodes.SPONSOR_INSUFFICIENT_UTXOS,
      `Sponsor has no ADA-only UTxO of at least ${requiredCollateral} lovelace for collateral`,
    );
  }

  const collateralKey = refKey(collateral);
  const fundingCandidates = adaOnly
    .filter((u) => refKey(u) !== collateralKey)
    .sort(byLovelaceDesc);

  const maxInputs = Math.max(params.maxFundingInputs ?? 5, 1);
  const funding: ChainUtxo[] = [];
  let totalFunding = 0n;
  for (const u of fundingCandidates) {
    if (funding.length >= maxInputs) {
      break;
    }
    funding.push(u);
    totalFunding += BigInt(u.lovelace);
    if (totalFunding >= params.minFundingLovelace) {
      break;
    }
  }

  if (funding.length === 0 || totalFunding < params.minFundingLovelace) {
    return errCode(
      ErrorCodes.SPONSOR_INSUFFICIENT_UTXOS,
      `Sponsor needs ${params.minFundingLovelace} lovelace of ADA-only UTxOs for fees on top of the ${collateral.lovelace} lovelace collateral, but only ${totalFunding} lovelace is available across ${fundingCandidates.length} candidate(s)`,
    );
  }

  // Defensive: funding and collateral must be disjoint on every path.
  if (funding.some((u) => refKey(u) === collateralKey)) {
    return errCode(
      ErrorCodes.SPONSOR_INSUFFICIENT_UTXOS,
      'Internal selection error: collateral input was also chosen for fee funding',
    );
  }

  return ok({ collateral, funding, totalFunding, requiredCollateral });
}

/**
 * Validity window whose upper bound is the minimum of the network window and *every*
 * expiry the transaction must satisfy (AL-15).
 *
 * `on-chain/lib/mission/policy.ak` requires `valid_until(range, expiry)` for the parent
 * *and* for each child, so a parent expiring in an hour must not widen the window past a
 * child expiring in five minutes. A bound that is already in the past is rejected.
 */
export function computeValidityWindow(
  currentSlot: number,
  expiryMsValues: number | readonly number[],
): Result<{ invalidBefore: number; invalidHereafter: number }> {
  const expiries = Array.isArray(expiryMsValues)
    ? [...expiryMsValues]
    : [expiryMsValues as number];

  if (expiries.length === 0) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      'computeValidityWindow requires at least one expiry',
    );
  }
  for (const expiryMs of expiries) {
    if (!Number.isFinite(expiryMs) || expiryMs <= 0) {
      return errCode(
        ErrorCodes.VALIDATION_ERROR,
        `Invalid expiryMs value: ${String(expiryMs)}`,
      );
    }
  }

  const expirySlots = expiries.map((ms) => preprodMsToSlot(ms));
  const tightestExpirySlot = expirySlots.reduce((min, s) => (s < min ? s : min), expirySlots[0]!);

  const invalidBefore = Math.max(0, currentSlot - VALIDITY_LOWER_BOUND_SLACK_SLOTS);
  const invalidHereafter = Math.min(
    currentSlot + DEFAULT_VALIDITY_WINDOW_SLOTS,
    tightestExpirySlot,
  );

  // Strictly in the future with respect to the tip, and after the lower bound.
  if (tightestExpirySlot <= currentSlot) {
    return errCode(
      ErrorCodes.MISSION_EXPIRED,
      `Tightest expiry slot (${tightestExpirySlot}) is not after the current slot (${currentSlot})`,
    );
  }
  if (invalidHereafter <= invalidBefore) {
    return errCode(
      ErrorCodes.MISSION_EXPIRED,
      `Validity upper bound (${invalidHereafter}) is not after the lower bound (${invalidBefore})`,
    );
  }
  return ok({ invalidBefore, invalidHereafter });
}

/**
 * Protocol min-UTxO for a concrete output (address + value + inline datum), computed with
 * the SDK instead of a single fixed threshold (AL-15). `fallback` is used only when the
 * SDK cannot serialize the output (e.g. a simulated placeholder address).
 */
export function minUtxoLovelaceForOutput(
  output: { address: Address; lovelace: Lovelace; assets?: Record<string, Lovelace>; inlineDatumCbor?: string },
  fallback: bigint,
): bigint {
  try {
    const amount: Asset[] = [
      { unit: 'lovelace', quantity: output.lovelace },
      ...Object.entries(output.assets ?? {}).map(([unit, quantity]) => ({ unit, quantity })),
    ];
    const min = getUtxoMinLovelace({
      address: output.address,
      amount,
      ...(output.inlineDatumCbor ? { plutusData: output.inlineDatumCbor } : {}),
    });
    return min > 0n ? min : fallback;
  } catch {
    return fallback;
  }
}

export interface TxCapGuardInput {
  feeLovelace: Lovelace;
  collateralLovelace: Lovelace;
  rootAmountLovelace?: Lovelace;
  childCount?: number;
  recipientCount?: number;
  depth?: number;
}

/**
 * Last gate before a built transaction is returned to the caller (AL-12).
 *
 * A builder that produced a fee or a collateral above the effective cap, or a collateral
 * that does not cover the protocol percentage of its own fee, fails here, so the CBOR
 * never reaches a signer.
 */
export function assertBuiltTxWithinCaps(
  input: TxCapGuardInput,
  caps: OperationalCaps,
  collateralPercent: number = DEFAULT_COLLATERAL_PERCENT,
): Result<true> {
  const capCheck = assertWithinOperationalCaps(
    {
      feeLovelace: input.feeLovelace,
      collateralLovelace: input.collateralLovelace,
      ...(input.rootAmountLovelace !== undefined
        ? { rootAmountLovelace: input.rootAmountLovelace }
        : {}),
      ...(input.childCount !== undefined ? { childCount: input.childCount } : {}),
      ...(input.recipientCount !== undefined ? { recipientCount: input.recipientCount } : {}),
      ...(input.depth !== undefined ? { depth: input.depth } : {}),
    },
    caps,
  );
  if (!capCheck.ok) {
    return capCheck;
  }

  const fee = BigInt(input.feeLovelace);
  const collateral = BigInt(input.collateralLovelace);
  const needed = requiredCollateralLovelace(fee, collateralPercent);
  if (collateral < needed) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      `Collateral ${collateral} lovelace does not cover ${collateralPercent}% of the ${fee} lovelace fee (${needed} lovelace required)`,
    );
  }
  return ok(true);
}

/** Fee and total collateral of a completed `MeshTxBuilder`, read from its built body. */
function builtTxFeeAndCollateral(tx: MeshTxBuilder): {
  feeLovelace: Lovelace;
  collateralLovelace: Lovelace;
} {
  const body = tx.meshTxBuilderBody;
  const feeLovelace = /^[0-9]+$/.test(String(body.fee ?? '0')) ? String(body.fee) : '0';
  const collateralLovelace = (body.collaterals ?? [])
    .reduce(
      (acc, c) =>
        acc +
        BigInt(
          (c.txIn.amount ?? []).find((a: Asset) => a.unit === 'lovelace')?.quantity ?? '0',
        ),
      0n,
    )
    .toString();
  return { feeLovelace, collateralLovelace };
}

/** Add every sponsor fee-funding input (disjoint from the collateral) to `tx`. */
function addSponsorFunding(tx: MeshTxBuilder, funding: readonly ChainUtxo[]): MeshTxBuilder {
  for (const u of funding) {
    tx.txIn(u.ref.txHash, u.ref.outputIndex, toMeshAssets(u.lovelace, u.assets), u.address);
  }
  return tx;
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
  /** Effective operational caps; defaults to `config/<network>.json` (AL-12). */
  caps?: OperationalCaps;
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

  const caps = params.caps ?? effectiveOperationalCaps();
  const rootCap = assertWithinOperationalCaps(
    {
      rootAmountLovelace: params.request.amount,
      recipientCount: params.request.policy.recipients.length,
      depth: 0,
    },
    caps,
  );
  if (!rootCap.ok) {
    return rootCap;
  }

  const sponsorSelection = selectSponsorInputs({
    utxos: params.sponsorUtxos,
    minFundingLovelace: SPONSOR_FEE_FUNDING_LOVELACE,
    maxCollateralLovelace: BigInt(caps.maxCollateralLovelace),
  });
  if (!sponsorSelection.ok) {
    return sponsorSelection;
  }
  const { collateral, funding: sponsorFunding } = sponsorSelection.data;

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
  addSponsorFunding(tx, sponsorFunding).txInCollateral(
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
  const guard = assertBuiltTxWithinCaps(
    { ...builtTxFeeAndCollateral(tx), rootAmountLovelace: params.request.amount },
    caps,
  );
  if (!guard.ok) {
    return guard;
  }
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
  /** Effective operational caps; defaults to `config/<network>.json` (AL-12). */
  caps?: OperationalCaps;
}

/**
 * Build an unsigned real Plutus V3 `Pay` transaction.
 * Requires signatures from `agent` and `sponsor`.
 */
export async function buildMeshPayTx(params: MeshPayParams): Promise<Result<MeshBuiltTx>> {
  const script = getAppliedMissionScript(params.blueprintPath);
  const sponsorPkh = extractPaymentKeyHash(params.sponsorAddress);

  const caps = params.caps ?? effectiveOperationalCaps();
  const sponsorSelection = selectSponsorInputs({
    utxos: params.sponsorUtxos,
    minFundingLovelace: SPONSOR_FEE_FUNDING_LOVELACE,
    maxCollateralLovelace: BigInt(caps.maxCollateralLovelace),
  });
  if (!sponsorSelection.ok) {
    return sponsorSelection;
  }
  const { collateral, funding: sponsorFunding } = sponsorSelection.data;

  const expiryMs = Number(params.missionDatum.policy.expiryMs);
  const window = computeValidityWindow(params.currentSlot, expiryMs);
  if (!window.ok) {
    return window;
  }

  const payAmount = BigInt(params.request.amount);
  const remaining = BigInt(params.missionUtxo.lovelace) - payAmount;

  // min-UTxO of the *actual* continuation output, from protocol params (AL-15).
  const minContinuation = minUtxoLovelaceForOutput(
    {
      address: script.scriptAddress,
      lovelace: remaining > 0n ? remaining.toString() : '0',
      assets: { [`${script.policyId}${params.mission.id}`]: '1' },
      inlineDatumCbor: params.missionUtxo.inlineDatumCbor,
    },
    MIN_UTXO_MISSION_OUTPUT_FALLBACK_LOVELACE,
  );
  if (remaining < minContinuation) {
    return errCode(
      ErrorCodes.INSUFFICIENT_FUNDS,
      `Remaining mission lovelace (${remaining.toString()}) is below the protocol min-UTxO for the continuation output (${minContinuation.toString()})`,
    );
  }

  const minRecipientOutput = minUtxoLovelaceForOutput(
    { address: params.request.recipient, lovelace: payAmount.toString() },
    MIN_UTXO_ADA_ONLY_FALLBACK_LOVELACE,
  );
  if (payAmount < minRecipientOutput) {
    return errCode(
      ErrorCodes.INVALID_AMOUNT,
      `Payment ${payAmount.toString()} is below the protocol min-UTxO for the recipient output (${minRecipientOutput.toString()})`,
    );
  }

  const tx = createBuilder(params.meshProvider);
  tx.spendingPlutusScriptV3()
    .txIn(
      params.missionUtxo.ref.txHash,
      params.missionUtxo.ref.outputIndex,
      toMeshAssets(params.missionUtxo.lovelace, params.missionUtxo.assets),
      params.missionUtxo.address,
    )
    .txInInlineDatumPresent()
    .txInRedeemerValue(plutusPayRedeemer(params.request.recipient, params.request.amount), 'Mesh')
    .txInScript(script.scriptCbor);
  addSponsorFunding(tx, sponsorFunding)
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
  const guard = assertBuiltTxWithinCaps(builtTxFeeAndCollateral(tx), caps);
  if (!guard.ok) {
    return guard;
  }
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
  /** Effective operational caps; defaults to `config/<network>.json` (AL-12). */
  caps?: OperationalCaps;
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

  const caps = params.caps ?? effectiveOperationalCaps();
  const delegateCap = assertWithinOperationalCaps(
    { childCount, depth: params.parentDatum.depth + 1 },
    caps,
  );
  if (!delegateCap.ok) {
    return delegateCap;
  }

  const sponsorSelection = selectSponsorInputs({
    utxos: params.sponsorUtxos,
    minFundingLovelace: SPONSOR_FEE_FUNDING_LOVELACE,
    maxCollateralLovelace: BigInt(caps.maxCollateralLovelace),
  });
  if (!sponsorSelection.ok) {
    return sponsorSelection;
  }
  const { collateral, funding: sponsorFunding } = sponsorSelection.data;

  // The on-chain validator enforces `valid_until(range, expiry)` for the parent *and* for
  // every child, so the upper bound is the tightest of all of them (AL-15).
  const parentExpiryMs = Number(params.parentDatum.policy.expiryMs);
  const window = computeValidityWindow(params.currentSlot, [
    parentExpiryMs,
    ...params.request.children.map((c) => Number(c.policy.expiryMs)),
  ]);
  if (!window.ok) {
    return window;
  }

  let totalChildLovelace = 0n;
  for (const child of params.request.children) {
    totalChildLovelace += BigInt(child.amount);
  }
  const parentRemaining = BigInt(params.parentUtxo.lovelace) - totalChildLovelace;
  const minParentContinuation = minUtxoLovelaceForOutput(
    {
      address: script.scriptAddress,
      lovelace: parentRemaining > 0n ? parentRemaining.toString() : '0',
      assets: { [`${script.policyId}${params.parentMission.id}`]: '1' },
      inlineDatumCbor: params.parentUtxo.inlineDatumCbor,
    },
    MIN_UTXO_MISSION_OUTPUT_FALLBACK_LOVELACE,
  );
  if (parentRemaining < minParentContinuation) {
    return errCode(
      ErrorCodes.INSUFFICIENT_FUNDS,
      `Parent remaining lovelace (${parentRemaining.toString()}) is below the protocol min-UTxO for its continuation output (${minParentContinuation.toString()})`,
    );
  }

  const tx = createBuilder(params.meshProvider);
  tx.spendingPlutusScriptV3()
    .txIn(
      params.parentUtxo.ref.txHash,
      params.parentUtxo.ref.outputIndex,
      toMeshAssets(params.parentUtxo.lovelace, params.parentUtxo.assets),
      params.parentUtxo.address,
    )
    .txInInlineDatumPresent()
    .txInRedeemerValue(plutusDelegateSpendRedeemer(childCount), 'Mesh')
    .txInScript(script.scriptCbor);
  addSponsorFunding(tx, sponsorFunding)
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
  const guard = assertBuiltTxWithinCaps(
    { ...builtTxFeeAndCollateral(tx), childCount },
    caps,
  );
  if (!guard.ok) {
    return guard;
  }
  return ok({ txHex, missionId: params.parentMission.id, childIds });
}

export interface MeshCloseParams {
  meshProvider: DemeterMeshProvider;
  mission: MissionView;
  missionDatum: MissionDatum;
  missionUtxo: ChainUtxo;
  sponsorAddress: Address;
  sponsorUtxos: ChainUtxo[];
  /** Sponsor UTxO keys (`txHash#outputIndex`) known to be recently spent or reserved. */
  excludedSponsorInputs?: ReadonlySet<string>;
  operationId?: string;
  publicDescription?: string;
  publishOnChain?: boolean;
  extraDetails?: Cip20ExtraDetails;
  blueprintPath?: string;
  /** Effective operational caps; defaults to `config/<network>.json` (AL-12). */
  caps?: OperationalCaps;
}

export type MeshBuildFailure = {
  ok: false;
  error: { code: string; message: string; retryable: boolean };
  failureKind: MeshEvalFailureKind;
  missingInputs: OutRef[];
};

/** Classify errors thrown by `MeshTxBuilder.complete()` without leaking sensitive payloads. */
export function classifyMeshBuildError(error: unknown): MeshBuildFailure {
  if (error instanceof MeshEvaluationError) {
    const code =
      error.failureKind === 'TRANSPORT'
        ? ErrorCodes.CHAIN_UNAVAILABLE
        : ErrorCodes.TX_EVAL_FAILED;
    return {
      ok: false,
      error: {
        code,
        message: error.message,
        retryable: error.failureKind === 'TRANSPORT' || error.failureKind === 'MISSING_INPUT',
      },
      failureKind: error.failureKind,
      missingInputs: error.missingInputs,
    };
  }
  if (error instanceof ChainAdapterError) {
    return {
      ok: false,
      error: error.apiError,
      failureKind: error.apiError.retryable ? 'TRANSPORT' : 'SCRIPT_FAILURE',
      missingInputs: [],
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  const missingInputs = extractMissingInputRefs(message);
  const failureKind: MeshEvalFailureKind =
    missingInputs.length > 0
      ? 'MISSING_INPUT'
      : /timeout|abort|ECONN|ENOTFOUND|fetch failed/i.test(message)
        ? 'TRANSPORT'
        : 'SCRIPT_FAILURE';
  return {
    ok: false,
    error: {
      code:
        failureKind === 'TRANSPORT'
          ? ErrorCodes.CHAIN_UNAVAILABLE
          : ErrorCodes.TX_EVAL_FAILED,
      message:
        failureKind === 'MISSING_INPUT' || failureKind === 'SCRIPT_FAILURE'
          ? `script evaluation failed: ${message}`
          : message,
      retryable: failureKind === 'TRANSPORT' || failureKind === 'MISSING_INPUT',
    },
    failureKind,
    missingInputs,
  };
}

/**
 * Build an unsigned real Plutus V3 `Close` transaction (burns mission token and
 * returns all mission ADA to `owner_return_address`).
 * Requires signatures from `owner` and `sponsor`.
 */
export async function buildMeshCloseTx(
  params: MeshCloseParams,
): Promise<Result<MeshBuiltTx> | MeshBuildFailure> {
  const script = getAppliedMissionScript(params.blueprintPath);
  const sponsorPkh = extractPaymentKeyHash(params.sponsorAddress);

  const caps = params.caps ?? effectiveOperationalCaps();
  const excluded = params.excludedSponsorInputs;
  const candidateSponsorUtxos =
    excluded && excluded.size > 0
      ? params.sponsorUtxos.filter(
          (u) => !excluded.has(`${u.ref.txHash.toLowerCase()}#${u.ref.outputIndex}`),
        )
      : params.sponsorUtxos;

  if (params.sponsorUtxos.length > 0 && candidateSponsorUtxos.length === 0) {
    return errCode(
      ErrorCodes.CHAIN_UNAVAILABLE,
      'Sponsor UTxO listing only returned recently spent inputs; waiting for indexer refresh',
      true,
    );
  }

  const sponsorSelection = selectSponsorInputs({
    utxos: candidateSponsorUtxos,
    minFundingLovelace: SPONSOR_FEE_FUNDING_LOVELACE,
    maxCollateralLovelace: BigInt(caps.maxCollateralLovelace),
  });
  if (!sponsorSelection.ok) {
    if (excluded && excluded.size > 0 && params.sponsorUtxos.length > candidateSponsorUtxos.length) {
      return errCode(
        ErrorCodes.CHAIN_UNAVAILABLE,
        `Sponsor change UTxO not yet visible after excluding spent input(s): ${sponsorSelection.error.message}`,
        true,
      );
    }
    return sponsorSelection;
  }
  const { collateral, funding: sponsorFunding } = sponsorSelection.data;

  const tx = createBuilder(params.meshProvider);
  tx.spendingPlutusScriptV3()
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
    .mintRedeemerValue(plutusBurnMissionRedeemer(params.missionUtxo.ref), 'Mesh');
  addSponsorFunding(tx, sponsorFunding)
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

  let txHex: string;
  try {
    txHex = await tx.complete();
  } catch (error) {
    return classifyMeshBuildError(error);
  }
  const guard = assertBuiltTxWithinCaps(builtTxFeeAndCollateral(tx), caps);
  if (!guard.ok) {
    return guard;
  }
  return ok({
    txHex,
    missionId: params.mission.id,
    sponsorFundingRefs: sponsorFunding.map((u) => u.ref),
  });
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
  if (available < total + TRANSFER_FEE_RESERVE_LOVELACE) {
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
    // CIP-20 limits each line to 64 UTF-8 *bytes*, not characters: `slice` would cut a
    // multibyte message mid-codepoint and still exceed the ledger limit (AL-19).
    tx.metadataValue(CIP20_LABEL, {
      msg: params.messageLines.map((l) => enforceUtf8ByteLimit(l, CIP20_MAX_LINE_BYTES)),
    });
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

  // No Plutus script runs here, so no collateral is needed: only ADA-only fee funding.
  const fundingOnly = selectAdaUtxos(params.sponsorUtxos, CONSOLIDATION_FEE_FUNDING_LOVELACE);
  if (!fundingOnly) {
    return errCode(
      ErrorCodes.SPONSOR_INSUFFICIENT_UTXOS,
      `Sponsor needs ${CONSOLIDATION_FEE_FUNDING_LOVELACE} lovelace of ADA-only UTxOs to pay the consolidation fee`,
    );
  }
  const sponsorFunding = fundingOnly.selected;

  const totalTreasury = adaOnly.reduce((acc, u) => acc + BigInt(u.lovelace), 0n);
  const tx = createBuilder(params.meshProvider);
  for (const u of adaOnly) {
    tx.txIn(u.ref.txHash, u.ref.outputIndex, toMeshAssets(u.lovelace, u.assets), u.address);
  }
  addSponsorFunding(tx, sponsorFunding).txOut(params.treasuryAddress, [{ unit: 'lovelace', quantity: totalTreasury.toString() }])
    .changeAddress(params.sponsorAddress);

  const txHex = await tx.complete();
  return ok({
    txHex,
    inputUtxoCount: adaOnly.length,
    totalLovelace: totalTreasury.toString(),
  });
}
