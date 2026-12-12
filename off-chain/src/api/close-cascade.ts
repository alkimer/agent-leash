/**
 * Shared helpers for AL-10 / ADR-003 §2.2–§2.4 cascading mission close.
 *
 * Keeps branch validation, bottom-up ordering, evidence verification (token burn + full
 * return to the datum beneficiary), and progress accounting identical across the simulated
 * engine (`app.ts`) and the real Cardano engine (`real-engine.ts`).
 */

import {
  ErrorCodes,
  errCode,
  ok,
  type Address,
  type CascadeNodeProgress,
  type CascadeProgress,
  type ChainPort,
  type ChainUtxo,
  type CloseMode,
  type ConfirmedTx,
  type Lovelace,
  type MissionView,
  type OutRef,
  type Result,
} from '../shared/index.js';
import type { SqliteMissionStore, StoredOperation } from '../storage/index.js';

export type CloseEvidence =
  | { proven: true; returnedLovelace: Lovelace }
  | { proven: false; reason: string };

export type OutputStateSnapshot = {
  state: 'UNSPENT' | 'SPENT' | 'UNKNOWN';
  utxo: ChainUtxo | null;
  consumedByTx?: string | null;
};

const IN_FLIGHT_STATES: ReadonlySet<string> = new Set(['SIGNED', 'SUBMITTED', 'UNKNOWN']);

/**
 * Inspect whether `ref` is provably unspent, provably spent, or unknown on chain.
 * Falls back to `getUtxo` -> UNSPENT / UNKNOWN when a test ChainPort omits `getOutputState`.
 */
export async function inspectOutputState(
  chain: ChainPort,
  ref: OutRef,
): Promise<OutputStateSnapshot> {
  const withState = chain as ChainPort & {
    getOutputState?: (r: OutRef) => Promise<OutputStateSnapshot>;
  };
  if (typeof withState.getOutputState === 'function') {
    return withState.getOutputState(ref);
  }
  try {
    const utxo = await chain.getUtxo(ref);
    return utxo ? { state: 'UNSPENT', utxo } : { state: 'UNKNOWN', utxo: null };
  } catch {
    return { state: 'UNKNOWN', utxo: null };
  }
}

/**
 * ADR-003 §2.4 / AL-10: verify positive on-chain evidence that `mission` was closed:
 *   1. The close transaction is readable on chain.
 *   2. The mission UTxO is no longer spendable.
 *   3. The mission NFT (`${policyId}${mission.id}`) does not survive in any output.
 *   4. At least `expectedLovelace` reached `mission.ownerReturnAddress`.
 */
export async function verifyCloseSettled(params: {
  chain: ChainPort;
  policyId: string;
  mission: MissionView;
  txHash: string;
  confirmedTx?: ConfirmedTx | null;
  expectedLovelace?: Lovelace;
}): Promise<CloseEvidence> {
  let confirmedTx = params.confirmedTx ?? null;
  if (!confirmedTx) {
    try {
      confirmedTx = await params.chain.getConfirmedTx(params.txHash);
    } catch {
      confirmedTx = null;
    }
  }
  if (!confirmedTx) {
    return {
      proven: false,
      reason:
        'the close transaction could not be read back, so neither the burn nor the return is proven',
    };
  }

  if (confirmedTx.validContract === false) {
    return {
      proven: false,
      reason: 'the close transaction failed script validation on chain (valid_contract=false)',
    };
  }

  if (
    confirmedTx.txHash &&
    confirmedTx.txHash.toLowerCase() !== params.txHash.toLowerCase()
  ) {
    return {
      proven: false,
      reason: `confirmed transaction hash '${confirmedTx.txHash}' does not match '${params.txHash}'`,
    };
  }

  if (confirmedTx.outputsComplete === false || confirmedTx.outputs.length === 0) {
    return {
      proven: false,
      reason:
        'the close transaction outputs are incomplete, so neither the burn nor the return is proven',
    };
  }

  if (params.mission.utxo) {
    const refOrCollateralKeys = new Set(
      [
        ...(confirmedTx.referenceInputs ?? []),
        ...(confirmedTx.collateralInputs ?? []),
      ].map((ref) => `${ref.txHash.toLowerCase()}#${ref.outputIndex}`),
    );
    const spendInputs = (confirmedTx.spendInputs ?? confirmedTx.inputs).filter(
      (ref) => !refOrCollateralKeys.has(`${ref.txHash.toLowerCase()}#${ref.outputIndex}`),
    );

    if (confirmedTx.inputsComplete === false || spendInputs.length === 0) {
      return {
        proven: false,
        reason:
          'the close transaction inputs are incomplete, so consumption of the mission UTxO cannot be proven',
      };
    }

    const expectedKey = `${params.mission.utxo.txHash.toLowerCase()}#${params.mission.utxo.outputIndex}`;
    const spentInConfirmedTx = spendInputs.some(
      (input) => `${input.txHash.toLowerCase()}#${input.outputIndex}` === expectedKey,
    );
    if (!spentInConfirmedTx) {
      const stillLive = await params.chain.getUtxo(params.mission.utxo);
      if (stillLive) {
        return { proven: false, reason: 'the mission UTxO is still unspent on chain' };
      }
      return {
        proven: false,
        reason: 'the confirmed transaction did not spend the authenticated mission UTxO',
      };
    }
  }

  const missionUnit = `${params.policyId}${params.mission.id}`;
  const allOutputs = [...confirmedTx.outputs, ...(confirmedTx.collateralOutputs ?? [])];
  const tokenSurvives = allOutputs.some(
    (out) => BigInt(out.assets[missionUnit] ?? '0') > 0n,
  );
  if (tokenSurvives) {
    return {
      proven: false,
      reason: 'an output still carries the mission token: it was not burned',
    };
  }
  if (confirmedTx.mint && missionUnit in confirmedTx.mint) {
    if (BigInt(confirmedTx.mint[missionUnit] ?? '0') >= 0n) {
      return {
        proven: false,
        reason: 'mint map does not show a negative burn quantity for the mission token',
      };
    }
  }

  const returned = confirmedTx.outputs
    .filter((out) => out.address === params.mission.ownerReturnAddress)
    .reduce((acc, out) => acc + BigInt(out.lovelace), 0n);
  const expected = BigInt(params.expectedLovelace ?? params.mission.reserved);
  if (returned < expected) {
    return {
      proven: false,
      reason: `only ${returned.toString()} of ${expected.toString()} lovelace was observed at the protocol beneficiary`,
    };
  }

  return { proven: true, returnedLovelace: returned.toString() };
}

/**
 * Validate that all non-CLOSED descendants belong strictly to `target`'s organization,
 * tree (`rootId`), owner (`ownerPkh`, `ownerReturnAddress`), and (when sponsored) sponsor,
 * with strictly greater depth and no cycles. Returns the ordered close list `[...descendants, target]`
 * (deepest leaves first, target last).
 */
export async function resolveAndValidateCascadeBranch(params: {
  store: SqliteMissionStore;
  target: MissionView;
  orgId: string;
  closeMode: CloseMode;
  resolveOrgForMission: (m: MissionView) => string | undefined;
}): Promise<Result<{ descendants: MissionView[]; orderedNodes: MissionView[] }>> {
  const { store, target, orgId, closeMode, resolveOrgForMission } = params;
  const descendants = await store.listActiveDescendants(target.id);
  const seen = new Set<string>([target.id]);

  for (const desc of descendants) {
    if (seen.has(desc.id)) {
      return errCode(
        ErrorCodes.POLICY_VIOLATION,
        `Inconsistent mission tree: duplicate or cyclic node '${desc.id}' under '${target.id}'`,
      );
    }
    seen.add(desc.id);

    if (desc.depth <= target.depth) {
      return errCode(
        ErrorCodes.POLICY_VIOLATION,
        `Inconsistent mission tree: descendant '${desc.id}' depth (${desc.depth}) is not below '${target.id}' (${target.depth})`,
      );
    }
    if (desc.rootId !== target.rootId) {
      return errCode(
        ErrorCodes.POLICY_VIOLATION,
        `Inconsistent mission tree: descendant '${desc.id}' belongs to root '${desc.rootId}', expected '${target.rootId}'`,
      );
    }
    if (
      desc.ownerPkh !== target.ownerPkh ||
      desc.ownerReturnAddress !== target.ownerReturnAddress
    ) {
      return errCode(
        ErrorCodes.FORBIDDEN,
        `Inconsistent mission tree: descendant '${desc.id}' does not share the owner return policy of '${target.id}'`,
      );
    }
    if (closeMode === 'sponsored' && desc.sponsorAddress !== target.sponsorAddress) {
      return errCode(
        ErrorCodes.SPONSOR_MISMATCH,
        `Inconsistent mission tree: descendant '${desc.id}' uses a different sponsor than '${target.id}'`,
      );
    }
    const descOrg = resolveOrgForMission(desc);
    if (descOrg !== orgId) {
      return errCode(
        ErrorCodes.FORBIDDEN,
        `Inconsistent mission tree: descendant '${desc.id}' does not belong to organization '${orgId}'`,
      );
    }
  }

  // Ensure deepest nodes strictly precede shallower ancestors.
  const sortedDescendants = [...descendants].sort(
    (a, b) => b.depth - a.depth || a.id.localeCompare(b.id),
  );
  return ok({
    descendants: sortedDescendants,
    orderedNodes: [...sortedDescendants, target],
  });
}

/**
 * Verify no node in `allNodes` whose `parentId === nodeId` remains unclosed before closing `nodeId`.
 */
export function hasPendingChildInBranch(
  nodeId: string,
  closedIds: ReadonlySet<string>,
  allNodes: readonly MissionView[],
): MissionView | undefined {
  return allNodes.find((candidate) => candidate.parentId === nodeId && !closedIds.has(candidate.id));
}

/**
 * Find any uncertain or in-flight non-CLOSE operation (`PAY`, `DELEGATE`, `CREATE_ROOT`) on
 * any mission in the branch so a close never races against a potentially live spend.
 */
export async function findBranchInFlightSpend(
  store: SqliteMissionStore,
  nodeIds: readonly string[],
): Promise<StoredOperation | null> {
  for (const missionId of nodeIds) {
    const ops = await store.listOperations({ missionId });
    const pending = ops.find(
      (op) => op.kind !== 'CLOSE' && IN_FLIGHT_STATES.has(op.paymentState),
    );
    if (pending) return pending;
  }
  return null;
}

/**
 * Find an existing unsettled `CLOSE` operation (`SIGNED`, `SUBMITTED`, `UNKNOWN`) for `missionId`
 * that actually has a transmitted/signed transaction (`txHash`) or currently owns the mission's
 * UTxO lock. Ignores paused parent orchestrator rows that never built a transaction for this node.
 */
export async function findPendingCloseOperation(
  store: SqliteMissionStore,
  missionId: string,
): Promise<StoredOperation | null> {
  const ops = await store.listOperations({ missionId });
  const lockRow = store.db
    .prepare(`SELECT operation_id FROM utxo_locks WHERE lock_key = ?`)
    .get(`mission:${missionId}`) as { operation_id: string } | undefined;

  return (
    ops.find(
      (op) =>
        op.kind === 'CLOSE' &&
        IN_FLIGHT_STATES.has(op.paymentState) &&
        (Boolean(op.txHash) || lockRow?.operation_id === op.operationId),
    ) ?? null
  );
}

/** Build the deterministic per-node operationId for a cascading close. */
export function cascadeNodeOperationId(
  rootOperationId: string,
  nodeId: string,
  targetMissionId: string,
): string {
  return nodeId === targetMissionId
    ? rootOperationId
    : `${rootOperationId}:cascade:${nodeId}`;
}

export function initCascadeNodes(
  orderedNodes: readonly MissionView[],
  rootOperationId: string,
  targetMissionId: string,
): CascadeNodeProgress[] {
  return orderedNodes.map((node) => ({
    missionId: node.id,
    depth: node.depth,
    parentId: node.parentId,
    operationId: cascadeNodeOperationId(rootOperationId, node.id, targetMissionId),
    status: 'PENDING',
  }));
}

export function buildCascadeProgress(
  targetMissionId: string,
  nodes: readonly CascadeNodeProgress[],
): CascadeProgress {
  const completedNodes = nodes.filter(
    (n) => n.status === 'CONFIRMED' || n.status === 'ALREADY_CLOSED',
  ).length;
  return {
    targetMissionId,
    totalNodes: nodes.length,
    completedNodes,
    pendingNodes: nodes.length - completedNodes,
    nodes: nodes.map((n) => ({ ...n })),
  };
}

/**
 * True when an unsettled CLOSE operation stopped before any signature/submission (e.g. a
 * transient pre-sign UTxO lookup error) so re-reading the UTxO on the next attempt is safe.
 */
export function isPreSignPendingClose(op: StoredOperation): boolean {
  return (
    op.kind === 'CLOSE' &&
    op.paymentState === 'UNKNOWN' &&
    !op.txHash &&
    !op.result?.intent?.txHash &&
    op.result?.reconciliation?.observed === 'NOT_OBSERVED'
  );
}

/**
 * Acquire `sponsor:<addr>` and `mission:<id>` UTxO locks for every node in the branch under
 * `operationId`. If a node's lock is held by a paused `UNKNOWN` `CLOSE` operation on that same
 * node with a `txHash` — or a pre-sign `UNKNOWN` lookup — defer/transfer cleanly instead of
 * rejecting with UTXO_LOCKED. Releases partial locks on failure so callers never leak locks.
 */
export async function acquireBranchLocks(params: {
  store: SqliteMissionStore;
  orderedNodes: readonly MissionView[];
  operationId: string;
  sponsorAddress?: Address;
}): Promise<Result<void>> {
  const { store, orderedNodes, operationId, sponsorAddress } = params;
  if (sponsorAddress) {
    const sponsorLock = store.acquireLock(`sponsor:${sponsorAddress}`, operationId, 'sponsor');
    if (!sponsorLock.ok) {
      return sponsorLock;
    }
  }
  for (const node of orderedNodes) {
    const lock = store.acquireLock(`mission:${node.id}`, operationId, 'utxo');
    if (!lock.ok) {
      const holderRow = store.db
        .prepare(`SELECT operation_id FROM utxo_locks WHERE lock_key = ?`)
        .get(`mission:${node.id}`) as { operation_id: string } | undefined;
      if (holderRow?.operation_id) {
        const holderOp = await store.getOperation(holderRow.operation_id);
        if (
          holderOp &&
          holderOp.kind === 'CLOSE' &&
          holderOp.missionId === node.id &&
          holderOp.paymentState === 'UNKNOWN'
        ) {
          if (holderOp.txHash) {
            continue;
          }
          if (isPreSignPendingClose(holderOp)) {
            const transferred = store.transferLock(
              `mission:${node.id}`,
              holderOp.operationId,
              operationId,
              'utxo',
            );
            if (transferred.ok) {
              continue;
            }
          }
        }
      }
      store.releaseLocksForOperation(operationId);
      return lock;
    }
  }
  return ok(undefined);
}
