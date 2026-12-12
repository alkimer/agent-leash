import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from './App';
import {
  VENDOR_A,
  VENDOR_B,
  createMockServer,
  mission,
  operation,
  org,
  policy,
} from './test/apiMock';
import type {
  CustodyWalletsView,
  DistributorView,
  FeeRecord,
  HouseWalletTransactionsView,
  OrgDebugView,
  ProviderRecord,
  TopUpRecord,
} from './types';

function makeVendor(
  over: Partial<ProviderRecord> & { providerId: string; name: string; walletAddress: string },
): ProviderRecord {
  return {
    description: 'Verified vendor',
    createdAt: '2026-12-12T10:00:00.000Z',
    updatedAt: '2026-12-12T10:00:00.000Z',
    ...over,
  };
}

function withPortalEndpoints(
  baseFetch: typeof fetch,
  extra: {
    topups?: TopUpRecord[];
    fees?: FeeRecord[];
    custodyWallets?: CustodyWalletsView;
    distributor?: DistributorView;
    houseWalletTxs?: HouseWalletTransactionsView;
    orgDebugByOrg?: Record<string, OrgDebugView>;
    onRotateClientToken?: (orgId: string) => unknown | Promise<unknown>;
    onCreateRoot?: (body: Record<string, unknown>) => unknown | Promise<unknown>;
    onRotateToken?: (missionId: string) => unknown | Promise<unknown>;
    onTopUp?: (body: Record<string, unknown>) => unknown;
  } = {},
): typeof fetch {
  return vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const [path] = url.split('?');
    const body =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};

    const ok = (data: unknown) =>
      ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, data }),
      }) as unknown as Response;

    if (method === 'GET' && path === '/api/client/topups' && extra.topups) {
      return ok(extra.topups);
    }
    if (method === 'GET' && path === '/api/client/fees' && extra.fees) {
      return ok(extra.fees);
    }
    if (method === 'GET' && path === '/api/client/wallets') {
      const baseRes = await baseFetch(input as RequestInfo, init);
      const parsed = JSON.parse(await baseRes.text()) as { ok: true; data: Record<string, unknown> };
      return ok({
        ...parsed.data,
        sponsor: {
          address: 'addr_test1sponsor_11111111111111111111111111111111111111111111',
          confirmedLovelace: '25000000',
          freeLovelace: '25000000',
          reservedLovelace: '0',
          utxoCount: 3,
          freshness: 'LIVE',
          accountIndex: 0,
          paymentPkh: 'sponsor-pkh-1234',
          totalFeesPaid: '1200000',
        },
      });
    }
    if (method === 'POST' && path === '/api/missions/root' && extra.onCreateRoot) {
      return ok(await extra.onCreateRoot(body));
    }
    const tokMatch = /^\/api\/missions\/([^/]+)\/token$/.exec(path);
    if (method === 'POST' && tokMatch && extra.onRotateToken) {
      return ok(await extra.onRotateToken(decodeURIComponent(tokMatch[1]!)));
    }
    if (method === 'POST' && path === '/api/admin/test-topups' && extra.onTopUp) {
      return ok(extra.onTopUp(body));
    }
    if (method === 'GET' && path === '/api/admin/wallets' && extra.custodyWallets) {
      return ok(extra.custodyWallets);
    }
    if (method === 'GET' && path === '/api/admin/distributor' && extra.distributor) {
      return ok(extra.distributor);
    }
    if (
      method === 'GET' &&
      path === '/api/admin/house-wallets/transactions' &&
      extra.houseWalletTxs
    ) {
      return ok(extra.houseWalletTxs);
    }
    const debugMatch = /^\/api\/orgs\/([^/]+)\/debug$/.exec(path);
    if (method === 'GET' && debugMatch && extra.orgDebugByOrg) {
      const targetOrg = decodeURIComponent(debugMatch[1]!);
      const view = extra.orgDebugByOrg[targetOrg];
      if (view) return ok(view);
    }
    const clientCredMatch = /^\/api\/orgs\/([^/]+)\/client-credential$/.exec(path);
    if (method === 'POST' && clientCredMatch && extra.onRotateClientToken) {
      return ok(await extra.onRotateClientToken(decodeURIComponent(clientCredMatch[1]!)));
    }

    return baseFetch(input as RequestInfo, init);
  }) as unknown as typeof fetch;
}

async function signInAsClient(
  user: ReturnType<typeof userEvent.setup>,
  orgId: string,
): Promise<HTMLElement> {
  const card = await screen.findByTestId(`client-gate-card-${orgId}`);
  await user.click(card);
  const form = await screen.findByTestId('client-gate-password-form');
  await user.type(within(form).getByLabelText('Password'), '1234');
  await user.click(within(form).getByRole('button', { name: 'Sign In' }));
  return screen.findByTestId('client-portal');
}

describe('Client Portal (Apple-style minimalist view)', () => {
  it('shows big client selector, requires password 1234, hides operator tabs until debug icon is clicked, and reveals Cardano links in Advanced Mode', async () => {
    const rootMission = mission({
      id: 'root-1',
      name: 'Cloud Operations Q4',
      depth: 0,
      reserved: '60000000',
      spendable: '50000000',
      policy: policy({ maxPayment: '20000000', recipients: [VENDOR_A, VENDOR_B] }),
      observedAt: '2026-12-12T11:00:00.000Z',
    });
    const childMission = mission({
      id: 'child-1',
      rootId: 'root-1',
      parentId: 'root-1',
      name: 'Server Sub-Mission',
      depth: 1,
      reserved: '20000000',
      spendable: '18000000',
      policy: policy({ maxPayment: '10000000', recipients: [VENDOR_A] }),
      observedAt: '2026-12-12T11:05:00.000Z',
    });
    // Expired mission still ACTIVE in storage — its reserved must NOT be double-counted
    const expiredMission = mission({
      id: 'expired-1',
      name: 'Expired Mission',
      depth: 0,
      reserved: '10000000',
      spendable: '8500000',
      policy: policy({ expiryMs: Date.now() - 60_000, recipients: [VENDOR_A] }),
      observedAt: '2026-12-12T09:00:00.000Z',
    });

    const payOp = operation({
      operationId: 'op-pay-1',
      kind: 'PAY',
      missionId: 'child-1',
      amount: '5000000',
      fee: '180000',
      txHash: 'f'.repeat(64),
      paymentState: 'CONFIRMED',
      details: {
        description: 'December instance renewal',
        provider: 'Cloud Hosting SA',
        invoiceId: 'INV-991',
      },
      result: {
        message: 'Confirmed',
        intent: {
          kind: 'PAY',
          missionId: 'child-1',
          recipient: VENDOR_A,
          amount: '5000000',
          txHash: 'f'.repeat(64),
          recordedAt: '2026-12-12T11:10:00.000Z',
        },
      },
      updatedAt: '2026-12-12T11:10:00.000Z',
    });

    const server = createMockServer({
      orgs: [org('org-a', 'Acme Corp')],
      missionsByOrg: { 'org-a': [rootMission, childMission, expiredMission] },
      providers: [
        makeVendor({ providerId: 'p1', name: 'Cloud Hosting SA', walletAddress: VENDOR_A }),
        makeVendor({ providerId: 'p2', name: 'Design Studio', walletAddress: VENDOR_B }),
      ],
    });
    server.state.operations[payOp.operationId] = payOp;

    const mockFetch = withPortalEndpoints(server.fetch, {
      topups: [
        {
          topupId: 'top-1',
          orgId: 'org-a',
          network: 'preprod',
          amount: '100000000',
          treasuryLovelace: undefined as unknown as string,
          sponsorLovelace: undefined as unknown as string,
          simulatedUsdCents: 0,
          simulatedMarkupCents: 0,
          status: 'CONFIRMED',
          txHash: '1'.repeat(64),
          createdAt: '2026-12-12T10:00:00.000Z',
          updatedAt: '2026-12-12T10:00:00.000Z',
        },
      ],
      fees: [
        {
          id: 1,
          orgId: 'org-a',
          network: 'preprod',
          txHash: 'f'.repeat(64),
          costType: 'NETWORK_FEE',
          amount: '180000',
          operationId: 'op-pay-1',
          missionId: 'child-1',
          recordedAt: '2026-12-12T11:10:00.000Z',
        },
      ],
      onRotateToken: (missionId) => ({
        missionId,
        missionToken: `al_msn_rotated_${missionId}_secret`,
        missionCredential: {
          credentialId: 'cred-1',
          orgId: 'org-a',
          kind: 'mission',
          missionId,
          tokenPrefix: 'al_msn_rot',
          createdAt: '2026-12-12T11:10:00.000Z',
          token: `al_msn_rotated_${missionId}_secret`,
        },
        mcpConfig: { mcpServers: {} },
      }),
    });

    vi.stubGlobal('fetch', mockFetch);
    const user = userEvent.setup();
    render(<App />);

    // Starts on big Client Picker landing screen
    const gateCard = await screen.findByTestId('client-gate-card-org-a');
    expect(within(gateCard).getByText('Acme Corp')).toBeTruthy();
    expect(within(gateCard).queryByText(/active mission/i)).toBeNull();
    expect(within(gateCard).getByText('Sign in')).toBeTruthy();
    await user.click(gateCard);

    // Rejects wrong password, accepts 1234
    const pwForm = await screen.findByTestId('client-gate-password-form');
    await user.type(within(pwForm).getByLabelText('Password'), '9999');
    await user.click(within(pwForm).getByRole('button', { name: 'Sign In' }));
    expect(screen.getByTestId('client-gate-error').textContent).toBe('Incorrect password.');

    await user.clear(within(pwForm).getByLabelText('Password'));
    await user.type(within(pwForm).getByLabelText('Password'), '1234');
    await user.click(within(pwForm).getByRole('button', { name: 'Sign In' }));

    const portal = await screen.findByTestId('client-portal');
    expect(within(portal).getByText('Acme Corp')).toBeTruthy();

    // Operator tabs are hidden by default in demo mode
    expect(screen.queryByRole('button', { name: 'Operación' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clients' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Vendors' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Debug · Client Wallets' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Agent-Leash Wallets' })).toBeNull();

    // Balance summary: 500 treasury + (60 + 20 + 10) reserved in missions + 25 sponsor = 615 tADA
    expect(within(portal).getByTestId('cp-total-balance').textContent).toBe('615 tADA');
    expect(within(portal).getByTestId('cp-treasury-free').textContent).toBe('500 tADA');
    expect(within(portal).getByTestId('cp-missions-reserved').textContent).toBe('90 tADA');
    expect(within(portal).getByTestId('cp-sponsor-free').textContent).toBe('25 tADA');

    // Hierarchical mission cards: root card + nested child under .cp-tree-children
    const rootBranch = within(portal).getByTestId('cp-mission-branch-root-1');
    expect(within(rootBranch).getByText('Cloud Operations Q4')).toBeTruthy();
    expect(within(rootBranch).getByText('Server Sub-Mission')).toBeTruthy();
    expect(rootBranch.querySelector('.cp-tree-children')).not.toBeNull();

    // Pay and Delegate buttons are NOT present in Client Portal (AI agents perform them via TOKEN_MISSION)
    const rootCard = within(portal).getByTestId('cp-mission-card-root-1');
    expect(within(rootCard).queryByRole('button', { name: 'Pay' })).toBeNull();
    expect(within(rootCard).queryByRole('button', { name: 'Delegate' })).toBeNull();
    expect(within(rootCard).getByTestId('cp-mission-minutxo-root-1').textContent).toBe(
      'Refundable deposit (min-UTxO): 1.5 tADA',
    );

    // Live cards expose TOKEN_MISSION and can issue/copy it
    await user.click(within(rootCard).getByTestId('cp-issue-token-root-1'));
    expect(await within(rootCard).findByText('al_msn_rotated_root-1_secret')).toBeTruthy();
    expect(within(rootCard).getByTestId('cp-copy-token-root-1')).toBeTruthy();

    // Expired mission shows Expired badge and has no TOKEN_MISSION issue bar
    const expiredCard = within(portal).getByTestId('cp-mission-card-expired-1');
    expect(within(expiredCard).getAllByText('Expired').length).toBeGreaterThanOrEqual(1);
    expect(within(expiredCard).queryByTestId('cp-mission-token-box-expired-1')).toBeNull();

    // Simple View hides technical Cardano metadata & fee rows
    expect(within(portal).queryByTestId('cp-hero-tech')).toBeNull();
    expect(within(portal).queryByTestId('cp-mission-tech-root-1')).toBeNull();
    expect(within(portal).queryByRole('tab', { name: 'Sponsor Fees' })).toBeNull();

    // Movements list shows clean titles
    const movList = within(portal).getByTestId('cp-movements-list');
    expect(within(movList).getByText('Payment to Cloud Hosting SA')).toBeTruthy();
    expect(within(movList).getByText('Account Top-Up')).toBeTruthy();

    // Clicking a movement opens detail with destination & mission hierarchy path
    await user.click(within(portal).getByTestId('cp-movement-op:op-pay-1'));
    const dialog = await screen.findByRole('dialog', { name: 'Movement Detail' });
    expect(within(dialog).getByText('Cloud Operations Q4 → Server Sub-Mission')).toBeTruthy();
    expect(within(dialog).getByText('Cloud Hosting SA')).toBeTruthy();
    expect(within(dialog).getByText('INV-991')).toBeTruthy();
    expect(within(dialog).queryByTestId('cp-movement-tech')).toBeNull();

    // User can explicitly reveal Cardano details inside receipt modal
    await user.click(within(dialog).getByRole('button', { name: /View technical details/i }));
    const techBox = within(dialog).getByTestId('cp-movement-tech');
    expect(within(techBox).getByRole('link', { name: /View on Cardanoscan/i })).toHaveProperty(
      'href',
      `https://preprod.cardanoscan.io/transaction/${'f'.repeat(64)}`,
    );
    await user.click(within(dialog).getByRole('button', { name: 'Done' }));

    // Filter movements by mission using card button
    await user.click(within(rootBranch).getAllByRole('button', { name: 'Movements' })[0]!);
    expect(within(portal).getByText('Mission: Cloud Operations Q4')).toBeTruthy();
    await user.click(within(portal).getByRole('button', { name: 'Clear mission filter' }));

    // Toggle Advanced Mode: reveals technical info across hero, wallets, missions & movements
    await user.click(within(portal).getByTestId('client-advanced-toggle'));
    expect(within(portal).getByTestId('cp-hero-tech')).toBeTruthy();
    expect(within(portal).getByTestId('cp-mission-tech-root-1')).toBeTruthy();
    expect(within(portal).getByRole('tab', { name: 'Sponsor Fees' })).toBeTruthy();
    expect(within(portal).getAllByRole('link', { name: /Cardanoscan/i }).length).toBeGreaterThan(0);

    // Clicking the Debug icon button enables all operator tabs & controls
    await user.click(screen.getByTestId('debug-mode-toggle'));
    expect(screen.getByRole('button', { name: 'Operación' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Clients' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Vendors' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Debug · Client Wallets' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Agent-Leash Wallets' })).toBeTruthy();
  });

  it('creates a mission with Max Depth, displays TOKEN_MISSION with Copy button, and tops up funds', async () => {
    const topupBodies: Array<Record<string, unknown>> = [];
    const createdPayloads: Array<Record<string, unknown>> = [];
    const server = createMockServer({
      orgs: [org('org-a', 'Acme Corp')],
      missionsByOrg: { 'org-a': [] },
      providers: [makeVendor({ providerId: 'p1', name: 'Alpha Vendor', walletAddress: VENDOR_A })],
    });

    const createdMission = mission({
      id: 'new-root',
      name: 'Demo Campaign',
      spendable: '45000000',
      reserved: '50000000',
      policy: policy({ maxPayment: '15000000', maxDepth: 2, recipients: [VENDOR_A] }),
    });

    const mockFetch = withPortalEndpoints(server.fetch, {
      onCreateRoot: (body) => {
        createdPayloads.push(body);
        server.state.missionsByOrg['org-a'] = [createdMission];
        return {
          operation: operation({
            operationId: String(body.operationId),
            kind: 'CREATE_ROOT',
            missionId: 'new-root',
            amount: String(body.amount),
            paymentState: 'CONFIRMED',
            txHash: 'a'.repeat(64),
          }),
          mission: createdMission,
          missionToken: 'al_msn_created_new_root_token_999',
        };
      },
      onTopUp: (body) => {
        topupBodies.push(body);
        return {
          topupId: String(body.topupId),
          orgId: String(body.orgId),
          network: 'preprod',
          treasuryLovelace: '225000000',
          sponsorLovelace: '25000000',
          simulatedUsdCents: 0,
          simulatedMarkupCents: 0,
          status: 'CONFIRMED',
          txHash: 'c'.repeat(64),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      },
    });

    vi.stubGlobal('fetch', mockFetch);
    const user = userEvent.setup();
    render(<App />);

    await signInAsClient(user, 'org-a');

    // Empty state uses "+ New Mission" (never "Create first mission")
    expect(screen.getAllByRole('button', { name: '+ New Mission' }).length).toBeGreaterThanOrEqual(2);

    // A client never sees Top-Up: it is an operator action (admin-only endpoint, Distributor funds).
    expect(screen.queryByRole('button', { name: /Top-Up/ })).toBeNull();

    // Operator (Debug mode) still tops up from the portal.
    await user.click(screen.getByTestId('debug-mode-toggle'));
    await user.click(screen.getByRole('button', { name: 'Top-Up' }));
    const topupDialog = await screen.findByRole('dialog', { name: 'Top-Up' });
    await user.click(within(topupDialog).getByRole('button', { name: '250 tADA' }));
    await user.click(within(topupDialog).getByRole('button', { name: 'Confirm Top-Up' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Top-Up' })).toBeNull();
    });
    expect(topupBodies).toHaveLength(1);
    expect(topupBodies[0]).toMatchObject({ orgId: 'org-a', totalLovelace: '250000000' });

    // Create mission modal (with editable Max Depth in Simple View)
    await user.click(screen.getAllByRole('button', { name: '+ New Mission' })[0]!);
    const createDialog = await screen.findByRole('dialog', { name: 'New Mission' });
    await user.type(within(createDialog).getByLabelText('Mission Name'), 'Demo Campaign');
    const maxDepthInput = within(createDialog).getByLabelText('Max Depth') as HTMLInputElement;
    await user.clear(maxDepthInput);
    await user.type(maxDepthInput, '2');
    await user.click(within(createDialog).getByRole('button', { name: 'Create Root Mission' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'New Mission' })).toBeNull();
    });
    expect(createdPayloads[0]?.policy).toMatchObject({ maxDepth: 2 });

    const card = await screen.findByTestId('cp-mission-card-new-root');
    expect(within(card).getByText('Demo Campaign')).toBeTruthy();
    expect(within(card).getByTestId('cp-mission-token-new-root').textContent).toBe(
      'al_msn_created_new_root_token_999',
    );
    const copyBtn = within(card).getByTestId('cp-copy-token-new-root');
    await user.click(copyBtn);
    expect(copyBtn.textContent).toBe('Copied');
    expect(within(card).queryByRole('button', { name: 'Pay' })).toBeNull();
    expect(within(card).queryByRole('button', { name: 'Delegate' })).toBeNull();
  });

  it('shows the closing-style busy overlay while a slow Create Root Mission is in flight', async () => {
    const server = createMockServer({
      orgs: [org('org-a', 'Acme Corp')],
      missionsByOrg: { 'org-a': [] },
      providers: [makeVendor({ providerId: 'p1', name: 'Alpha Vendor', walletAddress: VENDOR_A })],
    });
    const createdMission = mission({
      id: 'slow-root',
      name: 'Slow Campaign',
      policy: policy({ recipients: [VENDOR_A] }),
    });
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    vi.stubGlobal(
      'fetch',
      withPortalEndpoints(server.fetch, {
        onCreateRoot: async (body) => {
          await gate;
          server.state.missionsByOrg['org-a'] = [createdMission];
          return {
            operation: operation({
              operationId: String(body.operationId),
              kind: 'CREATE_ROOT',
              missionId: 'slow-root',
              amount: String(body.amount),
              paymentState: 'CONFIRMED',
              txHash: 'd'.repeat(64),
            }),
            mission: createdMission,
          };
        },
      }),
    );
    const user = userEvent.setup();
    render(<App />);

    await signInAsClient(user, 'org-a');
    await user.click(screen.getByTestId('debug-mode-toggle'));
    await user.click(screen.getByRole('checkbox', { name: /Auto-sync/i }));
    await user.click(screen.getAllByRole('button', { name: '+ New Mission' })[0]!);
    const createDialog = await screen.findByRole('dialog', { name: 'New Mission' });
    await user.type(within(createDialog).getByLabelText('Mission Name'), 'Slow Campaign');
    await user.click(within(createDialog).getByRole('button', { name: 'Create Root Mission' }));

    const overlay = await screen.findByTestId('cp-create-busy');
    expect(overlay.querySelector('.mission-card__spinner')).toBeTruthy();
    expect(createDialog.getAttribute('aria-busy')).toBe('true');
    // A click on the backdrop must not close the modal mid-flight.
    await user.click(createDialog);
    expect(screen.getByRole('dialog', { name: 'New Mission' })).toBeTruthy();

    // Conflicting actions are disabled while the operation is in flight.
    const conflicting = () => [
      screen.getByRole('button', { name: 'Operación' }),
      screen.getByRole('combobox', { name: 'Client selector' }),
      screen.getByRole('button', { name: 'Top-Up' }),
      ...screen.getAllByRole('button', { name: '+ New Mission' }),
      within(createDialog).getByRole('button', { name: /Creating…|Create Root Mission/ }),
    ];
    for (const el of conflicting()) {
      expect((el as HTMLButtonElement).disabled).toBe(true);
    }

    release!();
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'New Mission' })).toBeNull();
    });
    expect(screen.queryByTestId('cp-create-busy')).toBeNull();
    // …and enabled again once it settles (after the follow-up refresh).
    await waitFor(() => {
      expect((screen.getByRole('button', { name: 'Operación' }) as HTMLButtonElement).disabled).toBe(false);
      expect((screen.getByRole('button', { name: 'Top-Up' }) as HTMLButtonElement).disabled).toBe(false);
    });
    const card = await screen.findByTestId('cp-mission-card-slow-root');
    expect((within(card).getByRole('button', { name: 'Close' }) as HTMLButtonElement).disabled).toBe(false);
    expect((within(card).getByTestId('cp-issue-token-slow-root') as HTMLButtonElement).disabled).toBe(false);
  });

  it('Debug · Client Wallets omits handoff section and shows only the selected client wallets', async () => {
    const server = createMockServer({
      orgs: [org('org-a', 'Acme Corp'), org('org-b', 'Beta Labs')],
      missionsByOrg: { 'org-a': [], 'org-b': [] },
    });

    const custodyWallets: CustodyWalletsView = {
      network: 'preprod',
      observedAt: '2026-12-12T12:00:00.000Z',
      wallets: [
        {
          network: 'preprod',
          holder: 'agent-leash',
          orgId: null,
          role: 'distributor',
          walletRef: 'house-dist',
          rootRef: 'root-house',
          accountIndex: 0,
          derivationPath: "m/1852'/1815'/0'/0/0",
          addressKind: 'enterprise',
          address: 'addr_test1house_distributor_000000000000000000000000000000',
          keyHash: 'kh-house',
          createdAt: '2026-12-12T10:00:00.000Z',
          confirmedLovelace: '999000000',
          utxoCount: 5,
        },
        {
          network: 'preprod',
          holder: 'client',
          orgId: 'org-a',
          role: 'treasury',
          walletRef: 'org-a-treasury',
          rootRef: 'root-a',
          accountIndex: 1,
          derivationPath: "m/1852'/1815'/1'/0/0",
          addressKind: 'enterprise',
          address: 'addr_test1org_a_treasury_11111111111111111111111111111111',
          keyHash: 'kh-org-a',
          createdAt: '2026-12-12T10:00:00.000Z',
          confirmedLovelace: '500000000',
          utxoCount: 2,
        },
        {
          network: 'preprod',
          holder: 'client',
          orgId: 'org-b',
          role: 'treasury',
          walletRef: 'org-b-treasury',
          rootRef: 'root-b',
          accountIndex: 2,
          derivationPath: "m/1852'/1815'/2'/0/0",
          addressKind: 'enterprise',
          address: 'addr_test1org_b_treasury_22222222222222222222222222222222',
          keyHash: 'kh-org-b',
          createdAt: '2026-12-12T10:00:00.000Z',
          confirmedLovelace: '300000000',
          utxoCount: 1,
        },
      ],
    };

    const orgDebugA: OrgDebugView = {
      org: org('org-a', 'Acme Corp'),
      network: 'preprod',
      mode: 'preprod',
      simulatedKeys: false,
      observedAt: '2026-12-12T12:00:00.000Z',
      wallets: [
        {
          role: 'treasury',
          label: 'Treasury',
          purpose: 'Client funds',
          address: 'addr_test1org_a_treasury_11111111111111111111111111111111',
          paymentKeyHash: 'kh-org-a',
          source: 'custodial-hd',
          rootRef: 'root-a',
          accountIndex: 1,
          derivationPath: "m/1852'/1815'/1'/0/0",
          balance: {
            address: 'addr_test1org_a_treasury_11111111111111111111111111111111',
            confirmedLovelace: '500000000',
            freeLovelace: '500000000',
            reservedLovelace: '0',
            utxoCount: 2,
            freshness: 'LIVE',
          },
        },
      ],
      agents: [],
      missionTokens: [],
      credentials: [],
      missions: { active: 0, total: 0, reservedLovelace: '0' },
      handoff: {
        apiBaseUrl: 'http://localhost:3000',
        client: { credential: null, usage: 'Bearer <token>' },
        missions: [],
        agents: [],
        neverShared: [],
      },
    };

    vi.stubGlobal(
      'fetch',
      withPortalEndpoints(server.fetch, {
        custodyWallets,
        orgDebugByOrg: { 'org-a': orgDebugA },
      }),
    );

    const user = userEvent.setup();
    render(<App />);

    await signInAsClient(user, 'org-a');
    await user.click(screen.getByTestId('debug-mode-toggle'));
    await user.click(screen.getByRole('button', { name: 'Debug · Client Wallets' }));

    await screen.findByText('Wallets del cliente org-a');
    expect(screen.queryByText('Qué entregar al cliente')).toBeNull();
    expect(screen.getByText('Cliente org-a')).toBeTruthy();
    expect(screen.queryByText('Agent-Leash (nuestras)')).toBeNull();
    expect(screen.queryByText('Cliente org-b')).toBeNull();
    expect(screen.queryByText('addr_test1house_distributor_000000000000000000000000000000')).toBeNull();
    expect(screen.queryByText(/addr_test1org_b_treasury/)).toBeNull();
  });

  it('displays TOKEN_CLIENTE in Client Portal and allows rotating and copying it', async () => {
    const server = createMockServer({
      orgs: [org('org-a', 'Acme Corp')],
      missionsByOrg: { 'org-a': [] },
    });

    const orgDebugA: OrgDebugView = {
      org: org('org-a', 'Acme Corp'),
      network: 'preprod',
      mode: 'preprod',
      simulatedKeys: false,
      observedAt: '2026-12-12T12:00:00.000Z',
      wallets: [],
      agents: [],
      missionTokens: [],
      credentials: [],
      missions: { active: 0, total: 0, reservedLovelace: '0' },
      handoff: {
        apiBaseUrl: 'http://localhost:3000',
        client: {
          credential: {
            credentialId: 'cred-cli-1',
            orgId: 'org-a',
            kind: 'client',
            tokenPrefix: 'al_cli_demo12…',
            createdAt: '2026-12-12T10:00:00.000Z',
          },
          usage: 'Bearer <TOKEN_CLIENTE>',
        },
        missions: [],
        agents: [],
        neverShared: [],
      },
    };

    vi.stubGlobal(
      'fetch',
      withPortalEndpoints(server.fetch, {
        orgDebugByOrg: { 'org-a': orgDebugA },
        onRotateClientToken: (id) => ({
          credentialId: 'cred-cli-2',
          orgId: id,
          kind: 'client',
          tokenPrefix: 'al_cli_fresh9…',
          createdAt: '2026-12-12T12:05:00.000Z',
          token: 'al_cli_fresh999_secret_token',
        }),
      }),
    );

    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    render(<App />);

    const portal = await signInAsClient(user, 'org-a');
    expect(within(portal).getByText('TOKEN_CLIENTE (Client Key)')).toBeTruthy();

    await waitFor(() => {
      expect(within(portal).getByTestId('cp-client-token').textContent).toBe('al_cli_demo12…••••••••');
    });

    await user.click(within(portal).getByTestId('cp-issue-client-token'));

    await waitFor(() => {
      expect(within(portal).getByTestId('cp-client-token').textContent).toBe(
        'al_cli_fresh999_secret_token',
      );
    });
    expect(writeText).toHaveBeenCalledWith('al_cli_fresh999_secret_token');
    expect(within(portal).getByTestId('cp-copy-client-token')).toBeTruthy();
    expect(within(portal).getByTestId('cp-rotate-client-token')).toBeTruthy();

    writeText.mockClear();
    await user.click(within(portal).getByTestId('cp-copy-client-token'));
    expect(writeText).toHaveBeenCalledWith('al_cli_fresh999_secret_token');
  });

  it('Agent-Leash Wallets tab shows Distributor prominently first, auxiliary house wallets, and transaction history', async () => {
    const server = createMockServer({
      orgs: [org('org-a', 'Acme Corp')],
      missionsByOrg: { 'org-a': [] },
    });

    const distributorAddress = 'addr_test1house_distributor_000000000000000000000000000000';
    const smokeAddress = 'addr_test1house_smoke_owner_111111111111111111111111111111';

    const custodyWallets: CustodyWalletsView = {
      network: 'preprod',
      observedAt: '2026-12-12T12:00:00.000Z',
      wallets: [
        {
          network: 'preprod',
          holder: 'agent-leash',
          orgId: null,
          role: 'smoke-owner',
          walletRef: 'smoke-owner',
          rootRef: 'root-house',
          accountIndex: 1,
          derivationPath: "m/1852'/1815'/1'/0/0",
          addressKind: 'enterprise',
          address: smokeAddress,
          keyHash: 'kh-smoke',
          createdAt: '2026-12-12T10:00:00.000Z',
          confirmedLovelace: '50000000',
          utxoCount: 1,
        },
        {
          network: 'preprod',
          holder: 'agent-leash',
          orgId: null,
          role: 'distributor',
          walletRef: 'distributor',
          rootRef: 'hd-distributor-v1',
          accountIndex: 0,
          derivationPath: "m/1852'/1815'/0'/0/0",
          addressKind: 'enterprise',
          address: distributorAddress,
          keyHash: 'kh-distributor-9999',
          createdAt: '2026-12-12T09:00:00.000Z',
          confirmedLovelace: '1250000000',
          utxoCount: 4,
        },
      ],
    };

    const distributor: DistributorView = {
      address: distributorAddress,
      derivationPath: "m/1852'/1815'/0'/0/0",
      rootRef: 'hd-distributor-v1',
      confirmedLovelace: '1250000000',
      utxoCount: 4,
      sponsorShareBps: 1000,
      network: 'preprod',
    };

    const houseWalletTxs: HouseWalletTransactionsView = {
      network: 'preprod',
      observedAt: '2026-12-12T12:00:00.000Z',
      transactions: [
        {
          id: 'tx-topup-1',
          txHash: 'a'.repeat(64),
          walletAddress: distributorAddress,
          walletRole: 'distributor',
          kind: 'TOP_UP',
          direction: 'out',
          amountLovelace: '100000000',
          netLovelace: '-100000000',
          status: 'CONFIRMED',
          timestamp: '2026-12-12T11:30:00.000Z',
          orgId: 'fravega',
          topupId: 'topup-1',
          counterparties: ['addr_test1fravega_treasury'],
        },
        {
          id: 'tx-in-1',
          txHash: 'b'.repeat(64),
          walletAddress: distributorAddress,
          walletRole: 'distributor',
          kind: 'INCOMING',
          direction: 'in',
          amountLovelace: '500000000',
          netLovelace: '500000000',
          status: 'CONFIRMED',
          timestamp: '2026-12-12T10:00:00.000Z',
          counterparties: [],
        },
      ],
    };

    vi.stubGlobal(
      'fetch',
      withPortalEndpoints(server.fetch, {
        custodyWallets,
        distributor,
        houseWalletTxs,
      }),
    );

    const user = userEvent.setup();
    render(<App />);

    await signInAsClient(user, 'org-a');
    await user.click(screen.getByTestId('debug-mode-toggle'));
    await user.click(screen.getByRole('button', { name: 'Agent-Leash Wallets' }));

    const houseView = await screen.findByTestId('agent-leash-wallets-view');
    const hero = within(houseView).getByTestId('house-distributor-hero');
    expect(within(hero).getByText('Agent-Leash Distributor (Funding Stock)')).toBeTruthy();
    await waitFor(() => {
      expect(within(hero).getByTestId('house-distributor-balance').textContent).toBe('1,250 tADA');
    });
    expect(within(hero).getByTestId('house-distributor-address').textContent).toBe(distributorAddress);

    expect(within(houseView).getByText('Smoke · Test Client')).toBeTruthy();
    expect(within(houseView).getByText('Client Top-Up')).toBeTruthy();
    expect(within(houseView).getByText('fravega')).toBeTruthy();
    expect(within(houseView).getByText('Incoming Funding')).toBeTruthy();
    expect(within(houseView).getByText('-100 tADA')).toBeTruthy();
    expect(within(houseView).getByText('+500 tADA')).toBeTruthy();

    // Filter to Incoming (+) only
    await user.click(within(houseView).getByRole('button', { name: 'Incoming (+)' }));
    expect(within(houseView).queryByText('Client Top-Up')).toBeNull();
    expect(within(houseView).getByText('Incoming Funding')).toBeTruthy();
  });
});
