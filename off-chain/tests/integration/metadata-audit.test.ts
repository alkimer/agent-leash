import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import {
  HdSponsorManager,
  InMemoryChainProvider,
  LocalKeyRegistry,
  TEST_DISTRIBUTOR,
  buildTopUpTx,
  encodeEnterpriseTestnetAddress,
  registerTestActorFixtures,
  signAsSponsor,
} from '../../src/chain/index.js';
import { DEFAULT_FUTURE_EXPIRY_MS, TEST_ACTORS } from '../../src/cli/fixtures.js';
import type {
  ClientWalletsView,
  MissionView,
  Operation,
} from '../../src/shared/index.js';
import { SqliteMissionStore } from '../../src/storage/index.js';

const OWNER_B_KEY_HASH = '00000099' + '33'.repeat(24);
const OWNER_B_ADDRESS = encodeEnterpriseTestnetAddress(OWNER_B_KEY_HASH);

function padUtf8ToExactBytes(prefix: string, targetBytes: number): string {
  const currentBytes = Buffer.byteLength(prefix, 'utf8');
  if (currentBytes > targetBytes) {
    throw new Error(`Prefix already exceeds ${targetBytes} UTF-8 bytes (${currentBytes})`);
  }
  return prefix + 'a'.repeat(targetBytes - currentBytes);
}

describe('Integration: Metadata & Audit (MD-T01..MD-T27)', () => {
  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let store: SqliteMissionStore;
  let chain: InMemoryChainProvider;
  let hdSponsor: HdSponsorManager;

  let orgASponsorAddress = '';
  let orgBSponsorAddress = '';
  let orgARootId = '';
  let orgBRootId = '';

  const orgARootBudget = 120_000_000n;
  const orgBRootBudget = 50_000_000n;
  const payAmount = 2_000_000n;

  async function requestJson<T>(
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: T }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: (await res.json()) as T };
  }

  const getJson = <T>(path: string) => requestJson<T>('GET', path);
  const postJson = <T>(path: string, body: unknown) => requestJson<T>('POST', path, body);
  const patchJson = <T>(path: string, body: unknown) => requestJson<T>('PATCH', path, body);

  beforeAll(async () => {
    chain = new InMemoryChainProvider({
      network: 'devnet',
      initialTimeMs: 1_700_000_000_000,
    });

    chain.seedAddressUtxo(TEST_DISTRIBUTOR.address, '5000000000000');
    chain.seedAddressUtxo(TEST_ACTORS.O.address, '300000000000');
    chain.seedAddressUtxo(OWNER_B_ADDRESS, '200000000000');

    const registry = new LocalKeyRegistry();
    registerTestActorFixtures(registry);
    registry.registerActor({
      id: 'O_B',
      role: 'owner',
      label: 'Org B Owner (TEST ONLY)',
      keyHash: OWNER_B_KEY_HASH,
      address: OWNER_B_ADDRESS,
    });

    hdSponsor = new HdSponsorManager({
      defaultNetwork: 'devnet',
      defaultRootRef: 'metadata-audit-test-root',
    });

    store = new SqliteMissionStore(':memory:');

    await store.linkClientTreasury({
      orgId: 'org-a',
      network: 'devnet',
      ownerPkh: TEST_ACTORS.O.keyHash,
      returnAddress: TEST_ACTORS.O.address,
    });
    const sponsorA = await store.ensureSponsorWallet({
      orgId: 'org-a',
      network: 'devnet',
      rootRef: 'metadata-audit-test-root',
      deriveFn: (accountIndex) => {
        const acct = hdSponsor.derivePublicAccount(
          'devnet',
          'metadata-audit-test-root',
          accountIndex,
        );
        return { sponsorAddress: acct.address, sponsorPkh: acct.keyHash };
      },
    });
    orgASponsorAddress = sponsorA.sponsorAddress;

    await store.linkClientTreasury({
      orgId: 'org-b',
      network: 'devnet',
      ownerPkh: OWNER_B_KEY_HASH,
      returnAddress: OWNER_B_ADDRESS,
    });
    const sponsorB = await store.ensureSponsorWallet({
      orgId: 'org-b',
      network: 'devnet',
      rootRef: 'metadata-audit-test-root',
      deriveFn: (accountIndex) => {
        const acct = hdSponsor.derivePublicAccount(
          'devnet',
          'metadata-audit-test-root',
          accountIndex,
        );
        return { sponsorAddress: acct.address, sponsorPkh: acct.keyHash };
      },
    });
    orgBSponsorAddress = sponsorB.sponsorAddress;

    // Seed sponsor UTxOs for both orgs
    chain.seedAddressUtxo(orgASponsorAddress, '50000000000');
    chain.seedAddressUtxo(orgBSponsorAddress, '50000000000');

    const app = createApp({
      network: 'devnet',
      mode: 'memory',
      chain,
      store,
      registry,
      sponsorManager: hdSponsor,
    });

    await new Promise<void>((resolve) => {
      const server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        closeServer = () => new Promise((res) => server.close(() => res()));
        resolve();
      });
    });

    // Create root mission for org-a
    const rootARes = await postJson<{
      ok: boolean;
      data: { operation: Operation; mission: MissionView };
    }>('/api/missions/root', {
      operationId: randomUUID(),
      ownerAddress: TEST_ACTORS.O.address,
      agentId: 'A',
      amount: orgARootBudget.toString(),
      policy: {
        maxPayment: '10000000',
        recipients: [TEST_ACTORS.V.address, TEST_ACTORS.V2.address],
        expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
        mayDelegate: true,
        maxDepth: 2,
      },
    });
    expect(rootARes.status).toBe(201);
    orgARootId = rootARes.json.data.mission.id;

    // Create root mission for org-b
    const rootBRes = await postJson<{
      ok: boolean;
      data: { operation: Operation; mission: MissionView };
    }>('/api/missions/root?orgId=org-b', {
      operationId: randomUUID(),
      ownerAddress: TEST_ACTORS.O.address,
      agentId: 'B',
      amount: orgBRootBudget.toString(),
      policy: {
        maxPayment: '10000000',
        recipients: [TEST_ACTORS.V.address],
        expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
        mayDelegate: false,
        maxDepth: 0,
      },
    });
    expect(rootBRes.status).toBe(201);
    orgBRootId = rootBRes.json.data.mission.id;
  });

  afterAll(async () => {
    if (closeServer) await closeServer();
    store?.close();
  });

  it('MD-T01/02/03: PAY with valid description + optionals persists; whitespace or CR/LF description rejected (400 VALIDATION_ERROR)', async () => {
    // MD-T02: whitespace-only description -> 400 VALIDATION_ERROR
    const emptyDescRes = await postJson<{
      ok: boolean;
      error: { code: string; message: string };
    }>(`/api/missions/${orgARootId}/pay`, {
      operationId: randomUUID(),
      recipient: TEST_ACTORS.V.address,
      amount: payAmount.toString(),
      details: {
        description: '   \t  ',
      },
    });
    expect(emptyDescRes.status).toBe(400);
    expect(emptyDescRes.json.ok).toBe(false);
    expect(emptyDescRes.json.error.code).toBe('VALIDATION_ERROR');

    // MD-T02: CR/LF in description -> 400 VALIDATION_ERROR
    const crlfDescRes = await postJson<{
      ok: boolean;
      error: { code: string; message: string };
    }>(`/api/missions/${orgARootId}/pay`, {
      operationId: randomUUID(),
      recipient: TEST_ACTORS.V.address,
      amount: payAmount.toString(),
      details: {
        description: 'Valid prefix\nInjected line',
      },
    });
    expect(crlfDescRes.status).toBe(400);
    expect(crlfDescRes.json.ok).toBe(false);
    expect(crlfDescRes.json.error.code).toBe('VALIDATION_ERROR');

    // MD-T01 + MD-T03: valid description without optionals
    const opIdMinimal = randomUUID();
    const minimalRes = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${orgARootId}/pay`,
      {
        operationId: opIdMinimal,
        recipient: TEST_ACTORS.V.address,
        amount: payAmount.toString(),
        details: {
          description: 'Pago por API meteorológica',
        },
      },
    );
    expect(minimalRes.status).toBe(200);
    expect(minimalRes.json.ok).toBe(true);
    expect(minimalRes.json.data.paymentState).toBe('CONFIRMED');
    expect(minimalRes.json.data.details).toEqual({
      description: 'Pago por API meteorológica',
      publishOnChain: false,
    });

    // MD-T03: valid description with all optionals (category, reference, provider, invoiceId)
    const opIdFull = randomUUID();
    const fullRes = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${orgARootId}/pay`,
      {
        operationId: opIdFull,
        recipient: TEST_ACTORS.V.address,
        amount: payAmount.toString(),
        details: {
          description: 'Suscripción mensual de imágenes satelitales',
          category: 'data-acquisition',
          reference: 'ORD-2026-0042',
          provider: 'GeoSat Corp',
          invoiceId: 'INV-998877',
          publishOnChain: false,
        },
      },
    );
    expect(fullRes.status).toBe(200);
    expect(fullRes.json.ok).toBe(true);
    expect(fullRes.json.data.details).toEqual({
      description: 'Suscripción mensual de imágenes satelitales',
      category: 'data-acquisition',
      reference: 'ORD-2026-0042',
      provider: 'GeoSat Corp',
      invoiceId: 'INV-998877',
      publishOnChain: false,
    });

    const fetched = await getJson<{ ok: boolean; data: Operation }>(
      `/api/operations/${opIdFull}`,
    );
    expect(fetched.status).toBe(200);
    expect(fetched.json.data.details?.invoiceId).toBe('INV-998877');
    expect(fetched.json.data.details?.provider).toBe('GeoSat Corp');
  });

  it('MD-T04/05/06: UTF-8 byte validation with accents & emojis accepts 52 bytes (64 with prefix) and rejects 53 bytes without truncation', async () => {
    // Ensure allow_onchain_metadata is enabled
    const enableCfg = await patchJson<{ ok: boolean; data: { key: string; value: string } }>(
      '/api/config',
      { key: 'allow_onchain_metadata', value: 'true' },
    );
    expect(enableCfg.status).toBe(200);

    const basePhrase = 'Análisis satelital 🛰️';
    const exact52 = padUtf8ToExactBytes(basePhrase, 52);
    const exact53 = padUtf8ToExactBytes(basePhrase, 53);
    expect(Buffer.byteLength(exact52, 'utf8')).toBe(52);
    expect(Buffer.byteLength(`description:${exact52}`, 'utf8')).toBe(64);
    expect(Buffer.byteLength(exact53, 'utf8')).toBe(53);

    // MD-T05/06: 52 UTF-8 bytes succeeds
    const okRes = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${orgARootId}/pay`,
      {
        operationId: randomUUID(),
        recipient: TEST_ACTORS.V.address,
        amount: payAmount.toString(),
        details: {
          description: 'Compra de telemetría con emoji',
          publishOnChain: true,
          publicDescription: exact52,
        },
      },
    );
    expect(okRes.status).toBe(200);
    expect(okRes.json.ok).toBe(true);
    expect(okRes.json.data.publicationState).toBe('VERIFIED');
    const msg = okRes.json.data.publishedMetadata?.['674']?.msg ?? [];
    const descLine = msg.find((line) => line.startsWith('description:'));
    expect(descLine).toBe(`description:${exact52}`);
    expect(Buffer.byteLength(descLine!, 'utf8')).toBe(64);
    for (const line of msg) {
      expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(64);
    }

    // MD-T04/06: 53 UTF-8 bytes fails with 400 VALIDATION_ERROR (no silent truncation)
    const overRes = await postJson<{
      ok: boolean;
      error: { code: string; message: string };
    }>(`/api/missions/${orgARootId}/pay`, {
      operationId: randomUUID(),
      recipient: TEST_ACTORS.V.address,
      amount: payAmount.toString(),
      details: {
        description: 'Compra de telemetría excedida',
        publishOnChain: true,
        publicDescription: exact53,
      },
    });
    expect(overRes.status).toBe(400);
    expect(overRes.json.ok).toBe(false);
    expect(overRes.json.error.code).toBe('VALIDATION_ERROR');

    // MD-T04: description > 240 UTF-8 bytes fails with 400 VALIDATION_ERROR
    const overDesc = padUtf8ToExactBytes('Descripción larga con acentó ', 241);
    const overDescRes = await postJson<{
      ok: boolean;
      error: { code: string; message: string };
    }>(`/api/missions/${orgARootId}/pay`, {
      operationId: randomUUID(),
      recipient: TEST_ACTORS.V.address,
      amount: payAmount.toString(),
      details: {
        description: overDesc,
      },
    });
    expect(overDescRes.status).toBe(400);
    expect(overDescRes.json.ok).toBe(false);
    expect(overDescRes.json.error.code).toBe('VALIDATION_ERROR');
  });

  it('MD-T07/08/09/10: Privacy by default, config gate (403 FORBIDDEN), publicDescription required (400), and private fields never in publishedMetadata', async () => {
    // MD-T07: publishOnChain=false -> NOT_REQUESTED and no publishedMetadata / no on-chain 674
    const privateRes = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${orgARootId}/pay`,
      {
        operationId: randomUUID(),
        recipient: TEST_ACTORS.V.address,
        amount: payAmount.toString(),
        details: {
          description: 'Pago privado de consultoría',
          provider: 'Private Vendor LLC',
          invoiceId: 'SECRET-INV-001',
          publishOnChain: false,
        },
      },
    );
    expect(privateRes.status).toBe(200);
    expect(privateRes.json.data.publicationState).toBe('NOT_REQUESTED');
    expect(privateRes.json.data.publishedMetadata).toBeUndefined();
    const privateTx = await chain.getConfirmedTx(privateRes.json.data.txHash!);
    expect(privateTx).not.toBeNull();
    expect(privateTx?.metadata).toBeUndefined();

    // MD-T09: publishOnChain=true without publicDescription -> 400 VALIDATION_ERROR
    const missingPubDescRes = await postJson<{
      ok: boolean;
      error: { code: string; message: string };
    }>(`/api/missions/${orgARootId}/pay`, {
      operationId: randomUUID(),
      recipient: TEST_ACTORS.V.address,
      amount: payAmount.toString(),
      details: {
        description: 'Pago sin texto público',
        publishOnChain: true,
      },
    });
    expect(missingPubDescRes.status).toBe(400);
    expect(missingPubDescRes.json.ok).toBe(false);
    expect(missingPubDescRes.json.error.code).toBe('VALIDATION_ERROR');

    // MD-T08: allow_onchain_metadata = 'false' -> publishOnChain=true rejected with 403 FORBIDDEN
    const disableCfg = await patchJson<{ ok: boolean; data: { key: string; value: string } }>(
      '/api/config',
      { key: 'allow_onchain_metadata', value: 'false' },
    );
    expect(disableCfg.status).toBe(200);
    expect(disableCfg.json.data.value).toBe('false');

    const forbiddenRes = await postJson<{
      ok: boolean;
      error: { code: string; message: string };
    }>(`/api/missions/${orgARootId}/pay`, {
      operationId: randomUUID(),
      recipient: TEST_ACTORS.V.address,
      amount: payAmount.toString(),
      details: {
        description: 'Intento de publicación bloqueado por política',
        publishOnChain: true,
        publicDescription: 'Pago público no autorizado',
      },
    });
    expect(forbiddenRes.status).toBe(403);
    expect(forbiddenRes.json.ok).toBe(false);
    expect(forbiddenRes.json.error.code).toBe('FORBIDDEN');

    // Re-enable allow_onchain_metadata = 'true' for MD-T10
    const reenableCfg = await patchJson<{ ok: boolean; data: { key: string; value: string } }>(
      '/api/config',
      { key: 'allow_onchain_metadata', value: 'true' },
    );
    expect(reenableCfg.status).toBe(200);

    // MD-T10: publishOnChain=true publishes publicDescription + category/reference/provider/invoiceId
    const opIdPublic = randomUUID();
    const publicRes = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${orgARootId}/pay`,
      {
        operationId: opIdPublic,
        recipient: TEST_ACTORS.V.address,
        amount: payAmount.toString(),
        details: {
          description: 'Pago confidencial interno',
          category: 'cloud-compute',
          reference: 'REF-PUBLIC-77',
          provider: 'Cloud SA',
          invoiceId: 'INV-PUBLIC-9001',
          publishOnChain: true,
          publicDescription: 'Servicio de cómputo',
        },
      },
    );
    expect(publicRes.status).toBe(200);
    expect(publicRes.json.data.publicationState).toBe('VERIFIED');
    const serializedMeta = JSON.stringify(publicRes.json.data.publishedMetadata);
    expect(serializedMeta).toContain('Agent-Leash');
    expect(serializedMeta).toContain(`operation:${opIdPublic}`);
    expect(serializedMeta).toContain('type:PAY');
    expect(serializedMeta).toContain('description:Servicio de cómputo');
    expect(serializedMeta).toContain('category:cloud-compute');
    expect(serializedMeta).toContain('reference:REF-PUBLIC-77');
    expect(serializedMeta).toContain('provider:Cloud SA');
    expect(serializedMeta).toContain('invoiceId:INV-PUBLIC-9001');
    expect(serializedMeta).not.toContain('Pago confidencial interno');
  });

  it('MD-T17/18: Idempotency replay returns same operation; changing description or publishOnChain returns 409 IDEMPOTENCY_CONFLICT', async () => {
    const opId = randomUUID();
    const payload = {
      operationId: opId,
      recipient: TEST_ACTORS.V.address,
      amount: payAmount.toString(),
      details: {
        description: 'Pago idempotente original',
        publishOnChain: false,
      },
    };

    const first = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${orgARootId}/pay`,
      payload,
    );
    expect(first.status).toBe(200);
    expect(first.json.data.paymentState).toBe('CONFIRMED');

    // MD-T17: exact replay returns same operation without executing a second payment
    const replay = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${orgARootId}/pay`,
      payload,
    );
    expect(replay.status).toBe(200);
    expect(replay.json.data.operationId).toBe(opId);
    expect(replay.json.data.txHash).toBe(first.json.data.txHash);

    // MD-T18: same operationId with different description -> 409 IDEMPOTENCY_CONFLICT
    const diffDesc = await postJson<{
      ok: boolean;
      error: { code: string; message: string };
    }>(`/api/missions/${orgARootId}/pay`, {
      ...payload,
      details: {
        description: 'Descripción modificada',
        publishOnChain: false,
      },
    });
    expect(diffDesc.status).toBe(409);
    expect(diffDesc.json.ok).toBe(false);
    expect(diffDesc.json.error.code).toBe('IDEMPOTENCY_CONFLICT');

    // MD-T18: same operationId with different publishOnChain -> 409 IDEMPOTENCY_CONFLICT
    const diffPub = await postJson<{
      ok: boolean;
      error: { code: string; message: string };
    }>(`/api/missions/${orgARootId}/pay`, {
      ...payload,
      details: {
        description: 'Pago idempotente original',
        publishOnChain: true,
        publicDescription: 'Cambio de publicación',
      },
    });
    expect(diffPub.status).toBe(409);
    expect(diffPub.json.ok).toBe(false);
    expect(diffPub.json.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('MD-T22/24/27: Cross-org isolation, legacy PAY without details, and Sovereign Close without details or sponsor', async () => {
    // Execute a PAY on org-b so both orgs have operations
    const orgBPayOpId = randomUUID();
    const orgBPay = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${orgBRootId}/pay`,
      {
        operationId: orgBPayOpId,
        recipient: TEST_ACTORS.V.address,
        amount: payAmount.toString(),
        details: {
          description: 'Operación exclusiva de org-b',
          invoiceId: 'ORG-B-SECRET',
        },
      },
    );
    expect(orgBPay.status).toBe(200);
    expect(orgBPay.json.data.orgId).toBe('org-b');

    // MD-T22: Cross-org isolation on GET /api/operations?orgId=org-a vs org-b
    const [opsARes, opsBRes] = await Promise.all([
      getJson<{ ok: boolean; data: Operation[] }>('/api/operations?orgId=org-a'),
      getJson<{ ok: boolean; data: Operation[] }>('/api/operations?orgId=org-b'),
    ]);
    expect(opsARes.status).toBe(200);
    expect(opsBRes.status).toBe(200);

    const opsA = opsARes.json.data;
    const opsB = opsBRes.json.data;
    expect(opsA.length).toBeGreaterThan(0);
    expect(opsB.length).toBeGreaterThan(0);
    expect(opsA.every((op) => op.orgId === 'org-a')).toBe(true);
    expect(opsB.every((op) => op.orgId === 'org-b')).toBe(true);
    expect(opsA.some((op) => op.operationId === orgBPayOpId)).toBe(false);
    expect(opsB.some((op) => op.missionId === orgARootId)).toBe(false);

    // MD-T24: Legacy PAY without details succeeds
    const legacyPay = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${orgARootId}/pay`,
      {
        operationId: randomUUID(),
        recipient: TEST_ACTORS.V2.address,
        amount: payAmount.toString(),
      },
    );
    expect(legacyPay.status).toBe(200);
    expect(legacyPay.json.data.paymentState).toBe('CONFIRMED');
    expect(legacyPay.json.data.details).toBeUndefined();
    expect(legacyPay.json.data.publicationState).toBe('NOT_REQUESTED');

    // MD-T27: Drain org-a sponsor UTxOs to 0, then Sovereign Close without details succeeds
    const sponsorUtxos = await chain.listAddressUtxos(orgASponsorAddress);
    if (sponsorUtxos.length > 0) {
      const totalSponsorLovelace = sponsorUtxos.reduce(
        (sum, u) => sum + BigInt(u.lovelace),
        0n,
      );
      const drainFee = 200_000n;
      const sponsorAcct = hdSponsor.derivePublicAccount(
        'devnet',
        'metadata-audit-test-root',
        1,
      );
      const drainRegistry = new LocalKeyRegistry();
      drainRegistry.registerActor({
        actorId: 'sponsor:org-a:drain',
        role: 'sponsor',
        keyHash: sponsorAcct.keyHash,
        address: sponsorAcct.address,
        keyTag: 'drain-test',
      });
      const builtDrain = await buildTopUpTx({
        chain,
        network: 'devnet',
        distributorAddress: orgASponsorAddress,
        distributorPkh: sponsorAcct.keyHash,
        treasuryAddress: TEST_DISTRIBUTOR.address,
        treasuryLovelace: (totalSponsorLovelace - drainFee).toString(),
        sponsorLovelace: '0',
        topupId: `drain-${randomUUID()}`,
        feeLovelace: drainFee.toString(),
      });
      expect(builtDrain.ok).toBe(true);
      if (builtDrain.ok) {
        const signedDrain = signAsSponsor(
          builtDrain.data.txCbor,
          'sponsor:org-a:drain',
          drainRegistry,
        );
        expect(signedDrain.ok).toBe(true);
        if (signedDrain.ok) {
          await chain.submit(signedDrain.data.txCbor);
        }
      }
    }

    expect(await chain.listAddressUtxos(orgASponsorAddress)).toHaveLength(0);

    const walletsBeforeClose = await getJson<{ ok: boolean; data: ClientWalletsView }>(
      '/api/client/wallets?orgId=org-a',
    );
    const treasuryBeforeClose = BigInt(
      walletsBeforeClose.json.data.treasury.confirmedLovelace,
    );

    const closeRes = await postJson<{ ok: boolean; data: Operation }>(
      `/api/missions/${orgARootId}/close`,
      {
        operationId: randomUUID(),
        mode: 'sovereign',
      },
    );
    expect(closeRes.status).toBe(200);
    expect(closeRes.json.ok).toBe(true);
    expect(closeRes.json.data.paymentState).toBe('CONFIRMED');

    const walletsAfterClose = await getJson<{ ok: boolean; data: ClientWalletsView }>(
      '/api/client/wallets?orgId=org-a',
    );
    const treasuryAfterClose = BigInt(
      walletsAfterClose.json.data.treasury.confirmedLovelace,
    );
    expect(treasuryAfterClose).toBeGreaterThan(treasuryBeforeClose);
  });
});
