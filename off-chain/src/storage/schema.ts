import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type SqliteDatabase = Database.Database;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY,
  root_id TEXT NOT NULL,
  parent_id TEXT,
  name TEXT,
  owner_pkh TEXT NOT NULL,
  owner_return_address TEXT NOT NULL,
  sponsor_address TEXT NOT NULL,
  agent_pkh TEXT NOT NULL,
  agent_id TEXT,
  depth INTEGER NOT NULL,
  policy_json TEXT NOT NULL,
  reserved TEXT NOT NULL,
  min_continuation TEXT NOT NULL,
  spendable TEXT NOT NULL,
  utxo_tx_hash TEXT,
  utxo_output_index INTEGER,
  status TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  as_of_block TEXT
);

CREATE INDEX IF NOT EXISTS idx_missions_root_id ON missions(root_id);
CREATE INDEX IF NOT EXISTS idx_missions_status ON missions(status);
CREATE INDEX IF NOT EXISTS idx_missions_agent_pkh ON missions(agent_pkh);
CREATE INDEX IF NOT EXISTS idx_missions_utxo ON missions(utxo_tx_hash, utxo_output_index);

CREATE TABLE IF NOT EXISTS operations (
  operation_id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  org_id TEXT,
  kind TEXT NOT NULL,
  request_hash TEXT,
  mission_id TEXT,
  child_ids_json TEXT,
  payment_state TEXT NOT NULL,
  service_state TEXT NOT NULL,
  tx_hash TEXT,
  fee TEXT,
  amount TEXT,
  rail TEXT,
  result_json TEXT,
  error_json TEXT,
  prepared_tx_cbor TEXT,
  details_json TEXT,
  publication_requested INTEGER NOT NULL DEFAULT 0,
  publication_state TEXT NOT NULL DEFAULT 'NOT_REQUESTED',
  confirmed_fee_lovelace TEXT,
  metadata_verified_at TEXT,
  published_metadata_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_operations_actor_op ON operations(actor_id, operation_id);
CREATE INDEX IF NOT EXISTS idx_operations_mission_id ON operations(mission_id);
CREATE INDEX IF NOT EXISTS idx_operations_payment_state ON operations(payment_state);
CREATE INDEX IF NOT EXISTS idx_operations_created_at ON operations(created_at);

-- AL-08: leases (expires_at) so a crash/restart cannot leave an eternal lock, and 'kind' so the
-- reclaim pass knows the real scope of each lock ('utxo' | 'sponsor' | 'org').
CREATE TABLE IF NOT EXISTS treasury_consolidations (
  network TEXT NOT NULL,
  org_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  input_count INTEGER NOT NULL,
  total TEXT NOT NULL,
  state TEXT NOT NULL,
  fee TEXT,
  PRIMARY KEY(network,org_id,operation_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS pending_consolidation
  ON treasury_consolidations(network,org_id) WHERE state='UNKNOWN';

CREATE TABLE IF NOT EXISTS utxo_locks (
  lock_key TEXT PRIMARY KEY,
  operation_id TEXT NOT NULL,
  locked_at TEXT NOT NULL,
  expires_at TEXT,
  kind TEXT
);

CREATE INDEX IF NOT EXISTS idx_utxo_locks_operation_id ON utxo_locks(operation_id);

CREATE TABLE IF NOT EXISTS organizations (
  org_id TEXT PRIMARY KEY,
  name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS owner_wallets (
  org_id TEXT NOT NULL REFERENCES organizations(org_id),
  network TEXT NOT NULL,
  owner_pkh TEXT NOT NULL,
  return_address TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (network, org_id)
);

CREATE INDEX IF NOT EXISTS idx_owner_wallets_pkh ON owner_wallets(network, owner_pkh);

CREATE TABLE IF NOT EXISTS sponsor_wallets (
  sponsor_id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT NOT NULL REFERENCES organizations(org_id),
  network TEXT NOT NULL,
  root_ref TEXT NOT NULL,
  account_index INTEGER NOT NULL CHECK (account_index >= 1),
  sponsor_address TEXT NOT NULL,
  sponsor_pkh TEXT NOT NULL,
  derivation_path TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(network, org_id),
  UNIQUE(network, root_ref, account_index)
);

CREATE INDEX IF NOT EXISTS idx_sponsor_wallets_address ON sponsor_wallets(network, sponsor_address);

CREATE TABLE IF NOT EXISTS topups (
  topup_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(org_id),
  network TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  sponsor_address TEXT NOT NULL,
  from_address TEXT,
  amount TEXT NOT NULL,
  state TEXT NOT NULL,
  tx_hash TEXT,
  fee TEXT,
  prepared_tx_cbor TEXT,
  error_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_topups_org_network ON topups(org_id, network, created_at);
CREATE INDEX IF NOT EXISTS idx_topups_state ON topups(state);

CREATE TABLE IF NOT EXISTS fee_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT NOT NULL REFERENCES organizations(org_id),
  network TEXT NOT NULL,
  tx_hash TEXT NOT NULL,
  cost_type TEXT NOT NULL,
  amount TEXT NOT NULL,
  operation_id TEXT,
  mission_id TEXT,
  sponsor_address TEXT,
  recorded_at TEXT NOT NULL,
  UNIQUE(network, tx_hash, cost_type)
);

CREATE INDEX IF NOT EXISTS idx_fee_records_org_network ON fee_records(org_id, network, recorded_at);

CREATE TABLE IF NOT EXISTS runtime_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  description TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
  agent_id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,
  address TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 006_owners_credentials: custodial Treasury per organization (ADR-001), derived from a
-- treasury root that is separate from the sponsor and agent roots. Account indexes are
-- allocated atomically per (network, root_ref) and never recycled (archived orgs keep them).
CREATE TABLE IF NOT EXISTS treasury_wallets (
  org_id TEXT NOT NULL REFERENCES organizations(org_id),
  network TEXT NOT NULL,
  root_ref TEXT NOT NULL,
  account_index INTEGER NOT NULL CHECK (account_index >= 1),
  treasury_address TEXT NOT NULL,
  treasury_pkh TEXT NOT NULL,
  derivation_path TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (network, org_id),
  UNIQUE(network, root_ref, account_index)
);

-- API credentials handed to clients (one active per org) and missions (one active per mission).
-- Legacy agent credentials ('agent') are kept for backward compatibility.
-- Only the SHA-256 hash of the token is stored; the plaintext is shown once at issuance.
CREATE TABLE IF NOT EXISTS api_credentials (
  credential_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES organizations(org_id),
  kind TEXT NOT NULL CHECK (kind IN ('client', 'mission', 'agent')),
  agent_id TEXT,
  mission_id TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_api_credentials_org ON api_credentials(org_id, kind);

-- 007_custodial_key_roots: BIP-39 mnemonics of the custodial HD roots (treasury, sponsor, agent,
-- distributor), one per (network, root_ref). Every account is derived from its root with
-- m/1852'/1815'/<account>'/0/0.
-- AL-03: 'mnemonic' holds either a plaintext mnemonic (legacy rows) or the AES-256-GCM envelope
-- produced by storage/key-roots-crypto.ts ('alkv1.<iv>.<tag>.<ciphertext>') whose key lives OUTSIDE
-- this database (KEY_ROOT_SECRET_FILE / KEY_ROOT_SECRET). Migration is idempotent and in place:
-- a row is already encrypted iff it starts with that prefix.
-- STILL PENDING for real value (ADR-001 §3): KMS/HSM custody of the key, encrypted offline backups,
-- rotation and incident response.
CREATE TABLE IF NOT EXISTS key_roots (
  network TEXT NOT NULL,
  root_ref TEXT NOT NULL,
  mnemonic TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (network, root_ref)
);

-- 008_house_wallets: real wallets that belong to Agent-Leash itself (distributor, smoke/test
-- wallets…). Their seed is a key_roots row (root_ref); client wallets live in treasury_wallets,
-- sponsor_wallets and agents.
CREATE TABLE IF NOT EXISTS house_wallets (
  network TEXT NOT NULL,
  wallet_id TEXT NOT NULL,
  role TEXT NOT NULL,
  root_ref TEXT NOT NULL,
  account_index INTEGER NOT NULL DEFAULT 0,
  address_kind TEXT NOT NULL CHECK (address_kind IN ('enterprise', 'base')),
  derivation_path TEXT NOT NULL,
  address TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  description TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (network, wallet_id),
  UNIQUE (network, address)
);

-- Every REAL wallet (its seed is in key_roots), with its holder: 'agent-leash' or a client org.
DROP VIEW IF EXISTS custody_wallets;
CREATE VIEW custody_wallets AS
  SELECT h.network, 'agent-leash' AS holder, NULL AS org_id, h.role, h.wallet_id AS wallet_ref,
         h.root_ref, h.account_index, h.derivation_path, h.address_kind, h.address, h.key_hash,
         h.created_at
    FROM house_wallets h
    JOIN key_roots k ON k.network = h.network AND k.root_ref = h.root_ref
  UNION ALL
  SELECT t.network, 'client', t.org_id, 'treasury', t.org_id, t.root_ref, t.account_index,
         t.derivation_path, 'enterprise', t.treasury_address, t.treasury_pkh, t.created_at
    FROM treasury_wallets t
    JOIN key_roots k ON k.network = t.network AND k.root_ref = t.root_ref
  UNION ALL
  SELECT s.network, 'client', s.org_id, 'sponsor', s.org_id, s.root_ref, s.account_index,
         s.derivation_path, 'enterprise', s.sponsor_address, s.sponsor_pkh, s.created_at
    FROM sponsor_wallets s
    JOIN key_roots k ON k.network = s.network AND k.root_ref = s.root_ref
  UNION ALL
  SELECT k.network, 'client', a.org_id, 'agent', a.agent_id, a.root_ref, a.account_index,
         'm/1852''/1815''/' || a.account_index || '''/0/0', 'enterprise', a.address, a.key_hash,
         a.created_at
    FROM agents a
    JOIN key_roots k ON k.root_ref = a.root_ref;

CREATE TABLE IF NOT EXISTS providers (
  provider_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  wallet_address TEXT NOT NULL,
  service_url TEXT,
  category TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_providers_name ON providers(name);
`;

const INITIAL_MIGRATION_VERSION = '001_initial_schema';
const WALLETS_MIGRATION_VERSION = '002_org_wallets_topups_fees';
const CONFIG_MIGRATION_VERSION = '003_runtime_config';
const AGENTS_MIGRATION_VERSION = '004_agents';
const OPERATION_METADATA_MIGRATION_VERSION = '005_operation_metadata';
const OWNERS_CREDENTIALS_MIGRATION_VERSION = '006_owners_credentials';
const KEY_ROOTS_MIGRATION_VERSION = '007_custodial_key_roots';
const HOUSE_WALLETS_MIGRATION_VERSION = '008_house_wallets';
const CLIENT_MISSION_TOKENS_MIGRATION_VERSION = '009_client_and_mission_tokens';
const PROVIDERS_MIGRATION_VERSION = '010_providers';
const PROVIDERS_X402_MIGRATION_VERSION = '011_providers_x402_fields';
const LOCK_LEASES_MIGRATION_VERSION = '012_lock_leases';
const CLOSE_CASCADES_MIGRATION_VERSION = '013_close_cascades';

function addMissingColumns(
  db: SqliteDatabase,
  table: string,
  columns: ReadonlyArray<{ name: string; ddl: string }>,
): void {
  const existing = new Set(
    (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map((col) => col.name),
  );
  for (const col of columns) {
    if (!existing.has(col.name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col.ddl}`);
    }
  }
}

const OPERATION_METADATA_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  { name: 'org_id', ddl: 'org_id TEXT' },
  { name: 'agent_label', ddl: 'agent_label TEXT' },
  { name: 'details_json', ddl: 'details_json TEXT' },
  { name: 'publication_requested', ddl: 'publication_requested INTEGER NOT NULL DEFAULT 0' },
  { name: 'publication_state', ddl: "publication_state TEXT NOT NULL DEFAULT 'NOT_REQUESTED'" },
  { name: 'confirmed_fee_lovelace', ddl: 'confirmed_fee_lovelace TEXT' },
  { name: 'metadata_verified_at', ddl: 'metadata_verified_at TEXT' },
  { name: 'published_metadata_json', ddl: 'published_metadata_json TEXT' },
];

export const DEFAULT_RUNTIME_CONFIG: ReadonlyArray<{
  key: string;
  envVar: string;
  defaultValue: string;
  description: string;
}> = [
  {
    key: 'sim_fee_lovelace',
    envVar: 'SIM_FEE_LOVELACE',
    defaultValue: '250000',
    description: 'Simulated network fee in lovelace when running in memory/local mode',
  },
  {
    key: 'sim_min_utxo_lovelace',
    envVar: 'SIM_MIN_UTXO_LOVELACE',
    defaultValue: '1500000',
    description: 'Minimum lovelace per mission/continuation UTxO in simulation mode',
  },
  {
    key: 'topup_markup_bps',
    envVar: 'TOPUP_MARKUP_BPS',
    defaultValue: '2000',
    description: 'Illustrative commercial markup in basis points for Test Top-Up (2000 = 20%)',
  },
  {
    key: 'topup_sim_usd_cents_per_ada',
    envVar: 'TOPUP_SIM_USD_CENTS_PER_ADA',
    defaultValue: '50',
    description: 'Illustrative base ADA price in USD cents for Test Top-Up simulation',
  },
  {
    key: 'topup_sponsor_share_bps',
    envVar: 'TOPUP_SPONSOR_SHARE_BPS',
    defaultValue: '1000',
    description:
      'Share of each top-up routed to the Sponsor for network fees, in basis points (1000 = 10%); the rest goes to the Treasury',
  },
  {
    key: 'sponsor_max_fee_lovelace',
    envVar: 'SPONSOR_MAX_FEE_LOVELACE',
    defaultValue: '5000000',
    description: 'Operational safety cap per transaction for Sponsor Wallet fees',
  },
  {
    key: 'sponsor_min_operable_lovelace',
    envVar: 'SPONSOR_MIN_OPERABLE_LOVELACE',
    defaultValue: '8000000',
    description:
      'AL-11: minimum lovelace a Sponsor needs to be operable (5 tADA collateral UTxO + a second UTxO for the fee). Below this a top-up leaves a single UTxO and no transaction can be built',
  },
  {
    key: 'sponsor_low_liquidity_lovelace',
    envVar: 'SPONSOR_LOW_LIQUIDITY_LOVELACE',
    defaultValue: '5000000',
    description: 'Threshold in lovelace below which Sponsor Wallet shows low-liquidity alert',
  },
];

/**
 * Configure SQLite pragmas (WAL, busy_timeout, foreign_keys) and apply the idempotent schema.
 */
export function applySchema(db: SqliteDatabase): void {
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');

  db.exec(SCHEMA_SQL);

  // 005_operation_metadata: safely add new columns to existing SQLite files
  const existingColumns = new Set(
    (
      db.pragma('table_info(operations)') as Array<{ name: string }>
    ).map((col) => col.name),
  );
  for (const col of OPERATION_METADATA_COLUMNS) {
    if (!existingColumns.has(col.name)) {
      db.exec(`ALTER TABLE operations ADD COLUMN ${col.ddl}`);
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_operations_org_id ON operations(org_id)`);

  // 006_owners_credentials: organization lifecycle (archive, never hard-delete) and agent ownership
  addMissingColumns(db, 'organizations', [
    { name: 'status', ddl: "status TEXT NOT NULL DEFAULT 'ACTIVE'" },
    { name: 'archived_at', ddl: 'archived_at TEXT' },
  ]);
  addMissingColumns(db, 'agents', [
    { name: 'org_id', ddl: 'org_id TEXT REFERENCES organizations(org_id)' },
    // 007: HD derivation of custodial agent keys (null = legacy simulated agent)
    { name: 'root_ref', ddl: 'root_ref TEXT' },
    { name: 'account_index', ddl: 'account_index INTEGER' },
  ]);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_agents_org_id ON agents(org_id)`);

  // 009_client_and_mission_tokens: free-text mission name + client/mission credentials
  addMissingColumns(db, 'missions', [{ name: 'name', ddl: 'name TEXT' }]);

  const now = new Date().toISOString();
  const has009 = db
    .prepare(`SELECT 1 FROM schema_migrations WHERE version = ?`)
    .get(CLIENT_MISSION_TOKENS_MIGRATION_VERSION);
  if (!has009) {
    const tableRow = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'api_credentials'`)
      .get() as { sql: string } | undefined;
    const needsRebuild =
      tableRow?.sql &&
      (!tableRow.sql.includes("'client'") ||
        !tableRow.sql.includes('mission_id') ||
        !tableRow.sql.includes('expires_at'));
    if (needsRebuild) {
      const migrateCreds = db.transaction(() => {
        db.exec(`
          CREATE TABLE api_credentials_v2 (
            credential_id TEXT PRIMARY KEY,
            org_id TEXT NOT NULL REFERENCES organizations(org_id),
            kind TEXT NOT NULL CHECK (kind IN ('client', 'mission', 'agent')),
            agent_id TEXT,
            mission_id TEXT,
            token_hash TEXT NOT NULL UNIQUE,
            token_prefix TEXT NOT NULL,
            created_at TEXT NOT NULL,
            expires_at TEXT,
            revoked_at TEXT
          );
          INSERT INTO api_credentials_v2 (
            credential_id, org_id, kind, agent_id, mission_id,
            token_hash, token_prefix, created_at, expires_at, revoked_at
          )
          SELECT
            credential_id,
            org_id,
            CASE WHEN kind = 'owner' THEN 'client' ELSE kind END,
            agent_id,
            NULL,
            token_hash,
            token_prefix,
            created_at,
            NULL,
            CASE
              WHEN token_prefix LIKE 'al_own_%' AND revoked_at IS NULL THEN '${now}'
              ELSE revoked_at
            END
          FROM api_credentials;
          DROP TABLE api_credentials;
          ALTER TABLE api_credentials_v2 RENAME TO api_credentials;
          CREATE INDEX IF NOT EXISTS idx_api_credentials_org ON api_credentials(org_id, kind);
        `);
      });
      migrateCreds();
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_api_credentials_mission ON api_credentials(mission_id)`);

  addMissingColumns(db, 'providers', [
    { name: 'service_url', ddl: 'service_url TEXT' },
    { name: 'category', ddl: 'category TEXT' },
  ]);

  // 012_lock_leases (AL-08): add the lease/scope columns to pre-existing databases. Additive and
  // idempotent; existing rows keep expires_at = NULL and are treated as leaseless legacy locks.
  addMissingColumns(db, 'utxo_locks', [
    { name: 'expires_at', ddl: 'expires_at TEXT' },
    { name: 'kind', ddl: 'kind TEXT' },
  ]);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_utxo_locks_expires_at ON utxo_locks(expires_at)`);

  // 013_close_cascades (AL-10): durable branch close plans, per-node execution/reconciliation
  // state, operation links across retries, and consumed sponsor input tracking.
  db.exec(`
    CREATE TABLE IF NOT EXISTS close_cascades (
      cascade_id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL,
      network TEXT NOT NULL,
      target_mission_id TEXT NOT NULL,
      close_mode TEXT NOT NULL CHECK (close_mode IN ('sponsored', 'sovereign')),
      actor_id TEXT NOT NULL,
      sponsor_address TEXT,
      phase TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 0,
      executor_id TEXT,
      lease_expires_at TEXT,
      next_check_at TEXT,
      last_reason TEXT,
      details_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_close_cascades_schedule
      ON close_cascades(phase, next_check_at);

    CREATE TABLE IF NOT EXISTS close_cascade_nodes (
      cascade_id TEXT NOT NULL REFERENCES close_cascades(cascade_id),
      mission_id TEXT NOT NULL,
      network TEXT NOT NULL,
      node_order INTEGER NOT NULL,
      parent_id TEXT,
      depth INTEGER NOT NULL,
      phase TEXT NOT NULL,
      node_operation_id TEXT NOT NULL,
      expected_utxo_tx_hash TEXT,
      expected_utxo_index INTEGER,
      reserved_lovelace TEXT NOT NULL,
      owner_return_address TEXT NOT NULL,
      tx_hash TEXT,
      returned_lovelace TEXT,
      fee_lovelace TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      next_check_at TEXT,
      last_reason TEXT,
      evidence_json TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (cascade_id, mission_id)
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_cascade_active_node
      ON close_cascade_nodes(network, mission_id)
      WHERE phase NOT IN ('CONFIRMED', 'FAILED');

    CREATE INDEX IF NOT EXISTS idx_cascade_nodes_op
      ON close_cascade_nodes(node_operation_id);

    CREATE TABLE IF NOT EXISTS close_cascade_links (
      operation_id TEXT PRIMARY KEY,
      cascade_id TEXT NOT NULL REFERENCES close_cascades(cascade_id),
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_close_cascade_links_cascade
      ON close_cascade_links(cascade_id);

    CREATE TABLE IF NOT EXISTS sponsor_consumed_inputs (
      network TEXT NOT NULL,
      sponsor_address TEXT NOT NULL,
      utxo_key TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      consumed_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      PRIMARY KEY (network, sponsor_address, utxo_key)
    );
  `);

  const insertMigration = db.prepare(
    `INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)`,
  );
  insertMigration.run(INITIAL_MIGRATION_VERSION, now);
  insertMigration.run(WALLETS_MIGRATION_VERSION, now);
  insertMigration.run(CONFIG_MIGRATION_VERSION, now);
  insertMigration.run(AGENTS_MIGRATION_VERSION, now);
  insertMigration.run(OPERATION_METADATA_MIGRATION_VERSION, now);
  insertMigration.run(OWNERS_CREDENTIALS_MIGRATION_VERSION, now);
  insertMigration.run(KEY_ROOTS_MIGRATION_VERSION, now);
  insertMigration.run(HOUSE_WALLETS_MIGRATION_VERSION, now);
  insertMigration.run(CLIENT_MISSION_TOKENS_MIGRATION_VERSION, now);
  insertMigration.run(PROVIDERS_MIGRATION_VERSION, now);
  insertMigration.run(PROVIDERS_X402_MIGRATION_VERSION, now);
  insertMigration.run(LOCK_LEASES_MIGRATION_VERSION, now);
  insertMigration.run(CLOSE_CASCADES_MIGRATION_VERSION, now);

  const insertConfig = db.prepare(
    `INSERT OR IGNORE INTO runtime_config (key, value, description, updated_at) VALUES (?, ?, ?, ?)`,
  );
  for (const item of DEFAULT_RUNTIME_CONFIG) {
    const val = process.env[item.envVar]?.trim() || item.defaultValue;
    insertConfig.run(item.key, val, item.description, now);
  }
}

/**
 * AL-03 — tighten (never loosen) the permissions of a file that holds custody secrets.
 * Applied to the database and its WAL/SHM siblings: anything readable by group or others
 * becomes 0600. Missing files and unsupported platforms are ignored.
 */
export function enforceSecretFilePermissions(filePath: string): void {
  for (const candidate of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const mode = fs.statSync(candidate).mode & 0o777;
      if ((mode & 0o177) !== 0) {
        fs.chmodSync(candidate, 0o600);
      }
    } catch {
      // Permissions are a hardening measure: never block startup on them.
    }
  }
}

/**
 * Open a SQLite database (':memory:' or filesystem path) and initialize schema + pragmas.
 * A database created here holds custody secrets, so its directory is 0700 and the file 0600.
 */
export function initDatabase(dbPath: string = ':memory:'): SqliteDatabase {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    if (dir && dir !== '.') {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  const db = new Database(dbPath);
  applySchema(db);
  if (dbPath !== ':memory:') {
    enforceSecretFilePermissions(dbPath);
  }
  return db;
}
