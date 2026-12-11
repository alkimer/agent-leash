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
    const status = await chain.transactionStatus(txHash);
    lastStatus = status;
    if (status === 'CONFIRMED') {
      const confirmedTx = await chain.getConfirmedTx(txHash);
      return ok({
        status: 'CONFIRMED',
        txHash,
        confirmedTx,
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
): Promise<Result<ReconciliationResult>> {
  if (!operation.txHash) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      `Operation '${operation.operationId}' has no txHash to reconcile`,
    );
  }

  const status = await chain.transactionStatus(operation.txHash);
  if (status === 'CONFIRMED') {
    const confirmedTx = await chain.getConfirmedTx(operation.txHash);
    return ok({
      paymentState: 'CONFIRMED',
      txHash: operation.txHash,
      confirmedTx,
    });
  }
  if (status === 'NOT_FOUND') {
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
