/**
 * C09 Recovery CLI (ADR-001 D7) — close mission UTxOs straight on chain,
 * independent of the API process. Missions are discovered on chain (not in SQLite).
 *
 * Keys, two sources:
 *   --org <orgId>   custodial model: the org's Treasury + Sponsor accounts derived from the
 *                   HD roots kept in SQLite (DB_PATH, default data/agent-leash.sqlite).
 *   (no --org)      legacy smoke keys: --owner-key / --sponsor-key mnemonic files.
 *
 * Usage (from off-chain/):
 *   npx tsx src/cli/close-mission.ts --org fravega --list        # open missions of that client
 *   npx tsx src/cli/close-mission.ts --org fravega <txHash#i>    # dry run: build + evaluate only
 *   npx tsx src/cli/close-mission.ts --org fravega --all --yes   # close all of them (signs + submits)
 *
 * Options:
 *   --org <orgId>         custodial organization (keys from the DB keyring)
 *   --db <file>           SQLite path (default: $DB_PATH or data/agent-leash.sqlite)
 *   --owner-key <file>    legacy owner mnemonic   (default: data/private/preprod/owner.mnemonic)
 *   --sponsor-key <file>  legacy sponsor mnemonic (default: data/private/preprod/sponsor.mnemonic)
 *
 * Every mission's lovelace returns to the `owner_return_address` in its datum;
 * the validator enforces that, the owner signature and the token burn. The
 * sponsor pays the fee (self-funded close is not implemented in the validator).
 */

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  buildMeshCloseTx,
  CustodialKeyring,
  createChainProvider,
  decodeOnChainMissionDatum,
  DemeterBlockfrostProvider,
  DemeterMeshProvider,
  getAppliedMissionScript,
  loadOrCreateMnemonicWallet,
  signMeshTxPartially,
  submitAndConfirm,
  type MissionDatum,
} from '../chain/index.js';
import type { ChainUtxo, Lovelace, MissionView } from '../shared/index.js';
import { SqliteMissionStore } from '../storage/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '../../..');
const rootEnvPath = resolve(ROOT, '.env');
if (existsSync(rootEnvPath)) {
  dotenv.config({ path: rootEnvPath });
}

interface OpenMission {
  utxo: ChainUtxo;
  missionId: string;
  datum: MissionDatum;
}

interface CloseKeys {
  owner: { address: string; keyHash: string };
  sponsor: { address: string };
  sign: (txHex: string) => Promise<string>;
  close: () => void;
}

/** Custodial keys of an organization, from the DB keyring (never creates roots or accounts). */
async function orgKeys(orgId: string, dbPath: string): Promise<CloseKeys> {
  if (!existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);
  const store = new SqliteMissionStore(dbPath);
  const treasury = store.getTreasuryWallet(orgId, 'preprod');
  const sponsor = store.getSponsorWalletSync(orgId, 'preprod');
  if (!treasury || !sponsor) throw new Error(`Organization '${orgId}' has no custodial wallets on preprod`);
  const keyring = await CustodialKeyring.create(
    {
      ensureKeyRoot: (network, rootRef) => {
        const mnemonic = store.getKeyRoot(network, rootRef);
        if (!mnemonic) throw new Error(`Key root '${rootRef}' is missing in ${dbPath}`);
        return mnemonic;
      },
    },
    'preprod',
  );
  const t = keyring.account('treasury', treasury.accountIndex);
  const sp = keyring.account('sponsor', sponsor.accountIndex);
  if (t.address !== treasury.treasuryAddress || sp.address !== sponsor.sponsorAddress) {
    throw new Error(`Keyring does not derive the addresses stored for '${orgId}' (simulated org?)`);
  }
  return {
    owner: { address: t.address, keyHash: t.keyHash },
    sponsor: { address: sp.address },
    sign: async (txHex) =>
      keyring.signTx(txHex, [
        { root: 'treasury', accountIndex: treasury.accountIndex },
        { root: 'sponsor', accountIndex: sponsor.accountIndex },
      ]),
    close: () => store.close(),
  };
}

/** Legacy smoke-test keys from mnemonic files. */
async function fileKeys(ownerKey: string, sponsorKey: string): Promise<CloseKeys> {
  const owner = await loadOrCreateMnemonicWallet(ownerKey);
  const sponsor = await loadOrCreateMnemonicWallet(sponsorKey);
  return {
    owner: { address: owner.address, keyHash: owner.keyHash },
    sponsor: { address: sponsor.address },
    sign: (txHex) => signMeshTxPartially(txHex, [owner.wallet, sponsor.wallet]),
    close: () => {},
  };
}

function parseArgs(argv: string[]) {
  const opts = {
    list: false,
    all: false,
    yes: false,
    ownerKey: resolve(ROOT, 'data/private/preprod/owner.mnemonic'),
    sponsorKey: resolve(ROOT, 'data/private/preprod/sponsor.mnemonic'),
    org: undefined as string | undefined,
    db: resolve(ROOT, 'off-chain', process.env.DB_PATH?.trim() || 'data/agent-leash.sqlite'),
    refs: [] as string[],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--list') opts.list = true;
    else if (a === '--all') opts.all = true;
    else if (a === '--yes') opts.yes = true;
    else if (a === '--owner-key') opts.ownerKey = resolve(argv[++i]);
    else if (a === '--sponsor-key') opts.sponsorKey = resolve(argv[++i]);
    else if (a === '--org') opts.org = argv[++i];
    else if (a === '--db') opts.db = resolve(argv[++i]);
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
  const keys = opts.org ? await orgKeys(opts.org, opts.db) : await fileKeys(opts.ownerKey, opts.sponsorKey);
  const owner = keys.owner;

  const open: OpenMission[] = [];
  for (const utxo of await chain.listAddressUtxos(script.scriptAddress)) {
    const tokenUnit = Object.keys(utxo.assets).find((u) => u.startsWith(script.policyId));
    if (!tokenUnit || !utxo.inlineDatumCbor) continue;
    try {
      const datum = decodeOnChainMissionDatum(utxo.inlineDatumCbor);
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

  const sponsor = keys.sponsor;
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
    const signed = await keys.sign(built.data.txHex);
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
