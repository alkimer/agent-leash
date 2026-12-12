/**
 * Typed error catalog and Result<T> constructors for Agent-Leash (C00).
 */

import type { ApiError, Result } from './types.js';

export const ErrorCodes = {
  // Validation & input
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  INVALID_ADDRESS: 'INVALID_ADDRESS',
  INVALID_AMOUNT: 'INVALID_AMOUNT',
  MAINNET_BLOCKED: 'MAINNET_BLOCKED',

  // Auth & permissions
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  UNKNOWN_AGENT: 'UNKNOWN_AGENT',

  // Idempotency & concurrency
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  UTXO_LOCKED: 'UTXO_LOCKED',
  SPONSOR_LOCKED: 'SPONSOR_LOCKED',
  /** AL-08: the serial queue of that organization is busy with another operation. */
  ORG_LOCKED: 'ORG_LOCKED',

  // Mission & policy constraints
  MISSION_NOT_FOUND: 'MISSION_NOT_FOUND',
  MISSION_NOT_ACTIVE: 'MISSION_NOT_ACTIVE',
  MISSION_EXPIRED: 'MISSION_EXPIRED',
  POLICY_VIOLATION: 'POLICY_VIOLATION',
  RECIPIENT_NOT_ALLOWED: 'RECIPIENT_NOT_ALLOWED',
  MAX_PAYMENT_EXCEEDED: 'MAX_PAYMENT_EXCEEDED',
  DELEGATION_NOT_ALLOWED: 'DELEGATION_NOT_ALLOWED',
  MAX_DEPTH_EXCEEDED: 'MAX_DEPTH_EXCEEDED',
  INSUFFICIENT_FUNDS: 'INSUFFICIENT_FUNDS',

  // Chain, blueprint & transaction lifecycle
  BLUEPRINT_MISSING: 'BLUEPRINT_MISSING',
  TX_BUILD_FAILED: 'TX_BUILD_FAILED',
  TX_EVAL_FAILED: 'TX_EVAL_FAILED',
  TX_SIGN_FAILED: 'TX_SIGN_FAILED',
  TX_BODY_MISMATCH: 'TX_BODY_MISMATCH',
  TX_SUBMIT_FAILED: 'TX_SUBMIT_FAILED',
  TX_STATUS_UNKNOWN: 'TX_STATUS_UNKNOWN',
  CHAIN_UNAVAILABLE: 'CHAIN_UNAVAILABLE',

  // x402 provider & gateway
  X402_DISABLED: 'X402_DISABLED',
  X402_REQUIREMENTS_FAILED: 'X402_REQUIREMENTS_FAILED',
  X402_SETTLEMENT_FAILED: 'X402_SETTLEMENT_FAILED',
  X402_PRICE_EXCEEDED: 'X402_PRICE_EXCEEDED',

  // Sponsor, top-up & wallet constraints
  SPONSOR_NOT_CONFIGURED: 'SPONSOR_NOT_CONFIGURED',
  SPONSOR_MISMATCH: 'SPONSOR_MISMATCH',
  SPONSOR_INSUFFICIENT_UTXOS: 'SPONSOR_INSUFFICIENT_UTXOS',
  FEE_LIMIT_EXCEEDED: 'FEE_LIMIT_EXCEEDED',
  TOPUP_NOT_ALLOWED: 'TOPUP_NOT_ALLOWED',
  WALLET_NETWORK_MISMATCH: 'WALLET_NETWORK_MISMATCH',

  // Clients (organizations) & credentials
  ORG_NOT_FOUND: 'ORG_NOT_FOUND',
  ORG_CONFLICT: 'ORG_CONFLICT',
  ORG_ARCHIVED: 'ORG_ARCHIVED',
  ORG_ARCHIVE_BLOCKED: 'ORG_ARCHIVE_BLOCKED',
  ORG_KEYS_SIMULATED: 'ORG_KEYS_SIMULATED',

  // Providers
  PROVIDER_NOT_FOUND: 'PROVIDER_NOT_FOUND',

  // Custodial storage & key material (AL-31 / AL-03)
  /** DB_PATH missing, empty, ephemeral or inaccessible where persistence is required. */
  DB_PATH_INVALID: 'DB_PATH_INVALID',
  /** The key material that decrypts the custody roots is not configured or unusable. */
  KEY_ROOT_SECRET_MISSING: 'KEY_ROOT_SECRET_MISSING',
  /** A provisioned installation is missing some custody roots; refuse to generate new ones. */
  KEY_ROOTS_INCOMPLETE: 'KEY_ROOTS_INCOMPLETE',

  // Internal
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

const RETRYABLE_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  ErrorCodes.UTXO_LOCKED,
  ErrorCodes.SPONSOR_LOCKED,
  ErrorCodes.ORG_LOCKED,
  ErrorCodes.TX_STATUS_UNKNOWN,
  ErrorCodes.CHAIN_UNAVAILABLE,
]);

/** Construct a typed ApiError. */
export function createApiError(
  code: ErrorCode | string,
  message: string,
  retryable?: boolean,
): ApiError {
  return {
    code,
    message,
    retryable: retryable ?? RETRYABLE_CODES.has(code as ErrorCode),
  };
}

/** Construct a successful Result<T>. */
export function ok<T>(data: T): Result<T> {
  return { ok: true, data };
}

/** Construct a failed Result<T> from an ApiError. */
export function err<T = never>(error: ApiError): Result<T> {
  return { ok: false, error };
}

/** Convenience helper to construct a failed Result<T> directly from an ErrorCode. */
export function errCode<T = never>(
  code: ErrorCode | string,
  message: string,
  retryable?: boolean,
): Result<T> {
  return err(createApiError(code, message, retryable));
}
