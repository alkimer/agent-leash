/**
 * AL-31 / AL-03 — one way to open the custody database from a CLI or an operational script.
 *
 * The API (`api/server.ts`) and every CLI resolve the **same** path with `resolveDbPath`
 * (relative values against the repository root, never against the current directory), refuse an
 * ephemeral database, load the key material that decrypts the custody roots from outside the
 * database, and never create roots for an installation that already has them.
 *
 * A recovery CLI must operate on an existing installation: `requireProvisioned` (default) turns a
 * missing file, an empty database or one without custody roots into a clear error instead of a
 * freshly provisioned — and useless — set of keys. Nothing here migrates or overwrites anything.
 */

import path from 'node:path';
import { ErrorCodes, errCode, ok } from '../shared/errors.js';
import type { Network, Result } from '../shared/types.js';
import {
  defaultDbPath,
  ensureUsableDbFile,
  inspectKeyRootInstallation,
  resolveDbPath,
  type KeyRootInstallation,
} from './db-path.js';
import { loadKeyRootCipher, type KeyRootCipherEnv } from './key-roots-crypto.js';
import { SqliteMissionStore } from './repository.js';

export interface OpenCustodyStoreParams {
  network: Network;
  /** Explicit `--db <file>` argument, if the user passed one. */
  dbPath?: string | undefined;
  /** `DB_PATH` value; relative paths resolve against the repository root. */
  rawDbPath?: string | undefined;
  /** Default `true`: the database must already hold custody roots for `network`. */
  requireProvisioned?: boolean;
  env?: KeyRootCipherEnv;
}

export interface OpenedCustodyStore {
  store: SqliteMissionStore;
  dbPath: string;
  installation: KeyRootInstallation;
  /** False whenever the installation already holds roots (AL-31). */
  allowRootCreation: boolean;
  keyRootsEncrypted: boolean;
}

export function openCustodyStore(
  params: OpenCustodyStoreParams,
): Result<OpenedCustodyStore> {
  const requireProvisioned = params.requireProvisioned ?? true;

  const resolved = params.dbPath
    ? { kind: 'file' as const, raw: params.dbPath, path: path.resolve(params.dbPath) }
    : resolveDbPath(params.rawDbPath);

  if (resolved.kind === 'ephemeral') {
    return errCode(
      ErrorCodes.DB_PATH_INVALID,
      `DB_PATH='${resolved.raw}' is an in-memory database: there are no custody keys to operate ` +
        `with. Point DB_PATH (or --db) at the persistent database of the installation.`,
    );
  }
  const dbPath = resolved.kind === 'file' ? resolved.path : defaultDbPath();

  const usable = ensureUsableDbFile(dbPath);
  if (!usable.ok) return usable;

  const installation = inspectKeyRootInstallation(dbPath, params.network);
  if (installation.state === 'UNREADABLE') {
    return errCode(
      ErrorCodes.DB_PATH_INVALID,
      `'${dbPath}' is not a readable SQLite database (${installation.reason ?? 'unknown reason'}).`,
    );
  }
  if (requireProvisioned && installation.state !== 'PROVISIONED') {
    return errCode(
      ErrorCodes.KEY_ROOTS_INCOMPLETE,
      `'${dbPath}' holds no custody roots for network '${params.network}' ` +
        `(${installation.state}). This tool operates on an existing installation and will not ` +
        `create keys: point --db / DB_PATH at the right database or restore a backup.`,
    );
  }

  const cipher = loadKeyRootCipher(params.env ?? (process.env as KeyRootCipherEnv));
  if (!cipher.ok) return cipher;

  const store = new SqliteMissionStore(dbPath, {
    ...(cipher.data ? { keyRootCipher: cipher.data } : {}),
  });
  store.enforceSecretPermissions(dbPath);

  const status = store.keyRootStatus(params.network);
  if (status.encrypted > 0 && cipher.data === null) {
    store.close();
    return errCode(
      ErrorCodes.KEY_ROOT_SECRET_MISSING,
      `'${dbPath}' holds ${status.encrypted} custody root(s) encrypted at rest and no key ` +
        `material is configured. Set KEY_ROOT_SECRET_FILE (a 0600 file) or KEY_ROOT_SECRET ` +
        `before running this tool.`,
    );
  }

  return ok({
    store,
    dbPath,
    installation,
    allowRootCreation: installation.state !== 'PROVISIONED',
    keyRootsEncrypted: status.encrypted > 0,
  });
}
