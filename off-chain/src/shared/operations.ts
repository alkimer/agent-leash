/**
 * Shared classification of operation lifecycle states (AL-06, AL-30).
 *
 * One typed source of truth for every reader — REST responses, MCP tools, dashboard and
 * CLI — so nobody re-derives "did this succeed?" from an HTTP status code.
 *
 * Rules:
 *   - `CONFIRMED` is the only success.
 *   - `UNKNOWN` and every pre-confirmation state are *pending*: they keep `operationId`,
 *     amount, destination and `txHash`, and they must never trigger an automatic re-send.
 *   - `REJECTED` / `FAILED` / `EXPIRED` are failures, and only reachable with evidence
 *     (a build/sign/precondition error, or an observed rejection), never from missing data.
 */

import type { Operation, OperationOutcome, PaymentState } from './types.js';

/** States that mean "the transaction may still exist or land": never re-order, reconcile. */
export const PENDING_PAYMENT_STATES: ReadonlySet<PaymentState> = new Set<PaymentState>([
  'CREATED',
  'BUILT',
  'SIGNED',
  'SUBMITTED',
  'UNKNOWN',
]);

/** States that cannot change any more without a new operation. */
export const TERMINAL_PAYMENT_STATES: ReadonlySet<PaymentState> = new Set<PaymentState>([
  'CONFIRMED',
  'REJECTED',
  'EXPIRED',
  'FAILED',
]);

/** Business outcome of a payment state. Only `CONFIRMED` is a success. */
export function paymentOutcome(state: PaymentState): OperationOutcome {
  if (state === 'CONFIRMED') return 'SUCCESS';
  if (PENDING_PAYMENT_STATES.has(state)) return 'PENDING';
  return 'FAILURE';
}

/** Business outcome of an operation, regardless of the HTTP status that carried it. */
export function operationOutcome(operation: Operation): OperationOutcome {
  return paymentOutcome(operation.paymentState);
}

/**
 * True when the operation needs an operator-driven reconciliation before anything else
 * happens to it. Callers must not re-submit: they must query it by `operationId`.
 */
export function needsReconciliation(operation: Operation): boolean {
  return operation.result?.reconciliation?.required === true;
}
