/**
 * C02 Transaction Builder — Explicit construction and preflight validation for
 * CreateRoot, Pay, Delegate (1-4 children), Close, and Cancel/ClosePrepare.
 *
 * Enforces BigInt conservation, per-output-kind min-UTxO, cap, whitelist,
 * expiry, and maxDepth before any transaction leaves the process.
 */

import {
  ErrorCodes,
  errCode,
  ok,
  type Address,
  type ChainPort,
  type ChainUtxo,
  type DelegateRequest,
  type KeyHash,
  type Lovelace,
  type MissionId,
  type MissionView,
  type Network,
  type OutRef,
  type PayRequest,
  type Result,
  type RootRequest,
} from '../shared/index.js';
import {
  CIP20_LABEL,
  buildCip20Metadata,
  type Cip20ExtraDetails,
  type Cip20Metadata,
} from './cip20.js';
import {
  DEFAULT_POLICY_ID,
  DEFAULT_SCRIPT_ADDRESS,
  deriveChildMissionId,
  deriveRootMissionId,
  encodeMissionDatum,
  type MissionDatum,
} from './codec.js';
import {
  encodeTxEnvelope,
  type InMemoryTxBody,
  type InMemoryTxEnvelope,
} from './provider.js';
import { hashTxBody } from './signer.js';

/**
 * Protocol min-UTxO for a *mission* output: script address + 1 mission token + inline
 * `MissionDatum`. Measured with the SDK (`getUtxoMinLovelace`) at `coinsPerUtxoByte=4310`:
 * 1_189_560 lovelace for a minimal datum, so 1.5 tADA is a conservative floor that still
 * covers the real 15-field datum.
 */
export const MIN_UTXO_MISSION_OUTPUT_LOVELACE = 1_500_000n;

/**
 * Protocol min-UTxO for a plain ADA-only output to a vkey address. Measured with the SDK
 * at `coinsPerUtxoByte=4310`: 849_070 lovelace. A payment output is *not* a mission output,
 * so applying the mission floor to it wrongly rejected the 1 tADA preprod example (AL-15).
 */
export const MIN_UTXO_ADA_ONLY_LOVELACE = 849_070n;

/** Back-compatible alias: the mission-output floor. */
export const MIN_UTXO_LOVELACE = MIN_UTXO_MISSION_OUTPUT_LOVELACE;
export const DEFAULT_FEE_LOVELACE: Lovelace = '250000';
export const MAX_CHILDREN_PER_DELEGATE = 4;
export const MAX_DEPTH_LIMIT = 4;
export const MAX_RECIPIENTS_LIMIT = 16;

export interface BuiltTx {
  kind: InMemoryTxBody['kind'];
  txCbor: string;
  txHash: string;
  bodyHash: string;
  fee: Lovelace;
  inputs: OutRef[];
  outputs: ChainUtxo[];
  requiredSigners: KeyHash[];
  validityStartSlot?: number;
  validityEndSlot?: number;
  metadata?: Cip20Metadata;
  missionId: MissionId;
  childIds?: MissionId[];
}

export interface BuildCreateRootParams {
  request: RootRequest;
  ownerPkh: KeyHash;
  agentPkh: KeyHash;
  sponsorAddress: Address;
  sponsorPkh: KeyHash;
  ownerUtxos: ChainUtxo[];
  sponsorUtxos: ChainUtxo[];
  nowMs: number;
  currentSlot?: number;
  scriptAddress?: Address;
  policyId?: string;
  feeLovelace?: Lovelace;
  publishOnChain?: boolean;
  publicDescription?: string;
  extraDetails?: Cip20ExtraDetails;
  existingMetadata?: Record<string, unknown>;
}

export interface BuildPayParams {
  request: PayRequest;
  mission: MissionView;
  missionUtxo: ChainUtxo;
  sponsorPkh: KeyHash;
  sponsorUtxos: ChainUtxo[];
  nowMs: number;
  currentSlot?: number;
  scriptAddress?: Address;
  policyId?: string;
  feeLovelace?: Lovelace;
  publishOnChain?: boolean;
  publicDescription?: string;
  extraDetails?: Cip20ExtraDetails;
  existingMetadata?: Record<string, unknown>;
}

export interface BuildDelegateParams {
  request: DelegateRequest;
  parentMission: MissionView;
  parentUtxo: ChainUtxo;
  childAgentPkhs: Record<string, KeyHash>;
  sponsorPkh: KeyHash;
  sponsorUtxos: ChainUtxo[];
  nowMs: number;
  currentSlot?: number;
  scriptAddress?: Address;
  policyId?: string;
  feeLovelace?: Lovelace;
  publishOnChain?: boolean;
  publicDescription?: string;
  extraDetails?: Cip20ExtraDetails;
  existingMetadata?: Record<string, unknown>;
}

export type CloseMode = 'sponsored' | 'sovereign';

export interface BuildCloseParams {
  mission: MissionView;
  missionUtxo: ChainUtxo;
  mode?: CloseMode;
  sponsorPkh?: KeyHash;
  sponsorUtxos?: ChainUtxo[];
  ownerUtxos?: ChainUtxo[];
  currentSlot?: number;
  policyId?: string;
  feeLovelace?: Lovelace;
  metadata?: Cip20Metadata;
  operationId?: string;
  publishOnChain?: boolean;
  publicDescription?: string;
  extraDetails?: Cip20ExtraDetails;
  existingMetadata?: Record<string, unknown>;
}

export interface BuildTopUpParams {
  chain: ChainPort;
  network: Network;
  distributorAddress: Address;
  treasuryAddress?: Address;
  sponsorAddress?: Address;
  treasuryLovelace?: Lovelace;
  sponsorLovelace?: Lovelace;
  topupId: string;
  distributorPkh?: KeyHash;
  feeLovelace?: Lovelace;
}

export interface BuildCancelClosePrepareParams extends BuildCloseParams {
  operationId?: string;
}

export interface ClosePrepareResult {
  operationId?: string;
  missionId: MissionId;
  txCbor: string;
  txHash: string;
  bodyHash: string;
  requiredSigners: KeyHash[];
  summary: {
    missionId: MissionId;
    ownerReturnAddress: Address;
    returnAmount: Lovelace;
    fee: Lovelace;
  };
}

function parsePositiveBigInt(value: Lovelace): bigint | null {
  if (!/^[1-9][0-9]*$/.test(value)) {
    return null;
  }
  return BigInt(value);
}

function selectAdaUtxos(
  utxos: ChainUtxo[],
  requiredAmount: bigint,
  label: string,
): Result<{ selected: ChainUtxo[]; total: bigint; change: bigint }> {
  const sorted = [...utxos].sort((a, b) => {
    const diff = BigInt(a.lovelace) - BigInt(b.lovelace);
    return diff < 0n ? -1 : diff > 0n ? 1 : 0;
  });

  const selected: ChainUtxo[] = [];
  let total = 0n;

  for (const utxo of sorted) {
    selected.push(utxo);
    total += BigInt(utxo.lovelace);
    const change = total - requiredAmount;
    // The change output is a plain ADA-only output, so it is bound by the ADA-only floor.
    if (change === 0n || change >= MIN_UTXO_ADA_ONLY_LOVELACE) {
      return ok({ selected, total, change });
    }
  }

  if (total < requiredAmount) {
    return errCode(
      ErrorCodes.INSUFFICIENT_FUNDS,
      `${label} has ${total} lovelace, requires ${requiredAmount} lovelace`,
    );
  }

  return errCode(
    ErrorCodes.INSUFFICIENT_FUNDS,
    `${label} change (${total - requiredAmount} lovelace) is below the min-UTxO of an ADA-only output (${MIN_UTXO_ADA_ONLY_LOVELACE})`,
  );
}

function finalizeBuiltTx(
  body: InMemoryTxBody,
  missionId: MissionId,
  childIds?: MissionId[],
): Result<BuiltTx> {
  // Enforce BigInt conservation across all inputs, outputs, and fee
  // (Assumes inputs lovelace sum is verified by caller before calling finalizeBuiltTx)
  const bodyHash = hashTxBody(body);
  const txHash = bodyHash;
  const envelope: InMemoryTxEnvelope = {
    format: 'agent-leash-inmem-v1',
    txHash,
    bodyHash,
    body,
    witnesses: [],
  };

  const outputs: ChainUtxo[] = body.outputs.map((out, outputIndex) => ({
    ref: { txHash, outputIndex },
    address: out.address,
    lovelace: out.lovelace,
    assets: { ...out.assets },
    inlineDatumCbor: out.inlineDatumCbor,
    scriptRef: out.scriptRef,
  }));

  return ok({
    kind: body.kind,
    txCbor: encodeTxEnvelope(envelope),
    txHash,
    bodyHash,
    fee: body.fee,
    inputs: body.inputs.map((r) => ({ ...r })),
    outputs,
    requiredSigners: [...body.requiredSigners],
    validityStartSlot: body.validityStartSlot,
    validityEndSlot: body.validityEndSlot,
    metadata: body.metadata,
    missionId,
    childIds,
  });
}

function assertConservation(
  inputSum: bigint,
  outputSum: bigint,
  fee: bigint,
): Result<void> {
  if (inputSum !== outputSum + fee) {
    return errCode(
      ErrorCodes.TX_BUILD_FAILED,
      `Lovelace conservation violated: inputs=${inputSum}, outputs=${outputSum}, fee=${fee}`,
    );
  }
  return ok(undefined);
}

function resolveOptionalCip20Metadata(options: {
  operationId: string;
  type: string;
  publishOnChain?: boolean;
  publicDescription?: string;
  extraDetails?: Cip20ExtraDetails;
  existingMetadata?: Record<string, unknown>;
  fallbackMetadata?: Cip20Metadata;
}): Result<Cip20Metadata | undefined> {
  if (options.publishOnChain !== true) {
    return ok(options.fallbackMetadata);
  }

  if (
    (options.existingMetadata !== undefined &&
      Object.prototype.hasOwnProperty.call(options.existingMetadata, CIP20_LABEL) &&
      options.existingMetadata[CIP20_LABEL] !== undefined) ||
    options.fallbackMetadata?.[CIP20_LABEL] !== undefined
  ) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      `CIP-20 metadata label ${CIP20_LABEL} is already present in existingMetadata`,
    );
  }

  if (options.publicDescription === undefined || !options.publicDescription.trim()) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      'publicDescription is required when publishOnChain is true',
    );
  }

  return buildCip20Metadata(
    options.operationId,
    options.type,
    options.publicDescription,
    options.extraDetails,
  );
}

/**
 * Build an unsigned `CreateRoot` transaction.
 */
export function buildCreateRootTx(params: BuildCreateRootParams): Result<BuiltTx> {
  const {
    request,
    ownerPkh,
    agentPkh,
    sponsorAddress,
    sponsorPkh,
    ownerUtxos,
    sponsorUtxos,
    nowMs,
    currentSlot,
  } = params;

  const scriptAddress = params.scriptAddress ?? DEFAULT_SCRIPT_ADDRESS;
  const policyId = params.policyId ?? DEFAULT_POLICY_ID;
  const feeLovelace = params.feeLovelace ?? DEFAULT_FEE_LOVELACE;

  const amountBig = parsePositiveBigInt(request.amount);
  const capBig = parsePositiveBigInt(request.policy.maxPayment);
  const feeBig = parsePositiveBigInt(feeLovelace);

  if (!amountBig || !capBig || !feeBig) {
    return errCode(ErrorCodes.INVALID_AMOUNT, 'Root amount, maxPayment, and fee must be positive');
  }
  if (amountBig < MIN_UTXO_LOVELACE) {
    return errCode(
      ErrorCodes.INVALID_AMOUNT,
      `Root amount ${amountBig} is below min-UTxO (${MIN_UTXO_LOVELACE})`,
    );
  }
  if (request.policy.expiryMs <= nowMs) {
    return errCode(ErrorCodes.MISSION_EXPIRED, 'Root policy expiryMs must be in the future');
  }
  if (request.policy.maxDepth < 0 || request.policy.maxDepth > MAX_DEPTH_LIMIT) {
    return errCode(
      ErrorCodes.MAX_DEPTH_EXCEEDED,
      `maxDepth must be between 0 and ${MAX_DEPTH_LIMIT}`,
    );
  }
  if (
    request.policy.recipients.length === 0 ||
    request.policy.recipients.length > MAX_RECIPIENTS_LIMIT
  ) {
    return errCode(
      ErrorCodes.POLICY_VIOLATION,
      `Recipients list must have 1..${MAX_RECIPIENTS_LIMIT} entries`,
    );
  }
  if (new Set(request.policy.recipients).size !== request.policy.recipients.length) {
    return errCode(ErrorCodes.POLICY_VIOLATION, 'Recipients list must not contain duplicates');
  }
  if (request.policy.recipients.includes(sponsorAddress)) {
    return errCode(ErrorCodes.POLICY_VIOLATION, 'Sponsor address cannot be in recipients whitelist');
  }
  if (ownerPkh.toLowerCase() === sponsorPkh.toLowerCase()) {
    return errCode(ErrorCodes.POLICY_VIOLATION, 'Sponsor must be distinct from owner');
  }
  if (
    agentPkh.toLowerCase() === ownerPkh.toLowerCase() ||
    agentPkh.toLowerCase() === sponsorPkh.toLowerCase()
  ) {
    return errCode(ErrorCodes.POLICY_VIOLATION, 'Agent must be distinct from owner and sponsor');
  }

  const metadataRes = resolveOptionalCip20Metadata({
    operationId: request.operationId,
    type: 'CREATE_ROOT',
    publishOnChain: params.publishOnChain ?? request.details?.publishOnChain,
    publicDescription: params.publicDescription ?? request.details?.publicDescription,
    extraDetails: params.extraDetails ?? request.details,
    existingMetadata: params.existingMetadata,
  });
  if (!metadataRes.ok) {
    return metadataRes;
  }

  const ownerSelection = selectAdaUtxos(ownerUtxos, amountBig, 'Owner');
  if (!ownerSelection.ok) {
    return ownerSelection;
  }
  const sponsorSelection = selectAdaUtxos(sponsorUtxos, feeBig, 'Sponsor');
  if (!sponsorSelection.ok) {
    return sponsorSelection;
  }

  const seedRef = ownerSelection.data.selected[0].ref;
  const rootId = deriveRootMissionId(seedRef);

  const datum: MissionDatum = {
    version: 1,
    missionId: rootId,
    rootId,
    parentId: null,
    ownerPkh: ownerPkh.toLowerCase(),
    ownerReturnAddress: request.ownerAddress,
    sponsorAddress,
    agentPkh: agentPkh.toLowerCase(),
    depth: 0,
    policy: {
      maxPayment: request.policy.maxPayment,
      recipients: [...request.policy.recipients],
      expiryMs: request.policy.expiryMs,
      mayDelegate: request.policy.mayDelegate,
      maxDepth: request.policy.maxDepth,
    },
    asset: 'lovelace',
  };

  const outputs: InMemoryTxBody['outputs'] = [
    {
      address: scriptAddress,
      lovelace: amountBig.toString(),
      assets: { [`${policyId}${rootId}`]: '1' },
      inlineDatumCbor: encodeMissionDatum(datum),
    },
  ];

  if (ownerSelection.data.change > 0n) {
    outputs.push({
      address: request.ownerAddress,
      lovelace: ownerSelection.data.change.toString(),
      assets: {},
    });
  }
  if (sponsorSelection.data.change > 0n) {
    outputs.push({
      address: sponsorAddress,
      lovelace: sponsorSelection.data.change.toString(),
      assets: {},
    });
  }

  const inputSum = ownerSelection.data.total + sponsorSelection.data.total;
  const outputSum = outputs.reduce((acc, o) => acc + BigInt(o.lovelace), 0n);
  const conservation = assertConservation(inputSum, outputSum, feeBig);
  if (!conservation.ok) {
    return conservation;
  }

  const validityEndSlot =
    currentSlot !== undefined
      ? currentSlot + Math.max(1, Math.floor((request.policy.expiryMs - nowMs) / 1000))
      : undefined;

  return finalizeBuiltTx(
    {
      kind: 'CREATE_ROOT',
      inputs: [
        ...ownerSelection.data.selected.map((u) => u.ref),
        ...sponsorSelection.data.selected.map((u) => u.ref),
      ],
      outputs,
      mint: { [`${policyId}${rootId}`]: '1' },
      fee: feeLovelace,
      requiredSigners: [ownerPkh.toLowerCase(), sponsorPkh.toLowerCase()],
      validityStartSlot: currentSlot,
      validityEndSlot,
      metadata: metadataRes.data,
    },
    rootId,
  );
}

/**
 * Build an unsigned `Pay` transaction from an active mission UTxO.
 */
export function buildPayTx(params: BuildPayParams): Result<BuiltTx> {
  const {
    request,
    mission,
    missionUtxo,
    sponsorPkh,
    sponsorUtxos,
    nowMs,
    currentSlot,
  } = params;

  const scriptAddress = params.scriptAddress ?? DEFAULT_SCRIPT_ADDRESS;
  const policyId = params.policyId ?? DEFAULT_POLICY_ID;
  const feeLovelace = params.feeLovelace ?? DEFAULT_FEE_LOVELACE;

  if (mission.status !== 'ACTIVE') {
    return errCode(
      ErrorCodes.MISSION_NOT_ACTIVE,
      `Mission ${mission.id} is not ACTIVE (status=${mission.status})`,
    );
  }
  if (nowMs >= mission.policy.expiryMs) {
    return errCode(ErrorCodes.MISSION_EXPIRED, `Mission ${mission.id} has expired`);
  }

  const payAmount = parsePositiveBigInt(request.amount);
  const maxPayment = parsePositiveBigInt(mission.policy.maxPayment);
  const feeBig = parsePositiveBigInt(feeLovelace);
  const missionBalance = BigInt(missionUtxo.lovelace);

  if (!payAmount || !maxPayment || !feeBig) {
    return errCode(ErrorCodes.INVALID_AMOUNT, 'Payment amount and fee must be positive');
  }
  if (payAmount < MIN_UTXO_ADA_ONLY_LOVELACE) {
    return errCode(
      ErrorCodes.INVALID_AMOUNT,
      `Payment amount ${payAmount} is below the min-UTxO of an ADA-only output (${MIN_UTXO_ADA_ONLY_LOVELACE})`,
    );
  }
  if (payAmount > maxPayment) {
    return errCode(
      ErrorCodes.MAX_PAYMENT_EXCEEDED,
      `Payment ${payAmount} exceeds mission maxPayment cap (${maxPayment})`,
    );
  }
  if (request.recipient === mission.sponsorAddress) {
    return errCode(
      ErrorCodes.RECIPIENT_NOT_ALLOWED,
      'Sponsor address cannot be a payment recipient',
    );
  }
  if (!mission.policy.recipients.includes(request.recipient)) {
    return errCode(
      ErrorCodes.RECIPIENT_NOT_ALLOWED,
      `Recipient ${request.recipient} is not in mission whitelist`,
    );
  }

  const remaining = missionBalance - payAmount;
  if (remaining < MIN_UTXO_LOVELACE) {
    return errCode(
      ErrorCodes.INSUFFICIENT_FUNDS,
      `Remaining mission balance (${remaining}) would fall below min-UTxO (${MIN_UTXO_LOVELACE})`,
    );
  }

  const sponsorSelection = selectAdaUtxos(sponsorUtxos, feeBig, 'Sponsor');
  if (!sponsorSelection.ok) {
    return sponsorSelection;
  }

  const tokenUnit = `${policyId}${mission.id}`;
  const continuationDatum: MissionDatum = {
    version: 1,
    missionId: mission.id,
    rootId: mission.rootId,
    parentId: mission.parentId,
    ownerPkh: mission.ownerPkh,
    ownerReturnAddress: mission.ownerReturnAddress,
    sponsorAddress: mission.sponsorAddress,
    agentPkh: mission.agentPkh,
    depth: mission.depth,
    policy: { ...mission.policy, recipients: [...mission.policy.recipients] },
    asset: 'lovelace',
  };

  const outputs: InMemoryTxBody['outputs'] = [
    {
      address: scriptAddress,
      lovelace: remaining.toString(),
      assets: { [tokenUnit]: '1' },
      inlineDatumCbor: encodeMissionDatum(continuationDatum),
    },
    {
      address: request.recipient,
      lovelace: payAmount.toString(),
      assets: {},
    },
  ];

  if (sponsorSelection.data.change > 0n) {
    outputs.push({
      address: mission.sponsorAddress,
      lovelace: sponsorSelection.data.change.toString(),
      assets: {},
    });
  }

  const inputSum = missionBalance + sponsorSelection.data.total;
  const outputSum = outputs.reduce((acc, o) => acc + BigInt(o.lovelace), 0n);
  const conservation = assertConservation(inputSum, outputSum, feeBig);
  if (!conservation.ok) {
    return conservation;
  }

  const metadataRes = resolveOptionalCip20Metadata({
    operationId: request.operationId,
    type: 'PAY',
    publishOnChain: params.publishOnChain ?? request.details?.publishOnChain,
    publicDescription: params.publicDescription ?? request.details?.publicDescription,
    extraDetails: params.extraDetails ?? request.details,
    existingMetadata: params.existingMetadata,
  });
  if (!metadataRes.ok) {
    return metadataRes;
  }

  const validityEndSlot =
    currentSlot !== undefined
      ? currentSlot + Math.max(1, Math.floor((mission.policy.expiryMs - nowMs) / 1000))
      : undefined;

  return finalizeBuiltTx(
    {
      kind: 'PAY',
      inputs: [
        missionUtxo.ref,
        ...sponsorSelection.data.selected.map((u) => u.ref),
      ],
      outputs,
      mint: {},
      fee: feeLovelace,
      requiredSigners: [mission.agentPkh.toLowerCase(), sponsorPkh.toLowerCase()],
      validityStartSlot: currentSlot,
      validityEndSlot,
      metadata: metadataRes.data,
    },
    mission.id,
  );
}

/**
 * Build an unsigned `Delegate` transaction creating 1-4 narrowed child missions.
 */
export function buildDelegateTx(params: BuildDelegateParams): Result<BuiltTx> {
  const {
    request,
    parentMission,
    parentUtxo,
    childAgentPkhs,
    sponsorPkh,
    sponsorUtxos,
    nowMs,
    currentSlot,
  } = params;

  const scriptAddress = params.scriptAddress ?? DEFAULT_SCRIPT_ADDRESS;
  const policyId = params.policyId ?? DEFAULT_POLICY_ID;
  const feeLovelace = params.feeLovelace ?? DEFAULT_FEE_LOVELACE;

  if (parentMission.status !== 'ACTIVE') {
    return errCode(
      ErrorCodes.MISSION_NOT_ACTIVE,
      `Parent mission ${parentMission.id} is not ACTIVE`,
    );
  }
  if (nowMs >= parentMission.policy.expiryMs) {
    return errCode(
      ErrorCodes.MISSION_EXPIRED,
      `Parent mission ${parentMission.id} has expired`,
    );
  }
  if (!parentMission.policy.mayDelegate) {
    return errCode(
      ErrorCodes.DELEGATION_NOT_ALLOWED,
      `Mission ${parentMission.id} does not permit delegation`,
    );
  }
  if (parentMission.depth >= parentMission.policy.maxDepth) {
    return errCode(
      ErrorCodes.MAX_DEPTH_EXCEEDED,
      `Depth ${parentMission.depth} has reached maxDepth ${parentMission.policy.maxDepth}`,
    );
  }
  if (
    request.children.length === 0 ||
    request.children.length > MAX_CHILDREN_PER_DELEGATE
  ) {
    return errCode(
      ErrorCodes.POLICY_VIOLATION,
      `Delegation requires 1..${MAX_CHILDREN_PER_DELEGATE} children`,
    );
  }

  const feeBig = parsePositiveBigInt(feeLovelace);
  if (!feeBig) {
    return errCode(ErrorCodes.INVALID_AMOUNT, 'Fee must be positive');
  }

  const parentMaxPayment = BigInt(parentMission.policy.maxPayment);
  const parentRecipients = new Set(parentMission.policy.recipients);
  const childDepth = parentMission.depth + 1;

  let totalDelegated = 0n;
  const childIds: MissionId[] = [];
  const childOutputs: InMemoryTxBody['outputs'] = [];
  const mintMap: Record<string, string> = {};

  for (let i = 0; i < request.children.length; i += 1) {
    const child = request.children[i];
    const childAmount = parsePositiveBigInt(child.amount);
    const childCap = parsePositiveBigInt(child.policy.maxPayment);

    if (!childAmount || !childCap) {
      return errCode(
        ErrorCodes.INVALID_AMOUNT,
        `Child #${i} amount and maxPayment must be positive`,
      );
    }
    if (childAmount < MIN_UTXO_LOVELACE) {
      return errCode(
        ErrorCodes.INVALID_AMOUNT,
        `Child #${i} amount (${childAmount}) is below min-UTxO (${MIN_UTXO_LOVELACE})`,
      );
    }
    if (childCap > parentMaxPayment) {
      return errCode(
        ErrorCodes.POLICY_VIOLATION,
        `Child #${i} maxPayment (${childCap}) exceeds parent cap (${parentMaxPayment})`,
      );
    }
    if (child.policy.expiryMs <= nowMs) {
      return errCode(
        ErrorCodes.MISSION_EXPIRED,
        `Child #${i} expiryMs must be in the future`,
      );
    }
    if (child.policy.expiryMs > parentMission.policy.expiryMs) {
      return errCode(
        ErrorCodes.POLICY_VIOLATION,
        `Child #${i} expiryMs cannot exceed parent expiryMs`,
      );
    }
    if (
      child.policy.recipients.length === 0 ||
      new Set(child.policy.recipients).size !== child.policy.recipients.length
    ) {
      return errCode(
        ErrorCodes.POLICY_VIOLATION,
        `Child #${i} recipients must be non-empty and unique`,
      );
    }
    for (const r of child.policy.recipients) {
      if (!parentRecipients.has(r)) {
        return errCode(
          ErrorCodes.POLICY_VIOLATION,
          `Child #${i} recipient ${r} is not in parent whitelist`,
        );
      }
    }

    const childAgentPkh =
      (child.agentId ? childAgentPkhs[child.agentId] : undefined) ??
      childAgentPkhs[`__idx:${i}`];
    if (!childAgentPkh) {
      return errCode(
        ErrorCodes.UNKNOWN_AGENT,
        `Missing keyHash for child agent '${child.agentId ?? `#${i}`}'`,
      );
    }
    if (
      childAgentPkh.toLowerCase() === parentMission.ownerPkh.toLowerCase() ||
      childAgentPkh.toLowerCase() === sponsorPkh.toLowerCase()
    ) {
      return errCode(
        ErrorCodes.POLICY_VIOLATION,
        `Child #${i} agent cannot be owner or sponsor`,
      );
    }

    const childId = deriveChildMissionId(parentUtxo.ref, i);
    childIds.push(childId);
    totalDelegated += childAmount;

    const childDatum: MissionDatum = {
      version: 1,
      missionId: childId,
      rootId: parentMission.rootId,
      parentId: parentMission.id,
      ownerPkh: parentMission.ownerPkh,
      ownerReturnAddress: parentMission.ownerReturnAddress,
      sponsorAddress: parentMission.sponsorAddress,
      agentPkh: childAgentPkh.toLowerCase(),
      depth: childDepth,
      policy: {
        maxPayment: child.policy.maxPayment,
        recipients: [...child.policy.recipients],
        expiryMs: child.policy.expiryMs,
        mayDelegate: childDepth < parentMission.policy.maxDepth ? child.policy.mayDelegate : false,
        maxDepth: parentMission.policy.maxDepth,
      },
      asset: 'lovelace',
    };

    const childToken = `${policyId}${childId}`;
    mintMap[childToken] = '1';
    childOutputs.push({
      address: scriptAddress,
      lovelace: childAmount.toString(),
      assets: { [childToken]: '1' },
      inlineDatumCbor: encodeMissionDatum(childDatum),
    });
  }

  const parentBalance = BigInt(parentUtxo.lovelace);
  const remaining = parentBalance - totalDelegated;
  if (remaining < MIN_UTXO_LOVELACE) {
    return errCode(
      ErrorCodes.INSUFFICIENT_FUNDS,
      `Parent continuation balance (${remaining}) would fall below min-UTxO (${MIN_UTXO_LOVELACE})`,
    );
  }

  const sponsorSelection = selectAdaUtxos(sponsorUtxos, feeBig, 'Sponsor');
  if (!sponsorSelection.ok) {
    return sponsorSelection;
  }

  const parentToken = `${policyId}${parentMission.id}`;
  const parentContinuationDatum: MissionDatum = {
    version: 1,
    missionId: parentMission.id,
    rootId: parentMission.rootId,
    parentId: parentMission.parentId,
    ownerPkh: parentMission.ownerPkh,
    ownerReturnAddress: parentMission.ownerReturnAddress,
    sponsorAddress: parentMission.sponsorAddress,
    agentPkh: parentMission.agentPkh,
    depth: parentMission.depth,
    policy: {
      ...parentMission.policy,
      recipients: [...parentMission.policy.recipients],
    },
    asset: 'lovelace',
  };

  const outputs: InMemoryTxBody['outputs'] = [
    {
      address: scriptAddress,
      lovelace: remaining.toString(),
      assets: { [parentToken]: '1' },
      inlineDatumCbor: encodeMissionDatum(parentContinuationDatum),
    },
    ...childOutputs,
  ];

  if (sponsorSelection.data.change > 0n) {
    outputs.push({
      address: parentMission.sponsorAddress,
      lovelace: sponsorSelection.data.change.toString(),
      assets: {},
    });
  }

  const inputSum = parentBalance + sponsorSelection.data.total;
  const outputSum = outputs.reduce((acc, o) => acc + BigInt(o.lovelace), 0n);
  const conservation = assertConservation(inputSum, outputSum, feeBig);
  if (!conservation.ok) {
    return conservation;
  }

  const metadataRes = resolveOptionalCip20Metadata({
    operationId: request.operationId,
    type: 'DELEGATE',
    publishOnChain: params.publishOnChain ?? request.details?.publishOnChain,
    publicDescription: params.publicDescription ?? request.details?.publicDescription,
    extraDetails: params.extraDetails ?? request.details,
    existingMetadata: params.existingMetadata,
  });
  if (!metadataRes.ok) {
    return metadataRes;
  }

  const validityEndSlot =
    currentSlot !== undefined
      ? currentSlot +
        Math.max(1, Math.floor((parentMission.policy.expiryMs - nowMs) / 1000))
      : undefined;

  return finalizeBuiltTx(
    {
      kind: 'DELEGATE',
      inputs: [
        parentUtxo.ref,
        ...sponsorSelection.data.selected.map((u) => u.ref),
      ],
      outputs,
      mint: mintMap,
      fee: feeLovelace,
      requiredSigners: [
        parentMission.agentPkh.toLowerCase(),
        sponsorPkh.toLowerCase(),
      ],
      validityStartSlot: currentSlot,
      validityEndSlot,
      metadata: metadataRes.data,
    },
    parentMission.id,
    childIds,
  );
}

/**
 * Build an unsigned `Close` transaction returning full mission balance to `ownerReturnAddress`
 * and burning the mission token (-1). Valid even after expiry.
 *
 * Supports `mode: 'sponsored'` (default, Sponsor pays fee) and `mode: 'sovereign'`
 * (Owner UTxO pays fee without touching any Sponsor UTxO).
 */
export function buildCloseTx(params: BuildCloseParams): Result<BuiltTx> {
  const { mission, missionUtxo, currentSlot } = params;
  const mode: CloseMode = params.mode ?? 'sponsored';
  const policyId = params.policyId ?? DEFAULT_POLICY_ID;
  const feeLovelace = params.feeLovelace ?? DEFAULT_FEE_LOVELACE;

  const feeBig = parsePositiveBigInt(feeLovelace);
  if (!feeBig) {
    return errCode(ErrorCodes.INVALID_AMOUNT, 'Fee must be positive');
  }

  const missionBalance = BigInt(missionUtxo.lovelace);
  if (missionBalance < MIN_UTXO_LOVELACE) {
    return errCode(
      ErrorCodes.INSUFFICIENT_FUNDS,
      `Mission balance (${missionBalance}) is below min-UTxO (${MIN_UTXO_LOVELACE})`,
    );
  }

  const outputs: InMemoryTxBody['outputs'] = [
    {
      address: mission.ownerReturnAddress,
      lovelace: missionBalance.toString(),
      assets: {},
    },
  ];

  let feePayerInputs: OutRef[];
  let feePayerTotal: bigint;
  let requiredSigners: KeyHash[];

  if (mode === 'sovereign') {
    const ownerSelection = selectAdaUtxos(params.ownerUtxos ?? [], feeBig, 'Owner');
    if (!ownerSelection.ok) {
      return ownerSelection;
    }
    if (ownerSelection.data.change > 0n) {
      outputs.push({
        address: mission.ownerReturnAddress,
        lovelace: ownerSelection.data.change.toString(),
        assets: {},
      });
    }
    feePayerInputs = ownerSelection.data.selected.map((u) => u.ref);
    feePayerTotal = ownerSelection.data.total;
    requiredSigners = [mission.ownerPkh.toLowerCase()];
  } else {
    if (!params.sponsorPkh) {
      return errCode(
        ErrorCodes.VALIDATION_ERROR,
        'sponsorPkh is required for sponsored close',
      );
    }
    const sponsorSelection = selectAdaUtxos(
      params.sponsorUtxos ?? [],
      feeBig,
      'Sponsor',
    );
    if (!sponsorSelection.ok) {
      return sponsorSelection;
    }
    if (sponsorSelection.data.change > 0n) {
      outputs.push({
        address: mission.sponsorAddress,
        lovelace: sponsorSelection.data.change.toString(),
        assets: {},
      });
    }
    feePayerInputs = sponsorSelection.data.selected.map((u) => u.ref);
    feePayerTotal = sponsorSelection.data.total;
    requiredSigners = [
      mission.ownerPkh.toLowerCase(),
      params.sponsorPkh.toLowerCase(),
    ];
  }

  const inputSum = missionBalance + feePayerTotal;
  const outputSum = outputs.reduce((acc, o) => acc + BigInt(o.lovelace), 0n);
  const conservation = assertConservation(inputSum, outputSum, feeBig);
  if (!conservation.ok) {
    return conservation;
  }

  const metadataRes = resolveOptionalCip20Metadata({
    operationId: params.operationId ?? mission.id,
    type: 'CLOSE',
    publishOnChain: params.publishOnChain,
    publicDescription: params.publicDescription,
    extraDetails: params.extraDetails,
    existingMetadata: params.existingMetadata,
    fallbackMetadata: params.metadata,
  });
  if (!metadataRes.ok) {
    return metadataRes;
  }

  const tokenUnit = `${policyId}${mission.id}`;

  return finalizeBuiltTx(
    {
      kind: 'CLOSE',
      inputs: [missionUtxo.ref, ...feePayerInputs],
      outputs,
      mint: { [tokenUnit]: '-1' },
      fee: feeLovelace,
      requiredSigners,
      validityStartSlot: currentSlot,
      validityEndSlot: currentSlot !== undefined ? currentSlot + 600 : undefined,
      metadata: metadataRes.data,
    },
    mission.id,
  );
}

/**
 * Build an unsigned `TOP_UP` transaction funded by `distributorAddress`,
 * creating outputs to treasury and/or sponsor and deducting the distributor's own fee.
 */
export async function buildTopUpTx(
  params: BuildTopUpParams,
): Promise<Result<BuiltTx>> {
  const {
    chain,
    network,
    distributorAddress,
    treasuryAddress,
    sponsorAddress,
    treasuryLovelace,
    sponsorLovelace,
    topupId,
    distributorPkh,
  } = params;

  if (network !== 'devnet' && network !== 'preprod') {
    return errCode(
      ErrorCodes.MAINNET_BLOCKED,
      `Unsupported network '${String(network)}'`,
    );
  }
  if (!topupId || !topupId.trim()) {
    return errCode(ErrorCodes.VALIDATION_ERROR, 'topupId must be non-empty');
  }
  if (!distributorAddress || !distributorAddress.trim()) {
    return errCode(
      ErrorCodes.INVALID_ADDRESS,
      'distributorAddress must be non-empty',
    );
  }

  const feeLovelace = params.feeLovelace ?? DEFAULT_FEE_LOVELACE;
  const feeBig = parsePositiveBigInt(feeLovelace);
  if (!feeBig) {
    return errCode(ErrorCodes.INVALID_AMOUNT, 'Fee must be positive');
  }

  const parseOptionalNonNegative = (
    raw: Lovelace | undefined,
    label: string,
  ): Result<bigint> => {
    if (raw === undefined || raw === '0') {
      return ok(0n);
    }
    const parsed = parsePositiveBigInt(raw);
    if (!parsed) {
      return errCode(
        ErrorCodes.INVALID_AMOUNT,
        `${label} must be a non-negative integer lovelace string`,
      );
    }
    if (parsed < MIN_UTXO_ADA_ONLY_LOVELACE) {
      return errCode(
        ErrorCodes.INVALID_AMOUNT,
        `${label} (${parsed}) is below the min-UTxO of an ADA-only output (${MIN_UTXO_ADA_ONLY_LOVELACE})`,
      );
    }
    return ok(parsed);
  };

  const treasuryRes = parseOptionalNonNegative(
    treasuryLovelace,
    'treasuryLovelace',
  );
  if (!treasuryRes.ok) {
    return treasuryRes;
  }
  const sponsorRes = parseOptionalNonNegative(
    sponsorLovelace,
    'sponsorLovelace',
  );
  if (!sponsorRes.ok) {
    return sponsorRes;
  }

  const treasuryBig = treasuryRes.data;
  const sponsorBig = sponsorRes.data;

  if (treasuryBig === 0n && sponsorBig === 0n) {
    return errCode(
      ErrorCodes.INVALID_AMOUNT,
      'At least one of treasuryLovelace or sponsorLovelace must be positive',
    );
  }
  if (treasuryBig > 0n && (!treasuryAddress || !treasuryAddress.trim())) {
    return errCode(
      ErrorCodes.INVALID_ADDRESS,
      'treasuryAddress is required when treasuryLovelace > 0',
    );
  }
  if (sponsorBig > 0n && (!sponsorAddress || !sponsorAddress.trim())) {
    return errCode(
      ErrorCodes.INVALID_ADDRESS,
      'sponsorAddress is required when sponsorLovelace > 0',
    );
  }

  const totalRequired = treasuryBig + sponsorBig + feeBig;
  const distributorUtxos = await chain.listAddressUtxos(distributorAddress);
  const distributorSelection = selectAdaUtxos(
    distributorUtxos,
    totalRequired,
    'Distributor',
  );
  if (!distributorSelection.ok) {
    return distributorSelection;
  }

  const outputs: InMemoryTxBody['outputs'] = [];
  if (treasuryBig > 0n && treasuryAddress) {
    outputs.push({
      address: treasuryAddress,
      lovelace: treasuryBig.toString(),
      assets: {},
    });
  }
  if (sponsorBig > 0n && sponsorAddress) {
    outputs.push({
      address: sponsorAddress,
      lovelace: sponsorBig.toString(),
      assets: {},
    });
  }
  if (distributorSelection.data.change > 0n) {
    outputs.push({
      address: distributorAddress,
      lovelace: distributorSelection.data.change.toString(),
      assets: {},
    });
  }

  const outputSum = outputs.reduce((acc, o) => acc + BigInt(o.lovelace), 0n);
  const conservation = assertConservation(
    distributorSelection.data.total,
    outputSum,
    feeBig,
  );
  if (!conservation.ok) {
    return conservation;
  }

  const tip = await chain.chainTip();
  const metadataRes = buildCip20Metadata(topupId, 'TOP_UP');
  if (!metadataRes.ok) {
    return metadataRes;
  }

  return finalizeBuiltTx(
    {
      kind: 'TOP_UP',
      inputs: distributorSelection.data.selected.map((u) => u.ref),
      outputs,
      mint: {},
      fee: feeLovelace,
      requiredSigners: distributorPkh ? [distributorPkh.toLowerCase()] : [],
      validityStartSlot: tip.slot,
      validityEndSlot: tip.slot + 600,
      metadata: metadataRes.data,
    },
    topupId,
  );
}

/**
 * Prepare a `Close` / cancel payload for owner partial witness signing (CIP-30 or DevNet CLI).
 */
export function buildCancelClosePrepare(
  params: BuildCancelClosePrepareParams,
): Result<ClosePrepareResult> {
  const built = buildCloseTx(params);
  if (!built.ok) {
    return built;
  }

  return ok({
    operationId: params.operationId,
    missionId: params.mission.id,
    txCbor: built.data.txCbor,
    txHash: built.data.txHash,
    bodyHash: built.data.bodyHash,
    requiredSigners: built.data.requiredSigners,
    summary: {
      missionId: params.mission.id,
      ownerReturnAddress: params.mission.ownerReturnAddress,
      returnAmount: params.missionUtxo.lovelace,
      fee: built.data.fee,
    },
  });
}
