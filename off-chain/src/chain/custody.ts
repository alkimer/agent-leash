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
 * The mnemonics come from an injected `KeyRootSource` (today SQLite, see storage `key_roots`,
 * encrypted at rest with a key outside the database — AL-03).
 *
 * AL-31: `create` distinguishes **initial provisioning** from **opening a previous installation**.
 * With `allowRootCreation: false` a missing root is a hard error instead of a freshly generated
 * mnemonic, so a misconfigured start can never silently derive a second set of keys for addresses
 * that already hold funds.
 *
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

export interface CustodialKeyringOptions {
  /**
   * AL-31. `true` (default) = initial provisioning: a missing root is generated once.
   * `false` = opening an installation that already holds roots: a missing root fails closed.
   */
  allowRootCreation?: boolean;
}

/** Thrown when a root is missing and root creation is disabled (AL-31 fail-closed). */
export class MissingKeyRootError extends Error {
  readonly rootRef: string;
  readonly network: Network;
  constructor(network: Network, rootRef: string) {
    super(
      `Custody root '${rootRef}' is missing for network '${network}' and root creation is ` +
        `disabled: this installation already holds custody roots. Refusing to generate new keys ` +
        `(the existing addresses would become unspendable). Restore the database/backup that ` +
        `contains '${rootRef}' or provision a new installation explicitly.`,
    );
    this.name = 'MissingKeyRootError';
    this.rootRef = rootRef;
    this.network = network;
  }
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

  /**
   * Load the four roots and initialise their wallets.
   * Creates a missing root only when `options.allowRootCreation !== false` (AL-31).
   */
  static async create(
    source: KeyRootSource,
    network: Network,
    options: CustodialKeyringOptions = {},
  ): Promise<CustodialKeyring> {
    const allowRootCreation = options.allowRootCreation !== false;
    const networkId = 0; // devnet and preprod are both testnets
    const wallets = new Map<CustodyRoot, EmbeddedWallet>();
    for (const root of Object.keys(CUSTODY_ROOT_REFS) as CustodyRoot[]) {
      const rootRef = CUSTODY_ROOT_REFS[root];
      const mnemonic = source.ensureKeyRoot(network, rootRef, () => {
        if (!allowRootCreation) {
          throw new MissingKeyRootError(network, rootRef);
        }
        return EmbeddedWallet.generateMnemonic(256).join(' ');
      });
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
