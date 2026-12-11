/**
 * C09 Agent-Leash house wallets (ADR-001) — keep every real wallet in the database.
 *
 * Usage (from off-chain/):
 *   npx tsx src/cli/house-wallets.ts list
 *       every real wallet (Agent-Leash's and clients'), holder, address and on-chain balance
 *   npx tsx src/cli/house-wallets.ts import-smoke
 *       copy the smoke-test seeds (data/private/<network>/{owner,sponsor,agent,recipient}.mnemonic)
 *       into key_roots and register them as Agent-Leash wallets (the files are left untouched)
 *   npx tsx src/cli/house-wallets.ts transfer --from <walletId> --to <walletId|addr> --ada <n> [--yes]
 *       move tADA between Agent-Leash wallets (dry run without --yes). Sources: smoke-* or distributor.
 *
 * Options: --db <file> (default $DB_PATH or data/agent-leash.sqlite), --network preprod.
 * Seeds are read from / written to the DB and never printed.
 * CRUCIAL PENDING (ADR-001 §3.1): seeds are plaintext in SQLite until they move to a KMS/HSM.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  buildMeshTransferTx,
  CustodialKeyring,
  createChainProvider,
  DemeterBlockfrostProvider,
  DemeterMeshProvider,
  loadMnemonicWallet,
  signMeshTxPartially,
  submitAndConfirm,
} from '../chain/index.js';
import type { Network } from '../shared/index.js';
import { SqliteMissionStore } from '../storage/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '../../..');
if (existsSync(resolve(ROOT, '.env'))) dotenv.config({ path: resolve(ROOT, '.env') });

const SMOKE_WALLETS: Array<{ name: string; description: string }> = [
  { name: 'owner', description: 'Smoke preprod: owner de prueba (fondos de testeo de Agent-Leash)' },
  { name: 'sponsor', description: 'Smoke preprod: sponsor de prueba' },
  { name: 'agent', description: 'Smoke preprod: agente de prueba' },
  { name: 'recipient', description: 'Smoke preprod: destinatario de pagos de prueba' },
];

function parseArgs(argv: string[]) {
  const opts = {
    command: argv[0] ?? '',
    db: resolve(ROOT, 'off-chain', process.env.DB_PATH?.trim() || 'data/agent-leash.sqlite'),
    network: 'preprod' as Network,
    from: '',
    to: '',
    ada: '',
    yes: false,
  };
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--db') opts.db = resolve(argv[++i]!);
    else if (a === '--network') opts.network = argv[++i] as Network;
    else if (a === '--from') opts.from = argv[++i]!;
    else if (a === '--to') opts.to = argv[++i]!;
    else if (a === '--ada') opts.ada = argv[++i]!;
    else if (a === '--yes') opts.yes = true;
    else throw new Error(`Unknown argument '${a}'`);
  }
  return opts;
}

function adaToLovelace(ada: string): string {
  if (!/^\d+(\.\d{1,6})?$/.test(ada)) throw new Error(`Invalid --ada '${ada}'`);
  const [int, frac = ''] = ada.split('.');
  return (BigInt(int!) * 1_000_000n + BigInt(frac.padEnd(6, '0'))).toString();
}

function chainProvider(): DemeterBlockfrostProvider {
  const chain = createChainProvider('preprod', process.env);
  if (!(chain instanceof DemeterBlockfrostProvider)) throw new Error('Expected Demeter on preprod');
  return chain;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (!existsSync(opts.db)) throw new Error(`Database not found: ${opts.db}`);
  const store = new SqliteMissionStore(opts.db);
  try {
    if (opts.command === 'import-smoke') {
      for (const w of SMOKE_WALLETS) {
        const file = resolve(ROOT, 'data/private', opts.network, `${w.name}.mnemonic`);
        if (!existsSync(file)) {
          console.log(`- ${w.name}: no file ${file}, skipped`);
          continue;
        }
        const words = readFileSync(file, 'utf8').trim().split(/\s+/);
        const loaded = await loadMnemonicWallet(words);
        const rootRef = `imported-smoke-${w.name}`;
        store.importKeyRoot(opts.network, rootRef, words.join(' '));
        const rec = store.upsertHouseWallet({
          network: opts.network,
          walletId: `smoke-${w.name}`,
          role: `smoke-${w.name}`,
          rootRef,
          accountIndex: 0,
          addressKind: 'base',
          derivationPath: "m/1852'/1815'/0'/0/0 (stake m/1852'/1815'/0'/2/0)",
          address: loaded.address,
          keyHash: loaded.keyHash,
          description: w.description,
        });
        console.log(`✓ ${rec.walletId} → Agent-Leash  ${rec.address}`);
      }
      return;
    }

    if (opts.command === 'list') {
      const chain = chainProvider();
      for (const w of store.listCustodyWallets(opts.network)) {
        const utxos = await chain.listAddressUtxos(w.address);
        const ada = Number(utxos.reduce((acc, u) => acc + BigInt(u.lovelace), 0n)) / 1e6;
        const holder = w.holder === 'agent-leash' ? 'Agent-Leash' : `cliente ${w.orgId}`;
        console.log(`${holder.padEnd(22)} ${w.role.padEnd(16)} ${w.walletRef.padEnd(18)} ${ada} tADA\n   ${w.address}  (${w.rootRef} #${w.accountIndex})`);
      }
      return;
    }

    if (opts.command === 'transfer') {
      if (!opts.from || !opts.to || !opts.ada) throw new Error('transfer needs --from, --to and --ada');
      const source = store.getHouseWallet(opts.network, opts.from);
      if (!source) throw new Error(`'${opts.from}' is not an Agent-Leash wallet`);
      const target = store.getHouseWallet(opts.network, opts.to);
      const toAddress = target?.address ?? opts.to;
      if (!toAddress.startsWith('addr_test1')) throw new Error(`Invalid destination '${opts.to}'`);
      const lovelace = adaToLovelace(opts.ada);

      let sign: (txHex: string) => Promise<string>;
      if (source.addressKind === 'base') {
        const seed = store.getKeyRoot(opts.network, source.rootRef);
        if (!seed) throw new Error(`Seed '${source.rootRef}' missing in the DB`);
        const loaded = await loadMnemonicWallet(seed.split(' '));
        if (loaded.address !== source.address) throw new Error('Seed does not derive the stored address');
        sign = (txHex) => signMeshTxPartially(txHex, [loaded.wallet]);
      } else if (source.walletId === 'distributor') {
        const keyring = await CustodialKeyring.create(store, opts.network);
        if (keyring.distributor().address !== source.address) throw new Error('Distributor mismatch');
        sign = async (txHex) => keyring.signTx(txHex, [{ root: 'distributor', accountIndex: 0 }]);
      } else {
        throw new Error(`No signer for '${source.walletId}'`);
      }

      const chain = chainProvider();
      const fromUtxos = await chain.listAddressUtxos(source.address);
      const built = await buildMeshTransferTx({
        meshProvider: new DemeterMeshProvider(chain),
        fromAddress: source.address,
        fromUtxos,
        outputs: [{ address: toAddress, lovelace }],
        messageLines: ['Agent-Leash', `house-transfer:${source.walletId}->${target?.walletId ?? 'external'}`],
      });
      if (!built.ok) throw new Error(`${built.error.code}: ${built.error.message}`);
      console.log(`${source.walletId} → ${target?.walletId ?? toAddress}: ${opts.ada} tADA`);
      if (!opts.yes) {
        console.log('DRY RUN: built OK. Re-run with --yes to sign and submit.');
        return;
      }
      const signed = await sign(built.data);
      const res = await submitAndConfirm(chain, signed, {
        evaluateFirst: false,
        maxAttempts: 60,
        pollIntervalMs: 3000,
      });
      if (!res.ok) throw new Error(`${res.error.code}: ${res.error.message}`);
      console.log(`${res.data.status} txHash ${res.data.txHash}`);
      return;
    }

    throw new Error('Command: list | import-smoke | transfer (see the header of house-wallets.ts)');
  } finally {
    store.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
