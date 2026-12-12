/**
 * AL-08 / brief decision 5 — **provable serial execution per organization**.
 *
 * Every chain-writing operation of one organization runs one at a time, in arrival order:
 *
 *   1. an in-process FIFO chain per `orgId` (no interleaving inside this process, no busy error
 *      for the second caller: it waits for its turn);
 *   2. an `org:<orgId>` row in `utxo_locks` with a **lease**, so a second process (or a second
 *      API instance) fails cleanly with ORG_LOCKED instead of interleaving silently;
 *   3. a lease reconciliation before each turn, so a crash never leaves an eternal lock, while
 *      locks of operations whose transaction may still be on chain (SUBMITTED/UNKNOWN) are kept.
 *
 * The body runs **inside** the turn, so callers must re-read the mission/sponsor UTxOs there:
 * that is the "relectura bajo lock" the ficha asks for. `runSerial` deliberately takes the read
 * as part of `body` instead of accepting pre-read state.
 *
 * No parallelism is claimed: the queue is explicit, measurable (`depth`, `stats`) and serial.
 */

import { ErrorCodes, errCode, ok } from '../shared/errors.js';
import type { Result } from '../shared/types.js';
import {
  DEFAULT_LOCK_LEASE_MS,
  acquireLock,
  orgLockKey,
  reclaimLocks,
  releaseLock,
} from './locks.js';
import type { SqliteDatabase } from './schema.js';

export interface OrgSerialQueueOptions {
  /** Lease stored with the `org:<orgId>` lock. Default: DEFAULT_LOCK_LEASE_MS. */
  leaseMs?: number;
  /** Injectable clock (ms). */
  now?: () => number;
}

export interface OrgQueueStats {
  orgId: string;
  /** Turns queued or running right now. */
  depth: number;
  /** Turns completed by this process. */
  completed: number;
  /** Turns that could not take the org lock (another process holds it). */
  rejected: number;
}

export class OrgSerialQueue {
  private readonly db: SqliteDatabase;
  private readonly leaseMs: number;
  private readonly now: () => number;
  private readonly tails = new Map<string, Promise<unknown>>();
  private readonly depths = new Map<string, number>();
  private readonly completed = new Map<string, number>();
  private readonly rejected = new Map<string, number>();
  /** Arrival order of the turns actually executed, per org. Used by the concurrency test. */
  private readonly executionOrder = new Map<string, string[]>();

  constructor(db: SqliteDatabase, options: OrgSerialQueueOptions = {}) {
    this.db = db;
    this.leaseMs = options.leaseMs ?? DEFAULT_LOCK_LEASE_MS;
    this.now = options.now ?? (() => Date.now());
  }

  /** Queued or running turns for one organization. */
  depth(orgId: string): number {
    return this.depths.get(orgId) ?? 0;
  }

  stats(orgId: string): OrgQueueStats {
    return {
      orgId,
      depth: this.depth(orgId),
      completed: this.completed.get(orgId) ?? 0,
      rejected: this.rejected.get(orgId) ?? 0,
    };
  }

  /** Operation ids in the order their turn actually ran. */
  order(orgId: string): string[] {
    return [...(this.executionOrder.get(orgId) ?? [])];
  }

  /**
   * Run `body` as the only in-flight operation of `orgId`.
   * Resolves with `ok(body())`, or `ORG_LOCKED` when another process holds the queue.
   * Exceptions thrown by `body` propagate (the lock is released first).
   */
  async runSerial<T>(
    params: { orgId: string; operationId: string },
    body: () => Promise<T>,
  ): Promise<Result<T>> {
    const { orgId } = params;
    this.depths.set(orgId, this.depth(orgId) + 1);

    const previous = this.tails.get(orgId) ?? Promise.resolve();
    const turn = previous
      .catch(() => undefined)
      .then(() => this.execute(params, body))
      .finally(() => {
        const left = this.depth(orgId) - 1;
        if (left <= 0) {
          this.depths.delete(orgId);
        } else {
          this.depths.set(orgId, left);
        }
      });

    // The tail must never reject, otherwise a failed turn would break the chain for the next one.
    this.tails.set(
      orgId,
      turn.then(
        () => undefined,
        () => undefined,
      ),
    );
    return turn;
  }

  private async execute<T>(
    params: { orgId: string; operationId: string },
    body: () => Promise<T>,
  ): Promise<Result<T>> {
    const { orgId, operationId } = params;
    const lockKey = orgLockKey(orgId);
    const nowMs = this.now();

    // Never inherit an eternal lock from a previous crash; uncertain operations are preserved.
    reclaimLocks(this.db, { nowMs });

    const lock = acquireLock(this.db, lockKey, operationId, 'org', {
      leaseMs: this.leaseMs,
      nowMs,
    });
    if (!lock.ok) {
      this.rejected.set(orgId, (this.rejected.get(orgId) ?? 0) + 1);
      return errCode(
        ErrorCodes.ORG_LOCKED,
        `Organization '${orgId}' already has an operation in flight (${lock.error.message}). ` +
          `Operations of one organization are executed serially; retry shortly.`,
      );
    }

    const order = this.executionOrder.get(orgId) ?? [];
    order.push(operationId);
    this.executionOrder.set(orgId, order);

    try {
      const value = await body();
      this.completed.set(orgId, (this.completed.get(orgId) ?? 0) + 1);
      return ok(value);
    } finally {
      releaseLock(this.db, lockKey, operationId);
    }
  }
}
