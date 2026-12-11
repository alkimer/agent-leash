/**
 * C09 Recovery CLI (ADR-001 D7) — close mission UTxOs straight on chain,
 * independent of the API and SQLite. It only needs the blueprint, the chain
 * provider from `.env` (Demeter on preprod) and the owner/sponsor key files.
 *
 * Usage (from off-chain/):
 *   npx tsx src/cli/close-mission.ts --list                 # open missions owned by the owner key
 *   npx tsx src/cli/close-mission.ts <txHash#index> [...]   # dry run: build + evaluate only
 *   npx tsx src/cli/close-mission.ts <txHash#index> --yes   # build, sign and submit
 *   npx tsx src/cli/close-mission.ts --all --yes            # close every open mission of the owner
 *
 * Options:
 *   --owner-key <file>    owner mnemonic   (default: data/private/preprod/owner.mnemonic)
 *   --sponsor-key <file>  sponsor mnemonic (default: data/private/preprod/sponsor.mnemonic)
 *
 * Every mission's lovelace returns to the `owner_return_address` in its datum;
 * the validator enforces that, the owner signature and the token burn. The
 * sponsor pays the fee (self-funded close is not implemented in the validator).
 */

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deserializeDatum, serializeAddressObj } from '@meshsdk/core';
import dotenv from 'dotenv';
import {
  buildMeshCloseTx,
  createChainProvider,
  DemeterBlockfrostProvider,
  DemeterMeshProvider,
  getAppliedMissionScript,
  loadOrCreateMnemonicWallet,
  signMeshTxPartially,
  submitAndConfirm,
  type MissionDatum,
} from '../chain/index.js';
import type { ChainUtxo, Lovelace, MissionView } from '../shared/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '../../..');
const rootEnvPath = resolve(ROOT, '.env');
if (existsSync(rootEnvPath)) {
  dotenv.config({ path: rootEnvPath });
}

type PlutusData =
  | { bytes: string }
  | { int: number | bigint }
  | { list: PlutusData[] }
  | { constructor: number | bigint; fields: PlutusData[] };

interface OpenMission {
  utxo: ChainUtxo;
  missionId: string;
  datum: MissionDatum;
}

const bytes = (d: PlutusData): string => (d as { bytes: string }).bytes;
const int = (d: PlutusData): bigint => BigInt((d as { int: number | bigint }).int);
const constr = (d: PlutusData) => d as { constructor: number | bigint; fields: PlutusData[] };
const bool = (d: PlutusData): boolean => Number(constr(d).constructor) === 1;
const address = (d: PlutusData): string =>
  serializeAddressObj(d as unknown as Parameters<typeof serializeAddressObj>[0], 0);

/** Decode the on-chain `MissionDatum` (15 fields, see spec/mission.md). */
function decodeOnChainDatum(cbor: string): MissionDatum {
  const f = constr(deserializeDatum(cbor) as PlutusData).fields;
  const parent = constr(f[3]);
  return {
    version: 1,
    missionId: bytes(f[1]),
    rootId: bytes(f[2]),
    parentId: Number(parent.constructor) === 0 ? bytes(parent.fields[0]) : null,
    ownerPkh: bytes(f[4]),
    ownerReturnAddress: address(f[5]),
    sponsorAddress: address(f[6]),
    agentPkh: bytes(f[7]),
    policy: {
      maxPayment: int(f[9]).toString() as Lovelace,
      recipients: (f[10] as { list: PlutusData[] }).list.map(address),
      expiryMs: Number(int(f[11])),
      mayDelegate: bool(f[12]),
      maxDepth: Number(int(f[14])),
    },
    depth: Number(int(f[13])),
    asset: 'lovelace',
  };
}

function parseArgs(argv: string[]) {
  const opts = {
    list: false,
    all: false,
    yes: false,
    ownerKey: resolve(ROOT, 'data/private/preprod/owner.mnemonic'),
    sponsorKey: resolve(ROOT, 'data/private/preprod/sponsor.mnemonic'),
    refs: [] as string[],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--list') opts.list = true;
    else if (a === '--all') opts.all = true;
    else if (a === '--yes') opts.yes = true;
    else if (a === '--owner-key') opts.ownerKey = resolve(argv[++i]);
    else if (a === '--sponsor-key') opts.sponsorKey = resolve(argv[++i]);
    else if (/^[0-9a-f]{64}#\d+$/i.test(a)) opts.refs.push(a.toLowerCase());
    else throw new Error(`Unknown argument '${a}'. See the usage at the top of close-mission.ts`);
  }
  return opts;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.list && !opts.all && opts.refs.length === 0) {
    throw new Error('Nothing to do: pass --list, --all or one or more <txHash#index>');
  }

  const script = getAppliedMissionScript();
  const chain = createChainProvider('preprod', process.env, {
    scriptAddress: script.scriptAddress,
  });
  if (!(chain instanceof DemeterBlockfrostProvider)) {
    throw new Error('Expected DemeterBlockfrostProvider for preprod');
  }
  const meshProvider = new DemeterMeshProvider(chain);

  // Never create keys here: a recovery tool must use the existing ones.
  const owner = await loadOrCreateMnemonicWallet(opts.ownerKey);

  const open: OpenMission[] = [];
  for (const utxo of await chain.listAddressUtxos(script.scriptAddress)) {
    const tokenUnit = Object.keys(utxo.assets).find((u) => u.startsWith(script.policyId));
    if (!tokenUnit || !utxo.inlineDatumCbor) continue;
    try {
      const datum = decodeOnChainDatum(utxo.inlineDatumCbor);
      const missionId = tokenUnit.slice(script.policyId.length);
      if (datum.ownerPkh === owner.keyHash && datum.missionId === missionId) {
        open.push({ utxo, missionId, datum });
      }
    } catch {
      // Not an authentic mission datum: ignore.
    }
  }

  console.log(`Script ${script.scriptAddress}`);
  console.log(`Owner  ${owner.address}`);
  console.log(`Open missions owned by this key: ${open.length}`);
  for (const m of open) {
    const ref = `${m.utxo.ref.txHash}#${m.utxo.ref.outputIndex}`;
    const ada = Number(BigInt(m.utxo.lovelace)) / 1e6;
    console.log(`  ${ref}  ${ada} tADA  depth ${m.datum.depth}  mission ${m.missionId.slice(0, 12)}…`);
  }
  if (opts.list) return;

  const targets = opts.all
    ? open
    : opts.refs.map((ref) => {
        const found = open.find((m) => `${m.utxo.ref.txHash}#${m.utxo.ref.outputIndex}` === ref);
        if (!found) throw new Error(`${ref} is not an open mission owned by this owner key`);
        return found;
      });
  if (targets.length === 0) {
    console.log('Nothing to close.');
    return;
  }

  const sponsor = await loadOrCreateMnemonicWallet(opts.sponsorKey);
  if (!opts.yes) {
    console.log('\nDRY RUN: building and evaluating only. Re-run with --yes to sign and submit.');
  }

  for (const m of targets) {
    const ref = `${m.utxo.ref.txHash}#${m.utxo.ref.outputIndex}`;
    if (m.datum.sponsorAddress !== sponsor.address) {
      console.log(`✗ ${ref}: datum sponsor differs from --sponsor-key; skipped`);
      continue;
    }
    const sponsorUtxos = await chain.listAddressUtxos(sponsor.address);
    const mission: MissionView = {
      id: m.missionId,
      rootId: m.datum.rootId,
      parentId: m.datum.parentId,
      ownerPkh: m.datum.ownerPkh,
      ownerReturnAddress: m.datum.ownerReturnAddress,
      sponsorAddress: m.datum.sponsorAddress,
      agentPkh: m.datum.agentPkh,
      depth: m.datum.depth,
      policy: m.datum.policy,
      asset: 'lovelace',
      reserved: m.utxo.lovelace,
      minContinuation: '0' as Lovelace,
      spendable: m.utxo.lovelace,
      utxo: m.utxo.ref,
      status: 'ACTIVE',
      observedAt: new Date().toISOString(),
    };
    const built = await buildMeshCloseTx({
      meshProvider,
      mission,
      missionDatum: m.datum,
      missionUtxo: m.utxo,
      sponsorAddress: sponsor.address,
      sponsorUtxos,
    });
    if (!built.ok) {
      console.log(`✗ ${ref}: build failed: ${built.error.code} - ${built.error.message}`);
      continue;
    }
    if (!opts.yes) {
      console.log(`✓ ${ref}: Close builds and evaluates OK (${Number(BigInt(m.utxo.lovelace)) / 1e6} tADA → owner)`);
      continue;
    }
    const signed = await signMeshTxPartially(built.data.txHex, [owner.wallet, sponsor.wallet]);
    const res = await submitAndConfirm(chain, signed, {
      evaluateFirst: false,
      maxAttempts: 60,
      pollIntervalMs: 3000,
    });
    if (res.ok && res.data.status === 'CONFIRMED') {
      console.log(`✓ ${ref}: CLOSED, txHash ${res.data.txHash}`);
    } else {
      console.log(`? ${ref}: ${JSON.stringify(res)} (check the txHash in the explorer before retrying)`);
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
