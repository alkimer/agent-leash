/**
 * T12 — Deployment manifest, applied script and operational caps must agree.
 *
 * AL-13: `config/<network>.json`, the applied blueprint script, the builder and
 *        `GET /api/manifest` must publish the *same* full values (no abbreviations).
 * AL-12: the published operational caps must be the effective ones, and an operation
 *        just above a cap must never reach the signer.
 * AL-19: unknown config keys and cross-network / cross-mode contradictions fail closed.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertManifestMatchesContext,
  assertWithinOperationalCaps,
  buildNetworkManifest,
  getAppliedMissionScript,
  InMemoryChainProvider,
  loadBlueprint,
  loadNetworkManifestFile,
  LocalKeyRegistry,
  registerTestActorFixtures,
  resolveChainMode,
  resolveNetworkContext,
} from '../../src/chain/index.js';
import { createApp } from '../../src/api/app.js';
import { SqliteMissionStore } from '../../src/storage/index.js';
import { NetworkSchema, PositiveLovelaceSchema, type NetworkManifest } from '../../src/shared/index.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const BLUEPRINT_PATH = resolve(ROOT_DIR, 'blueprint/plutus.json');
const CONFIG_DIR = resolve(ROOT_DIR, 'config');

/** Full, non-abbreviated preprod deployment identity (RT-09 evidence). */
const PREPROD_SCRIPT_HASH = '0dcd746e9d74226b90183715d6db6c9b5fb5e68ef5841e80bb15d6e1';
const PREPROD_SCRIPT_ADDRESS =
  'addr_test1wqxu6arwn46zy6usrqm3t4kmdjd4ld0x3m6cg85qhv2adcge4xw3t';
/** sha256 over `JSON.stringify(blueprintObject)` — the `blueprintHash` manifest field. */
const PREPROD_BLUEPRINT_HASH =
  'eea25dbd13e4c1d2f98edf51d10118a7dd34fd530ab621b600b1b9079c7c39c0';
/** sha256 over the raw bytes of `blueprint/plutus.json` — a *different* representation. */
const BLUEPRINT_FILE_SHA256 =
  '3d417881f70c76e858644a084fb77ad4e4f1d8c0ea64c5a5b748e572d0179799';

describe('Contract: Public Network Manifests (config/)', () => {
  for (const net of ['devnet', 'preprod'] as const) {
    it(`validates config/${net}.json structure and ensures zero secrets`, () => {
      const raw = readFileSync(resolve(CONFIG_DIR, `${net}.json`), 'utf8');
      const manifest = JSON.parse(raw) as Record<string, unknown>;

      expect(NetworkSchema.safeParse(manifest.network).success).toBe(true);
      expect(manifest.network).toBe(net);
      expect(typeof manifest.protocolVersion).toBe('number');
      expect(typeof manifest.networkIdentity).toBe('object');
      expect(manifest.networkIdentity).not.toBeNull();

      const caps = manifest.operationalCaps as Record<string, unknown>;
      expect(caps).toBeDefined();
      expect(PositiveLovelaceSchema.safeParse(caps.maxRootAmountLovelace).success).toBe(true);
      expect(typeof caps.maxDepth).toBe('number');
      expect(Number(caps.maxDepth)).toBeLessThanOrEqual(4);

      const lowerRaw = raw.toLowerCase();
      expect(lowerRaw).not.toContain('mnemonic');
      expect(lowerRaw).not.toContain('privatekey');
      expect(lowerRaw).not.toContain('apikey');
    });

    it(`parses config/${net}.json with the typed strict schema`, () => {
      const parsed = loadNetworkManifestFile(net, CONFIG_DIR);
      expect(parsed.ok).toBe(true);
    });
  }

  it('AL-19: rejects unknown keys and out-of-range caps in a network manifest file', () => {
    const good = JSON.parse(readFileSync(resolve(CONFIG_DIR, 'preprod.json'), 'utf8'));

    const withUnknownKey = { ...good, sponsorMnemonicHint: 'nope' };
    expect(loadNetworkManifestFile('preprod', CONFIG_DIR, withUnknownKey).ok).toBe(false);

    const withBadDepth = {
      ...good,
      operationalCaps: { ...good.operationalCaps, maxDepth: 5 },
    };
    expect(loadNetworkManifestFile('preprod', CONFIG_DIR, withBadDepth).ok).toBe(false);

    const withFloatFee = {
      ...good,
      operationalCaps: { ...good.operationalCaps, maxFeeLovelace: 5_000_000 },
    };
    expect(loadNetworkManifestFile('preprod', CONFIG_DIR, withFloatFee).ok).toBe(false);
  });
});

describe('T12 — applied script, config and manifest publish identical full values', () => {
  it('derives script hash / policy id / address from the applied blueprint script', () => {
    const script = getAppliedMissionScript(BLUEPRINT_PATH);
    expect(script.scriptHash).toBe(PREPROD_SCRIPT_HASH);
    expect(script.policyId).toBe(PREPROD_SCRIPT_HASH);
    expect(script.scriptAddress).toBe(PREPROD_SCRIPT_ADDRESS);
  });

  it('keeps the two blueprint digests distinct and each compared against its own value', () => {
    const fileSha = createHash('sha256')
      .update(readFileSync(BLUEPRINT_PATH))
      .digest('hex');
    expect(fileSha).toBe(BLUEPRINT_FILE_SHA256);

    const objectSha = createHash('sha256')
      .update(JSON.stringify(loadBlueprint(BLUEPRINT_PATH).raw))
      .digest('hex');
    expect(objectSha).toBe(PREPROD_BLUEPRINT_HASH);
    expect(objectSha).not.toBe(fileSha);
  });

  for (const net of ['devnet', 'preprod'] as const) {
    it(`config/${net}.json carries exactly the applied script identity`, () => {
      const parsed = loadNetworkManifestFile(net, CONFIG_DIR);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.data.scriptHash).toBe(PREPROD_SCRIPT_HASH);
      expect(parsed.data.policyId).toBe(PREPROD_SCRIPT_HASH);
      expect(parsed.data.scriptAddress).toBe(PREPROD_SCRIPT_ADDRESS);
      expect(parsed.data.blueprintHash).toBe(PREPROD_BLUEPRINT_HASH);
    });
  }

  it('every chain mode resolves to the same applied script and the same caps', () => {
    for (const mode of ['memory', 'yaci', 'preprod'] as const) {
      const ctx = resolveNetworkContext({
        mode,
        blueprintPath: BLUEPRINT_PATH,
        configDir: CONFIG_DIR,
        env: {},
      });
      expect(ctx.ok, `mode ${mode}`).toBe(true);
      if (!ctx.ok) continue;
      const manifest = buildNetworkManifest(ctx.data);
      expect(manifest.scriptAddress).toBe(PREPROD_SCRIPT_ADDRESS);
      expect(manifest.scriptHash).toBe(PREPROD_SCRIPT_HASH);
      expect(manifest.policyId).toBe(PREPROD_SCRIPT_HASH);
      expect(manifest.blueprintHash).toBe(PREPROD_BLUEPRINT_HASH);
      expect(manifest.operationalCaps.maxRootAmountLovelace).toBe('1000000000');
      expect(manifest.operationalCaps.maxFeeLovelace).toBe('5000000');
      expect(manifest.networkIdentity.protocolMagic).toBe(mode === 'preprod' ? 1 : 42);
    }
  });

  it('resolveNetworkContext(preprod) agrees with config and derives the manifest from it', () => {
    const ctx = resolveNetworkContext({
      mode: 'preprod',
      blueprintPath: BLUEPRINT_PATH,
      configDir: CONFIG_DIR,
      env: {},
    });
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;

    expect(ctx.data.mode).toBe('preprod');
    expect(ctx.data.network).toBe('preprod');
    expect(ctx.data.identity).toEqual({ networkId: 0, protocolMagic: 1 });
    expect(ctx.data.script.scriptHash).toBe(PREPROD_SCRIPT_HASH);
    expect(ctx.data.script.scriptAddress).toBe(PREPROD_SCRIPT_ADDRESS);
    expect(ctx.data.blueprintHash).toBe(PREPROD_BLUEPRINT_HASH);
    expect(ctx.data.blueprintFileSha256).toBe(BLUEPRINT_FILE_SHA256);

    // AL-12: the published caps are the configured ones, not a second hardcoded set.
    const manifest = buildNetworkManifest(ctx.data);
    expect(manifest.scriptHash).toBe(PREPROD_SCRIPT_HASH);
    expect(manifest.policyId).toBe(PREPROD_SCRIPT_HASH);
    expect(manifest.scriptAddress).toBe(PREPROD_SCRIPT_ADDRESS);
    expect(manifest.blueprintHash).toBe(PREPROD_BLUEPRINT_HASH);
    expect(manifest.operationalCaps).toEqual({
      maxRootAmountLovelace: '1000000000',
      maxFeeLovelace: '5000000',
      maxCollateralLovelace: '5000000',
      maxChildrenPerDelegate: 4,
      maxDepth: 4,
      maxRecipients: 16,
    });
    expect(assertManifestMatchesContext(manifest, ctx.data).ok).toBe(true);
  });

  it('detects a manifest whose caps or address contradict the effective context', () => {
    const ctx = resolveNetworkContext({
      mode: 'preprod',
      blueprintPath: BLUEPRINT_PATH,
      configDir: CONFIG_DIR,
      env: {},
    });
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;
    const good = buildNetworkManifest(ctx.data);

    // The pre-remediation `/api/manifest` payload: 50.000 tADA root cap and 2 tADA fee cap.
    const divergentCaps: NetworkManifest = {
      ...good,
      operationalCaps: {
        ...good.operationalCaps,
        maxRootAmountLovelace: '50000000000',
        maxFeeLovelace: '2000000',
      },
    };
    const capsResult = assertManifestMatchesContext(divergentCaps, ctx.data);
    expect(capsResult.ok).toBe(false);
    if (!capsResult.ok) {
      expect(capsResult.error.message).toContain('maxRootAmountLovelace');
      expect(capsResult.error.message).toContain('maxFeeLovelace');
    }

    // The pre-remediation hardcoded simulator address (…t2kla).
    const divergentAddress: NetworkManifest = {
      ...good,
      scriptAddress: 'addr_test1wqag3rt979nep9g2wtdwu8mr4gz6m4kjdpp5zp705km8wys6t2kla',
    };
    const addrResult = assertManifestMatchesContext(divergentAddress, ctx.data);
    expect(addrResult.ok).toBe(false);
    if (!addrResult.ok) {
      expect(addrResult.error.message).toContain('scriptAddress');
    }
  });
});

describe('T12 — chain mode / network resolution fails closed', () => {
  it('accepts only memory | yaci | preprod and never silently falls back to memory', () => {
    expect(resolveChainMode('memory')).toMatchObject({ ok: true, data: 'memory' });
    expect(resolveChainMode('yaci')).toMatchObject({ ok: true, data: 'yaci' });
    expect(resolveChainMode('preprod')).toMatchObject({ ok: true, data: 'preprod' });
    // `devnet` is the documented legacy spelling of `yaci`.
    expect(resolveChainMode('devnet')).toMatchObject({ ok: true, data: 'yaci' });

    for (const bad of ['', undefined, 'MEMORY', 'prepod', 'local', 'testnet']) {
      expect(resolveChainMode(bad).ok).toBe(false);
    }
  });

  it('forbids mainnet and every other real network in this MVP', () => {
    for (const bad of ['mainnet', 'preview', 'sanchonet']) {
      const res = resolveChainMode(bad);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe('MAINNET_BLOCKED');
      }
    }
  });

  it('rejects a NETWORK / CHAIN_MODE contradiction at startup', () => {
    // Observed in the repository `.env`: CHAIN_MODE=preprod with a stale NETWORK=devnet.
    const res = resolveNetworkContext({
      mode: 'preprod',
      blueprintPath: BLUEPRINT_PATH,
      configDir: CONFIG_DIR,
      env: { NETWORK: 'devnet', CARDANO_NETWORK: 'preprod' },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.message).toContain('NETWORK');
    }
  });

  it('rejects a manifest file whose script identity is not the applied script', () => {
    const good = JSON.parse(readFileSync(resolve(CONFIG_DIR, 'preprod.json'), 'utf8'));
    const res = resolveNetworkContext({
      mode: 'preprod',
      blueprintPath: BLUEPRINT_PATH,
      configDir: CONFIG_DIR,
      env: {},
      manifestOverride: {
        ...good,
        scriptAddress: 'addr_test1wqag3rt979nep9g2wtdwu8mr4gz6m4kjdpp5zp705km8wys6t2kla',
      },
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.message).toContain('scriptAddress');
    }
  });
});

describe('T12 — operational caps are enforced before signing (AL-12)', () => {
  const caps = {
    maxRootAmountLovelace: '1000000000',
    maxFeeLovelace: '5000000',
    maxCollateralLovelace: '5000000',
    maxChildrenPerDelegate: 4,
    maxDepth: 4,
    maxRecipients: 16,
  } as const;

  it('accepts amounts exactly at the cap', () => {
    expect(
      assertWithinOperationalCaps(
        {
          rootAmountLovelace: '1000000000',
          feeLovelace: '5000000',
          collateralLovelace: '5000000',
        },
        caps,
      ).ok,
    ).toBe(true);
  });

  it('rejects an amount one lovelace above each cap', () => {
    const fee = assertWithinOperationalCaps({ feeLovelace: '5000001' }, caps);
    expect(fee.ok).toBe(false);
    if (!fee.ok) expect(fee.error.message).toContain('5000001');

    const collateral = assertWithinOperationalCaps({ collateralLovelace: '5000001' }, caps);
    expect(collateral.ok).toBe(false);

    const root = assertWithinOperationalCaps({ rootAmountLovelace: '1000000001' }, caps);
    expect(root.ok).toBe(false);
    if (!root.ok) expect(root.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects the 50.000 tADA root budget the pre-remediation manifest advertised', () => {
    expect(assertWithinOperationalCaps({ rootAmountLovelace: '50000000000' }, caps).ok).toBe(false);
  });
});

describe('T12 — GET /api/manifest matches the applied script', () => {
  let baseUrl = '';
  let closeServer: () => Promise<void>;
  let store: SqliteMissionStore;

  beforeAll(async () => {
    const chain = new InMemoryChainProvider({
      network: 'devnet',
      initialTimeMs: 1_700_000_000_000,
    });
    const registry = new LocalKeyRegistry();
    registerTestActorFixtures(registry);
    store = new SqliteMissionStore(':memory:');
    // No script* dependency injected on purpose: the API must still publish the
    // applied-script identity instead of a hardcoded simulator default (AL-13).
    const app = createApp({ network: 'devnet', mode: 'memory', chain, store, registry });
    await new Promise<void>((done) => {
      const server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        closeServer = () =>
          new Promise<void>((res, rej) => server.close((e) => (e ? rej(e) : res())));
        done();
      });
    });
  });

  afterAll(async () => {
    await closeServer?.();
    store?.close();
  });

  it('publishes the full applied script address, policy id and blueprint hash', async () => {
    const res = await fetch(`${baseUrl}/api/manifest`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; data: NetworkManifest };
    expect(body.ok).toBe(true);

    expect(body.data.scriptAddress).toBe(PREPROD_SCRIPT_ADDRESS);
    expect(body.data.scriptHash).toBe(PREPROD_SCRIPT_HASH);
    expect(body.data.policyId).toBe(PREPROD_SCRIPT_HASH);
    expect(body.data.blueprintHash).toBe(PREPROD_BLUEPRINT_HASH);
  });
});
