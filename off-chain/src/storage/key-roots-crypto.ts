/**
 * AL-03 — Encryption at rest for the custody root mnemonics (`key_roots`).
 *
 * The key lives **outside** the database: either `KEY_ROOT_SECRET_FILE` (a file that must not be
 * readable by group/other) or `KEY_ROOT_SECRET`. A copy of the SQLite file — or of a snapshot that
 * only contains it — therefore no longer yields a single seed.
 *
 * Stored format (one opaque string per row, so no schema change is needed and the migration is
 * idempotent: a row is already encrypted iff it starts with the prefix):
 *
 *     alkv1.<base64 iv>.<base64 authTag>.<base64 ciphertext>
 *
 * AES-256-GCM with the row's own identity (`network|root_ref`) as additional authenticated data,
 * so a ciphertext cannot be moved between rows or networks. The key is derived with scrypt, which
 * accepts both a 32-byte hex secret and a passphrase.
 *
 * Nothing in this module ever logs, returns or formats a mnemonic or the key material.
 *
 * Still pending for real value (not covered here): KMS/HSM custody of the key, encrypted offline
 * backups, rotation and incident response — see the report and ADR-001 §3.
 */

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import fs from 'node:fs';
import { ErrorCodes, errCode, ok } from '../shared/errors.js';
import type { Network, Result } from '../shared/types.js';

export const KEY_ROOT_CIPHER_PREFIX = 'alkv1.';
const KDF_SALT = 'agent-leash:key_roots:v1';
const KEY_LENGTH = 32;
const IV_LENGTH = 12;

export interface KeyRootCipher {
  /** Human-readable provenance of the key material. Never contains the key itself. */
  readonly source: string;
  encrypt(network: Network, rootRef: string, mnemonic: string): string;
  decrypt(network: Network, rootRef: string, stored: string): string;
}

/** True when a stored `key_roots.mnemonic` value is in the encrypted envelope format. */
export function isEncryptedKeyRoot(stored: string): boolean {
  return stored.startsWith(KEY_ROOT_CIPHER_PREFIX);
}

function aad(network: Network, rootRef: string): Buffer {
  return Buffer.from(`${network}|${rootRef}`, 'utf8');
}

function deriveKey(secret: Buffer): Buffer {
  return scryptSync(secret, KDF_SALT, KEY_LENGTH, { N: 16384, r: 8, p: 1 });
}

/** Build a cipher from raw secret material (already read from file or environment). */
export function createKeyRootCipher(secret: string, source: string): KeyRootCipher {
  const material = secret.trim();
  if (material.length < 16) {
    throw new Error(
      `Key material from ${source} is too short (needs at least 16 characters; 32 random bytes in hex is the recommended value)`,
    );
  }
  const key = deriveKey(Buffer.from(material, 'utf8'));
  return {
    source,
    encrypt(network, rootRef, mnemonic) {
      const iv = randomBytes(IV_LENGTH);
      const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      cipher.setAAD(aad(network, rootRef));
      const ciphertext = Buffer.concat([
        cipher.update(Buffer.from(mnemonic, 'utf8')),
        cipher.final(),
      ]);
      return [
        KEY_ROOT_CIPHER_PREFIX.slice(0, -1),
        iv.toString('base64'),
        cipher.getAuthTag().toString('base64'),
        ciphertext.toString('base64'),
      ].join('.');
    },
    decrypt(network, rootRef, stored) {
      if (!isEncryptedKeyRoot(stored)) {
        return stored;
      }
      const parts = stored.split('.');
      if (parts.length !== 4) {
        throw new Error(`Key root '${rootRef}' has a malformed encrypted envelope`);
      }
      const iv = Buffer.from(parts[1]!, 'base64');
      const tag = Buffer.from(parts[2]!, 'base64');
      const ciphertext = Buffer.from(parts[3]!, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      decipher.setAAD(aad(network, rootRef));
      decipher.setAuthTag(tag);
      try {
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      } catch {
        // Never echo ciphertext or key material in the message.
        throw new Error(
          `Key root '${rootRef}' (${network}) could not be decrypted with the configured key material (${source}). ` +
            `Wrong key or tampered row; refusing to continue.`,
        );
      }
    },
  };
}

export interface KeyRootCipherEnv {
  KEY_ROOT_SECRET_FILE?: string | undefined;
  KEY_ROOT_SECRET?: string | undefined;
}

/**
 * Load the cipher from the environment.
 *   - nothing configured  → `ok(null)`: plaintext-compatible mode (simulation / tests only).
 *   - configured but unusable (missing file, loose permissions, too short) → error (fail closed).
 */
export function loadKeyRootCipher(
  env: KeyRootCipherEnv = process.env as KeyRootCipherEnv,
): Result<KeyRootCipher | null> {
  const file = env.KEY_ROOT_SECRET_FILE?.trim();
  if (file) {
    if (!fs.existsSync(file)) {
      return errCode(
        ErrorCodes.KEY_ROOT_SECRET_MISSING,
        `KEY_ROOT_SECRET_FILE='${file}' does not exist. Create it with restrictive permissions ` +
          `(\`umask 077; openssl rand -hex 32 > ${file}\`) and keep an offline copy: without it ` +
          `the encrypted custody roots cannot be decrypted.`,
      );
    }
    const mode = fs.statSync(file).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      return errCode(
        ErrorCodes.KEY_ROOT_SECRET_MISSING,
        `KEY_ROOT_SECRET_FILE='${file}' has permissions ${mode.toString(8)}; it must not be ` +
          `readable by group or others. Run \`chmod 600 ${file}\`.`,
      );
    }
    const secret = fs.readFileSync(file, 'utf8');
    try {
      return ok(createKeyRootCipher(secret, `KEY_ROOT_SECRET_FILE=${file}`));
    } catch (error) {
      return errCode(
        ErrorCodes.KEY_ROOT_SECRET_MISSING,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  const inline = env.KEY_ROOT_SECRET?.trim();
  if (inline) {
    try {
      return ok(createKeyRootCipher(inline, 'KEY_ROOT_SECRET'));
    } catch (error) {
      return errCode(
        ErrorCodes.KEY_ROOT_SECRET_MISSING,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  return ok(null);
}

/** Error returned when a row is encrypted but no key material is configured. */
export function keyRootCipherRequired(network: Network, rootRef: string): Error {
  return new Error(
    `Key root '${rootRef}' (${network}) is encrypted at rest but no key material is configured. ` +
      `Set KEY_ROOT_SECRET_FILE (preferred) or KEY_ROOT_SECRET before opening this database.`,
  );
}

/** Constant-time comparison of two mnemonics, used to compare without logging them. */
export function sameSecret(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}
