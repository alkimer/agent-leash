import { vi } from 'vitest';
import type {
  ClientWalletsView,
  ExposureResponse,
  MissionView,
  NetworkManifest,
  Operation,
  OrgSummary,
  PaymentState,
  Policy,
  ProviderRecord,
} from '../types';

export const VENDOR_A = 'addr_test1vendor_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
export const VENDOR_B = 'addr_test1vendor_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

export type Deferred = { promise: Promise<void>; resolve: () => void };

export function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export function policy(over: Partial<Policy> = {}): Policy {
  return {
    maxPayment: '10000000',
    recipients: [VENDOR_A, VENDOR_B],
    expiryMs: Date.now() + 24 * 3_600_000,
    mayDelegate: true,
    maxDepth: 3,
    ...over,
  };
}

export function mission(over: Partial<MissionView> & { id: string }): MissionView {
  return {
    rootId: over.id,
    parentId: null,
    ownerPkh: 'owner-pkh',
    ownerReturnAddress: 'addr_test1treasury',
    sponsorAddress: 'addr_test1sponsor',
    agentPkh: 'agent-pkh',
    agentId: 'agent-1',
    depth: 0,
    policy: policy(),
    asset: 'lovelace',
    reserved: '100000000',
    minContinuation: '1500000',
    spendable: '90000000',
    utxo: { txHash: 'a'.repeat(64), outputIndex: 0 },
    status: 'ACTIVE',
    observedAt: new Date().toISOString(),
    ...over,
  } as MissionView;
}

export function org(orgId: string, name = orgId): OrgSummary {
  return {
    orgId,
    name,
    status: 'ACTIVE',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    custody: 'custodial',
    realKeys: true,
    treasuryAddress: 'addr_test1treasury',
    sponsorAddress: 'addr_test1sponsor',
    agentCount: 1,
    activeMissionCount: 1,
    hasClientCredential: true,
  };
}

const manifest: NetworkManifest = {
  protocolVersion: 1,
  network: 'preprod',
  networkIdentity: { networkId: 0, protocolMagic: 1 },
  scriptHash: 'script-hash',
  policyId: 'policy-id',
  scriptAddress: 'addr_test1script',
  blueprintHash: 'blueprint-hash',
  operationalCaps: {
    maxRootAmountLovelace: '1000000000',
    maxFeeLovelace: '2000000',
    maxCollateralLovelace: '5000000',
    maxChildrenPerDelegate: 4,
    maxDepth: 4,
    maxRecipients: 16,
  },
};

const wallets: ClientWalletsView = {
  orgId: 'org-a',
  network: 'preprod',
  treasury: {
    address: 'addr_test1treasury',
    confirmedLovelace: '500000000',
    freeLovelace: '500000000',
    reservedLovelace: '0',
    utxoCount: 2,
    freshness: 'LIVE',
    ownerPkh: 'owner-pkh',
  },
  sponsor: null,
  observedAt: new Date().toISOString(),
};

function exposureFor(missions: MissionView[]): ExposureResponse {
  const active = missions.filter((m) => m.status === 'ACTIVE');
  const reserved = active.reduce((acc, m) => acc + BigInt(m.reserved), 0n);
  const available = active.reduce((acc, m) => acc + BigInt(m.spendable), 0n);
  return {
    totalReserved: reserved.toString(),
    totalSpendable: available.toString(),
    totalAvailableNow: available.toString(),
    totalExpiredRecoverable: '0',
    activeMissions: active.length,
    expiredMissionCount: 0,
    byAgent: [],
    byMission: active.map((m) => ({
      missionId: m.id,
      rootId: m.rootId,
      ...(m.name ? { name: m.name } : {}),
      depth: m.depth,
      reserved: m.reserved,
      spendable: m.spendable,
      maxPayment: m.policy.maxPayment,
      maxSinglePayment: (BigInt(m.policy.maxPayment) < BigInt(m.spendable)
        ? BigInt(m.policy.maxPayment)
        : BigInt(m.spendable)
      ).toString(),
      availableNow: m.spendable,
      expiryMs: m.policy.expiryMs,
      expired: false,
    })),
    observedAt: new Date().toISOString(),
  };
}

export type PayCall = { missionId: string; body: Record<string, unknown> };
export type CloseCall = { missionId: string; body: Record<string, unknown> };

export type MockServer = {
  fetch: typeof fetch;
  /** Every request the browser made, in order. */
  calls: Array<{ method: string; url: string; body?: Record<string, unknown> }>;
  payCalls: PayCall[];
  state: {
    orgs: OrgSummary[];
    missionsByOrg: Record<string, MissionView[]>;
    providers: ProviderRecord[];
    operations: Record<string, Operation>;
    cascades?: import('../types').CascadeProgress[];
    /** Gate per organization, to deliver mission responses out of order. */
    hold: Record<string, Promise<void> | undefined>;
    /** What POST /pay answers. Default: CONFIRMED. */
    onPay: (call: PayCall) => Promise<Operation> | Operation;
    onClose?: (call: CloseCall) => Promise<Operation> | Operation;
  };
};

export function operation(over: Partial<Operation> & { operationId: string }): Operation {
  return {
    kind: 'PAY',
    paymentState: 'CONFIRMED' as PaymentState,
    serviceState: 'NOT_REQUESTED',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...over,
  } as Operation;
}

export function createMockServer(init: {
  orgs: OrgSummary[];
  missionsByOrg: Record<string, MissionView[]>;
  providers?: ProviderRecord[];
}): MockServer {
  const server: MockServer = {
    fetch: (() => undefined) as unknown as typeof fetch,
    calls: [],
    payCalls: [],
    state: {
      orgs: init.orgs,
      missionsByOrg: init.missionsByOrg,
      providers: init.providers ?? [],
      operations: {},
      hold: {},
      onPay: (call) =>
        operation({
          operationId: String(call.body.operationId),
          missionId: call.missionId,
          paymentState: 'CONFIRMED',
          txHash: 'b'.repeat(64),
        }),
    },
  };

  const ok = (data: unknown) => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ ok: true, data }),
  });
  const fail = (code: string, message: string, status = 400) => ({
    ok: false,
    status,
    text: async () => JSON.stringify({ ok: false, error: { code, message, retryable: false } }),
  });

  server.fetch = vi.fn(async (input: unknown, requestInit?: RequestInit) => {
    const url = String(input);
    const method = (requestInit?.method ?? 'GET').toUpperCase();
    const body =
      typeof requestInit?.body === 'string'
        ? (JSON.parse(requestInit.body) as Record<string, unknown>)
        : undefined;
    server.calls.push({ method, url, ...(body ? { body } : {}) });

    const [path, query = ''] = url.split('?');
    const params = new URLSearchParams(query);
    const orgId = params.get('orgId') ?? '';

    if (method === 'GET') {
      if (path === '/api/health') return ok({ ok: true, network: 'preprod' });
      if (path === '/api/manifest') return ok(manifest);
      if (path === '/api/orgs') return ok(server.state.orgs);
      if (path === '/api/providers') return ok(server.state.providers);
      if (path === '/api/agents') return ok([]);
      if (path === '/api/missions') {
        const gate = server.state.hold[orgId];
        if (gate) await gate;
        return ok(server.state.missionsByOrg[orgId] ?? []);
      }
      if (path === '/api/exposure') {
        return ok(exposureFor(server.state.missionsByOrg[orgId] ?? []));
      }
      if (path === '/api/operations') return ok(Object.values(server.state.operations));
      if (path === '/api/close-cascades') return ok(server.state.cascades ?? []);
      if (path === '/api/operations/review') {
        const activeIds = new Set<string>();
        for (const c of server.state.cascades ?? []) {
          if (c.cascadeId) activeIds.add(c.cascadeId);
          for (const n of c.nodes ?? []) activeIds.add(n.operationId);
        }
        const requiresReview: Operation[] = [];
        const historicalUnsubmitted: Operation[] = [];
        for (const op of Object.values(server.state.operations)) {
          if (activeIds.has(op.operationId)) continue;
          if (!['CREATED', 'SIGNED', 'SUBMITTED', 'UNKNOWN'].includes(op.paymentState)) continue;
          const isUncertain =
            Boolean(op.txHash) ||
            op.paymentState === 'SIGNED' ||
            op.paymentState === 'SUBMITTED' ||
            (op.kind !== 'CLOSE' && op.paymentState === 'UNKNOWN') ||
            (op.kind === 'CLOSE' && op.paymentState === 'UNKNOWN' && Boolean(op.result?.reconciliation?.required));
          if (isUncertain) requiresReview.push(op);
          else if (op.kind === 'CLOSE') historicalUnsubmitted.push(op);
        }
        return ok({ requiresReview, historicalUnsubmitted });
      }
      if (path.startsWith('/api/operations/')) {
        const id = decodeURIComponent(path.slice('/api/operations/'.length));
        const op = server.state.operations[id];
        return op ? ok(op) : fail('VALIDATION_ERROR', `Operation '${id}' not found`);
      }
      if (path === '/api/client/wallets') return ok({ ...wallets, orgId });
      if (path === '/api/client/fees') return ok([]);
      if (path === '/api/client/topups') return ok([]);
      if (path === '/api/admin/distributor') return fail('NOT_FOUND', 'no distributor', 404);
    }

    const payMatch = /^\/api\/missions\/([^/]+)\/pay$/.exec(path);
    if (method === 'POST' && payMatch) {
      const call: PayCall = {
        missionId: decodeURIComponent(payMatch[1]!),
        body: body ?? {},
      };
      server.payCalls.push(call);
      const op = await server.state.onPay(call);
      server.state.operations[op.operationId] = op;
      return ok(op);
    }

    const closeMatch = /^\/api\/missions\/([^/]+)\/close$/.exec(path);
    if (method === 'POST' && closeMatch) {
      const missionId = decodeURIComponent(closeMatch[1]!);
      const call = { missionId, body: body ?? {} };
      const op = server.state.onClose
        ? await server.state.onClose(call)
        : operation({
            operationId: String(call.body.operationId),
            kind: 'CLOSE',
            missionId,
            paymentState: 'CONFIRMED',
            txHash: 'd'.repeat(64),
          });
      server.state.operations[op.operationId] = op;
      return ok(op);
    }

    return fail('NOT_FOUND', `unhandled ${method} ${path}`, 404);
  }) as unknown as typeof fetch;

  return server;
}

/** POSTs to `/api/missions/<id>/pay`, in order. */
export function payPosts(server: MockServer): string[] {
  return server.calls
    .filter((c) => c.method === 'POST' && /\/pay$/.test(c.url))
    .map((c) => c.url);
}
