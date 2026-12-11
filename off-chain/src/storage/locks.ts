import { ErrorCodes, errCode, ok } from '../shared/errors.js';
import type { Result } from '../shared/types.js';
import type { SqliteDatabase } from './schema.js';

export type LockKind = 'utxo' | 'sponsor';

export interface LockRecord {
  lockKey: string;
  operationId: string;
  lockedAt: string;
}

interface LockRow {
  lock_key: string;
  operation_id: string;
  locked_at: string;
}

function resolveLockErrorCode(lockKey: string, kind?: LockKind): string {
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

/**
 * Acquire an exclusive lock on a mission UTxO or sponsor UTxO using SQLite's primary key constraint.
 * Fails cleanly with UTXO_LOCKED or SPONSOR_LOCKED when already held by another operation.
 */
export function acquireLock(
  db: SqliteDatabase,
  lockKey: string,
  operationId: string,
  kind?: LockKind,
): Result<LockRecord> {
  const lockedAt = new Date().toISOString();

  const run = db.transaction((): Result<LockRecord> => {
    try {
      db.prepare(
        `INSERT INTO utxo_locks (lock_key, operation_id, locked_at) VALUES (?, ?, ?)`,
      ).run(lockKey, operationId, lockedAt);

      return ok({ lockKey, operationId, lockedAt });
    } catch (error) {
      if (!isConstraintError(error)) {
        throw error;
      }

      const existing = db
        .prepare(
          `SELECT lock_key, operation_id, locked_at FROM utxo_locks WHERE lock_key = ?`,
        )
        .get(lockKey) as LockRow | undefined;

      if (existing && existing.operation_id === operationId) {
        return ok({
          lockKey: existing.lock_key,
          operationId: existing.operation_id,
          lockedAt: existing.locked_at,
        });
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

/**
 * Inspect a lock record by key.
 */
export function getLock(db: SqliteDatabase, lockKey: string): LockRecord | null {
  const row = db
    .prepare(
      `SELECT lock_key, operation_id, locked_at FROM utxo_locks WHERE lock_key = ?`,
    )
    .get(lockKey) as LockRow | undefined;

  if (!row) {
    return null;
  }

  return {
    lockKey: row.lock_key,
    operationId: row.operation_id,
    lockedAt: row.locked_at,
  };
}

/**
 * List all currently locked UTxO/sponsor keys in utxo_locks.
 */
export function listLockedKeys(db: SqliteDatabase): string[] {
  const rows = db
    .prepare(`SELECT lock_key FROM utxo_locks ORDER BY locked_at ASC, lock_key ASC`)
    .all() as Array<{ lock_key: string }>;

  return rows.map((row) => row.lock_key);
}
