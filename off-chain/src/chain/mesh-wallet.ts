/**
 * C02 Mesh Wallet — Real Ed25519 MeshWallet loading and partial multi-sig helpers
 * for `devnet` and `preprod`.
 *
 * Keys/mnemonics are read from local gitignored files (`SPONSOR_KEY_FILE`,
 * `AGENT_KEY_DIRECTORY`) and never logged or serialized in public structs.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { MeshWallet } from '@meshsdk/core';
import type { Address, KeyHash } from '../shared/index.js';
import { extractPaymentKeyHash } from './mesh-codec.js';

export interface LoadedMeshWallet {
  wallet: MeshWallet;
  address: Address;
  keyHash: KeyHash;
}

/**
 * Load a `MeshWallet` from a mnemonic file (24 words) or generate one locally
 * at `filePath` if `createIfMissing` is true. Never logs the mnemonic.
 */
export async function loadOrCreateMnemonicWallet(
  filePath: string,
  options: { networkId?: 0 | 1; createIfMissing?: boolean } = {},
): Promise<LoadedMeshWallet> {
  const networkId = options.networkId ?? 0;
  const resolved = resolve(filePath);
  let words: string[];

  if (existsSync(resolved)) {
    const raw = readFileSync(resolved, 'utf8').trim();
    words = raw.split(/\s+/).filter(Boolean);
    if (words.length < 12) {
      throw new Error(`Invalid mnemonic in ${resolved}`);
    }
  } else if (options.createIfMissing) {
    mkdirSync(dirname(resolved), { recursive: true });
    const generated = MeshWallet.brew() as string[];
    words = Array.isArray(generated) ? generated : String(generated).split(/\s+/);
    writeFileSync(resolved, `${words.join(' ')}\n`, { mode: 0o600 });
  } else {
    throw new Error(`Mnemonic file not found: ${resolved}`);
  }

  return loadMnemonicWallet(words, networkId);
}

/**
 * Load a MeshWallet (account 0, base address) straight from mnemonic words, e.g. a wallet whose
 * seed is kept in the `key_roots` table instead of a file.
 */
export async function loadMnemonicWallet(
  words: string[],
  networkId: 0 | 1 = 0,
): Promise<LoadedMeshWallet> {
  if (words.length < 12) throw new Error('Invalid mnemonic: expected at least 12 words');
  const wallet = new MeshWallet({
    networkId,
    key: {
      type: 'mnemonic',
      words,
    },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  const keyHash = extractPaymentKeyHash(address);
  return { wallet, address, keyHash };
}

/**
 * Sign a transaction CBOR hex sequentially with one or more `MeshWallet`s
 * using partial signing (`partialSign = true`).
 */
export async function signMeshTxPartially(
  txHex: string,
  wallets: MeshWallet[],
): Promise<string> {
  let current = txHex;
  for (const wallet of wallets) {
    current = await wallet.signTx(current, true);
  }
  return current;
}
