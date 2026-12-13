/**
 * C02 Chain Providers — InMemoryChainProvider (deterministic local ledger) and
 * DemeterBlockfrostProvider (Blockfrost-compatible Demeter / Yaci Store adapter).
 */

import { createHash } from 'node:crypto';
import {
  ErrorCodes,
  createApiError,
  errCode,
  ok,
  type Address,
  type AddressTxSummary,
  type ApiError,
  type ChainPort,
  type ChainUtxo,
  type ConfirmedTx,
  type EvalResult,
  type KeyHash,
  type Lovelace,
  type Network,
  type OutRef,
  type Result,
  type TxStatus,
} from '../shared/index.js';
import {
  DEFAULT_SCRIPT_ADDRESS,
  resolveChainMode,
  type CanonicalChainMode,
  type ChainMode,
} from './codec.js';
import type { Cip20Metadata } from './cip20.js';

export type { CanonicalChainMode, ChainMode } from './codec.js';

export type ConfirmedTxWithMetadata = ConfirmedTx & {
  metadata?: Cip20Metadata;
};

function cloneCip20Metadata(metadata: Cip20Metadata): Cip20Metadata {
  return {
    '674': {
      msg: [...metadata['674'].msg],
    },
  };
}

function parseCip20MetadataPayload(value: unknown): Cip20Metadata | undefined {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const label674 = record['674'];
  if (!label674 || typeof label674 !== 'object') {
    return undefined;
  }
  const msg = (label674 as Record<string, unknown>).msg;
  if (!Array.isArray(msg) || !msg.every((item) => typeof item === 'string')) {
    return undefined;
  }
  return {
    '674': {
      msg: [...msg],
    },
  };
}

/**
 * Extract CIP-20 metadata (`674`) from a confirmed transaction if present.
 */
export function extractCip20Metadata(
  confirmedTx: ConfirmedTx | null | undefined,
): Cip20Metadata | undefined {
  if (!confirmedTx) {
    return undefined;
  }
  return parseCip20MetadataPayload((confirmedTx as ConfirmedTxWithMetadata).metadata);
}

export interface InMemoryTxBody {
  kind: 'CREATE_ROOT' | 'PAY' | 'DELEGATE' | 'CLOSE' | 'TOP_UP';
  inputs: OutRef[];
  outputs: Array<{
    address: Address;
    lovelace: Lovelace;
    assets: Record<string, Lovelace>;
    inlineDatumCbor?: string;
    scriptRef?: string;
  }>;
  mint: Record<string, string>;
  fee: Lovelace;
  requiredSigners: KeyHash[];
  validityStartSlot?: number;
  validityEndSlot?: number;
  metadata?: Cip20Metadata;
}

export interface InMemoryTxWitness {
  keyHash: KeyHash;
  signature: string;
  role: string;
  bodyHash: string;
}

export interface InMemoryTxEnvelope {
  format: 'agent-leash-inmem-v1';
  txHash: string;
  bodyHash: string;
  body: InMemoryTxBody;
  witnesses: InMemoryTxWitness[];
}

export class ChainAdapterError extends Error {
  readonly code: string;
  readonly apiError: ApiError;

  constructor(code: string, message: string, retryable?: boolean) {
    super(message);
    this.name = 'ChainAdapterError';
    this.code = code;
    this.apiError = createApiError(code, message, retryable);
  }
}

export function encodeTxEnvelope(envelope: InMemoryTxEnvelope): string {
  return Buffer.from(JSON.stringify(envelope), 'utf8').toString('hex');
}

export function decodeTxEnvelope(txCbor: string): InMemoryTxEnvelope | null {
  try {
    const trimmed = txCbor.trim();
    const jsonText = trimmed.startsWith('{')
      ? trimmed
      : Buffer.from(trimmed, 'hex').toString('utf8');
    const parsed = JSON.parse(jsonText) as Partial<InMemoryTxEnvelope>;
    if (
      parsed.format !== 'agent-leash-inmem-v1' ||
      typeof parsed.txHash !== 'string' ||
      typeof parsed.bodyHash !== 'string' ||
      !parsed.body ||
      !Array.isArray(parsed.body.inputs) ||
      !Array.isArray(parsed.body.outputs)
    ) {
      return null;
    }
    return parsed as InMemoryTxEnvelope;
  } catch {
    return null;
  }
}

function outRefKey(ref: OutRef): string {
  return `${ref.txHash.toLowerCase()}#${ref.outputIndex}`;
}

function cloneUtxo(utxo: ChainUtxo): ChainUtxo {
  return {
    ref: { txHash: utxo.ref.txHash, outputIndex: utxo.ref.outputIndex },
    address: utxo.address,
    lovelace: utxo.lovelace,
    assets: { ...utxo.assets },
    inlineDatumCbor: utxo.inlineDatumCbor,
    scriptRef: utxo.scriptRef,
  };
}

export interface InMemoryChainOptions {
  network?: Network;
  scriptAddress?: Address;
  initialTimeMs?: number;
  initialSlot?: number;
}

const DEFAULT_PROTOCOL_PARAMS = {
  minFeeA: 44,
  minFeeB: 155381,
  maxTxSize: 16384,
  maxValSize: 5000,
  coinsPerUtxoByte: 4310,
  collateralPercentage: 150,
  maxCollateralInputs: 3,
  priceMem: 0.0577,
  priceStep: 0.0000721,
};

/**
 * Deterministic in-memory Cardano UTxO ledger for local, unit, and integration tests
 * without requiring Yaci DevKit or Demeter.
 */
export class InMemoryChainProvider implements ChainPort {
  private readonly network: Network;
  private readonly scriptAddress: Address;
  private readonly utxos = new Map<string, ChainUtxo>();
  private readonly spentRefs = new Set<string>();
  /** Outputs that were created and later spent, kept so historical reads stay possible. */
  private readonly historicalOutputs = new Map<string, ChainUtxo>();
  private readonly confirmedTxs = new Map<string, ConfirmedTxWithMetadata>();
  private readonly statusOverrides = new Map<string, TxStatus>();
  private currentTimeMs: number;
  private currentSlot: number;
  private seedCounter = 0;
  private blockCounter = 1;

  constructor(options: InMemoryChainOptions = {}) {
    this.network = options.network ?? 'devnet';
    this.scriptAddress = options.scriptAddress ?? DEFAULT_SCRIPT_ADDRESS;
    this.currentTimeMs = options.initialTimeMs ?? 1_700_000_000_000;
    this.currentSlot = options.initialSlot ?? 100_000;
  }

  /** Advance simulated chain time and slot proportionally (1000ms = 1 slot). */
  advanceTime(ms: number): { slot: number; timeMs: number } {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new ChainAdapterError(
        ErrorCodes.VALIDATION_ERROR,
        'advanceTime(ms) requires a non-negative finite number',
      );
    }
    this.currentTimeMs += ms;
    this.currentSlot += Math.floor(ms / 1000);
    return { slot: this.currentSlot, timeMs: this.currentTimeMs };
  }

  /** Seed a funded UTxO at any address (e.g. owner or sponsor). */
  seedAddressUtxo(
    address: Address,
    lovelace: Lovelace,
    assets: Record<string, Lovelace> = {},
    ref?: OutRef,
    inlineDatumCbor?: string,
  ): ChainUtxo {
    this.seedCounter += 1;
    const resolvedRef: OutRef = ref ?? {
      txHash: createHash('sha256')
        .update(`seed:${this.seedCounter}:${address}:${lovelace}`)
        .digest('hex'),
      outputIndex: 0,
    };
    const key = outRefKey(resolvedRef);
    if (this.utxos.has(key) || this.spentRefs.has(key)) {
      throw new ChainAdapterError(
        ErrorCodes.VALIDATION_ERROR,
        `UTxO ${key} already exists or was spent`,
      );
    }
    const utxo: ChainUtxo = {
      ref: resolvedRef,
      address,
      lovelace,
      assets: { ...assets },
      inlineDatumCbor,
    };
    this.utxos.set(key, utxo);
    return cloneUtxo(utxo);
  }

  /** Override transaction status for testing PENDING / UNKNOWN / REJECTED reconciliation. */
  setTxStatusOverride(txHash: string, status: TxStatus | null): void {
    if (status === null) {
      this.statusOverrides.delete(txHash);
    } else {
      this.statusOverrides.set(txHash, status);
    }
  }

  /**
   * Simulate an *external* spend of `ref` (a close or a payment made outside this engine).
   * The output stays in the historical record but leaves the live UTxO set (T07).
   */
  spendExternally(ref: OutRef): void {
    const key = outRefKey(ref);
    const existing = this.utxos.get(key);
    if (!existing) {
      throw new ChainAdapterError(
        ErrorCodes.VALIDATION_ERROR,
        `Cannot spend unknown UTxO ${key}`,
      );
    }
    this.historicalOutputs.set(key, cloneUtxo(existing));
    this.utxos.delete(key);
    this.spentRefs.add(key);
  }

  /** The output as it was created, spent or not. Mirrors the real provider's semantics. */
  async getHistoricalOutput(ref: OutRef): Promise<ChainUtxo | null> {
    const key = outRefKey(ref);
    const live = this.utxos.get(key);
    if (live) {
      return cloneUtxo(live);
    }
    const historical = this.historicalOutputs.get(key);
    return historical ? cloneUtxo(historical) : null;
  }

  async getOutputState(
    ref: OutRef,
  ): Promise<{ state: OutputState; utxo: ChainUtxo | null }> {
    const key = outRefKey(ref);
    const live = this.utxos.get(key);
    if (live) {
      return { state: 'UNSPENT', utxo: cloneUtxo(live) };
    }
    if (this.spentRefs.has(key)) {
      const historical = this.historicalOutputs.get(key);
      return { state: 'SPENT', utxo: historical ? cloneUtxo(historical) : null };
    }
    return { state: 'UNKNOWN', utxo: null };
  }

  /** The output only if it is still unspent. */
  async getUnspentOutput(ref: OutRef): Promise<ChainUtxo | null> {
    const { state, utxo } = await this.getOutputState(ref);
    return state === 'UNSPENT' ? utxo : null;
  }

  async getUtxo(ref: OutRef): Promise<ChainUtxo | null> {
    return this.getUnspentOutput(ref);
  }

  async listScriptUtxos(): Promise<ChainUtxo[]> {
    const result: ChainUtxo[] = [];
    for (const utxo of this.utxos.values()) {
      if (utxo.address === this.scriptAddress) {
        result.push(cloneUtxo(utxo));
      }
    }
    return result;
  }

  async listAddressUtxos(address: Address): Promise<ChainUtxo[]> {
    const result: ChainUtxo[] = [];
    for (const utxo of this.utxos.values()) {
      if (utxo.address === address) {
        result.push(cloneUtxo(utxo));
      }
    }
    return result;
  }

  async listAddressTransactions(address: Address, limit = 25): Promise<AddressTxSummary[]> {
    const txs = [...this.confirmedTxs.values()].reverse();
    const out: AddressTxSummary[] = [];
    for (const tx of txs) {
      let sent = 0n;
      for (const ref of tx.spendInputs ?? tx.inputs) {
        const key = outRefKey(ref);
        const spent = this.historicalOutputs.get(key) ?? this.utxos.get(key);
        if (spent?.address === address) {
          sent += BigInt(spent.lovelace);
        }
      }
      let received = 0n;
      const counterparties: Address[] = [];
      const seenCp = new Set<string>();
      for (const o of tx.outputs) {
        if (o.address === address) {
          received += BigInt(o.lovelace);
        } else if (!seenCp.has(o.address)) {
          seenCp.add(o.address);
          counterparties.push(o.address);
        }
      }
      if (sent === 0n && received === 0n) continue;
      out.push({
        txHash: tx.txHash,
        blockTimeMs: tx.confirmedAt ? Date.parse(tx.confirmedAt) : undefined,
        receivedLovelace: received.toString(),
        sentLovelace: sent.toString(),
        netLovelace: (received - sent).toString(),
        fee: tx.fee,
        counterparties,
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  async protocolParams(): Promise<unknown> {
    return { ...DEFAULT_PROTOCOL_PARAMS };
  }

  async chainTip(): Promise<{ slot: number; timeMs: number; block?: string }> {
    return {
      slot: this.currentSlot,
      timeMs: this.currentTimeMs,
      block: this.currentBlockHash(),
    };
  }

  async evaluate(txCbor: string): Promise<EvalResult> {
    const envelope = decodeTxEnvelope(txCbor);
    if (!envelope) {
      return { ok: false, error: 'Invalid transaction payload' };
    }

    const validationError = this.validateEnvelope(envelope);
    if (validationError) {
      return { ok: false, error: validationError };
    }

    return {
      ok: true,
      exUnits: [
        {
          purpose: 'spend',
          index: 0,
          mem: 180_000,
          steps: 52_000_000,
        },
      ],
    };
  }

  async submit(txCbor: string): Promise<string> {
    const envelope = decodeTxEnvelope(txCbor);
    if (!envelope) {
      throw new ChainAdapterError(
        ErrorCodes.TX_SUBMIT_FAILED,
        'Invalid transaction payload for in-memory submission',
      );
    }

    const validationError = this.validateEnvelope(envelope);
    if (validationError) {
      throw new ChainAdapterError(ErrorCodes.TX_SUBMIT_FAILED, validationError);
    }

    // Spend inputs atomically (single-input spend enforced)
    for (const inputRef of envelope.body.inputs) {
      const key = outRefKey(inputRef);
      const consumed = this.utxos.get(key);
      if (consumed) {
        this.historicalOutputs.set(key, cloneUtxo(consumed));
      }
      this.utxos.delete(key);
      this.spentRefs.add(key);
    }

    // Produce outputs
    const createdOutputs: ChainUtxo[] = [];
    envelope.body.outputs.forEach((out, idx) => {
      const utxo: ChainUtxo = {
        ref: { txHash: envelope.txHash, outputIndex: idx },
        address: out.address,
        lovelace: out.lovelace,
        assets: { ...out.assets },
        inlineDatumCbor: out.inlineDatumCbor,
        scriptRef: out.scriptRef,
      };
      this.utxos.set(outRefKey(utxo.ref), utxo);
      createdOutputs.push(cloneUtxo(utxo));
    });

    this.blockCounter += 1;
    const blockHash = this.currentBlockHash();
    this.confirmedTxs.set(envelope.txHash, {
      txHash: envelope.txHash,
      network: this.network,
      inputs: envelope.body.inputs.map((r) => ({ ...r })),
      spendInputs: envelope.body.inputs.map((r) => ({ ...r })),
      referenceInputs: [],
      collateralInputs: [],
      outputs: createdOutputs,
      collateralOutputs: [],
      fee: envelope.body.fee,
      validContract: true,
      mint: { ...envelope.body.mint },
      inputsComplete: true,
      outputsComplete: true,
      validityStartSlot: envelope.body.validityStartSlot,
      validityEndSlot: envelope.body.validityEndSlot,
      block: blockHash,
      slot: this.currentSlot,
      confirmedAt: new Date(this.currentTimeMs).toISOString(),
      ...(envelope.body.metadata
        ? { metadata: cloneCip20Metadata(envelope.body.metadata) }
        : {}),
    });

    return envelope.txHash;
  }

  async transactionStatus(hash: string): Promise<TxStatus> {
    const override = this.statusOverrides.get(hash);
    if (override) {
      return override;
    }
    if (this.confirmedTxs.has(hash)) {
      return 'CONFIRMED';
    }
    return 'NOT_FOUND';
  }

  async getConfirmedTx(hash: string): Promise<ConfirmedTxWithMetadata | null> {
    const tx = this.confirmedTxs.get(hash);
    if (!tx) {
      return null;
    }
    return {
      ...tx,
      inputs: tx.inputs.map((i) => ({ ...i })),
      ...(tx.spendInputs ? { spendInputs: tx.spendInputs.map((i) => ({ ...i })) } : {}),
      ...(tx.referenceInputs ? { referenceInputs: tx.referenceInputs.map((i) => ({ ...i })) } : {}),
      ...(tx.collateralInputs ? { collateralInputs: tx.collateralInputs.map((i) => ({ ...i })) } : {}),
      outputs: tx.outputs.map(cloneUtxo),
      ...(tx.collateralOutputs ? { collateralOutputs: tx.collateralOutputs.map(cloneUtxo) } : {}),
      ...(tx.mint ? { mint: { ...tx.mint } } : {}),
      ...(tx.metadata ? { metadata: cloneCip20Metadata(tx.metadata) } : {}),
    };
  }

  private currentBlockHash(): string {
    return createHash('sha256')
      .update(`block:${this.blockCounter}`)
      .digest('hex');
  }

  private validateEnvelope(envelope: InMemoryTxEnvelope): string | null {
    const { body, witnesses } = envelope;
    if (body.inputs.length === 0) {
      return 'Transaction must have at least one input';
    }

    // Check duplicate inputs, unspent availability, and sum input lovelace
    const seenKeys = new Set<string>();
    let inputSum = 0n;
    for (const inputRef of body.inputs) {
      const key = outRefKey(inputRef);
      if (seenKeys.has(key)) {
        return `Duplicate input detected (double-spend): ${key}`;
      }
      seenKeys.add(key);

      if (this.spentRefs.has(key)) {
        return `Input already spent (double-spend): ${key}`;
      }
      const utxo = this.utxos.get(key);
      if (!utxo) {
        return `Input UTxO not found: ${key}`;
      }
      inputSum += BigInt(utxo.lovelace);
    }

    if (body.outputs.length === 0) {
      return 'Transaction must have at least one output';
    }

    let outputSum = 0n;
    for (let i = 0; i < body.outputs.length; i += 1) {
      const out = body.outputs[i];
      if (!/^[1-9][0-9]*$/.test(out.lovelace)) {
        return `Output #${i} has invalid lovelace amount: ${out.lovelace}`;
      }
      outputSum += BigInt(out.lovelace);
    }

    if (!/^[0-9]+$/.test(body.fee)) {
      return `Invalid transaction fee: ${body.fee}`;
    }
    const feeBig = BigInt(body.fee);
    if (inputSum !== outputSum + feeBig) {
      return `Lovelace conservation violated: inputs=${inputSum}, outputs=${outputSum}, fee=${feeBig}`;
    }

    // Check validity slot bounds
    if (
      body.validityStartSlot !== undefined &&
      this.currentSlot < body.validityStartSlot
    ) {
      return `Transaction not yet valid: slot ${this.currentSlot} < ${body.validityStartSlot}`;
    }
    if (
      body.validityEndSlot !== undefined &&
      this.currentSlot > body.validityEndSlot
    ) {
      return `Transaction expired: slot ${this.currentSlot} > ${body.validityEndSlot}`;
    }

    // Check required signers
    const witnessKeys = new Set(witnesses.map((w) => w.keyHash));
    for (const reqKey of body.requiredSigners) {
      if (!witnessKeys.has(reqKey)) {
        return `Missing required signer witness: ${reqKey}`;
      }
    }

    // Verify all witnesses match the envelope bodyHash
    for (const witness of witnesses) {
      if (witness.bodyHash !== envelope.bodyHash) {
        return `Witness bodyHash mismatch for ${witness.keyHash}`;
      }
    }

    return null;
  }
}

/**
 * Shared contract 2 of the remediation brief: an output is either current, spent or
 * unknown. A historical output must never be read as a live one (AL-07).
 */
export type OutputState = 'UNSPENT' | 'SPENT' | 'UNKNOWN';

/** Blockfrost-compatible transaction output payload (Dolos / minibf / Yaci Store). */
interface BlockfrostTxOutput {
  address: string;
  amount: Array<{ unit: string; quantity: string }>;
  output_index: number;
  inline_datum?: string | null;
  reference_script_hash?: string | null;
  /** Hash of the transaction that consumed this output, when the adapter exposes it. */
  consumed_by_tx?: string | null;
  collateral?: boolean;
}

export interface DemeterBlockfrostOptions {
  indexerUrl: string;
  apiKey?: string;
  network?: Network;
  scriptAddress?: Address;
  timeoutMs?: number;
  /** Items per page when walking a paginated listing (Blockfrost caps `count` at 100). */
  pageSize?: number;
  /** Safety bound on pages walked per listing; exceeding it is an error, not a truncation. */
  maxPages?: number;
}

/** Blockfrost-compatible adapters cap `count` at 100 items per page. */
export const BLOCKFROST_MAX_PAGE_SIZE = 100;

/**
 * Blockfrost-compatible Demeter / Yaci Store provider implementing `ChainPort` via `fetch`.
 */
export class DemeterBlockfrostProvider implements ChainPort {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly network: Network;
  private readonly scriptAddress: Address;
  private readonly timeoutMs: number;
  private readonly pageSize: number;
  private readonly maxPages: number;

  constructor(options: DemeterBlockfrostOptions) {
    const url = options.indexerUrl.trim().replace(/\/+$/, '');
    const key = (options.apiKey ?? '').trim();
    if (!url) {
      throw new ChainAdapterError(
        ErrorCodes.CHAIN_UNAVAILABLE,
        'INDEXER_URL is not configured for DemeterBlockfrostProvider',
      );
    }
    if ((options.network ?? 'preprod') === 'preprod' && !key) {
      throw new ChainAdapterError(
        ErrorCodes.CHAIN_UNAVAILABLE,
        'DEMETER_API_KEY is required for preprod DemeterBlockfrostProvider',
      );
    }
    this.baseUrl = url;
    this.apiKey = key;
    this.network = options.network ?? 'preprod';
    this.scriptAddress = options.scriptAddress ?? DEFAULT_SCRIPT_ADDRESS;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.pageSize = Math.min(
      Math.max(options.pageSize ?? BLOCKFROST_MAX_PAGE_SIZE, 1),
      BLOCKFROST_MAX_PAGE_SIZE,
    );
    this.maxPages = Math.max(options.maxPages ?? 50, 1);
  }

  /**
   * The output `ref` as it was *created*, spent or not. `/txs/{hash}/utxos` returns the
   * historical outputs of a transaction, so this must never be used to decide whether a
   * mission is still live — use `getUnspentOutput` for that (AL-07).
   */
  async getHistoricalOutput(ref: OutRef): Promise<ChainUtxo | null> {
    const out = await this.fetchTxOutput(ref);
    return out ? mapBlockfrostOutputToChainUtxo(ref, out) : null;
  }

  /**
   * Classify `ref` as UNSPENT / SPENT / UNKNOWN.
   *
   * Positive evidence first: `consumed_by_tx` on the historical output (exposed by the
   * Dolos/minibf adapter in use) proves the output was spent. When the adapter omits the
   * field we fall back to the current UTxO set of the holding address. A transport error
   * or a missing transaction yields UNKNOWN, never a silent "still live".
   */
  async getOutputState(ref: OutRef): Promise<{
    state: OutputState;
    utxo: ChainUtxo | null;
    consumedByTx?: string;
  }> {
    let out: BlockfrostTxOutput | null;
    try {
      out = await this.fetchTxOutput(ref);
    } catch {
      return { state: 'UNKNOWN', utxo: null };
    }
    if (!out) {
      // The transaction itself is not indexed (yet): unknown, not spent.
      return { state: 'UNKNOWN', utxo: null };
    }

    const utxo = mapBlockfrostOutputToChainUtxo(ref, out);

    if (typeof out.consumed_by_tx === 'string' && out.consumed_by_tx.length > 0) {
      // Preserve the spending hash for reconciliation only when it is well formed.
      if (!/^[0-9a-f]{64}$/i.test(out.consumed_by_tx)) {
        return { state: 'UNKNOWN', utxo };
      }
      return { state: 'SPENT', utxo, consumedByTx: out.consumed_by_tx.toLowerCase() };
    }

    if (out.consumed_by_tx === null) {
      // The adapter answered explicitly: created and not consumed.
      return { state: 'UNSPENT', utxo };
    }

    // The adapter does not expose consumption; cross-check the address UTxO set.
    try {
      const live = await this.listAddressUtxos(utxo.address);
      const stillThere = live.some(
        (u) =>
          u.ref.txHash.toLowerCase() === ref.txHash.toLowerCase() &&
          u.ref.outputIndex === ref.outputIndex,
      );
      return { state: stillThere ? 'UNSPENT' : 'SPENT', utxo };
    } catch {
      return { state: 'UNKNOWN', utxo };
    }
  }

  /** The output `ref` only if it is provably still unspent; `null` otherwise. */
  async getUnspentOutput(ref: OutRef): Promise<ChainUtxo | null> {
    const { state, utxo } = await this.getOutputState(ref);
    return state === 'UNSPENT' ? utxo : null;
  }

  /**
   * `ChainPort.getUtxo` means "the live UTxO", so it resolves to `getUnspentOutput`.
   * Callers that genuinely want a historical output must ask for it explicitly.
   */
  async getUtxo(ref: OutRef): Promise<ChainUtxo | null> {
    return this.getUnspentOutput(ref);
  }

  /**
   * All outputs created by `txHash` (spent or not). Used to resolve inputs when
   * a builder only knows the transaction hash. Returns `[]` if the tx is unknown.
   */
  async getTxOutputs(txHash: string): Promise<ChainUtxo[]> {
    const res = await this.requestJson<{ outputs?: BlockfrostTxOutput[] }>(
      `/txs/${txHash}/utxos`,
      { allow404: true },
    );

    if (!res || !Array.isArray(res.outputs)) {
      return [];
    }
    return res.outputs.map((out) =>
      mapBlockfrostOutputToChainUtxo({ txHash, outputIndex: out.output_index }, out),
    );
  }

  private async fetchTxOutput(ref: OutRef): Promise<BlockfrostTxOutput | null> {
    const res = await this.requestJson<{ outputs?: BlockfrostTxOutput[] }>(
      `/txs/${ref.txHash}/utxos`,
      { allow404: true },
    );
    if (!res || !Array.isArray(res.outputs)) {
      return null;
    }
    return res.outputs.find((o) => o.output_index === ref.outputIndex) ?? null;
  }

  async listScriptUtxos(): Promise<ChainUtxo[]> {
    return this.listAddressUtxos(this.scriptAddress);
  }

  /**
   * Current UTxO set of `address`, paginated (AL-18). Blockfrost-compatible adapters cap a
   * page at `count` items, so a single request silently truncates balances and coin
   * selection. Pages are walked until a short page arrives or `maxPages` is reached, and a
   * truncated read throws instead of returning a partial set.
   */
  async listAddressUtxos(address: Address): Promise<ChainUtxo[]> {
    const all: ChainUtxo[] = [];
    const seen = new Set<string>();

    for (let page = 1; page <= this.maxPages; page += 1) {
      const res = await this.requestJson<
        Array<{
          tx_hash: string;
          output_index: number;
          address?: string;
          amount: Array<{ unit: string; quantity: string }>;
          inline_datum?: string | null;
          reference_script_hash?: string | null;
        }>
      >(`/addresses/${address}/utxos?count=${this.pageSize}&page=${page}&order=asc`, {
        allow404: true,
      });

      if (!Array.isArray(res) || res.length === 0) {
        return all;
      }

      for (const item of res) {
        const ref: OutRef = { txHash: item.tx_hash, outputIndex: item.output_index };
        const key = `${ref.txHash.toLowerCase()}#${ref.outputIndex}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        all.push(
          mapBlockfrostOutputToChainUtxo(ref, {
            address: item.address ?? address,
            amount: item.amount,
            output_index: item.output_index,
            inline_datum: item.inline_datum,
            reference_script_hash: item.reference_script_hash,
          }),
        );
      }

      if (res.length < this.pageSize) {
        return all;
      }
    }

    throw new ChainAdapterError(
      ErrorCodes.CHAIN_UNAVAILABLE,
      `UTxO listing for ${address} exceeded ${this.maxPages} pages of ${this.pageSize}; refusing to report a truncated balance`,
      true,
    );
  }

  async listAddressTransactions(address: Address, limit = 25): Promise<AddressTxSummary[]> {
    const count = Math.max(1, Math.min(limit, 50));
    let entries: Array<{
      tx_hash: string;
      tx_index?: number;
      block_height?: number;
      block_time?: number;
    }> | null;
    try {
      entries = await this.requestJson(
        `/addresses/${address}/transactions?count=${count}&page=1&order=desc`,
        { allow404: true },
      );
    } catch {
      return [];
    }
    if (!Array.isArray(entries) || entries.length === 0) {
      return [];
    }
    const lovelaceOf = (amount?: Array<{ unit: string; quantity: string }>): bigint => {
      const entry = amount?.find((a) => a.unit === 'lovelace');
      return entry ? BigInt(entry.quantity) : 0n;
    };
    return Promise.all(
      entries.slice(0, count).map(async (item): Promise<AddressTxSummary> => {
        let received = 0n;
        let sent = 0n;
        const counterparties: Address[] = [];
        const seenCp = new Set<string>();
        try {
          const utxoInfo = await this.requestJson<{
            inputs?: Array<{
              address?: string;
              amount?: Array<{ unit: string; quantity: string }>;
              reference?: boolean;
              collateral?: boolean;
            }>;
            outputs?: Array<{
              address?: string;
              amount?: Array<{ unit: string; quantity: string }>;
              collateral?: boolean;
            }>;
          }>(`/txs/${item.tx_hash}/utxos`, { allow404: true });
          for (const inp of utxoInfo?.inputs ?? []) {
            if (inp.reference || inp.collateral) continue;
            if (inp.address === address) {
              sent += lovelaceOf(inp.amount);
            }
          }
          for (const out of utxoInfo?.outputs ?? []) {
            if (out.collateral || !out.address) continue;
            if (out.address === address) {
              received += lovelaceOf(out.amount);
            } else if (!seenCp.has(out.address)) {
              seenCp.add(out.address);
              counterparties.push(out.address);
            }
          }
        } catch {
          // Best-effort detail lookup; keep hash and timestamp.
        }
        return {
          txHash: item.tx_hash,
          ...(typeof item.block_height === 'number' ? { blockHeight: item.block_height } : {}),
          ...(typeof item.block_time === 'number' ? { blockTimeMs: item.block_time * 1000 } : {}),
          receivedLovelace: received.toString(),
          sentLovelace: sent.toString(),
          netLovelace: (received - sent).toString(),
          counterparties,
        };
      }),
    );
  }

  async protocolParams(): Promise<unknown> {
    return this.requestJson('/epochs/latest/parameters');
  }

  async chainTip(): Promise<{ slot: number; timeMs: number; block?: string }> {
    const block = await this.requestJson<{
      slot?: number;
      time?: number;
      hash?: string;
    }>('/blocks/latest');
    return {
      slot: block?.slot ?? 0,
      timeMs: (block?.time ?? Math.floor(Date.now() / 1000)) * 1000,
      block: block?.hash,
    };
  }

  async evaluate(txCbor: string): Promise<EvalResult> {
    try {
      const response = await this.fetchWithTimeout(`${this.baseUrl}/utils/txs/evaluate`, {
        method: 'POST',
        headers: {
          ...this.authHeaders(),
          'Content-Type': 'application/cbor',
        },
        // Blockfrost's /utils/txs/evaluate takes the CBOR as a hex *string*.
        body: txCbor,
      });
      if (!response.ok) {
        const text = await response.text();
        const missingInputs = extractMissingInputRefs(text);
        return {
          ok: false,
          error: `Evaluation failed (${response.status}): ${text}`,
          failureKind:
            missingInputs.length > 0
              ? 'MISSING_INPUT'
              : response.status >= 500
                ? 'TRANSPORT'
                : 'SCRIPT_FAILURE',
          ...(missingInputs.length > 0 ? { missingInputs } : {}),
        };
      }
      const data = (await response.json()) as Record<string, unknown>;
      return parseOgmiosEvaluation(data);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        failureKind: 'TRANSPORT',
      };
    }
  }

  async submit(txCbor: string): Promise<string> {
    const response = await this.fetchWithTimeout(`${this.baseUrl}/tx/submit`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/cbor',
      },
      body: Buffer.from(txCbor, 'hex'),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new ChainAdapterError(
        ErrorCodes.TX_SUBMIT_FAILED,
        `Blockfrost tx/submit failed (${response.status}): ${text}`,
      );
    }

    const hash = (await response.json()) as string;
    return hash.replace(/^"|"$/g, '');
  }

  /**
   * Transaction status from positive evidence only (AL-07 / T23).
   *
   * HTTP 200 alone proves nothing: a Plutus transaction can be on-chain with its scripts
   * having failed. The Blockfrost schema exposes `valid_contract`, which the Dolos/minibf
   * adapter in use does return, so:
   *  - `valid_contract === true` plus a block  -> CONFIRMED
   *  - `valid_contract === false`              -> UNKNOWN (on-chain, scripts failed; never a success)
   *  - field absent, but block/block_height present -> CONFIRMED (documented degradation)
   *  - anything else                           -> UNKNOWN, pending reconciliation
   */
  async transactionStatus(hash: string): Promise<TxStatus> {
    let info: {
      hash?: string;
      block?: string | null;
      block_height?: number | null;
      valid_contract?: boolean | null;
    } | null;
    try {
      info = await this.requestJson(`/txs/${hash}`, { allow404: true });
    } catch {
      return 'UNKNOWN';
    }

    if (info === null) {
      return 'NOT_FOUND';
    }
    if (info.valid_contract === false) {
      return 'UNKNOWN';
    }
    const inABlock =
      (typeof info.block === 'string' && info.block.length > 0) ||
      typeof info.block_height === 'number';
    if (info.valid_contract === true && inABlock) {
      return 'CONFIRMED';
    }
    if (info.valid_contract === undefined || info.valid_contract === null) {
      return inABlock ? 'CONFIRMED' : 'UNKNOWN';
    }
    return 'UNKNOWN';
  }

  /**
   * Startup verification of the configured endpoint (AL-13): the indexer must answer and
   * its genesis `network_magic` must be the magic this network expects. A wrong base path
   * or an endpoint pointed at another network fails here instead of mid-transaction.
   */
  async verifyEndpoint(expectedProtocolMagic: number): Promise<Result<{ protocolMagic: number; tipSlot: number }>> {
    let genesis: { network_magic?: number } | null;
    try {
      genesis = await this.requestJson<{ network_magic?: number }>('/genesis');
    } catch (error) {
      return errCode(
        ErrorCodes.CHAIN_UNAVAILABLE,
        `Indexer at ${this.baseUrl} did not answer /genesis: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const magic = genesis?.network_magic;
    if (typeof magic !== 'number') {
      return errCode(
        ErrorCodes.CHAIN_UNAVAILABLE,
        `Indexer at ${this.baseUrl} returned no network_magic in /genesis`,
      );
    }
    if (magic !== expectedProtocolMagic) {
      return errCode(
        ErrorCodes.VALIDATION_ERROR,
        `Indexer at ${this.baseUrl} is on protocol magic ${magic}, expected ${expectedProtocolMagic}`,
      );
    }
    const tip = await this.chainTip();
    return ok({ protocolMagic: magic, tipSlot: tip.slot });
  }

  async getConfirmedTx(hash: string): Promise<ConfirmedTxWithMetadata | null> {
    const txInfo = await this.requestJson<{
      hash: string;
      block: string;
      slot: number;
      fees: string;
      block_time: number;
      valid_contract?: boolean | null;
      invalid_before?: string | null;
      invalid_hereafter?: string | null;
    }>(`/txs/${hash}`, { allow404: true });

    if (!txInfo) {
      return null;
    }

    const utxoInfo = await this.requestJson<{
      inputs?: Array<{
        tx_hash: string;
        output_index: number;
        reference?: boolean;
        collateral?: boolean;
      }>;
      outputs?: Array<{
        address: string;
        amount: Array<{ unit: string; quantity: string }>;
        output_index: number;
        inline_datum?: string | null;
        reference_script_hash?: string | null;
        collateral?: boolean;
      }>;
    }>(`/txs/${hash}/utxos`, { allow404: true });

    const inputsComplete = Boolean(utxoInfo && Array.isArray(utxoInfo.inputs));
    const outputsComplete = Boolean(utxoInfo && Array.isArray(utxoInfo.outputs));
    const rawInputs = utxoInfo?.inputs ?? [];
    const spendInputs: OutRef[] = [];
    const referenceInputs: OutRef[] = [];
    const collateralInputs: OutRef[] = [];
    for (const i of rawInputs) {
      const ref: OutRef = { txHash: i.tx_hash, outputIndex: i.output_index };
      if (i.reference === true) {
        referenceInputs.push(ref);
      } else if (i.collateral === true) {
        collateralInputs.push(ref);
      } else {
        spendInputs.push(ref);
      }
    }

    const rawOutputs = utxoInfo?.outputs ?? [];
    const outputs: ChainUtxo[] = [];
    const collateralOutputs: ChainUtxo[] = [];
    for (const o of rawOutputs) {
      const mapped = mapBlockfrostOutputToChainUtxo(
        { txHash: txInfo.hash, outputIndex: o.output_index },
        o,
      );
      if (o.collateral === true) {
        collateralOutputs.push(mapped);
      } else {
        outputs.push(mapped);
      }
    }

    let metadata: Cip20Metadata | undefined;
    try {
      const metadataEntries = await this.requestJson<
        Array<{ label?: string; json_metadata?: unknown }>
      >(`/txs/${hash}/metadata`, { allow404: true });
      if (Array.isArray(metadataEntries)) {
        const entry674 = metadataEntries.find((m) => m.label === '674');
        if (entry674) {
          metadata = parseCip20MetadataPayload({ '674': entry674.json_metadata });
        }
      }
    } catch {
      // Metadata lookup is best-effort; do not fail confirmed tx retrieval
    }

    return {
      txHash: txInfo.hash,
      network: this.network,
      inputs: spendInputs,
      spendInputs,
      referenceInputs,
      collateralInputs,
      outputs,
      collateralOutputs,
      fee: txInfo.fees ?? '0',
      validContract: txInfo.valid_contract !== false,
      inputsComplete,
      outputsComplete,
      validityStartSlot: txInfo.invalid_before ? Number(txInfo.invalid_before) : undefined,
      validityEndSlot: txInfo.invalid_hereafter ? Number(txInfo.invalid_hereafter) : undefined,
      block: txInfo.block,
      slot: txInfo.slot,
      confirmedAt:
        typeof txInfo.block_time === 'number'
          ? new Date(txInfo.block_time * 1000).toISOString()
          : undefined,
      ...(metadata ? { metadata } : {}),
    };
  }

  private authHeaders(): Record<string, string> {
    return this.apiKey ? { project_id: this.apiKey } : {};
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private async requestJson<T>(
    path: string,
    options: { allow404?: boolean } = {},
  ): Promise<T | null> {
    let response: Response;
    try {
      response = await this.fetchWithTimeout(`${this.baseUrl}${path}`, {
        method: 'GET',
        headers: this.authHeaders(),
      });
    } catch (error) {
      throw new ChainAdapterError(
        ErrorCodes.CHAIN_UNAVAILABLE,
        `Chain request failed for ${path}: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    }

    if (response.status === 404 && options.allow404) {
      return null;
    }

    if (!response.ok) {
      const text = await response.text();
      throw new ChainAdapterError(
        ErrorCodes.CHAIN_UNAVAILABLE,
        `Chain API error (${response.status}) at ${path}: ${text}`,
        response.status >= 500,
      );
    }

    return (await response.json()) as T;
  }
}

function mapBlockfrostOutputToChainUtxo(
  ref: OutRef,
  out: Omit<BlockfrostTxOutput, 'output_index'> & { output_index?: number },
): ChainUtxo {
  let lovelace = '0';
  const assets: Record<string, Lovelace> = {};

  for (const entry of out.amount) {
    if (entry.unit === 'lovelace') {
      lovelace = entry.quantity;
    } else {
      assets[entry.unit] = entry.quantity;
    }
  }

  return {
    ref,
    address: out.address,
    lovelace,
    assets,
    inlineDatumCbor: out.inline_datum ?? undefined,
    scriptRef: out.reference_script_hash ?? undefined,
  };
}

type ExUnitsEntry = { purpose: string; index: number; mem: number; steps: number };

const MISSING_INPUT_RE = /([0-9a-f]{64})#(\d+)/gi;

/** Extract deduplicated `txHash#outputIndex` refs when an evaluation error reports missing UTxOs. */
export function extractMissingInputRefs(message: string): OutRef[] {
  if (!/missing from UTxO set|Unknown transaction input|BadInputsUTxO/i.test(message)) {
    return [];
  }
  const seen = new Set<string>();
  const refs: OutRef[] = [];
  for (const match of message.matchAll(MISSING_INPUT_RE)) {
    const txHash = match[1]!.toLowerCase();
    const outputIndex = Number(match[2]);
    const key = `${txHash}#${outputIndex}`;
    if (!seen.has(key)) {
      seen.add(key);
      refs.push({ txHash, outputIndex });
    }
  }
  return refs;
}

/**
 * Parse Blockfrost `/utils/txs/evaluate` output (an Ogmios JSON-WSP envelope).
 * Supports Ogmios v5 (`result.EvaluationResult` keyed by "spend:0") and v6
 * (`result` as an array of `{ validator: { purpose, index }, budget }`).
 */
export function parseOgmiosEvaluation(
  data: Record<string, unknown>,
): EvalResult {
  if (Array.isArray(data.exUnits)) {
    return { ok: true, exUnits: data.exUnits as ExUnitsEntry[] };
  }
  const result = data.result as unknown;
  if (Array.isArray(result)) {
    return {
      ok: true,
      exUnits: result.map((r: { validator: { purpose: string; index: number }; budget: { memory: number; cpu: number } }) => ({
        purpose: r.validator.purpose,
        index: r.validator.index,
        mem: r.budget.memory,
        steps: r.budget.cpu,
      })),
    };
  }
  const resultObj = (result ?? {}) as Record<string, unknown>;
  const evaluation = resultObj.EvaluationResult as Record<string, { memory: number; steps: number }> | undefined;
  if (evaluation) {
    return {
      ok: true,
      exUnits: Object.entries(evaluation).map(([key, budget]) => {
        const [purpose, index] = key.split(':');
        return { purpose, index: Number(index), mem: budget.memory, steps: budget.steps };
      }),
    };
  }
  const failure = resultObj.EvaluationFailure ?? data.fault ?? data.error ?? data;
  const serialized = JSON.stringify(failure);
  const missingInputs = extractMissingInputRefs(serialized);
  return {
    ok: false,
    error: `Script evaluation failure: ${serialized}`,
    failureKind: missingInputs.length > 0 ? 'MISSING_INPUT' : 'SCRIPT_FAILURE',
    ...(missingInputs.length > 0 ? { missingInputs } : {}),
  };
}

/**
 * Factory to instantiate the appropriate `ChainPort` implementation for the target mode.
 *
 * Brief decision 4: `memory`, `yaci` and `preprod` are separate; any other label (mainnet
 * included) throws instead of silently degrading to `memory`.
 */
export function createChainProvider(
  mode: ChainMode | string,
  env: Record<string, string | undefined> = process.env,
  options: { scriptAddress?: Address } = {},
): ChainPort {
  const resolved = resolveChainMode(typeof mode === 'string' ? mode : String(mode));
  if (!resolved.ok) {
    throw new ChainAdapterError(resolved.error.code, resolved.error.message);
  }
  const canonical: CanonicalChainMode = resolved.data;

  if (canonical === 'memory') {
    return new InMemoryChainProvider({
      network: 'devnet',
      scriptAddress: options.scriptAddress,
    });
  }

  const indexerUrl = env.INDEXER_URL ?? env.BLOCKFROST_URL ?? '';
  const apiKey = env.DEMETER_API_KEY ?? env.BLOCKFROST_PROJECT_ID ?? '';

  if (!indexerUrl.trim()) {
    throw new ChainAdapterError(
      ErrorCodes.CHAIN_UNAVAILABLE,
      `INDEXER_URL is not configured for mode '${canonical}'`,
    );
  }
  if (canonical === 'preprod' && !apiKey.trim()) {
    throw new ChainAdapterError(
      ErrorCodes.CHAIN_UNAVAILABLE,
      `DEMETER_API_KEY is not configured for mode 'preprod'`,
    );
  }

  return new DemeterBlockfrostProvider({
    indexerUrl,
    apiKey,
    network: canonical === 'preprod' ? 'preprod' : 'devnet',
    scriptAddress: options.scriptAddress,
  });
}
