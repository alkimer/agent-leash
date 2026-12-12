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
  resolveChainMode as resolveCanonicalChainMode,
  encodeMissionDatum,
  loadBlueprint,
  registerTestActorFixtures,
  type ChainMode,
} from '../chain/index.js';
import { TEST_ACTORS } from '../cli/fixtures.js';
import { ErrorCodes, errCode, ok } from '../shared/errors.js';
import type { ChainPort, Network, Result } from '../shared/index.js';
import {
  SqliteMissionStore,
  loadKeyRootCipher,
  resolveCustodyStorage,
  type CustodyStorageDecision,
  type KeyRootCipher,
} from '../storage/index.js';
import { createApp } from './app.js';
import type { CascadeCoordinator } from './cascade-coordinator.js';

const ORG_B_TREASURY_ADDRESS =
  'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000023';
const ORG_B_OWNER_PKH = createHash('sha256')
  .update('agent-leash:org-b-owner:v1')
  .digest('hex')
  .slice(0, 56);
const DEFAULT_SPONSOR_ROOT_REF = 'default-sponsor-root';

/**
 * Brief decision 4: three unambiguous labels (`memory`, `yaci`, `preprod`). The validation itself
 * lives in `chain/codec.ts` (`resolveChainMode`), which fails closed on an unknown or forbidden
 * value instead of silently falling back to `memory`. Here it is only normalized back to the
 * legacy `devnet` spelling that the in-memory wiring of this entrypoint uses.
 */
export type StartupChainMode = Exclude<ChainMode, 'yaci'>;

export function resolveStartupChainMode(raw: string | undefined): Result<StartupChainMode> {
  const canonical = resolveCanonicalChainMode(raw);
  if (!canonical.ok) return canonical;
  return ok(canonical.data === 'yaci' ? 'devnet' : canonical.data);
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

export interface StartupStorageEnv {
  CHAIN_MODE?: string | undefined;
  NETWORK?: string | undefined;
  DB_PATH?: string | undefined;
  KEY_ROOT_SECRET_FILE?: string | undefined;
  KEY_ROOT_SECRET?: string | undefined;
}

export interface StartupStorageConfig extends CustodyStorageDecision {
  mode: StartupChainMode;
  network: Network;
  /** Null only outside preprod: there, missing key material fails closed (AL-03). */
  keyRootCipher: KeyRootCipher | null;
}

/**
 * AL-31 / AL-03 — resolve, in one place and **before** anything is initialised:
 *   1. the chain mode (unknown value fails closed, brief decision 4);
 *   2. the persistent database path (same resolution as the CLIs, independent of cwd);
 *   3. whether this is an initial provisioning or an existing installation being reopened;
 *   4. the key material that decrypts the custody roots.
 *
 * On a real network an absent, empty, ephemeral or inaccessible `DB_PATH`, or missing key
 * material, is an error: the server must neither initialise the keyring nor start listening.
 * Nothing here opens the database for writing, generates a root or logs a secret.
 */
export function resolveStartupStorage(
  env: StartupStorageEnv = process.env as StartupStorageEnv,
): Result<StartupStorageConfig> {
  const mode = resolveStartupChainMode(env.CHAIN_MODE);
  if (!mode.ok) return mode;
  const network = resolveNetwork(mode.data, env.NETWORK);
  if (env.NETWORK?.trim() && env.NETWORK !== (mode.data === 'preprod' ? 'preprod' : 'devnet')) {
    return errCode(ErrorCodes.VALIDATION_ERROR, 'NETWORK must agree with CHAIN_MODE');
  }

  const storage = resolveCustodyStorage({
    mode: mode.data,
    network,
    rawDbPath: env.DB_PATH,
  });
  if (!storage.ok) return storage;

  const cipher = loadKeyRootCipher(env);
  if (!cipher.ok) return cipher;

  if (mode.data === 'preprod' && cipher.data === null) {
    return errCode(
      ErrorCodes.KEY_ROOT_SECRET_MISSING,
      `CHAIN_MODE=preprod requires the custody roots to be encrypted at rest with a key outside ` +
        `the database (AL-03). Set KEY_ROOT_SECRET_FILE to a 0600 file (umask 077; ` +
        `openssl rand -hex 32 > <file>) — keep an offline copy of it, without the key the roots ` +
        `cannot be decrypted — or KEY_ROOT_SECRET. Refusing to start with plaintext seeds.`,
    );
  }

  return ok({ ...storage.data, mode: mode.data, network, keyRootCipher: cipher.data });
}

export async function startServer(): Promise<void> {
  const startup = resolveStartupStorage(process.env as StartupStorageEnv);
  if (!startup.ok) {
    // Fail closed: no keyring, no listener, no database side effects.
    throw new Error(`[agent-leash-api] startup refused (${startup.error.code}): ${startup.error.message}`);
  }
  const { mode, network, dbPath, install, allowRootCreation, keyRootCipher } = startup.data;
  const host = process.env.HOST?.trim() || '127.0.0.1';
  const port = Number.parseInt(process.env.PORT ?? '3001', 10);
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

  const store = new SqliteMissionStore(dbPath, {
    ...(keyRootCipher ? { keyRootCipher } : {}),
  });
  if (dbPath !== ':memory:') {
    // AL-03: the database holds custody material; never leave it group/other readable.
    store.enforceSecretPermissions(dbPath);
  }
  // AL-08: a restart must not inherit an eternal lock. Locks whose transaction may still be on
  // chain (SUBMITTED/UNKNOWN) are deliberately kept.
  const reclaimed = store.reclaimLocks();
  if (reclaimed.released.length > 0 || reclaimed.retained.length > 0) {
    console.log(
      `[agent-leash-api] locks reconciled: ${reclaimed.released.length} released, ` +
        `${reclaimed.retained.length} retained (uncertain or leased)`,
    );
  }

  let keyring: CustodialKeyring | undefined;
  if (mode === 'preprod') {
    // AL-03: encrypt any legacy plaintext root in place before deriving anything.
    const migration = store.migrateKeyRootsToEncrypted(network);
    console.log(
      `[agent-leash-api] custody roots: ${migration.alreadyEncrypted} already encrypted, ` +
        `${migration.encrypted} migrated to encrypted-at-rest`,
    );
    // AL-31: an existing installation never generates another set of roots.
    console.log(
      `[agent-leash-api] custody storage: ${install} installation at ${dbPath} ` +
        `(root creation ${allowRootCreation ? 'enabled for initial provisioning' : 'disabled'})`,
    );
    // Real custodial keys (ADR-001 D3). CRUCIAL PENDING: roots live in SQLite → KMS/HSM.
    keyring = await CustodialKeyring.create(store, network, { allowRootCreation });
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

  const coordinator = (app as { cascadeCoordinator?: CascadeCoordinator }).cascadeCoordinator;

  const server = app.listen(port, host, () => {
    console.log(
      `[agent-leash-api] listening on http://${host}:${port} (mode=${mode}, network=${network}, db=${dbPath})`,
    );
    coordinator?.start();
    void coordinator?.tick().catch((err: unknown) => {
      console.error(
        `[agent-leash-api] initial cascade recovery tick failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(() => {
      void Promise.resolve(coordinator?.stop())
        .catch(() => {})
        .finally(() => {
          store.close();
          process.exit(0);
        });
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const isMain =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('server.ts') || process.argv[1].endsWith('server.js'));

if (isMain) {
  void startServer().catch((error: unknown) => {
    // Fail closed with a clear, secret-free message.
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
