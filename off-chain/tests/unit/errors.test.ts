import { describe, expect, it } from 'vitest';
import { createApiError, err, errCode, ErrorCodes, ok } from '../../src/shared/index.js';

describe('Shared Errors & Result<T> (C00)', () => {
  it('constructs ok and err Results consistently', () => {
    const success = ok({ id: 'mission-1' });
    expect(success).toEqual({ ok: true, data: { id: 'mission-1' } });

    const failure = err(createApiError(ErrorCodes.MAX_PAYMENT_EXCEEDED, 'Amount exceeds cap'));
    expect(failure.ok).toBe(false);
    if (!failure.ok) {
      expect(failure.error.code).toBe('MAX_PAYMENT_EXCEEDED');
      expect(failure.error.retryable).toBe(false);
    }
  });

  it('marks transient lock/chain errors as retryable by default', () => {
    const utxoLocked = errCode(ErrorCodes.UTXO_LOCKED, 'UTxO reserved by another operation');
    expect(utxoLocked.ok).toBe(false);
    if (!utxoLocked.ok) {
      expect(utxoLocked.error.retryable).toBe(true);
    }

    const chainDown = createApiError(ErrorCodes.CHAIN_UNAVAILABLE, 'Demeter timeout');
    expect(chainDown.retryable).toBe(true);
  });
});
