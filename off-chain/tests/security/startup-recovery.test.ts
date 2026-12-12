import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CUSTODY_ROOT_REFS, CustodialKeyring } from '../../src/chain/custody.js';
import { ErrorCodes } from '../../src/shared/errors.js';
import {
  createKeyRootCipher,
  inspectKeyRootInstallation,
  isEncryptedKeyRoot,
  resolveCustodyStorage,
  resolveDbPath,
  SqliteMissionStore,
} from '../../src/storage/index.js';

/** 24 words that must never appear in an error, a log line or a backup artifact. */
const SECRET_WORDS =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon ' +
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art';

let tmp = '';

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-leash-t18-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/**
 * T18 — startup configuration: a missing, in-memory or unusable database path.
 *
 * The risk this pins is specific. Custody keys are DERIVED from roots held in the database, so a
 * preprod process that silently starts on an ephemeral or fresh database derives a *different*
 * Treasury, and funds locked under the previous one become unreachable. Every invalid case must
 * therefore refuse to start rather than fall back, and must generate nothing on the way out.
 */
describe('T18 · startup configuration (AL-11 / AL-33)', () => {
  const network = 'preprod' as const;

  it('refuses to start on preprod with no DB_PATH, and generates nothing', () => {
    const decision = resolveCustodyStorage({ mode: 'preprod', network, rawDbPath: undefined, root: tmp });

    expect(decision.ok).toBe(false);
    if (decision.ok) return;
    expect(decision.error.code).toBe(ErrorCodes.DB_PATH_INVALID);
    // The operator is told what to set, not merely that something is wrong.
    expect(decision.error.message).toContain('DB_PATH');
    // Nothing was created while deciding.
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('refuses an in-memory DB_PATH on preprod, under every spelling of it', () => {
    for (const spelling of [':memory:', ' :MEMORY: ', 'file::memory:?cache=shared', 'file:x?mode=memory']) {
      const decision = resolveCustodyStorage({ mode: 'preprod', network, rawDbPath: spelling, root: tmp });
      expect(decision.ok, `spelling ${spelling} must be refused`).toBe(false);
      if (decision.ok) continue;
      expect(decision.error.code).toBe(ErrorCodes.DB_PATH_INVALID);
      // The reason matters: it is not "unsupported", it is that keys would change.
      expect(decision.error.message).toMatch(/custody keys|in-memory/i);
    }
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('refuses a path that is not usable, and leaves the filesystem untouched', () => {
    // A directory where a database file is expected.
    const asDirectory = path.join(tmp, 'not-a-file.sqlite');
    fs.mkdirSync(asDirectory);
    const decision = resolveCustodyStorage({
      mode: 'preprod',
      network,
      rawDbPath: asDirectory,
      root: tmp,
    });
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.error.code).toBe(ErrorCodes.DB_PATH_INVALID);
    // Still a directory: nothing replaced it.
    expect(fs.statSync(asDirectory).isDirectory()).toBe(true);
  });

  it('refuses an existing file that is not a SQLite database, without modifying it', () => {
    const junk = path.join(tmp, 'junk.sqlite');
    fs.writeFileSync(junk, 'this is not a database');
    const before = fs.readFileSync(junk);

    const decision = resolveCustodyStorage({ mode: 'preprod', network, rawDbPath: junk, root: tmp });

    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.error.code).toBe(ErrorCodes.DB_PATH_INVALID);
      expect(decision.error.message).toMatch(/no database was modified|not a readable/i);
    }
    expect(fs.readFileSync(junk)).toEqual(before);
  });

  it('resolves a relative DB_PATH against the repository root, not the working directory', () => {
    // The audit's case: two valid starts launched from DIFFERENT directories must agree on
    // which database they are opening, or the second one provisions a second set of keys.
    const a = resolveDbPath('data/agent-leash.sqlite', { root: tmp });
    const b = resolveDbPath('data/agent-leash.sqlite', { root: tmp });
    expect(a.kind).toBe('file');
    expect(a.path).toBe(b.path);
    expect(path.isAbsolute(a.path)).toBe(true);
    expect(a.path).toBe(path.join(tmp, 'data/agent-leash.sqlite'));
  });

  it('a second valid start opens the existing installation and never provisions again', async () => {
    const dbPath = path.join(tmp, 'data', 'agent-leash.sqlite');

    // First start: nothing exists yet, so provisioning is allowed.
    const first = resolveCustodyStorage({ mode: 'preprod', network, rawDbPath: dbPath, root: tmp });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.install).toBe('NEW');
    expect(first.data.allowRootCreation).toBe(true);
    expect(first.data.ephemeral).toBe(false);

    const store1 = new SqliteMissionStore(first.data.dbPath);
    const keyring1 = await CustodialKeyring.create(store1, network);
    const treasury1 = keyring1.account('treasury', 1);
    const distributor1 = keyring1.distributor();
    store1.close();

    // Second start, as if from another working directory: the same absolute path.
    const second = resolveCustodyStorage({ mode: 'preprod', network, rawDbPath: dbPath, root: tmp });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.install).toBe('EXISTING');
    // This is the guard: a start that found roots must not be allowed to make more.
    expect(second.data.allowRootCreation).toBe(false);
    expect(second.data.rootCount).toBe(Object.keys(CUSTODY_ROOT_REFS).length);

    const store2 = new SqliteMissionStore(second.data.dbPath);
    const keyring2 = await CustodialKeyring.create(store2, network);

    // Same addresses AND the same derivation indexes across the restart.
    expect(keyring2.account('treasury', 1).address).toBe(treasury1.address);
    expect(keyring2.account('treasury', 1).derivationPath).toBe(treasury1.derivationPath);
    expect(keyring2.distributor().address).toBe(distributor1.address);
    store2.close();
  });

  it('never puts key material in the message of a refusal', () => {
    const refusals = [
      resolveCustodyStorage({ mode: 'preprod', network, rawDbPath: undefined, root: tmp }),
      resolveCustodyStorage({ mode: 'preprod', network, rawDbPath: ':memory:', root: tmp }),
    ];
    for (const r of refusals) {
      expect(r.ok).toBe(false);
      if (r.ok) continue;
      expect(r.error.message).not.toMatch(/\b([a-z]{3,8} ){11,}[a-z]{3,8}\b/);
      expect(r.error.message).not.toContain('alkv1');
    }
  });
});

/**
 * T14 — encrypted backup, restore, and the address check that proves the restore worked.
 *
 * A backup of the custody database is a backup of the keys. The acceptance criterion is that the
 * roots are unreadable at rest, that a restore with the right key material derives the SAME
 * addresses (otherwise the backup is worthless), that a restore with the wrong key fails closed
 * instead of deriving a plausible-but-wrong wallet, and that no artifact leaks a seed phrase.
 */
describe('T14 · encrypted backup and restore of the custody roots', () => {
  const network = 'preprod' as const;
  const SECRET = 'f'.repeat(64); // stands in for `openssl rand -hex 32`
  const WRONG_SECRET = '0'.repeat(64);

  const openEncrypted = (dbPath: string, secret: string) =>
    new SqliteMissionStore(dbPath, {
      keyRootCipher: createKeyRootCipher(secret, 'test:KEY_ROOT_SECRET'),
    });

  it('stores the roots encrypted at rest: no seed phrase survives in the database file', async () => {
    const dbPath = path.join(tmp, 'custody.sqlite');
    const store = openEncrypted(dbPath, SECRET);
    const keyring = await CustodialKeyring.create(store, network);
    const treasury = keyring.account('treasury', 1).address;

    const rows = store.db
      .prepare(`SELECT root_ref, mnemonic FROM key_roots WHERE network = ?`)
      .all(network) as Array<{ root_ref: string; mnemonic: string }>;
    expect(rows).toHaveLength(Object.keys(CUSTODY_ROOT_REFS).length);
    for (const row of rows) {
      expect(isEncryptedKeyRoot(row.mnemonic)).toBe(true);
      // An envelope, not words.
      expect(row.mnemonic).not.toMatch(/\b([a-z]{3,8} ){11,}[a-z]{3,8}\b/);
    }
    store.close();

    // The raw bytes on disk must not contain a 24-word phrase either: the check above only
    // looked at the column this code wrote, not at pages SQLite may still hold.
    const raw = fs.readFileSync(dbPath).toString('latin1');
    expect(raw).not.toMatch(/\b([a-z]{3,8} ){23}[a-z]{3,8}\b/);
    expect(treasury).toMatch(/^addr_test1v/);
  });

  it('restores from a file-level backup and derives the very same addresses', async () => {
    const dbPath = path.join(tmp, 'custody.sqlite');
    const store = openEncrypted(dbPath, SECRET);
    const keyring = await CustodialKeyring.create(store, network);
    const before = {
      treasury: keyring.account('treasury', 1).address,
      sponsor: keyring.account('sponsor', 1).address,
      distributor: keyring.distributor().address,
    };
    // SQLite's own backup, which is what db-snapshot.sh performs.
    const backupPath = path.join(tmp, 'backup.sqlite');
    store.db.prepare(`VACUUM INTO ?`).run(backupPath);
    store.close();

    // Simulate losing the original entirely.
    fs.rmSync(dbPath);
    const restoredPath = path.join(tmp, 'restored.sqlite');
    fs.copyFileSync(backupPath, restoredPath);

    const restored = openEncrypted(restoredPath, SECRET);
    const installation = inspectKeyRootInstallation(restoredPath, network);
    expect(installation.state).toBe('PROVISIONED');
    expect(installation.rootCount).toBe(Object.keys(CUSTODY_ROOT_REFS).length);

    const keyring2 = await CustodialKeyring.create(restored, network);
    // The address check: a restore that derived different addresses would be a silent loss
    // of every mission's funds, so this is the assertion that gives the backup its value.
    expect(keyring2.account('treasury', 1).address).toBe(before.treasury);
    expect(keyring2.account('sponsor', 1).address).toBe(before.sponsor);
    expect(keyring2.distributor().address).toBe(before.distributor);
    restored.close();
  });

  it('fails closed on a restore with the wrong key, and leaks neither key nor ciphertext', async () => {
    const dbPath = path.join(tmp, 'custody.sqlite');
    const store = openEncrypted(dbPath, SECRET);
    await CustodialKeyring.create(store, network);
    store.close();

    const wrong = openEncrypted(dbPath, WRONG_SECRET);
    let message = '';
    try {
      await CustodialKeyring.create(wrong, network);
      expect.unreachable('a restore with the wrong key material must not succeed');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    } finally {
      wrong.close();
    }

    // Refuses rather than deriving a plausible-but-wrong wallet.
    expect(message).toMatch(/could not be decrypted|refusing to continue/i);
    // Says nothing it should not: no key material, no ciphertext, no seed phrase.
    expect(message).not.toContain(SECRET);
    expect(message).not.toContain(WRONG_SECRET);
    expect(message).not.toContain('alkv1.');
    expect(message).not.toMatch(/\b([a-z]{3,8} ){11,}[a-z]{3,8}\b/);
  });

  it('migrates a legacy plaintext root to the encrypted envelope without changing the wallet', () => {
    const dbPath = path.join(tmp, 'legacy.sqlite');
    const rootRef = CUSTODY_ROOT_REFS.treasury;

    // A database written before encryption existed: the phrase sitting in plaintext.
    const plain = new SqliteMissionStore(dbPath);
    plain.db
      .prepare(`INSERT INTO key_roots (network, root_ref, mnemonic, created_at) VALUES (?, ?, ?, ?)`)
      .run(network, rootRef, SECRET_WORDS, new Date().toISOString());
    plain.close();

    const encrypted = openEncrypted(dbPath, SECRET);
    const readBack = encrypted.ensureKeyRoot(network, rootRef, () => {
      throw new Error('must reuse the stored root, never generate a new one');
    });
    // Same secret, so the derived wallet is unchanged...
    expect(readBack).toBe(SECRET_WORDS);
    // ...but it is no longer stored in the clear.
    const stored = encrypted.db
      .prepare(`SELECT mnemonic FROM key_roots WHERE network = ? AND root_ref = ?`)
      .get(network, rootRef) as { mnemonic: string };
    expect(isEncryptedKeyRoot(stored.mnemonic)).toBe(true);
    expect(stored.mnemonic).not.toContain('abandon');
    encrypted.close();
  });

  it('the cipher reports its provenance without revealing the key material', () => {
    const cipher = createKeyRootCipher(SECRET, 'KEY_ROOT_SECRET_FILE=/run/secrets/key-root');
    expect(cipher.source).toContain('/run/secrets/key-root');
    expect(cipher.source).not.toContain(SECRET);
    // Too-short material is refused up front rather than silently weakening the KDF.
    expect(() => createKeyRootCipher('short', 'test')).toThrow(/too short/i);
  });
});
