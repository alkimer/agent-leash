import { describe, expect, it } from 'vitest';
import { buildExposureView } from './exposureView';
import { mission, policy } from '../../test/apiMock';
import type { ExposureResponse } from '../../types';

const NOW = 1_800_000_000_000;

// AL-32 acceptance figures: 10 tADA reserved, 1.5 continuation, cap 2.
const ROOT = mission({
  id: 'mission-A',
  name: 'Mission A',
  reserved: '10000000',
  minContinuation: '1500000',
  spendable: '8500000',
  policy: policy({ maxPayment: '2000000', expiryMs: NOW + 3_600_000 }),
});

describe('AL-32 · four distinguished magnitudes', () => {
  it('separates available from maximum per payment (panel fallback)', () => {
    const view = buildExposureView(null, [ROOT], NOW);
    expect(view.degraded).toBe(true);
    expect(view.reserved.lovelace).toBe('10000000');
    expect(view.availableCurrent.lovelace).toBe('8500000');
    expect(view.maxSinglePayment.lovelace).toBe('2000000');
    expect(view.expiredRecoverable.lovelace).toBe('0');
    expect(view.reserved.source).toBe('panel');
  });

  it('zeroes spending capacity once expired and keeps the recoverable balance', () => {
    const view = buildExposureView(null, [ROOT], NOW + 7_200_000);
    expect(view.availableCurrent.lovelace).toBe('0');
    expect(view.maxSinglePayment.lovelace).toBe('0');
    expect(view.expiredRecoverable.lovelace).toBe('10000000');
    expect(view.expiredMissions).toBe(1);
    expect(view.byMission[0]).toMatchObject({
      expired: true,
      availableCurrent: '0',
      maxSinglePayment: '0',
      reserved: '10000000',
    });
  });

  it('never sums the maximum per payment across missions', () => {
    const second = mission({
      id: 'mission-B',
      reserved: '10000000',
      spendable: '8500000',
      policy: policy({ maxPayment: '2000000', expiryMs: NOW + 3_600_000 }),
    });
    const view = buildExposureView(null, [ROOT, second], NOW);
    expect(view.availableCurrent.lovelace).toBe('17000000');
    expect(view.maxSinglePayment.lovelace).toBe('2000000');
  });

  it('prefers the API fields and labels them as such', () => {
    const exposure: ExposureResponse = {
      totalReserved: '10000000',
      totalSpendable: '8500000',
      totalAvailableNow: '8500000',
      totalExpiredRecoverable: '0',
      activeMissions: 1,
      expiredMissionCount: 0,
      byAgent: [],
      byMission: [
        {
          missionId: 'mission-A',
          rootId: 'mission-A',
          depth: 0,
          reserved: '10000000',
          spendable: '8500000',
          maxPayment: '2000000',
          maxSinglePayment: '2000000',
          availableNow: '8500000',
          expiryMs: NOW + 3_600_000,
          expired: false,
        },
      ],
    };
    const view = buildExposureView(exposure, [ROOT], NOW);
    expect(view.degraded).toBe(false);
    expect(view.reserved).toEqual({ lovelace: '10000000', source: 'api' });
    expect(view.availableCurrent).toEqual({ lovelace: '8500000', source: 'api' });
    expect(view.maxSinglePayment).toEqual({ lovelace: '2000000', source: 'api' });
    expect(view.expiredRecoverable).toEqual({ lovelace: '0', source: 'api' });
  });

  it('does not use the expiry-blind totalSpendable as "available"', () => {
    const exposure: ExposureResponse = {
      totalReserved: '10000000',
      totalSpendable: '8500000', // expiry-blind legacy field
      activeMissions: 1,
      byAgent: [],
    };
    const view = buildExposureView(exposure, [ROOT], NOW + 7_200_000);
    expect(view.availableCurrent).toEqual({ lovelace: '0', source: 'panel' });
    expect(view.expiredRecoverable).toEqual({ lovelace: '10000000', source: 'panel' });
  });
});
