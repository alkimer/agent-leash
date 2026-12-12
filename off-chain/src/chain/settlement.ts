/**
 * C02 Settlement & Reconciliation — Submits signed transactions and reconciles
 * known txHashes across CONFIRMED, REJECTED, and UNKNOWN states without
 * ever reconstructing a duplicate payment on timeout.
 */

import {
  ErrorCodes,
  errCode,
  ok,
  type ChainPort,
  type ConfirmedTx,
  type Operation,
  type PaymentState,
  type Result,
} from '../shared/index.js';
import { ChainAdapterError } from './provider.js';

export type SettlementOutcomeStatus = 'CONFIRMED' | 'REJECTED' | 'UNKNOWN';

export interface SettlementResult {
  status: SettlementOutcomeStatus;
  txHash: string;
  confirmedTx?: ConfirmedTx | null;
  reason?: string;
}

export interface SubmitAndConfirmOptions {
  /** Whether to run `chain.evaluate(txCbor)` before submitting (default: true). */
  evaluateFirst?: boolean;
  /** Maximum status poll attempts after submit (default: 5). */
  maxAttempts?: number;
  /** Delay between poll attempts in milliseconds (default: 0). */
  pollIntervalMs?: number;
}

export interface ReconciliationResult {
  paymentState: Extract<
    PaymentState,
    'CONFIRMED' | 'REJECTED' | 'UNKNOWN' | 'SUBMITTED'
  >;
  txHash: string;
  confirmedTx?: ConfirmedTx | null;
  reason?: string;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** True when a confirmed transaction carries both outputs and spend inputs (or incomplete flags allow). */
export function isConfirmedTxComplete(tx: ConfirmedTx | null | undefined): tx is ConfirmedTx {
  if (!tx) return false;
  if (tx.validContract === false) return false;
  if (tx.outputsComplete === false || tx.outputs.length === 0) return false;
  const spendInputs = tx.spendInputs ?? tx.inputs;
  if (tx.inputsComplete !== false && spendInputs.length === 0) return false;
  return true;
}

/**
 * Shared read-by-hash helper with bounded retries, exponential backoff + jitter on real timers,
 * and transient error capture. Never abandons the caller with an uncaught read exception after submit.
 */
export async function readConfirmedTxResilient(
  chain: ChainPort,
  txHash: string,
  options: { maxRetries?: number; baseDelayMs?: number } = {},
): Promise<{ confirmedTx: ConfirmedTx | null; lastError?: string }> {
  const maxRetries = Math.max(0, options.maxRetries ?? 0);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 0);
  let lastTx: ConfirmedTx | null = null;
  let lastError: string | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      const tx = await chain.getConfirmedTx(txHash);
      if (tx) {
        lastTx = tx;
      }
      if (isConfirmedTxComplete(tx)) {
        return { confirmedTx: tx };
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }

    if (attempt < maxRetries && baseDelayMs > 0) {
      // Preserve millisecond timers in tests while using bounded 1s..15s + jitter in real networks.
      const delay =
        baseDelayMs >= 100
          ? Math.min(15_000, baseDelayMs * 2 ** attempt) + Math.floor(Math.random() * 250)
          : baseDelayMs;
      await sleep(delay);
    }
  }

  return { confirmedTx: lastTx, ...(lastError ? { lastError } : {}) };
}

/**
 * Submit a signed transaction to the chain and poll for confirmation.
 * Returns `CONFIRMED`, `REJECTED`, or `UNKNOWN` without auto-rebuilding.
 */
export async function submitAndConfirm(
  chain: ChainPort,
  txCbor: string,
  options: SubmitAndConfirmOptions = {},
): Promise<Result<SettlementResult>> {
  const evaluateFirst = options.evaluateFirst ?? true;
  const maxAttempts = Math.max(1, options.maxAttempts ?? 5);
  const pollIntervalMs = Math.max(0, options.pollIntervalMs ?? 0);

  if (evaluateFirst) {
    const evalResult = await chain.evaluate(txCbor);
    if (!evalResult.ok) {
      return errCode(
        ErrorCodes.TX_EVAL_FAILED,
        `Transaction evaluation failed: ${evalResult.error}`,
      );
    }
  }

  let txHash: string;
  try {
    txHash = await chain.submit(txCbor);
  } catch (error) {
    if (error instanceof ChainAdapterError) {
      return errCode(error.code, error.message, error.apiError.retryable);
    }
    return errCode(
      ErrorCodes.TX_SUBMIT_FAILED,
      `Transaction submission failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let lastStatus: string | undefined;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let status: string;
    try {
      status = await chain.transactionStatus(txHash);
    } catch {
      status = 'UNKNOWN';
    }
    lastStatus = status;

    if (status === 'CONFIRMED') {
      const readback = await readConfirmedTxResilient(chain, txHash, {
        maxRetries: pollIntervalMs > 0 ? 5 : 0,
        baseDelayMs: pollIntervalMs >= 100 ? Math.min(pollIntervalMs, 1_000) : pollIntervalMs,
      });
      return ok({
        status: 'CONFIRMED',
        txHash,
        confirmedTx: readback.confirmedTx,
        ...(readback.lastError && !readback.confirmedTx ? { reason: readback.lastError } : {}),
      });
    }

    // NOT_FOUND right after a successful submit is normal on a real chain
    // (Blockfrost/Demeter return 404 while the tx sits in the mempool), so keep
    // polling and only treat it as rejected once every attempt is exhausted.
    if (status === 'UNKNOWN') {
      return ok({
        status: 'UNKNOWN',
        txHash,
        reason: 'Chain returned UNKNOWN status for submitted transaction',
      });
    }
    if (attempt + 1 < maxAttempts) {
      await sleep(pollIntervalMs);
    }
  }

  if (lastStatus === 'NOT_FOUND') {
    return ok({
      status: 'REJECTED',
      txHash,
      reason: `Transaction not found on chain after ${maxAttempts} poll attempt(s)`,
    });
  }

  return ok({
    status: 'UNKNOWN',
    txHash,
    reason: `Transaction still PENDING after ${maxAttempts} poll attempt(s)`,
  });
}

/**
 * Reconcile an existing operation that already has a `txHash` against the chain.
 */
export async function reconcileOperation(
  chain: ChainPort,
  operation: Operation,
  options: { readbackRetries?: number; readbackDelayMs?: number } = {},
): Promise<Result<ReconciliationResult>> {
  if (!operation.txHash) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      `Operation '${operation.operationId}' has no txHash to reconcile`,
    );
  }

  let status: string;
  try {
    status = await chain.transactionStatus(operation.txHash);
  } catch (error) {
    return ok({
      paymentState: 'UNKNOWN',
      txHash: operation.txHash,
      reason:
        error instanceof Error
          ? `Chain status lookup failed: ${error.message}`
          : 'Chain status lookup failed',
    });
  }

  if (status === 'CONFIRMED') {
    const readback = await readConfirmedTxResilient(chain, operation.txHash, {
      maxRetries: options.readbackRetries ?? 0,
      baseDelayMs: options.readbackDelayMs ?? 0,
    });
    return ok({
      paymentState: 'CONFIRMED',
      txHash: operation.txHash,
      confirmedTx: readback.confirmedTx,
      ...(readback.lastError && !readback.confirmedTx ? { reason: readback.lastError } : {}),
    });
  }
  if (status === 'NOT_FOUND') {
    // Indexer 404 sentinel: indicates absence of observation (not proven rejection). Callers
    // performing automatic recovery treat this as retryable read-only uncertainty unless an
    // operator explicitly chooses `{ resolve: 'REJECTED' }` or a conflicting spend is proven.
    return ok({
      paymentState: 'REJECTED',
      txHash: operation.txHash,
      reason: 'Transaction not found on ledger',
    });
  }
  if (status === 'PENDING') {
    return ok({
      paymentState: 'SUBMITTED',
      txHash: operation.txHash,
      reason: 'Transaction is still pending in mempool',
    });
  }

  return ok({
    paymentState: 'UNKNOWN',
    txHash: operation.txHash,
    reason: 'Chain status is UNKNOWN; retry reconciliation later',
  });
}
