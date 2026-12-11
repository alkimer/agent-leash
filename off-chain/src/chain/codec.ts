/**
 * C02 Codec — Blueprint loader, MissionDatum encoding/decoding, and deterministic ID derivation.
 * Degrades gracefully when `blueprint/plutus.json` is not yet generated.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ErrorCodes,
  errCode,
  ok,
  type Address,
  type KeyHash,
  type Lovelace,
  type MissionId,
  type OutRef,
  type Policy,
  type Result,
} from '../shared/index.js';
import { bundledBlueprint } from '../blueprint.generated.js';

export const DEFAULT_SCRIPT_HASH =
  '00000000000000000000000000000000000000000000000000000001';
export const DEFAULT_POLICY_ID = DEFAULT_SCRIPT_HASH;
export const DEFAULT_SCRIPT_ADDRESS: Address =
  'addr_test1wqag3rt979nep9g2wtdwu8mr4gz6m4kjdpp5zp705km8wys6t2kla';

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
    scriptHash: DEFAULT_SCRIPT_HASH,
    policyId: DEFAULT_POLICY_ID,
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
      hash: typeof v.hash === 'string' ? v.hash : DEFAULT_SCRIPT_HASH,
      compiledCode: typeof v.compiledCode === 'string' ? v.compiledCode : undefined,
    }));

  const missionValidator =
    validators.find((v) => v.title === 'mission.mission.spend') ??
    validators.find((v) => v.title === 'mission.mission.mint') ??
    validators[0];
  const primaryHash = missionValidator?.hash ?? DEFAULT_SCRIPT_HASH;

  return {
    loaded: validators.length > 0,
    source,
    validators,
    scriptHash: primaryHash,
    policyId: primaryHash,
    raw,
  };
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
 * Encode `MissionDatum` as canonical JSON string for `InMemoryChainProvider` and transport.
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
 * Encode `MissionDatum` into MeshJS / Cardano Plutus Data JSON representation.
 */
export function encodeMissionDatumPlutusJson(datum: MissionDatum): Record<string, unknown> {
  return {
    constructor: 0,
    fields: [
      { int: datum.version },
      { bytes: datum.missionId },
      { bytes: datum.rootId },
      datum.parentId === null
        ? { constructor: 1, fields: [] }
        : { constructor: 0, fields: [{ bytes: datum.parentId }] },
      { bytes: datum.ownerPkh },
      { bytes: Buffer.from(datum.ownerReturnAddress, 'utf8').toString('hex') },
      { bytes: Buffer.from(datum.sponsorAddress, 'utf8').toString('hex') },
      { bytes: datum.agentPkh },
      { int: datum.depth },
      {
        constructor: 0,
        fields: [
          { int: Number(BigInt(datum.policy.maxPayment)) },
          {
            list: datum.policy.recipients.map((r) => ({
              bytes: Buffer.from(r, 'utf8').toString('hex'),
            })),
          },
          { int: datum.policy.expiryMs },
          { constructor: datum.policy.mayDelegate ? 1 : 0, fields: [] },
          { int: datum.policy.maxDepth },
        ],
      },
    ],
  };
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
