/**
 * C02 Custodial Keyring (ADR-001 D2/D3) — real BIP-39 / CIP-1852 HD keys for the custodial model.
 *
 * Four independent roots (one mnemonic each), so a leak of one does not expose the others:
 *   treasury     one account per client organization (its "ADA disponibles")
 *   sponsor      one account per client organization (fees + collateral)
 *   agent        one account per agent (signs Pay/Delegate only, never holds funds)
 *   distributor  account 0: Agent-Leash stock of tADA used for top-ups
 *
 * Accounts follow m/1852'/1815'/<account>'/0/0 and use enterprise addresses (payment key only).
 * Private keys never leave this module: callers get addresses/key hashes and ask it to sign.
 *
 * The mnemonics come from an injected `KeyRootSource` (today SQLite, see storage `key_roots`).
 * CRUCIAL PENDING IMPROVEMENT: move the roots to a KMS/HSM before handling real value.
 */

import { EmbeddedWallet } from '@meshsdk/core';
import type { Address, KeyHash, Network } from '../shared/index.js';
import { extractPaymentKeyHash } from './mesh-codec.js';

export type CustodyRoot = 'treasury' | 'sponsor' | 'agent' | 'distributor';

export const CUSTODY_ROOT_REFS: Readonly<Record<CustodyRoot, string>> = {
  treasury: 'hd-treasury-v1',
  sponsor: 'hd-sponsor-v1',
  agent: 'hd-agent-v1',
  distributor: 'hd-distributor-v1',
};

export interface KeyRootSource {
  /** Return the root mnemonic (space-separated words), creating it with `generate` once. */
  ensureKeyRoot(network: Network, rootRef: string, generate: () => string): string;
}

export interface CustodyAccount {
  root: CustodyRoot;
  rootRef: string;
  accountIndex: number;
  derivationPath: string;
  address: Address;
  keyHash: KeyHash;
}

export interface CustodySigner {
  root: CustodyRoot;
  accountIndex: number;
}

export function isCustodyRootRef(rootRef: string | null | undefined): boolean {
  return !!rootRef && (Object.values(CUSTODY_ROOT_REFS) as string[]).includes(rootRef);
}

export class CustodialKeyring {
  private readonly wallets: ReadonlyMap<CustodyRoot, EmbeddedWallet>;
  private readonly cache = new Map<string, CustodyAccount>();
  readonly network: Network;

  private constructor(network: Network, wallets: Map<CustodyRoot, EmbeddedWallet>) {
    this.network = network;
    this.wallets = wallets;
  }

  /** Load (or create on first use) the four roots and initialise their wallets. */
  static async create(source: KeyRootSource, network: Network): Promise<CustodialKeyring> {
    const networkId = 0; // devnet and preprod are both testnets
    const wallets = new Map<CustodyRoot, EmbeddedWallet>();
    for (const root of Object.keys(CUSTODY_ROOT_REFS) as CustodyRoot[]) {
      const mnemonic = source.ensureKeyRoot(network, CUSTODY_ROOT_REFS[root], () =>
        EmbeddedWallet.generateMnemonic(256).join(' '),
      );
      const words = mnemonic.trim().split(/\s+/);
      if (words.length < 12) {
        throw new Error(`Key root '${CUSTODY_ROOT_REFS[root]}' is not a valid mnemonic`);
      }
      const wallet = new EmbeddedWallet({ networkId, key: { type: 'mnemonic', words } });
      await wallet.init();
      wallets.set(root, wallet);
    }
    return new CustodialKeyring(network, wallets);
  }

  rootRef(root: CustodyRoot): string {
    return CUSTODY_ROOT_REFS[root];
  }

  /** Public data of one account (address, key hash, path). Deterministic and cached. */
  account(root: CustodyRoot, accountIndex: number): CustodyAccount {
    if (!Number.isInteger(accountIndex) || accountIndex < 0) {
      throw new Error(`accountIndex must be a non-negative integer, got ${accountIndex}`);
    }
    const cacheKey = `${root}:${accountIndex}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;
    const derived = this.walletOf(root).getAccount(accountIndex, 0);
    const address = derived.enterpriseAddressBech32;
    const account: CustodyAccount = {
      root,
      rootRef: CUSTODY_ROOT_REFS[root],
      accountIndex,
      derivationPath: `m/1852'/1815'/${accountIndex}'/0/0`,
      address,
      keyHash: extractPaymentKeyHash(address),
    };
    this.cache.set(cacheKey, account);
    return account;
  }

  /** The distributor (Agent-Leash's tADA stock for top-ups) is account 0 of its own root. */
  distributor(): CustodyAccount {
    return this.account('distributor', 0);
  }

  /** Add one vkey witness per signer to an unsigned (or partially signed) transaction. */
  signTx(txHex: string, signers: ReadonlyArray<CustodySigner>): string {
    const witnesses = signers.map((s) => this.walletOf(s.root).signTx(txHex, s.accountIndex, 0));
    return EmbeddedWallet.addWitnessSets(txHex, witnesses);
  }

  private walletOf(root: CustodyRoot): EmbeddedWallet {
    const wallet = this.wallets.get(root);
    if (!wallet) throw new Error(`Key root '${root}' is not loaded`);
    return wallet;
  }
}
