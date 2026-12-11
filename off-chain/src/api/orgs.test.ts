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
    opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; json: Envelope<T>; text: string }> => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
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

describe('Clients, credentials and mission-token scoping — ADR-001 + ADR-002', () => {
  let ctx: Awaited<ReturnType<typeof startApp>>;

  beforeAll(async () => {
    ctx = await startApp();
  });

  afterAll(async () => {
    await ctx.close();
    ctx.store.close();
  });

  it('creates clients with Treasury, Sponsor and TOKEN_CLIENTE, isolates them, and archives safely', async () => {
    const { call, chain } = ctx;

    // --- create two clients (open dev mode = admin)
    const fravega = await call('POST', '/api/orgs', { body: { orgId: 'fravega', name: 'Fravega' } });
    expect(fravega.status, fravega.text).toBe(201);
    const fravegaKey: string = fravega.json.data.clientCredential.token;
    expect(fravegaKey).toMatch(/^al_cli_/);
    expect(fravega.json.data.mcpConfig.mcpServers['agent-leash'].env.AGENT_LEASH_TOKEN).toBe(fravegaKey);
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
    const musiKey: string = musimundo.json.data.clientCredential.token;
    expect(musimundo.json.data.org.treasuryAddress).not.toBe(fravegaTreasury);
    expect(musimundo.json.data.org.sponsorAddress).not.toBe(fravegaSponsor);

    // --- client keys only see / act on their own organization
    const fravegaList = await call('GET', '/api/orgs', { token: fravegaKey });
    expect(fravegaList.json.data.map((o: { orgId: string }) => o.orgId)).toEqual(['fravega']);
    expect((await call('GET', '/api/client/wallets?orgId=musimundo', { token: fravegaKey })).status).toBe(403);
    expect((await call('GET', '/api/orgs/musimundo/debug', { token: fravegaKey })).status).toBe(403);
    expect((await call('POST', '/api/orgs', { token: fravegaKey, body: { orgId: 'x1', name: 'X' } })).status).toBe(403);
    expect((await call('GET', '/api/orgs', { token: 'al_cli_not-a-real-token' })).status).toBe(401);
    expect((await call('GET', '/api/orgs', { token: 'al_own_legacy-rejected' })).status).toBe(401);

    // Client wallets endpoint without explicit orgId is pinned to the caller's org
    const ownWallets = await call('GET', '/api/client/wallets', { token: fravegaKey });
    expect(ownWallets.status, ownWallets.text).toBe(200);
    expect(ownWallets.json.data.orgId).toBe('fravega');
    expect(ownWallets.json.data.treasury.address).toBe(fravegaTreasury);

    // --- legacy agent endpoint still works when explicitly called
    const agentRes = await call('POST', '/api/orgs/fravega/agents', {
      token: fravegaKey,
      body: { agentId: 'fravega-compras' },
    });
    expect(agentRes.status, agentRes.text).toBe(201);
    const agentToken: string = agentRes.json.data.agentCredential.token;
    expect(agentToken).toMatch(/^al_agt_/);

    expect(
      (await call('POST', '/api/orgs/fravega/agents', { token: musiKey, body: { agentId: 'intruso' } })).status,
    ).toBe(403);

    // --- fund Fravega (simulated top-up) and create a root mission with legacy agentId
    chain.seedAddressUtxo(fravegaTreasury, '200000000');
    for (let i = 0; i < 3; i += 1) chain.seedAddressUtxo(fravegaSponsor, '10000000');

    const rootPayload = {
      operationId: randomUUID(),
      agentId: 'fravega-compras',
      name: 'Compras legacy',
      amount: '50000000',
      policy: {
        maxPayment: '10000000',
        recipients: [RECIPIENT],
        expiryMs: Date.now() + 3_600_000,
        mayDelegate: false,
        maxDepth: 1,
      },
    };
    const crossRoot = await call('POST', '/api/missions/root', {
      token: musiKey,
      body: { ...rootPayload, operationId: randomUUID() },
    });
    expect(crossRoot.status).toBe(403);

    const root = await call('POST', '/api/missions/root', { token: fravegaKey, body: rootPayload });
    expect(root.status, root.text).toBe(201);
    const missionId: string = root.json.data.mission.id;
    expect(root.json.data.mission.ownerReturnAddress).toBe(fravegaTreasury);
    expect(root.json.data.mission.name).toBe('Compras legacy');
    expect(root.json.data.missionToken).toMatch(/^al_msn_/);

    // --- debug view: wallets, missionTokens and handoff, never a plaintext token
    const debug = await call('GET', '/api/orgs/fravega/debug', { token: fravegaKey });
    expect(debug.status, debug.text).toBe(200);
    expect(debug.json.data.simulatedKeys).toBe(true);
    expect(debug.json.data.wallets.map((w: { role: string }) => w.role)).toEqual(['treasury', 'sponsor']);
    expect(debug.json.data.wallets[0].derivationPath).toMatch(/^m\/1852'\/1815'\/1'\/0\/0$/);
    expect(debug.json.data.handoff.client.credential.tokenPrefix).toMatch(/^al_cli_/);
    expect(debug.json.data.missionTokens[0].credential.tokenPrefix).toMatch(/^al_msn_/);
    expect(debug.text).not.toContain(fravegaKey);
    expect(debug.text).not.toContain(agentToken);
    expect(debug.text).not.toContain(root.json.data.missionToken);

    // --- archive: blocked by active mission, then by remaining funds, then forced
    const blocked = await call('POST', '/api/orgs/fravega/archive', { body: {} });
    expect(blocked.status).toBe(409);
    expect(blocked.json.error?.message).toMatch(/active mission/);

    const close = await call('POST', `/api/missions/${missionId}/close`, {
      token: fravegaKey,
      body: { operationId: randomUUID() },
    });
    expect(close.status, close.text).toBe(200);
    // Mission token was auto-revoked on Close
    expect((await call('GET', `/api/missions/${missionId}`, { token: root.json.data.missionToken })).status).toBe(401);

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

  it('ADR-002: issues per-mission keys and TOKEN_MISSION on CreateRoot and Delegate, enforces strict scoping and rotation/revocation', async () => {
    const { call, chain } = ctx;

    const acme = await call('POST', '/api/orgs', { body: { orgId: 'acme-adr2', name: 'Acme ADR2' } });
    expect(acme.status).toBe(201);
    const clientToken: string = acme.json.data.clientCredential.token;
    const treasury: string = acme.json.data.org.treasuryAddress;
    const sponsor: string = acme.json.data.org.sponsorAddress;

    chain.seedAddressUtxo(treasury, '200000000');
    for (let i = 0; i < 6; i += 1) chain.seedAddressUtxo(sponsor, '10000000');

    // 1. CreateRoot WITHOUT agentId, with free-text mission name
    const futureExpiry = Date.now() + 7_200_000;
    const rootRes = await call('POST', '/api/missions/root', {
      token: clientToken,
      body: {
        operationId: randomUUID(),
        name: 'Compras Acme Q4',
        amount: '80000000',
        policy: {
          maxPayment: '20000000',
          recipients: [RECIPIENT],
          expiryMs: futureExpiry,
          mayDelegate: true,
          maxDepth: 2,
        },
      },
    });
    expect(rootRes.status, rootRes.text).toBe(201);
    const rootId: string = rootRes.json.data.mission.id;
    const rootToken: string = rootRes.json.data.missionToken;
    expect(rootRes.json.data.mission.name).toBe('Compras Acme Q4');
    expect(rootRes.json.data.mission.agentId).toBeUndefined();
    expect(rootToken).toMatch(/^al_msn_/);

    // 2. whoami identifies client vs mission
    const whoClient = await call('GET', '/api/auth/whoami', { token: clientToken });
    expect(whoClient.json.data).toMatchObject({ kind: 'client', orgId: 'acme-adr2' });
    const whoMission = await call('GET', '/api/auth/whoami', { token: rootToken });
    expect(whoMission.json.data).toMatchObject({
      kind: 'mission',
      orgId: 'acme-adr2',
      missionId: rootId,
      rootId,
    });

    // 3. TOKEN_MISSION cannot call client/admin routes
    expect((await call('GET', '/api/orgs', { token: rootToken })).status).toBe(403);
    expect((await call('GET', '/api/client/wallets', { token: rootToken })).status).toBe(403);
    expect(
      (
        await call('POST', `/api/missions/${rootId}/close`, {
          token: rootToken,
          body: { operationId: randomUUID() },
        })
      ).status,
    ).toBe(403);

    // 4. Delegate 2 sub-missions WITHOUT agentId -> each gets its own derived key and its own TOKEN_MISSION
    const delRes = await call('POST', `/api/missions/${rootId}/delegate`, {
      token: rootToken,
      headers: { 'x-agent-label': 'orquestador-ventas' },
      body: {
        operationId: randomUUID(),
        children: [
          {
            name: 'Sub-misión Datos',
            amount: '25000000',
            policy: {
              maxPayment: '10000000',
              recipients: [RECIPIENT],
              expiryMs: futureExpiry - 1000,
              mayDelegate: false,
            },
          },
          {
            name: 'Sub-misión Cloud',
            amount: '20000000',
            policy: {
              maxPayment: '8000000',
              recipients: [RECIPIENT],
              expiryMs: futureExpiry - 1000,
              mayDelegate: false,
            },
          },
        ],
      },
    });
    expect(delRes.status, delRes.text).toBe(200);
    expect(delRes.json.data.agentLabel).toBe('orquestador-ventas');
    expect(delRes.json.data.childMissions).toHaveLength(2);
    const child1 = delRes.json.data.childMissions[0];
    const child2 = delRes.json.data.childMissions[1];
    expect(child1.name).toBe('Sub-misión Datos');
    expect(child1.missionToken).toMatch(/^al_msn_/);
    expect(child2.missionToken).toMatch(/^al_msn_/);
    expect(child1.missionToken).not.toBe(child2.missionToken);
    expect(child1.missionToken).not.toBe(rootToken);

    // Parent token can READ child missions, but CANNOT pay on child mission
    expect((await call('GET', `/api/missions/${child1.missionId}`, { token: rootToken })).status).toBe(200);
    expect(
      (
        await call('POST', `/api/missions/${child1.missionId}/pay`, {
          token: rootToken,
          body: { operationId: randomUUID(), recipient: RECIPIENT, amount: '2000000' },
        })
      ).status,
    ).toBe(403);

    // Child 1 token can pay on Child 1, CANNOT read parent or Child 2, CANNOT pay Child 2
    expect((await call('GET', `/api/missions/${rootId}`, { token: child1.missionToken })).status).toBe(403);
    expect((await call('GET', `/api/missions/${child2.missionId}`, { token: child1.missionToken })).status).toBe(403);
    const child1List = await call('GET', '/api/missions', { token: child1.missionToken });
    expect(child1List.json.data.missions.map((m: { id: string }) => m.id)).toEqual([child1.missionId]);

    const child1Pay = await call('POST', `/api/missions/${child1.missionId}/pay`, {
      token: child1.missionToken,
      headers: { 'x-agent-label': 'subagente-datos-1' },
      body: { operationId: randomUUID(), recipient: RECIPIENT, amount: '3000000' },
    });
    expect(child1Pay.status, child1Pay.text).toBe(200);
    expect(child1Pay.json.data.paymentState).toBe('CONFIRMED');
    expect(child1Pay.json.data.agentLabel).toBe('subagente-datos-1');

    // Name is preserved after Pay!
    const child1AfterPay = await call('GET', `/api/missions/${child1.missionId}`, { token: child1.missionToken });
    expect(child1AfterPay.json.data.name).toBe('Sub-misión Datos');

    // 5. Rotate Child 1's TOKEN_MISSION -> old token fails, new token works
    const rotated = await call('POST', `/api/missions/${child1.missionId}/token`, { token: clientToken });
    expect(rotated.status, rotated.text).toBe(201);
    const rotatedToken: string = rotated.json.data.missionToken;
    expect(rotatedToken).not.toBe(child1.missionToken);
    expect((await call('GET', `/api/missions/${child1.missionId}`, { token: child1.missionToken })).status).toBe(401);
    expect((await call('GET', `/api/missions/${child1.missionId}`, { token: rotatedToken })).status).toBe(200);

    // 6. Revoke Child 1's TOKEN_MISSION -> fails immediately without closing on-chain
    const revoked = await call('POST', `/api/missions/${child1.missionId}/token/revoke`, { token: clientToken });
    expect(revoked.status).toBe(200);
    expect(revoked.json.data.revokedCount).toBe(1);
    expect((await call('GET', `/api/missions/${child1.missionId}`, { token: rotatedToken })).status).toBe(401);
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
      const clientKey: string = created.json.data.clientCredential.token;
      expect(clientKey).toMatch(/^al_cli_/);
      const list = await locked.call('GET', '/api/orgs', { token: clientKey });
      expect(list.status).toBe(200);
      expect(list.json.data).toHaveLength(1);
    } finally {
      await locked.close();
      locked.store.close();
    }
  });
});
