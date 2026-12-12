/**
 * AL-31 — One persistent custody database, resolved the same way from the API, the CLIs and any
 * operational script, no matter which directory the process was started from.
 *
 * Rules
 *   - A relative `DB_PATH` is resolved against the **repository root** (the directory that holds
 *     `off-chain/`), never against `process.cwd()`. `./data/agent-leash.sqlite` therefore always
 *     means `<repo>/data/agent-leash.sqlite`.
 *   - `:memory:` (and the `file::memory:` / `mode=memory` spellings) is an *ephemeral* database:
 *     allowed only for simulation (`CHAIN_MODE=memory`) and injected test stores.
 *   - On a real network an absent, empty, ephemeral or inaccessible value is **rejected before**
 *     the custody keyring is initialised and before the server listens.
 *   - Opening a database that already holds custody roots is an *existing installation*: root
 *     generation is disabled so a misconfiguration can never silently mint a second set of keys.
 *   - Nothing here migrates, copies or overwrites an operator database.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { ErrorCodes, errCode, ok } from '../shared/errors.js';
import type { Network, Result } from '../shared/types.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Canonical location of the custody database, relative to the repository root. */
export const DEFAULT_DB_RELATIVE_PATH = 'data/agent-leash.sqlite';
export const EPHEMERAL_DB_PATH = ':memory:';

export type DbPathKind = 'absent' | 'ephemeral' | 'file';

export interface ResolvedDbPath {
  kind: DbPathKind;
  /** Trimmed raw value as configured (`''` when absent). */
  raw: string;
  /** `':memory:'` for ephemeral, an absolute path for `file`, `''` for absent. */
  path: string;
}

/**
 * Repository root (the directory containing `off-chain/`), derived from this module's own
 * location so it is identical for `src/` (tsx) and `dist/` (compiled) and independent of cwd.
 */
export function repositoryRoot(): string {
  // <repo>/off-chain/{src,dist}/storage/db-path.{ts,js}
  return path.resolve(MODULE_DIR, '../../..');
}

/** Absolute canonical database path, used when no DB_PATH is configured but one is needed. */
export function defaultDbPath(root: string = repositoryRoot()): string {
  return path.resolve(root, DEFAULT_DB_RELATIVE_PATH);
}

function isEphemeralSpelling(value: string): boolean {
  const lower = value.toLowerCase();
  return (
    lower === EPHEMERAL_DB_PATH ||
    lower === 'memory' ||
    lower.startsWith('file::memory:') ||
    lower.includes('mode=memory')
  );
}

/**
 * Resolve a configured `DB_PATH` value without touching the filesystem.
 * `cwd` is accepted only to prove it is irrelevant: relative values resolve against `root`.
 */
export function resolveDbPath(
  raw: string | undefined | null,
  options: { root?: string } = {},
): ResolvedDbPath {
  const root = options.root ?? repositoryRoot();
  const trimmed = (raw ?? '').trim();
  if (trimmed === '') {
    return { kind: 'absent', raw: '', path: '' };
  }
  if (isEphemeralSpelling(trimmed)) {
    return { kind: 'ephemeral', raw: trimmed, path: EPHEMERAL_DB_PATH };
  }
  return { kind: 'file', raw: trimmed, path: path.resolve(root, trimmed) };
}

export type KeyRootInstallState =
  | 'NO_FILE'
  | 'EMPTY'
  | 'PROVISIONED'
  | 'UNREADABLE';

export interface KeyRootInstallation {
  state: KeyRootInstallState;
  /** Custody roots stored for the requested network. */
  rootCount: number;
  rootRefs: string[];
  reason?: string;
}

/**
 * Read-only inspection of a database file: does it already hold custody roots for `network`?
 * Never creates the file and never applies the schema (hence `readonly` + `fileMustExist`).
 */
export function inspectKeyRootInstallation(
  dbPath: string,
  network: Network,
): KeyRootInstallation {
  if (!fs.existsSync(dbPath)) {
    return { state: 'NO_FILE', rootCount: 0, rootRefs: [] };
  }
  let db: Database.Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const table = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'key_roots'`)
      .get() as { name: string } | undefined;
    if (!table) {
      return { state: 'EMPTY', rootCount: 0, rootRefs: [] };
    }
    const rows = db
      .prepare(`SELECT root_ref FROM key_roots WHERE network = ? ORDER BY root_ref`)
      .all(network) as Array<{ root_ref: string }>;
    const rootRefs = rows.map((r) => r.root_ref);
    return {
      state: rootRefs.length > 0 ? 'PROVISIONED' : 'EMPTY',
      rootCount: rootRefs.length,
      rootRefs,
    };
  } catch (error) {
    return {
      state: 'UNREADABLE',
      rootCount: 0,
      rootRefs: [],
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    db?.close();
  }
}

export interface CustodyStorageDecision {
  /** `':memory:'` or an absolute file path. */
  dbPath: string;
  ephemeral: boolean;
  /** `NEW` = initial provisioning; `EXISTING` = a previous installation is being opened. */
  install: 'NEW' | 'EXISTING';
  /** False for `EXISTING`: never generate another set of custody roots. */
  allowRootCreation: boolean;
  rootCount: number;
  rootRefs: string[];
}

/**
 * Decide where the custody database lives and whether root generation is allowed.
 * Fails closed (never falls back to `:memory:`) when persistence is required.
 */
export function resolveCustodyStorage(params: {
  mode: 'memory' | 'devnet' | 'preprod';
  network: Network;
  rawDbPath?: string | undefined | null;
  root?: string;
  /** Defaults to `mode === 'preprod'`. */
  requirePersistent?: boolean;
}): Result<CustodyStorageDecision> {
  const requirePersistent = params.requirePersistent ?? params.mode === 'preprod';
  const resolved = resolveDbPath(params.rawDbPath, { root: params.root });

  if (!requirePersistent) {
    if (resolved.kind === 'file') {
      const check = ensureUsableDbFile(resolved.path);
      if (!check.ok) return check;
      const installation = inspectKeyRootInstallation(resolved.path, params.network);
      return ok(toDecision(resolved.path, false, installation));
    }
    return ok({
      dbPath: EPHEMERAL_DB_PATH,
      ephemeral: true,
      install: 'NEW',
      allowRootCreation: true,
      rootCount: 0,
      rootRefs: [],
    });
  }

  if (resolved.kind === 'absent') {
    return errCode(
      ErrorCodes.DB_PATH_INVALID,
      `DB_PATH is required when CHAIN_MODE=${params.mode}: the custody roots must survive a ` +
        `restart. Set DB_PATH (e.g. ${DEFAULT_DB_RELATIVE_PATH}, resolved against ` +
        `${params.root ?? repositoryRoot()}) and start again.`,
    );
  }
  if (resolved.kind === 'ephemeral') {
    return errCode(
      ErrorCodes.DB_PATH_INVALID,
      `DB_PATH='${resolved.raw}' is an in-memory database and cannot be used with ` +
        `CHAIN_MODE=${params.mode}: every restart would derive different custody keys. ` +
        `Point DB_PATH at a persistent file (e.g. ${DEFAULT_DB_RELATIVE_PATH}).`,
    );
  }

  const usable = ensureUsableDbFile(resolved.path);
  if (!usable.ok) return usable;

  const installation = inspectKeyRootInstallation(resolved.path, params.network);
  if (installation.state === 'UNREADABLE') {
    return errCode(
      ErrorCodes.DB_PATH_INVALID,
      `DB_PATH='${resolved.path}' exists but is not a readable SQLite database ` +
        `(${installation.reason ?? 'unknown reason'}). Refusing to start; no database was modified.`,
    );
  }
  return ok(toDecision(resolved.path, false, installation));
}

function toDecision(
  dbPath: string,
  ephemeral: boolean,
  installation: KeyRootInstallation,
): CustodyStorageDecision {
  const existing = installation.state === 'PROVISIONED';
  return {
    dbPath,
    ephemeral,
    install: existing ? 'EXISTING' : 'NEW',
    allowRootCreation: !existing,
    rootCount: installation.rootCount,
    rootRefs: installation.rootRefs,
  };
}

/**
 * The parent directory must exist (or be creatable) and be writable; an existing file must be
 * readable and writable. Returns the path unchanged — it never creates the database itself.
 */
export function ensureUsableDbFile(dbPath: string): Result<{ dbPath: string }> {
  const dir = path.dirname(dbPath);
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
  } catch (error) {
    return errCode(
      ErrorCodes.DB_PATH_INVALID,
      `DB_PATH='${dbPath}' is not usable: directory '${dir}' is missing or not writable ` +
        `(${error instanceof Error ? error.message : String(error)}).`,
    );
  }
  if (fs.existsSync(dbPath)) {
    try {
      const stat = fs.statSync(dbPath);
      if (stat.isDirectory()) {
        throw new Error('path is a directory');
      }
      fs.accessSync(dbPath, fs.constants.R_OK | fs.constants.W_OK);
    } catch (error) {
      return errCode(
        ErrorCodes.DB_PATH_INVALID,
        `DB_PATH='${dbPath}' exists but is not readable/writable ` +
          `(${error instanceof Error ? error.message : String(error)}).`,
      );
    }
  }
  return ok({ dbPath });
}
