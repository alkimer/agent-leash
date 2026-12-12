import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { ErrorCodes } from '../shared/errors.js';
import type { MissionView, Operation } from '../shared/types.js';
import {
  acquireLock,
  computeRiskExposure,
  getLock,
  releaseLock,
  SqliteMissionStore,
  type StoredOperation,
} from './index.js';

function makeMission(overrides: Partial<MissionView> = {}): MissionView {
  return {
    id: 'a'.repeat(64),
    rootId: 'a'.repeat(64),
    parentId: null,
    ownerPkh: '1'.repeat(56),
    ownerReturnAddress: 'addr_test1_owner',
    sponsorAddress: 'addr_test1_sponsor',
    agentPkh: '2'.repeat(56),
    agentId: 'agent-1',
    depth: 0,
    policy: {
      maxPayment: '50000000',
      recipients: ['addr_test1_merchant'],
      expiryMs: Date.now() + 60_000,
      mayDelegate: true,
      maxDepth: 2,
    },
    asset: 'lovelace',
    reserved: '100000000',
    minContinuation: '2000000',
    spendable: '98000000',
    utxo: {
      txHash: 'f'.repeat(64),
      outputIndex: 0,
    },
    status: 'ACTIVE',
    observedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeOperation(overrides: Partial<Operation> = {}): Operation {
  const now = new Date().toISOString();
  return {
    operationId: 'op-1',
    kind: 'PAY',
    missionId: 'a'.repeat(64),
    paymentState: 'CREATED',
    serviceState: 'NOT_REQUESTED',
    amount: '10000000',
    rail: 'direct',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('C03 SQLite Storage, Locks & Risk Exposure', () => {
  it('initializes :memory: DB with foreign_keys ON and busy_timeout=5000', () => {
    const store = new SqliteMissionStore(':memory:');
    expect(store.db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(store.db.pragma('busy_timeout', { simple: true })).toBe(5000);
    store.close();
  });

  it('persists data across restarts when using a file path', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-leash-c03-'));
    const dbPath = path.join(tmpDir, 'test.sqlite');

    try {
      const store1 = new SqliteMissionStore(dbPath);
      expect(store1.db.pragma('journal_mode', { simple: true })).toBe('wal');
      await store1.upsertMission(makeMission());
      store1.close();

      const store2 = new SqliteMissionStore(dbPath);
      const loaded = await store2.getMission('a'.repeat(64));
      expect(loaded).not.toBeNull();
      expect(loaded?.reserved).toBe('100000000');
      store2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces exclusive UTxO and sponsor locks and clean release', () => {
    const store = new SqliteMissionStore(':memory:');

    const utxoLock1 = acquireLock(store.db, 'utxo:abc:0', 'op-1');
    expect(utxoLock1.ok).toBe(true);

    // Same operation re-acquiring is idempotent
    const utxoLockSame = acquireLock(store.db, 'utxo:abc:0', 'op-1');
    expect(utxoLockSame.ok).toBe(true);

    // Concurrent operation fails with UTXO_LOCKED
    const utxoLock2 = acquireLock(store.db, 'utxo:abc:0', 'op-2');
    expect(utxoLock2.ok).toBe(false);
    if (!utxoLock2.ok) {
      expect(utxoLock2.error.code).toBe(ErrorCodes.UTXO_LOCKED);
      expect(utxoLock2.error.retryable).toBe(true);
    }

    // Sponsor lock fails with SPONSOR_LOCKED
    const sponsor1 = acquireLock(store.db, 'sponsor:def:1', 'op-1');
    expect(sponsor1.ok).toBe(true);
    const sponsor2 = acquireLock(store.db, 'sponsor:def:1', 'op-2');
    expect(sponsor2.ok).toBe(false);
    if (!sponsor2.ok) {
      expect(sponsor2.error.code).toBe(ErrorCodes.SPONSOR_LOCKED);
    }

    // Wrong operation cannot release
    const wrongRelease = releaseLock(store.db, 'utxo:abc:0', 'op-2');
    expect(wrongRelease.ok && wrongRelease.data.released).toBe(false);
    expect(getLock(store.db, 'utxo:abc:0')).not.toBeNull();

    // Owner operation can release, allowing op-2 to acquire
    const okRelease = releaseLock(store.db, 'utxo:abc:0', 'op-1');
    expect(okRelease.ok && okRelease.data.released).toBe(true);
    const utxoLock2After = acquireLock(store.db, 'utxo:abc:0', 'op-2');
    expect(utxoLock2After.ok).toBe(true);

    store.close();
  });

  it('handles idempotent operation creation, conflicts, and state updates', async () => {
    const store = new SqliteMissionStore(':memory:');
    const op = makeOperation();

    const first = await store.createOperationIdempotent('agent-1', op, 'hash-1');
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.data.created).toBe(true);
    }

    // Same actor + operationId + hash returns existing
    const replay = await store.createOperationIdempotent('agent-1', op, 'hash-1');
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      expect(replay.data.created).toBe(false);
      expect(replay.data.operation.operationId).toBe('op-1');
    }

    // Different hash -> IDEMPOTENCY_CONFLICT
    const diffHash = await store.createOperationIdempotent('agent-1', op, 'hash-2');
    expect(diffHash.ok).toBe(false);
    if (!diffHash.ok) {
      expect(diffHash.error.code).toBe(ErrorCodes.IDEMPOTENCY_CONFLICT);
    }

    // Different actor -> IDEMPOTENCY_CONFLICT
    const diffActor = await store.createOperationIdempotent('agent-2', op, 'hash-1');
    expect(diffActor.ok).toBe(false);
    if (!diffActor.ok) {
      expect(diffActor.error.code).toBe(ErrorCodes.IDEMPOTENCY_CONFLICT);
    }

    // State update lifecycle
    const confirmed = await store.updateOperationState('op-1', {
      paymentState: 'CONFIRMED',
      txHash: 'e'.repeat(64),
      fee: '250000',
    });
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      expect(confirmed.data.paymentState).toBe('CONFIRMED');
      expect(confirmed.data.txHash).toBe('e'.repeat(64));
    }

    // Regression CONFIRMED -> CREATED blocked
    const regress = await store.updateOperationState('op-1', {
      paymentState: 'CREATED',
    });
    expect(regress.ok).toBe(false);

    const listed = await store.listOperations({ actorId: 'agent-1' });
    expect(listed).toHaveLength(1);

    store.close();
  });

  it('builds mission tree and computes risk exposure without double-counting parent+child balances', async () => {
    const store = new SqliteMissionStore(':memory:');
    const rootId = 'a'.repeat(64);
    const childId = 'b'.repeat(64);
    const closedId = 'c'.repeat(64);

    // Root started with 100 ADA, delegated 30 ADA to child, so root continuation UTxO has 70 ADA remaining.
    await store.upsertMission(
      makeMission({
        id: rootId,
        rootId,
        parentId: null,
        agentPkh: '1'.repeat(56),
        agentId: 'coordinator',
        depth: 0,
        reserved: '70000000',
        spendable: '68000000',
        utxo: { txHash: '1'.repeat(64), outputIndex: 0 },
      }),
    );

    await store.upsertMission(
      makeMission({
        id: childId,
        rootId,
        parentId: rootId,
        agentPkh: '2'.repeat(56),
        agentId: 'worker',
        depth: 1,
        reserved: '30000000',
        spendable: '28000000',
        policy: {
          maxPayment: '40000000',
          recipients: ['addr_test1_merchant'],
          expiryMs: Date.now() + 60_000,
          mayDelegate: false,
          maxDepth: 2,
        },
        utxo: { txHash: '1'.repeat(64), outputIndex: 1 },
      }),
    );

    // Closed mission must not be counted
    await store.upsertMission(
      makeMission({
        id: closedId,
        rootId,
        parentId: rootId,
        agentPkh: '2'.repeat(56),
        agentId: 'worker',
        depth: 1,
        reserved: '50000000',
        spendable: '48000000',
        status: 'CLOSED',
        utxo: null,
      }),
    );

    const tree = await store.getMissionTree(rootId);
    expect(tree).toHaveLength(1);
    expect(tree[0]?.mission.id).toBe(rootId);
    expect(tree[0]?.children).toHaveLength(2);

    const exposure = computeRiskExposure(store.db, 'devnet');
    expect(exposure.activeMissionCount).toBe(2);
    expect(exposure.totalReserved).toBe('100000000'); // 70M + 30M, no double counting
    expect(exposure.totalSpendable).toBe('96000000'); // 68M + 28M
    expect(exposure.byAgent).toHaveLength(2);
    // AL-32: byRoot now reports the four distinct magnitudes. With no expired mission in
    // this fixture, `availableNow` equals the expiry-blind `spendable`; they diverge once a
    // mission expires (then availableNow -> 0 and expiredRecoverable holds the reserved).
    expect(exposure.byRoot).toEqual([
      {
        rootId,
        reserved: '100000000',
        spendable: '96000000',
        availableNow: '96000000',
        expiredRecoverable: '0',
        activeMissionCount: 2,
        expiredMissionCount: 0,
      },
    ]);

    const worker = exposure.byAgent.find((a) => a.agentId === 'worker');
    expect(worker?.maxSinglePayment).toBe('28000000'); // min(40M, 28M)

    store.close();
  });

  it('has no credit_balance columns or virtual balance tables', () => {
    const store = new SqliteMissionStore(':memory:');
    const tables = store.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all() as Array<{ name: string }>;

    const tableNames = tables.map((t) => t.name);
    expect(tableNames).toEqual(
      expect.arrayContaining([
        'organizations',
        'owner_wallets',
        'sponsor_wallets',
        'topups',
        'fee_records',
      ]),
    );
    expect(tableNames).not.toContain('credit_balances');

    for (const tableName of tableNames) {
      const cols = store.db
        .prepare(`PRAGMA table_info(${tableName})`)
        .all() as Array<{ name: string }>;
      for (const col of cols) {
        expect(col.name.toLowerCase()).not.toContain('credit_balance');
      }
    }

    store.close();
  });

  it('persists organizations and client treasury wallets per network', async () => {
    const store = new SqliteMissionStore(':memory:');

    const org1 = await store.ensureOrganization('org-alpha', 'Alpha Corp');
    expect(org1.orgId).toBe('org-alpha');
    expect(org1.name).toBe('Alpha Corp');

    const org1Replay = await store.ensureOrganization('org-alpha');
    expect(org1Replay.name).toBe('Alpha Corp');

    const linked = await store.linkClientTreasury({
      orgId: 'org-alpha',
      network: 'devnet',
      ownerPkh: '1'.repeat(56),
      returnAddress: 'addr_test1_owner_devnet',
    });
    expect(linked.ownerPkh).toBe('1'.repeat(56));
    expect(linked.returnAddress).toBe('addr_test1_owner_devnet');

    const fetched = await store.getClientTreasury('org-alpha', 'devnet');
    expect(fetched?.returnAddress).toBe('addr_test1_owner_devnet');
    expect(await store.getClientTreasury('org-alpha', 'preprod')).toBeNull();

    // Updating client treasury wallet for same (org, network) replaces it cleanly
    const updated = await store.linkClientTreasury({
      orgId: 'org-alpha',
      network: 'devnet',
      ownerPkh: '2'.repeat(56),
      returnAddress: 'addr_test1_owner_devnet_v2',
    });
    expect(updated.ownerPkh).toBe('2'.repeat(56));
    expect(updated.returnAddress).toBe('addr_test1_owner_devnet_v2');

    store.close();
  });

  it('atomically allocates sequential sponsor account_index >= 1 and returns existing sponsor', async () => {
    const store = new SqliteMissionStore(':memory:');
    let deriveCalls = 0;

    expect(await store.getNextAccountIndex('devnet', 'root-1')).toBe(1);

    const s1 = await store.ensureSponsorWallet({
      orgId: 'org-1',
      network: 'devnet',
      rootRef: 'root-1',
      deriveFn: (accountIndex) => {
        deriveCalls += 1;
        return {
          sponsorAddress: `addr_test1_sponsor_${accountIndex}`,
          sponsorPkh: `${accountIndex}`.padStart(56, '0'),
          derivationPath: `m/1852'/1815'/${accountIndex}'/0/0`,
        };
      },
    });
    expect(s1.accountIndex).toBe(1);
    expect(s1.sponsorAddress).toBe('addr_test1_sponsor_1');
    expect(deriveCalls).toBe(1);

    // Calling ensureSponsorWallet again for same org+network returns existing without calling deriveFn
    const s1Replay = await store.ensureSponsorWallet({
      orgId: 'org-1',
      network: 'devnet',
      rootRef: 'root-1',
      deriveFn: () => {
        deriveCalls += 1;
        throw new Error('should not be called');
      },
    });
    expect(s1Replay.accountIndex).toBe(1);
    expect(s1Replay.sponsorId).toBe(s1.sponsorId);
    expect(deriveCalls).toBe(1);

    expect(await store.getNextAccountIndex('devnet', 'root-1')).toBe(2);

    const s2 = await store.ensureSponsorWallet({
      orgId: 'org-2',
      network: 'devnet',
      rootRef: 'root-1',
      deriveFn: (accountIndex) => ({
        sponsorAddress: `addr_test1_sponsor_${accountIndex}`,
        sponsorPkh: `${accountIndex}`.padStart(56, '0'),
      }),
    });
    expect(s2.accountIndex).toBe(2);
    expect((await store.getSponsorWallet('org-2', 'devnet'))?.accountIndex).toBe(2);

    // Separate network starts at index 1
    const s1Preprod = await store.ensureSponsorWallet({
      orgId: 'org-1',
      network: 'preprod',
      rootRef: 'root-1',
      deriveFn: (accountIndex) => ({
        sponsorAddress: `addr_test1_preprod_sponsor_${accountIndex}`,
        sponsorPkh: `${accountIndex}`.padStart(56, 'a'),
      }),
    });
    expect(s1Preprod.accountIndex).toBe(1);

    store.close();
  });

  it('handles idempotent topups, state transitions, fee deduplication, and locked UTxO keys', async () => {
    const store = new SqliteMissionStore(':memory:');

    const topup1 = await store.createTopUpIdempotent({
      topupId: 'topup-1',
      orgId: 'org-1',
      network: 'devnet',
      actorId: 'owner-1',
      requestHash: 'hash-topup-1',
      sponsorAddress: 'addr_test1_sponsor_1',
      fromAddress: 'addr_test1_owner_1',
      amount: '50000000',
    });
    expect(topup1.ok).toBe(true);
    if (topup1.ok) {
      expect(topup1.data.created).toBe(true);
      expect(topup1.data.topup.state).toBe('CREATED');
    }

    const topupReplay = await store.createTopUpIdempotent({
      topupId: 'topup-1',
      orgId: 'org-1',
      network: 'devnet',
      actorId: 'owner-1',
      requestHash: 'hash-topup-1',
      sponsorAddress: 'addr_test1_sponsor_1',
      amount: '50000000',
    });
    expect(topupReplay.ok).toBe(true);
    if (topupReplay.ok) {
      expect(topupReplay.data.created).toBe(false);
    }

    const topupConflict = await store.createTopUpIdempotent({
      topupId: 'topup-1',
      orgId: 'org-1',
      network: 'devnet',
      actorId: 'owner-1',
      requestHash: 'hash-different',
      sponsorAddress: 'addr_test1_sponsor_1',
      amount: '50000000',
    });
    expect(topupConflict.ok).toBe(false);
    if (!topupConflict.ok) {
      expect(topupConflict.error.code).toBe(ErrorCodes.IDEMPOTENCY_CONFLICT);
    }

    const confirmed = await store.updateTopUpState('topup-1', {
      state: 'CONFIRMED',
      txHash: 'a'.repeat(64),
      fee: '180000',
    });
    expect(confirmed.ok).toBe(true);
    if (confirmed.ok) {
      expect(confirmed.data.state).toBe('CONFIRMED');
      expect(confirmed.data.txHash).toBe('a'.repeat(64));
    }

    const regress = await store.updateTopUpState('topup-1', {
      state: 'CREATED',
    });
    expect(regress.ok).toBe(false);
    const staleRead = await store.updateTopUpState('topup-1', { state: 'UNKNOWN', txHash: 'a'.repeat(64) });
    expect(staleRead.ok && staleRead.data.state).toBe('CONFIRMED');
    const conflicting = await store.updateTopUpState('topup-1', { state: 'UNKNOWN', txHash: 'b'.repeat(64) });
    expect(conflicting.ok).toBe(false);

    const topups = await store.listTopUps('org-1', 'devnet');
    expect(topups).toHaveLength(1);
    expect(await store.listTopUps('org-1', 'preprod')).toHaveLength(0);

    // Fee records deduplicated on (network, tx_hash, cost_type)
    const fee1 = await store.recordFee({
      orgId: 'org-1',
      network: 'devnet',
      txHash: 'b'.repeat(64),
      costType: 'tx_fee',
      amount: '200000',
      operationId: 'op-1',
    });
    expect(fee1.created).toBe(true);

    const fee1Dup = await store.recordFee({
      orgId: 'org-1',
      network: 'devnet',
      txHash: 'b'.repeat(64),
      costType: 'tx_fee',
      amount: '200000',
      operationId: 'op-1',
    });
    expect(fee1Dup.created).toBe(false);

    const fee2 = await store.recordFee({
      orgId: 'org-1',
      network: 'devnet',
      txHash: 'b'.repeat(64),
      costType: 'service_fee',
      amount: '1500000',
      operationId: 'op-1',
    });
    expect(fee2.created).toBe(true);

    expect(await store.listFees('org-1', 'devnet')).toHaveLength(2);
    expect(await store.getTotalFeesPaid('org-1', 'devnet')).toBe('1700000');
    expect(await store.getTotalFeesPaid('org-1', 'preprod')).toBe('0');

    // listLockedUtxoKeys reflects active locks
    store.acquireLock('sponsor:tx1:0', 'op-1', 'sponsor');
    store.acquireLock('utxo:tx2:1', 'op-2', 'utxo');
    expect(store.listLockedUtxoKeys()).toEqual(['sponsor:tx1:0', 'utxo:tx2:1']);

    store.releaseLocksForOperation('op-1');
    expect(store.listLockedUtxoKeys()).toEqual(['utxo:tx2:1']);

    store.close();
  });

  it('migrates legacy operations table via 005_operation_metadata and preserves rows without details_json', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-leash-c03-mig-'));
    const dbPath = path.join(tmpDir, 'legacy.sqlite');

    try {
      const legacyDb = new Database(dbPath);
      legacyDb.exec(`
        CREATE TABLE schema_migrations (
          version TEXT PRIMARY KEY,
          applied_at TEXT NOT NULL
        );
        CREATE TABLE operations (
          operation_id TEXT PRIMARY KEY,
          actor_id TEXT NOT NULL,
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
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      legacyDb
        .prepare(
          `INSERT INTO operations (
            operation_id, actor_id, kind, request_hash, mission_id,
            payment_state, service_state, amount, rail, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'legacy-op-1',
          'agent-1',
          'PAY',
          'hash-legacy',
          'a'.repeat(64),
          'CONFIRMED',
          'NOT_REQUESTED',
          '2000000',
          'direct',
          '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:01:00.000Z',
        );
      legacyDb.close();

      const store = new SqliteMissionStore(dbPath);
      const migrationRow = store.db
        .prepare(`SELECT version FROM schema_migrations WHERE version = ?`)
        .get('005_operation_metadata') as { version: string } | undefined;
      expect(migrationRow?.version).toBe('005_operation_metadata');

      const loaded = await store.getOperation('legacy-op-1');
      expect(loaded).not.toBeNull();
      expect(loaded?.details).toBeUndefined();
      expect(loaded?.orgId).toBeUndefined();
      expect(loaded?.publicationRequested).toBe(false);
      expect(loaded?.publicationState).toBe('NOT_REQUESTED');
      expect(loaded?.confirmedFeeLovelace).toBeUndefined();
      expect(loaded?.metadataVerifiedAt).toBeUndefined();
      expect(loaded?.publishedMetadata).toBeUndefined();

      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists and hydrates operation metadata, audit fields, and supports orgId filtering', async () => {
    const store = new SqliteMissionStore(':memory:');
    const now = new Date().toISOString();

    const op1: StoredOperation = {
      ...makeOperation({ operationId: 'op-meta-1', createdAt: now, updatedAt: now }),
      orgId: 'org-alpha',
      details: {
        description: 'Análisis de imágenes satelitales',
        category: 'Data Processing',
        reference: 'TASK-0042',
        provider: 'Satellite API',
        invoiceId: 'INV-2026-001',
        publishOnChain: true,
        publicDescription: 'Análisis satelital',
      },
      publicationRequested: true,
      publicationState: 'PENDING',
    };

    const created = await store.createOperationIdempotent('agent-1', op1, 'hash-meta-1');
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.data.operation.orgId).toBe('org-alpha');
      expect(created.data.operation.details?.description).toBe('Análisis de imágenes satelitales');
      expect(created.data.operation.publicationRequested).toBe(true);
      expect(created.data.operation.publicationState).toBe('PENDING');
    }

    const publishedMeta = {
      '674': {
        msg: [
          'Agent-Leash',
          'operation:op-meta-1',
          'type:Pay',
          'description:Análisis satelital',
        ],
      },
    };
    const verifiedAt = '2026-12-10T22:00:00.000Z';

    const updated = await store.updateOperationState('op-meta-1', {
      paymentState: 'CONFIRMED',
      txHash: 'c'.repeat(64),
      confirmedFeeLovelace: '185432',
      publicationState: 'VERIFIED',
      metadataVerifiedAt: verifiedAt,
      publishedMetadata: publishedMeta,
    });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.data.confirmedFeeLovelace).toBe('185432');
      expect(updated.data.publicationState).toBe('VERIFIED');
      expect(updated.data.metadataVerifiedAt).toBe(verifiedAt);
      expect(updated.data.publishedMetadata).toEqual(publishedMeta);
    }

    // Second operation in a different org via saveOperation
    const op2: StoredOperation = {
      ...makeOperation({ operationId: 'op-meta-2', createdAt: now, updatedAt: now }),
      orgId: 'org-beta',
      details: {
        description: 'Compute inference',
        publishOnChain: false,
      },
      publicationRequested: false,
      publicationState: 'NOT_REQUESTED',
    };
    await store.saveOperation(op2, 'hash-meta-2', 'agent-2');

    const alphaOps = await store.listOperations({ orgId: 'org-alpha' });
    expect(alphaOps).toHaveLength(1);
    expect(alphaOps[0]?.operationId).toBe('op-meta-1');
    expect(alphaOps[0]?.confirmedFeeLovelace).toBe('185432');

    const betaOps = await store.listOperations({ orgId: 'org-beta' });
    expect(betaOps).toHaveLength(1);
    expect(betaOps[0]?.operationId).toBe('op-meta-2');
    expect(betaOps[0]?.details?.description).toBe('Compute inference');

    store.close();
  });

  it('migrates legacy 006 api_credentials (owner/al_own_) via 009_client_and_mission_tokens', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-leash-c03-009-'));
    const dbPath = path.join(tmpDir, 'legacy006.sqlite');
    try {
      const legacyDb = new Database(dbPath);
      legacyDb.exec(`
        CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL);
        CREATE TABLE organizations (org_id TEXT PRIMARY KEY, name TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE api_credentials (
          credential_id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL REFERENCES organizations(org_id),
          kind TEXT NOT NULL CHECK (kind IN ('owner', 'agent')),
          agent_id TEXT,
          token_hash TEXT NOT NULL UNIQUE,
          token_prefix TEXT NOT NULL,
          created_at TEXT NOT NULL,
          revoked_at TEXT
        );
      `);
      legacyDb.prepare(`INSERT INTO organizations VALUES ('fravega', 'Fravega', '2026-01-01', '2026-01-01')`).run();
      legacyDb.prepare(
        `INSERT INTO api_credentials VALUES ('c1', 'fravega', 'owner', NULL, 'hash-old-own', 'al_own_abc…', '2026-01-01', NULL)`,
      ).run();
      legacyDb.close();

      const store = new SqliteMissionStore(dbPath);
      const mig = store.db
        .prepare(`SELECT version FROM schema_migrations WHERE version = ?`)
        .get('009_client_and_mission_tokens') as { version: string } | undefined;
      expect(mig?.version).toBe('009_client_and_mission_tokens');

      // Legacy al_own_ credential migrated to kind='client' and marked revoked
      const creds = store.listCredentials('fravega');
      expect(creds).toHaveLength(1);
      expect(creds[0]?.kind).toBe('client');
      expect(creds[0]?.revokedAt).toBeDefined();
      expect(store.findActiveCredentialByHash('hash-old-own')).toBeNull();

      // New mission credential works
      const mCred = store.issueCredential({
        credentialId: 'c2',
        orgId: 'fravega',
        kind: 'mission',
        missionId: 'm'.repeat(64),
        tokenHash: 'hash-msn-1',
        tokenPrefix: 'al_msn_xyz…',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      expect(mCred.kind).toBe('mission');
      expect(mCred.missionId).toBe('m'.repeat(64));
      expect(store.findActiveCredentialByHash('hash-msn-1')?.kind).toBe('mission');
      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

/**
 * T19 — AL-32: exposure with a fixed clock, expiry, two missions and a duplicated UTxO.
 *
 * AL-32 was that exposure conflated three different magnitudes: what is locked, what can
 * still be spent *right now*, and how large a single payment may be. The audit fixed the
 * acceptance example, and these tests pin exactly that example in lovelace:
 *
 *   10 tADA reserved, 1.5 of continuation, a 2 tADA per-payment cap
 *     -> availableNow 8.5   maxSinglePayment 2
 *   once the clock passes the expiry
 *     -> availableNow 0     maxSinglePayment 0     expiredRecoverable 10
 *
 * The clock is injected (`options.nowMs`), never `Date.now()`: the whole point of AL-32 is
 * that a row can still be ACTIVE after its own expiry, so a test that moved with the wall
 * clock could pass while the bug was present.
 */
describe('T19 · AL-32 exposure with a fixed clock', () => {
  const EXPIRY_MS = 1_765_000_000_000;
  const BEFORE = EXPIRY_MS - 60_000;
  const AFTER = EXPIRY_MS + 1;

  const MISSION_A = 'a'.repeat(64);
  const MISSION_B = 'b'.repeat(64);
  const UTXO_A = 'e'.repeat(64);
  const UTXO_B = 'd'.repeat(64);

  /** The audit's example, to the lovelace. */
  const exampleMission = (overrides: Partial<MissionView> = {}): MissionView =>
    makeMission({
      id: MISSION_A,
      rootId: MISSION_A,
      reserved: '10000000', //  10 tADA locked
      minContinuation: '1500000', // 1.5 tADA that must stay in the UTxO
      spendable: '8500000', // 8.5 tADA = 10 - 1.5
      policy: {
        maxPayment: '2000000', //   2 tADA per payment
        recipients: ['addr_test1_merchant'],
        expiryMs: EXPIRY_MS,
        mayDelegate: false,
        maxDepth: 2,
      },
      utxo: { txHash: UTXO_A, outputIndex: 0 },
      ...overrides,
    });

  it('before the expiry: available 8.5 and a 2 ceiling per payment, which are not the same number', async () => {
    const store = new SqliteMissionStore(':memory:');
    try {
      await store.upsertMission(exampleMission());

      const exposure = computeRiskExposure(store.db, 'devnet', undefined, { nowMs: BEFORE });

      expect(exposure.observedAtMs).toBe(BEFORE);
      expect(exposure.byMission).toHaveLength(1);
      expect(exposure.byMission[0]).toMatchObject({
        missionId: MISSION_A,
        reserved: '10000000',
        availableNow: '8500000',
        maxPayment: '2000000',
        maxSinglePayment: '2000000', // min(cap 2, available 8.5)
        expiredRecoverable: '0',
        expired: false,
        expiryMs: EXPIRY_MS,
      });

      // The three magnitudes are distinct: this is the regression AL-32 describes.
      const m = exposure.byMission[0]!;
      expect(m.reserved).not.toBe(m.availableNow);
      expect(m.availableNow).not.toBe(m.maxSinglePayment);

      expect(exposure.totalReserved).toBe('10000000');
      expect(exposure.totalAvailableNow).toBe('8500000');
      expect(exposure.totalExpiredRecoverable).toBe('0');
      expect(exposure.expiredMissionCount).toBe(0);
    } finally {
      store.close();
    }
  });

  it('after the expiry: spending capacity goes to zero and the full 10 stays recoverable', async () => {
    const store = new SqliteMissionStore(':memory:');
    try {
      // The row is still ACTIVE on purpose: nothing closed it. Only the clock moved.
      await store.upsertMission(exampleMission());

      const exposure = computeRiskExposure(store.db, 'devnet', undefined, { nowMs: AFTER });

      expect(exposure.byMission[0]).toMatchObject({
        missionId: MISSION_A,
        reserved: '10000000',
        spendable: '8500000', // the expiry-blind figure is unchanged...
        availableNow: '0', // ...but nothing can be spent now,
        maxSinglePayment: '0', // and no payment of any size is possible,
        expiredRecoverable: '10000000', // while the whole reserve awaits recovery.
        expired: true,
      });

      expect(exposure.totalAvailableNow).toBe('0');
      expect(exposure.totalExpiredRecoverable).toBe('10000000');
      expect(exposure.expiredMissionCount).toBe(1);
      // Still counted as an active row: it is expired, not closed. Conflating the two is
      // what would hide a reserve that nobody has recovered yet.
      expect(exposure.activeMissionCount).toBe(1);
    } finally {
      store.close();
    }
  });

  it('a second mission and a duplicated UTxO reference aggregate without double counting', async () => {
    const store = new SqliteMissionStore(':memory:');
    try {
      await store.upsertMission(exampleMission());
      await store.upsertMission(
        makeMission({
          id: MISSION_B,
          rootId: MISSION_B,
          reserved: '4000000',
          minContinuation: '1000000',
          spendable: '3000000',
          policy: {
            maxPayment: '1000000',
            recipients: ['addr_test1_merchant'],
            expiryMs: EXPIRY_MS,
            mayDelegate: false,
            maxDepth: 2,
          },
          utxo: { txHash: UTXO_B, outputIndex: 0 },
        }),
      );
      // Same OutRef as mission A, with an absurd amount so that any double counting is
      // unmistakable in the totals rather than a plausible-looking number.
      await store.upsertMission(
        makeMission({
          id: 'c'.repeat(64),
          rootId: 'c'.repeat(64),
          reserved: '999000000',
          spendable: '999000000',
          policy: {
            maxPayment: '999000000',
            recipients: ['addr_test1_merchant'],
            expiryMs: EXPIRY_MS,
            mayDelegate: false,
            maxDepth: 2,
          },
          utxo: { txHash: UTXO_A, outputIndex: 0 },
        }),
      );

      const exposure = computeRiskExposure(store.db, 'devnet', undefined, { nowMs: BEFORE });

      expect(exposure.byMission).toHaveLength(2);
      expect(exposure.activeMissionCount).toBe(2);
      expect(exposure.totalReserved).toBe('14000000'); // 10 + 4, never 999
      expect(exposure.totalAvailableNow).toBe('11500000'); // 8.5 + 3

      // Both missions share the default agent, so this pins the per-agent rule AL-32 asks
      // for: sum the availables, but take the GREATEST of the per-mission min(cap, available)
      // -- a single payment can never be the sum of two missions' ceilings.
      expect(exposure.byAgent).toHaveLength(1);
      expect(exposure.byAgent[0]).toMatchObject({
        availableNow: '11500000',
        maxSinglePayment: '2000000', // max(min(2, 8.5), min(1, 3)) -- not 3
        missionCount: 2,
      });
      expect(exposure.byAgent[0]!.maxSinglePayment).not.toBe('3000000');
    } finally {
      store.close();
    }
  });

  it('one expired and one live mission are reported apart, not netted together', async () => {
    const store = new SqliteMissionStore(':memory:');
    try {
      await store.upsertMission(exampleMission()); // expires at EXPIRY_MS
      await store.upsertMission(
        makeMission({
          id: MISSION_B,
          rootId: MISSION_B,
          reserved: '4000000',
          spendable: '3000000',
          policy: {
            maxPayment: '1000000',
            recipients: ['addr_test1_merchant'],
            expiryMs: EXPIRY_MS + 3_600_000, // still an hour of life
            mayDelegate: false,
            maxDepth: 2,
          },
          utxo: { txHash: UTXO_B, outputIndex: 0 },
        }),
      );

      const exposure = computeRiskExposure(store.db, 'devnet', undefined, { nowMs: AFTER });

      expect(exposure.expiredMissionCount).toBe(1);
      expect(exposure.totalAvailableNow).toBe('3000000'); // only the live one
      expect(exposure.totalExpiredRecoverable).toBe('10000000'); // only the expired one
      // The amount pending recovery is NOT subtracted from, or added to, what can be spent:
      // they answer different questions and are published as different fields.
      expect(exposure.totalReserved).toBe('14000000');
    } finally {
      store.close();
    }
  });
});
