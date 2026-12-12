/**
 * T01-T04 — Authorization, organization isolation and close policy.
 *
 * Covers the P0 findings of the integral audit of 12/12/2026 assigned to the Access front:
 *  - AL-01 (API half): no anonymous principal ever obtains write or admin authority.
 *  - AL-02: authorization is canonical and deny-by-default — URL variants (capitalization,
 *    trailing slash, percent-encoding, unknown methods, unlisted routes) cannot reach a handler
 *    without passing the policy, and **no denied request reaches a signer**.
 *  - AL-05: `principal.orgId` is the only source of organization on private routes; ambiguous or
 *    contradictory `orgId` is refused and listings stay filtered even with an invalid query.
 *  - AL-04 / ADR-003 §4: the mandatory adversarial close matrix. Self-close by the mission's own
 *    TOKEN_MISSION is allowed by design (ADR-003 §2.1); closing any *other* mission is refused,
 *    the remainder destination cannot be influenced (§2.3), the scope is exactly one mission
 *    (§2.2) and the token is revoked afterwards (§2.4).
 *
 * "Reaching a signer" is measured, not assumed: every key-selection entry point of the registry
 * (`getActor`, `getActorByKeyHash`, `findFirstByRole`, `listActors`) and the chain submission
 * (`submit`) are spied on, and every denied request must leave all of them untouched.
 */

import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/api/app.js';
import {
  InMemoryChainProvider,
  LocalKeyRegistry,
  registerTestActorFixtures,
} from '../../src/chain/index.js';

import { SqliteMissionStore } from '../../src/storage/index.js';

const ADMIN_TOKEN = 'admin-secret-for-authorization-tests';
const RECIPIENT = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';

interface Envelope<T = any> {
  ok: boolean;
  data: T;
  error?: { code: string; message: string };
}

interface CallOptions {
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

type Role = 'admin' | 'client' | 'mission' | 'agent' | 'anonymous';

const ALL_ROLES: readonly Role[] = ['admin', 'client', 'mission', 'agent', 'anonymous'];

let chain: InMemoryChainProvider;
let store: SqliteMissionStore;
let registry: LocalKeyRegistry;
let baseUrl = '';
let closeServer: () => Promise<void>;

/** Counters for every signer/key-selection entry point and for chain submission. */
let signerSpies: Array<{ mock: { calls: unknown[][] } }> = [];
const signerCalls = (): number => signerSpies.reduce((acc, s) => acc + s.mock.calls.length, 0);
const resetSignerSpies = (): void => {
  for (const spy of signerSpies as unknown as Array<{ mockClear: () => void }>) spy.mockClear();
};

async function call<T = any>(
  method: string,
  path: string,
  opts: CallOptions = {},
): Promise<{ status: number; json: Envelope<T>; text: string }> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  let json: Envelope<T>;
  try {
    json = JSON.parse(text) as Envelope<T>;
  } catch {
    json = { ok: false, data: undefined as T };
  }
  return { status: res.status, json, text };
}

// --- fixtures shared by the whole file ---------------------------------------
const tokens: Record<Role, string | undefined> = {
  admin: ADMIN_TOKEN,
  client: undefined,
  mission: undefined,
  agent: undefined,
  anonymous: undefined,
};

let alphaMissionId = '';
let alphaChildId = '';
let alphaChildToken = '';
let alphaLegacyMissionId = '';
let alphaOperationId = '';
let betaClientToken = '';
let betaMissionId = '';

async function createOrg(orgId: string): Promise<{ token: string; treasury: string; sponsor: string }> {
  const res = await call('POST', '/api/orgs', {
    token: ADMIN_TOKEN,
    body: { orgId, name: orgId.toUpperCase() },
  });
  expect(res.status, res.text).toBe(201);
  const treasury: string = res.json.data.org.treasuryAddress;
  const sponsor: string = res.json.data.org.sponsorAddress;
  chain.seedAddressUtxo(treasury, '500000000');
  for (let i = 0; i < 10; i += 1) chain.seedAddressUtxo(sponsor, '10000000');
  return { token: res.json.data.clientCredential.token, treasury, sponsor };
}

async function createRoot(
  clientToken: string,
  name: string,
  extra: Record<string, unknown> = {},
): Promise<{ missionId: string; missionToken: string; operationId: string }> {
  const operationId = randomUUID();
  const res = await call('POST', '/api/missions/root', {
    token: clientToken,
    body: {
      operationId,
      name,
      amount: '60000000',
      policy: {
        maxPayment: '10000000',
        recipients: [RECIPIENT],
        expiryMs: Date.now() + 7_200_000,
        mayDelegate: true,
        maxDepth: 3,
      },
      ...extra,
    },
  });
  expect(res.status, res.text).toBe(201);
  return {
    missionId: res.json.data.mission.id,
    missionToken: res.json.data.missionToken,
    operationId,
  };
}

beforeAll(async () => {
  chain = new InMemoryChainProvider({ network: 'devnet', initialTimeMs: Date.now() });
  registry = new LocalKeyRegistry();
  registerTestActorFixtures(registry);
  store = new SqliteMissionStore(':memory:');

  const app = createApp({
    network: 'devnet',
    mode: 'memory',
    chain,
    store,
    registry,
    authToken: ADMIN_TOKEN,
  });

  await new Promise<void>((resolvePromise) => {
    const server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      closeServer = () => new Promise<void>((r) => server.close(() => r()));
      resolvePromise();
    });
  });

  // --- organization ALPHA: client token, legacy agent, a root mission and a delegated child
  const alpha = await createOrg('alpha');
  tokens.client = alpha.token;

  const agentRes = await call('POST', '/api/orgs/alpha/agents', {
    token: ADMIN_TOKEN,
    body: { agentId: 'alpha-legacy' },
  });
  expect(agentRes.status, agentRes.text).toBe(201);
  tokens.agent = agentRes.json.data.agentCredential.token;

  const alphaRoot = await createRoot(alpha.token, 'Alpha root');
  alphaMissionId = alphaRoot.missionId;
  tokens.mission = alphaRoot.missionToken;
  alphaOperationId = alphaRoot.operationId;

  // A second ALPHA mission, assigned to the legacy agent (the mission above is NOT assigned to
  // it, which is what proves the legacy scope).
  const alphaLegacy = await createRoot(alpha.token, 'Alpha legacy', { agentId: 'alpha-legacy' });
  alphaLegacyMissionId = alphaLegacy.missionId;

  const delegated = await call('POST', `/api/missions/${alphaMissionId}/delegate`, {
    token: alphaRoot.missionToken,
    body: {
      operationId: randomUUID(),
      children: [
        {
          name: 'Alpha child',
          amount: '20000000',
          policy: {
            maxPayment: '5000000',
            recipients: [RECIPIENT],
            expiryMs: Date.now() + 3_600_000,
            mayDelegate: false,
          },
        },
      ],
    },
  });
  expect(delegated.status, delegated.text).toBe(200);
  alphaChildId = delegated.json.data.childMissions[0].missionId;
  alphaChildToken = delegated.json.data.childMissions[0].missionToken;

  // --- organization BETA: a second tenant with its own private mission
  const beta = await createOrg('beta');
  betaClientToken = beta.token;
  const betaRoot = await createRoot(beta.token, 'Beta root');
  betaMissionId = betaRoot.missionId;

  // Install the signer spies only now: the fixtures above legitimately sign.
  signerSpies = [
    vi.spyOn(registry, 'getActor'),
    vi.spyOn(registry, 'getActorByKeyHash'),
    vi.spyOn(registry, 'findFirstByRole'),
    vi.spyOn(registry, 'listActors'),
    vi.spyOn(chain, 'submit'),
  ] as unknown as Array<{ mock: { calls: unknown[][] } }>;
});

afterAll(async () => {
  vi.restoreAllMocks();
  if (closeServer) await closeServer();
  store?.close();
});

interface RouteCase {
  method: string;
  /** Concrete path, built from the fixtures. */
  path: () => string;
  /** Roles allowed by the policy table; everyone else must be refused. */
  allow: readonly Role[];
  body?: () => unknown;
  note?: string;
}

const ROUTE_CASES: readonly RouteCase[] = [
  // --- public service metadata ---------------------------------------------
  { method: 'GET', path: () => '/api/health', allow: ALL_ROLES },
  { method: 'GET', path: () => '/api/manifest', allow: ALL_ROLES },

  // --- authenticated reads --------------------------------------------------
  { method: 'GET', path: () => '/api/config', allow: ['admin', 'client'] },
  { method: 'GET', path: () => '/api/auth/whoami', allow: ['admin', 'client', 'mission', 'agent'] },
  { method: 'GET', path: () => '/api/missions', allow: ['admin', 'client', 'mission', 'agent'] },
  {
    method: 'GET',
    path: () => `/api/missions/${alphaMissionId}`,
    // The legacy agent is assigned to another mission of the same org, so it must not read this one.
    allow: ['admin', 'client', 'mission'],
  },
  { method: 'GET', path: () => '/api/exposure', allow: ['admin', 'client', 'mission', 'agent'] },
  { method: 'GET', path: () => '/api/operations', allow: ['admin', 'client', 'mission', 'agent'] },
  {
    method: 'GET',
    path: () => `/api/operations/${alphaOperationId}`,
    allow: ['admin', 'client', 'mission', 'agent'],
  },
  { method: 'GET', path: () => '/api/providers', allow: ['admin', 'client', 'mission', 'agent'] },
  { method: 'GET', path: () => '/api/orgs', allow: ['admin', 'client'] },
  { method: 'GET', path: () => '/api/orgs/alpha/debug', allow: ['admin', 'client'] },
  { method: 'GET', path: () => '/api/client/wallets', allow: ['admin', 'client'] },
  { method: 'GET', path: () => '/api/client/fees', allow: ['admin', 'client'] },
  { method: 'GET', path: () => '/api/client/topups', allow: ['admin', 'client'] },
  { method: 'GET', path: () => '/api/agents', allow: ['admin'] },
  { method: 'GET', path: () => '/api/admin/distributor', allow: ['admin'] },
  { method: 'GET', path: () => '/api/admin/wallets', allow: ['admin'] },

  // --- writes ---------------------------------------------------------------
  { method: 'PATCH', path: () => '/api/config', allow: ['admin'], body: () => ({ allowOnChainPublication: 'false' }) },
  { method: 'POST', path: () => '/api/orgs', allow: ['admin'], body: () => ({ orgId: 'intruder', name: 'X' }) },
  { method: 'POST', path: () => '/api/orgs/alpha/archive', allow: ['admin'], body: () => ({}) },
  { method: 'POST', path: () => '/api/orgs/alpha/client-credential', allow: ['admin'], body: () => ({}) },
  {
    method: 'POST',
    path: () => '/api/orgs/alpha/agents',
    allow: ['admin', 'client'],
    body: () => ({ agentId: `probe-${randomUUID()}` }),
  },
  {
    method: 'POST',
    path: () => '/api/orgs/alpha/agents/alpha-legacy/credential',
    allow: ['admin'],
    body: () => ({}),
  },
  { method: 'POST', path: () => '/api/agents', allow: ['admin'], body: () => ({ agentId: 'probe' }) },
  { method: 'POST', path: () => '/api/providers', allow: ['admin'], body: () => ({ providerId: 'p', name: 'P', address: RECIPIENT }) },
  { method: 'POST', path: () => '/api/providers/generate-wallet', allow: ['admin'], body: () => ({}) },
  { method: 'PATCH', path: () => '/api/providers/p', allow: ['admin'], body: () => ({ name: 'P2' }) },
  { method: 'DELETE', path: () => '/api/providers/p', allow: ['admin'] },
  { method: 'POST', path: () => '/api/client/wallets/link', allow: ['admin'], body: () => ({}) },
  { method: 'POST', path: () => '/api/client/wallets/consolidate', allow: ['admin'], body: () => ({}) },
  { method: 'POST', path: () => '/api/client/sponsor/ensure', allow: ['admin', 'client'], body: () => ({}) },
  {
    method: 'POST',
    path: () => '/api/admin/test-topups',
    allow: ['admin'],
    body: () => ({ topupId: randomUUID(), orgId: 'alpha', totalLovelace: '1000000' }),
  },
  {
    method: 'POST',
    path: () => '/api/missions/root',
    allow: ['admin', 'client'],
    body: () => ({
      operationId: randomUUID(),
      name: 'probe',
      amount: '10000000',
      policy: {
        maxPayment: '1000000',
        recipients: [RECIPIENT],
        expiryMs: Date.now() + 3_600_000,
        mayDelegate: false,
        maxDepth: 0,
      },
    }),
  },
  {
    method: 'POST',
    path: () => `/api/missions/${alphaMissionId}/pay`,
    allow: ['admin', 'client', 'mission'],
    body: () => ({ operationId: randomUUID(), recipient: RECIPIENT, amount: '1000000' }),
  },
  {
    method: 'POST',
    path: () => `/api/missions/${alphaMissionId}/delegate`,
    allow: ['admin', 'client', 'mission'],
    body: () => ({
      operationId: randomUUID(),
      children: [
        {
          amount: '1000000',
          policy: {
            maxPayment: '1000000',
            recipients: [RECIPIENT],
            expiryMs: Date.now() + 1_800_000,
            mayDelegate: false,
          },
        },
      ],
    }),
  },
  {
    method: 'POST',
    path: () => `/api/missions/${alphaMissionId}/close`,
    // ADR-003 §2.1: admin, the owning client, and the mission's own token (self-close).
    allow: ['admin', 'client', 'mission'],
    body: () => ({ operationId: randomUUID() }),
  },
  {
    method: 'POST',
    path: () => `/api/missions/${alphaMissionId}/token`,
    allow: ['admin', 'client'],
    body: () => ({}),
  },
  {
    method: 'POST',
    path: () => `/api/missions/${alphaMissionId}/token/revoke`,
    allow: ['admin', 'client'],
    body: () => ({}),
  },
  {
    method: 'POST',
    path: () => `/api/missions/${alphaMissionId}/purchase`,
    // Disabled for this delivery (decision 6 of 12/12/2026): operator-only, never a client/agent capability.
    allow: ['admin'],
    body: () => ({ operationId: randomUUID() }),
  },
];

describe('T01 — role × route authorization matrix (deny-by-default, no signer reached)', () => {
  it('refuses every principal outside the policy, and never reaches a signer while doing so', async () => {
    const failures: string[] = [];
    for (const route of ROUTE_CASES) {
      for (const role of ALL_ROLES) {
        if (route.allow.includes(role)) continue;
        const path = route.path();
        resetSignerSpies();
        const res = await call(route.method, path, {
          ...(tokens[role] ? { token: tokens[role] } : {}),
          ...(route.body ? { body: route.body() } : {}),
        });
        const expected = role === 'anonymous' ? 401 : 403;
        if (res.status !== expected) {
          failures.push(`${role} ${route.method} ${path} -> ${res.status} (expected ${expected}) ${res.text}`);
        }
        if (signerCalls() !== 0) {
          failures.push(`${role} ${route.method} ${path} reached a signer ${signerCalls()} time(s)`);
        }
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('serves the authenticated reads each role is entitled to', async () => {
    const failures: string[] = [];
    for (const route of ROUTE_CASES) {
      if (route.method !== 'GET') continue; // writes are exercised by T02-T04 and orgs.test.ts
      for (const role of route.allow) {
        const path = route.path();
        const res = await call(route.method, path, {
          ...(tokens[role] ? { token: tokens[role] } : {}),
        });
        if (res.status === 401 || res.status === 403) {
          failures.push(`${role} ${route.method} ${path} -> ${res.status} ${res.text}`);
        }
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });
});

describe('T01 — URL variants cannot bypass the policy (AL-01 / AL-02)', () => {
  /**
   * Express routes case-insensitively and tolerates a trailing slash by default, so a prefix or
   * regex check that is case-sensitive lets `/API/MISSIONS/<id>/CLOSE` reach the handler with no
   * authorization at all. Each variant below must be refused (or 404) and must not sign.
   */
  const variants = (
    missionId: string,
  ): Array<{ method: string; path: string; body?: unknown }> => [
    { method: 'GET', path: '/API/orgs' },
    { method: 'GET', path: '/Api/Orgs' },
    { method: 'GET', path: '/api/ORGS' },
    { method: 'GET', path: '/api/orgs/' },
    { method: 'GET', path: '/api/orgs//' },
    { method: 'GET', path: '//api/orgs' },
    { method: 'GET', path: '/api/%6Frgs' },
    { method: 'GET', path: '/api/orgs%20' },
    { method: 'GET', path: '/api/./orgs' },
    { method: 'GET', path: '/api/agents' },
    { method: 'GET', path: '/API/AGENTS/' },
    { method: 'GET', path: '/api/admin/wallets' },
    { method: 'GET', path: '/API/ADMIN/WALLETS' },
    { method: 'GET', path: '/api/client/wallets' },
    { method: 'GET', path: `/api/orgs/alpha/debug` },
    { method: 'GET', path: `/API/ORGS/alpha/DEBUG` },
    { method: 'PATCH', path: '/API/CONFIG', body: { allowOnChainPublication: 'true' } },
    { method: 'POST', path: '/API/ORGS', body: { orgId: 'bypass', name: 'B' } },
    { method: 'POST', path: '/api/ORGS/alpha/archive', body: {} },
    {
      method: 'POST',
      path: `/API/MISSIONS/${missionId}/CLOSE`,
      body: { operationId: randomUUID() },
    },
    {
      method: 'POST',
      path: `/api/MISSIONS/${missionId}/close/`,
      body: { operationId: randomUUID() },
    },
    {
      method: 'POST',
      path: `/api/missions/${missionId}/CLOSE`,
      body: { operationId: randomUUID() },
    },
    {
      method: 'POST',
      path: `/API/missions/${missionId}/pay`,
      body: { operationId: randomUUID(), recipient: RECIPIENT, amount: '1000000' },
    },
    {
      method: 'POST',
      path: `/api/missions/${missionId}/PAY/`,
      body: { operationId: randomUUID(), recipient: RECIPIENT, amount: '1000000' },
    },
    {
      method: 'POST',
      path: `/api/MISSIONS/ROOT`,
      body: {
        operationId: randomUUID(),
        name: 'bypass',
        amount: '10000000',
        policy: {
          maxPayment: '1000000',
          recipients: [RECIPIENT],
          expiryMs: Date.now() + 3_600_000,
          mayDelegate: false,
          maxDepth: 0,
        },
      },
    },
    { method: 'POST', path: `/api/missions/${missionId}/token`, body: {} },
    { method: 'POST', path: `/API/MISSIONS/${missionId}/TOKEN/REVOKE`, body: {} },
    {
      method: 'POST',
      path: '/api/admin/test-topups',
      body: { topupId: randomUUID(), orgId: 'alpha', totalLovelace: '1000000' },
    },
    {
      method: 'POST',
      path: '/API/ADMIN/TEST-TOPUPS',
      body: { topupId: randomUUID(), orgId: 'alpha', totalLovelace: '1000000' },
    },
  ];

  it('refuses every variant for an anonymous caller, with no signer reached', async () => {
    const failures: string[] = [];
    for (const v of variants(alphaMissionId)) {
      resetSignerSpies();
      const res = await call(v.method, v.path, v.body !== undefined ? { body: v.body } : {});
      if (res.status < 400) failures.push(`anonymous ${v.method} ${v.path} -> ${res.status} ${res.text}`);
      if (signerCalls() !== 0) {
        failures.push(`anonymous ${v.method} ${v.path} reached a signer ${signerCalls()} time(s)`);
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('refuses every variant for a mission and a legacy agent credential, with no signer reached', async () => {
    const failures: string[] = [];
    // The target is deliberately a mission the credential does NOT own: another mission of the
    // same organization plus one of the other tenant. Self-close by the mission's own token and a
    // close by the legacy agent of the mission assigned to it are legitimate (ADR-003 §2.1) and
    // are covered by T03, so they must never be mixed into the bypass matrix.
    const targetsByRole = {
      mission: [alphaLegacyMissionId, betaMissionId],
      agent: [alphaMissionId, betaMissionId],
    } as const;
    for (const role of ['mission', 'agent'] as const) {
      for (const v of targetsByRole[role].flatMap((id) => variants(id))) {
        resetSignerSpies();
        const res = await call(v.method, v.path, {
          token: tokens[role]!,
          ...(v.body !== undefined ? { body: v.body } : {}),
        });
        if (res.status < 400) failures.push(`${role} ${v.method} ${v.path} -> ${res.status} ${res.text}`);
        if (signerCalls() !== 0) {
          failures.push(`${role} ${v.method} ${v.path} reached a signer ${signerCalls()} time(s)`);
        }
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('denies unknown routes and unknown methods by default', async () => {
    const unknown: Array<{ method: string; path: string }> = [
      { method: 'GET', path: '/api/brand-new-route' },
      { method: 'POST', path: '/api/missions/root/extra' },
      { method: 'DELETE', path: '/api/orgs/alpha' },
      { method: 'PUT', path: `/api/missions/${alphaMissionId}` },
      { method: 'PATCH', path: `/api/missions/${alphaMissionId}/close` },
      { method: 'POST', path: '/api/config' },
      { method: 'GET', path: `/api/missions/${alphaMissionId}/close` },
    ];
    for (const u of unknown) {
      resetSignerSpies();
      const anon = await call(u.method, u.path);
      expect(anon.status, `anonymous ${u.method} ${u.path}: ${anon.text}`).toBe(401);
      for (const role of ['client', 'mission', 'agent'] as const) {
        const res = await call(u.method, u.path, { token: tokens[role]! });
        expect(res.status, `${role} ${u.method} ${u.path}: ${res.text}`).toBe(403);
      }
      expect(signerCalls()).toBe(0);
    }
  });

  it('keeps the public endpoints public and anonymous-read-only', async () => {
    expect((await call('GET', '/api/health')).status).toBe(200);
    expect((await call('GET', '/api/manifest')).status).toBe(200);
    // ...but an anonymous caller gets nothing else, not even a read.
    expect((await call('GET', '/api/missions')).status).toBe(401);
    expect((await call('GET', '/api/orgs')).status).toBe(401);
    expect((await call('GET', '/api/auth/whoami')).status).toBe(401);
  });
});

describe('T01 — AL-01: a missing admin token never turns an anonymous caller into an admin', () => {
  /**
   * The legacy open local-dev mode (no `API_AUTH_TOKEN` ⇒ admin) only exists on a simulated local
   * network. On a real network a missing admin token must fail closed, so a misconfigured deploy
   * cannot hand write/admin authority to anonymous traffic.
   */
  it('fails closed on a real network when API_AUTH_TOKEN is not configured', async () => {
    const realChain = new InMemoryChainProvider({ network: 'preprod', initialTimeMs: Date.now() });
    const realRegistry = new LocalKeyRegistry();
    registerTestActorFixtures(realRegistry);
    const realStore = new SqliteMissionStore(':memory:');
    const app = createApp({
      network: 'preprod',
      mode: 'memory',
      chain: realChain,
      store: realStore,
      registry: realRegistry,
      // No authToken on purpose.
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const signerProbes = [
      vi.spyOn(realRegistry, 'getActor'),
      vi.spyOn(realRegistry, 'getActorByKeyHash'),
      vi.spyOn(realRegistry, 'findFirstByRole'),
      vi.spyOn(realRegistry, 'listActors'),
      vi.spyOn(realChain, 'submit'),
    ];
    try {
      const probes: Array<{ method: string; path: string; body?: unknown }> = [
        { method: 'GET', path: '/api/orgs' },
        { method: 'GET', path: '/api/missions' },
        { method: 'GET', path: '/api/client/wallets' },
        { method: 'GET', path: '/api/admin/wallets' },
        { method: 'GET', path: '/api/agents' },
        { method: 'POST', path: '/api/orgs', body: { orgId: 'anon', name: 'Anon' } },
        { method: 'PATCH', path: '/api/config', body: { allowOnChainPublication: 'true' } },
        { method: 'POST', path: '/API/ORGS', body: { orgId: 'anon2', name: 'Anon2' } },
        {
          method: 'POST',
          path: '/api/admin/test-topups',
          body: { topupId: randomUUID(), orgId: 'anon', totalLovelace: '1000000' },
        },
        {
          method: 'POST',
          path: '/api/missions/root',
          body: {
            operationId: randomUUID(),
            amount: '10000000',
            policy: {
              maxPayment: '1000000',
              recipients: [RECIPIENT],
              expiryMs: Date.now() + 3_600_000,
              mayDelegate: false,
              maxDepth: 0,
            },
          },
        },
      ];
      for (const probe of probes) {
        const res = await fetch(`${url}${probe.path}`, {
          method: probe.method,
          ...(probe.body !== undefined
            ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(probe.body) }
            : {}),
        });
        expect(res.status, `${probe.method} ${probe.path}`).toBe(401);
      }
      // Service metadata stays readable, and nothing ever reached a signer.
      expect((await fetch(`${url}/api/health`)).status).toBe(200);
      expect(signerProbes.reduce((acc, spy) => acc + spy.mock.calls.length, 0)).toBe(0);
      expect(realStore.listOrganizations({ includeArchived: true })).toEqual([]);
    } finally {
      for (const spy of signerProbes) spy.mockRestore();
      await new Promise<void>((r) => server.close(() => r()));
      realStore.close();
    }
  });
});

describe('T02 — organization isolation (AL-05)', () => {
  it('pins every private route to the authenticated organization', async () => {
    const whoami = await call('GET', '/api/auth/whoami', { token: tokens.client! });
    expect(whoami.json.data).toMatchObject({ kind: 'client', orgId: 'alpha' });

    const orgs = await call('GET', '/api/orgs', { token: tokens.client! });
    expect(orgs.json.data.map((o: { orgId: string }) => o.orgId)).toEqual(['alpha']);

    const wallets = await call('GET', '/api/client/wallets', { token: tokens.client! });
    expect(wallets.status, wallets.text).toBe(200);
    expect(wallets.json.data.orgId).toBe('alpha');
  });

  it('refuses a foreign organization in the query or in the header', async () => {
    for (const probe of [
      { path: '/api/client/wallets?orgId=beta', headers: {} },
      { path: '/api/operations?orgId=beta', headers: {} },
      { path: '/api/missions?orgId=beta', headers: {} },
      { path: '/api/client/wallets', headers: { 'x-org-id': 'beta' } },
      { path: '/api/operations', headers: { 'x-org-id': 'beta' } },
      { path: '/api/orgs/beta/debug', headers: {} },
    ]) {
      const res = await call('GET', probe.path, { token: tokens.client!, headers: probe.headers });
      expect(res.status, `${probe.path} ${JSON.stringify(probe.headers)}: ${res.text}`).toBe(403);
    }
  });

  it('refuses a repeated or contradictory orgId instead of picking one', async () => {
    const duplicate = await call('GET', '/api/operations?orgId=alpha&orgId=alpha', {
      token: tokens.client!,
    });
    expect(duplicate.status, duplicate.text).toBe(400);
    expect(duplicate.json.error?.code).toBe('VALIDATION_ERROR');

    const conflicting = await call('GET', '/api/operations?orgId=alpha&orgId=beta', {
      token: tokens.client!,
    });
    expect(conflicting.status, conflicting.text).toBe(400);

    const headerConflict = await call('GET', '/api/operations?orgId=alpha', {
      token: tokens.client!,
      headers: { 'x-org-id': 'beta' },
    });
    expect(headerConflict.status, headerConflict.text).toBe(400);

    // Same value in both places is coherent, not ambiguous.
    const coherent = await call('GET', '/api/operations?orgId=alpha', {
      token: tokens.client!,
      headers: { 'x-org-id': 'alpha' },
    });
    expect(coherent.status, coherent.text).toBe(200);
  });

  it('filters listings by the authenticated organization even with a missing or invalid query', async () => {
    const probes = [
      '/api/operations',
      '/api/operations?orgId=',
      '/api/operations?orgId[]=beta',
      '/api/operations?orgid=beta',
      '/api/operations?missionId=',
    ];
    for (const path of probes) {
      const res = await call('GET', path, { token: tokens.client! });
      expect(res.status, `${path}: ${res.text}`).toBe(200);
      const ops = res.json.data as Array<{ orgId?: string }>;
      expect(ops.length, path).toBeGreaterThan(0);
      for (const op of ops) {
        expect(op.orgId, `${path} leaked operation of ${op.orgId}`).toBe('alpha');
      }
    }

    // The header-only form used to leave the handler without a filter: it must not.
    const viaHeader = await call('GET', '/api/operations', {
      token: tokens.client!,
      headers: { 'x-org-id': 'alpha' },
    });
    expect(viaHeader.status).toBe(200);
    for (const op of viaHeader.json.data as Array<{ orgId?: string }>) {
      expect(op.orgId).toBe('alpha');
    }

    const missions = await call('GET', '/api/missions', { token: tokens.client! });
    const ids = (missions.json.data.missions as Array<{ id: string }>).map((m) => m.id);
    expect(ids).toContain(alphaMissionId);
    expect(ids).not.toContain(betaMissionId);
  });

  it('never lets one tenant read or write the other tenant resources', async () => {
    const crossReads = [
      { token: tokens.client!, path: `/api/missions/${betaMissionId}` },
      { token: tokens.mission!, path: `/api/missions/${betaMissionId}` },
      { token: tokens.agent!, path: `/api/missions/${betaMissionId}` },
      { token: betaClientToken, path: `/api/missions/${alphaMissionId}` },
      { token: betaClientToken, path: '/api/orgs/alpha/debug' },
    ];
    for (const probe of crossReads) {
      resetSignerSpies();
      const res = await call('GET', probe.path, { token: probe.token });
      expect(res.status, `${probe.path}: ${res.text}`).toBe(403);
      expect(signerCalls()).toBe(0);
    }

    const crossWrites = [
      {
        token: tokens.client!,
        path: `/api/missions/${betaMissionId}/pay`,
        body: { operationId: randomUUID(), recipient: RECIPIENT, amount: '1000000' },
      },
      {
        token: tokens.mission!,
        path: `/api/missions/${betaMissionId}/close`,
        body: { operationId: randomUUID() },
      },
      {
        token: betaClientToken,
        path: `/api/missions/${alphaMissionId}/close`,
        body: { operationId: randomUUID() },
      },
      {
        token: betaClientToken,
        path: `/api/missions/${alphaMissionId}/token`,
        body: {},
      },
      {
        token: betaClientToken,
        path: '/api/orgs/alpha/agents',
        body: { agentId: 'intruder' },
      },
    ];
    for (const probe of crossWrites) {
      resetSignerSpies();
      const res = await call('POST', probe.path, { token: probe.token, body: probe.body });
      expect(res.status, `${probe.path}: ${res.text}`).toBe(403);
      expect(signerCalls(), `${probe.path} reached a signer`).toBe(0);
    }

    // Beta still sees its own data: isolation is mutual, not an outage.
    const betaOps = await call('GET', '/api/operations', { token: betaClientToken });
    expect(betaOps.status).toBe(200);
    for (const op of betaOps.json.data as Array<{ orgId?: string }>) {
      expect(op.orgId).toBe('beta');
    }
  });
});

describe('T03 — close policy (ADR-003 §4): adversarial cases', () => {
  it('refuses a TOKEN_MISSION closing another mission of its own organization', async () => {
    resetSignerSpies();
    const res = await call('POST', `/api/missions/${alphaLegacyMissionId}/close`, {
      token: tokens.mission!,
      body: { operationId: randomUUID() },
    });
    expect(res.status, res.text).toBe(403);
    expect(signerCalls()).toBe(0);
  });

  it('refuses a TOKEN_MISSION closing its parent mission', async () => {
    resetSignerSpies();
    const res = await call('POST', `/api/missions/${alphaMissionId}/close`, {
      token: alphaChildToken,
      body: { operationId: randomUUID() },
    });
    expect(res.status, res.text).toBe(403);
    expect(signerCalls()).toBe(0);
  });

  it('refuses a TOKEN_MISSION closing one of its own child missions', async () => {
    resetSignerSpies();
    const res = await call('POST', `/api/missions/${alphaChildId}/close`, {
      token: tokens.mission!,
      body: { operationId: randomUUID() },
    });
    expect(res.status, res.text).toBe(403);
    expect(signerCalls()).toBe(0);
  });

  it('refuses a TOKEN_MISSION closing a mission of another organization', async () => {
    resetSignerSpies();
    const res = await call('POST', `/api/missions/${betaMissionId}/close`, {
      token: tokens.mission!,
      body: { operationId: randomUUID() },
    });
    expect(res.status, res.text).toBe(403);
    expect(signerCalls()).toBe(0);
  });

  it('refuses a legacy agent credential and an anonymous caller closing anything', async () => {
    for (const target of [alphaMissionId, alphaChildId, alphaLegacyMissionId]) {
      resetSignerSpies();
      const anon = await call('POST', `/api/missions/${target}/close`, {
        body: { operationId: randomUUID() },
      });
      expect(anon.status, anon.text).toBe(401);
      expect(signerCalls()).toBe(0);
    }
    // The legacy agent is only assigned to `alphaLegacyMissionId`; the others are out of scope.
    for (const target of [alphaMissionId, alphaChildId]) {
      resetSignerSpies();
      const res = await call('POST', `/api/missions/${target}/close`, {
        token: tokens.agent!,
        body: { operationId: randomUUID() },
      });
      expect(res.status, res.text).toBe(403);
      expect(signerCalls()).toBe(0);
    }
  });

  it('refuses any attempt to influence where the remainder goes (ADR-003 §2.3)', async () => {
    // The close schema is strict: an extra destination field is rejected outright...
    for (const extra of [
      { ownerAddress: RECIPIENT },
      { recipient: RECIPIENT },
      { ownerReturnAddress: RECIPIENT },
    ]) {
      resetSignerSpies();
      const res = await call('POST', `/api/missions/${alphaMissionId}/close`, {
        token: tokens.mission!,
        body: { operationId: randomUUID(), ...extra },
      });
      expect(res.status, JSON.stringify(extra) + res.text).toBe(400);
      expect(res.json.error?.code).toBe('VALIDATION_ERROR');
      expect(signerCalls()).toBe(0);
    }

    // ...and the fee-payer mode that would spend the client Treasury is client/admin-only.
    resetSignerSpies();
    const sovereign = await call('POST', `/api/missions/${alphaMissionId}/close`, {
      token: tokens.mission!,
      body: { operationId: randomUUID(), mode: 'sovereign' },
    });
    expect(sovereign.status, sovereign.text).toBe(403);
    expect(signerCalls()).toBe(0);
  });
});

describe('T04 — a denied close leaves the mission credential fully able to pay and delegate', () => {
  it('keeps pay working after every refused close', async () => {
    const pay = await call('POST', `/api/missions/${alphaMissionId}/pay`, {
      token: tokens.mission!,
      body: { operationId: randomUUID(), recipient: RECIPIENT, amount: '2000000' },
    });
    expect(pay.status, pay.text).toBe(200);
    expect(pay.json.data.paymentState).toBe('CONFIRMED');
  });

  it('keeps delegate working after every refused close', async () => {
    const delegate = await call('POST', `/api/missions/${alphaMissionId}/delegate`, {
      token: tokens.mission!,
      body: {
        operationId: randomUUID(),
        children: [
          {
            name: 'Alpha child 2',
            amount: '5000000',
            policy: {
              maxPayment: '2000000',
              recipients: [RECIPIENT],
              expiryMs: Date.now() + 1_800_000,
              mayDelegate: false,
            },
          },
        ],
      },
    });
    expect(delegate.status, delegate.text).toBe(200);
    expect(delegate.json.data.childMissions[0].missionToken).toMatch(/^al_msn_/);
  });
});

describe('T03 — close policy (ADR-003 §2.1-§2.4): authorized closes', () => {
  it('lets the mission close itself and cascades to its children (§2.1-§2.2)', async () => {
    const selfClose = await call('POST', `/api/missions/${alphaMissionId}/close`, {
      token: tokens.mission!,
      body: { operationId: randomUUID() },
    });
    expect(selfClose.status, selfClose.text).toBe(200);
    expect(selfClose.json.data.paymentState).toBe('CONFIRMED');
    expect(selfClose.json.data.result?.cascade?.completedNodes).toBeGreaterThanOrEqual(2);

    const child = await call('GET', `/api/missions/${alphaChildId}`, { token: tokens.client! });
    expect(child.status, child.text).toBe(200);
    expect(child.json.data.status).toBe('CLOSED');
    expect(child.json.data.reserved).toBe('0');
    expect(child.json.data.utxo).toBeNull();
  });

  it('revokes both the closed mission credential and its cascaded child credential (§2.4)', async () => {
    resetSignerSpies();
    const read = await call('GET', `/api/missions/${alphaMissionId}`, { token: tokens.mission! });
    expect(read.status, read.text).toBe(401);
    const pay = await call('POST', `/api/missions/${alphaMissionId}/pay`, {
      token: tokens.mission!,
      body: { operationId: randomUUID(), recipient: RECIPIENT, amount: '1000000' },
    });
    expect(pay.status, pay.text).toBe(401);

    const childRead = await call('GET', `/api/missions/${alphaChildId}`, { token: alphaChildToken });
    expect(childRead.status, childRead.text).toBe(401);
    const childPay = await call('POST', `/api/missions/${alphaChildId}/pay`, {
      token: alphaChildToken,
      body: { operationId: randomUUID(), recipient: RECIPIENT, amount: '1000000' },
    });
    expect(childPay.status, childPay.text).toBe(401);
    expect(signerCalls()).toBe(0);
  });

  it('lets an intermediate branch self-close (B -> D) while leaving parent A, sibling C, and other roots active', async () => {
    const rootA = await createRoot(tokens.client!, 'T03 Branch Root A');
    const delA = await call('POST', `/api/missions/${rootA.missionId}/delegate`, {
      token: rootA.missionToken,
      body: {
        operationId: randomUUID(),
        children: [
          {
            name: 'B',
            amount: '15000000',
            policy: {
              maxPayment: '5000000',
              recipients: [RECIPIENT],
              expiryMs: Date.now() + 3_600_000,
              mayDelegate: true,
            },
          },
          {
            name: 'C',
            amount: '10000000',
            policy: {
              maxPayment: '5000000',
              recipients: [RECIPIENT],
              expiryMs: Date.now() + 3_600_000,
              mayDelegate: false,
            },
          },
        ],
      },
    });
    expect(delA.status, delA.text).toBe(200);
    const childBId = delA.json.data.childMissions[0].missionId as string;
    const childBToken = delA.json.data.childMissions[0].missionToken as string;
    const childCId = delA.json.data.childMissions[1].missionId as string;
    const childCToken = delA.json.data.childMissions[1].missionToken as string;

    const delB = await call('POST', `/api/missions/${childBId}/delegate`, {
      token: childBToken,
      body: {
        operationId: randomUUID(),
        children: [
          {
            name: 'D',
            amount: '6000000',
            policy: {
              maxPayment: '2000000',
              recipients: [RECIPIENT],
              expiryMs: Date.now() + 1_800_000,
              mayDelegate: false,
            },
          },
        ],
      },
    });
    expect(delB.status, delB.text).toBe(200);
    const grandchildDId = delB.json.data.childMissions[0].missionId as string;
    const grandchildDToken = delB.json.data.childMissions[0].missionToken as string;

    // B still cannot directly target A, C, D, or Beta's mission.
    resetSignerSpies();
    for (const forbidden of [rootA.missionId, childCId, grandchildDId, betaMissionId]) {
      const denied = await call('POST', `/api/missions/${forbidden}/close`, {
        token: childBToken,
        body: { operationId: randomUUID() },
      });
      expect(denied.status).toBe(403);
    }
    expect(signerCalls()).toBe(0);

    // B self-closes: D and B close bottom-up; A, C, and Beta remain ACTIVE and operational.
    const closeB = await call('POST', `/api/missions/${childBId}/close`, {
      token: childBToken,
      body: { operationId: randomUUID() },
    });
    expect(closeB.status, closeB.text).toBe(200);
    expect(closeB.json.data.paymentState).toBe('CONFIRMED');
    expect(closeB.json.data.result?.cascade).toMatchObject({
      totalNodes: 2,
      completedNodes: 2,
      pendingNodes: 0,
    });

    const [aAfter, bAfter, cAfter, dAfter, betaAfter] = await Promise.all([
      call('GET', `/api/missions/${rootA.missionId}`, { token: tokens.client! }),
      call('GET', `/api/missions/${childBId}`, { token: tokens.client! }),
      call('GET', `/api/missions/${childCId}`, { token: tokens.client! }),
      call('GET', `/api/missions/${grandchildDId}`, { token: tokens.client! }),
      call('GET', `/api/missions/${betaMissionId}`, { token: betaClientToken }),
    ]);
    expect(bAfter.json.data.status).toBe('CLOSED');
    expect(dAfter.json.data.status).toBe('CLOSED');
    expect(aAfter.json.data.status).toBe('ACTIVE');
    expect(cAfter.json.data.status).toBe('ACTIVE');
    expect(betaAfter.json.data.status).toBe('ACTIVE');

    // D and B tokens are revoked; C can still pay.
    expect((await call('GET', `/api/missions/${childBId}`, { token: childBToken })).status).toBe(401);
    expect((await call('GET', `/api/missions/${grandchildDId}`, { token: grandchildDToken })).status).toBe(401);
    const payC = await call('POST', `/api/missions/${childCId}/pay`, {
      token: childCToken,
      body: { operationId: randomUUID(), recipient: RECIPIENT, amount: '2000000' },
    });
    expect(payC.status, payC.text).toBe(200);
    expect(payC.json.data.paymentState).toBe('CONFIRMED');

    // Closing A now closes remaining C and A.
    const closeA = await call('POST', `/api/missions/${rootA.missionId}/close`, {
      token: tokens.client!,
      body: { operationId: randomUUID() },
    });
    expect(closeA.status, closeA.text).toBe(200);
    expect(closeA.json.data.result?.cascade).toMatchObject({
      totalNodes: 2,
      completedNodes: 2,
      pendingNodes: 0,
    });
  });

  it('lets the owning client close one of its missions', async () => {
    const fresh = await createRoot(tokens.client!, 'Client closeable mission');
    const res = await call('POST', `/api/missions/${fresh.missionId}/close`, {
      token: tokens.client!,
      body: { operationId: randomUUID() },
    });
    expect(res.status, res.text).toBe(200);
    expect(res.json.data.paymentState).toBe('CONFIRMED');
  });

  it('lets an authenticated admin close a mission', async () => {
    const res = await call('POST', `/api/missions/${alphaLegacyMissionId}/close`, {
      token: ADMIN_TOKEN,
      body: { operationId: randomUUID() },
    });
    expect(res.status, res.text).toBe(200);
    expect(res.json.data.paymentState).toBe('CONFIRMED');
  });
});
