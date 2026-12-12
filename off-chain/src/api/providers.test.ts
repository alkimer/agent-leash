import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InMemoryChainProvider,
  LocalKeyRegistry,
  registerTestActorFixtures,
} from '../chain/index.js';
import { SqliteMissionStore } from '../storage/index.js';
import { createApp } from './app.js';

const WALLET_A = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';
const WALLET_B = 'addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3n0d3vllmyqwsx5wktcd8cc3sq835lu7drv2xwl2wywfgs68faae';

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
  ): Promise<{ status: number; json: Envelope<T> }> => {
    const headers: Record<string, string> = {};
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, json: JSON.parse(text) as Envelope<T> };
  };
  return { call, close };
}

describe('Providers ABM API (/api/providers)', () => {
  const ADMIN_TOKEN = 'admin-secret-providers';
  let ctx: Awaited<ReturnType<typeof startApp>>;

  beforeAll(async () => {
    ctx = await startApp(ADMIN_TOKEN);
  });

  afterAll(async () => {
    await ctx.close();
  });

  it('supports create, list, update and delete lifecycle', async () => {
    const empty = await ctx.call<any[]>('GET', '/api/providers', { token: ADMIN_TOKEN });
    expect(empty.status).toBe(200);
    expect(empty.json.ok).toBe(true);
    expect(empty.json.data).toEqual([]);

    // Create
    const created = await ctx.call('POST', '/api/providers', {
      token: ADMIN_TOKEN,
      body: {
        name: 'Cloud Provider X',
        description: 'Servicio de cómputo y almacenamiento',
        walletAddress: WALLET_A,
        serviceUrl: 'http://127.0.0.1:3002',
        category: 'x402',
      },
    });
    expect(created.status).toBe(201);
    expect(created.json.ok).toBe(true);
    expect(created.json.data.name).toBe('Cloud Provider X');
    expect(created.json.data.description).toBe('Servicio de cómputo y almacenamiento');
    expect(created.json.data.walletAddress).toBe(WALLET_A);
    expect(created.json.data.serviceUrl).toBe('http://127.0.0.1:3002');
    expect(created.json.data.category).toBe('x402');
    const providerId = created.json.data.providerId as string;
    expect(providerId).toBeTruthy();

    // List
    const listRes = await ctx.call<any[]>('GET', '/api/providers', { token: ADMIN_TOKEN });
    expect(listRes.status).toBe(200);
    expect(listRes.json.data).toHaveLength(1);
    expect(listRes.json.data[0].providerId).toBe(providerId);
    expect(listRes.json.data[0].serviceUrl).toBe('http://127.0.0.1:3002');

    // Update (including clearing category)
    const updated = await ctx.call('PATCH', `/api/providers/${providerId}`, {
      token: ADMIN_TOKEN,
      body: {
        name: 'Cloud Provider X Pro',
        description: 'Plan enterprise',
        walletAddress: WALLET_B,
        serviceUrl: 'https://x402.example.com',
        category: '',
      },
    });
    expect(updated.status).toBe(200);
    expect(updated.json.ok).toBe(true);
    expect(updated.json.data.name).toBe('Cloud Provider X Pro');
    expect(updated.json.data.description).toBe('Plan enterprise');
    expect(updated.json.data.walletAddress).toBe(WALLET_B);
    expect(updated.json.data.serviceUrl).toBe('https://x402.example.com');
    expect(updated.json.data.category).toBeUndefined();

    // Delete
    const deleted = await ctx.call('DELETE', `/api/providers/${providerId}`, {
      token: ADMIN_TOKEN,
    });
    expect(deleted.status).toBe(200);
    expect(deleted.json.ok).toBe(true);
    expect(deleted.json.data).toEqual({ providerId, deleted: true });

    const afterDelete = await ctx.call<any[]>('GET', '/api/providers', { token: ADMIN_TOKEN });
    expect(afterDelete.json.data).toEqual([]);
  });

  it('rejects invalid input and returns 404 for unknown provider', async () => {
    const badAddr = await ctx.call('POST', '/api/providers', {
      token: ADMIN_TOKEN,
      body: { name: 'Bad', description: 'test', walletAddress: 'not-a-cardano-address' },
    });
    expect(badAddr.status).toBe(400);
    expect(badAddr.json.ok).toBe(false);
    expect(badAddr.json.error?.code).toBe('VALIDATION_ERROR');

    const badName = await ctx.call('POST', '/api/providers', {
      token: ADMIN_TOKEN,
      body: { name: '   ', description: 'test', walletAddress: WALLET_A },
    });
    expect(badName.status).toBe(400);
    expect(badName.json.error?.code).toBe('VALIDATION_ERROR');

    const badUrl = await ctx.call('POST', '/api/providers', {
      token: ADMIN_TOKEN,
      body: { name: 'Bad URL', description: 'test', walletAddress: WALLET_A, serviceUrl: 'ftp://invalid' },
    });
    expect(badUrl.status).toBe(400);
    expect(badUrl.json.error?.code).toBe('VALIDATION_ERROR');

    const notFoundPatch = await ctx.call('PATCH', '/api/providers/nonexistent', {
      token: ADMIN_TOKEN,
      body: { name: 'Updated' },
    });
    expect(notFoundPatch.status).toBe(404);
    expect(notFoundPatch.json.error?.code).toBe('PROVIDER_NOT_FOUND');

    const notFoundDel = await ctx.call('DELETE', '/api/providers/nonexistent', {
      token: ADMIN_TOKEN,
    });
    expect(notFoundDel.status).toBe(404);
    expect(notFoundDel.json.error?.code).toBe('PROVIDER_NOT_FOUND');
  });

  it('allows client tokens to list providers but denies mutations', async () => {
    const orgRes = await ctx.call('POST', '/api/orgs', {
      token: ADMIN_TOKEN,
      body: { orgId: 'prov-client-test', name: 'Prov Client' },
    });
    expect(orgRes.status).toBe(201);
    const clientToken = orgRes.json.data.clientCredential.token as string;

    const listRes = await ctx.call('GET', '/api/providers', { token: clientToken });
    expect(listRes.status).toBe(200);

    const createRes = await ctx.call('POST', '/api/providers', {
      token: clientToken,
      body: { name: 'Forbidden', description: '', walletAddress: WALLET_A },
    });
    expect(createRes.status).toBe(403);
    expect(createRes.json.error?.code).toBe('FORBIDDEN');

    const genClientRes = await ctx.call('POST', '/api/providers/generate-wallet', {
      token: clientToken,
      body: {},
    });
    expect(genClientRes.status).toBe(403);
    expect(genClientRes.json.error?.code).toBe('FORBIDDEN');
  });

  it('generates a preprod/devnet wallet and mnemonic for admin', async () => {
    const res = await ctx.call<{ walletAddress: string; mnemonic: string; network: string }>(
      'POST',
      '/api/providers/generate-wallet',
      { token: ADMIN_TOKEN, body: {} },
    );
    expect(res.status).toBe(201);
    expect(res.json.ok).toBe(true);
    expect(res.json.data.walletAddress).toMatch(/^addr_test1/);
    expect(res.json.data.mnemonic.split(/\s+/)).toHaveLength(24);
    expect(res.json.data.network).toBe('devnet');
  });
});
