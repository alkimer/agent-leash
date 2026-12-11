/**
 * C02 Local Signer & Key Registry — Demo/DevNet signing, witness attachment,
 * and transaction body hash verification.
 *
 * Never stores or logs real production seeds/mnemonics.
 */

import { createHash } from 'node:crypto';
import {
  ErrorCodes,
  errCode,
  ok,
  type Address,
  type KeyHash,
  type Result,
} from '../shared/index.js';
import { TEST_ACTORS, type ActorRole } from '../cli/fixtures.js';
import {
  decodeTxEnvelope,
  encodeTxEnvelope,
  type InMemoryTxBody,
  type InMemoryTxWitness,
} from './provider.js';

export interface RegisteredActor {
  actorId: string;
  role: ActorRole;
  keyHash: KeyHash;
  address: Address;
  /** Non-secret deterministic label/tag for demo/devnet witness generation. */
  keyTag?: string;
}

export interface SignedTxResult {
  txCbor: string;
  txHash: string;
  bodyHash: string;
  witnesses: InMemoryTxWitness[];
}

export class LocalKeyRegistry {
  private readonly byId = new Map<string, RegisteredActor>();
  private readonly byKeyHash = new Map<KeyHash, RegisteredActor>();

  registerActor(actor: RegisteredActor): void {
    const normalized: RegisteredActor = {
      ...actor,
      keyHash: actor.keyHash.toLowerCase(),
    };
    this.byId.set(normalized.actorId, normalized);
    this.byKeyHash.set(normalized.keyHash, normalized);
  }

  getActor(actorId: string): RegisteredActor | null {
    return this.byId.get(actorId) ?? null;
  }

  getActorByKeyHash(keyHash: KeyHash): RegisteredActor | null {
    return this.byKeyHash.get(keyHash.toLowerCase()) ?? null;
  }

  findFirstByRole(role: ActorRole): RegisteredActor | null {
    for (const actor of this.byId.values()) {
      if (actor.role === role) {
        return actor;
      }
    }
    return null;
  }

  listActors(): RegisteredActor[] {
    return [...this.byId.values()];
  }

  clear(): void {
    this.byId.clear();
    this.byKeyHash.clear();
  }
}

const defaultRegistry = new LocalKeyRegistry();

export function registerActor(
  actor: RegisteredActor,
  registry: LocalKeyRegistry = defaultRegistry,
): void {
  registry.registerActor(actor);
}

export function getRegisteredActor(
  actorId: string,
  registry: LocalKeyRegistry = defaultRegistry,
): RegisteredActor | null {
  return registry.getActor(actorId);
}

/**
 * Convenience helper to populate a registry with deterministic DevNet test actors
 * from `cli/fixtures.ts` (TEST ONLY).
 */
export function registerTestActorFixtures(
  registry: LocalKeyRegistry = defaultRegistry,
): void {
  for (const actor of Object.values(TEST_ACTORS)) {
    registry.registerActor({
      actorId: actor.id,
      role: actor.role,
      keyHash: actor.keyHash,
      address: actor.address,
      keyTag: `devnet-fixture-${actor.id}`,
    });
  }
}

/**
 * Compute deterministic 32-byte (64-hex) hash of the transaction body (excluding witnesses).
 * Guarantees that adding witnesses does not alter the body hash.
 */
export function computeBodyHash(txCbor: string): string {
  const envelope = decodeTxEnvelope(txCbor);
  if (envelope) {
    return hashTxBody(envelope.body);
  }
  return createHash('blake2b512')
    .update(txCbor.trim())
    .digest('hex')
    .slice(0, 64);
}

export function hashTxBody(body: InMemoryTxBody): string {
  const payload: Record<string, unknown> = {
    kind: body.kind,
    inputs: body.inputs,
    outputs: body.outputs,
    mint: body.mint,
    fee: body.fee,
    requiredSigners: body.requiredSigners,
    validityStartSlot: body.validityStartSlot ?? null,
    validityEndSlot: body.validityEndSlot ?? null,
  };
  if (body.metadata !== undefined) {
    payload.metadata = body.metadata;
  }
  const canonical = JSON.stringify(payload);
  return createHash('blake2b512').update(canonical).digest('hex').slice(0, 64);
}

function createDemoWitness(
  actor: RegisteredActor,
  bodyHash: string,
): InMemoryTxWitness {
  const signature = createHash('sha256')
    .update(`${actor.keyTag ?? actor.actorId}:${actor.keyHash}:${bodyHash}`)
    .digest('hex');

  return {
    keyHash: actor.keyHash,
    signature,
    role: actor.role,
    bodyHash,
  };
}

function appendWitnessToTx(
  txCbor: string,
  witness: InMemoryTxWitness,
  expectedBodyHash?: string,
): Result<SignedTxResult> {
  const envelope = decodeTxEnvelope(txCbor);
  if (!envelope) {
    return errCode(
      ErrorCodes.TX_SIGN_FAILED,
      'Cannot sign: invalid transaction envelope',
    );
  }

  const actualBodyHash = hashTxBody(envelope.body);
  if (actualBodyHash !== envelope.bodyHash) {
    return errCode(
      ErrorCodes.TX_BODY_MISMATCH,
      'Transaction body hash does not match envelope bodyHash',
    );
  }

  if (expectedBodyHash && actualBodyHash !== expectedBodyHash) {
    return errCode(
      ErrorCodes.TX_BODY_MISMATCH,
      `Expected bodyHash ${expectedBodyHash} but got ${actualBodyHash}`,
    );
  }

  if (witness.bodyHash !== actualBodyHash) {
    return errCode(
      ErrorCodes.TX_BODY_MISMATCH,
      `Witness bodyHash ${witness.bodyHash} does not match tx bodyHash ${actualBodyHash}`,
    );
  }

  const deduped = envelope.witnesses.filter(
    (w) => w.keyHash.toLowerCase() !== witness.keyHash.toLowerCase(),
  );
  deduped.push({
    ...witness,
    keyHash: witness.keyHash.toLowerCase(),
  });

  const updated = {
    ...envelope,
    witnesses: deduped,
  };

  return ok({
    txCbor: encodeTxEnvelope(updated),
    txHash: updated.txHash,
    bodyHash: actualBodyHash,
    witnesses: updated.witnesses,
  });
}

/** Sign a transaction with a registered agent's local key. */
export function signAsAgent(
  txCbor: string,
  agentId: string,
  registry: LocalKeyRegistry = defaultRegistry,
): Result<SignedTxResult> {
  const actor = registry.getActor(agentId);
  if (!actor) {
    return errCode(
      ErrorCodes.UNKNOWN_AGENT,
      `Agent '${agentId}' is not registered in LocalKeyRegistry`,
    );
  }
  if (actor.role !== 'agent') {
    return errCode(
      ErrorCodes.FORBIDDEN,
      `Actor '${agentId}' has role '${actor.role}', expected 'agent'`,
    );
  }

  const bodyHash = computeBodyHash(txCbor);
  const witness = createDemoWitness(actor, bodyHash);
  return appendWitnessToTx(txCbor, witness);
}

/** Sign a transaction with a registered sponsor's local key. */
export function signAsSponsor(
  txCbor: string,
  sponsorId?: string,
  registry: LocalKeyRegistry = defaultRegistry,
): Result<SignedTxResult> {
  const actor = sponsorId
    ? registry.getActor(sponsorId)
    : registry.findFirstByRole('sponsor');

  if (!actor) {
    return errCode(
      ErrorCodes.TX_SIGN_FAILED,
      sponsorId
        ? `Sponsor '${sponsorId}' is not registered in LocalKeyRegistry`
        : 'No sponsor actor registered in LocalKeyRegistry',
    );
  }
  if (actor.role !== 'sponsor') {
    return errCode(
      ErrorCodes.FORBIDDEN,
      `Actor '${actor.actorId}' has role '${actor.role}', expected 'sponsor'`,
    );
  }

  const bodyHash = computeBodyHash(txCbor);
  const witness = createDemoWitness(actor, bodyHash);
  return appendWitnessToTx(txCbor, witness);
}

/** Sign a transaction as owner in DevNet/demo mode only. */
export function signAsOwnerDemo(
  txCbor: string,
  ownerId?: string,
  registry: LocalKeyRegistry = defaultRegistry,
): Result<SignedTxResult> {
  const actor = ownerId
    ? registry.getActor(ownerId)
    : registry.findFirstByRole('owner');

  if (!actor) {
    return errCode(
      ErrorCodes.TX_SIGN_FAILED,
      ownerId
        ? `Owner '${ownerId}' is not registered in LocalKeyRegistry`
        : 'No owner actor registered in LocalKeyRegistry',
    );
  }
  if (actor.role !== 'owner') {
    return errCode(
      ErrorCodes.FORBIDDEN,
      `Actor '${actor.actorId}' has role '${actor.role}', expected 'owner'`,
    );
  }

  const bodyHash = computeBodyHash(txCbor);
  const witness = createDemoWitness(actor, bodyHash);
  return appendWitnessToTx(txCbor, witness);
}

/**
 * Attach an external owner witness (e.g. from CIP-30 wallet) after verifying
 * that the transaction body hash has not changed.
 */
export function attachOwnerWitness(
  unsignedTxCbor: string,
  witness: InMemoryTxWitness,
  expectedBodyHash?: string,
): Result<SignedTxResult> {
  return appendWitnessToTx(unsignedTxCbor, witness, expectedBodyHash);
}
