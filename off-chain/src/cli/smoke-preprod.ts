/**
 * C10 Preprod Smoke Test — Real end-to-end `CreateRoot -> Pay -> Close`
 * on Cardano Preprod via Demeter Blockfrost + MeshTxBuilder (Plutus V3).
 *
 * Run with: `npx tsx src/cli/smoke-preprod.ts`
 */

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  buildMeshCloseTx,
  buildMeshCreateRootTx,
  buildMeshPayTx,
  createChainProvider,
  DemeterBlockfrostProvider,
  DemeterMeshProvider,
  getAppliedMissionScript,
  loadOrCreateMnemonicWallet,
  signMeshTxPartially,
  submitAndConfirm,
  type MissionDatum,
} from '../chain/index.js';
import type { ChainUtxo, MissionView } from '../shared/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootEnvPath = resolve(__dirname, '../../../.env');
if (existsSync(rootEnvPath)) {
  dotenv.config({ path: rootEnvPath });
}

function sumLovelace(utxos: ChainUtxo[]): bigint {
  return utxos.reduce((acc, u) => acc + BigInt(u.lovelace), 0n);
}

async function waitForUtxoAt(
  provider: DemeterBlockfrostProvider,
  address: string,
  txHash: string,
  timeoutMs = 180_000,
): Promise<ChainUtxo> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const utxos = await provider.listAddressUtxos(address);
    const found = utxos.find((u) => u.ref.txHash === txHash);
    if (found) {
      return found;
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`Timed out waiting for UTxO from ${txHash} at ${address}`);
}

async function main(): Promise<void> {
  const script = getAppliedMissionScript();
  const chain = createChainProvider('preprod', process.env, {
    scriptAddress: script.scriptAddress,
  });
  if (!(chain instanceof DemeterBlockfrostProvider)) {
    throw new Error('Expected DemeterBlockfrostProvider for preprod');
  }
  const meshProvider = new DemeterMeshProvider(chain);

  const keyDir = resolve(__dirname, '../../../data/private/preprod');
  const [owner, sponsor, agent, recipient] = await Promise.all([
    loadOrCreateMnemonicWallet(resolve(keyDir, 'owner.mnemonic'), { createIfMissing: true }),
    loadOrCreateMnemonicWallet(resolve(keyDir, 'sponsor.mnemonic'), { createIfMissing: true }),
    loadOrCreateMnemonicWallet(resolve(keyDir, 'agent.mnemonic'), { createIfMissing: true }),
    loadOrCreateMnemonicWallet(resolve(keyDir, 'recipient.mnemonic'), { createIfMissing: true }),
  ]);

  const [tip, ownerUtxos, sponsorUtxos] = await Promise.all([
    chain.chainTip(),
    chain.listAddressUtxos(owner.address),
    chain.listAddressUtxos(sponsor.address),
  ]);

  const ownerBalance = sumLovelace(ownerUtxos);
  const sponsorBalance = sumLovelace(sponsorUtxos);

  console.log('=== Agent-Leash Preprod Smoke ===');
  console.log(`Slot: ${tip.slot}`);
  console.log(`Owner    : ${owner.address} (${ownerBalance} lovelace, ${ownerUtxos.length} UTxOs)`);
  console.log(`Sponsor  : ${sponsor.address} (${sponsorBalance} lovelace, ${sponsorUtxos.length} UTxOs)`);
  console.log(`Agent    : ${agent.address}`);
  console.log(`Recipient: ${recipient.address}`);

  if (ownerBalance < 7_000_000n || sponsorBalance < 10_000_000n) {
    console.log('\n[ACTION REQUIRED] Fund these preprod addresses with tADA from the Cardano Faucet:');
    if (ownerBalance < 7_000_000n) {
      console.log(`  - Owner (>= 7 tADA):   ${owner.address}`);
    }
    if (sponsorBalance < 10_000_000n) {
      console.log(`  - Sponsor (>= 10 tADA): ${sponsor.address}`);
    }
    return;
  }

  const expiryMs = Date.now() + 3_600_000; // +1 hour
  const rootAmount = '5000000'; // 5 tADA (kept low to save faucet funds)

  console.log('\n1) Building CreateRoot...');
  const rootBuilt = await buildMeshCreateRootTx({
    meshProvider,
    request: {
      operationId: `smoke-root-${Date.now()}`,
      agentId: 'agent-smoke',
      ownerAddress: owner.address,
      amount: rootAmount,
      policy: {
        maxPayment: '2000000',
        recipients: [recipient.address],
        expiryMs,
        mayDelegate: true,
        maxDepth: 2,
      },
      details: {
        description: 'Smoke preprod create root',
        publishOnChain: true,
        publicDescription: 'smoke preprod create_root',
      },
    },
    ownerAddress: owner.address,
    agentAddress: agent.address,
    sponsorAddress: sponsor.address,
    ownerUtxos,
    sponsorUtxos,
    currentSlot: tip.slot,
  });

  if (!rootBuilt.ok) {
    throw new Error(`CreateRoot build failed: ${rootBuilt.error.code} - ${rootBuilt.error.message}`);
  }

  const rootSigned = await signMeshTxPartially(rootBuilt.data.txHex, [owner.wallet, sponsor.wallet]);
  const rootSubmit = await submitAndConfirm(chain, rootSigned, {
    evaluateFirst: false,
    maxAttempts: 60, // ~3 min: preprod blocks can take >60 s
    pollIntervalMs: 3000,
  });
  if (!rootSubmit.ok || rootSubmit.data.status !== 'CONFIRMED') {
    throw new Error(`CreateRoot submit failed: ${JSON.stringify(rootSubmit)}`);
  }
  console.log(`   CONFIRMED CreateRoot txHash: ${rootSubmit.data.txHash}`);
  console.log(`   Mission ID: ${rootBuilt.data.missionId}`);

  const missionDatum: MissionDatum = rootBuilt.data.datum!;
  const missionUtxoAfterRoot = await waitForUtxoAt(
    chain,
    script.scriptAddress,
    rootSubmit.data.txHash,
  );
  const sponsorUtxosAfterRoot = await chain.listAddressUtxos(sponsor.address);
  const tipAfterRoot = await chain.chainTip();

  const missionView: MissionView = {
    id: missionDatum.missionId,
    rootId: missionDatum.rootId,
    parentId: null,
    depth: 0,
    ownerPkh: missionDatum.ownerPkh,
    ownerReturnAddress: missionDatum.ownerReturnAddress,
    sponsorAddress: missionDatum.sponsorAddress,
    agentId: 'agent-smoke',
    agentPkh: missionDatum.agentPkh,
    policy: missionDatum.policy,
    asset: 'lovelace',
    reserved: missionUtxoAfterRoot.lovelace,
    minContinuation: '1500000',
    spendable: (BigInt(missionUtxoAfterRoot.lovelace) - 1_500_000n).toString(),
    status: 'ACTIVE',
    utxo: missionUtxoAfterRoot.ref,
    observedAt: new Date().toISOString(),
  };

  console.log('\n2) Building Pay (1 tADA)...');
  const payBuilt = await buildMeshPayTx({
    meshProvider,
    request: {
      operationId: `smoke-pay-${Date.now()}`,
      recipient: recipient.address,
      amount: '1000000',
      details: {
        description: 'Smoke preprod pay',
        publishOnChain: true,
        publicDescription: 'smoke preprod pay',
      },
    },
    mission: missionView,
    missionDatum,
    missionUtxo: missionUtxoAfterRoot,
    sponsorAddress: sponsor.address,
    sponsorUtxos: sponsorUtxosAfterRoot,
    currentSlot: tipAfterRoot.slot,
  });
  if (!payBuilt.ok) {
    throw new Error(`Pay build failed: ${payBuilt.error.code} - ${payBuilt.error.message}`);
  }

  const paySigned = await signMeshTxPartially(payBuilt.data.txHex, [agent.wallet, sponsor.wallet]);
  const paySubmit = await submitAndConfirm(chain, paySigned, {
    evaluateFirst: false,
    maxAttempts: 60, // ~3 min: preprod blocks can take >60 s
    pollIntervalMs: 3000,
  });
  if (!paySubmit.ok || paySubmit.data.status !== 'CONFIRMED') {
    throw new Error(`Pay submit failed: ${JSON.stringify(paySubmit)}`);
  }
  console.log(`   CONFIRMED Pay txHash: ${paySubmit.data.txHash}`);

  const missionUtxoAfterPay = await waitForUtxoAt(chain, script.scriptAddress, paySubmit.data.txHash);
  const sponsorUtxosAfterPay = await chain.listAddressUtxos(sponsor.address);

  console.log('\n3) Building Close...');
  const closeBuilt = await buildMeshCloseTx({
    meshProvider,
    mission: {
      ...missionView,
      reserved: missionUtxoAfterPay.lovelace,
      spendable: (BigInt(missionUtxoAfterPay.lovelace) - 1_500_000n).toString(),
      utxo: missionUtxoAfterPay.ref,
    },
    missionDatum,
    missionUtxo: missionUtxoAfterPay,
    sponsorAddress: sponsor.address,
    sponsorUtxos: sponsorUtxosAfterPay,
    publishOnChain: true,
    publicDescription: 'smoke preprod close',
  });
  if (!closeBuilt.ok) {
    throw new Error(`Close build failed: ${closeBuilt.error.code} - ${closeBuilt.error.message}`);
  }

  const closeSigned = await signMeshTxPartially(closeBuilt.data.txHex, [owner.wallet, sponsor.wallet]);
  const closeSubmit = await submitAndConfirm(chain, closeSigned, {
    evaluateFirst: false,
    maxAttempts: 60, // ~3 min: preprod blocks can take >60 s
    pollIntervalMs: 3000,
  });
  if (!closeSubmit.ok || closeSubmit.data.status !== 'CONFIRMED') {
    throw new Error(`Close submit failed: ${JSON.stringify(closeSubmit)}`);
  }
  console.log(`   CONFIRMED Close txHash: ${closeSubmit.data.txHash}`);
  console.log('\n✓ Preprod end-to-end smoke test completed!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
