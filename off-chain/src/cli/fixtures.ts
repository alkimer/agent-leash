/**
 * TEST ONLY - DEVNET DETERMINISTIC FIXTURES (NEVER USE IN PREPROD)
 *
 * Self-contained deterministic actors, baseline root mission, 3-branch + grandchild
 * delegation fixtures, and negative test case descriptors (INV-01..06) for C09 CLI,
 * security playground, and DevNet harness tests.
 *
 * WARNING: All keyhashes and addresses below are deterministic dummy/test-only values.
 * Never use these fixtures on preprod or mainnet, and never place real keys or mnemonics here.
 */

export const FIXTURE_NETWORK = "devnet" as const;
export const FIXTURE_WARNING =
  "TEST ONLY - DEVNET DETERMINISTIC FIXTURES (NEVER USE IN PREPROD)" as const;

export type ActorRole = "owner" | "sponsor" | "agent" | "provider" | "unauthorized";

export interface TestActor {
  /** Short symbolic ID from the design spec (O, S0, A, B, C, D, E, V, V2, X). */
  readonly id: string;
  readonly role: ActorRole;
  readonly label: string;
  /** Deterministic dummy 28-byte (56-hex-char) payment keyhash — TEST ONLY. */
  readonly keyHash: string;
  /** Deterministic test-only bech32-style placeholder address — TEST ONLY. */
  readonly address: string;
}

export interface MissionFixture {
  readonly missionId: string;
  readonly parentMissionId: string | null;
  readonly owner: TestActor;
  readonly sponsor: TestActor;
  readonly agent: TestActor;
  /** Total mission budget in lovelace (stringified integer). */
  readonly budgetLovelace: string;
  /** Per-payment / per-spend cap in lovelace (stringified integer). */
  readonly capLovelace: string;
  readonly depth: number;
  readonly maxDepth: number;
  readonly mayDelegate: boolean;
  readonly whitelist: readonly TestActor[];
  /** POSIX timestamp in milliseconds (must be in the future for valid runs). */
  readonly expiryMs: number;
}

export type InvariantId =
  | "INV-01"
  | "INV-02"
  | "INV-03"
  | "INV-04"
  | "INV-05"
  | "INV-06";

export type TestPurpose = "spend" | "mint" | "spend_and_mint";

export interface NegativeTestCaseDescriptor {
  readonly id: string;
  readonly invariant: InvariantId;
  readonly name: string;
  readonly description: string;
  readonly purpose: TestPurpose;
  readonly targetOperation: "create_root" | "delegate" | "pay" | "close";
  readonly expectedRejectionLayer: "off_chain_preflight" | "on_chain_validator";
  readonly mutation: {
    readonly actorId?: string;
    readonly signerKeyHash?: string | null;
    readonly amountLovelace?: string;
    readonly recipient?: TestActor;
    readonly whitelist?: readonly TestActor[];
    readonly expiryMs?: number;
    readonly depth?: number;
    readonly maxDepth?: number;
    readonly mayDelegate?: boolean;
    readonly mintDelta?: number;
  };
}

/** Helper to construct a deterministic 56-hex-char dummy keyhash for test-only actors. */
function dummyKeyHash(tagHex: string, fillByteHex: string): string {
  const prefix = tagHex.toLowerCase().slice(0, 8).padEnd(8, "0");
  return (prefix + fillByteHex.repeat(24)).slice(0, 56);
}

/**
 * Deterministic test actors (all distinct keys, TEST ONLY).
 * Matches Section 17.1: owner O, sponsor S0, agents A/B/C/D/E, providers V/V2, unauthorized X.
 */
export const TEST_ACTORS = {
  O: {
    id: "O",
    role: "owner",
    label: "Owner O (TEST ONLY)",
    keyHash: dummyKeyHash("00000001", "11"),
    address: "addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000020",
  },
  S0: {
    id: "S0",
    role: "sponsor",
    label: "Sponsor S0 (TEST ONLY)",
    keyHash: dummyKeyHash("00000002", "22"),
    address: "addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000022",
  },
  A: {
    id: "A",
    role: "agent",
    label: "Root Agent A (TEST ONLY)",
    keyHash: dummyKeyHash("0000000a", "aa"),
    address: "addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq00002a",
  },
  B: {
    id: "B",
    role: "agent",
    label: "Child Agent B - Branch 1 (TEST ONLY)",
    keyHash: dummyKeyHash("0000000b", "bb"),
    address: "addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq00002c",
  },
  C: {
    id: "C",
    role: "agent",
    label: "Child Agent C - Branch 2 (TEST ONLY)",
    keyHash: dummyKeyHash("0000000c", "cc"),
    address: "addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq00002d",
  },
  D: {
    id: "D",
    role: "agent",
    label: "Child Agent D - Branch 3 (TEST ONLY)",
    keyHash: dummyKeyHash("0000000d", "dd"),
    address: "addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq00002e",
  },
  E: {
    id: "E",
    role: "agent",
    label: "Grandchild Agent E - Under B (TEST ONLY)",
    keyHash: dummyKeyHash("0000000e", "ee"),
    address: "addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq00002f",
  },
  V: {
    id: "V",
    role: "provider",
    label: "Allowed Provider V (TEST ONLY)",
    keyHash: dummyKeyHash("000000f1", "f1"),
    address: "addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f2",
  },
  V2: {
    id: "V2",
    role: "provider",
    label: "Allowed Provider V2 (TEST ONLY)",
    keyHash: dummyKeyHash("000000f2", "f2"),
    address: "addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3",
  },
  X: {
    id: "X",
    role: "unauthorized",
    label: "Unauthorized Recipient X (TEST ONLY)",
    keyHash: dummyKeyHash("000000ff", "ff"),
    address: "addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000ff",
  },
} as const satisfies Record<string, TestActor>;

/** Deterministic far-future expiry (2099-01-01T00:00:00.000Z) for static fixture validation. */
export const DEFAULT_FUTURE_EXPIRY_MS = 4_070_908_800_000;

/** Deterministic past expiry (2020-01-01T00:00:00.000Z) for INV-04 negative tests. */
export const DEFAULT_EXPIRED_MS = 1_577_836_800_000;

/**
 * Baseline Root Mission Fixture (TEST ONLY):
 * - Budget: 100 tADA ("100000000" lovelace)
 * - Cap: 10 tADA ("10000000" lovelace)
 * - maxDepth: 3, depth: 0, mayDelegate: true
 * - Whitelist: [V, V2]
 * - Future expiryMs
 */
export const BASELINE_ROOT_MISSION: MissionFixture = {
  missionId: "devnet-fixture-root-A",
  parentMissionId: null,
  owner: TEST_ACTORS.O,
  sponsor: TEST_ACTORS.S0,
  agent: TEST_ACTORS.A,
  budgetLovelace: "100000000",
  capLovelace: "10000000",
  depth: 0,
  maxDepth: 3,
  mayDelegate: true,
  whitelist: [TEST_ACTORS.V, TEST_ACTORS.V2],
  expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
};

/**
 * Child Delegation Fixtures (3 branches + 1 grandchild, TEST ONLY):
 * - Branch 1 (B): 30 tADA, cap 10 tADA, depth 1, mayDelegate true, whitelist [V, V2]
 * - Branch 2 (C): 25 tADA, cap 5 tADA (narrowed cap), depth 1, mayDelegate false, whitelist [V] (narrowed)
 * - Branch 3 (D): 20 tADA, cap 8 tADA (narrowed cap), depth 1, mayDelegate true, whitelist [V2] (narrowed)
 * - Grandchild (E under B): 10 tADA, cap 5 tADA, depth 2, mayDelegate false, whitelist [V]
 */
export const CHILD_DELEGATION_FIXTURES: readonly MissionFixture[] = [
  {
    missionId: "devnet-fixture-child-B",
    parentMissionId: BASELINE_ROOT_MISSION.missionId,
    owner: TEST_ACTORS.O,
    sponsor: TEST_ACTORS.S0,
    agent: TEST_ACTORS.B,
    budgetLovelace: "30000000",
    capLovelace: "10000000",
    depth: 1,
    maxDepth: 3,
    mayDelegate: true,
    whitelist: [TEST_ACTORS.V, TEST_ACTORS.V2],
    expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
  },
  {
    missionId: "devnet-fixture-child-C",
    parentMissionId: BASELINE_ROOT_MISSION.missionId,
    owner: TEST_ACTORS.O,
    sponsor: TEST_ACTORS.S0,
    agent: TEST_ACTORS.C,
    budgetLovelace: "25000000",
    capLovelace: "5000000",
    depth: 1,
    maxDepth: 3,
    mayDelegate: false,
    whitelist: [TEST_ACTORS.V],
    expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
  },
  {
    missionId: "devnet-fixture-child-D",
    parentMissionId: BASELINE_ROOT_MISSION.missionId,
    owner: TEST_ACTORS.O,
    sponsor: TEST_ACTORS.S0,
    agent: TEST_ACTORS.D,
    budgetLovelace: "20000000",
    capLovelace: "8000000",
    depth: 1,
    maxDepth: 3,
    mayDelegate: true,
    whitelist: [TEST_ACTORS.V2],
    expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
  },
  {
    missionId: "devnet-fixture-grandchild-E",
    parentMissionId: "devnet-fixture-child-B",
    owner: TEST_ACTORS.O,
    sponsor: TEST_ACTORS.S0,
    agent: TEST_ACTORS.E,
    budgetLovelace: "10000000",
    capLovelace: "5000000",
    depth: 2,
    maxDepth: 3,
    mayDelegate: false,
    whitelist: [TEST_ACTORS.V],
    expiryMs: DEFAULT_FUTURE_EXPIRY_MS,
  },
] as const;

/**
 * Negative Test Case Descriptors covering INV-01..06 (TEST ONLY).
 * Used by C09 security playground / mutators to verify rejection on Aiken & DevNet.
 */
export const NEGATIVE_TEST_CASES: readonly NegativeTestCaseDescriptor[] = [
  {
    id: "NEG-INV-01-MISSING-SIG",
    invariant: "INV-01",
    name: "Missing agent signature on Pay",
    description:
      "Attempts to spend from root mission A without agent A's required witness signature.",
    purpose: "spend",
    targetOperation: "pay",
    expectedRejectionLayer: "on_chain_validator",
    mutation: {
      actorId: TEST_ACTORS.A.id,
      signerKeyHash: null,
      amountLovelace: "5000000",
      recipient: TEST_ACTORS.V,
    },
  },
  {
    id: "NEG-INV-01-WRONG-SIG",
    invariant: "INV-01",
    name: "Wrong signer on Close",
    description:
      "Attempts to close root mission signed by unauthorized actor X instead of owner O.",
    purpose: "spend_and_mint",
    targetOperation: "close",
    expectedRejectionLayer: "on_chain_validator",
    mutation: {
      actorId: TEST_ACTORS.O.id,
      signerKeyHash: TEST_ACTORS.X.keyHash,
    },
  },
  {
    id: "NEG-INV-02-AMOUNT-OVER-CAP",
    invariant: "INV-02",
    name: "Payment amount exceeds mission cap",
    description:
      "Attempts a 15 tADA payment when baseline root cap is 10 tADA (10000000 lovelace).",
    purpose: "spend",
    targetOperation: "pay",
    expectedRejectionLayer: "on_chain_validator",
    mutation: {
      actorId: TEST_ACTORS.A.id,
      signerKeyHash: TEST_ACTORS.A.keyHash,
      amountLovelace: "15000000",
      recipient: TEST_ACTORS.V,
    },
  },
  {
    id: "NEG-INV-03-RECIPIENT-NOT-WHITELISTED",
    invariant: "INV-03",
    name: "Payment to unauthorized recipient X",
    description:
      "Attempts a 5 tADA payment to recipient X who is not in whitelist [V, V2].",
    purpose: "spend",
    targetOperation: "pay",
    expectedRejectionLayer: "on_chain_validator",
    mutation: {
      actorId: TEST_ACTORS.A.id,
      signerKeyHash: TEST_ACTORS.A.keyHash,
      amountLovelace: "5000000",
      recipient: TEST_ACTORS.X,
    },
  },
  {
    id: "NEG-INV-04-EXPIRED-MISSION",
    invariant: "INV-04",
    name: "Spend after mission expiry",
    description:
      "Attempts a payment when mission expiryMs is in the past relative to tx validity range.",
    purpose: "spend",
    targetOperation: "pay",
    expectedRejectionLayer: "on_chain_validator",
    mutation: {
      actorId: TEST_ACTORS.A.id,
      signerKeyHash: TEST_ACTORS.A.keyHash,
      amountLovelace: "5000000",
      recipient: TEST_ACTORS.V,
      expiryMs: DEFAULT_EXPIRED_MS,
    },
  },
  {
    id: "NEG-INV-05-INVALID-MINT",
    invariant: "INV-05",
    name: "Unauthorized delegation token mint",
    description:
      "Attempts to mint an extra delegation state token (+2 instead of +1) during Delegate.",
    purpose: "spend_and_mint",
    targetOperation: "delegate",
    expectedRejectionLayer: "on_chain_validator",
    mutation: {
      actorId: TEST_ACTORS.A.id,
      signerKeyHash: TEST_ACTORS.A.keyHash,
      mintDelta: 2,
    },
  },
  {
    id: "NEG-INV-06-DEPTH-EXCEEDS-MAX",
    invariant: "INV-06",
    name: "Delegation depth exceeds maxDepth",
    description:
      "Attempts to delegate at depth 4 when baseline root maxDepth is 3.",
    purpose: "spend_and_mint",
    targetOperation: "delegate",
    expectedRejectionLayer: "on_chain_validator",
    mutation: {
      actorId: TEST_ACTORS.E.id,
      signerKeyHash: TEST_ACTORS.E.keyHash,
      depth: 4,
      maxDepth: 3,
      mayDelegate: false,
    },
  },
] as const;

/**
 * Convenience helper to clone the baseline root mission with a relative future expiry
 * (e.g. `Date.now() + offsetMs` in live DevNet runs).
 */
export function createBaselineRootMission(
  expiryMs: number = DEFAULT_FUTURE_EXPIRY_MS
): MissionFixture {
  return {
    ...BASELINE_ROOT_MISSION,
    whitelist: [...BASELINE_ROOT_MISSION.whitelist],
    expiryMs,
  };
}
