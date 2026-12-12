import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CustodialKeyring,
  DemeterBlockfrostProvider,
  LocalKeyRegistry,
} from '../chain/index.js';
import type { ChainUtxo } from '../shared/index.js';
import { SqliteMissionStore } from '../storage/index.js';
import { createApp } from './app.js';

/**
 * Preprod wiring of the API without touching the network: a Demeter provider whose reads are
 * stubbed (empty wallets). Checks custody, auth and guard rails; real submission is covered by
 * the preprod smoke run, not here.
 */
const ADMIN = 'test-admin-token';

describe('C04 preprod real engine (ADR-001 D2–D5)', () => {
  let call: <T = any>(m: string, p: string, o?: { token?: string; body?: unknown }) => Promise<{ status: number; json: { ok: boolean; data: T; error?: { code: string } } }>;
  let close: () => Promise<void>;
  let store: SqliteMissionStore;
  let keyring: CustodialKeyring;

  beforeAll(async () => {
    const chain = new DemeterBlockfrostProvider({
      indexerUrl: 'http://127.0.0.1:9/unused',
      apiKey: 'unused',
      network: 'preprod',
    });
    const empty = async (): Promise<ChainUtxo[]> => [];
    Object.assign(chain, {
      listAddressUtxos: empty,
      getUtxo: async () => null,
      chainTip: async () => ({ slot: 1, timeMs: Date.now() }),
    });
    store = new SqliteMissionStore(':memory:');
    keyring = await CustodialKeyring.create(store, 'preprod');
    // A legacy organization with simulated wallets (Phase 1 data)
    await store.ensureOrganization('legacy', 'Legacy');
    await store.linkClientTreasury({
      orgId: 'legacy',
      network: 'preprod',
      ownerPkh: 'a'.repeat(56),
      returnAddress: 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000023',
    });

    const app = createApp({
      network: 'preprod',
      mode: 'preprod',
      chain,
      store,
      registry: new LocalKeyRegistry(),
      authToken: ADMIN,
      keyring,
    });
    const started = await new Promise<{ baseUrl: string; close: () => Promise<void> }>((resolve) => {
      const server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        resolve({
          baseUrl: `http://127.0.0.1:${addr.port}`,
          close: () => new Promise<void>((r) => server.close(() => r())),
        });
      });
    });
    close = started.close;
    call = async (method, path, opts = {}) => {
      const headers: Record<string, string> = {};
      if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
      if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
      const res = await fetch(`${started.baseUrl}${path}`, {
        method,
        headers,
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
      });
      return { status: res.status, json: (await res.json()) as any };
    };
  });

  afterAll(async () => {
    await close();
    store.close();
  });

  it('requires authentication on preprod', async () => {
    expect((await call('GET', '/api/orgs')).status).toBe(401);
    expect((await call('GET', '/api/health')).status).toBe(200);
  });

  it('creates owners and agents with real HD keys from separate roots', async () => {
    const created = await call('POST', '/api/orgs', {
      token: ADMIN,
      body: { orgId: 'fravega', name: 'Fravega' },
    });
    expect(created.status).toBe(201);
    expect(created.json.data.simulatedKeys).toBe(false);

    const treasury = store.getTreasuryWallet('fravega', 'preprod')!;
    const sponsor = store.getSponsorWalletSync('fravega', 'preprod')!;
    expect(treasury.rootRef).toBe('hd-treasury-v1');
    expect(sponsor.rootRef).toBe('hd-sponsor-v1');
    expect(treasury.treasuryAddress).toBe(keyring.account('treasury', treasury.accountIndex).address);
    expect(sponsor.sponsorAddress).toBe(keyring.account('sponsor', sponsor.accountIndex).address);

    const agent = await call('POST', '/api/orgs/fravega/agents', {
      token: created.json.data.clientCredential.token,
      body: { agentId: 'fravega-buyer' },
    });
    expect(agent.status).toBe(201);
    expect(agent.json.data.simulatedKeys).toBe(false);
    expect(agent.json.data.agent.rootRef).toBe('hd-agent-v1');
    expect(agent.json.data.agent.address).toBe(
      keyring.account('agent', agent.json.data.agent.accountIndex).address,
    );

    // Nothing simulated is listed on a real network
    const listed = await call('GET', '/api/orgs?includeArchived=true', { token: ADMIN });
    expect(listed.json.data.map((o: { orgId: string }) => o.orgId)).toEqual(['fravega']);
    expect((await call('GET', '/api/orgs/legacy/debug', { token: ADMIN })).status).toBe(404);

    const debug = await call('GET', '/api/orgs/fravega/debug', { token: ADMIN });
    expect(debug.json.data.simulatedKeys).toBe(false);
    expect(JSON.stringify(debug.json)).not.toMatch(/mnemonic/i);
  });

  it('refuses simulated organizations and fake missions', async () => {
    const root = await call('POST', '/api/missions/root?orgId=legacy', {
      token: ADMIN,
      body: {
        operationId: randomUUID(),
        agentId: 'x',
        amount: '10000000',
        policy: { maxPayment: '1000000', recipients: [], expiryMs: Date.now() + 3_600_000, mayDelegate: false, maxDepth: 0 },
      },
    });
    expect(root.status).toBe(409);
    expect(root.json.error?.code).toBe('ORG_KEYS_SIMULATED');

    const pay = await call('POST', '/api/missions/nope/pay', {
      token: ADMIN,
      body: { operationId: randomUUID(), recipient: keyring.account('treasury', 9).address, amount: '1000000' },
    });
    expect(pay.json.ok).toBe(false);
    expect(pay.json.error?.code).toBe('MISSION_NOT_FOUND');
  });

  /**
   * AL-09 regression. Reproduction recorded by the audit: with empty wallets, the same
   * CreateRoot (10 tADA, no `agentId`, valid recipient, absolute expiry) repeated under an
   * identical operationId used to allocate a brand-new HD mission key on every attempt, so
   * `listAgents(orgId)` went 1 -> 2 -> 3 rows without a single transaction being sent.
   *
   * Correct order: authorize the principal, normalize the payload, consult idempotency, and
   * only then derive keys and check mutable preconditions.
   */
  it('AL-09: replaying the same CreateRoot UUID never allocates another mission key', async () => {
    const recipient = keyring.account('treasury', 7).address;
    const body = {
      operationId: randomUUID(),
      amount: '10000000',
      policy: {
        maxPayment: '1000000',
        recipients: [recipient],
        expiryMs: Date.now() + 3_600_000,
        mayDelegate: false,
        maxDepth: 0,
      },
    };

    const agentsBefore = store.listAgents('fravega').length;

    const first = await call('POST', '/api/missions/root?orgId=fravega', {
      token: ADMIN,
      body,
    });
    const agentsAfterFirst = store.listAgents('fravega').length;

    const second = await call('POST', '/api/missions/root?orgId=fravega', {
      token: ADMIN,
      body,
    });
    const agentsAfterSecond = store.listAgents('fravega').length;

    const third = await call('POST', '/api/missions/root?orgId=fravega', {
      token: ADMIN,
      body,
    });
    const agentsAfterThird = store.listAgents('fravega').length;

    // The wallets are empty, so no attempt can produce a transaction.
    expect(first.json.ok).toBe(false);
    expect(first.json.error?.code).toBe('INSUFFICIENT_FUNDS');

    // The first attempt may allocate at most one key; the replays must allocate none.
    expect(agentsAfterFirst).toBeLessThanOrEqual(agentsBefore + 1);
    expect(agentsAfterSecond).toBe(agentsAfterFirst);
    expect(agentsAfterThird).toBe(agentsAfterFirst);

    // And the replays answer with the stored operation, not with a new attempt.
    for (const replay of [second, third]) {
      expect(replay.status).toBeLessThan(500);
      const op = (replay.json.data as { operation?: { operationId: string; paymentState: string } })
        ?.operation;
      if (op) {
        expect(op.operationId).toBe(body.operationId);
        expect(['FAILED', 'CREATED', 'UNKNOWN']).toContain(op.paymentState);
      }
    }
  });

  it('splits top-ups 90/10 by default and fails cleanly with an empty distributor', async () => {
    const dist = await call('GET', '/api/admin/distributor', { token: ADMIN });
    expect(dist.json.data.address).toBe(keyring.distributor().address);
    expect(dist.json.data.sponsorShareBps).toBe(1000);

    const topup = await call('POST', '/api/admin/test-topups', {
      token: ADMIN,
      body: { topupId: 'tu-1', orgId: 'fravega', totalLovelace: '100000000' },
    });
    expect(topup.json.ok).toBe(false);
    expect(topup.json.error?.code).toBe('INSUFFICIENT_FUNDS');
  });
});
