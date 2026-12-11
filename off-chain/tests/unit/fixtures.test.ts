import { describe, expect, it } from 'vitest';
import {
  BASELINE_ROOT_MISSION,
  CHILD_DELEGATION_FIXTURES,
  createBaselineRootMission,
  FIXTURE_NETWORK,
  NEGATIVE_TEST_CASES,
  TEST_ACTORS,
} from '../../src/cli/fixtures.js';
import { KeyHashSchema, PositiveLovelaceSchema } from '../../src/shared/index.js';

describe('Deterministic DevNet Fixtures (C09)', () => {
  it('targets devnet only and defines distinct actors with valid 28-byte keyhashes', () => {
    expect(FIXTURE_NETWORK).toBe('devnet');

    const actors = Object.values(TEST_ACTORS);
    const keyHashes = actors.map((a) => a.keyHash);
    const addresses = actors.map((a) => a.address);

    expect(new Set(keyHashes).size).toBe(actors.length);
    expect(new Set(addresses).size).toBe(actors.length);

    for (const actor of actors) {
      expect(KeyHashSchema.safeParse(actor.keyHash).success).toBe(true);
      expect(actor.address.startsWith('addr_test1')).toBe(true);
    }
  });

  it('maintains conservation and policy narrowing across baseline root, children, and grandchild', () => {
    expect(BASELINE_ROOT_MISSION.budgetLovelace).toBe('100000000');
    expect(BASELINE_ROOT_MISSION.capLovelace).toBe('10000000');
    expect(BASELINE_ROOT_MISSION.maxDepth).toBe(3);
    expect(PositiveLovelaceSchema.safeParse(BASELINE_ROOT_MISSION.budgetLovelace).success).toBe(true);

    const directChildren = CHILD_DELEGATION_FIXTURES.filter((c) => c.depth === 1);
    const grandChildren = CHILD_DELEGATION_FIXTURES.filter((c) => c.depth === 2);
    expect(directChildren.length).toBe(3);
    expect(grandChildren.length).toBe(1);

    const rootCap = BigInt(BASELINE_ROOT_MISSION.capLovelace);
    const rootWhitelist = new Set(BASELINE_ROOT_MISSION.whitelist.map((w) => w.address));

    for (const child of CHILD_DELEGATION_FIXTURES) {
      expect(BigInt(child.capLovelace)).toBeLessThanOrEqual(rootCap);
      expect(child.expiryMs).toBeLessThanOrEqual(BASELINE_ROOT_MISSION.expiryMs);
      for (const recipient of child.whitelist) {
        expect(rootWhitelist.has(recipient.address)).toBe(true);
      }
    }

    const customExpiry = 4_100_000_000_000;
    const freshCopy = createBaselineRootMission(customExpiry);
    expect(freshCopy.expiryMs).toBe(customExpiry);
    expect(BASELINE_ROOT_MISSION.expiryMs).not.toBe(customExpiry);
  });

  it('covers all core security invariants INV-01..06 in negative test descriptors', () => {
    const coveredInvariants = new Set(NEGATIVE_TEST_CASES.map((tc) => tc.invariant));
    expect(coveredInvariants.has('INV-01')).toBe(true);
    expect(coveredInvariants.has('INV-02')).toBe(true);
    expect(coveredInvariants.has('INV-03')).toBe(true);
    expect(coveredInvariants.has('INV-04')).toBe(true);
    expect(coveredInvariants.has('INV-05')).toBe(true);
    expect(coveredInvariants.has('INV-06')).toBe(true);
  });
});
