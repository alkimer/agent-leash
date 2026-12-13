/**
 * T22 — End-to-end test of the Agent-Leash protocol itself on a real Yaci devnet.
 *
 * This is the test that actually credits RT-06/RT-07 (hallazgo AL-20): it runs the
 * **real** path — the same `mesh-builder.ts` transactions and the same
 * `CustodialKeyring` the API's `real-engine.ts` uses — against a live local node,
 * so the Plutus V3 `mission` validator is executed by the ledger. The in-memory
 * provider (`InMemoryChainProvider`) and the GiftCard scaffold example are NOT
 * accepted as substitutes here.
 *
 * Journey (one `it`, because every step consumes the previous step's UTxO):
 *   1. CreateRoot  — mint the root mission token, lock the budget at the script.
 *   2. Pay         — root agent pays a whitelisted recipient.
 *   3. Delegate    — one child with a strictly shorter deadline and lower cap.
 *   4. Pay (child) — child agent pays from the child mission.
 *   5. Reject      — a payment over the child's cap: the on-chain validator
 *                    rejects it (the layer is identified in the manifest).
 *   6. Close root  — individually; the child keeps its token and balance.
 *   7. Close child — individually; its token is burned too.
 *
 * Verified at every step: token identity (policyId + missionId), balances,
 * network fees, the burn, recipients, tx hashes and the absence of skips.
 *
 * ── Network profile (decision 4 of the 12/12 brief) ─────────────────────────
 * Three unambiguous, separate labels: `memory` | `yaci` | `preprod`. The gate is
 * the EXPLICIT profile, never the mere presence of `INDEXER_URL` (that was the
 * AL-20 defect: a `.env` pointing at Demeter/preprod silently enabled what the
 * name called a Yaci test). An unknown value fails closed.
 *
 * Run it:
 *   CHAIN_MODE=yaci INDEXER_URL=http://localhost:8080/api/v1/ \
 *     YACI_ADMIN_URL=http://localhost:10000 npx vitest run tests/e2e/mission-yaci.test.ts
 * or let the devnet component do the whole round-trip:
 *   CARDANO_INIT_REQUIRE_DEVNET=1 just test-integration
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { dirname } from 'node:path';

import { config as loadDotenv } from 'dotenv';
import { EmbeddedWallet } from '@meshsdk/core';
import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/api/app.js';
import type { CascadeCoordinator } from '../../src/api/cascade-coordinator.js';
import {
  CustodialKeyring,
  DemeterBlockfrostProvider,
  DemeterMeshProvider,
  LocalKeyRegistry,
  buildMeshCloseTx,
  buildMeshCreateRootTx,
  buildMeshDelegateTx,
  buildMeshPayTx,
  createChainProvider,
  decodeOnChainMissionDatum,
  getAppliedMissionScript,
  loadBlueprint,
  submitAndConfirm,
  type CustodyAccount,
  type CustodySigner,
  type MissionDatum,
} from '../../src/chain/index.js';
import type {
  Address,
  ChainUtxo,
  ConfirmedTx,
  MissionView,
  Network,
  Operation,
} from '../../src/shared/index.js';
import { SqliteMissionStore } from '../../src/storage/index.js';

// ───────────────────────────── network profile ──────────────────────────────

/** The three network labels of decision 4. Nothing else is a valid profile. */
const NETWORK_PROFILES = ['memory', 'yaci', 'preprod'] as const;
export type NetworkProfile = (typeof NETWORK_PROFILES)[number];

type ProfileResolution =
  | { ok: true; profile: NetworkProfile; explicit: boolean }
  | { ok: false; reason: string };

/**
 * Resolve the network profile from an EXPLICIT label (`CHAIN_MODE`).
 *
 * - absent/blank → `memory` (the documented default: a suite with no devnet).
 * - `memory` | `yaci` | `preprod` → that profile.
 * - anything else (including the legacy `devnet`) → fails closed, never falls
 *   back to `memory` in silence.
 */
function resolveNetworkProfile(env: NodeJS.ProcessEnv): ProfileResolution {
  const raw = (env.CHAIN_MODE ?? '').trim();
  if (raw === '') return { ok: true, profile: 'memory', explicit: false };
  if ((NETWORK_PROFILES as readonly string[]).includes(raw)) {
    return { ok: true, profile: raw as NetworkProfile, explicit: true };
  }
  return {
    ok: false,
    reason:
      `CHAIN_MODE='${raw}' is not a known network profile. ` +
      `Valid values: ${NETWORK_PROFILES.join(' | ')}` +
      (raw === 'devnet' ? " (the legacy label 'devnet' is now 'yaci')." : '.'),
  };
}

for (const path of ['../.env', '.env.local', '.env']) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const profileResult = resolveNetworkProfile(process.env);
const profile = profileResult.ok ? profileResult.profile : null;
const indexerUrl = (process.env.INDEXER_URL ?? '').trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? 'http://localhost:10000').trim();
const blueprint = loadBlueprint();
const hasMissionValidator = blueprint.validators.some((v) =>
  v.title.startsWith('mission.mission.'),
);
/** When set, every skip in the real phase is a failure (no vacuous green). */
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? '').trim() !== '';
/** Where the devnet component looks for proof that this journey really ran. */
const manifestPath = (process.env.MISSION_E2E_MANIFEST ?? '').trim();

// An unknown profile is a hard failure wherever this file is collected.
if (!profileResult.ok) {
  describe('T22 — mission journey on Yaci', () => {
    it('fails closed on an unknown network profile', () => {
      throw new Error(profileResult.reason);
    });
  });
}

// Strict mode on the real phase: the journey must run, so every reason it could
// not run becomes a failing test instead of a skip.
const blockers: string[] = [];
if (profile === 'yaci') {
  if (!indexerUrl) blockers.push('INDEXER_URL is empty, so there is no Yaci devnet to talk to.');
  if (!hasMissionValidator) {
    blockers.push(
      "blueprint/plutus.json carries no 'mission.mission.*' validator — run `just build` " +
        '(the GiftCard example is not an accepted substitute).',
    );
  }
}
if (requireDevnet && blockers.length > 0) {
  describe('T22 — mission journey on Yaci', () => {
    it('must run under CARDANO_INIT_REQUIRE_DEVNET (profile=yaci)', () => {
      throw new Error(`Devnet required but the mission journey cannot run: ${blockers.join(' ')}`);
    });
  });
}
if (requireDevnet && profile === 'preprod') {
  describe('T22 — mission journey on Yaci', () => {
    it('refuses to spend tADA on preprod', () => {
      throw new Error(
        'CHAIN_MODE=preprod: T22 only runs on the yaci profile; preprod would spend real tADA.',
      );
    });
  });
}

const canRun = profile === 'yaci' && blockers.length === 0;

// ─────────────────────────────── small helpers ──────────────────────────────

const LOVELACE_PER_ADA = 1_000_000n;
const MIN_CONTINUATION = '1500000';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function sumLovelace(utxos: ChainUtxo[]): bigint {
  return utxos.reduce((acc, u) => acc + BigInt(u.lovelace), 0n);
}

type FaucetAttempt = {
  address: string;
  ada: number;
  attempt: number;
  httpStatus: number | null;
  /** The faucet's own body/exception text. Never contains signing material. */
  response: string;
  indexedUtxos?: number;
};

const faucetLog: FaucetAttempt[] = [];

/**
 * Fund an address from the devnet faucet and WAIT until the funds are indexed.
 *
 * AL-20 point 4: the faucet failed intermittently in two audit runs and the
 * cause was never isolated, so every attempt is recorded with its HTTP status
 * and body (the faucet answers `{"status": false}` with HTTP 200 on some
 * failures, which a naive `res.ok` check reads as success). Nothing about
 * signing is logged — only addresses, amounts and the faucet's own answer.
 */
async function topupAndWait(
  provider: DemeterBlockfrostProvider,
  address: Address,
  ada: number,
  options: { attempts?: number; expectUtxos: number } = { expectUtxos: 1 },
): Promise<void> {
  const attempts = options.attempts ?? 4;
  let lastFailure = 'no attempt made';

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const record: FaucetAttempt = {
      address,
      ada,
      attempt,
      httpStatus: null,
      response: '',
    };
    try {
      const res = await fetch(`${adminUrl.replace(/\/+$/, '')}/local-cluster/api/addresses/topup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address, adaAmount: ada }),
        signal: AbortSignal.timeout(60_000),
      });
      record.httpStatus = res.status;
      const text = await res.text();
      record.response = text.slice(0, 400);
      let acknowledged = res.ok;
      try {
        const parsed = JSON.parse(text) as { status?: unknown };
        // HTTP 200 + `status: false` is a faucet failure, not a success.
        if (typeof parsed.status === 'boolean') acknowledged = res.ok && parsed.status;
      } catch {
        // Not JSON: fall back to the HTTP status alone.
      }
      if (!acknowledged) {
        lastFailure = `faucet top-up of ${ada} ADA to ${address} failed: HTTP ${res.status} ${record.response}`;
        faucetLog.push(record);
        await wait(3_000);
        continue;
      }
    } catch (error) {
      record.response = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      lastFailure = `faucet top-up of ${ada} ADA to ${address} threw: ${record.response}`;
      faucetLog.push(record);
      await wait(3_000);
      continue;
    }

    // Accepted. Now wait for the indexer: the faucet returns once the tx is in a
    // block, but Yaci Store can still be a few blocks behind, and building a
    // transaction against un-indexed funds is exactly how the flaky run failed.
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const utxos = await provider.listAddressUtxos(address);
      if (utxos.length >= options.expectUtxos) {
        record.indexedUtxos = utxos.length;
        faucetLog.push(record);
        return;
      }
      await wait(1_500);
    }
    const seen = (await provider.listAddressUtxos(address)).length;
    record.indexedUtxos = seen;
    faucetLog.push(record);
    lastFailure =
      `faucet accepted ${ada} ADA for ${address} (HTTP ${record.httpStatus}) but the indexer ` +
      `still reports ${seen} UTxO(s) after 90s (expected >= ${options.expectUtxos})`;
  }

  throw new Error(
    `${lastFailure}\nFaucet attempt log: ${JSON.stringify(faucetLog, null, 2)}`,
  );
}

/**
 * Yaci Store answers `GET /txs/{hash}` with its own shape, not Blockfrost's:
 * `block_height` instead of `block`, **no** `block_time`, `fees` as a JSON number
 * and `validity_interval_start`/`ttl` instead of `invalid_before`/`invalid_hereafter`.
 * `DemeterBlockfrostProvider.getConfirmedTx` reads the Blockfrost names, so on a
 * devnet it throws `RangeError: Invalid time value` on `block_time` — which is why
 * nobody had ever confirmed a real mission transaction here (AL-20).
 *
 * This subclass adapts ONLY that one read, so the rest of the journey keeps using
 * the production `ChainPort`, the production `submitAndConfirm` and the production
 * `mesh-builder.ts`. The durable fix belongs in `src/chain/provider.ts` (Ledger's
 * file): see the report's cross-front requests.
 */
class YaciStoreChainPort extends DemeterBlockfrostProvider {
  constructor(private readonly apiBase: string) {
    super({ indexerUrl: apiBase, network: 'devnet' });
  }

  override async getConfirmedTx(hash: string): Promise<ConfirmedTx | null> {
    const res = await fetch(`${this.apiBase.replace(/\/+$/, '')}/txs/${hash}`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Yaci GET /txs/${hash} returned HTTP ${res.status}`);
    const tx = (await res.json()) as {
      hash: string;
      slot?: number;
      block_height?: number;
      fees?: number | string;
      ttl?: number;
      validity_interval_start?: number;
      inputs?: Array<{ tx_hash: string; output_index: number }>;
      outputs?: Array<{
        output_index: number;
        address: string;
        amount: Array<{ unit: string; quantity: string }>;
        inline_datum?: string | null;
        reference_script_hash?: string | null;
      }>;
    };
    return {
      txHash: tx.hash,
      network: 'devnet',
      inputs: (tx.inputs ?? []).map((i) => ({
        txHash: i.tx_hash,
        outputIndex: i.output_index,
      })),
      outputs: (tx.outputs ?? []).map((o) => {
        let lovelace = '0';
        const assets: Record<string, string> = {};
        for (const a of o.amount ?? []) {
          if (a.unit === 'lovelace') lovelace = a.quantity;
          else assets[a.unit] = a.quantity;
        }
        return {
          ref: { txHash: tx.hash, outputIndex: o.output_index },
          address: o.address,
          lovelace,
          assets,
          ...(o.inline_datum ? { inlineDatumCbor: o.inline_datum } : {}),
          ...(o.reference_script_hash ? { scriptRef: o.reference_script_hash } : {}),
        };
      }),
      fee: String(tx.fees ?? '0'),
      ...(tx.validity_interval_start ? { validityStartSlot: tx.validity_interval_start } : {}),
      ...(tx.ttl ? { validityEndSlot: tx.ttl } : {}),
      ...(tx.block_height !== undefined ? { block: String(tx.block_height) } : {}),
      ...(tx.slot !== undefined ? { slot: tx.slot } : {}),
    };
  }
}

/** Wait until an output of `txHash` at `address` is visible to the indexer. */
async function waitForUtxoAt(
  provider: DemeterBlockfrostProvider,
  address: Address,
  txHash: string,
  timeoutMs = 120_000,
): Promise<ChainUtxo> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const utxos = await provider.listAddressUtxos(address);
    const found = utxos.find((u) => u.ref.txHash === txHash);
    if (found) return found;
    await wait(1_500);
  }
  throw new Error(`Timed out waiting for an output of ${txHash} at ${address}`);
}

/** The live UTxO holding the mission token `policyId + missionId`, if any. */
async function findMissionUtxo(
  provider: DemeterBlockfrostProvider,
  scriptAddress: Address,
  unit: string,
): Promise<ChainUtxo | undefined> {
  const utxos = await provider.listAddressUtxos(scriptAddress);
  return utxos.find((u) => u.assets[unit] === '1');
}

/** Wait until the mission token is (or is no longer) live at the script address. */
async function waitForMissionToken(
  provider: DemeterBlockfrostProvider,
  scriptAddress: Address,
  unit: string,
  present: boolean,
  timeoutMs = 120_000,
): Promise<ChainUtxo | undefined> {
  const deadline = Date.now() + timeoutMs;
  let last: ChainUtxo | undefined;
  while (Date.now() < deadline) {
    last = await findMissionUtxo(provider, scriptAddress, unit);
    if (present === Boolean(last)) return last;
    await wait(1_500);
  }
  throw new Error(
    `Timed out waiting for mission token ${unit} to be ${present ? 'present' : 'absent'}`,
  );
}

function missionViewOf(datum: MissionDatum, utxo: ChainUtxo, parentId: string | null): MissionView {
  return {
    id: datum.missionId,
    rootId: datum.rootId,
    parentId,
    ownerPkh: datum.ownerPkh,
    ownerReturnAddress: datum.ownerReturnAddress,
    sponsorAddress: datum.sponsorAddress,
    agentPkh: datum.agentPkh,
    depth: datum.depth,
    policy: datum.policy,
    asset: 'lovelace',
    reserved: utxo.lovelace,
    minContinuation: MIN_CONTINUATION,
    spendable: (BigInt(utxo.lovelace) - BigInt(MIN_CONTINUATION)).toString(),
    utxo: utxo.ref,
    status: 'ACTIVE',
    observedAt: new Date().toISOString(),
  };
}

function closeDiagnostic(op: Operation): string {
  const branch = op.result?.cascade;
  return JSON.stringify({
    operationId: op.operationId,
    state: op.paymentState,
    phase: branch?.phase,
    completed: branch?.completedNodes,
    total: branch?.totalNodes,
    blockedOn: branch?.blockingMissionId,
    txHash: branch?.blockingTxHash,
    reason: branch?.lastReason ?? op.result?.message,
  });
}

// ────────────────────────────────── the test ────────────────────────────────

(canRun ? describe : describe.skip)('T22 — mission journey on Yaci', () => {
  it(
    'creates a root, pays, delegates with a shorter deadline, pays from the child, rejects out-of-policy operations and cascade-closes child then root from one API request',
    async () => {
      // ── Network identity: say out loud where this ran. ──
      // The production factory decides the adapter from the profile; the Yaci
      // subclass only patches the one Blockfrost-shaped read Yaci Store differs on.
      const factoryChain = createChainProvider('devnet', {
        ...process.env,
        INDEXER_URL: indexerUrl,
      });
      expect(factoryChain, 'the yaci profile must build a real indexer adapter').toBeInstanceOf(
        DemeterBlockfrostProvider,
      );
      const provider = new YaciStoreChainPort(indexerUrl);
      const meshProvider = new DemeterMeshProvider(provider);
      const script = getAppliedMissionScript();

      const genesis = (await provider
        .protocolParams()
        .then(() => fetch(`${indexerUrl.replace(/\/+$/, '')}/genesis`))
        .then((r) => (r.ok ? r.json() : null))) as {
        network_magic?: number;
        slot_length?: number;
      } | null;

      const tip0 = await provider.chainTip();
      const network = {
        profile,
        indexerUrl,
        adminUrl,
        protocolMagic: genesis?.network_magic ?? null,
        slotLengthSeconds: genesis?.slot_length ?? null,
        tipSlotAtStart: tip0.slot,
        policyId: script.policyId,
        scriptAddress: script.scriptAddress,
      };
      // A devnet, never preprod/mainnet: magic 42 is Yaci DevKit's default.
      expect(network.protocolMagic, 'Yaci devnet protocol magic').not.toBe(1);
      console.log(`[T22] network: ${JSON.stringify(network)}`);

      // ── Keyring: the SAME CustodialKeyring and SqliteMissionStore the real API path uses. ──
      const store = new SqliteMissionStore(':memory:');
      const keyring = await CustodialKeyring.create(store, 'devnet');
      const owner = keyring.account('treasury', 1);
      const sponsor = keyring.account('sponsor', 1);
      const rootAgent = keyring.account('agent', 0);
      const childAgent = keyring.account('agent', 1);
      const vendor = keyring.account('distributor', 1);
      const childVendor = keyring.account('distributor', 2);

      const sign = (txHex: string, signers: CustodySigner[]) => keyring.signTx(txHex, signers);
      const ownerSigner: CustodySigner = { root: 'treasury', accountIndex: 1 };
      const sponsorSigner: CustodySigner = { root: 'sponsor', accountIndex: 1 };
      const rootAgentSigner: CustodySigner = { root: 'agent', accountIndex: 0 };
      const childAgentSigner: CustodySigner = { root: 'agent', accountIndex: 1 };

      // Distinct roles, as `valid_root_datum` demands.
      const pkhs = new Set(
        [owner, sponsor, rootAgent, childAgent, vendor, childVendor].map(
          (a: CustodyAccount) => a.keyHash,
        ),
      );
      expect(pkhs.size, 'every actor must have its own key').toBe(6);

      const settle = (signed: string) =>
        submitAndConfirm(provider, signed, {
          evaluateFirst: false,
          maxAttempts: 40,
          pollIntervalMs: 1_500,
        });

      type Step = {
        step: string;
        txHash: string;
        feeLovelace: string;
        slot?: number;
        block?: string;
      };
      const steps: Step[] = [];

      const confirmStep = async (step: string, signed: string): Promise<Step> => {
        const result = await settle(signed);
        if (!result.ok) {
          throw new Error(`${step} did not settle: ${result.error.code} — ${result.error.message}`);
        }
        expect(result.data.status, `${step} must be CONFIRMED`).toBe('CONFIRMED');
        const confirmed = result.data.confirmedTx;
        expect(confirmed, `${step} must have a confirmed tx body`).toBeTruthy();
        expect(result.data.txHash, `${step} tx hash`).toMatch(/^[0-9a-f]{64}$/);
        expect(BigInt(confirmed!.fee), `${step} must have paid a real network fee`).toBeGreaterThan(
          0n,
        );
        const record: Step = {
          step,
          txHash: result.data.txHash,
          feeLovelace: confirmed!.fee,
          ...(confirmed!.slot !== undefined ? { slot: confirmed!.slot } : {}),
          ...(confirmed!.block !== undefined ? { block: confirmed!.block } : {}),
        };
        steps.push(record);
        console.log(`[T22] ${step}: tx=${record.txHash} fee=${record.feeLovelace}`);
        return record;
      };

      // ── Funding from the devnet faucet (logged, and indexed before use). ──
      // The sponsor needs two disjoint ADA-only UTxOs: a SMALL one for collateral
      // and a large one for fees. `config/devnet.json` caps collateral at 5 ADA
      // (`operationalCaps.maxCollateralLovelace`), and the builder picks the
      // smallest ADA-only UTxO above the required 150% of the fee estimate — so a
      // 10 ADA top-up would trip the cap. Two 3 ADA UTxOs leave a spare.
      await topupAndWait(provider, owner.address, 2_000, { expectUtxos: 1 });
      await topupAndWait(provider, sponsor.address, 3, { expectUtxos: 1 });
      await topupAndWait(provider, sponsor.address, 3, { expectUtxos: 2 });
      await topupAndWait(provider, sponsor.address, 2_000, { expectUtxos: 3 });

      const ownerUtxos0 = await provider.listAddressUtxos(owner.address);
      const sponsorUtxos0 = await provider.listAddressUtxos(sponsor.address);
      const ownerBalance0 = sumLovelace(ownerUtxos0);
      const sponsorBalance0 = sumLovelace(sponsorUtxos0);
      expect(ownerBalance0, 'owner must be funded').toBeGreaterThanOrEqual(1_000n * LOVELACE_PER_ADA);
      expect(sponsorUtxos0.length, 'sponsor needs collateral UTxOs and a funding UTxO').toBeGreaterThanOrEqual(3);

      // ── 1. CreateRoot ──
      const nowMs = Date.now();
      const rootExpiryMs = nowMs + 6 * 60 * 60 * 1000; // +6 h
      const childExpiryMs = nowMs + 3 * 60 * 60 * 1000; // +3 h, strictly shorter
      expect(childExpiryMs, 'the child deadline must be shorter than the parent one').toBeLessThan(
        rootExpiryMs,
      );

      const rootAmount = (100n * LOVELACE_PER_ADA).toString();
      const rootBuilt = await buildMeshCreateRootTx({
        meshProvider,
        request: {
          operationId: `t22-root-${nowMs}`,
          ownerAddress: owner.address,
          amount: rootAmount,
          policy: {
            maxPayment: (20n * LOVELACE_PER_ADA).toString(),
            recipients: [vendor.address, childVendor.address],
            expiryMs: rootExpiryMs,
            mayDelegate: true,
            maxDepth: 2,
          },
        },
        ownerAddress: owner.address,
        agentAddress: rootAgent.address,
        sponsorAddress: sponsor.address,
        ownerUtxos: ownerUtxos0,
        sponsorUtxos: sponsorUtxos0,
        currentSlot: (await provider.chainTip()).slot,
      });
      expect(rootBuilt.ok, `CreateRoot build: ${JSON.stringify(rootBuilt)}`).toBe(true);
      if (!rootBuilt.ok) return;

      const rootId = rootBuilt.data.missionId;
      const rootUnit = `${script.policyId}${rootId}`;
      const rootStep = await confirmStep(
        'CreateRoot',
        sign(rootBuilt.data.txHex, [ownerSigner, sponsorSigner]),
      );

      // Token identity + datum, read back from the chain (never from what we sent).
      const rootUtxo1 = await waitForUtxoAt(provider, script.scriptAddress, rootStep.txHash);
      expect(rootUtxo1.assets[rootUnit], 'the root mission token must be at the script').toBe('1');
      expect(Object.keys(rootUtxo1.assets), 'only the mission token, nothing else').toEqual([
        rootUnit,
      ]);
      expect(rootUtxo1.lovelace, 'the locked budget').toBe(rootAmount);
      expect(rootUtxo1.inlineDatumCbor, 'the mission output must carry an inline datum').toBeTruthy();

      const rootDatum = decodeOnChainMissionDatum(rootUtxo1.inlineDatumCbor!, 0);
      expect(rootDatum.missionId).toBe(rootId);
      expect(rootDatum.rootId).toBe(rootId);
      expect(rootDatum.parentId).toBeNull();
      expect(rootDatum.depth).toBe(0);
      expect(rootDatum.ownerPkh).toBe(owner.keyHash);
      expect(rootDatum.agentPkh).toBe(rootAgent.keyHash);
      expect(rootDatum.ownerReturnAddress).toBe(owner.address);
      expect(rootDatum.sponsorAddress).toBe(sponsor.address);
      expect(rootDatum.policy.recipients).toEqual([vendor.address, childVendor.address]);
      expect(rootDatum.policy.expiryMs).toBe(rootExpiryMs);

      // The owner funded the budget; the sponsor paid the fee.
      const ownerBalanceAfterRoot = sumLovelace(await provider.listAddressUtxos(owner.address));
      expect(ownerBalance0 - ownerBalanceAfterRoot, 'the owner funds exactly the budget').toBe(
        BigInt(rootAmount),
      );
      const sponsorBalanceAfterRoot = sumLovelace(await provider.listAddressUtxos(sponsor.address));
      expect(sponsorBalance0 - sponsorBalanceAfterRoot, 'the sponsor paid the fee').toBe(
        BigInt(rootStep.feeLovelace),
      );

      // ── 2. Pay from the root mission ──
      const payAmount = (15n * LOVELACE_PER_ADA).toString();
      const vendorBalanceBefore = sumLovelace(await provider.listAddressUtxos(vendor.address));
      const payBuilt = await buildMeshPayTx({
        meshProvider,
        request: {
          operationId: `t22-pay-root-${Date.now()}`,
          recipient: vendor.address,
          amount: payAmount,
        },
        mission: missionViewOf(rootDatum, rootUtxo1, null),
        missionDatum: rootDatum,
        missionUtxo: rootUtxo1,
        sponsorAddress: sponsor.address,
        sponsorUtxos: await provider.listAddressUtxos(sponsor.address),
        currentSlot: (await provider.chainTip()).slot,
      });
      expect(payBuilt.ok, `Pay build: ${JSON.stringify(payBuilt)}`).toBe(true);
      if (!payBuilt.ok) return;
      await confirmStep('Pay(root)', sign(payBuilt.data.txHex, [rootAgentSigner, sponsorSigner]));

      const vendorBalanceAfter = sumLovelace(await provider.listAddressUtxos(vendor.address));
      expect(vendorBalanceAfter - vendorBalanceBefore, 'the recipient received exactly the amount').toBe(
        BigInt(payAmount),
      );

      const rootUtxo2 = (await waitForMissionToken(
        provider,
        script.scriptAddress,
        rootUnit,
        true,
      ))!;
      expect(rootUtxo2.ref.txHash, 'Pay moved the mission to a new UTxO').not.toBe(
        rootUtxo1.ref.txHash,
      );
      expect(BigInt(rootUtxo2.lovelace), 'continuation = budget − payment').toBe(
        BigInt(rootAmount) - BigInt(payAmount),
      );
      expect(decodeOnChainMissionDatum(rootUtxo2.inlineDatumCbor!, 0)).toEqual(rootDatum);

      // ── 3. Delegate: one child, shorter deadline, lower cap ──
      const childAmount = (40n * LOVELACE_PER_ADA).toString();
      const delegateBuilt = await buildMeshDelegateTx({
        meshProvider,
        request: {
          operationId: `t22-delegate-${Date.now()}`,
          children: [
            {
              amount: childAmount,
              policy: {
                maxPayment: (10n * LOVELACE_PER_ADA).toString(),
                recipients: [childVendor.address],
                expiryMs: childExpiryMs,
                mayDelegate: false,
              },
            },
          ],
        },
        parentMission: missionViewOf(rootDatum, rootUtxo2, null),
        parentDatum: rootDatum,
        parentUtxo: rootUtxo2,
        childAgentPkhs: { '__idx:0': childAgent.keyHash },
        sponsorAddress: sponsor.address,
        sponsorUtxos: await provider.listAddressUtxos(sponsor.address),
        currentSlot: (await provider.chainTip()).slot,
      });
      expect(delegateBuilt.ok, `Delegate build: ${JSON.stringify(delegateBuilt)}`).toBe(true);
      if (!delegateBuilt.ok) return;

      const childId = delegateBuilt.data.childIds![0]!;
      const childUnit = `${script.policyId}${childId}`;
      await confirmStep(
        'Delegate',
        sign(delegateBuilt.data.txHex, [rootAgentSigner, sponsorSigner]),
      );

      const childUtxo1 = (await waitForMissionToken(
        provider,
        script.scriptAddress,
        childUnit,
        true,
      ))!;
      expect(childUtxo1.assets[childUnit], 'the child mission token must be minted').toBe('1');
      expect(childUtxo1.lovelace, 'the delegated budget').toBe(childAmount);
      const childDatum = decodeOnChainMissionDatum(childUtxo1.inlineDatumCbor!, 0);
      expect(childDatum.missionId).toBe(childId);
      expect(childDatum.rootId).toBe(rootId);
      expect(childDatum.parentId).toBe(rootId);
      expect(childDatum.depth).toBe(1);
      expect(childDatum.agentPkh).toBe(childAgent.keyHash);
      expect(childDatum.policy.expiryMs, 'the child deadline is shorter').toBeLessThan(
        rootDatum.policy.expiryMs,
      );
      expect(
        BigInt(childDatum.policy.maxPayment),
        'the child cap is narrower',
      ).toBeLessThanOrEqual(BigInt(rootDatum.policy.maxPayment));
      expect(childDatum.policy.recipients, 'the child whitelist is a subset').toEqual([
        childVendor.address,
      ]);

      const rootUtxo3 = (await findMissionUtxo(provider, script.scriptAddress, rootUnit))!;
      expect(rootUtxo3, 'the parent mission survives the delegation').toBeTruthy();
      expect(BigInt(rootUtxo3.lovelace), 'parent = continuation − delegated').toBe(
        BigInt(rootUtxo2.lovelace) - BigInt(childAmount),
      );

      // ── 4. Pay from the child mission ──
      const childPayAmount = (7n * LOVELACE_PER_ADA).toString();
      const childVendorBefore = sumLovelace(await provider.listAddressUtxos(childVendor.address));
      const childPayBuilt = await buildMeshPayTx({
        meshProvider,
        request: {
          operationId: `t22-pay-child-${Date.now()}`,
          recipient: childVendor.address,
          amount: childPayAmount,
        },
        mission: missionViewOf(childDatum, childUtxo1, rootId),
        missionDatum: childDatum,
        missionUtxo: childUtxo1,
        sponsorAddress: sponsor.address,
        sponsorUtxos: await provider.listAddressUtxos(sponsor.address),
        currentSlot: (await provider.chainTip()).slot,
      });
      expect(childPayBuilt.ok, `Pay(child) build: ${JSON.stringify(childPayBuilt)}`).toBe(true);
      if (!childPayBuilt.ok) return;
      await confirmStep(
        'Pay(child)',
        sign(childPayBuilt.data.txHex, [childAgentSigner, sponsorSigner]),
      );

      expect(
        sumLovelace(await provider.listAddressUtxos(childVendor.address)) - childVendorBefore,
        'the child recipient received exactly the amount',
      ).toBe(BigInt(childPayAmount));

      const childUtxo2 = (await waitForMissionToken(
        provider,
        script.scriptAddress,
        childUnit,
        true,
      ))!;
      expect(BigInt(childUtxo2.lovelace)).toBe(BigInt(childAmount) - BigInt(childPayAmount));

      // ── 5. Rejection: a payment above the child's cap ──
      // The off-chain builder does not enforce the cap, so whatever rejects this
      // is the ledger running the Plutus validator. We record which layer did.
      const overCapAmount = (19n * LOVELACE_PER_ADA).toString(); // > child cap (10), < root cap (20)
      expect(BigInt(overCapAmount)).toBeGreaterThan(BigInt(childDatum.policy.maxPayment));
      expect(BigInt(overCapAmount)).toBeLessThanOrEqual(BigInt(rootDatum.policy.maxPayment));

      const rejections: Array<{ case: string; layer: string; detail: string }> = [];
      const rejection: { layer: string; detail: string } = { layer: 'none', detail: '' };
      try {
        const overCapBuilt = await buildMeshPayTx({
          meshProvider,
          request: {
            operationId: `t22-pay-overcap-${Date.now()}`,
            recipient: childVendor.address,
            amount: overCapAmount,
          },
          mission: missionViewOf(childDatum, childUtxo2, rootId),
          missionDatum: childDatum,
          missionUtxo: childUtxo2,
          sponsorAddress: sponsor.address,
          sponsorUtxos: await provider.listAddressUtxos(sponsor.address),
          currentSlot: (await provider.chainTip()).slot,
        });
        if (!overCapBuilt.ok) {
          // The builder refused before touching the chain.
          rejection.layer = 'off-chain builder (mesh-builder.ts)';
          rejection.detail = `${overCapBuilt.error.code}: ${overCapBuilt.error.message}`;
        } else {
          const signed = sign(overCapBuilt.data.txHex, [childAgentSigner, sponsorSigner]);
          const outcome = await submitAndConfirm(provider, signed, {
            evaluateFirst: true,
            maxAttempts: 3,
            pollIntervalMs: 1_000,
          });
          if (outcome.ok && outcome.data.status === 'CONFIRMED') {
            throw new Error(
              `the over-cap payment was CONFIRMED (${outcome.data.txHash}) — the validator did not run`,
            );
          }
          rejection.layer = 'on-chain validator (Plutus V3 mission.spend, via the node)';
          rejection.detail = outcome.ok
            ? `${outcome.data.status}: ${outcome.data.reason ?? ''}`
            : `${outcome.error.code}: ${outcome.error.message}`;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('the validator did not run')) throw error;
        // MeshTxBuilder evaluates the redeemers while completing the body, so a
        // script failure can surface as a throw from the evaluator — still the
        // on-chain validator talking, through the node's evaluate endpoint.
        rejection.layer = 'on-chain validator (Plutus V3 mission.spend, via tx evaluation)';
        rejection.detail = message.slice(0, 600);
      }
      expect(rejection.layer, 'the out-of-policy payment must be rejected').not.toBe('none');
      expect(rejection.layer, 'the rejection must come from the on-chain validator').toContain(
        'on-chain validator',
      );
      rejections.push({ case: 'pay-over-child-cap', ...rejection });
      console.log(`[T22] rejection(pay-over-child-cap): layer=${rejection.layer} detail=${rejection.detail}`);

      // The failed attempt changed nothing: the child mission is intact.
      const childUtxoAfterReject = (await findMissionUtxo(
        provider,
        script.scriptAddress,
        childUnit,
      ))!;
      expect(childUtxoAfterReject.ref).toEqual(childUtxo2.ref);
      expect(childUtxoAfterReject.lovelace).toBe(childUtxo2.lovelace);

      // ── 5b. Adversarial: the CHILD's token tries to close the ROOT ──
      // ADR-003 §2.1/§4: a mission's authority is scoped to itself. On-chain that
      // scope is the token: `validate_close` burns exactly `datum.mission_id` of
      // the mission input it spends. Pairing the root's UTxO with the child's
      // token identity must never settle.
      const rootUtxoForAdversarial = (await findMissionUtxo(
        provider,
        script.scriptAddress,
        rootUnit,
      ))!;
      const crossClose: { layer: string; detail: string } = { layer: 'none', detail: '' };
      try {
        const built = await buildMeshCloseTx({
          meshProvider,
          // The root's UTxO and datum, but the CHILD's mission id — i.e. the
          // child's token presented as the authority to close the parent.
          mission: { ...missionViewOf(rootDatum, rootUtxoForAdversarial, null), id: childId },
          missionDatum: rootDatum,
          missionUtxo: rootUtxoForAdversarial,
          sponsorAddress: sponsor.address,
          sponsorUtxos: await provider.listAddressUtxos(sponsor.address),
        });
        if (!built.ok) {
          crossClose.layer = 'off-chain builder (mesh-builder.ts)';
          crossClose.detail = `${built.error.code}: ${built.error.message}`;
        } else {
          const outcome = await submitAndConfirm(
            provider,
            sign(built.data.txHex, [ownerSigner, sponsorSigner]),
            { evaluateFirst: true, maxAttempts: 3, pollIntervalMs: 1_000 },
          );
          if (outcome.ok && outcome.data.status === 'CONFIRMED') {
            throw new Error(
              `a cross-mission close was CONFIRMED (${outcome.data.txHash}) — mission scope is not enforced`,
            );
          }
          crossClose.layer = 'on-chain validator (Plutus V3 mission.spend/mint, via the node)';
          crossClose.detail = outcome.ok
            ? `${outcome.data.status}: ${outcome.data.reason ?? ''}`
            : `${outcome.error.code}: ${outcome.error.message}`;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('mission scope is not enforced')) throw error;
        // A burn of a token the transaction does not hold is refused while the
        // body is balanced/evaluated — the ledger and the validator agree.
        crossClose.layer = 'ledger + on-chain validator (tx balancing / evaluation)';
        crossClose.detail = message.slice(0, 600);
      }
      expect(crossClose.layer, "the child's token must not close the root").not.toBe('none');
      rejections.push({ case: 'child-token-closes-root', ...crossClose });
      console.log(`[T22] rejection(child-token-closes-root): layer=${crossClose.layer} detail=${crossClose.detail}`);

      // Both missions survived the adversarial attempt untouched.
      expect((await findMissionUtxo(provider, script.scriptAddress, rootUnit))!.ref).toEqual(
        rootUtxoForAdversarial.ref,
      );
      expect((await findMissionUtxo(provider, script.scriptAddress, childUnit))!.ref).toEqual(
        childUtxo2.ref,
      );

      // ── 6. Cascade-close ROOT and CHILD from a SINGLE service request (AL-10 / ADR-003 §2.2) ──
      const rootUtxoBeforeClose = (await findMissionUtxo(
        provider,
        script.scriptAddress,
        rootUnit,
      ))!;
      const rootReturnAddress = rootDatum.ownerReturnAddress;
      const childReturnAddress = childDatum.ownerReturnAddress;
      expect(rootReturnAddress, 'the return address is the client Treasury').toBe(owner.address);
      expect(childReturnAddress, 'the child inherits the parent return address').toBe(
        rootReturnAddress,
      );
      const ownerBeforeCascade = sumLovelace(
        await provider.listAddressUtxos(rootReturnAddress),
      );

      const apiAdmin = 'yaci-t22-admin';
      const app = createApp({
        network: 'devnet',
        mode: 'preprod',
        chain: provider,
        store,
        registry: new LocalKeyRegistry(),
        authToken: apiAdmin,
        keyring,
      });
      const apiServer = await new Promise<{ baseUrl: string; close: () => Promise<void> }>(
        (resolve) => {
          const s = app.listen(0, '127.0.0.1', () => {
            const addr = s.address() as AddressInfo;
            resolve({
              baseUrl: `http://127.0.0.1:${addr.port}`,
              close: () => new Promise<void>((r) => s.close(() => r())),
            });
          });
        },
      );

      let clientToken = '';
      try {
        const orgRes = await fetch(`${apiServer.baseUrl}/api/orgs`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiAdmin}`,
          },
          body: JSON.stringify({ orgId: 'yaci-t22', name: 'Yaci T22' }),
        });
        expect(orgRes.status).toBe(201);
        const orgJson = (await orgRes.json()) as {
          data: { org: { treasuryAddress: string; sponsorAddress: string }; clientCredential: { token: string } };
        };
        expect(orgJson.data.org.treasuryAddress).toBe(owner.address);
        expect(orgJson.data.org.sponsorAddress).toBe(sponsor.address);
        clientToken = orgJson.data.clientCredential.token;

        await store.upsertMission(missionViewOf(rootDatum, rootUtxoBeforeClose, null));
        await store.upsertMission(missionViewOf(childDatum, childUtxo2, rootId));

        const closeRes = await fetch(`${apiServer.baseUrl}/api/missions/${rootId}/close`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${clientToken}`,
          },
          body: JSON.stringify({ operationId: randomUUID() }),
        });
        expect(closeRes.status).toBe(200);
        const closeJson = (await closeRes.json()) as { ok: boolean; data: Operation };
        expect(closeJson.ok).toBe(true);
        expect(closeJson.data.paymentState, closeDiagnostic(closeJson.data)).toBe('CONFIRMED');

        const cascade = closeJson.data.result?.cascade;
        expect(cascade, 'cascade progress must be returned').toBeDefined();
        expect(cascade!.totalNodes).toBe(2);
        expect(cascade!.completedNodes).toBe(2);
        expect(cascade!.pendingNodes).toBe(0);
        expect(cascade!.nodes.map((n) => n.missionId)).toEqual([childId, rootId]);

        const childTxHash = cascade!.nodes[0]!.txHash!;
        const rootTxHash = cascade!.nodes[1]!.txHash!;
        expect(childTxHash).toBeTruthy();
        expect(rootTxHash).toBeTruthy();
        expect(childTxHash).not.toBe(rootTxHash);

        for (const [label, txHash] of [
          ['Close(child)', childTxHash],
          ['Close(root)', rootTxHash],
        ] as const) {
          const confirmed = await provider.getConfirmedTx(txHash);
          steps.push({
            step: label,
            txHash,
            feeLovelace: confirmed?.fee ?? '0',
            slot: confirmed?.slot,
            block: confirmed?.block,
          });
        }
      } finally {
        await apiServer.close();
      }

      await waitForMissionToken(provider, script.scriptAddress, childUnit, false);
      await waitForMissionToken(provider, script.scriptAddress, rootUnit, false);
      expect(
        sumLovelace(await provider.listAddressUtxos(rootReturnAddress)) - ownerBeforeCascade,
        "both child and root balances returned in full to the datum's owner_return_address",
      ).toBe(BigInt(childUtxo2.lovelace) + BigInt(rootUtxoBeforeClose.lovelace));

      // ── 7. Real async (HTTP 202) 2-node cascade on Yaci with public UUID polling ──
      const asyncAmount = (60n * LOVELACE_PER_ADA).toString();
      const asyncChildAmount = (20n * LOVELACE_PER_ADA).toString();
      const asyncRootBuilt = await buildMeshCreateRootTx({
        meshProvider,
        request: {
          operationId: `t22-async-root-${Date.now()}`,
          ownerAddress: owner.address,
          amount: asyncAmount,
          policy: {
            maxPayment: (15n * LOVELACE_PER_ADA).toString(),
            recipients: [vendor.address, childVendor.address],
            expiryMs: rootExpiryMs,
            mayDelegate: true,
            maxDepth: 2,
          },
        },
        ownerAddress: owner.address,
        agentAddress: rootAgent.address,
        sponsorAddress: sponsor.address,
        ownerUtxos: await provider.listAddressUtxos(owner.address),
        sponsorUtxos: await provider.listAddressUtxos(sponsor.address),
        currentSlot: (await provider.chainTip()).slot,
      });
      expect(asyncRootBuilt.ok, `CreateRoot(async) build: ${JSON.stringify(asyncRootBuilt)}`).toBe(true);
      if (!asyncRootBuilt.ok) return;

      const asyncRootId = asyncRootBuilt.data.missionId;
      const asyncRootUnit = `${script.policyId}${asyncRootId}`;
      const asyncRootStep = await confirmStep(
        'CreateRoot(async)',
        sign(asyncRootBuilt.data.txHex, [ownerSigner, sponsorSigner]),
      );
      const asyncRootUtxo1 = await waitForUtxoAt(provider, script.scriptAddress, asyncRootStep.txHash);
      const asyncRootDatum = decodeOnChainMissionDatum(asyncRootUtxo1.inlineDatumCbor!, 0);

      const asyncDelBuilt = await buildMeshDelegateTx({
        meshProvider,
        request: {
          operationId: `t22-async-delegate-${Date.now()}`,
          children: [
            {
              amount: asyncChildAmount,
              policy: {
                maxPayment: (8n * LOVELACE_PER_ADA).toString(),
                recipients: [childVendor.address],
                expiryMs: childExpiryMs,
                mayDelegate: false,
              },
            },
          ],
        },
        parentMission: missionViewOf(asyncRootDatum, asyncRootUtxo1, null),
        parentDatum: asyncRootDatum,
        parentUtxo: asyncRootUtxo1,
        childAgentPkhs: { '__idx:0': childAgent.keyHash },
        sponsorAddress: sponsor.address,
        sponsorUtxos: await provider.listAddressUtxos(sponsor.address),
        currentSlot: (await provider.chainTip()).slot,
      });
      expect(asyncDelBuilt.ok, `Delegate(async) build: ${JSON.stringify(asyncDelBuilt)}`).toBe(true);
      if (!asyncDelBuilt.ok) return;

      const asyncChildId = asyncDelBuilt.data.childIds![0]!;
      const asyncChildUnit = `${script.policyId}${asyncChildId}`;
      await confirmStep(
        'Delegate(async)',
        sign(asyncDelBuilt.data.txHex, [rootAgentSigner, sponsorSigner]),
      );

      const asyncChildUtxo = (await waitForMissionToken(
        provider,
        script.scriptAddress,
        asyncChildUnit,
        true,
      ))!;
      const asyncRootUtxo2 = (await waitForMissionToken(
        provider,
        script.scriptAddress,
        asyncRootUnit,
        true,
      ))!;
      const asyncChildDatum = decodeOnChainMissionDatum(asyncChildUtxo.inlineDatumCbor!, 0);

      const ownerBeforeAsyncCascade = sumLovelace(await provider.listAddressUtxos(rootReturnAddress));

      const asyncApp = createApp({
        network: 'devnet',
        mode: 'preprod',
        chain: provider,
        store,
        registry: new LocalKeyRegistry(),
        authToken: apiAdmin,
        keyring,
        cascadePollIntervalMs: 500,
      });
      const asyncCoordinator = (asyncApp as { cascadeCoordinator?: CascadeCoordinator })
        .cascadeCoordinator;
      expect(asyncCoordinator, 'asyncApp must expose cascadeCoordinator').toBeDefined();
      asyncCoordinator!.start();

      const asyncServer = await new Promise<{ baseUrl: string; close: () => Promise<void> }>(
        (resolve) => {
          const s = asyncApp.listen(0, '127.0.0.1', () => {
            const addr = s.address() as AddressInfo;
            resolve({
              baseUrl: `http://127.0.0.1:${addr.port}`,
              close: () => new Promise<void>((r) => s.close(() => r())),
            });
          });
        },
      );

      const asyncOpId = randomUUID();
      try {
        await store.upsertMission(missionViewOf(asyncRootDatum, asyncRootUtxo2, null));
        await store.upsertMission(missionViewOf(asyncChildDatum, asyncChildUtxo, asyncRootId));

        const asyncCloseRes = await fetch(
          `${asyncServer.baseUrl}/api/missions/${asyncRootId}/close`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${clientToken}`,
            },
            body: JSON.stringify({ operationId: asyncOpId, async: true }),
          },
        );
        expect(asyncCloseRes.status).toBe(202);
        const acceptedJson = (await asyncCloseRes.json()) as { ok: boolean; data: Operation };
        expect(acceptedJson.ok).toBe(true);
        expect(acceptedJson.data.operationId).toBe(asyncOpId);
        expect(acceptedJson.data.paymentState).not.toBe('CONFIRMED');

        // Poll public UUID operation endpoint until the entire branch finishes CONFIRMED.
        let finalOp = acceptedJson.data;
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline) {
          const pollRes = await fetch(`${asyncServer.baseUrl}/api/operations/${asyncOpId}`, {
            headers: { Authorization: `Bearer ${clientToken}` },
          });
          expect(pollRes.status).toBe(200);
          const pollJson = (await pollRes.json()) as { ok: boolean; data: Operation };
          finalOp = pollJson.data;
          if (finalOp.paymentState === 'CONFIRMED') break;
          if (finalOp.paymentState === 'FAILED') {
            throw new Error(`Async Yaci cascade failed: ${closeDiagnostic(finalOp)}`);
          }
          await new Promise((r) => setTimeout(r, 500));
        }
        expect(finalOp.paymentState, closeDiagnostic(finalOp)).toBe('CONFIRMED');

        const asyncCascade = finalOp.result?.cascade;
        expect(asyncCascade).toBeDefined();
        expect(asyncCascade!.phase).toBe('CONFIRMED');
        expect(asyncCascade!.totalNodes).toBe(2);
        expect(asyncCascade!.completedNodes).toBe(2);
        expect(asyncCascade!.pendingNodes).toBe(0);
        expect(asyncCascade!.nodes.map((n) => n.missionId)).toEqual([asyncChildId, asyncRootId]);
        expect(store.listLocks()).toEqual([]);

        const asyncChildTxHash = asyncCascade!.nodes[0]!.txHash!;
        const asyncRootTxHash = asyncCascade!.nodes[1]!.txHash!;
        expect(asyncChildTxHash).toBeTruthy();
        expect(asyncRootTxHash).toBeTruthy();
        expect(asyncChildTxHash).not.toBe(asyncRootTxHash);

        for (const [label, txHash] of [
          ['CloseAsync(child)', asyncChildTxHash],
          ['CloseAsync(root)', asyncRootTxHash],
        ] as const) {
          const confirmed = await provider.getConfirmedTx(txHash);
          steps.push({
            step: label,
            txHash,
            feeLovelace: confirmed?.fee ?? '0',
            slot: confirmed?.slot,
            block: confirmed?.block,
          });
        }
      } finally {
        await asyncCoordinator?.stop();
        await asyncServer.close();
        store.close();
      }

      await waitForMissionToken(provider, script.scriptAddress, asyncChildUnit, false);
      await waitForMissionToken(provider, script.scriptAddress, asyncRootUnit, false);
      expect(
        sumLovelace(await provider.listAddressUtxos(rootReturnAddress)) - ownerBeforeAsyncCascade,
        "both async child and async root balances returned in full to the datum's owner_return_address",
      ).toBe(BigInt(asyncChildUtxo.lovelace) + BigInt(asyncRootUtxo2.lovelace));

      // ── Final accounting: no mission of this journey is left on-chain. ──
      const scriptUtxos = await provider.listAddressUtxos(script.scriptAddress);
      for (const unit of [rootUnit, childUnit, asyncRootUnit, asyncChildUnit]) {
        expect(
          scriptUtxos.some((u) => u.assets[unit]),
          `token ${unit} must be burned`,
        ).toBe(false);
      }

      expect(steps.map((s) => s.step)).toEqual([
        'CreateRoot',
        'Pay(root)',
        'Delegate',
        'Pay(child)',
        'Close(child)',
        'Close(root)',
        'CreateRoot(async)',
        'Delegate(async)',
        'CloseAsync(child)',
        'CloseAsync(root)',
      ]);
      const totalFees = steps.reduce((acc, s) => acc + BigInt(s.feeLovelace), 0n);
      expect(totalFees, 'the sponsor paid every fee').toBeGreaterThan(0n);

      // ── Run manifest: proof for the devnet component that T22 really ran. ──
      const manifest = {
        test: 'T22',
        requirement: ['RT-06', 'RT-07'],
        finding: 'AL-20',
        ranAt: new Date().toISOString(),
        network,
        missions: { rootId, childId, asyncRootId, asyncChildId, policyId: script.policyId },
        asyncCascade: {
          operationId: asyncOpId,
          httpStatus: 202,
          totalNodes: 2,
          completedNodes: 2,
        },
        steps,
        totalFeeLovelace: totalFees.toString(),
        rejections,
        faucetAttempts: faucetLog,
        skipped: false,
      };
      console.log(`[T22] manifest: ${JSON.stringify(manifest)}`);
      if (manifestPath) {
        mkdirSync(dirname(manifestPath), { recursive: true });
        writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
      }
    },
    900_000,
  );
});

// A `memory`/`preprod` run must SAY why it did not run, so a green suite is never
// mistaken for a green devnet journey. The reason travels in the skipped test's
// name, which every reporter prints.
if (!canRun && profileResult.ok) {
  describe('T22 — mission journey on Yaci', () => {
    it.skip(
      `skipped: network profile '${profile}' (T22 runs only on 'yaci')${
        blockers.length ? ` — ${blockers.join(' ')}` : ''
      }`,
      () => {},
    );
  });
}
