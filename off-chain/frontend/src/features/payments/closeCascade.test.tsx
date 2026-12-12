/**
 * AL-10 / Plan §4: Dashboard async close cascade recovery, active-filter
 * visibility for UNKNOWN / waiting missions, action locking, and tab-reload
 * persistence (reproduced via unmount + re-render preserving sessionStorage and
 * server GET /api/close-cascades state, without storing tokens).
 */

import { describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../App';
import { createMockServer, mission, operation, org } from '../../test/apiMock';
import type { CascadeProgress } from '../../types';

const ROOT = mission({ id: 'mission-root', name: 'NAVIDAD-2026', spendable: '50000000' });
const CHILD = mission({
  id: 'mission-child',
  rootId: 'mission-root',
  parentId: 'mission-root',
  depth: 1,
  name: 'NAVIDAD-2026-Heladera',
  status: 'UNKNOWN',
  spendable: '20000000',
});

function findTreeCard(name: string): HTMLElement | null {
  const cards = Array.from(document.querySelectorAll('.tree-container .mission-card'));
  return (cards.find((c) => c.textContent?.includes(name)) as HTMLElement | undefined) ?? null;
}

describe('AL-10 · Dashboard async close cascade recovery', () => {
  it('R09 · waits for a three-second progress read without overlapping full refreshes', async () => {
    const server = createMockServer({ orgs: [org('org-a')], missionsByOrg: { 'org-a': [ROOT] } });
    server.state.cascades = [{
      cascadeId: 'slow', targetMissionId: ROOT.id, phase: 'WAITING',
      completedNodes: 0, pendingNodes: 1, totalNodes: 1, nodes: [],
    }];
    let slowReads = 0;
    let slow = false;
    vi.useFakeTimers();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (slow && String(input).includes('/api/close-cascades')) {
        slowReads++;
        await new Promise(resolve => setTimeout(resolve, 3000));
        server.state.cascades = [];
      }
      return server.fetch(input, init);
    });
    try {
      render(<App initialView="ops" initialDebugMode skipClientGate />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.queryByTestId('mission-closing-overlay-' + ROOT.id)).not.toBeNull();
      const loads = () => server.calls.filter(c => c.url.startsWith('/api/missions')).length;
      const initial = loads();
      slow = true;
      await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
      expect(slowReads).toBe(1);
      expect(loads()).toBe(initial);
      slow = false;
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      expect(screen.queryByTestId('mission-closing-overlay-' + ROOT.id)).toBeNull();
      expect(loads()).toBe(initial + 1);
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('sends async:true, keeps UNKNOWN and closing missions visible in active filter, disables incompatible actions, and recovers after tab reload', async () => {
    window.sessionStorage.clear();
    const closeBodies: Array<{ missionId: string; body: Record<string, unknown> }> = [];

    const activeCascade = (opId: string): CascadeProgress => ({
      cascadeId: opId,
      targetMissionId: ROOT.id,
      totalNodes: 2,
      completedNodes: 0,
      pendingNodes: 2,
      phase: 'WAITING',
      blockingMissionId: CHILD.id,
      blockingTxHash: 'e4'.repeat(32),
      lastReason: 'Esperando confirmación del indexador en Heladera',
      nextCheckAt: new Date(Date.now() + 5_000).toISOString(),
      nodes: [
        {
          missionId: CHILD.id,
          depth: 1,
          parentId: ROOT.id,
          operationId: `${opId}:cascade:${CHILD.id}`,
          status: 'UNKNOWN',
          phase: 'VERIFYING',
          txHash: 'e4'.repeat(32),
          lastReason: 'Esperando confirmación del indexador en Heladera',
        },
        {
          missionId: ROOT.id,
          depth: 0,
          parentId: null,
          operationId: opId,
          status: 'PENDING',
          phase: 'PENDING',
        },
      ],
    });

    const server = createMockServer({
      orgs: [org('org-a')],
      missionsByOrg: { 'org-a': [ROOT, CHILD] },
    });

    let currentOpId = '';
    server.state.onClose = (call) => {
      closeBodies.push(call);
      currentOpId = String(call.body.operationId);
      const cascade = activeCascade(currentOpId);
      server.state.cascades = [cascade];
      return operation({
        operationId: currentOpId,
        kind: 'CLOSE',
        missionId: call.missionId,
        paymentState: 'UNKNOWN',
        result: {
          message: 'Cascade close paused (0/2 closed)',
          cascade,
        },
      });
    };

    vi.stubGlobal('fetch', server.fetch);
    const user = userEvent.setup();
    render(<App initialView="ops" initialDebugMode skipClientGate />);

    await waitFor(() => {
      expect(findTreeCard('NAVIDAD-2026')).not.toBeNull();
    });

    // Even with the default active filter ("Solo activas"), UNKNOWN child mission remains visible!
    expect(findTreeCard('NAVIDAD-2026-Heladera')).not.toBeNull();

    await user.click(screen.getByRole('checkbox', { name: /Auto-sync/i }));

    // Trigger Close on root mission.
    const rootCard = findTreeCard('NAVIDAD-2026')!;
    await user.click(within(rootCard).getByRole('button', { name: 'Close' }));

    await waitFor(() => {
      expect(closeBodies).toHaveLength(1);
    });
    expect(closeBodies[0]!.body.async).toBe(true);
    expect(typeof closeBodies[0]!.body.operationId).toBe('string');

    // Non-secret UUID persisted under sessionStorage (no tokens stored!).
    const storedKey = Object.keys(window.sessionStorage).find((k) => k.startsWith('al.close.intent:'));
    expect(storedKey).toBeTruthy();
    expect(window.sessionStorage.getItem(storedKey!)).toBe(currentOpId);
    for (let i = 0; i < window.sessionStorage.length; i++) {
      const k = window.sessionStorage.key(i)!;
      expect(window.sessionStorage.getItem(k)).not.toMatch(/al_msn_|al_cli_|al_adm_/);
    }

    // Active close panel appears with node progress, blocking mission/txHash, and read-only button.
    const panel = await screen.findByTestId('active-close-cascades');
    expect(panel.textContent).toContain('0/2');
    expect(panel.textContent).toContain('WAITING');
    expect(panel.textContent).toContain('Esperando confirmación del indexador en Heladera');

    // Incompatible actions (Pay, Delegate, Token, Close) are disabled while cascade is active.
    const updatedRootCard = findTreeCard('NAVIDAD-2026')!;
    expect((within(updatedRootCard).getByRole('button', { name: 'Pay' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(updatedRootCard).getByRole('button', { name: 'Delegate' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(updatedRootCard).getByRole('button', { name: 'Token' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(updatedRootCard).getByRole('button', { name: 'Closing…' }) as HTMLButtonElement).disabled).toBe(true);

    // Simulate closing and reopening the tab (unmount + remount App against same server).
    cleanup();
    render(<App initialView="ops" initialDebugMode skipClientGate />);

    const recoveredPanel = await screen.findByTestId('active-close-cascades');
    expect(recoveredPanel.textContent).toContain('0/2');
    expect(recoveredPanel.textContent).toContain('WAITING');
    // Still only ONE POST /close was ever sent!
    expect(closeBodies).toHaveLength(1);

    // Clicking "Consultar estado" triggers read-only GET /api/operations/:id without resending POST /close.
    server.state.cascades = [];
    server.state.operations[currentOpId] = operation({
      operationId: currentOpId,
      kind: 'CLOSE',
      missionId: ROOT.id,
      paymentState: 'CONFIRMED',
      txHash: 'ff'.repeat(32),
      result: {
        message: 'Cascade close confirmed (2/2 missions closed).',
      },
    });
    await user.click(screen.getByTestId(`cascade-check-${currentOpId}`));

    await waitFor(() => {
      expect(screen.queryByTestId('active-close-cascades')).toBeNull();
    });
    expect(closeBodies).toHaveLength(1);
    cleanup();
  });

  it('Audit historical rows · an old CREATED close must not be presented as a running job', async () => {
    window.sessionStorage.clear();
    const server = createMockServer({ orgs: [org('org-a')], missionsByOrg: { 'org-a': [ROOT] } });
    server.state.cascades = [];
    server.state.operations['old'] = operation({
      operationId: 'old',
      kind: 'CLOSE',
      missionId: ROOT.id,
      paymentState: 'CREATED',
    });
    vi.stubGlobal('fetch', server.fetch);
    render(<App initialView="ops" initialDebugMode skipClientGate />);
    await waitFor(() => expect(findTreeCard('NAVIDAD-2026')).not.toBeNull());
    const card = findTreeCard('NAVIDAD-2026')!;
    const buttons = within(card).getAllByRole('button') as HTMLButtonElement[];
    expect(buttons.some((b) => b.textContent === 'Close' && !b.disabled)).toBe(true);
    expect(buttons.some((b) => b.textContent === 'Closing…')).toBe(false);
    expect((within(card).getByRole('button', { name: 'Pay' }) as HTMLButtonElement).disabled).toBe(false);
    expect((within(card).getByRole('button', { name: 'Delegate' }) as HTMLButtonElement).disabled).toBe(false);
    expect((within(card).getByRole('button', { name: 'Token' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByTestId('active-close-cascades')).toBeNull();
    expect(screen.queryByTestId('review-operations')).toBeNull();
    cleanup();
  });

  it('distinguishes historical rows alongside an active branch, query failures, real uncertain spends, and clean completion on reload', async () => {
    window.sessionStorage.clear();
    const OTHER = mission({
      id: 'mission-other',
      rootId: 'mission-other',
      parentId: null,
      name: 'CAMPANA-B',
      spendable: '30000000',
    });
    const UNCERTAIN_MISSION = mission({
      id: 'mission-uncertain',
      rootId: 'mission-uncertain',
      parentId: null,
      name: 'MISION-INCIERTA',
      spendable: '15000000',
    });

    const server = createMockServer({
      orgs: [org('org-a')],
      missionsByOrg: { 'org-a': [ROOT, OTHER, UNCERTAIN_MISSION] },
    });

    // Historical unsubmitted close on ROOT + real uncertain PAY with txHash on UNCERTAIN_MISSION
    server.state.operations['legacy-created'] = operation({
      operationId: 'legacy-created',
      kind: 'CLOSE',
      missionId: ROOT.id,
      paymentState: 'CREATED',
    });
    server.state.operations['uncertain-pay'] = operation({
      operationId: 'uncertain-pay',
      kind: 'PAY',
      missionId: UNCERTAIN_MISSION.id,
      paymentState: 'UNKNOWN',
      txHash: 'c1'.repeat(32),
      result: {
        message: 'Pending confirmation',
        reconciliation: {
          required: true,
          autoRetryBlocked: true,
          reason: 'Pending confirmation',
          observed: 'NOT_OBSERVED',
          lastCheckedAt: new Date().toISOString(),
        },
      },
    });
    // Real persisted active cascade ONLY on OTHER
    server.state.cascades = [
      {
        cascadeId: 'live-cascade-other',
        targetMissionId: OTHER.id,
        totalNodes: 1,
        completedNodes: 0,
        pendingNodes: 1,
        phase: 'WAITING',
        blockingMissionId: OTHER.id,
        blockingTxHash: 'a2'.repeat(32),
        nodes: [
          {
            missionId: OTHER.id,
            depth: 0,
            parentId: null,
            operationId: 'live-cascade-other',
            status: 'UNKNOWN',
            phase: 'VERIFYING',
            txHash: 'a2'.repeat(32),
          },
        ],
      },
    ];

    vi.stubGlobal('fetch', server.fetch);
    const user = userEvent.setup();
    render(<App initialView="ops" initialDebugMode skipClientGate />);

    await waitFor(() => expect(findTreeCard('NAVIDAD-2026')).not.toBeNull());

    // 1. Active cascade shows ONLY for CAMPANA-B; NAVIDAD-2026 remains fully actionable despite legacy-created.
    const activePanel = await screen.findByTestId('active-close-cascades');
    expect(activePanel.textContent).toContain('CAMPANA-B');
    expect(activePanel.textContent).not.toContain('NAVIDAD-2026');
    const rootCard = findTreeCard('NAVIDAD-2026')!;
    expect((within(rootCard).getByRole('button', { name: 'Close' }) as HTMLButtonElement).disabled).toBe(false);

    // 2. Real uncertain spend appears in separate review-operations panel (NOT Closing...) & protects its mission.
    const reviewPanel = await screen.findByTestId('review-operations');
    expect(reviewPanel.textContent).toContain('MISION-INCIERTA');
    const uncertainCard = findTreeCard('MISION-INCIERTA')!;
    expect(screen.getByTestId(`mission-review-badge-${UNCERTAIN_MISSION.id}`)).toBeTruthy();
    expect((within(uncertainCard).getByRole('button', { name: 'Pay' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(uncertainCard).getByRole('button', { name: 'Close' }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(uncertainCard).queryByRole('button', { name: 'Closing…' })).toBeNull();

    // 3. After reload when live cascade completes (cascades -> []), legacy row does NOT reactivate Closing...
    server.state.cascades = [];
    cleanup();
    render(<App initialView="ops" initialDebugMode skipClientGate />);
    await waitFor(() => expect(findTreeCard('NAVIDAD-2026')).not.toBeNull());
    expect(screen.queryByTestId('active-close-cascades')).toBeNull();
    expect(screen.getByTestId('review-operations').textContent).toContain('MISION-INCIERTA');
    expect((within(findTreeCard('NAVIDAD-2026')!).getByRole('button', { name: 'Close' }) as HTMLButtonElement).disabled).toBe(false);

    // 4. Reconciling the uncertain spend via read-only Consultar estado clears review-operations without sending new txs.
    server.state.operations['uncertain-pay'] = operation({
      operationId: 'uncertain-pay',
      kind: 'PAY',
      missionId: UNCERTAIN_MISSION.id,
      paymentState: 'CONFIRMED',
      txHash: 'c1'.repeat(32),
    });
    await user.click(screen.getByTestId('review-check-uncertain-pay'));
    await waitFor(() => {
      expect(screen.queryByTestId('review-operations')).toBeNull();
    });
    expect((within(findTreeCard('MISION-INCIERTA')!).getByRole('button', { name: 'Pay' }) as HTMLButtonElement).disabled).toBe(false);

    // 5. Query error on /api/close-cascades surfaces error banner distinctly without mistaking error for empty list.
    const baseFetch = server.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/api/close-cascades')) {
        return {
          ok: false,
          status: 503,
          text: async () => JSON.stringify({ ok: false, error: { code: 'INTERNAL_ERROR', message: 'db down', retryable: true } }),
        } as Response;
      }
      return baseFetch(input, init);
    });
    cleanup();
    render(<App initialView="ops" initialDebugMode skipClientGate />);
    const errBanner = await screen.findByTestId('cascades-fetch-error');
    expect(errBanner.textContent).toContain('/api/close-cascades');
    await waitFor(() => expect(findTreeCard('NAVIDAD-2026')).not.toBeNull());
    expect((within(findTreeCard('NAVIDAD-2026')!).getByRole('button', { name: 'Close' }) as HTMLButtonElement).disabled).toBe(false);
    cleanup();
  });

  it('dims parent and all child cards with a centered spinner and disables all buttons while closing', async () => {
    window.sessionStorage.clear();
    const CHILD_A = mission({
      id: 'mission-child-a',
      rootId: ROOT.id,
      parentId: ROOT.id,
      depth: 1,
      name: 'NAVIDAD-2026-Licuadora',
      status: 'ACTIVE',
      spendable: '10000000',
    });
    const CHILD_B = mission({
      id: 'mission-child-b',
      rootId: ROOT.id,
      parentId: ROOT.id,
      depth: 1,
      name: 'NAVIDAD-2026-Heladera',
      status: 'ACTIVE',
      spendable: '10000000',
    });

    const server = createMockServer({
      orgs: [org('org-a')],
      missionsByOrg: { 'org-a': [ROOT, CHILD_A, CHILD_B] },
    });

    let resolveClose!: (op: ReturnType<typeof operation>) => void;
    server.state.onClose = (call) =>
      new Promise((resolve) => {
        resolveClose = resolve;
        void call;
      }) as unknown as ReturnType<typeof operation>;

    vi.stubGlobal('fetch', server.fetch);
    const user = userEvent.setup();
    render(<App initialView="ops" initialDebugMode skipClientGate />);

    await waitFor(() => expect(findTreeCard('NAVIDAD-2026')).not.toBeNull());
    await user.click(screen.getByRole('checkbox', { name: /Auto-sync/i }));

    await user.click(within(findTreeCard('NAVIDAD-2026')!).getByRole('button', { name: 'Close' }));

    await waitFor(() => {
      expect(screen.getByTestId(`mission-closing-overlay-${ROOT.id}`)).toBeTruthy();
    });

    for (const [name, id] of [
      ['NAVIDAD-2026', ROOT.id],
      ['NAVIDAD-2026-Licuadora', CHILD_A.id],
      ['NAVIDAD-2026-Heladera', CHILD_B.id],
    ] as const) {
      const card = findTreeCard(name)!;
      expect(card.classList.contains('mission-card--closing')).toBe(true);
      expect(within(card).getByTestId(`mission-closing-overlay-${id}`)).toBeTruthy();
      for (const btn of within(card).getAllByRole('button') as HTMLButtonElement[]) {
        expect(btn.disabled).toBe(true);
      }
      expect(within(card).getByRole('button', { name: 'Closing…' })).toBeTruthy();
    }

    resolveClose(
      operation({
        operationId: 'op-close-done',
        kind: 'CLOSE',
        missionId: ROOT.id,
        paymentState: 'CONFIRMED',
        txHash: 'aa'.repeat(32),
      }),
    );
    cleanup();
  });
});

