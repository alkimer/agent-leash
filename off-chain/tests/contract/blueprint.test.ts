import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadBlueprint } from '../../src/chain/index.js';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');
const BLUEPRINT_PATH = resolve(ROOT_DIR, 'blueprint/plutus.json');

describe('Contract: CIP-57 Blueprint (blueprint/plutus.json)', () => {
  it('exists on disk and parses as a valid CIP-57 v3 blueprint', () => {
    expect(existsSync(BLUEPRINT_PATH)).toBe(true);

    const raw = JSON.parse(readFileSync(BLUEPRINT_PATH, 'utf8')) as {
      preamble?: {
        title?: string;
        plutusVersion?: string;
        compiler?: { name?: string; version?: string };
      };
      validators?: Array<{
        title?: string;
        hash?: string;
        compiledCode?: string;
        datum?: unknown;
        redeemer?: unknown;
      }>;
      definitions?: Record<string, unknown>;
    };

    expect(raw.preamble).toBeDefined();
    expect(raw.preamble?.plutusVersion).toBe('v3');
    expect(raw.preamble?.compiler?.name).toBe('Aiken');
    expect(Array.isArray(raw.validators)).toBe(true);
    expect(typeof raw.definitions).toBe('object');
    expect(raw.definitions).not.toBeNull();
  });

  it('includes the mission validator with spend and mint purposes', () => {
    const raw = JSON.parse(readFileSync(BLUEPRINT_PATH, 'utf8')) as {
      validators: Array<{
        title: string;
        hash: string;
        compiledCode: string;
        datum?: unknown;
        redeemer?: unknown;
      }>;
    };

    const missionSpend = raw.validators.find((v) => v.title === 'mission.mission.spend');
    const missionMint = raw.validators.find((v) => v.title === 'mission.mission.mint');

    expect(missionSpend).toBeDefined();
    expect(missionMint).toBeDefined();

    for (const v of [missionSpend!, missionMint!]) {
      expect(v.hash).toMatch(/^[0-9a-f]{56}$/i);
      expect(typeof v.compiledCode).toBe('string');
      expect(v.compiledCode.length).toBeGreaterThan(0);
      expect(v.redeemer).toBeDefined();
    }

    expect(missionSpend?.datum).toBeDefined();
    expect(missionSpend?.hash).toBe(missionMint?.hash);
  });

  it('loads cleanly via C02 loadBlueprint()', () => {
    const loaded = loadBlueprint(BLUEPRINT_PATH);
    expect(loaded.loaded).toBe(true);
    expect(loaded.source).toBe('disk');
    expect(loaded.validators.length).toBeGreaterThan(0);
    expect(loaded.scriptHash).toMatch(/^[0-9a-f]{56}$/i);

    const titles = loaded.validators.map((v) => v.title);
    expect(titles).toContain('mission.mission.spend');
    expect(titles).toContain('mission.mission.mint');

    const defaultLoaded = loadBlueprint();
    expect(defaultLoaded.loaded).toBe(true);
  });
});
