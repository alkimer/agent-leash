/**
 * C02 Chain Providers — InMemoryChainProvider (deterministic local ledger) and
 * DemeterBlockfrostProvider (Blockfrost-compatible Demeter / Yaci Store adapter).
 */

import { createHash } from 'node:crypto';
import {
  ErrorCodes,
  createApiError,
  type Address,
  type ApiError,
  type ChainPort,
  type ChainUtxo,
  type ConfirmedTx,
  type EvalResult,
  type KeyHash,
  type Lovelace,
  type Network,
  type OutRef,
  type TxStatus,
} from '../shared/index.js';
import { DEFAULT_SCRIPT_ADDRESS } from './codec.js';
import type { Cip20Metadata } from './cip20.js';

export type ChainMode = 'memory' | 'devnet' | 'preprod';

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

  async getUtxo(ref: OutRef): Promise<ChainUtxo | null> {
    const found = this.utxos.get(outRefKey(ref));
    return found ? cloneUtxo(found) : null;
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
      outputs: createdOutputs,
      fee: envelope.body.fee,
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
      outputs: tx.outputs.map(cloneUtxo),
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

export interface DemeterBlockfrostOptions {
  indexerUrl: string;
  apiKey?: string;
  network?: Network;
  scriptAddress?: Address;
  timeoutMs?: number;
}

/**
 * Blockfrost-compatible Demeter / Yaci Store provider implementing `ChainPort` via `fetch`.
 */
export class DemeterBlockfrostProvider implements ChainPort {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly network: Network;
  private readonly scriptAddress: Address;
  private readonly timeoutMs: number;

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
  }

  async getUtxo(ref: OutRef): Promise<ChainUtxo | null> {
    const res = await this.requestJson<{
      outputs?: Array<{
        address: string;
        amount: Array<{ unit: string; quantity: string }>;
        output_index: number;
        inline_datum?: string | null;
        reference_script_hash?: string | null;
      }>;
    }>(`/txs/${ref.txHash}/utxos`, { allow404: true });

    if (!res || !Array.isArray(res.outputs)) {
      return null;
    }
    const out = res.outputs.find((o) => o.output_index === ref.outputIndex);
    if (!out) {
      return null;
    }
    return mapBlockfrostOutputToChainUtxo(ref, out);
  }

  /**
   * All outputs created by `txHash` (spent or not). Used to resolve inputs when
   * a builder only knows the transaction hash. Returns `[]` if the tx is unknown.
   */
  async getTxOutputs(txHash: string): Promise<ChainUtxo[]> {
    const res = await this.requestJson<{
      outputs?: Array<{
        address: string;
        amount: Array<{ unit: string; quantity: string }>;
        output_index: number;
        inline_datum?: string | null;
        reference_script_hash?: string | null;
      }>;
    }>(`/txs/${txHash}/utxos`, { allow404: true });

    if (!res || !Array.isArray(res.outputs)) {
      return [];
    }
    return res.outputs.map((out) =>
      mapBlockfrostOutputToChainUtxo({ txHash, outputIndex: out.output_index }, out),
    );
  }

  async listScriptUtxos(): Promise<ChainUtxo[]> {
    return this.listAddressUtxos(this.scriptAddress);
  }

  async listAddressUtxos(address: Address): Promise<ChainUtxo[]> {
    const res = await this.requestJson<
      Array<{
        tx_hash: string;
        output_index: number;
        address?: string;
        amount: Array<{ unit: string; quantity: string }>;
        inline_datum?: string | null;
        reference_script_hash?: string | null;
      }>
    >(`/addresses/${address}/utxos`, { allow404: true });

    if (!Array.isArray(res)) {
      return [];
    }
    return res.map((item) =>
      mapBlockfrostOutputToChainUtxo(
        { txHash: item.tx_hash, outputIndex: item.output_index },
        {
          address: item.address ?? address,
          amount: item.amount,
          inline_datum: item.inline_datum,
          reference_script_hash: item.reference_script_hash,
        },
      ),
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
        return { ok: false, error: `Evaluation failed (${response.status}): ${text}` };
      }
      const data = (await response.json()) as Record<string, unknown>;
      return parseOgmiosEvaluation(data);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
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

  async transactionStatus(hash: string): Promise<TxStatus> {
    try {
      const response = await this.fetchWithTimeout(`${this.baseUrl}/txs/${hash}`, {
        method: 'GET',
        headers: this.authHeaders(),
      });
      if (response.status === 200) {
        return 'CONFIRMED';
      }
      if (response.status === 404) {
        return 'NOT_FOUND';
      }
      return 'UNKNOWN';
    } catch {
      return 'UNKNOWN';
    }
  }

  async getConfirmedTx(hash: string): Promise<ConfirmedTxWithMetadata | null> {
    const txInfo = await this.requestJson<{
      hash: string;
      block: string;
      slot: number;
      fees: string;
      block_time: number;
      invalid_before?: string | null;
      invalid_hereafter?: string | null;
    }>(`/txs/${hash}`, { allow404: true });

    if (!txInfo) {
      return null;
    }

    const utxoInfo = await this.requestJson<{
      inputs?: Array<{ tx_hash: string; output_index: number }>;
      outputs?: Array<{
        address: string;
        amount: Array<{ unit: string; quantity: string }>;
        output_index: number;
        inline_datum?: string | null;
        reference_script_hash?: string | null;
      }>;
    }>(`/txs/${hash}/utxos`, { allow404: true });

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
      inputs: (utxoInfo?.inputs ?? []).map((i) => ({
        txHash: i.tx_hash,
        outputIndex: i.output_index,
      })),
      outputs: (utxoInfo?.outputs ?? []).map((o) =>
        mapBlockfrostOutputToChainUtxo(
          { txHash: txInfo.hash, outputIndex: o.output_index },
          o,
        ),
      ),
      fee: txInfo.fees ?? '0',
      validityStartSlot: txInfo.invalid_before ? Number(txInfo.invalid_before) : undefined,
      validityEndSlot: txInfo.invalid_hereafter ? Number(txInfo.invalid_hereafter) : undefined,
      block: txInfo.block,
      slot: txInfo.slot,
      confirmedAt: new Date(txInfo.block_time * 1000).toISOString(),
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
  out: {
    address: string;
    amount: Array<{ unit: string; quantity: string }>;
    inline_datum?: string | null;
    reference_script_hash?: string | null;
  },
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

/**
 * Parse Blockfrost `/utils/txs/evaluate` output (an Ogmios JSON-WSP envelope).
 * Supports Ogmios v5 (`result.EvaluationResult` keyed by "spend:0") and v6
 * (`result` as an array of `{ validator: { purpose, index }, budget }`).
 */
export function parseOgmiosEvaluation(
  data: Record<string, unknown>,
): { ok: true; exUnits: ExUnitsEntry[] } | { ok: false; error: string } {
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
  return { ok: false, error: `Script evaluation failure: ${JSON.stringify(failure)}` };
}

/**
 * Factory to instantiate the appropriate `ChainPort` implementation for the target mode.
 */
export function createChainProvider(
  mode: ChainMode,
  env: Record<string, string | undefined> = process.env,
  options: { scriptAddress?: Address } = {},
): ChainPort {
  if (mode === 'memory') {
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
      `INDEXER_URL is not configured for mode '${mode}'`,
    );
  }
  if (mode === 'preprod' && !apiKey.trim()) {
    throw new ChainAdapterError(
      ErrorCodes.CHAIN_UNAVAILABLE,
      `DEMETER_API_KEY is not configured for mode 'preprod'`,
    );
  }

  return new DemeterBlockfrostProvider({
    indexerUrl,
    apiKey,
    network: mode,
    scriptAddress: options.scriptAddress,
  });
}
