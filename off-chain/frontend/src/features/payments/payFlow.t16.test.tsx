/**
 * T16 — AL-29: the payment form must never send the payment from a mission
 * other than the visible one.
 *
 * Coverage limits (declared, not hidden): this runs in **jsdom with a mocked
 * `fetch`**, not in a real browser. It reproduces the state machine of the
 * dashboard (open the payment of A → refresh answering only with B → confirm)
 * and asserts on the requests the application issues, but it does not exercise
 * Chromium's rendering, real network timing, or the six-second `setInterval`
 * (the refresh is triggered through the panel's own Refresh button, which calls
 * the same `refreshAll`).
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../../App';
import { setSessionToken } from '../../api';
import {
  VENDOR_A,
  VENDOR_B,
  createMockServer,
  deferred,
  mission,
  org,
  payPosts,
  policy,
} from '../../test/apiMock';

const MISSION_A = mission({
  id: 'mission-A',
  name: 'Mission A',
  spendable: '50000000',
  observedAt: '2026-12-12T00:00:02.000Z',
});
const MISSION_B = mission({
  id: 'mission-B',
  name: 'Mission B',
  spendable: '70000000',
  observedAt: '2026-12-12T00:00:01.000Z',
});

function findTreeCard(name: string): HTMLElement | null {
  const cards = Array.from(document.querySelectorAll('.tree-container .mission-card'));
  return (cards.find((c) => c.textContent?.includes(name)) as HTMLElement | undefined) ?? null;
}

function treeCard(name: string): HTMLElement {
  const card = findTreeCard(name);
  if (!card) throw new Error(`mission card "${name}" not rendered`);
  return card;
}

async function waitForTreeCard(name: string): Promise<HTMLElement> {
  await waitFor(() => {
    expect(findTreeCard(name)).not.toBeNull();
  });
  return treeCard(name);
}

async function openPaymentOf(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(within(treeCard(name)).getByRole('button', { name: 'Pay' }));
  return screen.findByTestId('pay-form-modal');
}

function refreshButton(): HTMLElement {
  return screen.getByRole('button', { name: /^(Refresh|Syncing…)$/ });
}

async function boot(server: ReturnType<typeof createMockServer>) {
  vi.stubGlobal('fetch', server.fetch);
  const user = userEvent.setup();
  render(<App initialView="ops" initialDebugMode skipClientGate />);
  await waitForTreeCard('Mission A');
  // Switch off the 6 s poller: the test drives the refresh explicitly.
  await user.click(screen.getByRole('checkbox', { name: /Auto-sync/i }));
  return user;
}

describe('T16 · AL-29 payment identity', () => {
  it('R03 · prompts after 401 and loads an authorized organization without persisting the credential', async () => {
    const server = createMockServer({orgs:[org('org-a')], missionsByOrg:{'org-a':[MISSION_A]}});
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new Headers(init?.headers).get('Authorization') === 'Bearer test-only' || String(input) === '/api/health') {
        return server.fetch(input, init);
      }
      return new Response(JSON.stringify({ok:false,error:{code:'UNAUTHORIZED',message:'Sign in',retryable:false}}),{status:401});
    });
    try {
      render(<App initialView="ops" initialDebugMode skipClientGate />);
      const user = userEvent.setup();
      await user.type(await screen.findByLabelText('Credencial de operador'), 'test-only');
      await user.click(screen.getByRole('button',{name:'Ingresar'}));
      await waitForTreeCard('Mission A');
      expect(JSON.stringify(sessionStorage)).not.toContain('test-only');
      expect(JSON.stringify(localStorage)).not.toContain('test-only');
    } finally {
      setSessionToken('');
    }
  });

  it('sends nothing when the refresh invalidates the mission being paid', async () => {
    const server = createMockServer({
      orgs: [org('org-a')],
      missionsByOrg: { 'org-a': [MISSION_A, MISSION_B] },
    });
    const user = await boot(server);

    const form = await openPaymentOf(user, 'Mission A');
    expect(screen.getByTestId('pay-modal-identity').textContent).toContain('Mission A');
    expect(screen.getByTestId('pay-modal-identity').textContent).toContain('mission-A');

    await user.type(within(form).getByLabelText('Description'), 'imagery');

    // The refresh now answers with B only — the AL-29 reproduction.
    server.state.missionsByOrg['org-a'] = [MISSION_B];
    await user.click(refreshButton());
    await waitFor(() => {
      expect(screen.getByTestId('pay-modal-block-reason')).toBeTruthy();
    });

    // The dialog still shows A, never B.
    const identity = screen.getByTestId('pay-modal-identity').textContent ?? '';
    expect(identity).toContain('Mission A');
    expect(identity).not.toContain('Mission B');
    expect(screen.getByTestId('pay-modal-block-reason').textContent).toMatch(
      /ya no aparece en la lista/i,
    );
    expect(screen.getByTestId('pay-modal-submit')).toHaveProperty('disabled', true);

    // Even forcing the submit (bypassing the disabled button) writes nothing.
    const { fireEvent } = await import('@testing-library/react');
    fireEvent.submit(screen.getByTestId('pay-form-modal'));
    await waitFor(() => {
      expect(screen.getByTestId('pay-modal-block-reason')).toBeTruthy();
    });

    expect(payPosts(server)).toHaveLength(0);
    expect(server.payCalls).toHaveLength(0);
  });

  it('positive control: exactly one POST, to the mission shown, with the chosen recipient', async () => {
    const server = createMockServer({
      orgs: [org('org-a')],
      missionsByOrg: { 'org-a': [MISSION_A, MISSION_B] },
    });
    const user = await boot(server);

    const form = await openPaymentOf(user, 'Mission A');
    // The destination is chosen explicitly and must survive the refresh.
    await user.selectOptions(within(form).getByLabelText('Allowed Vendor'), VENDOR_B);
    await user.clear(within(form).getByLabelText('Amount'));
    await user.type(within(form).getByLabelText('Amount'), '2');
    await user.type(within(form).getByLabelText('Description'), 'imagery');

    await user.click(refreshButton());
    await waitFor(() => {
      expect(screen.queryByTestId('pay-modal-block-reason')).toBeNull();
    });
    expect((within(form).getByLabelText('Allowed Vendor') as HTMLSelectElement).value).toBe(
      VENDOR_B,
    );

    await user.click(screen.getByTestId('pay-modal-submit'));

    await waitFor(() => {
      expect(server.payCalls).toHaveLength(1);
    });
    expect(payPosts(server)).toEqual(['/api/missions/mission-A/pay']);
    expect(server.payCalls[0]!.body).toMatchObject({
      recipient: VENDOR_B,
      amount: '2000000',
    });
    // One identifier per intention.
    expect(typeof server.payCalls[0]!.body.operationId).toBe('string');
  });

  it('a background refresh does not substitute the destination chosen by the user', async () => {
    const server = createMockServer({
      orgs: [org('org-a')],
      missionsByOrg: { 'org-a': [MISSION_A, MISSION_B] },
    });
    const user = await boot(server);
    const form = await openPaymentOf(user, 'Mission A');
    await user.selectOptions(within(form).getByLabelText('Allowed Vendor'), VENDOR_B);

    // The whitelist loses the chosen address: confirmation must be blocked,
    // not silently redirected to another recipient.
    server.state.missionsByOrg['org-a'] = [
      { ...MISSION_A, policy: policy({ recipients: [VENDOR_A] }) },
      MISSION_B,
    ];
    await user.click(refreshButton());

    await waitFor(() => {
      expect(screen.getByTestId('pay-modal-block-reason').textContent).toMatch(
        /ya no está en la whitelist/i,
      );
    });
    expect(screen.getByTestId('pay-modal-submit')).toHaveProperty('disabled', true);
    expect(payPosts(server)).toHaveLength(0);
  });

  it('R07 · clears the previous cards, private text and consent while B is loading', async () => {
    const server = createMockServer({
      orgs: [org('org-a'), org('org-b')],
      missionsByOrg: { 'org-a': [MISSION_A], 'org-b': [MISSION_B] },
    });
    const user = await boot(server);
    const form = await openPaymentOf(user, 'Mission A');
    await user.type(within(form).getByLabelText('Description'), 'Private notes A');
    await user.click(within(form).getByLabelText(/Publish details/));
    const gate = deferred();
    server.state.hold['org-b'] = gate.promise;
    await user.selectOptions(screen.getByLabelText('Client selector'), 'org-b');
    expect(findTreeCard('Mission A')).toBeNull();
    expect(screen.queryByTestId('pay-form-modal')).toBeNull();
    gate.resolve();
    await waitForTreeCard('Mission B');
    const next = await openPaymentOf(user, 'Mission B');
    expect((within(next).getByLabelText('Description') as HTMLInputElement).value).toBe('');
    expect((within(next).getByLabelText(/Publish details/) as HTMLInputElement).checked).toBe(false);
    expect(payPosts(server)).toHaveLength(0);
  });

  it('R09 · a cascade starting after the form opened prevents payment even on submit', async () => {
    const server = createMockServer({ orgs: [org('org-a')], missionsByOrg: { 'org-a': [MISSION_A] } });
    const user = await boot(server);
    const form = await openPaymentOf(user, 'Mission A');
    server.state.cascades = [{
      cascadeId: 'cascade-a', targetMissionId: MISSION_A.id, totalNodes: 1,
      completedNodes: 0, pendingNodes: 1, phase: 'WAITING', nodes: [],
    }];
    await user.click(refreshButton());
    await waitFor(() => expect((within(form).getByRole('button', {name:'Send Direct Payment'}) as HTMLButtonElement).disabled).toBe(true));
    const { fireEvent } = await import('@testing-library/react');
    fireEvent.submit(form);
    expect(payPosts(server)).toHaveLength(0);
  });

  it('organization change with inverted responses: the late load never wins', async () => {
    const server = createMockServer({
      orgs: [org('org-a'), org('org-b')],
      missionsByOrg: {
        'org-a': [MISSION_A],
        'org-b': [mission({ id: 'mission-C', name: 'Mission C', spendable: '30000000' })],
      },
    });
    const user = await boot(server);

    const form = await openPaymentOf(user, 'Mission A');
    await user.type(within(form).getByLabelText('Description'), 'imagery');

    // org-a's answer is held back so it lands *after* org-b's.
    const gate = deferred();
    server.state.hold['org-a'] = gate.promise;

    const orgSelect = screen.getByLabelText('Client selector') as HTMLSelectElement;
    await user.selectOptions(orgSelect, 'org-b');
    await waitForTreeCard('Mission C');

    // Now the stale org-a response arrives.
    gate.resolve();
    await new Promise((r) => setTimeout(r, 20));

    // The screen still belongs to org-b: the late load was discarded.
    expect(findTreeCard('Mission A')).toBeNull();
    expect(findTreeCard('Mission C')).not.toBeNull();

    // The payment opened under org-a can no longer be confirmed.
    const { fireEvent } = await import('@testing-library/react');
    const modal = screen.queryByTestId('pay-form-modal');
    if (modal) {
      fireEvent.submit(modal);
      await waitFor(() => {
        expect(screen.getByTestId('pay-modal-block-reason')).toBeTruthy();
      });
    }
    expect(payPosts(server)).toHaveLength(0);
  });
});
