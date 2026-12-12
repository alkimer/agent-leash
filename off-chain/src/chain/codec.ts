/**
 * C02 Codec — Blueprint loader, applied mission script, network context,
 * MissionDatum encoding/decoding and deterministic ID derivation.
 *
 * AGENTS.md golden rule 1: the blueprint is the on-chain → off-chain contract, so the
 * script hash, the policy id and the script address are *always* derived from the applied
 * `mission.mission.spend` script — never from a hardcoded literal (AL-13 / AL-26).
 * Golden rule 2: `blueprint/plutus.json` may be absent; this module degrades instead of throwing.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { applyParamsToScript, resolveScriptHash, serializePlutusScript } from '@meshsdk/core';
import { z } from 'zod';
import {
  ErrorCodes,
  errCode,
  NetworkSchema,
  ok,
  type Address,
  type KeyHash,
  type Lovelace,
  type MissionId,
  type Network,
  type NetworkManifest,
  type OutRef,
  type Policy,
  type Result,
} from '../shared/index.js';
import { bundledBlueprint } from '../blueprint.generated.js';

/**
 * Placeholder used *only* while no blueprint is available (golden rule 2). It is not a
 * deployment default: every real code path must resolve the applied script instead.
 */
export const UNKNOWN_SCRIPT_HASH = '0'.repeat(56);

/** Cardano network id of every network this MVP is allowed to touch (mainnet is blocked). */
export const TESTNET_NETWORK_ID = 0 as const;

/** On-chain MissionDatum representation (matches §4.3 / C01 ABI). */
export interface MissionDatum {
  version: 1;
  missionId: MissionId;
  rootId: MissionId;
  parentId: MissionId | null;
  ownerPkh: KeyHash;
  ownerReturnAddress: Address;
  sponsorAddress: Address;
  agentPkh: KeyHash;
  depth: number;
  policy: Policy;
  asset: 'lovelace';
}

export interface BlueprintValidatorInfo {
  title: string;
  hash: string;
  compiledCode?: string;
}

export interface LoadedBlueprint {
  loaded: boolean;
  source: 'disk' | 'bundled' | 'none';
  validators: BlueprintValidatorInfo[];
  scriptHash: string;
  policyId: string;
  raw: Record<string, unknown> | null;
}

/**
 * Load `blueprint/plutus.json` from disk if present, falling back to `bundledBlueprint`.
 * Never throws if the blueprint file is absent.
 */
export function loadBlueprint(blueprintPath?: string): LoadedBlueprint {
  const candidates = blueprintPath
    ? [blueprintPath]
    : [
        resolve(process.cwd(), 'blueprint', 'plutus.json'),
        resolve(process.cwd(), '..', 'blueprint', 'plutus.json'),
      ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        const rawText = readFileSync(candidate, 'utf8');
        const parsed = JSON.parse(rawText) as Record<string, unknown>;
        return parseBlueprintObject(parsed, 'disk');
      } catch {
        // Fall through to bundled/none if file is malformed
      }
    }
  }

  if (bundledBlueprint && typeof bundledBlueprint === 'object') {
    return parseBlueprintObject(
      bundledBlueprint as unknown as Record<string, unknown>,
      'bundled',
    );
  }

  return {
    loaded: false,
    source: 'none',
    validators: [],
    scriptHash: UNKNOWN_SCRIPT_HASH,
    policyId: UNKNOWN_SCRIPT_HASH,
    raw: null,
  };
}

function parseBlueprintObject(
  raw: Record<string, unknown>,
  source: 'disk' | 'bundled',
): LoadedBlueprint {
  const rawValidators = Array.isArray(raw.validators) ? raw.validators : [];
  const validators: BlueprintValidatorInfo[] = rawValidators
    .filter((v): v is Record<string, unknown> => Boolean(v && typeof v === 'object'))
    .map((v) => ({
      title: typeof v.title === 'string' ? v.title : 'unknown',
      hash: typeof v.hash === 'string' ? v.hash : UNKNOWN_SCRIPT_HASH,
      compiledCode: typeof v.compiledCode === 'string' ? v.compiledCode : undefined,
    }));

  const missionValidator =
    validators.find((v) => v.title === 'mission.mission.spend') ??
    validators.find((v) => v.title === 'mission.mission.mint') ??
    validators[0];
  const primaryHash = missionValidator?.hash ?? UNKNOWN_SCRIPT_HASH;

  return {
    loaded: validators.length > 0,
    source,
    validators,
    scriptHash: primaryHash,
    policyId: primaryHash,
    raw,
  };
}


// ---------------------------------------------------------------------------
// Applied mission script (AGENTS.md golden rule 1)
// ---------------------------------------------------------------------------

export interface AppliedMissionScript {
  scriptCbor: string;
  scriptHash: string;
  policyId: string;
  scriptAddress: Address;
}

const appliedScriptCache = new Map<string, AppliedMissionScript>();

/**
 * Load `mission.mission.spend` from the blueprint and apply empty params so MeshJS, the
 * indexer, the API manifest and `config/<network>.json` all describe the *same* script.
 *
 * Throws when the blueprint carries no compiled code; use `tryGetAppliedMissionScript`
 * where a missing blueprint must degrade instead (golden rule 2).
 */
export function getAppliedMissionScript(blueprintPath?: string): AppliedMissionScript {
  const cacheKey = blueprintPath ?? '<default>';
  const cached = appliedScriptCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const bp = loadBlueprint(blueprintPath);
  const validator =
    bp.validators.find((v) => v.title === 'mission.mission.spend') ??
    bp.validators.find((v) => v.title === 'mission.mission.mint');

  if (!validator?.compiledCode) {
    throw new Error('mission.mission.spend compiledCode not found in blueprint');
  }

  const scriptCbor = applyParamsToScript(validator.compiledCode, []);
  const scriptHash = resolveScriptHash(scriptCbor, 'V3');
  const { address } = serializePlutusScript(
    { code: scriptCbor, version: 'V3' },
    undefined,
    TESTNET_NETWORK_ID,
  );

  const applied: AppliedMissionScript = {
    scriptCbor,
    scriptHash,
    policyId: scriptHash,
    scriptAddress: address,
  };
  appliedScriptCache.set(cacheKey, applied);
  return applied;
}

/** Same as `getAppliedMissionScript` but returns `null` when no blueprint is available. */
export function tryGetAppliedMissionScript(
  blueprintPath?: string,
): AppliedMissionScript | null {
  try {
    return getAppliedMissionScript(blueprintPath);
  } catch {
    return null;
  }
}

const appliedAtLoad = tryGetAppliedMissionScript();

/**
 * Script hash of the applied mission validator. Derived from the blueprint, so it always
 * equals the hash the builder, the indexer and `config/<network>.json` use (AL-13).
 * Equals `UNKNOWN_SCRIPT_HASH` only when no blueprint has been built yet.
 */
export const DEFAULT_SCRIPT_HASH: string = appliedAtLoad?.scriptHash ?? UNKNOWN_SCRIPT_HASH;

/** Minting policy id of the mission token: the applied script hash. */
export const DEFAULT_POLICY_ID: string = appliedAtLoad?.policyId ?? UNKNOWN_SCRIPT_HASH;

/** Bech32 address of the applied mission script on a Cardano testnet (network id 0). */
export const DEFAULT_SCRIPT_ADDRESS: Address = appliedAtLoad?.scriptAddress ?? '';

/** sha256 over `JSON.stringify(blueprintObject)` — the `blueprintHash` manifest field. */
export function computeBlueprintHash(blueprintPath?: string): string {
  const bp = loadBlueprint(blueprintPath);
  return createHash('sha256')
    .update(JSON.stringify(bp.raw ?? { scriptHash: bp.scriptHash }))
    .digest('hex');
}

/**
 * sha256 over the raw *bytes* of `blueprint/plutus.json`. This is a different digest from
 * `computeBlueprintHash`; never compare one against the other.
 */
export function computeBlueprintFileSha256(blueprintPath?: string): string | null {
  const candidates = blueprintPath
    ? [blueprintPath]
    : [
        resolve(process.cwd(), 'blueprint', 'plutus.json'),
        resolve(process.cwd(), '..', 'blueprint', 'plutus.json'),
      ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        return createHash('sha256').update(readFileSync(candidate)).digest('hex');
      } catch {
        return null;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Chain mode & network context (AL-13 / AL-19, brief decision 4)
// ---------------------------------------------------------------------------

/** Decision 4 of the 2026-12-12 brief: three unambiguous, fully separated chain modes. */
export const CHAIN_MODES = ['memory', 'yaci', 'preprod'] as const;
export type CanonicalChainMode = (typeof CHAIN_MODES)[number];

/**
 * `devnet` is the legacy spelling of `yaci` and is accepted only so existing callers keep
 * compiling; it is normalized by `canonicalChainMode`. Any other value fails closed.
 */
export type ChainMode = CanonicalChainMode | 'devnet';

/** Networks explicitly refused by this MVP (mainnet included). */
export const FORBIDDEN_CHAIN_MODES = ['mainnet', 'preview', 'sanchonet'] as const;

export function canonicalChainMode(mode: ChainMode): CanonicalChainMode {
  return mode === 'devnet' ? 'yaci' : mode;
}

/**
 * Resolve `CHAIN_MODE`. An unknown value is an error, never a silent fallback to `memory`.
 */
export function resolveChainMode(raw: string | undefined): Result<CanonicalChainMode> {
  const value = (raw ?? '').trim();
  if (!value) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      `CHAIN_MODE is not set; expected one of ${CHAIN_MODES.join(' | ')}`,
    );
  }
  if ((FORBIDDEN_CHAIN_MODES as readonly string[]).includes(value)) {
    return errCode(
      ErrorCodes.MAINNET_BLOCKED,
      `CHAIN_MODE '${value}' is forbidden in this MVP; expected one of ${CHAIN_MODES.join(' | ')}`,
    );
  }
  if (value === 'devnet') {
    return ok('yaci');
  }
  if ((CHAIN_MODES as readonly string[]).includes(value)) {
    return ok(value as CanonicalChainMode);
  }
  return errCode(
    ErrorCodes.VALIDATION_ERROR,
    `Unknown CHAIN_MODE '${value}'; expected one of ${CHAIN_MODES.join(' | ')}`,
  );
}

export interface NetworkIdentity {
  networkId: 0 | 1;
  protocolMagic: number;
}

/** Network id + protocol magic per chain mode. Mainnet (magic 764824073) is absent on purpose. */
export const NETWORK_IDENTITY: Readonly<Record<CanonicalChainMode, NetworkIdentity>> = {
  memory: { networkId: TESTNET_NETWORK_ID, protocolMagic: 42 },
  yaci: { networkId: TESTNET_NETWORK_ID, protocolMagic: 42 },
  preprod: { networkId: TESTNET_NETWORK_ID, protocolMagic: 1 },
};

/** `Network` label (shared/types.ts) each chain mode operates on. */
export const MODE_NETWORK: Readonly<Record<CanonicalChainMode, Network>> = {
  memory: 'devnet',
  yaci: 'devnet',
  preprod: 'preprod',
};

const HEX_28_BYTES = /^[0-9a-f]{56}$/;
const HEX_32_BYTES = /^[0-9a-f]{64}$/;

/**
 * Operational caps of this application, in the stated unit, enforced by
 * `assertWithinOperationalCaps` before a transaction can reach a signer.
 */
export const OperationalCapsSchema = z
  .object({
    /** lovelace; maximum budget a single root mission may lock. */
    maxRootAmountLovelace: z.string().regex(/^[1-9][0-9]*$/),
    /** lovelace; maximum network fee the Sponsor may pay per transaction. */
    maxFeeLovelace: z.string().regex(/^[1-9][0-9]*$/),
    /** lovelace; maximum total collateral a transaction may expose. */
    maxCollateralLovelace: z.string().regex(/^[1-9][0-9]*$/),
    /** count; children per Delegate (on-chain limit is 4). */
    maxChildrenPerDelegate: z.number().int().min(1).max(4),
    /** count; mission tree depth (on-chain `max_allowed_depth` is 4). */
    maxDepth: z.number().int().min(0).max(4),
    /** count; recipients in a mission whitelist. */
    maxRecipients: z.number().int().min(1).max(16),
  })
  .strict();

export type OperationalCaps = z.infer<typeof OperationalCapsSchema>;

/** Strict schema for `config/<network>.json`: unknown keys are rejected (AL-19). */
export const NetworkManifestFileSchema = z
  .object({
    protocolVersion: z.literal(1),
    network: NetworkSchema,
    networkIdentity: z
      .object({
        networkId: z.union([z.literal(0), z.literal(1)]),
        protocolMagic: z.number().int().nonnegative(),
      })
      .strict(),
    scriptHash: z.string().regex(HEX_28_BYTES),
    policyId: z.string().regex(HEX_28_BYTES),
    scriptAddress: z.string(),
    blueprintHash: z.union([z.string().regex(HEX_32_BYTES), z.literal('')]),
    operationalCaps: OperationalCapsSchema,
  })
  .strict();

export type NetworkManifestFile = z.infer<typeof NetworkManifestFileSchema>;

function defaultConfigDir(): string {
  const candidates = [
    resolve(process.cwd(), 'config'),
    resolve(process.cwd(), '..', 'config'),
  ];
  return candidates.find((c) => existsSync(c)) ?? candidates[0]!;
}

/**
 * Load and strictly validate `config/<network>.json`. Pass `override` to validate an
 * in-memory object instead of reading the file.
 */
export function loadNetworkManifestFile(
  network: Network,
  configDir?: string,
  override?: unknown,
): Result<NetworkManifestFile> {
  let raw: unknown = override;
  const path = resolve(configDir ?? defaultConfigDir(), `${network}.json`);

  if (raw === undefined) {
    if (!existsSync(path)) {
      return errCode(ErrorCodes.VALIDATION_ERROR, `Network manifest not found: ${path}`);
    }
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      return errCode(
        ErrorCodes.VALIDATION_ERROR,
        `Network manifest ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const parsed = NetworkManifestFileSchema.safeParse(raw);
  if (!parsed.success) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      `Network manifest ${path} is invalid: ${parsed.error.issues
        .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
        .join('; ')}`,
    );
  }
  if (parsed.data.network !== network) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      `Network manifest ${path} declares network '${parsed.data.network}' but was loaded as '${network}'`,
    );
  }
  return ok(parsed.data);
}

/**
 * The one network context: mode, network, identity, applied script, blueprint digests and
 * effective operational caps. Everything else must read these values instead of re-deriving.
 */
export interface NetworkContext {
  mode: CanonicalChainMode;
  network: Network;
  identity: NetworkIdentity;
  script: AppliedMissionScript;
  /** sha256 of `JSON.stringify(blueprint)` — the `blueprintHash` manifest field. */
  blueprintHash: string;
  /** sha256 of the blueprint file bytes, or `null` when it is not on disk. */
  blueprintFileSha256: string | null;
  caps: OperationalCaps;
  manifestPath: string;
}

export interface ResolveNetworkContextOptions {
  /** Raw `CHAIN_MODE` value. Unknown values fail closed. */
  mode?: string;
  env?: Record<string, string | undefined>;
  blueprintPath?: string;
  configDir?: string;
  /** Validate this object instead of reading `config/<network>.json`. */
  manifestOverride?: unknown;
}

/**
 * Build and verify the single network context at startup. Fails closed when the chain mode is
 * unknown or forbidden, when `NETWORK` / `CARDANO_NETWORK` contradict the mode, when the
 * manifest file is invalid, or when the manifest does not describe the applied script (AL-13).
 */
export function resolveNetworkContext(
  options: ResolveNetworkContextOptions = {},
): Result<NetworkContext> {
  const env = options.env ?? process.env;
  const modeResult = resolveChainMode(options.mode ?? env.CHAIN_MODE);
  if (!modeResult.ok) {
    return modeResult;
  }
  const mode = modeResult.data;
  const network = MODE_NETWORK[mode];
  const identity = NETWORK_IDENTITY[mode];

  // A stale NETWORK / CARDANO_NETWORK must not silently disagree with the chain mode.
  for (const key of ['NETWORK', 'CARDANO_NETWORK'] as const) {
    const declared = (env[key] ?? '').trim();
    if (!declared) {
      continue;
    }
    if ((FORBIDDEN_CHAIN_MODES as readonly string[]).includes(declared)) {
      return errCode(
        ErrorCodes.MAINNET_BLOCKED,
        `${key}='${declared}' is forbidden in this MVP`,
      );
    }
    const normalized = declared === 'yaci' ? 'devnet' : declared;
    if (normalized !== network) {
      return errCode(
        ErrorCodes.VALIDATION_ERROR,
        `${key}='${declared}' contradicts CHAIN_MODE='${mode}', which runs on network '${network}'`,
      );
    }
  }

  const applied = tryGetAppliedMissionScript(options.blueprintPath);
  if (!applied) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      'blueprint/plutus.json has no applied mission script; run the on-chain build first',
    );
  }

  const manifestPath = resolve(options.configDir ?? defaultConfigDir(), `${network}.json`);
  const manifestFile = loadNetworkManifestFile(
    network,
    options.configDir,
    options.manifestOverride,
  );
  if (!manifestFile.ok) {
    return manifestFile;
  }
  const file = manifestFile.data;

  const blueprintHash = computeBlueprintHash(options.blueprintPath);
  const blueprintFileSha256 = computeBlueprintFileSha256(options.blueprintPath);

  if (file.networkIdentity.networkId !== identity.networkId) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      `${manifestPath} declares networkId ${file.networkIdentity.networkId} but mode '${mode}' runs on ${identity.networkId}`,
    );
  }
  if (file.networkIdentity.protocolMagic !== identity.protocolMagic) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      `${manifestPath} declares protocolMagic ${file.networkIdentity.protocolMagic} but mode '${mode}' expects ${identity.protocolMagic}`,
    );
  }

  // A manifest that pins a deployment must pin *this* deployment. Empty values mean
  // "not deployed yet" (devnet) and are left to the live applied script.
  const mismatches: string[] = [];
  if (file.scriptHash !== UNKNOWN_SCRIPT_HASH && file.scriptHash !== applied.scriptHash) {
    mismatches.push(`scriptHash ${file.scriptHash} != applied ${applied.scriptHash}`);
  }
  if (file.policyId !== UNKNOWN_SCRIPT_HASH && file.policyId !== applied.policyId) {
    mismatches.push(`policyId ${file.policyId} != applied ${applied.policyId}`);
  }
  if (file.scriptAddress !== '' && file.scriptAddress !== applied.scriptAddress) {
    mismatches.push(`scriptAddress ${file.scriptAddress} != applied ${applied.scriptAddress}`);
  }
  if (file.blueprintHash !== '' && file.blueprintHash !== blueprintHash) {
    mismatches.push(`blueprintHash ${file.blueprintHash} != computed ${blueprintHash}`);
  }
  if (mismatches.length > 0) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      `${manifestPath} does not describe the applied mission script: ${mismatches.join('; ')}`,
    );
  }

  return ok({
    mode,
    network,
    identity,
    script: applied,
    blueprintHash,
    blueprintFileSha256,
    caps: file.operationalCaps,
    manifestPath,
  });
}

/** Derive the public `NetworkManifest` from the effective network context (AL-12/AL-13). */
export function buildNetworkManifest(ctx: NetworkContext): NetworkManifest {
  return {
    protocolVersion: 1,
    network: ctx.network,
    networkIdentity: {
      networkId: ctx.identity.networkId,
      protocolMagic: ctx.identity.protocolMagic,
    },
    scriptHash: ctx.script.scriptHash,
    policyId: ctx.script.policyId,
    scriptAddress: ctx.script.scriptAddress,
    blueprintHash: ctx.blueprintHash,
    operationalCaps: { ...ctx.caps },
  };
}

/**
 * Verify a published manifest against the effective context. Used to detect a second,
 * hardcoded set of caps or a stale script address being advertised (AL-12/AL-13).
 */
export function assertManifestMatchesContext(
  manifest: NetworkManifest,
  ctx: NetworkContext,
): Result<NetworkManifest> {
  const expected = buildNetworkManifest(ctx);
  const diffs: string[] = [];

  const compare = (field: string, actual: unknown, want: unknown) => {
    if (actual !== want) {
      diffs.push(`${field}: published ${String(actual)} != effective ${String(want)}`);
    }
  };

  compare('protocolVersion', manifest.protocolVersion, expected.protocolVersion);
  compare('network', manifest.network, expected.network);
  compare('networkId', manifest.networkIdentity.networkId, expected.networkIdentity.networkId);
  compare(
    'protocolMagic',
    manifest.networkIdentity.protocolMagic,
    expected.networkIdentity.protocolMagic,
  );
  compare('scriptHash', manifest.scriptHash, expected.scriptHash);
  compare('policyId', manifest.policyId, expected.policyId);
  compare('scriptAddress', manifest.scriptAddress, expected.scriptAddress);
  compare('blueprintHash', manifest.blueprintHash, expected.blueprintHash);
  for (const key of Object.keys(expected.operationalCaps) as Array<
    keyof OperationalCaps
  >) {
    compare(
      key,
      manifest.operationalCaps[key as keyof NetworkManifest['operationalCaps']],
      expected.operationalCaps[key],
    );
  }

  if (diffs.length > 0) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      `Published manifest contradicts the effective network context: ${diffs.join('; ')}`,
    );
  }
  return ok(manifest);
}

/**
 * Caps used only when `config/<network>.json` cannot be read. They are the preprod
 * manifest values, so a missing config is conservative instead of unbounded.
 */
export const FALLBACK_OPERATIONAL_CAPS: OperationalCaps = Object.freeze({
  maxRootAmountLovelace: '1000000000',
  maxFeeLovelace: '5000000',
  maxCollateralLovelace: '5000000',
  maxChildrenPerDelegate: 4,
  maxDepth: 4,
  maxRecipients: 16,
});

/** Effective operational caps for `network`, from `config/<network>.json` when readable. */
export function effectiveOperationalCaps(
  network: Network = 'preprod',
  configDir?: string,
): OperationalCaps {
  const file = loadNetworkManifestFile(network, configDir);
  return file.ok ? file.data.operationalCaps : FALLBACK_OPERATIONAL_CAPS;
}

export interface OperationalCapCheck {
  /** lovelace locked by a root mission. */
  rootAmountLovelace?: Lovelace;
  /** lovelace the transaction pays as network fee. */
  feeLovelace?: Lovelace;
  /** total lovelace exposed as collateral. */
  collateralLovelace?: Lovelace;
  /** number of children in a Delegate. */
  childCount?: number;
  /** number of recipients in a whitelist. */
  recipientCount?: number;
  /** mission depth. */
  depth?: number;
}

/**
 * Enforce the effective operational caps. A transaction whose fee, collateral or root
 * budget is above its cap must be rejected here, before it ever reaches a signer (AL-12).
 */
export function assertWithinOperationalCaps(
  check: OperationalCapCheck,
  caps: OperationalCaps,
): Result<true> {
  const violations: string[] = [];

  const checkLovelace = (label: string, raw: Lovelace | undefined, cap: string) => {
    if (raw === undefined) {
      return;
    }
    if (!/^(0|[1-9][0-9]*)$/.test(raw)) {
      violations.push(`${label} '${raw}' is not a canonical lovelace amount`);
      return;
    }
    if (BigInt(raw) > BigInt(cap)) {
      violations.push(`${label} ${raw} exceeds cap ${cap} lovelace`);
    }
  };

  const checkCount = (label: string, value: number | undefined, cap: number) => {
    if (value === undefined) {
      return;
    }
    if (!Number.isInteger(value) || value < 0) {
      violations.push(`${label} ${value} is not a non-negative integer`);
      return;
    }
    if (value > cap) {
      violations.push(`${label} ${value} exceeds cap ${cap}`);
    }
  };

  checkLovelace('maxRootAmountLovelace', check.rootAmountLovelace, caps.maxRootAmountLovelace);
  checkLovelace('maxFeeLovelace', check.feeLovelace, caps.maxFeeLovelace);
  checkLovelace('maxCollateralLovelace', check.collateralLovelace, caps.maxCollateralLovelace);
  checkCount('maxChildrenPerDelegate', check.childCount, caps.maxChildrenPerDelegate);
  checkCount('maxRecipients', check.recipientCount, caps.maxRecipients);
  checkCount('maxDepth', check.depth, caps.maxDepth);

  if (violations.length > 0) {
    return errCode(ErrorCodes.VALIDATION_ERROR, `Operational cap violated: ${violations.join('; ')}`);
  }
  return ok(true);
}

/**
 * Derive a deterministic 32-byte (64-hex) Root MissionId from the seed OutRef.
 * Uses Blake2b-512 truncated to 32 bytes (Blake2b-256 equivalent).
 */
export function deriveRootMissionId(seedRef: OutRef): MissionId {
  const payload = `RootSeed:${seedRef.txHash.toLowerCase()}#${seedRef.outputIndex}`;
  return createHash('blake2b512').update(payload).digest('hex').slice(0, 64);
}

/**
 * Derive a deterministic 32-byte (64-hex) Child MissionId from parent OutRef and ordinal.
 */
export function deriveChildMissionId(parentRef: OutRef, ordinal: number): MissionId {
  const payload = `ChildSeed:${parentRef.txHash.toLowerCase()}#${parentRef.outputIndex}:${ordinal}`;
  return createHash('blake2b512').update(payload).digest('hex').slice(0, 64);
}

/**
 * Canonical JSON encoding of `MissionDatum`, used **only** by `InMemoryChainProvider` as an
 * isolated simulated representation.
 *
 * It is NOT the on-chain datum ABI: the real 15-field Plutus Data encoding lives in
 * `mesh-codec.ts` (`plutusMissionDatum`) and is the only one the validator sees. A previous
 * 10-field Plutus-Data-JSON encoder with no callers was removed here (AL-26); the datum ABI
 * itself is unchanged.
 */
export function encodeMissionDatum(datum: MissionDatum): string {
  const canonical: MissionDatum = {
    version: 1,
    missionId: datum.missionId,
    rootId: datum.rootId,
    parentId: datum.parentId,
    ownerPkh: datum.ownerPkh,
    ownerReturnAddress: datum.ownerReturnAddress,
    sponsorAddress: datum.sponsorAddress,
    agentPkh: datum.agentPkh,
    depth: datum.depth,
    policy: {
      maxPayment: datum.policy.maxPayment,
      recipients: [...datum.policy.recipients],
      expiryMs: datum.policy.expiryMs,
      mayDelegate: datum.policy.mayDelegate,
      maxDepth: datum.policy.maxDepth,
    },
    asset: 'lovelace',
  };
  return JSON.stringify(canonical);
}

/**
 * Decode a `MissionDatum` from canonical JSON (or hex-encoded JSON) representation.
 */
export function decodeMissionDatum(raw: string): Result<MissionDatum> {
  try {
    const trimmed = raw.trim();
    const jsonText = trimmed.startsWith('{')
      ? trimmed
      : Buffer.from(trimmed, 'hex').toString('utf8');
    const parsed = JSON.parse(jsonText) as Partial<MissionDatum>;

    if (
      parsed.version !== 1 ||
      typeof parsed.missionId !== 'string' ||
      typeof parsed.rootId !== 'string' ||
      (parsed.parentId !== null && typeof parsed.parentId !== 'string') ||
      typeof parsed.ownerPkh !== 'string' ||
      typeof parsed.ownerReturnAddress !== 'string' ||
      typeof parsed.sponsorAddress !== 'string' ||
      typeof parsed.agentPkh !== 'string' ||
      typeof parsed.depth !== 'number' ||
      !parsed.policy ||
      typeof parsed.policy !== 'object'
    ) {
      return errCode(
        ErrorCodes.VALIDATION_ERROR,
        'Invalid MissionDatum structure',
      );
    }

    const datum: MissionDatum = {
      version: 1,
      missionId: parsed.missionId,
      rootId: parsed.rootId,
      parentId: parsed.parentId,
      ownerPkh: parsed.ownerPkh,
      ownerReturnAddress: parsed.ownerReturnAddress,
      sponsorAddress: parsed.sponsorAddress,
      agentPkh: parsed.agentPkh,
      depth: parsed.depth,
      policy: {
        maxPayment: String(parsed.policy.maxPayment) as Lovelace,
        recipients: Array.isArray(parsed.policy.recipients)
          ? parsed.policy.recipients.map(String)
          : [],
        expiryMs: Number(parsed.policy.expiryMs),
        mayDelegate: Boolean(parsed.policy.mayDelegate),
        maxDepth: Number(parsed.policy.maxDepth),
      },
      asset: 'lovelace',
    };

    return ok(datum);
  } catch (error) {
    return errCode(
      ErrorCodes.VALIDATION_ERROR,
      `Failed to decode MissionDatum: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
