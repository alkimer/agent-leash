import { describe, expect, it, vi } from 'vitest';
import {
  PayIntentLedger,
  bannerKindFor,
  checkPayAmount,
  classifyPaymentState,
  forgetPendingSettlement,
  loadPendingSettlements,
  openPayIntent,
  pinPayRecipient,
  reconcilePaySettlement,
  rememberPendingSettlement,
  resolvePayTarget,
  restartPayIntent,
  submitPayIntent,
  type MissionsLoad,
  type PaySettlement,
} from './payIntent';
import {
  VENDOR_A,
  VENDOR_B,
  mission,
  operation,
  policy,
} from '../../test/apiMock';

const MISSION_A = mission({ id: 'mission-A', name: 'Mission A', spendable: '50000000' });
const MISSION_B = mission({ id: 'mission-B', name: 'Mission B', spendable: '70000000' });

function load(missions = [MISSION_A, MISSION_B], orgId = 'org-a', loadSeq = 1): MissionsLoad {
  return { orgId, loadSeq, missions };
}

function intentOnA(overrides: Partial<Parameters<typeof openPayIntent>[0]> = {}) {
  return openPayIntent({
    intentId: 'intent-1',
    orgId: 'org-a',
    mission: MISSION_A,
    loadSeq: 1,
    ...overrides,
  });
}

describe('AL-29 · pay intent identity', () => {
  it('freezes organization, mission id and recipient at open time', () => {
    const intent = intentOnA();
    expect(intent).toMatchObject({
      intentId: 'intent-1',
      orgId: 'org-a',
      missionId: 'mission-A',
      recipient: VENDOR_A,
      recipientPinned: false,
    });
    expect(intent.snapshot.name).toBe('Mission A');
    expect(intent.snapshot.spendable).toBe('50000000');
  });

  it('resolves the live mission of that same identity', () => {
    const res = resolvePayTarget(intentOnA(), {
      currentOrgId: 'org-a',
      load: load(),
      nowMs: Date.now(),
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.mission.id).toBe('mission-A');
  });

  it('blocks when the refresh only returns another mission (the AL-29 case)', () => {
    const res = resolvePayTarget(intentOnA(), {
      currentOrgId: 'org-a',
      load: load([MISSION_B]),
      nowMs: Date.now(),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('MISSION_ABSENT');
      // The identity shown is still A's, never B's.
      expect(res.snapshot?.missionId).toBe('mission-A');
    }
  });

  it('blocks on organization change, stale load, inactive and expired missions', () => {
    const base = { load: load(), nowMs: Date.now() };
    expect(
      resolvePayTarget(intentOnA(), { ...base, currentOrgId: 'org-b' }),
    ).toMatchObject({ ok: false, code: 'ORG_CHANGED' });
    expect(
      resolvePayTarget(intentOnA(), { currentOrgId: 'org-a', load: null, nowMs: Date.now() }),
    ).toMatchObject({ ok: false, code: 'DATA_STALE' });
    expect(
      resolvePayTarget(intentOnA(), {
        currentOrgId: 'org-a',
        load: load([MISSION_A, MISSION_B], 'org-other'),
        nowMs: Date.now(),
      }),
    ).toMatchObject({ ok: false, code: 'DATA_STALE' });
    expect(
      resolvePayTarget(intentOnA(), {
        currentOrgId: 'org-a',
        load: load([{ ...MISSION_A, status: 'CLOSED' }]),
        nowMs: Date.now(),
      }),
    ).toMatchObject({ ok: false, code: 'MISSION_INACTIVE' });
    expect(
      resolvePayTarget(intentOnA(), {
        currentOrgId: 'org-a',
        load: load([{ ...MISSION_A, policy: policy({ expiryMs: Date.now() - 1 }) }]),
        nowMs: Date.now(),
      }),
    ).toMatchObject({ ok: false, code: 'MISSION_EXPIRED' });
  });

  it('keeps the chosen destination and blocks it once it leaves the whitelist', () => {
    const pinned = pinPayRecipient(intentOnA(), VENDOR_B);
    expect(pinned.recipient).toBe(VENDOR_B);
    expect(pinned.recipientPinned).toBe(true);

    const res = resolvePayTarget(pinned, {
      currentOrgId: 'org-a',
      load: load([{ ...MISSION_A, policy: policy({ recipients: [VENDOR_A] }) }]),
      nowMs: Date.now(),
    });
    expect(res).toMatchObject({ ok: false, code: 'RECIPIENT_INVALID' });
  });

  it('checks the amount against the identity-matched mission', () => {
    expect(checkPayAmount(MISSION_A, '2000000')).toEqual({ ok: true });
    expect(checkPayAmount(MISSION_A, '0')).toMatchObject({ code: 'AMOUNT_INVALID' });
    expect(checkPayAmount(MISSION_A, '20000000')).toMatchObject({ code: 'AMOUNT_OVER_CAP' });
    expect(
      checkPayAmount({ ...MISSION_A, spendable: '1000000' }, '2000000'),
    ).toMatchObject({ code: 'AMOUNT_OVER_SPENDABLE' });
  });

  it('posts to the mission fixed at open time, not to the one the list now holds', async () => {
    const pay = vi.fn(async (_missionId: string, _payload: unknown) =>
      operation({ operationId: 'intent-1', paymentState: 'CONFIRMED' }),
    );
    const res = await submitPayIntent(
      {
        intent: intentOnA(),
        target: MISSION_A,
        amount: '2000000',
        details: { description: 'x' },
      },
      { pay, ledger: new PayIntentLedger() },
    );
    expect(res.status).toBe('settled');
    expect(pay).toHaveBeenCalledTimes(1);
    expect(pay.mock.calls[0]![0]).toBe('mission-A');
  });

  it('refuses to post when the resolved target is a different mission', async () => {
    const pay = vi.fn(async (_missionId: string, _payload: unknown) =>
      operation({ operationId: 'intent-1' }),
    );
    const res = await submitPayIntent(
      { intent: intentOnA(), target: MISSION_B, amount: '2000000', details: { description: 'x' } },
      { pay, ledger: new PayIntentLedger() },
    );
    expect(res).toMatchObject({ status: 'blocked', code: 'MISSION_ABSENT' });
    expect(pay).not.toHaveBeenCalled();
  });
});

describe('AL-30 · business outcome', () => {
  it('treats CONFIRMED as the only success', () => {
    expect(classifyPaymentState('CONFIRMED')).toBe('CONFIRMED');
    for (const s of ['CREATED', 'BUILT', 'SIGNED', 'SUBMITTED', 'UNKNOWN'] as const) {
      expect(classifyPaymentState(s)).toBe('PENDING');
    }
    for (const s of ['REJECTED', 'EXPIRED', 'FAILED'] as const) {
      expect(classifyPaymentState(s)).toBe('FAILED');
    }
    expect(classifyPaymentState(undefined)).toBe('PENDING');
    expect(bannerKindFor('PENDING')).toBe('info');
    expect(bannerKindFor('CONFIRMED')).toBe('success');
    expect(bannerKindFor('FAILED')).toBe('error');
    expect(bannerKindFor('LOST')).toBe('info');
  });

  it('keeps identifier, amount, destination and hash on UNKNOWN', async () => {
    const res = await submitPayIntent(
      {
        intent: intentOnA(),
        target: MISSION_A,
        amount: '2000000',
        details: { description: 'x' },
      },
      {
        pay: async () =>
          operation({ operationId: 'intent-1', paymentState: 'UNKNOWN', txHash: 'c'.repeat(64) }),
        ledger: new PayIntentLedger(),
      },
    );
    expect(res.status).toBe('settled');
    if (res.status !== 'settled') return;
    expect(res.settlement).toMatchObject({
      outcome: 'PENDING',
      paymentState: 'UNKNOWN',
      operationId: 'intent-1',
      amount: '2000000',
      recipient: VENDOR_A,
      missionId: 'mission-A',
      txHash: 'c'.repeat(64),
    });
  });

  it('allows exactly one write per intention (double click included)', async () => {
    const ledger = new PayIntentLedger();
    const pay = vi.fn(async () => operation({ operationId: 'intent-1', paymentState: 'UNKNOWN' }));
    const args = {
      intent: intentOnA(),
      target: MISSION_A,
      amount: '2000000',
      details: { description: 'x' },
    };
    const [first, second] = await Promise.all([
      submitPayIntent(args, { pay, ledger }),
      submitPayIntent(args, { pay, ledger }),
    ]);
    expect(pay).toHaveBeenCalledTimes(1);
    const blocked = [first, second].filter((r) => r.status === 'blocked');
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ code: 'ALREADY_SUBMITTED' });
  });

  it('records a lost response without resending', async () => {
    const ledger = new PayIntentLedger();
    const pay = vi.fn(async () => {
      throw new Error('network down');
    });
    const res = await submitPayIntent(
      { intent: intentOnA(), target: MISSION_A, amount: '2000000', details: { description: 'x' } },
      { pay, ledger, describeError: (e) => (e as Error).message },
    );
    expect(res.status).toBe('settled');
    if (res.status !== 'settled') return;
    expect(res.settlement.outcome).toBe('LOST');
    expect(res.settlement.operationId).toBe('intent-1');
    // A retry of the same intention is refused: only an explicit new order.
    const retry = await submitPayIntent(
      { intent: intentOnA(), target: MISSION_A, amount: '2000000', details: { description: 'x' } },
      { pay, ledger },
    );
    expect(retry).toMatchObject({ status: 'blocked', code: 'ALREADY_SUBMITTED' });
    expect(pay).toHaveBeenCalledTimes(1);
    // An explicit decision produces a brand new identifier.
    expect(restartPayIntent(intentOnA(), 'intent-2').intentId).toBe('intent-2');
  });

  it('reconciles with a read, never a second write', async () => {
    const getOperation = vi.fn(async () =>
      operation({ operationId: 'intent-1', paymentState: 'CONFIRMED', txHash: 'd'.repeat(64) }),
    );
    const pending: PaySettlement = {
      intentId: 'intent-1',
      operationId: 'intent-1',
      orgId: 'org-a',
      missionId: 'mission-A',
      missionLabel: 'Mission A',
      recipient: VENDOR_A,
      amount: '2000000',
      outcome: 'PENDING',
      paymentState: 'UNKNOWN',
      message: '',
    };
    const next = await reconcilePaySettlement(pending, { getOperation });
    expect(getOperation).toHaveBeenCalledWith('intent-1');
    expect(next.outcome).toBe('CONFIRMED');
    expect(next.txHash).toBe('d'.repeat(64));
  });

  it('persists only non-secret references across a screen refresh', () => {
    const storage = window.sessionStorage;
    const pending: PaySettlement = {
      intentId: 'intent-1',
      operationId: 'intent-1',
      orgId: 'org-a',
      missionId: 'mission-A',
      missionLabel: 'Mission A',
      recipient: VENDOR_A,
      amount: '2000000',
      outcome: 'PENDING',
      paymentState: 'UNKNOWN',
      message: 'sin confirmar',
    };
    const list = rememberPendingSettlement(storage, [], pending);
    expect(list).toHaveLength(1);
    const raw = storage.getItem('agent-leash.pending-payments') ?? '';
    expect(raw).not.toMatch(/al_msn_|token/i);
    expect(loadPendingSettlements(storage)[0]).toMatchObject({
      operationId: 'intent-1',
      missionId: 'mission-A',
      amount: '2000000',
    });
    // A confirmed order is no longer kept.
    const after = rememberPendingSettlement(storage, list, { ...pending, outcome: 'CONFIRMED' });
    expect(after).toHaveLength(0);
    expect(loadPendingSettlements(storage)).toHaveLength(0);
    expect(forgetPendingSettlement(storage, list, 'intent-1')).toHaveLength(0);
  });
});
