/**
 * Durable, resumable cascading-close coordinator (AL-10 / ADR-003 §2.2–§2.4).
 *
 * Drives branch closes from leaves up to the requested target mission using persistent
 * SQLite state (`close_cascades`, `close_cascade_nodes`, `close_cascade_links`,
 * `sponsor_consumed_inputs`), executor turn leases, atomic `finalizeCloseNode` writes,
 * and automatic background recovery across transient indexer delays or restarts.
 */

import { randomUUID } from 'node:crypto';
import {
  reconcileOperation,
  readConfirmedTxResilient,
  type Cip20Metadata,
} from '../chain/index.js';
import {
  ErrorCodes,
  createApiError,
  errCode,
  ok,
  type Address,
  type ApiError,
  type CascadeProgress,
  type ChainPort,
  type ChainUtxo,
  type CloseMode,
  type ConfirmedTx,
  type Lovelace,
  type MissionView,
  type Network,
  type OperationDetails,
  type OperationIntent,
  type OperationKind,
  type OutRef,
  type PublicationState,
  type Result,
} from '../shared/index.js';
import type {
  CloseCascadeNodeRecord,
  CloseCascadeRecord,
  SqliteMissionStore,
  StoredOperation,
} from '../storage/index.js';
import {
  findBranchInFlightSpend,
  findPendingCloseOperation,
  hasPendingChildInBranch,
  inspectOutputState,
  isPreSignPendingClose,
  verifyCloseSettled,
} from './close-cascade.js';

export type NodeCloseExecutionOutcome =
  | {
      outcome: 'ABORTED_TURN';
      reason: string;
    }
  | {
      outcome: 'WAITING_INPUTS';
      reason: string;
      delayMs?: number;
      consumedSponsorRefs?: OutRef[];
    }
  | {
      outcome: 'FAILED';
      error: ApiError;
    }
  | {
      outcome: 'SUBMITTED';
      txHash: string;
      confirmed: boolean;
      confirmedTx?: ConfirmedTx | null;
      feeLovelace?: Lovelace;
      sponsorFundingRefs?: OutRef[];
      intent?: OperationIntent;
      reason?: string;
    };

export interface CascadeTurnHandle {
  /** Renew and confirm this executor still holds the non-expired turn lease. */
  ensureAlive: () => boolean;
  /** Persist SIGNED intention and deterministic txHash before transmission. */
  recordSigned: (params: { txHash: string; intent: OperationIntent }) => Result<void>;
  /** Exclusive conditional transition SIGNED -> SUBMITTING immediately before network submit. */
  beginSubmit: (params: { txHash: string }) => Result<void>;
}

export interface CascadeNodeRunnerContext {
  cascade: CloseCascadeRecord;
  node: CloseCascadeNodeRecord;
  freshMission: MissionView;
  missionUtxo: ChainUtxo;
  nodeOperationId: string;
  excludedSponsorKeys: ReadonlySet<string>;
  turn: CascadeTurnHandle;
}

export type CascadeNodeRunner = (
  ctx: CascadeNodeRunnerContext,
) => Promise<NodeCloseExecutionOutcome>;

export type ReconcileMetadataFn = (params: {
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

export interface CascadeCoordinatorOptions {
  store: SqliteMissionStore;
  chain: ChainPort;
  network: Network;
  policyId: string;
  reconcileMetadata: ReconcileMetadataFn;
  makeInitialOperation: (
    operationId: string,
    kind: OperationKind,
    missionId?: string,
    orgId?: string,
    details?: OperationDetails,
    agentLabel?: string,
  ) => StoredOperation;
  hashPayload: (payload: unknown) => string;
  /** Interval for the background recovery loop when `start()` is active (default 1500 ms). */
  pollIntervalMs?: number;
  /** Executor turn lease duration in ms (default 60_000 ms). */
  turnLeaseMs?: number;
  /** Readback retry settings inside automatic reconciliation. */
  readbackRetries?: number;
  readbackDelayMs?: number;
}

const BACKOFF_SCHEDULE_MS = [1_500, 3_000, 6_000, 12_000, 25_000, 60_000];

function backoffWithJitterMs(attemptCount: number, floorMs = 0): number {
  const idx = Math.min(Math.max(0, attemptCount), BACKOFF_SCHEDULE_MS.length - 1);
  const base = Math.max(floorMs, BACKOFF_SCHEDULE_MS[idx]!);
  const jitter = Math.floor(Math.random() * 250);
  return base + jitter;
}

export class CascadeCoordinator {
  private readonly executorId = `exec-${randomUUID().slice(0, 8)}`;
  private readonly runners = new Map<CloseMode, CascadeNodeRunner>();
  private readonly inFlight = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopping = false;

  constructor(private readonly opts: CascadeCoordinatorOptions) {}

  registerRunner(mode: CloseMode, runner: CascadeNodeRunner): void {
    this.runners.set(mode, runner);
  }

  hasRunner(mode: CloseMode): boolean {
    return this.runners.has(mode);
  }

  start(): void {
    if (this.timer || this.stopping) return;
    const interval = Math.max(250, this.opts.pollIntervalMs ?? 1_500);
    this.timer = setInterval(() => {
      void this.tick();
    }, interval);
    // Allow process exit when unref is available in standalone scripts.
    if (typeof (this.timer as { unref?: () => void }).unref === 'function') {
      (this.timer as { unref: () => void }).unref();
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const deadline = Date.now() + 10_000;
    while (this.inFlight.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  async tick(): Promise<void> {
    if (this.stopping) return;
    const due = this.opts.store.listDueCloseCascades();
    for (const cascade of due) {
      if (this.stopping) break;
      if (!this.runners.has(cascade.closeMode)) continue;
      if (this.inFlight.has(cascade.cascadeId)) continue;
      await this.driveCascade(cascade.cascadeId);
    }
  }

  /**
   * Revalidate branch invariants, check conflicting spends, persist or attach to a durable
   * cascade plan, and either run one pass synchronously or schedule async execution.
   */
  async submitClosePlan(params: {
    operationId: string;
    orgId: string;
    actorId: string;
    target: MissionView;
    orderedNodes: MissionView[];
    closeMode: CloseMode;
    sponsorAddress?: Address;
    details?: OperationDetails;
    requestHash: string;
    asyncMode?: boolean;
  }): Promise<Result<{ operation: StoredOperation; cascadeId: string }>> {
    const inFlightSpend = await findBranchInFlightSpend(
      this.opts.store,
      params.orderedNodes.map((n) => n.id),
    );
    if (inFlightSpend) {
      return errCode(
        ErrorCodes.TX_STATUS_UNKNOWN,
        `Branch has an unsettled ${inFlightSpend.kind} operation '${inFlightSpend.operationId}' on mission '${inFlightSpend.missionId}' (${inFlightSpend.paymentState}); reconcile it before closing`,
        true,
      );
    }

    const plan = this.opts.store.createOrResumeCloseCascade({
      cascadeId: params.operationId,
      orgId: params.orgId,
      network: this.opts.network,
      targetMissionId: params.target.id,
      closeMode: params.closeMode,
      actorId: params.actorId,
      ...(params.sponsorAddress ? { sponsorAddress: params.sponsorAddress } : {}),
      ...(params.details ? { details: params.details } : {}),
      orderedNodes: params.orderedNodes,
      requestHash: params.requestHash,
    });
    if (!plan.ok) {
      return plan;
    }

    const { cascade } = plan.data;
    if (cascade.phase === 'CONFIRMED') {
      const op = await this.opts.store.getOperation(params.operationId);
      if (op) return ok({ operation: op, cascadeId: cascade.cascadeId });
    }

    if (params.asyncMode) {
      setImmediate(() => {
        void this.driveCascade(cascade.cascadeId);
      });
      const op = await this.opts.store.getOperation(params.operationId);
      return ok({ operation: op!, cascadeId: cascade.cascadeId });
    }

    const driveRes = await this.driveCascade(cascade.cascadeId);
    if (!driveRes.ok) {
      return driveRes;
    }
    const op = await this.opts.store.getOperation(params.operationId);
    if (!op) {
      return errCode(
        ErrorCodes.INTERNAL_ERROR,
        `Close operation '${params.operationId}' missing after cascade pass`,
      );
    }
    return ok({ operation: op, cascadeId: cascade.cascadeId });
  }

  /**
   * Execute or advance a persisted cascade branch under an optimistic turn lease.
   */
  async driveCascade(cascadeId: string): Promise<Result<CascadeProgress>> {
    if (this.stopping) {
      const current = this.opts.store.getCloseCascade(cascadeId);
      if (current) return ok(current.progress);
      return errCode(ErrorCodes.VALIDATION_ERROR, `Close cascade '${cascadeId}' not found`);
    }
    if (this.inFlight.has(cascadeId)) {
      const current = this.opts.store.getCloseCascade(cascadeId);
      if (current) return ok(current.progress);
      return errCode(ErrorCodes.VALIDATION_ERROR, `Close cascade '${cascadeId}' already active`);
    }

    const runner = (() => {
      const existing = this.opts.store.getCloseCascade(cascadeId);
      return existing ? this.runners.get(existing.cascade.closeMode) : undefined;
    })();
    if (!runner) {
      return errCode(ErrorCodes.INTERNAL_ERROR, `No close runner registered for cascade '${cascadeId}'`);
    }

    const leaseMs = this.opts.turnLeaseMs ?? 60_000;
    const claim = this.opts.store.claimCascadeTurn(cascadeId, this.executorId, leaseMs);
    if (!claim.claimed || !claim.cascade || !claim.nodes) {
      const current = this.opts.store.getCloseCascade(cascadeId);
      if (current) return ok(current.progress);
      return errCode(ErrorCodes.VALIDATION_ERROR, `Close cascade '${cascadeId}' could not be claimed`);
    }

    const cascade = claim.cascade;
    const nodes = claim.nodes;
    const turnVersion = cascade.version;
    const expectedExecutor = { executorId: this.executorId, version: turnVersion };
    this.inFlight.add(cascadeId);

    const closedIds = new Set<string>(
      nodes.filter((n) => n.phase === 'CONFIRMED').map((n) => n.missionId),
    );
    const orderedMissionStubs: MissionView[] = [];
    for (const n of nodes) {
      const m = await this.opts.store.getMission(n.missionId);
      if (m) orderedMissionStubs.push(m);
    }

    const sponsorLockKey = cascade.sponsorAddress ? `sponsor:${cascade.sponsorAddress}` : null;
    if (sponsorLockKey) {
      const sponsorLock = this.opts.store.acquireLock(sponsorLockKey, cascadeId, 'sponsor', {
        leaseMs: Math.max(leaseMs, 10 * 60_000),
      });
      if (!sponsorLock.ok) {
        const nextIso = new Date(Date.now() + 2_000).toISOString();
        this.opts.store.parkCascadeTurn(cascadeId, this.executorId, turnVersion, {
          phase: 'WAITING',
          nextCheckAt: nextIso,
          lastReason: sponsorLock.error.message,
        });
        this.inFlight.delete(cascadeId);
        return sponsorLock;
      }
    }

    const acquireBranchNodeLocks = (): Result<void> => {
      for (const node of nodes) {
        if (node.phase === 'CONFIRMED') continue;
        const lockKey = `mission:${node.missionId}`;
        const lock = this.opts.store.acquireLock(lockKey, cascadeId, 'utxo', {
          leaseMs: Math.max(leaseMs, 10 * 60_000),
        });
        if (!lock.ok) {
          const existing = this.opts.store.getLock(lockKey);
          if (existing) {
            const holderOp = this.opts.store.db
              .prepare(`SELECT * FROM operations WHERE operation_id = ?`)
              .get(existing.operationId);
            if (holderOp) {
              const row = holderOp as { tx_hash: string | null; payment_state: string };
              if (row.tx_hash && (row.payment_state === 'UNKNOWN' || row.payment_state === 'SUBMITTED' || row.payment_state === 'SIGNED')) {
                continue;
              }
            }
          }
          return lock;
        }
      }
      return ok(undefined);
    };

    const branchLockRes = acquireBranchNodeLocks();
    if (!branchLockRes.ok) {
      const parked = this.opts.store.parkCascadeTurn(cascadeId, this.executorId, turnVersion, {
        phase: 'WAITING',
        nextCheckAt: new Date(Date.now() + 2_000).toISOString(),
        lastReason: branchLockRes.error.message,
      });
      if (parked) {
        this.opts.store.releaseLocksForOperation(cascadeId);
      }
      this.inFlight.delete(cascadeId);
      return branchLockRes;
    }

    const parkWaitingOrReview = (
      node: CloseCascadeNodeRecord,
      params: {
        cascadePhase: 'WAITING' | 'NEEDS_REVIEW';
        nodePhase: 'WAITING_INPUTS' | 'VERIFYING' | 'NEEDS_REVIEW';
        reason: string;
        txHash?: string;
        delayMs?: number;
        transferLockToNodeOp?: boolean;
      },
    ): CascadeProgress => {
      const nextCheckAt =
        params.cascadePhase === 'WAITING'
          ? new Date(
              Date.now() + backoffWithJitterMs(node.attemptCount, params.delayMs ?? 0),
            ).toISOString()
          : null;

      const stepped = this.opts.store.updateCascadeNodeStep(cascadeId, node.missionId, {
        phase: params.nodePhase,
        ...(params.txHash ? { txHash: params.txHash } : {}),
        incrementAttempt: true,
        nextCheckAt,
        lastReason: params.reason,
        cascadeLastReason: params.reason,
        cascadeNextCheckAt: nextCheckAt,
        expectedExecutor,
      });
      if (!stepped) {
        return this.opts.store.getCloseCascade(cascadeId)!.progress;
      }
      const parked = this.opts.store.parkCascadeTurn(cascadeId, this.executorId, turnVersion, {
        phase: params.cascadePhase,
        nextCheckAt,
        lastReason: params.reason,
      });
      if (!parked) {
        return this.opts.store.getCloseCascade(cascadeId)!.progress;
      }

      if (params.transferLockToNodeOp) {
        this.opts.store.transferLock(
          `mission:${node.missionId}`,
          cascadeId,
          node.nodeOperationId,
          'utxo',
          { leaseMs: Math.max(leaseMs, 10 * 60_000) },
        );
      }
      // Keep sponsor lock free while parked so other branches or reconciles aren't starved.
      if (sponsorLockKey) {
        this.opts.store.releaseLock(sponsorLockKey, cascadeId);
      }
      return this.opts.store.getCloseCascade(cascadeId)!.progress;
    };

    const failCascade = (node: CloseCascadeNodeRecord, error: ApiError): Result<CascadeProgress> => {
      if (!this.opts.store.assertCascadeTurn(cascadeId, this.executorId, turnVersion)) {
        return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
      }
      // Mark the failure and retire untouched reservations in one fenced SQLite commit.
      const parked = this.opts.store.db.transaction(() => {
        if (!this.opts.store.updateCascadeNodeStep(cascadeId, node.missionId, {
          phase: 'FAILED', lastReason: error.message, nextCheckAt: null, expectedExecutor,
        })) return false;
        if (!this.opts.store.parkCascadeTurn(cascadeId, this.executorId, turnVersion, {
          phase: 'FAILED', nextCheckAt: null, lastReason: error.message,
        })) throw new Error('Cascade turn changed while recording failure');
        this.opts.store.releaseLocksForOperation(cascadeId);
        return true;
      })();
      if (!parked) return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
      return { ok: false, error };
    };

    try {
      for (const node of nodes) {
        if (this.stopping) {
          this.opts.store.parkCascadeTurn(cascadeId, this.executorId, turnVersion, {
            phase: 'WAITING',
            nextCheckAt: new Date(Date.now() + 1_000).toISOString(),
            lastReason: 'Shutdown requested; resuming after restart',
          });
          return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
        }

        if (node.phase === 'CONFIRMED') {
          closedIds.add(node.missionId);
          continue;
        }

        // Renew executor turn and locks before working on each node.
        if (!this.opts.store.renewCascadeTurn(cascadeId, this.executorId, turnVersion, leaseMs)) {
          return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
        }
        if (sponsorLockKey) {
          this.opts.store.renewLock(sponsorLockKey, cascadeId, {
            leaseMs: Math.max(leaseMs, 10 * 60_000),
          });
        }
        this.opts.store.renewLock(`mission:${node.missionId}`, cascadeId, {
          leaseMs: Math.max(leaseMs, 10 * 60_000),
        });

        // Verify all descendants in plan AND SQLite are already CLOSED.
        const pendingChild = hasPendingChildInBranch(
          node.missionId,
          closedIds,
          orderedMissionStubs,
        );
        const dbActiveChildren = await this.opts.store.listActiveDescendants(node.missionId);
        if (pendingChild || dbActiveChildren.length > 0) {
          const childId = pendingChild?.id ?? dbActiveChildren[0]!.id;
          const apiError = createApiError(
            ErrorCodes.POLICY_VIOLATION,
            `Cannot close mission '${node.missionId}' while descendant '${childId}' is still unclosed`,
          );
          await this.opts.store.updateOperationState(node.nodeOperationId, {
            paymentState: 'FAILED',
            error: apiError,
          });
          return failCascade(node, apiError);
        }

        const freshMission = await this.opts.store.getMission(node.missionId);
        if (!freshMission) {
          const apiError = createApiError(
            ErrorCodes.MISSION_NOT_FOUND,
            `Mission '${node.missionId}' not found during close cascade`,
          );
          return failCascade(node, apiError);
        }

        // Check existing pending operation on this node (from previous paused run or external retry).
        let activeNode = node;
        const existingPending = await findPendingCloseOperation(this.opts.store, activeNode.missionId);
        let existingTxHash = activeNode.txHash ?? existingPending?.txHash;
        let effectiveNodeOpId =
          existingPending && existingPending.txHash
            ? existingPending.operationId
            : activeNode.nodeOperationId;

        if (freshMission.status === 'CLOSED') {
          if (existingTxHash) {
            const reconTx = await readConfirmedTxResilient(this.opts.chain, existingTxHash, {
              maxRetries: this.opts.readbackRetries ?? 0,
              baseDelayMs: this.opts.readbackDelayMs ?? 0,
            });
            const meta = await this.opts.reconcileMetadata({
              txHash: existingTxHash,
              operationId: effectiveNodeOpId,
              kind: 'CLOSE',
              confirmedTx: reconTx.confirmedTx,
              ...(cascade.details ? { details: cascade.details } : {}),
            });
            const fin = this.opts.store.finalizeCloseNode({
              operationId: effectiveNodeOpId,
              missionId: freshMission.id,
              orgId: cascade.orgId,
              network: this.opts.network,
              txHash: existingTxHash,
              returnedLovelace: activeNode.reservedLovelace,
              costType: cascade.closeMode === 'sovereign' ? 'SOVEREIGN_FEE' : 'NETWORK_FEE',
              ...(meta.confirmedFeeLovelace ? { confirmedFeeLovelace: meta.confirmedFeeLovelace } : {}),
              publicationState: meta.publicationState,
              ...(meta.metadataVerifiedAt ? { metadataVerifiedAt: meta.metadataVerifiedAt } : {}),
              ...(meta.publishedMetadata ? { publishedMetadata: meta.publishedMetadata } : {}),
              sponsorAddress: cascade.sponsorAddress,
              cascadeId,
              expectedExecutor,
              lockOperationIdsToRelease: [cascadeId, activeNode.nodeOperationId],
            });
            if (!fin.ok && !this.opts.store.assertCascadeTurn(cascadeId, this.executorId, turnVersion)) {
              return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
            }
            closedIds.add(freshMission.id);
            continue;
          }
          // Closed externally cleanly without pending op: verify utxo is null and mark node CONFIRMED.
          if (
            !this.opts.store.updateCascadeNodeStep(cascadeId, activeNode.missionId, {
              phase: 'CONFIRMED',
              returnedLovelace: activeNode.reservedLovelace,
              lastReason: null,
              nextCheckAt: null,
              expectedExecutor,
            })
          ) {
            return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
          }
          closedIds.add(freshMission.id);
          continue;
        }

        // Recovery from interruption between SIGNED and exclusive beginNodeSubmission (SUBMITTING):
        // Because every cascade transmit passes through beginNodeSubmission, SIGNED with NOT_FOUND on-chain
        // and an UNSPENT mission UTxO proves the draft was never transmitted.
        if (existingTxHash && activeNode.phase === 'SIGNED' && freshMission.utxo) {
          const txStatus = await this.opts.chain
            .transactionStatus(existingTxHash)
            .catch(() => 'UNKNOWN' as const);
          const preOut = await inspectOutputState(this.opts.chain, freshMission.utxo);
          if (txStatus !== 'CONFIRMED' && txStatus !== 'PENDING' && preOut.state === 'UNSPENT') {
            const newOpId = `${activeNode.nodeOperationId}:r${activeNode.attemptCount + 1}`;
            const reqHash = this.opts.hashPayload({
              missionId: freshMission.id,
              parentOperationId: cascadeId,
              mode: cascade.closeMode,
            });
            const resetRes = this.opts.store.resetUnsentSignedNode({
              cascadeId,
              missionId: freshMission.id,
              oldOperationId: activeNode.nodeOperationId,
              newOperationId: newOpId,
              requestHash: reqHash,
              reason: 'Interrupted after signing before transmission; superseded without sending duplicate tx',
              expectedExecutor,
            });
            if (!resetRes.ok) {
              if (!this.opts.store.assertCascadeTurn(cascadeId, this.executorId, turnVersion)) {
                return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
              }
              return failCascade(activeNode, resetRes.error);
            }
            activeNode = {
              ...activeNode,
              nodeOperationId: newOpId,
              phase: 'PENDING',
              txHash: undefined,
              attemptCount: activeNode.attemptCount + 1,
            };
            existingTxHash = undefined;
            effectiveNodeOpId = newOpId;
          }
        }

        // Case A: Node ALREADY has a txHash (submitted or uncertain!). Never rebuild or re-send.
        if (existingTxHash) {
          const fakeOp: StoredOperation =
            existingPending ?? {
              operationId: effectiveNodeOpId,
              orgId: cascade.orgId,
              kind: 'CLOSE',
              missionId: freshMission.id,
              paymentState: 'UNKNOWN',
              serviceState: 'NOT_REQUESTED',
              txHash: existingTxHash,
              createdAt: cascade.createdAt,
              updatedAt: cascade.updatedAt,
            };

          const recon = await reconcileOperation(this.opts.chain, fakeOp, {
            readbackRetries: this.opts.readbackRetries ?? 0,
            readbackDelayMs: this.opts.readbackDelayMs ?? 0,
          });
          if (!recon.ok) {
            return failCascade(activeNode, recon.error);
          }

          if (recon.data.paymentState === 'CONFIRMED') {
            const confirmedTx = recon.data.confirmedTx ?? null;
            const evidence = await verifyCloseSettled({
              chain: this.opts.chain,
              policyId: this.opts.policyId,
              mission: freshMission,
              txHash: existingTxHash,
              confirmedTx,
              expectedLovelace: activeNode.reservedLovelace,
            });

            if (evidence.proven) {
              const meta = await this.opts.reconcileMetadata({
                txHash: existingTxHash,
                builtFee: fakeOp.fee,
                operationId: effectiveNodeOpId,
                kind: 'CLOSE',
                confirmedTx,
                ...(fakeOp.details ? { details: fakeOp.details } : {}),
              });
              const fin = this.opts.store.finalizeCloseNode({
                operationId: effectiveNodeOpId,
                missionId: freshMission.id,
                orgId: cascade.orgId,
                network: this.opts.network,
                txHash: existingTxHash,
                returnedLovelace: evidence.returnedLovelace,
                costType: cascade.closeMode === 'sovereign' ? 'SOVEREIGN_FEE' : 'NETWORK_FEE',
                ...(meta.confirmedFeeLovelace
                  ? { confirmedFeeLovelace: meta.confirmedFeeLovelace }
                  : {}),
                ...(fakeOp.fee ? { fee: fakeOp.fee } : {}),
                publicationState: meta.publicationState,
                ...(meta.metadataVerifiedAt ? { metadataVerifiedAt: meta.metadataVerifiedAt } : {}),
                ...(meta.publishedMetadata ? { publishedMetadata: meta.publishedMetadata } : {}),
                ...(fakeOp.result?.intent ? { intent: fakeOp.result.intent } : {}),
                sponsorAddress: cascade.sponsorAddress,
                expectedMissionUtxo: freshMission.utxo,
                cascadeId,
                expectedExecutor,
                message: `Reconciled close from ledger: burn and return verified.`,
                evidence: { verifiedBy: 'reconcile', txHash: existingTxHash },
                lockOperationIdsToRelease: [cascadeId, activeNode.nodeOperationId, effectiveNodeOpId],
              });
              if (!fin.ok) {
                if (!this.opts.store.assertCascadeTurn(cascadeId, this.executorId, turnVersion)) {
                  return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
                }
                return failCascade(activeNode, fin.error);
              }
              closedIds.add(freshMission.id);
              continue;
            }

            if (!this.opts.store.renewCascadeTurn(cascadeId, this.executorId, turnVersion, leaseMs)) {
              return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
            }

            // Confirmed inclusion but full details/evidence unavailable yet: keep pending & retry reading!
            await this.opts.store.upsertMission({
              ...freshMission,
              status: 'UNKNOWN',
              observedAt: new Date().toISOString(),
            });
            await this.opts.store.updateOperationState(effectiveNodeOpId, {
              paymentState: 'UNKNOWN',
              txHash: existingTxHash,
              result: {
                message: `Outcome not proven: ${evidence.reason}. Reconcile with POST /api/operations/${effectiveNodeOpId}/reconcile; do not re-send.`,
                ...(fakeOp.result?.intent ? { intent: fakeOp.result.intent } : {}),
                reconciliation: {
                  required: true,
                  autoRetryBlocked: true,
                  reason: evidence.reason,
                  observed: 'CONFIRMED',
                  lastCheckedAt: new Date().toISOString(),
                },
              } as { message: string },
            });
            return ok(
              parkWaitingOrReview(activeNode, {
                cascadePhase: 'WAITING',
                nodePhase: 'VERIFYING',
                reason: evidence.reason,
                txHash: existingTxHash,
                transferLockToNodeOp: true,
              }),
            );
          }

          if (!this.opts.store.renewCascadeTurn(cascadeId, this.executorId, turnVersion, leaseMs)) {
            return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
          }

          // Still pending in mempool or transiently absent (404 / NOT_FOUND) on indexer:
          // absence of observation is NOT proven rejection; keep recovering unless a conflicting spend
          // is proven or prolonged absence without prior confirmation exceeds the escalation threshold.
          const isNotFound = recon.data.paymentState === 'REJECTED';
          const outCheck =
            isNotFound && freshMission.utxo
              ? await inspectOutputState(this.opts.chain, freshMission.utxo)
              : null;
          if (!this.opts.store.renewCascadeTurn(cascadeId, this.executorId, turnVersion, leaseMs)) {
            return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
          }

          const consumedByTx = outCheck?.consumedByTx?.toLowerCase();
          const expectedTxHash = existingTxHash.toLowerCase();
          const spentByOtherTx =
            outCheck?.state === 'SPENT' &&
            Boolean(consumedByTx) &&
            consumedByTx !== expectedTxHash;
          const spentByThisTx =
            outCheck?.state === 'SPENT' && consumedByTx === expectedTxHash;
          const previouslyObservedConfirmed =
            existingPending?.result?.reconciliation?.observed === 'CONFIRMED' || spentByThisTx;
          const escalateNeedsReview =
            spentByOtherTx ||
            (isNotFound && !previouslyObservedConfirmed && activeNode.attemptCount >= 12);

          const observedState: 'CONFIRMED' | 'PENDING' | 'NOT_OBSERVED' = previouslyObservedConfirmed
            ? 'CONFIRMED'
            : isNotFound
              ? 'NOT_OBSERVED'
              : 'PENDING';
          const reason = spentByOtherTx
            ? `Mission '${freshMission.id}' UTxO was spent by conflicting tx '${outCheck?.consumedByTx}' while verifying '${existingTxHash}'; explicit review required`
            : isNotFound
              ? `Close transaction '${existingTxHash}' was not observed on ledger lookup (404 / NOT_FOUND)${previouslyObservedConfirmed ? ' after prior confirmation' : ''}; continuing read-only verification without resending`
              : (recon.data.reason ?? `Close transaction '${existingTxHash}' still pending confirmation`);

          await this.opts.store.updateOperationState(effectiveNodeOpId, {
            paymentState: 'UNKNOWN',
            txHash: existingTxHash,
            result: {
              message: `Close pending reconciliation (${reason}). Do not re-send.`,
              ...(fakeOp.result?.intent ? { intent: fakeOp.result.intent } : {}),
              reconciliation: {
                required: true,
                autoRetryBlocked: true,
                reason,
                observed: observedState,
                lastCheckedAt: new Date().toISOString(),
              },
            } as { message: string },
          });
          return ok(
            parkWaitingOrReview(activeNode, {
              cascadePhase: escalateNeedsReview ? 'NEEDS_REVIEW' : 'WAITING',
              nodePhase: escalateNeedsReview ? 'NEEDS_REVIEW' : 'VERIFYING',
              reason,
              txHash: existingTxHash,
              transferLockToNodeOp: true,
            }),
          );
        }

        // Case B: Node had an existing pre-sign pending close without txHash -> safe to re-read UTxO!
        if (existingPending && !existingPending.txHash && !isPreSignPendingClose(existingPending)) {
          // If it wasn't clearly pre-sign (e.g. an operation currently actively locked elsewhere), pause cleanly.
          const reason = `Mission '${freshMission.id}' has an active unsettled close operation '${existingPending.operationId}' (${existingPending.paymentState})`;
          return ok(
            parkWaitingOrReview(activeNode, {
              cascadePhase: 'NEEDS_REVIEW',
              nodePhase: 'NEEDS_REVIEW',
              reason,
              transferLockToNodeOp: false,
            }),
          );
        }

        if (!freshMission.utxo) {
          const apiError = createApiError(
            ErrorCodes.MISSION_NOT_ACTIVE,
            `Mission '${freshMission.id}' has no UTxO reference`,
          );
          return failCascade(activeNode, apiError);
        }

        // Read live UTxO state before constructing/signing.
        const outState = await inspectOutputState(this.opts.chain, freshMission.utxo);
        if (!this.opts.store.assertCascadeTurn(cascadeId, this.executorId, turnVersion)) {
          return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
        }
        if (outState.state === 'UNKNOWN' || outState.state === 'SPENT') {
          const isSpent = outState.state === 'SPENT';
          const reason = isSpent
            ? `Mission '${freshMission.id}' UTxO was spent externally on ${this.opts.network} and requires individual reconciliation via POST /api/missions/${freshMission.id}/reconcile`
            : `Mission '${freshMission.id}' UTxO state is UNKNOWN on ${this.opts.network}; absence of data is not proof of close`;

          // Ensure sub-operation exists cleanly as pre-sign UNKNOWN (without txHash).
          if (activeNode.nodeOperationId !== cascadeId) {
            await this.opts.store.createOperationIdempotent(
              cascade.actorId,
              this.opts.makeInitialOperation(
                activeNode.nodeOperationId,
                'CLOSE',
                freshMission.id,
                cascade.orgId,
                cascade.details,
              ),
              this.opts.hashPayload({
                missionId: freshMission.id,
                parentOperationId: cascadeId,
                mode: cascade.closeMode,
              }),
            );
            await this.opts.store.updateOperationState(activeNode.nodeOperationId, {
              paymentState: 'UNKNOWN',
              missionId: freshMission.id,
              error: createApiError(ErrorCodes.TX_STATUS_UNKNOWN, reason, true),
              result: {
                message: reason,
                reconciliation: {
                  required: true,
                  autoRetryBlocked: true,
                  reason,
                  observed: 'NOT_OBSERVED',
                  lastCheckedAt: new Date().toISOString(),
                },
              } as { message: string },
            });
          }

          return ok(
            parkWaitingOrReview(activeNode, {
              cascadePhase: isSpent ? 'NEEDS_REVIEW' : 'WAITING',
              nodePhase: isSpent ? 'NEEDS_REVIEW' : 'WAITING_INPUTS',
              reason,
              transferLockToNodeOp: isSpent,
            }),
          );
        }

        // Case C: Mission UTxO is confirmed UNSPENT. Prepare idempotent node op and execute runner.
        const prepOk = this.opts.store.updateCascadeNodeStep(cascadeId, activeNode.missionId, {
          phase: 'PREPARING',
          nextCheckAt: null,
          lastReason: null,
          expectedExecutor,
        });
        if (!prepOk) {
          return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
        }

        if (activeNode.nodeOperationId !== cascadeId) {
          const subIdem = await this.opts.store.createOperationIdempotent(
            cascade.actorId,
            this.opts.makeInitialOperation(
              activeNode.nodeOperationId,
              'CLOSE',
              freshMission.id,
              cascade.orgId,
              cascade.details,
            ),
            this.opts.hashPayload({
              missionId: freshMission.id,
              parentOperationId: cascadeId,
              mode: cascade.closeMode,
            }),
          );
          if (!subIdem.ok) {
            return failCascade(activeNode, subIdem.error);
          }
          if (!subIdem.data.created && subIdem.data.operation.paymentState === 'CONFIRMED' && subIdem.data.operation.txHash) {
            // Repair / verify via Case A on next check or immediately if already confirmed.
            if (
              !this.opts.store.updateCascadeNodeStep(cascadeId, activeNode.missionId, {
                txHash: subIdem.data.operation.txHash,
                phase: 'VERIFYING',
                nextCheckAt: null,
                lastReason: null,
                expectedExecutor,
              })
            ) {
              return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
            }
          }
        }

        const turn: CascadeTurnHandle = {
          ensureAlive: () =>
            !this.stopping &&
            this.opts.store.renewCascadeTurn(cascadeId, this.executorId, turnVersion, leaseMs),
          recordSigned: ({ txHash, intent }) =>
            this.opts.store.recordNodeSigned({
              cascadeId,
              missionId: activeNode.missionId,
              nodeOperationId: activeNode.nodeOperationId,
              txHash,
              intent,
              expectedExecutor,
            }),
          beginSubmit: ({ txHash }) =>
            this.opts.store.beginNodeSubmission({
              cascadeId,
              missionId: activeNode.missionId,
              nodeOperationId: activeNode.nodeOperationId,
              txHash,
              expectedExecutor,
            }),
        };

        // Execute node build/sign/submit with up to 1 immediate retry on sponsor stale-input evaluation.
        let execOutcome: NodeCloseExecutionOutcome | null = null;
        for (let sponsorRetry = 0; sponsorRetry < 2; sponsorRetry += 1) {
          if (!turn.ensureAlive()) {
            return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
          }
          const excludedSponsorKeys = cascade.sponsorAddress
            ? this.opts.store.listSponsorConsumedInputKeys(this.opts.network, cascade.sponsorAddress)
            : new Set<string>();

          execOutcome = await runner({
            cascade,
            node: activeNode,
            freshMission,
            missionUtxo: outState.utxo!,
            nodeOperationId: activeNode.nodeOperationId,
            excludedSponsorKeys,
            turn,
          });

          if (execOutcome.outcome === 'ABORTED_TURN') {
            return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
          }

          if (execOutcome.outcome === 'WAITING_INPUTS' && execOutcome.consumedSponsorRefs?.length && cascade.sponsorAddress) {
            if (!this.opts.store.assertCascadeTurn(cascadeId, this.executorId, turnVersion)) {
              return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
            }
            this.opts.store.markSponsorInputsConsumed({
              network: this.opts.network,
              sponsorAddress: cascade.sponsorAddress,
              refs: execOutcome.consumedSponsorRefs,
              operationId: activeNode.nodeOperationId,
            });
            // Brief wait & one immediate retry if no external delay was forced.
            const retryDelayMs = execOutcome.delayMs ?? 0;
            if (sponsorRetry === 0 && retryDelayMs <= 1_500) {
              if (retryDelayMs > 0) {
                await new Promise((r) => setTimeout(r, retryDelayMs));
              }
              continue;
            }
          }
          break;
        }

        if (!execOutcome) {
          return failCascade(
            activeNode,
            createApiError(ErrorCodes.INTERNAL_ERROR, 'Missing close execution outcome'),
          );
        }

        if (!this.opts.store.assertCascadeTurn(cascadeId, this.executorId, turnVersion)) {
          return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
        }

        if (execOutcome.outcome === 'WAITING_INPUTS') {
          if (execOutcome.consumedSponsorRefs?.length && cascade.sponsorAddress) {
            this.opts.store.markSponsorInputsConsumed({
              network: this.opts.network,
              sponsorAddress: cascade.sponsorAddress,
              refs: execOutcome.consumedSponsorRefs,
              operationId: activeNode.nodeOperationId,
            });
          }
          await this.opts.store.updateOperationState(activeNode.nodeOperationId, {
            paymentState: 'UNKNOWN',
            missionId: freshMission.id,
            error: createApiError(ErrorCodes.CHAIN_UNAVAILABLE, execOutcome.reason, true),
            result: {
              message: execOutcome.reason,
              reconciliation: {
                required: true,
                autoRetryBlocked: true,
                reason: execOutcome.reason,
                observed: 'NOT_OBSERVED',
                lastCheckedAt: new Date().toISOString(),
              },
            } as { message: string },
          });
          return ok(
            parkWaitingOrReview(activeNode, {
              cascadePhase: 'WAITING',
              nodePhase: 'WAITING_INPUTS',
              reason: execOutcome.reason,
              delayMs: execOutcome.delayMs,
              transferLockToNodeOp: false,
            }),
          );
        }

        if (execOutcome.outcome === 'FAILED') {
          await this.opts.store.updateOperationState(activeNode.nodeOperationId, {
            paymentState: 'FAILED',
            missionId: freshMission.id,
            error: execOutcome.error,
          });
          return failCascade(activeNode, execOutcome.error);
        }

        // execOutcome.outcome === 'SUBMITTED'
        if (
          !this.opts.store.updateCascadeNodeStep(cascadeId, activeNode.missionId, {
            phase: execOutcome.confirmed ? 'VERIFYING' : 'SUBMITTING',
            txHash: execOutcome.txHash,
            nextCheckAt: null,
            lastReason: null,
            expectedExecutor,
          })
        ) {
          return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
        }

        if (execOutcome.sponsorFundingRefs?.length && cascade.sponsorAddress) {
          this.opts.store.markSponsorInputsConsumed({
            network: this.opts.network,
            sponsorAddress: cascade.sponsorAddress,
            refs: execOutcome.sponsorFundingRefs,
            operationId: activeNode.nodeOperationId,
          });
        }

        if (!execOutcome.confirmed) {
          const reason =
            execOutcome.reason ?? `Close transaction for '${freshMission.id}' is not confirmed yet`;
          return ok(
            parkWaitingOrReview(activeNode, {
              cascadePhase: 'WAITING',
              nodePhase: 'VERIFYING',
              reason,
              txHash: execOutcome.txHash,
              transferLockToNodeOp: true,
            }),
          );
        }

        const evidence = await verifyCloseSettled({
          chain: this.opts.chain,
          policyId: this.opts.policyId,
          mission: {
            ...freshMission,
            utxo: outState.utxo!.ref,
            reserved: outState.utxo!.lovelace,
          },
          txHash: execOutcome.txHash,
          confirmedTx: execOutcome.confirmedTx,
          expectedLovelace: outState.utxo!.lovelace,
        });

        if (!this.opts.store.assertCascadeTurn(cascadeId, this.executorId, turnVersion)) {
          return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
        }

        if (!evidence.proven) {
          const reason = evidence.reason;
          await this.opts.store.upsertMission({
            ...freshMission,
            status: 'UNKNOWN',
            observedAt: new Date().toISOString(),
          });
          await this.opts.store.updateOperationState(activeNode.nodeOperationId, {
            paymentState: 'UNKNOWN',
            txHash: execOutcome.txHash,
            result: {
              message: `Outcome not proven: ${reason}. Reconcile with POST /api/operations/${activeNode.nodeOperationId}/reconcile; do not re-send.`,
              ...(execOutcome.intent ? { intent: execOutcome.intent } : {}),
              reconciliation: {
                required: true,
                autoRetryBlocked: true,
                reason,
                observed: 'CONFIRMED',
                lastCheckedAt: new Date().toISOString(),
              },
            } as { message: string },
          });
          return ok(
            parkWaitingOrReview(activeNode, {
              cascadePhase: 'WAITING',
              nodePhase: 'VERIFYING',
              reason,
              txHash: execOutcome.txHash,
              transferLockToNodeOp: true,
            }),
          );
        }

        const meta = await this.opts.reconcileMetadata({
          txHash: execOutcome.txHash,
          builtFee: execOutcome.feeLovelace,
          operationId: activeNode.nodeOperationId,
          kind: 'CLOSE',
          confirmedTx: execOutcome.confirmedTx,
          ...(cascade.details ? { details: cascade.details } : {}),
        });

        const fin = this.opts.store.finalizeCloseNode({
          operationId: activeNode.nodeOperationId,
          missionId: freshMission.id,
          orgId: cascade.orgId,
          network: this.opts.network,
          txHash: execOutcome.txHash,
          returnedLovelace: evidence.returnedLovelace,
          costType: cascade.closeMode === 'sovereign' ? 'SOVEREIGN_FEE' : 'NETWORK_FEE',
          ...(meta.confirmedFeeLovelace ? { confirmedFeeLovelace: meta.confirmedFeeLovelace } : {}),
          ...(execOutcome.feeLovelace ? { fee: execOutcome.feeLovelace } : {}),
          publicationState: meta.publicationState,
          ...(meta.metadataVerifiedAt ? { metadataVerifiedAt: meta.metadataVerifiedAt } : {}),
          ...(meta.publishedMetadata ? { publishedMetadata: meta.publishedMetadata } : {}),
          ...(execOutcome.intent ? { intent: execOutcome.intent } : {}),
          sponsorAddress: cascade.sponsorAddress,
          sponsorFundingRefs: execOutcome.sponsorFundingRefs,
          expectedMissionUtxo: outState.utxo!.ref,
          cascadeId,
          expectedExecutor,
          evidence: {
            verifiedBy: 'close',
            txHash: execOutcome.txHash,
            returnedLovelace: evidence.returnedLovelace,
          },
          lockOperationIdsToRelease: [cascadeId, activeNode.nodeOperationId],
        });
        if (!fin.ok) {
          if (!this.opts.store.assertCascadeTurn(cascadeId, this.executorId, turnVersion)) {
            return ok(this.opts.store.getCloseCascade(cascadeId)!.progress);
          }
          return failCascade(activeNode, fin.error);
        }
        closedIds.add(freshMission.id);
      }

      const finalState = this.opts.store.getCloseCascade(cascadeId)!;
      return ok(finalState.progress);
    } finally {
      this.inFlight.delete(cascadeId);
    }
  }
}
