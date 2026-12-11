/**
 * C04 — Standalone Express REST API Server Entrypoint.
 * Listens on 127.0.0.1:3001 by default.
 */

import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const __dirname = dirname(fileURLToPath(import.meta.url));
dotenv.config();
const rootEnvPath = resolve(__dirname, '../../../.env');
if (existsSync(rootEnvPath)) {
  dotenv.config({ path: rootEnvPath });
}
import {
  DEFAULT_POLICY_ID,
  DEFAULT_SCRIPT_ADDRESS,
  HdSponsorManager,
  InMemoryChainProvider,
  LocalKeyRegistry,
  TEST_DISTRIBUTOR,
  CustodialKeyring,
  createChainProvider,
  encodeMissionDatum,
  loadBlueprint,
  registerTestActorFixtures,
  type ChainMode,
} from '../chain/index.js';
import { TEST_ACTORS } from '../cli/fixtures.js';
import type { ChainPort, Network } from '../shared/index.js';
import { SqliteMissionStore } from '../storage/index.js';
import { createApp } from './app.js';

const ORG_B_TREASURY_ADDRESS =
  'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000023';
const ORG_B_OWNER_PKH = createHash('sha256')
  .update('agent-leash:org-b-owner:v1')
  .digest('hex')
  .slice(0, 56);
const DEFAULT_SPONSOR_ROOT_REF = 'default-sponsor-root';

function resolveChainMode(raw: string | undefined): ChainMode {
  if (raw === 'preprod' || raw === 'devnet' || raw === 'memory') {
    return raw;
  }
  return 'memory';
}

function resolveNetwork(mode: ChainMode, raw: string | undefined): Network {
  if (raw === 'preprod' || raw === 'devnet') {
    return raw;
  }
  return mode === 'preprod' ? 'preprod' : 'devnet';
}

async function seedMultiOrgActors(
  chain: InMemoryChainProvider | null,
  store: SqliteMissionStore,
  registry: LocalKeyRegistry,
  sponsorManager: HdSponsorManager,
  network: Network,
): Promise<void> {
  // Register org-b owner in local registry for demo/devnet signing
  registry.registerActor({
    actorId: 'O_B',
    role: 'owner',
    keyHash: ORG_B_OWNER_PKH,
    address: ORG_B_TREASURY_ADDRESS,
    keyTag: 'devnet-fixture-O_B',
  });

  // Link org-a and org-b client Treasury wallets in SQLite
  await store.ensureOrganization('org-a', 'Organization A');
  await store.linkClientTreasury({
    orgId: 'org-a',
    network,
    ownerPkh: TEST_ACTORS.O.keyHash,
    returnAddress: TEST_ACTORS.O.address,
  });

  await store.ensureOrganization('org-b', 'Organization B');
  await store.linkClientTreasury({
    orgId: 'org-b',
    network,
    ownerPkh: ORG_B_OWNER_PKH,
    returnAddress: ORG_B_TREASURY_ADDRESS,
  });

  const deriveFn = (accountIndex: number) => {
    const acc = sponsorManager.derivePublicAccount(
      network,
      DEFAULT_SPONSOR_ROOT_REF,
      accountIndex,
    );
    return {
      sponsorAddress: acc.address,
      sponsorPkh: acc.keyHash,
      derivationPath: acc.derivationPath,
    };
  };

  // Ensure HD Sponsor account 1 (org-a) and account 2 (org-b)
  const sponsorA = await store.ensureSponsorWallet({
    orgId: 'org-a',
    network,
    rootRef: DEFAULT_SPONSOR_ROOT_REF,
    deriveFn,
  });
  sponsorManager.derivePublicAccount(
    network,
    sponsorA.rootRef,
    sponsorA.accountIndex,
  );
  registry.registerActor({
    actorId: `sponsor:org-a:${sponsorA.accountIndex}`,
    role: 'sponsor',
    keyHash: sponsorA.sponsorPkh,
    address: sponsorA.sponsorAddress,
    keyTag: `hd-sponsor-${sponsorA.rootRef}-${sponsorA.accountIndex}`,
  });

  const sponsorB = await store.ensureSponsorWallet({
    orgId: 'org-b',
    network,
    rootRef: DEFAULT_SPONSOR_ROOT_REF,
    deriveFn,
  });
  sponsorManager.derivePublicAccount(
    network,
    sponsorB.rootRef,
    sponsorB.accountIndex,
  );
  registry.registerActor({
    actorId: `sponsor:org-b:${sponsorB.accountIndex}`,
    role: 'sponsor',
    keyHash: sponsorB.sponsorPkh,
    address: sponsorB.sponsorAddress,
    keyTag: `hd-sponsor-${sponsorB.rootRef}-${sponsorB.accountIndex}`,
  });

  if (!chain) {
    return;
  }

  // Seed TEST_DISTRIBUTOR with 2000 tADA across 4 UTxOs (500 tADA each)
  for (let i = 0; i < 4; i += 1) {
    chain.seedAddressUtxo(TEST_DISTRIBUTOR.address, '500000000');
  }

  // Seed org-a Treasury (TEST_ACTORS.O) with 500 tADA (2 x 250 tADA)
  chain.seedAddressUtxo(TEST_ACTORS.O.address, '250000000');
  chain.seedAddressUtxo(TEST_ACTORS.O.address, '250000000');

  // Seed org-a HD Sponsor account 1 with 5 UTxOs of 10 tADA = 50 tADA
  for (let i = 0; i < 5; i += 1) {
    chain.seedAddressUtxo(sponsorA.sponsorAddress, '10000000');
  }

  // Seed org-b Treasury with 200 tADA
  chain.seedAddressUtxo(ORG_B_TREASURY_ADDRESS, '200000000');

  // Seed org-b HD Sponsor account 2 with 20 tADA (2 x 10 tADA)
  chain.seedAddressUtxo(sponsorB.sponsorAddress, '10000000');
  chain.seedAddressUtxo(sponsorB.sponsorAddress, '10000000');

  // Rehydrate any ACTIVE mission UTxOs persisted in SQLite into InMemoryChainProvider
  const blueprint = loadBlueprint();
  const policyId = blueprint.policyId ?? DEFAULT_POLICY_ID;
  const activeMissions = await store.listMissions({ status: 'ACTIVE' });
  for (const m of activeMissions) {
    if (!m.utxo) continue;
    const inlineDatumCbor = encodeMissionDatum({
      version: 1,
      missionId: m.id,
      rootId: m.rootId,
      parentId: m.parentId,
      ownerPkh: m.ownerPkh,
      ownerReturnAddress: m.ownerReturnAddress,
      sponsorAddress: m.sponsorAddress,
      agentPkh: m.agentPkh,
      depth: m.depth,
      policy: m.policy,
      asset: m.asset,
    });
    const existing = await chain.getUtxo(m.utxo);
    if (!existing) {
      chain.seedAddressUtxo(
        DEFAULT_SCRIPT_ADDRESS,
        m.reserved,
        { [`${policyId}${m.id}`]: '1' },
        m.utxo,
        inlineDatumCbor,
      );
    }
    const sponsorUtxos = await chain.listAddressUtxos(m.sponsorAddress);
    if (sponsorUtxos.length === 0) {
      for (let i = 0; i < 3; i += 1) {
        chain.seedAddressUtxo(m.sponsorAddress, '10000000');
      }
    }
  }
}

export async function startServer(): Promise<void> {
  const mode = resolveChainMode(process.env.CHAIN_MODE);
  const network = resolveNetwork(mode, process.env.NETWORK);
  const host = process.env.HOST?.trim() || '127.0.0.1';
  const port = Number.parseInt(process.env.PORT ?? '3001', 10);
  const dbPath = process.env.DB_PATH?.trim() || ':memory:';
  let authToken = process.env.API_AUTH_TOKEN?.trim() || undefined;

  // ADR-001 D4: on a real network the API signs with custodial keys, so it never runs open.
  // Without API_AUTH_TOKEN an admin token is generated once into data/private/<network>/ (gitignored)
  // and the operator pastes it in the dashboard. The token itself is never logged.
  if (mode === 'preprod' && !authToken) {
    const tokenFile = resolve(__dirname, '../../../data/private', network, 'admin-api-token');
    if (!existsSync(tokenFile)) {
      mkdirSync(dirname(tokenFile), { recursive: true });
      writeFileSync(tokenFile, `al_adm_${randomBytes(24).toString('hex')}\n`, { mode: 0o600 });
    }
    chmodSync(tokenFile, 0o600);
    authToken = readFileSync(tokenFile, 'utf8').trim();
    console.log(`[agent-leash-api] admin auth required; token file: ${tokenFile}`);
  }

  const registry = new LocalKeyRegistry();
  registerTestActorFixtures(registry);
  const sponsorManager = new HdSponsorManager({ defaultNetwork: network });

  let chain: ChainPort;
  let memChain: InMemoryChainProvider | null = null;
  if (mode === 'preprod') {
    chain = createChainProvider('preprod', process.env);
  } else {
    memChain = new InMemoryChainProvider({
      network,
      initialTimeMs: Date.now(),
    });
    chain = memChain;
  }

  const store = new SqliteMissionStore(dbPath);
  let keyring: CustodialKeyring | undefined;
  if (mode === 'preprod') {
    // Real custodial keys (ADR-001 D3). CRUCIAL PENDING: roots live in SQLite → KMS/HSM.
    keyring = await CustodialKeyring.create(store, network);
    const distributor = keyring.distributor();
    store.upsertHouseWallet({
      network,
      walletId: 'distributor',
      role: 'distributor',
      rootRef: distributor.rootRef,
      accountIndex: distributor.accountIndex,
      addressKind: 'enterprise',
      derivationPath: distributor.derivationPath,
      address: distributor.address,
      keyHash: distributor.keyHash,
      description: 'Stock de tADA de Agent-Leash para recargas de clientes',
    });
    console.log(
      `[agent-leash-api] custodial keyring ready; distributor ${keyring.distributor().address}`,
    );
  } else {
    // Simulated demo organizations only make sense on the in-memory chain.
    await seedMultiOrgActors(memChain, store, registry, sponsorManager, network);
  }

  const app = createApp({
    network,
    mode,
    chain,
    store,
    registry,
    authToken,
    sponsorManager,
    distributorAddress: TEST_DISTRIBUTOR.address,
    defaultOrgId: 'org-a',
    publicApiUrl: process.env.PUBLIC_API_URL?.trim() || `http://${host}:${port}/api`,
    mcpEntryPath: resolve(process.cwd(), 'dist', 'mcp', 'index.js'),
    ...(keyring ? { keyring } : {}),
  });

  const server = app.listen(port, host, () => {
    console.log(
      `[agent-leash-api] listening on http://${host}:${port} (mode=${mode}, network=${network}, db=${dbPath})`,
    );
  });

  const shutdown = () => {
    server.close(() => {
      store.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const isMain =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('server.ts') || process.argv[1].endsWith('server.js'));

if (isMain) {
  void startServer();
}
