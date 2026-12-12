import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT_DIR = resolve(import.meta.dirname, '../../..');

describe('Integration: G0 Workspace Coherence (C00 + C01 + C09 + C10)', () => {
  it('verifies .env.example declares the three network labels and the keys, without secrets', () => {
    const envExamplePath = resolve(ROOT_DIR, '.env.example');
    expect(existsSync(envExamplePath)).toBe(true);

    const content = readFileSync(envExamplePath, 'utf8');
    // Decision 4 of the 12/12 brief: three unambiguous, separate network labels
    // (`memory` | `yaci` | `preprod`), no silent fallback. The template must
    // document all three and preselect one of them — never the legacy `devnet`,
    // which `dev.sh` now rejects as unknown.
    const chainMode = /^CHAIN_MODE=(.*)$/m.exec(content)?.[1]?.trim();
    expect(['memory', 'yaci', 'preprod']).toContain(chainMode);
    for (const label of ['memory', 'yaci', 'preprod']) {
      expect(content, `.env.example must document the '${label}' profile`).toContain(label);
    }
    expect(content).not.toMatch(/^CHAIN_MODE=devnet\s*$/m);
    expect(content).toContain('INDEXER_URL=');
    expect(content).toContain('DEMETER_API_KEY=');
    expect(content).toContain('DEPLOYMENT_MANIFEST=');
    expect(content).toContain('X402_ENABLED=false');
    expect(content).not.toMatch(/DEMETER_API_KEY=.{8,}/);
  });

  it('verifies on-chain/aiken.toml pins Plutus V3 and ContractsLibrary', () => {
    const aikenToml = readFileSync(resolve(ROOT_DIR, 'on-chain/aiken.toml'), 'utf8');
    expect(aikenToml).toContain('plutus = "v3"');
    expect(aikenToml).toContain('contracts-library-aiken');
  });

  it('verifies on-chain/validators/mission.ak, policy.ak and types.ak exist with expected G0/G1 exports', () => {
    const typesAk = readFileSync(resolve(ROOT_DIR, 'on-chain/lib/mission/types.ak'), 'utf8');
    const policyAk = readFileSync(resolve(ROOT_DIR, 'on-chain/lib/mission/policy.ak'), 'utf8');
    const missionAk = readFileSync(resolve(ROOT_DIR, 'on-chain/validators/mission.ak'), 'utf8');

    expect(typesAk).toContain('pub type MissionDatum');
    expect(typesAk).toContain('pub type SpendRedeemer');
    expect(typesAk).toContain('pub type MintRedeemer');
    expect(policyAk).toContain('contracts_library/authorization');
    expect(missionAk).toContain('validator mission');
  });

  it('verifies all parallel module CLAUDE.md files are present', () => {
    const expectedClaudeDocs = [
      'on-chain/CLAUDE.md',
      'devnet/CLAUDE.md',
      'config/CLAUDE.md',
      'off-chain/src/shared/CLAUDE.md',
      'off-chain/src/chain/CLAUDE.md',
      'off-chain/src/storage/CLAUDE.md',
      'off-chain/src/api/CLAUDE.md',
      'off-chain/src/services/CLAUDE.md',
      'off-chain/src/mcp/CLAUDE.md',
      'off-chain/src/cli/CLAUDE.md',
      'off-chain/frontend/CLAUDE.md',
      'off-chain/provider/CLAUDE.md',
      'off-chain/tests/CLAUDE.md',
    ];

    for (const relPath of expectedClaudeDocs) {
      expect(existsSync(resolve(ROOT_DIR, relPath)), `Missing ${relPath}`).toBe(true);
    }
  });
});
