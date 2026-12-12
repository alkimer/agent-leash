/**
 * Real transaction engine for the API on preprod (ADR-001 D4/D5).
 *
 * In `preprod` mode these routes replace the simulated ones (registered before them, they always
 * answer): every CreateRoot / Delegate / Pay / Close / top-up is built with MeshJS
 * (`mesh-builder.ts`), signed with the custodial HD keys of the organization (`CustodialKeyring`),
 * submitted to Cardano through Demeter and confirmed before the operation is marked CONFIRMED.
 * Mission rows are rebuilt from the confirmed outputs (inline datum), never from what we sent.
 *
 * Organizations whose wallets were created with simulated keys cannot operate here
 * (`ORG_KEYS_SIMULATED`): their addresses have no private key behind them.
 */

import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import type { Express, NextFunction, Request, Response } from 'express';
import {
  CUSTODY_ROOT_REFS,
  buildMeshCloseTx,
  buildMeshConsolidateTreasuryTx,
  buildMeshCreateRootTx,
  buildMeshDelegateTx,
  buildMeshPayTx,
  buildMeshTransferTx,
  classifyMeshBuildError,
  decodeOnChainMissionDatum,
  getAppliedMissionScript,
  isCustodyRootRef,
  readConfirmedTxResilient,
  reconcileOperation,
  submitAndConfirm,
  DemeterMeshProvider,
  type CustodialKeyring,
  type CustodySigner,
  type DemeterBlockfrostProvider,
  type MissionDatum,
} from '../chain/index.js';
import {
  CloseRequestSchema,
  DelegateRequestSchema,
  ErrorCodes,
  PayRequestSchema,
  RootRequestSchema,
  TopUpRequestSchema,
  createApiError,
  errCode,
  ok,
  resolveTopUpSplit,
  type Address,
  type ApiError,
  type ChainUtxo,
  type Cip20Metadata,
  type ConfirmedTx,
  type Lovelace,
  type MissionView,
  type Network,
  type Operation,
  type OperationDetails,
  type OperationIntent,
  type OperationKind,
  type OperationResult,
  type OutRef,
  type PaymentState,
  type PublicationState,
  type Result,
} from '../shared/index.js';
import { getUtxoMinLovelace, resolveTxHash } from '@meshsdk/core';
import type { AgentRecord, SqliteMissionStore } from '../storage/index.js';
import { generateToken, getPrincipal } from './access.js';
import { resolveAndValidateCascadeBranch } from './close-cascade.js';
import type {
  CascadeCoordinator,
  CascadeNodeRunner,
  CascadeTurnHandle,
} from './cascade-coordinator.js';
import { buildMcpConfig } from './orgs.js';
import { buildHouseWalletTransactions } from './house-wallets.js';

/** Fallback minimum ADA kept in a mission continuation output when inline datum CBOR is unavailable. */
const MIN_CONTINUATION = 1_500_000n;
/** Sponsor UTxO reserved as collateral when a top-up funds the Sponsor (mesh-builder needs >= 5 ADA). */
const SPONSOR_COLLATERAL_OUTPUT = 5_000_000n;
/** Short TTL for idempotent DELEGATE replay so a parent can recover child tokens after a dropped response. */
const DELEGATE_REPLAY_TTL_MS = 5 * 60 * 1000;
const delegateReplayCache = new Map<string, { expiresAt: number; childMissions: unknown[] }>();

function setDelegateReplay(operationId: string, childMissions: unknown[]): void {
  const now = Date.now();
  for (const [k, v] of delegateReplayCache) {
    if (v.expiresAt <= now) delegateReplayCache.delete(k);
  }
  delegateReplayCache.set(operationId, { expiresAt: now + DELEGATE_REPLAY_TTL_MS, childMissions });
}

function getDelegateReplay(operationId: string): unknown[] | undefined {
  const entry = delegateReplayCache.get(operationId);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    delegateReplayCache.delete(operationId);
    return undefined;
  }
  return entry.childMissions;
}

/**
 * Compute the exact Cardano protocol min-UTxO (in lovelace) required to keep
 * this mission's continuation output (address + giftcard token + inline datum) valid on-chain.
 */
function computeMissionMinContinuation(out: ChainUtxo): bigint {
  if (!out.inlineDatumCbor) return MIN_CONTINUATION;
  try {
    const amount = [
      { unit: 'lovelace', quantity: out.lovelace },
      ...Object.entries(out.assets).map(([unit, quantity]) => ({ unit, quantity })),
    ];
    const min = getUtxoMinLovelace({
      address: out.address,
      amount,
      plutusData: out.inlineDatumCbor,
    });
    return min > MIN_CONTINUATION ? min : MIN_CONTINUATION;
  } catch {
    return MIN_CONTINUATION;
  }
}

export interface RealEngineContext {
  network: Network;
  store: SqliteMissionStore;
  chain: DemeterBlockfrostProvider;
  keyring: CustodialKeyring;
  makeInitialOperation: (
    operationId: string,
    kind: OperationKind,
    missionId?: string,
    orgId?: string,
    details?: OperationDetails,
    agentLabel?: string,
  ) => Operation;
  checkPublication: (details?: OperationDetails) => Result<void>;
  /**
   * Reconcile fee and publication against the ledger. `builtFee` is optional because the
   * mesh builder does not report a fee before confirmation, and `confirmedFeeLovelace`
   * comes back undefined when it is genuinely unknown: an unmeasured fee is not zero (AL-17).
   */
  reconcile: (params: {
    txHash: string;
    builtFee?: string;
    operationId: string;
    kind: OperationKind;
    details?: OperationDetails;
    confirmedTx?: ConfirmedTx | null;
  }) => Promise<{
    confirmedFeeLovelace?: string;
    publicationState: PublicationState;
    metadataVerifiedAt?: string;
    publishedMetadata?: Cip20Metadata;
  }>;
  runtimeSetting: (key: string, fallback: string) => string;
  statusCode: (code: string) => number;
  cascadeCoordinator?: CascadeCoordinator;
  publicApiUrl?: string;
  mcpEntryPath?: string;
  /** Tx confirmation polling (defaults: 60 attempts every 3 s ≈ 3 min). */
  confirmAttempts?: number;
  confirmIntervalMs?: number;
}

interface OrgKeys {
  orgId: string;
  treasury: { address: Address; keyHash: string; signer: CustodySigner };
  sponsor: { address: Address; keyHash: string; signer: CustodySigner };
}

function zodMessage(issues: Array<{ path: PropertyKey[]; message: string }>): string {
  return issues.map((i) => `${i.path.map(String).join('.')}: ${i.message}`).join('; ');
}

function requestHash(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function queryValue(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (Array.isArray(value) && typeof value[0] === 'string' && value[0].trim()) return value[0].trim();
  return undefined;
}

/** Apply one real ledger receipt on both the immediate and read-only recovery paths. */
export async function finalizeRealMission(
  store: SqliteMissionStore, network: Network, operationId: string,
  tx: ConfirmedTx | null, metadata: Awaited<ReturnType<RealEngineContext['reconcile']>>,
) {
  const op = await store.getOperation(operationId);
  if (!op?.missionId || !op.txHash || !op.orgId) {
    return errCode(ErrorCodes.VALIDATION_ERROR, 'Missing durable mission identity');
  }
  const { intent } = op.result ?? {};
  const observedAt = new Date().toISOString();
  const pending = async (reason: string) => {
    const current = await store.getOperation(operationId);
    if (current?.paymentState === 'CONFIRMED' && op.paymentState !== 'CONFIRMED') return ok(current);
    const result: OperationResult = {
      message: reason, intent,
      reconciliation: { required: true, autoRetryBlocked: true, reason,
        observed: 'CONFIRMED', lastCheckedAt: observedAt },
    };
    return store.updateOperationState(operationId, { paymentState: 'UNKNOWN', result });
  };
  if (!tx || tx.txHash !== op.txHash || tx.network !== network || tx.validContract === false ||
      tx.outputsComplete === false || tx.inputsComplete === false || !(tx.spendInputs ?? tx.inputs).length) {
    return pending('Confirmed transaction details are incomplete. Reconcile by operation ID.');
  }
  const script = getAppliedMissionScript();
  const expected = new Set([op.missionId, ...(op.childIds ?? [])]);
  if (op.kind === 'DELEGATE' && expected.size < 2) return pending('Missing expected child IDs');
  const agents = store.listAgents();
  const views: MissionView[] = [];
  try {
    for (const out of tx.outputs) {
      if (out.address !== script.scriptAddress || !out.inlineDatumCbor) continue;
      const datum = decodeOnChainMissionDatum(out.inlineDatumCbor);
      if (!expected.has(datum.missionId)) continue;
      if (out.ref.txHash !== tx.txHash || String(out.assets[script.policyId + datum.missionId]) !== '1' ||
          (datum.missionId !== op.missionId && datum.parentId !== op.missionId)) {
        return pending('Mission reference, asset or parent mismatch');
      }
      expected.delete(datum.missionId);
      const reserved = BigInt(out.lovelace);
      const agent = agents.find(a => a.keyHash === datum.agentPkh);
      const name = intent?.missionNames?.[datum.missionId];
      const minContinuation = computeMissionMinContinuation(out);
      const view: MissionView = {
        id: datum.missionId,
        rootId: datum.rootId,
        parentId: datum.parentId,
        ...(name ? { name } : {}),
        ownerPkh: datum.ownerPkh,
        ownerReturnAddress: datum.ownerReturnAddress,
        sponsorAddress: datum.sponsorAddress,
        agentPkh: datum.agentPkh,
        ...(agent && !agent.agentId.startsWith('msn-') ? { agentId: agent.agentId } : {}),
        depth: datum.depth,
        policy: datum.policy,
        asset: 'lovelace',
        reserved: reserved.toString(),
        minContinuation: minContinuation.toString(),
        spendable: (reserved > minContinuation ? reserved - minContinuation : 0n).toString(),
        utxo: out.ref,
        status: 'ACTIVE',
        observedAt,
      };
      views.push(view);
    }
  } catch {
    return pending('Could not decode all mission outputs');
  }
  if (expected.size) return pending('Missing mission output or continuation');
  const primary = views.find(v => v.id === op.missionId)!;
  if (views.some(v => v.rootId !== primary.rootId || v.ownerReturnAddress !== primary.ownerReturnAddress ||
      v.sponsorAddress !== primary.sponsorAddress)) return pending('Inconsistent mission branch');
  const fee = metadata.confirmedFeeLovelace;
  if (!fee) return pending('Missing fee on the confirmed transaction');
  const result: OperationResult = { message: 'Mission outputs confirmed on chain.', intent };
  return store.finalizeMissionEffects(operationId, views, tx.spendInputs ?? tx.inputs, {
    paymentState: 'CONFIRMED', txHash: tx.txHash, error: null, result, rail: 'direct',
    ...metadata, fee,
  }, {
    orgId: op.orgId, network, txHash: tx.txHash, costType: 'NETWORK_FEE',
    amount: fee, operationId, missionId: op.missionId, sponsorAddress: primary.sponsorAddress,
  });
}

export function registerRealChainRoutes(app: Express, ctx: RealEngineContext): void {
  const { store, network, chain, keyring } = ctx;
  const meshProvider = new DemeterMeshProvider(chain);
  const script = getAppliedMissionScript();
  const mcpEntryPath = ctx.mcpEntryPath ?? path.resolve(process.cwd(), 'dist', 'mcp', 'index.js');

  const apiUrlFor = (req: Request): string =>
    ctx.publicApiUrl ?? `${req.protocol}://${req.get('host') ?? '127.0.0.1:3001'}/api`;

  const readAgentLabel = (req: Request): string | undefined => {
    const raw = req.header('x-agent-label')?.trim();
    return raw ? raw.slice(0, 64) : undefined;
  };

  const issueMissionCredential = (params: {
    req: Request;
    orgId: string;
    missionId: string;
    expiryMs: number;
  }) => {
    const tok = generateToken('mission');
    const credential = store.issueCredential({
      credentialId: tok.credentialId,
      orgId: params.orgId,
      kind: 'mission',
      missionId: params.missionId,
      tokenHash: tok.tokenHash,
      tokenPrefix: tok.tokenPrefix,
      expiresAt: new Date(params.expiryMs).toISOString(),
    });
    return {
      missionToken: tok.token,
      missionCredential: { ...credential, token: tok.token },
      mcpConfig: buildMcpConfig({
        apiUrl: apiUrlFor(params.req),
        mcpEntryPath,
        token: tok.token,
        missionId: params.missionId,
      }),
    };
  };

  const provisionPerMissionHdKey = (orgId: string): Result<AgentRecord> => {
    const keyId = `msn-${randomBytes(6).toString('hex')}`;
    const created = store.createHdAgent({
      agentId: keyId,
      orgId,
      rootRef: CUSTODY_ROOT_REFS.agent,
      deriveFn: (accountIndex) => keyring.account('agent', accountIndex),
    });
    if (!created) {
      return errCode(ErrorCodes.INTERNAL_ERROR, 'Could not allocate custodial mission key');
    }
    return ok(created);
  };

  const send = <T>(res: Response, result: Result<T>, status = 200) => {
    res.status(result.ok ? status : ctx.statusCode(result.error.code)).json(result);
  };

  const settle = (signedTx: string) =>
    submitAndConfirm(chain, signedTx, {
      evaluateFirst: false,
      maxAttempts: ctx.confirmAttempts ?? 60,
      pollIntervalMs: ctx.confirmIntervalMs ?? 3000,
    });

  /** Custodial Treasury + Sponsor of an active organization, or why it cannot operate. */
  const orgKeys = async (orgId: string | undefined): Promise<Result<OrgKeys>> => {
    if (!orgId) {
      return errCode(ErrorCodes.VALIDATION_ERROR, 'orgId is required (query ?orgId= or x-org-id)');
    }
    const org = store.getOrganization(orgId);
    if (!org) return errCode(ErrorCodes.ORG_NOT_FOUND, `Organization '${orgId}' not found`);
    if (org.status !== 'ACTIVE') {
      return errCode(ErrorCodes.ORG_ARCHIVED, `Organization '${orgId}' is archived`);
    }
    const treasury = store.getTreasuryWallet(orgId, network);
    const sponsor = await store.getSponsorWallet(orgId, network);
    if (!treasury || !sponsor || !isCustodyRootRef(treasury.rootRef) || !isCustodyRootRef(sponsor.rootRef)) {
      return errCode(
        ErrorCodes.ORG_KEYS_SIMULATED,
        `Client '${orgId}' has simulated wallets with no real keys; it cannot operate on ${network}. Create a new client.`,
      );
    }
    return ok({
      orgId,
      treasury: {
        address: treasury.treasuryAddress,
        keyHash: treasury.treasuryPkh,
        signer: { root: 'treasury', accountIndex: treasury.accountIndex },
      },
      sponsor: {
        address: sponsor.sponsorAddress,
        keyHash: sponsor.sponsorPkh,
        signer: { root: 'sponsor', accountIndex: sponsor.accountIndex },
      },
    });
  };

  const hdAgent = (agent: AgentRecord | null | undefined, orgId: string, label: string): Result<AgentRecord> => {
    if (!agent || agent.orgId !== orgId) {
      return errCode(ErrorCodes.UNKNOWN_AGENT, `Agent '${label}' is not registered in org '${orgId}'`);
    }
    if (!isCustodyRootRef(agent.rootRef) || agent.accountIndex === undefined) {
      return errCode(
        ErrorCodes.ORG_KEYS_SIMULATED,
        `Agent '${agent.agentId}' has a simulated key; create a new agent to operate on ${network}`,
      );
    }
    return ok(agent);
  };

  const agentSigner = (agent: AgentRecord): CustodySigner => ({
    root: 'agent',
    accountIndex: agent.accountIndex!,
  });

  const agentByPkh = (pkh: string): AgentRecord | undefined =>
    store.listAgents().find((a) => a.keyHash === pkh);

  /** The live mission UTxO and its decoded datum, or why the mission cannot be spent. */
  const liveMission = async (missionId: string): Promise<
    Result<{ mission: MissionView; utxo: ChainUtxo; datum: MissionDatum; orgId: string }>
  > => {
    const mission = await store.getMission(missionId);
    if (!mission) return errCode(ErrorCodes.MISSION_NOT_FOUND, `Mission '${missionId}' not found`);
    if (mission.status !== 'ACTIVE' || !mission.utxo) {
      return errCode(ErrorCodes.MISSION_NOT_ACTIVE, `Mission '${missionId}' is ${mission.status}`);
    }
    const utxo = await chain.getUtxo(mission.utxo);
    if (!utxo || !utxo.inlineDatumCbor) {
      return errCode(
        ErrorCodes.MISSION_NOT_FOUND,
        `Mission '${missionId}' has no live UTxO on ${network} (spent, or recorded by the old simulated engine)`,
      );
    }
    const orgId = store.findOrgIdForMission(network, mission.ownerReturnAddress, mission.sponsorAddress);
    if (!orgId) {
      return errCode(ErrorCodes.ORG_NOT_FOUND, `No organization owns mission '${missionId}'`);
    }
    return ok({ mission, utxo, datum: decodeOnChainMissionDatum(utxo.inlineDatumCbor), orgId });
  };

  const failOp = async (operationId: string, error: ApiError) => {
    await store.updateOperationState(operationId, { paymentState: 'FAILED', error });
  };

  /**
   * Deterministic hash of a signed transaction, computed locally before submitting (AL-06).
   * Only the hash is ever stored or returned; the signed body is never logged.
   */
  const deterministicTxHash = (signedTxHex: string): string | null => {
    try {
      return resolveTxHash(signedTxHex);
    } catch {
      return null;
    }
  };

  /** Chain status of a hash, never throwing: unreachable is UNKNOWN, not absent. */
  const observeTxStatus = async (
    txHash: string,
  ): Promise<'CONFIRMED' | 'PENDING' | 'NOT_OBSERVED' | 'UNKNOWN'> => {
    try {
      const status = await chain.transactionStatus(txHash);
      if (status === 'CONFIRMED') return 'CONFIRMED';
      if (status === 'PENDING') return 'PENDING';
      if (status === 'NOT_FOUND') return 'NOT_OBSERVED';
      return 'UNKNOWN';
    } catch {
      return 'UNKNOWN';
    }
  };

  /**
   * `OperationStatePatch.result` is still typed `{ message: string }` in
   * `storage/repository.ts` (Ops-infra front). The column stores JSON, so the richer
   * `OperationResult` travels through this narrow cast. Port widening requested in hand-off.
   */
  const resultPatch = (result: OperationResult): { message: string } =>
    result as { message: string };

  /**
   * Common tail of every mission operation: sign, submit, confirm, reconcile fee + CIP-20,
   * record the fee and close the operation. Returns the final operation and the tx hash.
   */
  const signSubmitRecord = async (params: {
    operationId: string;
    kind: OperationKind;
    orgId: string;
    txHex: string;
    signers: CustodySigner[];
    sponsorAddress: Address;
    missionId: string;
    amount?: Lovelace;
    /** Destination recorded in the intent; for Close it is the datum beneficiary. */
    recipient?: Address;
    childIds?: string[];
    missionNames?: Record<string, string>;
    details?: OperationDetails;
    deferConfirmUntilVerified?: boolean;
    sponsorFundingRefs?: OutRef[];
    turn?: CascadeTurnHandle;
  }): Promise<
    Result<{
      operation: Operation;
      txHash: string;
      confirmed: boolean;
      confirmedTx?: ConfirmedTx | null;
      intent?: OperationIntent;
      abortedTurn?: boolean;
      reason?: string;
    }>
  > => {
    if (params.turn && !params.turn.ensureAlive()) {
      const existingOp = await store.getOperation(params.operationId);
      return ok({
        operation: existingOp!,
        txHash: '',
        confirmed: false,
        abortedTurn: true,
        reason: 'Executor turn lost before signing',
      });
    }

    let signed: string;
    try {
      signed = keyring.signTx(params.txHex, params.signers);
    } catch (error) {
      const apiError: ApiError = {
        code: ErrorCodes.TX_SIGN_FAILED,
        message: error instanceof Error ? error.message : 'Signing failed',
        retryable: false,
      };
      if (!params.turn || params.turn.ensureAlive()) {
        await failOp(params.operationId, apiError);
      }
      return { ok: false, error: apiError };
    }

    // AL-06: compute deterministic txHash and persist SIGNED -> SUBMITTED/SUBMITTING BEFORE transmitting.
    // Abort transmission if deterministic hash computation or durable SQLite persistence fails.
    const plannedHash = deterministicTxHash(signed);
    if (!plannedHash) {
      const apiError: ApiError = {
        code: ErrorCodes.TX_SIGN_FAILED,
        message: 'Could not compute deterministic txHash; transaction was not transmitted',
        retryable: false,
      };
      if (!params.turn || params.turn.ensureAlive()) {
        await failOp(params.operationId, apiError);
      }
      return { ok: false, error: apiError };
    }
    const intent: OperationIntent = {
      kind: params.kind,
      missionId: params.missionId,
      ...(params.recipient ? { recipient: params.recipient } : {}),
      ...(params.amount ? { amount: params.amount } : {}),
      txHash: plannedHash,
      missionNames: params.missionNames,
      recordedAt: new Date().toISOString(),
    };

    if (params.turn) {
      const rec = params.turn.recordSigned({ txHash: plannedHash, intent });
      if (!rec.ok) {
        if (!params.turn.ensureAlive() || rec.error.code === ErrorCodes.UTXO_LOCKED) {
          const existingOp = await store.getOperation(params.operationId);
          return ok({
            operation: existingOp!,
            txHash: plannedHash,
            confirmed: false,
            intent,
            abortedTurn: true,
            reason: rec.error.message,
          });
        }
        return rec;
      }
      const beg = params.turn.beginSubmit({ txHash: plannedHash });
      if (!beg.ok) {
        if (!params.turn.ensureAlive() || beg.error.code === ErrorCodes.UTXO_LOCKED) {
          const existingOp = await store.getOperation(params.operationId);
          return ok({
            operation: existingOp!,
            txHash: plannedHash,
            confirmed: false,
            intent,
            abortedTurn: true,
            reason: beg.error.message,
          });
        }
        return beg;
      }
    } else {
      const signedSaved = await store.updateOperationState(params.operationId, {
        paymentState: 'SIGNED',
        childIds: params.childIds,
        amount: params.amount,
        missionId: params.missionId,
        txHash: plannedHash,
        result: resultPatch({
          message: 'Signed transaction recorded before submission (AL-06).',
          intent,
        }),
      });
      if (!signedSaved.ok) return signedSaved;
      const submitSaved = await store.updateOperationState(params.operationId, {
        paymentState: 'SUBMITTED',
        txHash: plannedHash,
      });
      if (!submitSaved.ok) return submitSaved;
    }

    const recordSponsorFundingUsed = () => {
      if (params.sponsorFundingRefs?.length) {
        store.markSponsorInputsConsumed({
          network,
          sponsorAddress: params.sponsorAddress,
          refs: params.sponsorFundingRefs,
          operationId: params.operationId,
        });
      }
    };

    const settlement = await settle(signed);
    if (params.turn && !params.turn.ensureAlive()) {
      const existingOp = await store.getOperation(params.operationId);
      return ok({
        operation: existingOp!,
        txHash: plannedHash,
        confirmed: false,
        intent,
        abortedTurn: true,
        reason: 'Executor turn lost during submission',
      });
    }

    if (!settlement.ok) {
      // A transport error does not prove the node ignored the transaction. Ask the chain
      // about the hash we already know, and if it cannot answer, leave the operation UNKNOWN
      // with automatic retries blocked instead of declaring a failure that may be false.
      recordSponsorFundingUsed();
      const observed = await observeTxStatus(plannedHash);
      if (observed === 'CONFIRMED') {
        const recoveredTx = await readConfirmedTxResilient(chain, plannedHash, {
          maxRetries: 2,
          baseDelayMs: 50,
        });
        if (!params.deferConfirmUntilVerified) {
          const metadata = await ctx.reconcile({ ...params, txHash: plannedHash, confirmedTx: recoveredTx.confirmedTx });
          const applied = await finalizeRealMission(store, network, params.operationId, recoveredTx.confirmedTx, metadata);
          if (!applied.ok) return applied;
          return ok({ operation: applied.data, txHash: plannedHash,
            confirmed: applied.data.paymentState === 'CONFIRMED', confirmedTx: recoveredTx.confirmedTx, intent });
        }
        const recovered = await store.updateOperationState(params.operationId, {
          paymentState: params.deferConfirmUntilVerified ? 'SUBMITTED' : 'CONFIRMED',
          txHash: plannedHash,
          result: resultPatch({
            message: params.deferConfirmUntilVerified
              ? 'Submission answered with an error; transaction observed confirmed on chain, verifying settlement.'
              : 'Submission answered with an error but the transaction is confirmed on chain.',
            intent,
          }),
        });
        if (!recovered.ok) return recovered;
        return ok({
          operation: recovered.data,
          txHash: plannedHash,
          confirmed: true,
          confirmedTx: recoveredTx.confirmedTx,
          intent,
        });
      }
      const reason = `submission failed with ${settlement.error.code} after signing; the node may still have received it (observed: ${observed})`;
      const pending = await store.updateOperationState(params.operationId, {
        paymentState: 'UNKNOWN',
        txHash: plannedHash,
        error: {
          code: ErrorCodes.TX_STATUS_UNKNOWN,
          message: reason,
          retryable: false,
        },
        result: resultPatch({
          message: `Outcome not proven: ${reason}. Reconcile with POST /api/operations/${params.operationId}/reconcile; do not re-send.`,
          intent,
          reconciliation: {
            required: true,
            autoRetryBlocked: true,
            reason,
            observed: observed === 'UNKNOWN' ? 'NOT_OBSERVED' : observed,
            lastCheckedAt: new Date().toISOString(),
          },
        }),
      });
      if (!pending.ok) return pending;
      return ok({
        operation: pending.data,
        txHash: plannedHash,
        confirmed: false,
        intent,
      });
    }

    if (settlement.data.txHash !== plannedHash) {
      recordSponsorFundingUsed();
      const reason = `submitted txHash '${settlement.data.txHash}' does not match planned deterministic hash '${plannedHash}'`;
      const pending = await store.updateOperationState(params.operationId, {
        paymentState: 'UNKNOWN',
        txHash: plannedHash,
        error: {
          code: ErrorCodes.TX_STATUS_UNKNOWN,
          message: reason,
          retryable: false,
        },
        result: resultPatch({
          message: `Outcome not proven: ${reason}. Reconcile with POST /api/operations/${params.operationId}/reconcile; do not re-send.`,
          intent,
          reconciliation: {
            required: true,
            autoRetryBlocked: true,
            reason,
            observed: 'NOT_OBSERVED',
            lastCheckedAt: new Date().toISOString(),
          },
        }),
      });
      if (!pending.ok) return pending;
      return ok({
        operation: pending.data,
        txHash: plannedHash,
        confirmed: false,
        intent,
      });
    }

    recordSponsorFundingUsed();
    const confirmed = settlement.data.status === 'CONFIRMED';
    // A 404 from the indexer after polling is silence, not a verdict (AL-06): never REJECTED.
    const finalState: PaymentState = confirmed
      ? params.deferConfirmUntilVerified
        ? 'SUBMITTED'
        : 'CONFIRMED'
      : 'UNKNOWN';

    const reconciled = await ctx.reconcile({
      txHash: settlement.data.txHash,
      operationId: params.operationId,
      kind: params.kind,
      ...(params.details ? { details: params.details } : {}),
      ...(settlement.data.confirmedTx ? { confirmedTx: settlement.data.confirmedTx } : {}),
    });
    if (params.turn && !params.turn.ensureAlive()) {
      const existingOp = await store.getOperation(params.operationId);
      return ok({
        operation: existingOp!,
        txHash: settlement.data.txHash,
        confirmed: false,
        intent,
        abortedTurn: true,
        reason: 'Executor turn lost during metadata reconciliation',
      });
    }
    if (confirmed && !params.deferConfirmUntilVerified) {
      const tx = settlement.data.confirmedTx ?? null;
      const applied = await finalizeRealMission(store, network, params.operationId, tx, reconciled);
      if (!applied.ok) return applied;
      return ok({ operation: applied.data, txHash: plannedHash,
        confirmed: applied.data.paymentState === 'CONFIRMED', confirmedTx: tx, intent });
    }
    const updated = await store.updateOperationState(params.operationId, {
      paymentState: finalState,
      missionId: params.missionId,
      txHash: settlement.data.txHash,
      ...(reconciled.confirmedFeeLovelace
        ? {
            fee: reconciled.confirmedFeeLovelace,
            confirmedFeeLovelace: reconciled.confirmedFeeLovelace,
          }
        : {}),
      publicationState: reconciled.publicationState,
      ...(reconciled.metadataVerifiedAt ? { metadataVerifiedAt: reconciled.metadataVerifiedAt } : {}),
      // AL-16: persist what was actually published, so a later read of the record can be audited.
      ...(reconciled.publishedMetadata ? { publishedMetadata: reconciled.publishedMetadata } : {}),
      ...(params.amount ? { amount: params.amount } : {}),
      ...(params.childIds ? { childIds: params.childIds } : {}),
      rail: 'direct',
      ...(confirmed
        ? {}
        : {
            result: resultPatch({
              message: `Outcome not proven: ${settlement.data.reason ?? 'chain status unknown after submit'}. Reconcile with POST /api/operations/${params.operationId}/reconcile; do not re-send.`,
              intent,
              reconciliation: {
                required: true,
                autoRetryBlocked: true,
                reason: settlement.data.reason ?? 'chain status unknown after submit',
                observed: 'NOT_OBSERVED',
                lastCheckedAt: new Date().toISOString(),
              },
            }),
          }),
      ...(settlement.data.reason
        ? {
            error: {
              code: ErrorCodes.TX_SUBMIT_FAILED,
              message: settlement.data.reason,
              retryable: false,
            },
          }
        : {}),
    });
    if (!updated.ok) return updated;
    return ok({
      operation: updated.data,
      txHash: settlement.data.txHash,
      confirmed,
      confirmedTx: settlement.data.confirmedTx ?? null,
      intent,
    });
  };

  /** Idempotency + sponsor lock around a mission operation. */
  const withOperation = async (
    res: Response,
    params: {
      operationId: string;
      actorId: string;
      kind: OperationKind;
      missionId?: string;
      orgId: string;
      agentLabel?: string;
      details?: OperationDetails;
      payload: unknown;
      sponsorAddress: Address;
      onReplay: (op: Operation) => Promise<void>;
    },
    body: () => Promise<void>,
  ): Promise<void> => {
    const idem = await store.createOperationIdempotent(
      params.actorId,
      ctx.makeInitialOperation(
        params.operationId,
        params.kind,
        params.missionId,
        params.orgId,
        params.details,
        params.agentLabel,
      ),
      requestHash(params.payload),
    );
    if (!idem.ok) {
      send(res, idem);
      return;
    }
    if (!idem.data.created) {
      await params.onReplay(idem.data.operation);
      return;
    }
    const lock = store.acquireLock(`sponsor:${params.sponsorAddress}`, params.operationId, 'sponsor');
    if (!lock.ok) {
      await failOp(params.operationId, lock.error);
      send(res, lock);
      return;
    }
    if (params.missionId) {
      const utxoLock = store.acquireLock(`mission:${params.missionId}`, params.operationId, 'utxo');
      if (!utxoLock.ok) {
        store.releaseLocksForOperation(params.operationId);
        await failOp(params.operationId, utxoLock.error);
        send(res, utxoLock);
        return;
      }
    }
    try {
      await body();
    } finally {
      const op = await store.getOperation(params.operationId);
      if (!op?.txHash || !['UNKNOWN','SIGNED','SUBMITTED'].includes(op.paymentState)) {
        store.releaseLocksForOperation(params.operationId);
      }
    }
  };

  // ------------------------------------------------------------------ CreateRoot
  app.post('/api/missions/root', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = queryValue(req.query.orgId) ?? (req.header('x-org-id')?.trim() || undefined);
      const keys = await orgKeys(orgId);
      if (!keys.ok) {
        send(res, keys);
        return;
      }
      const { treasury, sponsor } = keys.data;
      const parsed = RootRequestSchema.safeParse({
        ...(typeof req.body === 'object' && req.body ? req.body : {}),
        ownerAddress: treasury.address,
      });
      if (!parsed.success) {
        send(res, errCode(ErrorCodes.VALIDATION_ERROR, zodMessage(parsed.error.issues)));
        return;
      }
      const payload = parsed.data;
      // AL-09: the publication policy is verified here, before the transaction is assembled
      // and before any key exists, so a forbidden request never reaches the builder.
      const publication = ctx.checkPublication(payload.details);
      if (!publication.ok) {
        send(res, publication);
        return;
      }
      // AL-09: NO key derivation before idempotency is consulted. Deriving here made every
      // replay of the same operationId allocate another HD mission key (orphan rows in
      // `agents`) even when the request could never produce a transaction. Derivation now
      // happens inside the idempotent body, so a replay returns the stored operation instead.

      const agentLabel = readAgentLabel(req);
      await withOperation(
        res,
        {
          operationId: payload.operationId,
          actorId: `client:${keys.data.orgId}`,
          kind: 'CREATE_ROOT',
          orgId: keys.data.orgId,
          ...(agentLabel ? { agentLabel } : {}),
          ...(payload.details ? { details: payload.details } : {}),
          payload,
          sponsorAddress: sponsor.address,
          onReplay: async (op) => {
            const mission = op.missionId ? await store.getMission(op.missionId) : null;
            send(res, ok({ operation: op, mission }));
          },
        },
        async () => {
          // Keys and mutable preconditions, now that this operationId is known to be new.
          const agent = payload.agentId
            ? hdAgent(store.getAgent(payload.agentId), keys.data.orgId, payload.agentId)
            : provisionPerMissionHdKey(keys.data.orgId);
          if (!agent.ok) {
            await failOp(payload.operationId, agent.error);
            send(res, agent);
            return;
          }
          if (payload.policy.recipients.includes(agent.data.address)) {
            const violation = errCode<never>(
              ErrorCodes.POLICY_VIOLATION,
              'The agent cannot be one of its own recipients',
            );
            if (!violation.ok) await failOp(payload.operationId, violation.error);
            send(res, violation);
            return;
          }

          let built: Awaited<ReturnType<typeof buildMeshCreateRootTx>>;
          try {
            const [ownerUtxos, sponsorUtxos, tip] = await Promise.all([
              chain.listAddressUtxos(treasury.address),
              chain.listAddressUtxos(sponsor.address),
              chain.chainTip(),
            ]);
            built = await buildMeshCreateRootTx({
              meshProvider,
              request: payload,
              ownerAddress: treasury.address,
              agentAddress: agent.data.address,
              sponsorAddress: sponsor.address,
              ownerUtxos,
              sponsorUtxos,
              currentSlot: tip.slot,
            });
          } catch (err) {
            built = classifyMeshBuildError(err);
          }
          if (!built.ok) {
            await failOp(payload.operationId, built.error);
            send(res, built);
            return;
          }
          const result = await signSubmitRecord({
            operationId: payload.operationId,
            kind: 'CREATE_ROOT',
            orgId: keys.data.orgId,
            txHex: built.data.txHex,
            signers: [treasury.signer, sponsor.signer],
            sponsorAddress: sponsor.address,
            missionId: built.data.missionId,
            missionNames: payload.name ? { [built.data.missionId]: payload.name } : undefined,
            amount: payload.amount,
            ...(payload.details ? { details: payload.details } : {}),
          });
          if (!result.ok) {
            send(res, result);
            return;
          }
          const mission = result.data.confirmed ? await store.getMission(built.data.missionId) : null;
          const issued =
            result.data.confirmed && mission
              ? issueMissionCredential({
                  req,
                  orgId: keys.data.orgId,
                  missionId: mission.id,
                  expiryMs: mission.policy.expiryMs,
                })
              : null;
          send(
            res,
            ok({
              operation: result.data.operation,
              mission,
              ...(issued ?? {}),
            }),
            201,
          );
        },
      );
    } catch (error) {
      next(error);
    }
  });

  // ------------------------------------------------------------------ Pay
  app.post('/api/missions/:id/pay', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = PayRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        send(res, errCode(ErrorCodes.VALIDATION_ERROR, zodMessage(parsed.error.issues)));
        return;
      }
      const payload = parsed.data;
      const live = await liveMission(String(req.params.id));
      if (!live.ok) {
        send(res, live);
        return;
      }
      const { mission, utxo, datum, orgId } = live.data;
      const keys = await orgKeys(orgId);
      if (!keys.ok) {
        send(res, keys);
        return;
      }
      if (keys.data.sponsor.address !== datum.sponsorAddress) {
        send(res, errCode(ErrorCodes.SPONSOR_MISMATCH, 'Mission sponsor is not the organization Sponsor'));
        return;
      }
      const agentFound = agentByPkh(datum.agentPkh);
      const agent = hdAgent(agentFound, orgId, agentFound?.agentId ?? datum.agentPkh);
      if (!agent.ok) {
        send(res, agent);
        return;
      }
      const principal = getPrincipal(res);
      if (principal.kind === 'mission' && principal.missionId !== mission.id) {
        send(res, errCode(ErrorCodes.FORBIDDEN, 'Mission token may only spend its own mission'));
        return;
      }
      if (principal.kind === 'agent' && principal.agentId !== agent.data.agentId) {
        send(res, errCode(ErrorCodes.FORBIDDEN, 'Mission is not assigned to this agent'));
        return;
      }
      const amount = BigInt(payload.amount);
      if (!datum.policy.recipients.includes(payload.recipient)) {
        send(res, errCode(ErrorCodes.RECIPIENT_NOT_ALLOWED, 'Recipient is not in the mission whitelist'));
        return;
      }
      if (amount > BigInt(datum.policy.maxPayment)) {
        send(res, errCode(ErrorCodes.MAX_PAYMENT_EXCEEDED, `Amount exceeds the per-payment cap ${datum.policy.maxPayment}`));
        return;
      }
      const minContinuation = computeMissionMinContinuation(utxo);
      if (BigInt(utxo.lovelace) - amount < minContinuation) {
        send(
          res,
          errCode(
            ErrorCodes.INSUFFICIENT_FUNDS,
            `Not enough spendable ADA left in the mission (remaining ${(BigInt(utxo.lovelace) - amount).toString()} lovelace < min-UTxO ${minContinuation.toString()} lovelace)`,
          ),
        );
        return;
      }
      if (Date.now() >= datum.policy.expiryMs) {
        send(res, errCode(ErrorCodes.MISSION_EXPIRED, 'Mission has expired'));
        return;
      }
      const publication = ctx.checkPublication(payload.details);
      if (!publication.ok) {
        send(res, publication);
        return;
      }

      const agentLabel = readAgentLabel(req);
      await withOperation(
        res,
        {
          operationId: payload.operationId,
          actorId: agent.data.agentId,
          kind: 'PAY',
          missionId: mission.id,
          orgId,
          ...(agentLabel ? { agentLabel } : {}),
          ...(payload.details ? { details: payload.details } : {}),
          payload: { missionId: mission.id, ...payload },
          sponsorAddress: keys.data.sponsor.address,
          onReplay: async (op) => send(res, ok(op)),
        },
        async () => {
          let built: Awaited<ReturnType<typeof buildMeshPayTx>>;
          try {
            const [sponsorUtxos, tip] = await Promise.all([
              chain.listAddressUtxos(keys.data.sponsor.address),
              chain.chainTip(),
            ]);
            built = await buildMeshPayTx({
              meshProvider,
              request: payload,
              mission: { ...mission, utxo: utxo.ref, reserved: utxo.lovelace },
              missionDatum: datum,
              missionUtxo: utxo,
              sponsorAddress: keys.data.sponsor.address,
              sponsorUtxos,
              currentSlot: tip.slot,
            });
          } catch (err) {
            built = classifyMeshBuildError(err);
          }
          if (!built.ok) {
            await failOp(payload.operationId, built.error);
            send(res, built);
            return;
          }
          const result = await signSubmitRecord({
            operationId: payload.operationId,
            kind: 'PAY',
            orgId,
            txHex: built.data.txHex,
            signers: [agentSigner(agent.data), keys.data.sponsor.signer],
            sponsorAddress: keys.data.sponsor.address,
            missionId: mission.id,
            amount: payload.amount,
            recipient: payload.recipient,
            ...(payload.details ? { details: payload.details } : {}),
          });
          if (!result.ok) {
            send(res, result);
            return;
          }
          send(res, ok(result.data.operation));
        },
      );
    } catch (error) {
      next(error);
    }
  });

  // ------------------------------------------------------------------ Delegate
  app.post('/api/missions/:id/delegate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = DelegateRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        send(res, errCode(ErrorCodes.VALIDATION_ERROR, zodMessage(parsed.error.issues)));
        return;
      }
      const payload = parsed.data;
      const live = await liveMission(String(req.params.id));
      if (!live.ok) {
        send(res, live);
        return;
      }
      const { mission, utxo, datum, orgId } = live.data;
      const keys = await orgKeys(orgId);
      if (!keys.ok) {
        send(res, keys);
        return;
      }
      if (keys.data.sponsor.address !== datum.sponsorAddress) {
        send(res, errCode(ErrorCodes.SPONSOR_MISMATCH, 'Mission sponsor is not the organization Sponsor'));
        return;
      }
      const parentFound = agentByPkh(datum.agentPkh);
      const parent = hdAgent(parentFound, orgId, parentFound?.agentId ?? datum.agentPkh);
      if (!parent.ok) {
        send(res, parent);
        return;
      }
      const principal = getPrincipal(res);
      if (principal.kind === 'mission' && principal.missionId !== mission.id) {
        send(res, errCode(ErrorCodes.FORBIDDEN, 'Mission token may only delegate its own mission'));
        return;
      }
      if (principal.kind === 'agent' && principal.agentId !== parent.data.agentId) {
        send(res, errCode(ErrorCodes.FORBIDDEN, 'Mission is not assigned to this agent'));
        return;
      }
      // AL-16/AL-17: one single publication policy, verified before the transaction is built.
      // Delegate used to skip this check entirely, so a delegation could carry public CIP-20
      // metadata while the policy forbade it and the operation stayed NOT_REQUESTED.
      const publication = ctx.checkPublication(payload.details);
      if (!publication.ok) {
        send(res, publication);
        return;
      }

      // AL-09: child keys are derived inside the idempotent body (see CreateRoot), never here.
      const agentLabel = readAgentLabel(req);
      await withOperation(
        res,
        {
          operationId: payload.operationId,
          actorId: parent.data.agentId,
          kind: 'DELEGATE',
          missionId: mission.id,
          orgId,
          ...(agentLabel ? { agentLabel } : {}),
          // AL-16: the same frozen `details` object reaches the operation record, the builder
          // and the reconciliation, so what was published and what was registered agree.
          ...(payload.details ? { details: payload.details } : {}),
          payload: { missionId: mission.id, ...payload },
          sponsorAddress: keys.data.sponsor.address,
          onReplay: async (op) => {
            const cached = getDelegateReplay(op.operationId);
            send(res, ok(cached ? { ...op, childMissions: cached } : op));
          },
        },
        async () => {
          const childAgentPkhs: Record<string, string> = {};
          for (let i = 0; i < payload.children.length; i += 1) {
            const child = payload.children[i]!;
            const childAgent = child.agentId
              ? hdAgent(store.getAgent(child.agentId), orgId, child.agentId)
              : provisionPerMissionHdKey(orgId);
            if (!childAgent.ok) {
              await failOp(payload.operationId, childAgent.error);
              send(res, childAgent);
              return;
            }
            if (child.policy.recipients.includes(childAgent.data.address)) {
              const violation = errCode<never>(
                ErrorCodes.POLICY_VIOLATION,
                `Mission agent '${child.agentId ?? `#${i + 1}`}' cannot be its own recipient`,
              );
              if (!violation.ok) await failOp(payload.operationId, violation.error);
              send(res, violation);
              return;
            }
            if (child.agentId) {
              childAgentPkhs[child.agentId] = childAgent.data.keyHash;
            }
            childAgentPkhs[`__idx:${i}`] = childAgent.data.keyHash;
          }

          let built: Awaited<ReturnType<typeof buildMeshDelegateTx>>;
          try {
            const [sponsorUtxos, tip] = await Promise.all([
              chain.listAddressUtxos(keys.data.sponsor.address),
              chain.chainTip(),
            ]);
            built = await buildMeshDelegateTx({
              meshProvider,
              request: payload,
              parentMission: { ...mission, utxo: utxo.ref, reserved: utxo.lovelace },
              parentDatum: datum,
              parentUtxo: utxo,
              childAgentPkhs,
              sponsorAddress: keys.data.sponsor.address,
              sponsorUtxos,
              currentSlot: tip.slot,
            });
          } catch (err) {
            built = classifyMeshBuildError(err);
          }
          if (!built.ok) {
            await failOp(payload.operationId, built.error);
            send(res, built);
            return;
          }
          const result = await signSubmitRecord({
            operationId: payload.operationId,
            kind: 'DELEGATE',
            orgId,
            txHex: built.data.txHex,
            signers: [agentSigner(parent.data), keys.data.sponsor.signer],
            sponsorAddress: keys.data.sponsor.address,
            missionId: mission.id,
            childIds: built.data.childIds,
            missionNames: Object.fromEntries((built.data.childIds ?? []).flatMap(
              (id, i) => payload.children[i]?.name ? [[id, payload.children[i]!.name!]] : [])),
            // AL-16: the same `details` the policy approved and the builder used, so the
            // record and the reconciliation describe the metadata the transaction carries.
            ...(payload.details ? { details: payload.details } : {}),
          });
          if (!result.ok) {
            send(res, result);
            return;
          }
          const childIds = built.data.childIds ?? [];
          const childMissions =
            result.data.confirmed && childIds.length > 0
              ? childIds.map((cid, idx) => {
                  const childReq = payload.children[idx]!;
                  const issued = issueMissionCredential({
                    req,
                    orgId,
                    missionId: cid,
                    expiryMs: childReq.policy.expiryMs,
                  });
                  return {
                    missionId: cid,
                    ...(childReq.name ? { name: childReq.name } : {}),
                    ...issued,
                  };
                })
              : undefined;
          if (childMissions && childMissions.length > 0) {
            setDelegateReplay(payload.operationId, childMissions);
          }
          send(
            res,
            ok({
              ...result.data.operation,
              ...(childMissions ? { childMissions } : {}),
            }),
          );
        },
      );
    } catch (error) {
      next(error);
    }
  });

  // ------------------------------------------------------------------ Close
  const outRefKey = (ref: OutRef): string => `${ref.txHash}#${ref.outputIndex}`;

  const realCloseRunner: CascadeNodeRunner = async ({
    cascade,
    freshMission,
    missionUtxo,
    nodeOperationId,
    excludedSponsorKeys,
    turn,
  }) => {
    const keys = await orgKeys(cascade.orgId);
    if (!keys.ok) {
      return { outcome: 'FAILED', error: keys.error };
    }
    if (freshMission.ownerPkh !== keys.data.treasury.keyHash) {
      return {
        outcome: 'FAILED',
        error: createApiError(
          ErrorCodes.FORBIDDEN,
          `Mission '${freshMission.id}' owner is not the organization's Treasury`,
        ),
      };
    }
    if (keys.data.sponsor.address !== freshMission.sponsorAddress) {
      return {
        outcome: 'FAILED',
        error: createApiError(
          ErrorCodes.SPONSOR_MISMATCH,
          `Mission '${freshMission.id}' sponsor is not the organization Sponsor`,
        ),
      };
    }
    if (!missionUtxo.inlineDatumCbor) {
      return {
        outcome: 'FAILED',
        error: createApiError(
          ErrorCodes.MISSION_NOT_FOUND,
          `UTxO '${missionUtxo.ref.txHash}#${missionUtxo.ref.outputIndex}' is missing inline datum`,
        ),
      };
    }

    let nodeDatum: MissionDatum;
    try {
      nodeDatum = decodeOnChainMissionDatum(missionUtxo.inlineDatumCbor);
    } catch (err) {
      return {
        outcome: 'FAILED',
        error: createApiError(
          ErrorCodes.VALIDATION_ERROR,
          err instanceof Error ? err.message : 'Failed to decode mission datum',
        ),
      };
    }
    if (nodeDatum.ownerPkh !== keys.data.treasury.keyHash) {
      return {
        outcome: 'FAILED',
        error: createApiError(
          ErrorCodes.FORBIDDEN,
          `Mission '${freshMission.id}' owner is not the organization's Treasury`,
        ),
      };
    }
    if (nodeDatum.sponsorAddress !== keys.data.sponsor.address) {
      return {
        outcome: 'FAILED',
        error: createApiError(
          ErrorCodes.SPONSOR_MISMATCH,
          `Mission '${freshMission.id}' sponsor is not the organization Sponsor`,
        ),
      };
    }

    let sponsorUtxos: ChainUtxo[];
    try {
      sponsorUtxos = await chain.listAddressUtxos(keys.data.sponsor.address);
    } catch (err) {
      if (!turn.ensureAlive()) {
        return { outcome: 'ABORTED_TURN', reason: 'Executor turn lost while reading sponsor UTxOs' };
      }
      const classified = classifyMeshBuildError(err);
      if (classified.error.retryable) {
        return {
          outcome: 'WAITING_INPUTS',
          reason: classified.error.message,
          delayMs: 1_500,
        };
      }
      return { outcome: 'FAILED', error: classified.error };
    }

    if (!turn.ensureAlive()) {
      return { outcome: 'ABORTED_TURN', reason: 'Executor turn lost before transaction build' };
    }

    const isTarget = freshMission.id === cascade.targetMissionId;
    let built: Awaited<ReturnType<typeof buildMeshCloseTx>>;
    try {
      built = await buildMeshCloseTx({
        meshProvider,
        mission: {
          ...freshMission,
          utxo: missionUtxo.ref,
          reserved: missionUtxo.lovelace,
        },
        missionDatum: nodeDatum,
        missionUtxo,
        sponsorAddress: keys.data.sponsor.address,
        sponsorUtxos,
        excludedSponsorInputs: excludedSponsorKeys,
        operationId: nodeOperationId,
        ...(isTarget &&
        cascade.details?.publishOnChain === true &&
        cascade.details.publicDescription
          ? {
              publishOnChain: true,
              publicDescription: cascade.details.publicDescription,
              extraDetails: cascade.details,
            }
          : {}),
      });
    } catch (err) {
      built = classifyMeshBuildError(err);
    }

    if (!turn.ensureAlive()) {
      return { outcome: 'ABORTED_TURN', reason: 'Executor turn lost after transaction build' };
    }

    if (!built.ok) {
      if ('failureKind' in built && built.failureKind === 'MISSING_INPUT') {
        const missing = built.missingInputs ?? [];
        const missionRefKey = outRefKey(missionUtxo.ref);
        const sponsorRefSet = new Map(sponsorUtxos.map((u) => [outRefKey(u.ref), u.ref]));
        const sponsorMissing: OutRef[] = [];
        let missionMissing = false;
        for (const ref of missing) {
          const key = outRefKey(ref);
          if (key === missionRefKey) {
            missionMissing = true;
          } else if (sponsorRefSet.has(key)) {
            sponsorMissing.push(ref);
          }
        }
        if (sponsorMissing.length > 0 && !missionMissing) {
          return {
            outcome: 'WAITING_INPUTS',
            reason: built.error.message,
            delayMs: 1_500,
            consumedSponsorRefs: sponsorMissing,
          };
        }
        return {
          outcome: 'WAITING_INPUTS',
          reason: built.error.message,
          delayMs: 2_000,
        };
      }
      if (built.error.retryable) {
        return {
          outcome: 'WAITING_INPUTS',
          reason: built.error.message,
          delayMs: 1_500,
        };
      }
      return { outcome: 'FAILED', error: built.error };
    }

    const result = await signSubmitRecord({
      operationId: nodeOperationId,
      kind: 'CLOSE',
      orgId: cascade.orgId,
      txHex: built.data.txHex,
      signers: [keys.data.treasury.signer, keys.data.sponsor.signer],
      sponsorAddress: keys.data.sponsor.address,
      missionId: freshMission.id,
      amount: missionUtxo.lovelace,
      // ADR-003 §2.3: destination is always the datum owner_return_address from the live UTxO.
      recipient: nodeDatum.ownerReturnAddress,
      ...(isTarget && cascade.details ? { details: cascade.details } : {}),
      deferConfirmUntilVerified: true,
      ...(built.data.sponsorFundingRefs ? { sponsorFundingRefs: built.data.sponsorFundingRefs } : {}),
      turn,
    });

    if (!result.ok) {
      return { outcome: 'FAILED', error: result.error };
    }
    if (result.data.abortedTurn) {
      return {
        outcome: 'ABORTED_TURN',
        reason: result.data.reason ?? 'Executor turn lost during sign/submit',
      };
    }

    return {
      outcome: 'SUBMITTED',
      txHash: result.data.txHash,
      confirmed: result.data.confirmed,
      ...(result.data.confirmedTx ? { confirmedTx: result.data.confirmedTx } : {}),
      ...(result.data.operation.fee ? { feeLovelace: result.data.operation.fee } : {}),
      ...(built.data.sponsorFundingRefs ? { sponsorFundingRefs: built.data.sponsorFundingRefs } : {}),
      ...(result.data.intent ? { intent: result.data.intent } : {}),
      ...(result.data.operation.error?.message ? { reason: result.data.operation.error.message } : {}),
    };
  };

  ctx.cascadeCoordinator?.registerRunner('sponsored', realCloseRunner);

  app.post('/api/missions/:id/close', async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!ctx.cascadeCoordinator) {
        send(res, errCode(ErrorCodes.INTERNAL_ERROR, 'Close cascade coordinator is not configured'));
        return;
      }
      const parsed = CloseRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        send(res, errCode(ErrorCodes.VALIDATION_ERROR, zodMessage(parsed.error.issues)));
        return;
      }
      const payload = parsed.data;
      if (payload.mode && payload.mode !== 'sponsored') {
        send(res, errCode(ErrorCodes.VALIDATION_ERROR, 'Only sponsored Close is supported (ADR-001)'));
        return;
      }
      const missionId = String(req.params.id);
      const mission = await store.getMission(missionId);
      if (!mission) {
        send(res, errCode(ErrorCodes.MISSION_NOT_FOUND, `Mission '${missionId}' not found`));
        return;
      }
      const orgId = store.findOrgIdForMission(network, mission.ownerReturnAddress, mission.sponsorAddress);
      if (!orgId) {
        send(res, errCode(ErrorCodes.ORG_NOT_FOUND, `No organization owns mission '${missionId}'`));
        return;
      }
      const keys = await orgKeys(orgId);
      if (!keys.ok) {
        send(res, keys);
        return;
      }
      if (mission.ownerPkh !== keys.data.treasury.keyHash) {
        send(res, errCode(ErrorCodes.FORBIDDEN, "Mission owner is not the organization's Treasury"));
        return;
      }
      if (keys.data.sponsor.address !== mission.sponsorAddress) {
        send(res, errCode(ErrorCodes.SPONSOR_MISMATCH, 'Mission sponsor is not the organization Sponsor'));
        return;
      }
      const publication = ctx.checkPublication(payload.details);
      if (!publication.ok) {
        send(res, publication);
        return;
      }

      const actorId = `client:${orgId}`;
      const reqHash = requestHash({ missionId: mission.id, ...payload });
      const existingOp = await store.getOperation(payload.operationId);
      if (existingOp && existingOp.paymentState === 'CONFIRMED') {
        if (existingOp.orgId && existingOp.orgId !== orgId) {
          send(
            res,
            errCode(
              ErrorCodes.FORBIDDEN,
              `Operation "${payload.operationId}" belongs to another organization.`,
            ),
          );
          return;
        }
        const idem = await store.createOperationIdempotent(actorId, existingOp, reqHash);
        if (!idem.ok) {
          send(res, idem);
          return;
        }
        send(res, ok(existingOp));
        return;
      }

      if (mission.status === 'CLOSED') {
        send(
          res,
          errCode(ErrorCodes.MISSION_NOT_ACTIVE, `Mission '${missionId}' is CLOSED`),
        );
        return;
      }

      const branch = await resolveAndValidateCascadeBranch({
        store,
        target: mission,
        orgId,
        closeMode: 'sponsored',
        resolveOrgForMission: (m) =>
          store.findOrgIdForMission(network, m.ownerReturnAddress, m.sponsorAddress) ?? undefined,
      });
      if (!branch.ok) {
        send(res, branch);
        return;
      }

      const asyncMode = payload.async === true || queryValue(req.query.async) === '1';
      const submitted = await ctx.cascadeCoordinator.submitClosePlan({
        operationId: payload.operationId,
        orgId,
        actorId,
        target: mission,
        orderedNodes: branch.data.orderedNodes,
        closeMode: 'sponsored',
        sponsorAddress: keys.data.sponsor.address,
        ...(payload.details ? { details: payload.details } : {}),
        requestHash: reqHash,
        asyncMode,
      });
      if (!submitted.ok) {
        send(res, submitted);
        return;
      }

      if (asyncMode && submitted.data.operation.paymentState !== 'CONFIRMED') {
        res.status(202).json(ok(submitted.data.operation));
        return;
      }
      send(res, ok(submitted.data.operation));
    } catch (error) {
      next(error);
    }
  });

  // ------------------------------------------------------------------ Distributor & top-ups
  app.get('/api/admin/distributor', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const distributor = keyring.distributor();
      const utxos = await chain.listAddressUtxos(distributor.address);
      send(
        res,
        ok({
          address: distributor.address,
          derivationPath: distributor.derivationPath,
          rootRef: distributor.rootRef,
          confirmedLovelace: utxos.reduce((acc, u) => acc + BigInt(u.lovelace), 0n).toString(),
          utxoCount: utxos.length,
          sponsorShareBps: Number(ctx.runtimeSetting('topup_sponsor_share_bps', '1000')),
          network,
        }),
      );
    } catch (error) {
      next(error);
    }
  });

  /** Inventory of every real wallet (Agent-Leash's and clients'), with on-chain balances. No seeds. */
  app.get('/api/admin/wallets', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const wallets = store.listCustodyWallets(network);
      const withBalances = await Promise.all(
        wallets.map(async (w) => {
          try {
            const utxos = await chain.listAddressUtxos(w.address);
            return {
              ...w,
              confirmedLovelace: utxos.reduce((acc, u) => acc + BigInt(u.lovelace), 0n).toString(),
              utxoCount: utxos.length,
            };
          } catch {
            return { ...w, confirmedLovelace: null, utxoCount: null };
          }
        }),
      );
      send(res, ok({ network, wallets: withBalances, observedAt: new Date().toISOString() }));
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/admin/house-wallets/transactions', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const distributor = keyring.distributor();
      const recorded = store
        .listCustodyWallets(network)
        .filter((w) => w.holder === 'agent-leash')
        .map((w) => ({ role: w.role, address: w.address, walletRef: w.walletRef }));
      const houseWallets = recorded.some((w) => w.address === distributor.address)
        ? recorded
        : [{ role: 'distributor', address: distributor.address, walletRef: 'distributor' }, ...recorded];
      const addressFilter = typeof req.query.address === 'string' && req.query.address.trim()
        ? req.query.address.trim()
        : undefined;
      const payload = await buildHouseWalletTransactions({
        store,
        chain,
        network,
        houseWallets,
        addressFilter,
      });
      send(res, ok(payload));
    } catch (error) {
      next(error);
    }
  });

  // Only the invocation that durably recorded a fresh hash may submit. A replay is read-only.
  const transferReceipt = async (hash: string, signed?: string): Promise<ConfirmedTx | null> => {
    try {
      let tx: ConfirmedTx | null = null;
      if (signed) {
        const result = await settle(signed);
        if (result.ok && result.data.txHash !== hash) return null;
        if (result.ok && result.data.status === 'CONFIRMED') tx = result.data.confirmedTx ?? null;
      }
      if (!tx && await observeTxStatus(hash) === 'CONFIRMED') {
        tx = (await readConfirmedTxResilient(chain, hash, { maxRetries: 1, baseDelayMs: 100 })).confirmedTx;
      }
      return tx && tx.txHash === hash && tx.network === network && tx.validContract !== false &&
        tx.outputsComplete !== false && tx.outputs.length > 0 && tx.fee && BigInt(tx.fee) > 0n ? tx : null;
    } catch {
      return null;
    }
  };

  app.post('/api/admin/test-topups', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = TopUpRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        send(res, errCode(ErrorCodes.VALIDATION_ERROR, zodMessage(parsed.error.issues)));
        return;
      }
      const split = resolveTopUpSplit(
        parsed.data,
        Number(ctx.runtimeSetting('topup_sponsor_share_bps', '1000')),
      );
      const payload = { ...parsed.data, ...split };
      const keys = await orgKeys(payload.orgId);
      if (!keys.ok) {
        send(res, keys);
        return;
      }
      const treasuryAmount = BigInt(split.treasuryLovelace);
      const sponsorAmount = BigInt(split.sponsorLovelace);
      const minOutput = 1_000_000n;
      if ((treasuryAmount > 0n && treasuryAmount < minOutput) || (sponsorAmount > 0n && sponsorAmount < minOutput)) {
        send(res, errCode(ErrorCodes.INVALID_AMOUNT, 'Each funded wallet must receive at least 1 tADA'));
        return;
      }

      // Sponsor needs two UTxOs (fee funding + >= 5 ADA collateral): split its share when possible.
      const outputs: Array<{ address: Address; lovelace: Lovelace }> = [];
      if (treasuryAmount > 0n) outputs.push({ address: keys.data.treasury.address, lovelace: treasuryAmount.toString() });
      if (sponsorAmount >= SPONSOR_COLLATERAL_OUTPUT + 3_000_000n) {
        outputs.push({ address: keys.data.sponsor.address, lovelace: SPONSOR_COLLATERAL_OUTPUT.toString() });
        outputs.push({
          address: keys.data.sponsor.address,
          lovelace: (sponsorAmount - SPONSOR_COLLATERAL_OUTPUT).toString(),
        });
      } else if (sponsorAmount > 0n) {
        outputs.push({ address: keys.data.sponsor.address, lovelace: sponsorAmount.toString() });
      }

      const distributor = keyring.distributor();
      const total = treasuryAmount + sponsorAmount;
      const usdCentsPerAda = BigInt(ctx.runtimeSetting('topup_sim_usd_cents_per_ada', '50'));
      const markupBps = BigInt(ctx.runtimeSetting('topup_markup_bps', '2000'));
      const baseUsdCents = (total * usdCentsPerAda) / 1_000_000n;
      const commercial = {
        treasuryLovelace: split.treasuryLovelace,
        sponsorLovelace: split.sponsorLovelace,
        simulatedUsdCents: Number(baseUsdCents),
        simulatedMarkupCents: Number((baseUsdCents * markupBps) / 10_000n),
      };

      const idem = await store.createTopUpIdempotent({
        topupId: payload.topupId,
        orgId: payload.orgId,
        network,
        actorId: 'admin',
        requestHash: requestHash(payload),
        sponsorAddress: keys.data.sponsor.address,
        fromAddress: distributor.address,
        amount: total.toString(),
      });
      if (!idem.ok) {
        send(res, idem);
        return;
      }
      const answer = async (hash: string, signed?: string) => {
        const receipt = await transferReceipt(hash, signed);
        const updated = await store.updateTopUpState(payload.topupId, {
          state: receipt ? 'CONFIRMED' : 'UNKNOWN', txHash: hash, fee: receipt?.fee,
        });
        if (!updated.ok) return send(res, updated);
        send(res, ok({ ...updated.data, ...commercial, status: updated.data.state }));
      };
      if (!idem.data.created) {
        const existing = idem.data.topup;
        if (existing.txHash && ['SUBMITTED', 'UNKNOWN', 'SIGNED'].includes(existing.state)) {
          await answer(existing.txHash);
        } else {
          send(res, ok({ ...existing, ...commercial, status: existing.state }));
        }
        return;
      }

      const failTopUp = async (error: ApiError) => {
        await store.updateTopUpState(payload.topupId, { state: 'FAILED', error });
        send(res, { ok: false, error });
      };

      let signed: string;
      try {
        const distributorUtxos = await chain.listAddressUtxos(distributor.address);
        const built = await buildMeshTransferTx({
          meshProvider, fromAddress: distributor.address, fromUtxos: distributorUtxos, outputs,
          messageLines: ['Agent-Leash', `topup:${payload.topupId}`, `org:${payload.orgId}`],
        });
        if (!built.ok) return await failTopUp(built.error);
        signed = keyring.signTx(built.data, [{ root: 'distributor', accountIndex: 0 }]);
      } catch {
        return await failTopUp({ code: ErrorCodes.TX_SIGN_FAILED, message: 'Top-up preparation failed before submission', retryable: false });
      }
      const hash = deterministicTxHash(signed);
      if (!hash) return await failTopUp({ code: ErrorCodes.TX_SIGN_FAILED, message: 'Cannot identify signed top-up', retryable: false });
      const recorded = await store.updateTopUpState(payload.topupId, { state: 'SUBMITTED', txHash: hash });
      if (!recorded.ok) return send(res, recorded);
      await answer(hash, signed);
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/client/wallets/consolidate', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = queryValue(req.query.orgId) ?? (req.header('x-org-id')?.trim() || undefined);
      const keys = await orgKeys(orgId);
      if (!keys.ok) {
        send(res, keys);
        return;
      }
      const { treasury, sponsor } = keys.data;
      const bodyMaxInputs =
        typeof req.body === 'object' && req.body && typeof (req.body as Record<string, unknown>).maxInputs === 'number'
          ? ((req.body as Record<string, unknown>).maxInputs as number)
          : undefined;

      const requestedId = typeof req.body?.operationId === 'string' ? req.body.operationId.trim() : '';
      type Entry = { operation_id: string; tx_hash: string; input_count: number; total: string; state: string; fee?: string };
      const lookup = (id: string) => store.db.prepare(`
        SELECT * FROM treasury_consolidations WHERE network=? AND org_id=?
        AND (operation_id=? OR state='UNKNOWN') ORDER BY operation_id=? DESC LIMIT 1
      `).get(network, keys.data.orgId, id, id) as Entry | undefined;
      const respond = async (entry: Entry, signed?: string) => {
        const receipt = entry.state === 'CONFIRMED' ? null : await transferReceipt(entry.tx_hash, signed);
        if (receipt) {
          await store.recordFee({
            orgId: keys.data.orgId, network, txHash: entry.tx_hash, costType: 'NETWORK_FEE',
            amount: receipt.fee, operationId: entry.operation_id, sponsorAddress: sponsor.address,
          });
          store.db.prepare("UPDATE treasury_consolidations SET state='CONFIRMED',fee=? WHERE network=? AND org_id=? AND operation_id=?")
            .run(receipt.fee, network, keys.data.orgId, entry.operation_id);
        }
        const confirmed = entry.state === 'CONFIRMED' || Boolean(receipt);
        send(res, ok({ operationId: entry.operation_id, consolidated: confirmed,
          status: confirmed ? 'CONFIRMED' : 'UNKNOWN', orgId: keys.data.orgId,
          treasuryAddress: treasury.address, inputUtxoCount: entry.input_count,
          totalLovelace: entry.total, txHash: entry.tx_hash, fee: receipt?.fee ?? entry.fee ?? undefined }));
      };
      const previous = lookup(requestedId);
      if (previous) return await respond(previous);

      const [treasuryUtxos, sponsorUtxos] = await Promise.all([
        chain.listAddressUtxos(treasury.address),
        chain.listAddressUtxos(sponsor.address),
      ]);
      const adaOnly = treasuryUtxos.filter((u) => Object.keys(u.assets).length === 0);
      if (adaOnly.length <= 1) {
        const totalLovelace = adaOnly.reduce((acc, u) => acc + BigInt(u.lovelace), 0n).toString();
        send(
          res,
          ok({
            consolidated: false,
            orgId: keys.data.orgId,
            treasuryAddress: treasury.address,
            inputUtxoCount: adaOnly.length,
            totalLovelace,
            message: 'Treasury already has at most 1 ADA-only UTxO; no consolidation needed',
          }),
        );
        return;
      }

      const built = await buildMeshConsolidateTreasuryTx({
        meshProvider,
        treasuryAddress: treasury.address,
        treasuryUtxos: adaOnly,
        sponsorAddress: sponsor.address,
        sponsorUtxos,
        ...(bodyMaxInputs !== undefined ? { maxInputs: bodyMaxInputs } : {}),
      });
      if (!built.ok) {
        send(res, built);
        return;
      }

      const signed = keyring.signTx(built.data.txHex, [treasury.signer, sponsor.signer]);
      const hash = deterministicTxHash(signed);
      if (!hash) return send(res, errCode(ErrorCodes.TX_SIGN_FAILED, 'Cannot identify signed consolidation'));
      const id = requestedId || 'consolidate:' + hash;
      const inserted = store.db.prepare(`
        INSERT OR IGNORE INTO treasury_consolidations
        (network,org_id,operation_id,tx_hash,input_count,total,state) VALUES (?,?,?,?,?,?,'UNKNOWN')
      `).run(network, keys.data.orgId, id, hash, built.data.inputUtxoCount, built.data.totalLovelace);
      const entry = lookup(id);
      if (!entry) return send(res, errCode(ErrorCodes.UTXO_LOCKED, 'Another consolidation is being reconciled'));
      await respond(entry, inserted.changes ? signed : undefined);
    } catch (error) {
      next(error);
    }
  });

  // Any other chain-writing route of the simulated engine is closed on a real network.
  app.post('/api/missions/:id/purchase', (_req: Request, res: Response) => {
    send(res, errCode(ErrorCodes.X402_DISABLED, `x402 purchase is not available on ${network} yet`));
  });
  app.post('/api/client/wallets/link', (_req: Request, res: Response) => {
    send(
      res,
      errCode(ErrorCodes.FORBIDDEN, 'Linking external wallets is disabled in the custodial model (ADR-001)'),
    );
  });
}
