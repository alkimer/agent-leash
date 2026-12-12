import { ErrorCodes, errCode, ok } from '../shared/errors.js';
import type { Result } from '../shared/types.js';
import type { SqliteDatabase } from './schema.js';

/**
 * Lock scopes. `org` is the AL-08 serial queue: one in-flight chain operation per organization,
 * which also covers the shared Sponsor and the Distributor of that organization.
 */
export type LockKind = 'utxo' | 'sponsor' | 'org';

/** AL-08: default lease. A holder that dies (crash, restart) stops blocking after this. */
export const DEFAULT_LOCK_LEASE_MS = 10 * 60_000;

/**
 * Payment states of an operation whose transaction may still be on chain. Their locked inputs
 * are NEVER reclaimed: releasing them could let a second transaction spend the same input.
 */
export const UNCERTAIN_PAYMENT_STATES: ReadonlySet<string> = new Set([
  'SIGNED',
  'SUBMITTED',
  'UNKNOWN',
]);

/** Payment states that can no longer produce a transaction, so their locks are safe to drop. */
export const SETTLED_PAYMENT_STATES: ReadonlySet<string> = new Set([
  'CONFIRMED',
  'REJECTED',
  'FAILED',
  'EXPIRED',
]);

export interface LockRecord {
  lockKey: string;
  operationId: string;
  lockedAt: string;
  expiresAt?: string | null;
  kind?: LockKind | null;
}

interface LockRow {
  lock_key: string;
  operation_id: string;
  locked_at: string;
  expires_at: string | null;
  kind: string | null;
}

export interface AcquireLockOptions {
  /** Lease length in ms; `0` or a negative value stores no lease (legacy behaviour). */
  leaseMs?: number;
  /** Injectable clock (ms) so tests can fix time. */
  nowMs?: number;
}

/** Canonical lock key of the serial queue of one organization (AL-08). */
export function orgLockKey(orgId: string): string {
  return `org:${orgId}`;
}

function rowToRecord(row: LockRow): LockRecord {
  return {
    lockKey: row.lock_key,
    operationId: row.operation_id,
    lockedAt: row.locked_at,
    expiresAt: row.expires_at,
    kind: (row.kind as LockKind | null) ?? null,
  };
}

function resolveLockErrorCode(lockKey: string, kind?: LockKind): string {
  if (kind === 'org' || (!kind && lockKey.startsWith('org:'))) {
    return ErrorCodes.ORG_LOCKED;
  }
  if (kind === 'sponsor' || (!kind && lockKey.startsWith('sponsor:'))) {
    return ErrorCodes.SPONSOR_LOCKED;
  }
  return ErrorCodes.UTXO_LOCKED;
}

function isConstraintError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return (
    typeof code === 'string' &&
    (code === 'SQLITE_CONSTRAINT' ||
      code === 'SQLITE_CONSTRAINT_PRIMARYKEY' ||
      code === 'SQLITE_CONSTRAINT_UNIQUE')
  );
}

function paymentStateOf(db: SqliteDatabase, operationId: string): string | null {
  const row = db
    .prepare(`SELECT payment_state FROM operations WHERE operation_id = ?`)
    .get(operationId) as { payment_state: string } | undefined;
  return row?.payment_state ?? null;
}

/**
 * True when the lock may be taken over from its current holder: its lease has expired AND the
 * holder operation cannot still land a transaction on chain.
 */
function isStealable(db: SqliteDatabase, row: LockRow, nowMs: number): boolean {
  const state = paymentStateOf(db, row.operation_id);
  if (state !== null && UNCERTAIN_PAYMENT_STATES.has(state)) {
    return false;
  }
  if (state !== null && SETTLED_PAYMENT_STATES.has(state)) {
    return true;
  }
  if (!row.expires_at) {
    return false;
  }
  return Date.parse(row.expires_at) <= nowMs;
}

/**
 * Acquire an exclusive lock on a mission UTxO, a sponsor address or an organization queue using
 * SQLite's primary key constraint. Fails cleanly with UTXO_LOCKED / SPONSOR_LOCKED / ORG_LOCKED
 * when held by another live operation. A lock whose lease expired — and whose holder can no longer
 * submit a transaction — is taken over instead of blocking forever (AL-08).
 */
export function acquireLock(
  db: SqliteDatabase,
  lockKey: string,
  operationId: string,
  kind?: LockKind,
  options: AcquireLockOptions = {},
): Result<LockRecord> {
  const nowMs = options.nowMs ?? Date.now();
  const leaseMs = options.leaseMs ?? DEFAULT_LOCK_LEASE_MS;
  const lockedAt = new Date(nowMs).toISOString();
  const expiresAt = leaseMs > 0 ? new Date(nowMs + leaseMs).toISOString() : null;
  const scope = kind ?? inferKind(lockKey);

  const run = db.transaction((): Result<LockRecord> => {
    try {
      db.prepare(
        `INSERT INTO utxo_locks (lock_key, operation_id, locked_at, expires_at, kind)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(lockKey, operationId, lockedAt, expiresAt, scope);

      return ok({ lockKey, operationId, lockedAt, expiresAt, kind: scope });
    } catch (error) {
      if (!isConstraintError(error)) {
        throw error;
      }

      const existing = db
        .prepare(
          `SELECT lock_key, operation_id, locked_at, expires_at, kind FROM utxo_locks WHERE lock_key = ?`,
        )
        .get(lockKey) as LockRow | undefined;

      if (existing && existing.operation_id === operationId) {
        // Same operation re-acquiring: idempotent, and the lease is extended.
        db.prepare(`UPDATE utxo_locks SET expires_at = ?, kind = ? WHERE lock_key = ?`).run(
          expiresAt,
          scope,
          lockKey,
        );
        return ok({
          lockKey: existing.lock_key,
          operationId: existing.operation_id,
          lockedAt: existing.locked_at,
          expiresAt,
          kind: scope,
        });
      }

      if (existing && isStealable(db, existing, nowMs)) {
        db.prepare(
          `UPDATE utxo_locks SET operation_id = ?, locked_at = ?, expires_at = ?, kind = ?
           WHERE lock_key = ?`,
        ).run(operationId, lockedAt, expiresAt, scope, lockKey);
        return ok({ lockKey, operationId, lockedAt, expiresAt, kind: scope });
      }

      const code = resolveLockErrorCode(lockKey, kind);
      return errCode(
        code,
        `Resource "${lockKey}" is currently locked by operation "${existing?.operation_id ?? 'unknown'}".`,
      );
    }
  });

  return run();
}

function inferKind(lockKey: string): LockKind {
  if (lockKey.startsWith('org:')) return 'org';
  if (lockKey.startsWith('sponsor:')) return 'sponsor';
  return 'utxo';
}

/**
 * Release a lock only if it is currently owned by the given operationId.
 */
export function releaseLock(
  db: SqliteDatabase,
  lockKey: string,
  operationId: string,
): Result<{ released: boolean }> {
  const info = db
    .prepare(`DELETE FROM utxo_locks WHERE lock_key = ? AND operation_id = ?`)
    .run(lockKey, operationId);

  return ok({ released: info.changes > 0 });
}

/**
 * Release all locks held by a given operationId.
 */
export function releaseLocksForOperation(
  db: SqliteDatabase,
  operationId: string,
): number {
  const info = db
    .prepare(`DELETE FROM utxo_locks WHERE operation_id = ?`)
    .run(operationId);
  return info.changes;
}

export type LockRetainReason = 'OPERATION_UNCERTAIN' | 'LEASE_ACTIVE';
export type LockReleaseReason = 'OPERATION_SETTLED' | 'LEASE_EXPIRED';

export interface LockReclaimResult {
  released: Array<LockRecord & { reason: LockReleaseReason }>;
  retained: Array<LockRecord & { reason: LockRetainReason }>;
}

/**
 * AL-08 lease reconciliation. Run it at startup and before taking the organization queue:
 *
 *   - holder still uncertain (SUBMITTED/UNKNOWN) → **retained**, whatever the lease says: its
 *     inputs may still be spent by a transaction already on the network.
 *   - holder settled (CONFIRMED/REJECTED/FAILED/EXPIRED) or gone → released.
 *   - holder in flight (CREATED/BUILT/SIGNED) → released only once its lease expired.
 *
 * Legacy rows without a lease are retained until their operation settles, so this never drops a
 * lock it cannot reason about.
 */
export function reclaimLocks(
  db: SqliteDatabase,
  options: { nowMs?: number } = {},
): LockReclaimResult {
  const nowMs = options.nowMs ?? Date.now();
  const rows = db
    .prepare(
      `SELECT lock_key, operation_id, locked_at, expires_at, kind FROM utxo_locks
       ORDER BY locked_at ASC, lock_key ASC`,
    )
    .all() as LockRow[];

  const result: LockReclaimResult = { released: [], retained: [] };
  const del = db.prepare(`DELETE FROM utxo_locks WHERE lock_key = ? AND operation_id = ?`);

  for (const row of rows) {
    const record = rowToRecord(row);
    const state = paymentStateOf(db, row.operation_id);

    if (state !== null && UNCERTAIN_PAYMENT_STATES.has(state)) {
      result.retained.push({ ...record, reason: 'OPERATION_UNCERTAIN' });
      continue;
    }
    if (state === null || SETTLED_PAYMENT_STATES.has(state)) {
      del.run(row.lock_key, row.operation_id);
      result.released.push({ ...record, reason: 'OPERATION_SETTLED' });
      continue;
    }
    if (row.expires_at && Date.parse(row.expires_at) <= nowMs) {
      del.run(row.lock_key, row.operation_id);
      result.released.push({ ...record, reason: 'LEASE_EXPIRED' });
      continue;
    }
    result.retained.push({ ...record, reason: 'LEASE_ACTIVE' });
  }

  return result;
}

/**
 * Inspect a lock record by key.
 */
export function getLock(db: SqliteDatabase, lockKey: string): LockRecord | null {
  const row = db
    .prepare(
      `SELECT lock_key, operation_id, locked_at, expires_at, kind FROM utxo_locks WHERE lock_key = ?`,
    )
    .get(lockKey) as LockRow | undefined;

  if (!row) {
    return null;
  }

  return rowToRecord(row);
}

/**
 * List all currently locked UTxO/sponsor/org keys in utxo_locks.
 */
export function listLockedKeys(db: SqliteDatabase): string[] {
  const rows = db
    .prepare(`SELECT lock_key FROM utxo_locks ORDER BY locked_at ASC, lock_key ASC`)
    .all() as Array<{ lock_key: string }>;

  return rows.map((row) => row.lock_key);
}

/** Full lock records, for diagnostics and for reporting the real scope of each lock (AL-08). */
export function listLocks(db: SqliteDatabase): LockRecord[] {
  const rows = db
    .prepare(
      `SELECT lock_key, operation_id, locked_at, expires_at, kind FROM utxo_locks
       ORDER BY locked_at ASC, lock_key ASC`,
    )
    .all() as LockRow[];
  return rows.map(rowToRecord);
}

/**
 * Extend the lease of a lock already held by `operationId`. Returns false if the lock was lost.
 */
export function renewLock(
  db: SqliteDatabase,
  lockKey: string,
  operationId: string,
  options: AcquireLockOptions = {},
): boolean {
  const nowMs = options.nowMs ?? Date.now();
  const leaseMs = options.leaseMs ?? DEFAULT_LOCK_LEASE_MS;
  const expiresAt = leaseMs > 0 ? new Date(nowMs + leaseMs).toISOString() : null;
  const info = db
    .prepare(`UPDATE utxo_locks SET expires_at = ? WHERE lock_key = ? AND operation_id = ?`)
    .run(expiresAt, lockKey, operationId);
  return info.changes > 0;
}

/**
 * Atomically transfer or assign a lock from `fromOperationId` (when held by it, or vacant) to
 * `toOperationId`. Used when pausing a node on an uncertain/sub-operation without releasing gaps.
 */
export function transferLock(
  db: SqliteDatabase,
  lockKey: string,
  fromOperationId: string,
  toOperationId: string,
  kind?: LockKind,
  options: AcquireLockOptions = {},
): Result<LockRecord> {
  const nowMs = options.nowMs ?? Date.now();
  const leaseMs = options.leaseMs ?? DEFAULT_LOCK_LEASE_MS;
  const lockedAt = new Date(nowMs).toISOString();
  const expiresAt = leaseMs > 0 ? new Date(nowMs + leaseMs).toISOString() : null;
  const scope = kind ?? inferKind(lockKey);

  const txn = db.transaction((): Result<LockRecord> => {
    const existing = db
      .prepare(
        `SELECT lock_key, operation_id, locked_at, expires_at, kind FROM utxo_locks WHERE lock_key = ?`,
      )
      .get(lockKey) as LockRow | undefined;

    if (!existing) {
      db.prepare(
        `INSERT INTO utxo_locks (lock_key, operation_id, locked_at, expires_at, kind)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(lockKey, toOperationId, lockedAt, expiresAt, scope);
      return ok({ lockKey, operationId: toOperationId, lockedAt, expiresAt, kind: scope });
    }

    if (
      existing.operation_id === toOperationId ||
      existing.operation_id === fromOperationId ||
      isStealable(db, existing, nowMs)
    ) {
      db.prepare(
        `UPDATE utxo_locks SET operation_id = ?, locked_at = ?, expires_at = ?, kind = ?
         WHERE lock_key = ?`,
      ).run(toOperationId, lockedAt, expiresAt, scope, lockKey);
      return ok({
        lockKey,
        operationId: toOperationId,
        lockedAt,
        expiresAt,
        kind: scope,
      });
    }

    return errCode(
      resolveLockErrorCode(lockKey, scope),
      `Resource "${lockKey}" is currently locked by operation "${existing.operation_id}".`,
    );
  });

  return txn();
}
