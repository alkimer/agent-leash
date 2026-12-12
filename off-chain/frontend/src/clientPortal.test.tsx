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
import type { FeeRecord, ProviderRecord, TopUpRecord } from './types';

function makeVendor(over: Partial<ProviderRecord> & { providerId: string; name: string; walletAddress: string }): ProviderRecord {
  return {
    description: 'Proveedor verificado',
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
    onCreateRoot?: (body: Record<string, unknown>) => unknown;
    onDelegate?: (missionId: string, body: Record<string, unknown>) => unknown;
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
      return ok(extra.onCreateRoot(body));
    }
    const delMatch = /^\/api\/missions\/([^/]+)\/delegate$/.exec(path);
    if (method === 'POST' && delMatch && extra.onDelegate) {
      return ok(extra.onDelegate(decodeURIComponent(delMatch[1]!), body));
    }
    if (method === 'POST' && path === '/api/admin/test-topups' && extra.onTopUp) {
      return ok(extra.onTopUp(body));
    }

    return baseFetch(input as RequestInfo, init);
  }) as unknown as typeof fetch;
}

describe('Portal Cliente (Apple-style minimalist view)', () => {
  it('shows minimal transparent financial info by default and reveals Cardano technical info in Modo Avanzado', async () => {
    const rootMission = mission({
      id: 'root-1',
      name: 'Operación Cloud Q4',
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
      name: 'Sub-misión Servidores',
      depth: 1,
      reserved: '20000000',
      spendable: '18000000',
      policy: policy({ maxPayment: '10000000', recipients: [VENDOR_A] }),
      observedAt: '2026-12-12T11:05:00.000Z',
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
        description: 'Renovación instancias diciembre',
        provider: 'Cloud Hosting SA',
        invoiceId: 'FAC-991',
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
      missionsByOrg: { 'org-a': [rootMission, childMission] },
      providers: [
        makeVendor({ providerId: 'p1', name: 'Cloud Hosting SA', walletAddress: VENDOR_A }),
        makeVendor({ providerId: 'p2', name: 'Diseño Estudio', walletAddress: VENDOR_B }),
      ],
    });
    server.state.operations[payOp.operationId] = payOp;

    const mockFetch = withPortalEndpoints(server.fetch, {
      topups: [
        {
          topupId: 'top-1',
          orgId: 'org-a',
          network: 'preprod',
          treasuryLovelace: '90000000',
          sponsorLovelace: '10000000',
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
    });

    vi.stubGlobal('fetch', mockFetch);
    const user = userEvent.setup();
    render(<App />);

    // Wait for initial load, stop auto-sync, then switch to Portal Cliente tab
    await screen.findAllByText('Operación Cloud Q4');
    await user.click(screen.getByRole('checkbox', { name: /Auto-sync/i }));
    await user.click(screen.getByRole('button', { name: 'Portal Cliente' }));

    const portal = await screen.findByTestId('client-portal');
    expect(within(portal).getByText('Acme Corp')).toBeTruthy();

    // Balance summary: 500 treasury + 80 reserved in missions + 25 sponsor = 605 tADA
    expect(within(portal).getByTestId('cp-total-balance').textContent).toBe('605 tADA');
    expect(within(portal).getByTestId('cp-treasury-free').textContent).toBe('500 tADA');
    expect(within(portal).getByTestId('cp-missions-reserved').textContent).toBe('80 tADA');
    expect(within(portal).getByTestId('cp-sponsor-free').textContent).toBe('25 tADA');

    // Hierarchical mission cards: root card + nested child under .cp-tree-children
    const rootBranch = within(portal).getByTestId('cp-mission-branch-root-1');
    expect(within(rootBranch).getByText('Operación Cloud Q4')).toBeTruthy();
    expect(within(rootBranch).getByText('Sub-misión Servidores')).toBeTruthy();
    expect(rootBranch.querySelector('.cp-tree-children')).not.toBeNull();

    // Simple mode hides technical Cardano metadata & fee rows
    expect(within(portal).queryByTestId('cp-hero-tech')).toBeNull();
    expect(within(portal).queryByTestId('cp-mission-tech-root-1')).toBeNull();
    expect(within(portal).queryByRole('tab', { name: 'Comisiones' })).toBeNull();

    // Movements list shows human-friendly title & hides mission breadcrumb until clicked
    const movList = within(portal).getByTestId('cp-movements-list');
    expect(within(movList).getByText('Pago a Cloud Hosting SA')).toBeTruthy();
    expect(within(movList).getByText('Recarga de cuenta')).toBeTruthy();

    // Clicking a movement opens detail with destination & mission hierarchy path
    await user.click(within(portal).getByTestId('cp-movement-op:op-pay-1'));
    const dialog = await screen.findByRole('dialog', { name: 'Detalle de movimiento' });
    expect(within(dialog).getByText('Operación Cloud Q4 → Sub-misión Servidores')).toBeTruthy();
    expect(within(dialog).getByText('Cloud Hosting SA')).toBeTruthy();
    expect(within(dialog).getByText('FAC-991')).toBeTruthy();
    expect(within(dialog).queryByTestId('cp-movement-tech')).toBeNull();

    // User can explicitly reveal Cardano details inside receipt modal
    await user.click(within(dialog).getByRole('button', { name: /Ver datos técnicos/i }));
    const techBox = within(dialog).getByTestId('cp-movement-tech');
    expect(within(techBox).getByRole('link', { name: /Ver en Cardanoscan/i })).toHaveProperty(
      'href',
      `https://preprod.cardanoscan.io/transaction/${'f'.repeat(64)}`,
    );
    await user.click(within(dialog).getByRole('button', { name: 'Listo' }));

    // Filter movements by mission using card button
    await user.click(within(rootBranch).getAllByRole('button', { name: 'Movimientos' })[0]!);
    expect(within(portal).getByText('Misión: Operación Cloud Q4')).toBeTruthy();
    await user.click(within(portal).getByRole('button', { name: 'Quitar filtro de misión' }));

    // Toggle Modo Avanzado: reveals technical info across hero, wallets, missions & movements
    await user.click(within(portal).getByTestId('client-advanced-toggle'));
    expect(within(portal).getByTestId('cp-hero-tech')).toBeTruthy();
    expect(within(portal).getByTestId('cp-mission-tech-root-1')).toBeTruthy();
    expect(within(portal).getByRole('tab', { name: 'Comisiones' })).toBeTruthy();
    expect(within(portal).getAllByRole('link', { name: /Cardanoscan/i }).length).toBeGreaterThan(0);
  });

  it('creates a mission, delegates a sub-mission, and tops up funds from Portal Cliente', async () => {
    const topupBodies: Array<Record<string, unknown>> = [];
    const server = createMockServer({
      orgs: [org('org-a', 'Acme Corp')],
      missionsByOrg: { 'org-a': [] },
      providers: [makeVendor({ providerId: 'p1', name: 'Vendor Alfa', walletAddress: VENDOR_A })],
    });

    const createdMission = mission({
      id: 'new-root',
      name: 'Campaña Demo',
      spendable: '45000000',
      reserved: '50000000',
      policy: policy({ maxPayment: '15000000', recipients: [VENDOR_A] }),
    });

    const mockFetch = withPortalEndpoints(server.fetch, {
      onCreateRoot: (body) => {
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
        };
      },
      onDelegate: (missionId, body) => {
        const child = mission({
          id: 'child-new',
          rootId: missionId,
          parentId: missionId,
          name: 'Sub-misión #1',
          depth: 1,
          spendable: '18000000',
          reserved: '20000000',
          policy: policy({ maxPayment: '10000000', recipients: [VENDOR_A] }),
        });
        server.state.missionsByOrg['org-a'] = [createdMission, child];
        return operation({
          operationId: String(body.operationId),
          kind: 'DELEGATE',
          missionId,
          childIds: ['child-new'],
          paymentState: 'CONFIRMED',
          txHash: 'b'.repeat(64),
        });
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

    await screen.findByText('Portal Cliente');
    await user.click(screen.getByRole('checkbox', { name: /Auto-sync/i }));
    await user.click(screen.getByRole('button', { name: 'Portal Cliente' }));

    // Top-up modal
    await user.click(screen.getByRole('button', { name: 'Recargar fondos' }));
    const topupDialog = await screen.findByRole('dialog', { name: 'Recargar fondos' });
    await user.click(within(topupDialog).getByRole('button', { name: '250 tADA' }));
    await user.click(within(topupDialog).getByRole('button', { name: 'Confirmar recarga' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Recargar fondos' })).toBeNull();
    });
    expect(topupBodies).toHaveLength(1);
    expect(topupBodies[0]).toMatchObject({ orgId: 'org-a', totalLovelace: '250000000' });

    // Create mission modal
    await user.click(screen.getByRole('button', { name: '+ Nueva Misión' }));
    const createDialog = await screen.findByRole('dialog', { name: 'Nueva Misión' });
    await user.type(within(createDialog).getByLabelText('Nombre de la misión'), 'Campaña Demo');
    await user.click(within(createDialog).getByRole('button', { name: 'Crear Misión' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Nueva Misión' })).toBeNull();
    });
    const card = await screen.findByTestId('cp-mission-card-new-root');
    expect(within(card).getByText('Campaña Demo')).toBeTruthy();

    // Delegate sub-mission modal
    await user.click(within(card).getByRole('button', { name: 'Delegar sub-misión' }));
    const delDialog = await screen.findByRole('dialog', { name: 'Delegar Sub-misiones' });
    await user.click(within(delDialog).getByRole('button', { name: 'Confirmar delegación' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Delegar Sub-misiones' })).toBeNull();
    });
    expect(await screen.findByTestId('cp-mission-card-child-new')).toBeTruthy();
  });
});
