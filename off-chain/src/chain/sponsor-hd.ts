/**
 * C02 HD Sponsor Wallets (CIP-1852 / CIP-19 test-compatible) & Test Distributor.
 *
 * Provides deterministic SHA-256/HMAC-based keyHash and valid Bech32 `addr_test1...`
 * enterprise address derivation per `(network, rootRef, accountIndex)` along
 * `m/1852'/1815'/account'/0/0`, without ever exposing private keys or seeds in
 * public structs.
 */

import { createHash, createHmac } from 'node:crypto';
import {
  ErrorCodes,
  errCode,
  ok,
  type Address,
  type KeyHash,
  type Network,
  type Result,
} from '../shared/index.js';
import { TEST_ACTORS } from '../cli/fixtures.js';
import { decodeTxEnvelope, type InMemoryTxWitness } from './provider.js';
import {
  attachOwnerWitness,
  computeBodyHash,
  type SignedTxResult,
} from './signer.js';

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function bech32Polymod(values: number[]): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i += 1) {
      if ((top >> i) & 1) {
        chk ^= BECH32_GEN[i];
      }
    }
  }
  return chk;
}

function bech32HrpExpand(hrp: string): number[] {
  const ret: number[] = [];
  for (let i = 0; i < hrp.length; i += 1) {
    ret.push(hrp.charCodeAt(i) >> 5);
  }
  ret.push(0);
  for (let i = 0; i < hrp.length; i += 1) {
    ret.push(hrp.charCodeAt(i) & 31);
  }
  return ret;
}

function bech32CreateChecksum(hrp: string, data: number[]): number[] {
  const values = [...bech32HrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0];
  const mod = bech32Polymod(values) ^ 1;
  const ret: number[] = [];
  for (let p = 0; p < 6; p += 1) {
    ret.push((mod >> (5 * (5 - p))) & 31);
  }
  return ret;
}

function convertBits(
  data: Uint8Array,
  fromBits: number,
  toBits: number,
  pad: boolean,
): number[] {
  let acc = 0;
  let bits = 0;
  const ret: number[] = [];
  const maxv = (1 << toBits) - 1;
  for (const value of data) {
    acc = (acc << fromBits) | value;
    bits += fromBits;
    while (bits >= toBits) {
      bits -= toBits;
      ret.push((acc >> bits) & maxv);
    }
  }
  if (pad && bits > 0) {
    ret.push((acc << (toBits - bits)) & maxv);
  }
  return ret;
}

/**
 * Encode a 28-byte (56-hex-char) payment keyHash into a valid CIP-19 Bech32
 * testnet enterprise address (`addr_test1...`, header byte `0x60`).
 */
export function encodeEnterpriseTestnetAddress(keyHash: KeyHash): Address {
  const normalized = keyHash.toLowerCase();
  if (!/^[0-9a-f]{56}$/.test(normalized)) {
    throw new Error(`Invalid 28-byte keyHash hex: ${keyHash}`);
  }
  const keyHashBytes = Buffer.from(normalized, 'hex');
  const payload = Buffer.concat([Buffer.from([0x60]), keyHashBytes]);
  const words = convertBits(payload, 8, 5, true);
  const hrp = 'addr_test';
  const checksum = bech32CreateChecksum(hrp, words);
  return `${hrp}1${[...words, ...checksum].map((d) => BECH32_CHARSET[d]).join('')}`;
}

export interface SponsorAccount {
  network: Network;
  rootRef: string;
  accountIndex: number;
  derivationPath: string;
  keyHash: KeyHash;
  address: Address;
}

export interface SponsorSigner {
  derivePublicAccount(
    network: Network,
    rootRef: string,
    accountIndex: number,
  ): SponsorAccount;
  signAuthorizedOperation(
    operationId: string,
    txCbor: string,
  ): Result<SignedTxResult>;
}

export interface HdSponsorManagerOptions {
  /** Non-secret domain/root key material for deterministic test/devnet derivation. */
  rootMaterial?: string;
  defaultNetwork?: Network;
  defaultRootRef?: string;
  defaultAccountIndex?: number;
}

const RESERVED_ACTOR_KEY_HASHES: ReadonlySet<string> = new Set(
  Object.values(TEST_ACTORS).map((a) => a.keyHash.toLowerCase()),
);

const DISTRIBUTOR_KEY_HASH: KeyHash = createHash('sha256')
  .update('agent-leash:test-distributor:v1')
  .digest('hex')
  .slice(0, 56);

/**
 * Deterministic test-only Distributor actor for funding Sponsor and Treasury
 * accounts via `buildTopUpTx`, distinct from all owners, agents, and sponsors.
 */
export const TEST_DISTRIBUTOR = {
  id: 'DISTRIBUTOR',
  role: 'distributor',
  label: 'Test Top-Up Distributor (TEST ONLY)',
  keyHash: DISTRIBUTOR_KEY_HASH,
  address: encodeEnterpriseTestnetAddress(DISTRIBUTOR_KEY_HASH),
} as const;

interface InternalSponsorRecord {
  account: SponsorAccount;
  /** Internal HMAC signing tag; never exposed in public structs. */
  signingSecret: string;
}

/**
 * Deterministic CIP-1852 / CIP-19 test-compatible HD Sponsor Wallet Manager.
 *
 * Derives `(keyHash, addr_test1...)` per `(network, rootRef, accountIndex)` along
 * `m/1852'/1815'/account'/0/0` using HMAC-SHA256. Never exposes private keys or
 * seeds in any returned `SponsorAccount` or error message.
 */
export class HdSponsorManager implements SponsorSigner {
  private readonly rootMaterial: string;
  private readonly defaultNetwork: Network;
  private readonly defaultRootRef: string;
  private readonly defaultAccountIndex: number;
  private readonly recordsByKeyHash = new Map<KeyHash, InternalSponsorRecord>();

  constructor(options: HdSponsorManagerOptions = {}) {
    this.rootMaterial =
      options.rootMaterial ?? 'agent-leash-hd-sponsor-devnet-v1';
    this.defaultNetwork = options.defaultNetwork ?? 'devnet';
    this.defaultRootRef = options.defaultRootRef ?? 'default-sponsor-root';
    this.defaultAccountIndex = options.defaultAccountIndex ?? 0;
  }

  derivePublicAccount(
    network: Network,
    rootRef: string,
    accountIndex: number,
  ): SponsorAccount {
    if (network !== 'devnet' && network !== 'preprod') {
      throw new Error(`Unsupported network '${String(network)}'`);
    }
    const cleanRootRef = rootRef.trim();
    if (!cleanRootRef) {
      throw new Error('rootRef must be a non-empty string');
    }
    if (!Number.isInteger(accountIndex) || accountIndex < 0) {
      throw new Error(
        `accountIndex must be a non-negative integer, got ${accountIndex}`,
      );
    }

    const derivationPath = `m/1852'/1815'/${accountIndex}'/0/0`;
    let saltCounter = 0;
    let keyHash = '';
    let signingSecret = '';

    while (true) {
      const context =
        saltCounter === 0
          ? `cip1852:${network}:${cleanRootRef}:${derivationPath}`
          : `cip1852:${network}:${cleanRootRef}:${derivationPath}:${saltCounter}`;

      const master = createHmac('sha256', this.rootMaterial)
        .update(context)
        .digest('hex');

      const candidateHash = createHash('sha256')
        .update(`pub:${master}`)
        .digest('hex')
        .slice(0, 56)
        .toLowerCase();

      if (
        !RESERVED_ACTOR_KEY_HASHES.has(candidateHash) &&
        candidateHash !== TEST_DISTRIBUTOR.keyHash.toLowerCase()
      ) {
        keyHash = candidateHash;
        signingSecret = master;
        break;
      }
      saltCounter += 1;
    }

    const account: SponsorAccount = {
      network,
      rootRef: cleanRootRef,
      accountIndex,
      derivationPath,
      keyHash,
      address: encodeEnterpriseTestnetAddress(keyHash),
    };

    this.recordsByKeyHash.set(keyHash, { account, signingSecret });
    return { ...account };
  }

  signAuthorizedOperation(
    operationId: string,
    txCbor: string,
  ): Result<SignedTxResult> {
    if (!operationId || !operationId.trim()) {
      return errCode(
        ErrorCodes.VALIDATION_ERROR,
        'operationId is required for sponsor signing',
      );
    }

    const envelope = decodeTxEnvelope(txCbor);
    if (!envelope) {
      return errCode(
        ErrorCodes.TX_SIGN_FAILED,
        'Cannot sign: invalid transaction envelope',
      );
    }

    // Ensure at least the default account is materialized if nothing was derived yet
    if (this.recordsByKeyHash.size === 0) {
      this.derivePublicAccount(
        this.defaultNetwork,
        this.defaultRootRef,
        this.defaultAccountIndex,
      );
    }

    let matchedRecord: InternalSponsorRecord | undefined;
    for (const reqKey of envelope.body.requiredSigners) {
      const record = this.recordsByKeyHash.get(reqKey.toLowerCase());
      if (record) {
        matchedRecord = record;
        break;
      }
    }

    if (!matchedRecord) {
      return errCode(
        ErrorCodes.TX_SIGN_FAILED,
        'No derived HD sponsor account matches any requiredSigner on transaction',
      );
    }

    const bodyHash = computeBodyHash(txCbor);
    const signature = createHmac('sha256', matchedRecord.signingSecret)
      .update(`${operationId.trim()}:${matchedRecord.account.keyHash}:${bodyHash}`)
      .digest('hex');

    const witness: InMemoryTxWitness = {
      keyHash: matchedRecord.account.keyHash,
      signature,
      role: 'sponsor',
      bodyHash,
    };

    return attachOwnerWitness(txCbor, witness, bodyHash);
  }
}
