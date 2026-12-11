import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InMemoryChainProvider,
  LocalKeyRegistry,
  registerTestActorFixtures,
} from '../chain/index.js';
import { SqliteMissionStore } from '../storage/index.js';
import { createApp } from './app.js';

const RECIPIENT = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';

interface Envelope<T = any> {
  ok: boolean;
  data: T;
  error?: { code: string; message: string };
}

async function startApp(authToken?: string) {
  const chain = new InMemoryChainProvider({ network: 'devnet', initialTimeMs: 1_700_000_000_000 });
  const registry = new LocalKeyRegistry();
  registerTestActorFixtures(registry);
  const store = new SqliteMissionStore(':memory:');
  const app = createApp({
    network: 'devnet',
    mode: 'memory',
    chain,
    store,
    registry,
    ...(authToken ? { authToken } : {}),
  });
  const { baseUrl, close } = await new Promise<{ baseUrl: string; close: () => Promise<void> }>(
    (resolve) => {
      const server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        resolve({
          baseUrl: `http://127.0.0.1:${addr.port}`,
          close: () => new Promise<void>((res) => server.close(() => res())),
        });
      });
    },
  );
  const call = async <T = any>(
    method: string,
    path: string,
    opts: { token?: string; body?: unknown } = {},
  ): Promise<{ status: number; json: Envelope<T>; text: string }> => {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: JSON.parse(text) as Envelope<T>, text };
  };
  return { chain, store, call, close };
}

describe('Organizations (owners), credentials and scoping — ADR-001 phase 1', () => {
  let ctx: Awaited<ReturnType<typeof startApp>>;

  beforeAll(async () => {
    ctx = await startApp();
  });

  afterAll(async () => {
    await ctx.close();
    ctx.store.close();
  });

  it('creates owners with their own Treasury, Sponsor and owner key, isolates them, and archives safely', async () => {
    const { call, chain } = ctx;

    // --- create two owners (open dev mode = admin)
    const fravega = await call('POST', '/api/orgs', { body: { orgId: 'fravega', name: 'Fravega' } });
    expect(fravega.status, fravega.text).toBe(201);
    const fravegaKey: string = fravega.json.data.ownerCredential.token;
    expect(fravegaKey).toMatch(/^al_own_/);
    expect(fravega.json.data.simulatedKeys).toBe(true);
    const fravegaTreasury: string = fravega.json.data.org.treasuryAddress;
    const fravegaSponsor: string = fravega.json.data.org.sponsorAddress;
    expect(fravegaTreasury).toMatch(/^addr_test1/);
    expect(fravegaSponsor).toMatch(/^addr_test1/);
    expect(fravegaTreasury).not.toBe(fravegaSponsor);
    expect(fravega.json.data.org.custody).toBe('custodial');

    const dup = await call('POST', '/api/orgs', { body: { orgId: 'fravega', name: 'Otra' } });
    expect(dup.status).toBe(409);
    expect(dup.json.error?.code).toBe('ORG_CONFLICT');

    const musimundo = await call('POST', '/api/orgs', { body: { orgId: 'musimundo', name: 'Musimundo' } });
    expect(musimundo.status).toBe(201);
    const musiKey: string = musimundo.json.data.ownerCredential.token;
    expect(musimundo.json.data.org.treasuryAddress).not.toBe(fravegaTreasury);
    expect(musimundo.json.data.org.sponsorAddress).not.toBe(fravegaSponsor);

    // --- owner keys only see / act on their own organization
    const fravegaList = await call('GET', '/api/orgs', { token: fravegaKey });
    expect(fravegaList.json.data.map((o: { orgId: string }) => o.orgId)).toEqual(['fravega']);
    expect((await call('GET', '/api/owner/wallets?orgId=musimundo', { token: fravegaKey })).status).toBe(403);
    expect((await call('GET', '/api/orgs/musimundo/debug', { token: fravegaKey })).status).toBe(403);
    expect((await call('POST', '/api/orgs', { token: fravegaKey, body: { orgId: 'x1', name: 'X' } })).status).toBe(403);
    expect((await call('GET', '/api/orgs', { token: 'al_own_not-a-real-token' })).status).toBe(401);

    // Owner wallets endpoint without explicit orgId is pinned to the caller's org
    const ownWallets = await call('GET', '/api/owner/wallets', { token: fravegaKey });
    expect(ownWallets.status, ownWallets.text).toBe(200);
    expect(ownWallets.json.data.orgId).toBe('fravega');
    expect(ownWallets.json.data.treasury.address).toBe(fravegaTreasury);

    // --- owner creates an agent and gets its token + MCP config
    const agentRes = await call('POST', '/api/orgs/fravega/agents', {
      token: fravegaKey,
      body: { agentId: 'fravega-compras' },
    });
    expect(agentRes.status, agentRes.text).toBe(201);
    const agentToken: string = agentRes.json.data.agentCredential.token;
    expect(agentToken).toMatch(/^al_agt_/);
    const mcpEnv = agentRes.json.data.mcpConfig.mcpServers['agent-leash'].env;
    expect(mcpEnv.AGENT_LEASH_AGENT_TOKEN).toBe(agentToken);
    expect(mcpEnv.AGENT_LEASH_ORG_ID).toBe('fravega');

    expect(
      (await call('POST', '/api/orgs/fravega/agents', { token: musiKey, body: { agentId: 'intruso' } })).status,
    ).toBe(403);
    const musiAgent = await call('POST', '/api/orgs/musimundo/agents', {
      token: musiKey,
      body: { agentId: 'musi-ventas' },
    });
    const musiAgentToken: string = musiAgent.json.data.agentCredential.token;

    // --- fund Fravega (simulated top-up) and create a root mission with the owner key
    chain.seedAddressUtxo(fravegaTreasury, '200000000');
    for (let i = 0; i < 3; i += 1) chain.seedAddressUtxo(fravegaSponsor, '10000000');

    const rootPayload = {
      operationId: randomUUID(),
      agentId: 'fravega-compras',
      amount: '50000000',
      policy: {
        maxPayment: '10000000',
        recipients: [RECIPIENT],
        expiryMs: 1_800_000_000_000,
        mayDelegate: false,
        maxDepth: 1,
      },
    };
    // Musimundo cannot fund Fravega's agent
    const crossRoot = await call('POST', '/api/missions/root', {
      token: musiKey,
      body: { ...rootPayload, operationId: randomUUID() },
    });
    expect(crossRoot.status).toBe(403);

    const root = await call('POST', '/api/missions/root', { token: fravegaKey, body: rootPayload });
    expect(root.status, root.text).toBe(201);
    const missionId: string = root.json.data.mission.id;
    expect(root.json.data.mission.ownerReturnAddress).toBe(fravegaTreasury);

    // --- visibility
    const agentView = await call('GET', '/api/missions', { token: agentToken });
    expect(agentView.json.data.missions.map((m: { id: string }) => m.id)).toEqual([missionId]);
    const musiView = await call('GET', '/api/missions', { token: musiKey });
    expect(musiView.json.data.missions).toHaveLength(0);
    expect((await call('GET', `/api/missions/${missionId}`, { token: musiKey })).status).toBe(403);
    const musiExposure = await call('GET', '/api/exposure', { token: musiKey });
    expect(musiExposure.json.data.totalReserved).toBe('0');

    // --- agent permissions: can pay its own mission, nothing else
    expect((await call('GET', '/api/orgs', { token: agentToken })).status).toBe(403);
    expect(
      (
        await call('POST', `/api/missions/${missionId}/pay`, {
          token: musiAgentToken,
          body: { operationId: randomUUID(), recipient: RECIPIENT, amount: '1000000' },
        })
      ).status,
    ).toBe(403);
    const pay = await call('POST', `/api/missions/${missionId}/pay`, {
      token: agentToken,
      body: { operationId: randomUUID(), recipient: RECIPIENT, amount: '2000000' },
    });
    expect(pay.status, pay.text).toBe(200);
    expect(
      (await call('POST', `/api/missions/${missionId}/close`, { token: agentToken, body: { operationId: randomUUID() } }))
        .status,
    ).toBe(403);

    // --- debug view: wallets, agents and handoff, never a plaintext token
    const debug = await call('GET', '/api/orgs/fravega/debug', { token: fravegaKey });
    expect(debug.status, debug.text).toBe(200);
    expect(debug.json.data.simulatedKeys).toBe(true);
    expect(debug.json.data.wallets.map((w: { role: string }) => w.role)).toEqual(['treasury', 'sponsor']);
    expect(debug.json.data.wallets[0].derivationPath).toMatch(/^m\/1852'\/1815'\/1'\/0\/0$/);
    expect(debug.json.data.agents[0].agentId).toBe('fravega-compras');
    expect(debug.json.data.agents[0].activeMissionCount).toBe(1);
    expect(debug.json.data.handoff.owner.credential.tokenPrefix).toMatch(/^al_own_/);
    expect(debug.text).not.toContain(fravegaKey);
    expect(debug.text).not.toContain(agentToken);

    // --- archive: blocked by active mission, then by remaining funds, then forced
    const blocked = await call('POST', '/api/orgs/fravega/archive', { body: {} });
    expect(blocked.status).toBe(409);
    expect(blocked.json.error?.message).toMatch(/active mission/);

    const close = await call('POST', `/api/missions/${missionId}/close`, {
      token: fravegaKey,
      body: { operationId: randomUUID() },
    });
    expect(close.status, close.text).toBe(200);

    const fundsLeft = await call('POST', '/api/orgs/fravega/archive', { body: {} });
    expect(fundsLeft.status).toBe(409);
    expect(fundsLeft.json.error?.message).toMatch(/Treasury still holds/);

    const archived = await call('POST', '/api/orgs/fravega/archive', { body: { force: true } });
    expect(archived.status, archived.text).toBe(200);
    expect(archived.json.data.org.status).toBe('ARCHIVED');

    // credentials revoked, org hidden by default, id never reusable, writes refused
    expect((await call('GET', '/api/orgs', { token: fravegaKey })).status).toBe(401);
    expect((await call('GET', '/api/missions', { token: agentToken })).status).toBe(401);
    const active = await call('GET', '/api/orgs');
    expect(active.json.data.map((o: { orgId: string }) => o.orgId)).not.toContain('fravega');
    const all = await call('GET', '/api/orgs?includeArchived=true');
    expect(all.json.data.find((o: { orgId: string }) => o.orgId === 'fravega').status).toBe('ARCHIVED');
    expect((await call('POST', '/api/orgs', { body: { orgId: 'fravega', name: 'Fravega 2' } })).status).toBe(409);
    expect((await call('POST', '/api/orgs/fravega/agents', { body: { agentId: 'nuevo' } })).status).toBe(403);
  });

  it('requires a token when API_AUTH_TOKEN is configured', async () => {
    const locked = await startApp('admin-secret');
    try {
      expect((await locked.call('GET', '/api/health')).status).toBe(200);
      expect((await locked.call('GET', '/api/orgs')).status).toBe(401);
      const created = await locked.call('POST', '/api/orgs', {
        token: 'admin-secret',
        body: { orgId: 'acme', name: 'Acme' },
      });
      expect(created.status).toBe(201);
      const ownerKey: string = created.json.data.ownerCredential.token;
      const list = await locked.call('GET', '/api/orgs', { token: ownerKey });
      expect(list.status).toBe(200);
      expect(list.json.data).toHaveLength(1);
    } finally {
      await locked.close();
      locked.store.close();
    }
  });
});
