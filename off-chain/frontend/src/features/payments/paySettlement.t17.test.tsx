/**
 * T17 — AL-30: the dashboard must not report success, nor rotate the operation
 * identifier, when the payment is uncertain.
 *
 * Coverage limits (declared, not hidden): jsdom + mocked `fetch`. "Refreshing
 * the screen" is reproduced by unmounting and re-rendering the application
 * (sessionStorage survives, as it would across an F5), not by a real browser
 * reload. No real browser, no real network, no preprod.
 */
import { describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../App';
import {
  createMockServer,
  mission,
  operation,
  org,
  payPosts,
} from '../../test/apiMock';
import type { PaymentState } from '../../types';

const MISSION_A = mission({ id: 'mission-A', name: 'Mission A', spendable: '50000000' });

function findTreeCard(name: string): HTMLElement | null {
  const cards = Array.from(document.querySelectorAll('.tree-container .mission-card'));
  return (cards.find((c) => c.textContent?.includes(name)) as HTMLElement | undefined) ?? null;
}

function banner(): HTMLElement | null {
  return document.querySelector('.banner') as HTMLElement | null;
}

async function boot(server: ReturnType<typeof createMockServer>) {
  vi.stubGlobal('fetch', server.fetch);
  const user = userEvent.setup();
  render(<App initialView="ops" initialDebugMode skipClientGate />);
  await waitFor(() => {
    expect(findTreeCard('Mission A')).not.toBeNull();
  });
  await user.click(screen.getByRole('checkbox', { name: /Auto-sync/i }));
  return user;
}

async function fillAndOpen(user: ReturnType<typeof userEvent.setup>) {
  await user.click(within(findTreeCard('Mission A')!).getByRole('button', { name: 'Pay' }));
  const form = await screen.findByTestId('pay-form-modal');
  await user.type(within(form).getByLabelText('Description'), 'imagery');
  return form;
}

function answerWith(server: ReturnType<typeof createMockServer>, state: PaymentState) {
  server.state.onPay = (call) =>
    operation({
      operationId: String(call.body.operationId),
      missionId: call.missionId,
      paymentState: state,
      ...(state === 'UNKNOWN' ? { txHash: 'c'.repeat(64) } : {}),
    });
}

describe('T17 · AL-30 uncertain payment', () => {
  it('UNKNOWN: no success, identifier kept, screen refresh recovers it, query confirms without re-paying', async () => {
    const server = createMockServer({
      orgs: [org('org-a')],
      missionsByOrg: { 'org-a': [MISSION_A] },
    });
    answerWith(server, 'UNKNOWN');
    const user = await boot(server);
    await fillAndOpen(user);

    await user.click(screen.getByTestId('pay-modal-submit'));
    await waitFor(() => {
      expect(server.payCalls).toHaveLength(1);
    });
    const operationId = String(server.payCalls[0]!.body.operationId);

    // No anticipated success: the banner is informational, not a success.
    await waitFor(() => {
      expect(banner()?.textContent).toMatch(/sin confirmar/i);
    });
    expect(banner()?.className).toContain('banner--info');
    expect(banner()?.className).not.toContain('banner--success');

    // The dialog stays open and keeps the whole intention.
    const settlement = await screen.findByTestId('pay-settlement');
    expect(screen.getByTestId('pay-settlement-operation').textContent).toBe(operationId);
    expect(settlement.textContent).toContain('UNKNOWN');
    expect(settlement.textContent).toContain('2 tADA');
    expect(settlement.textContent).toContain('Mission A');
    // The hash that is available is shown.
    expect(settlement.textContent).toContain('cccccccccc');

    // --- screen refresh -----------------------------------------------------
    cleanup();
    render(<App initialView="ops" initialDebugMode skipClientGate />);
    await waitFor(() => {
      expect(screen.getByTestId('pending-settlements')).toBeTruthy();
    });
    expect(screen.getByTestId(`pending-settlement-${operationId}`)).toBeTruthy();
    // Nothing secret survived the refresh.
    const stored = window.sessionStorage.getItem('agent-leash.pending-payments') ?? '';
    expect(stored).toContain(operationId);
    expect(stored).not.toMatch(/al_msn_|al_cli_|token/i);

    // --- late confirmation, via a read-only query ---------------------------
    server.state.operations[operationId] = operation({
      operationId,
      missionId: 'mission-A',
      paymentState: 'CONFIRMED',
      txHash: 'd'.repeat(64),
    });
    const postsBefore = payPosts(server).length;
    await user.click(screen.getByTestId(`pending-check-${operationId}`));

    await waitFor(() => {
      expect(banner()?.textContent).toMatch(/Pago confirmado \(CONFIRMED\)/);
    });
    expect(banner()?.className).toContain('banner--success');
    expect(payPosts(server)).toHaveLength(postsBefore);
    expect(
      server.calls.some((c) => c.method === 'GET' && c.url === `/api/operations/${operationId}`),
    ).toBe(true);
    // Reconciled: it is no longer pending.
    expect(screen.queryByTestId(`pending-settlement-${operationId}`)).toBeNull();
  });

  it('REJECTED: explains the reason and needs an explicit decision for another order', async () => {
    const server = createMockServer({
      orgs: [org('org-a')],
      missionsByOrg: { 'org-a': [MISSION_A] },
    });
    answerWith(server, 'REJECTED');
    const user = await boot(server);
    await fillAndOpen(user);

    await user.click(screen.getByTestId('pay-modal-submit'));
    await waitFor(() => {
      expect(server.payCalls).toHaveLength(1);
    });
    const firstId = String(server.payCalls[0]!.body.operationId);

    await waitFor(() => {
      expect(banner()?.textContent).toMatch(/rechazado \(REJECTED\)/i);
    });
    expect(banner()?.className).toContain('banner--error');

    // Submitting again without an explicit decision writes nothing.
    fireEvent.submit(screen.getByTestId('pay-form-modal'));
    await new Promise((r) => setTimeout(r, 30));
    expect(server.payCalls).toHaveLength(1);
    const modalForm = screen.getByTestId('pay-form-modal');
    expect(within(modalForm).getByTestId('pay-validation-error').textContent).toMatch(
      /ya se envió/i,
    );

    // The explicit decision issues a brand-new identifier.
    answerWith(server, 'CONFIRMED');
    await user.click(screen.getByTestId('pay-settlement-new-order'));
    await user.click(screen.getByTestId('pay-modal-submit'));
    await waitFor(() => {
      expect(server.payCalls).toHaveLength(2);
    });
    const secondId = String(server.payCalls[1]!.body.operationId);
    expect(secondId).not.toBe(firstId);
    expect(payPosts(server)).toEqual([
      '/api/missions/mission-A/pay',
      '/api/missions/mission-A/pay',
    ]);
  });

  it('lost response: keeps the reference, never resends, and reconciles by reading', async () => {
    const server = createMockServer({
      orgs: [org('org-a')],
      missionsByOrg: { 'org-a': [MISSION_A] },
    });
    server.state.onPay = () => {
      throw new Error('socket hang up');
    };
    const user = await boot(server);
    await fillAndOpen(user);

    await user.click(screen.getByTestId('pay-modal-submit'));
    await waitFor(() => {
      expect(server.payCalls).toHaveLength(1);
    });
    const operationId = String(server.payCalls[0]!.body.operationId);

    await waitFor(() => {
      expect(screen.getByTestId('pay-settlement-headline').textContent).toMatch(
        /No se recibió respuesta/i,
      );
    });
    expect(screen.getByTestId('pay-settlement-operation').textContent).toBe(operationId);

    // No automatic retry, and a manual one is refused for the same intention.
    fireEvent.submit(screen.getByTestId('pay-form-modal'));
    await new Promise((r) => setTimeout(r, 30));
    expect(server.payCalls).toHaveLength(1);

    // The order had actually been written server-side: the query finds it.
    server.state.operations[operationId] = operation({
      operationId,
      missionId: 'mission-A',
      paymentState: 'CONFIRMED',
      txHash: 'e'.repeat(64),
    });
    await user.click(screen.getByTestId('pay-settlement-check'));
    await waitFor(() => {
      expect(banner()?.textContent).toMatch(/Pago confirmado \(CONFIRMED\)/);
    });
    expect(server.payCalls).toHaveLength(1);
  });

  it('double click: one single order and one single identifier', async () => {
    const server = createMockServer({
      orgs: [org('org-a')],
      missionsByOrg: { 'org-a': [MISSION_A] },
    });
    answerWith(server, 'UNKNOWN');
    const user = await boot(server);
    await fillAndOpen(user);

    const submit = screen.getByTestId('pay-modal-submit');
    fireEvent.click(submit);
    fireEvent.click(submit);
    fireEvent.click(submit);

    await waitFor(() => {
      expect(server.payCalls.length).toBeGreaterThan(0);
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(server.payCalls).toHaveLength(1);
    expect(payPosts(server)).toEqual(['/api/missions/mission-A/pay']);
    const ids = new Set(server.payCalls.map((c) => String(c.body.operationId)));
    expect(ids.size).toBe(1);
  });
});
