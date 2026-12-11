import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NetworkSchema, PositiveLovelaceSchema } from '../../src/shared/index.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

describe('Contract: Public Network Manifests (config/)', () => {
  for (const net of ['devnet', 'preprod'] as const) {
    it(`validates config/${net}.json structure and ensures zero secrets`, () => {
      const raw = readFileSync(resolve(ROOT_DIR, `config/${net}.json`), 'utf8');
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
  }
});
