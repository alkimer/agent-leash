import { MeshTxBuilder, type IFetcher, type UTxO } from '@meshsdk/core';
import { describe, expect, it } from 'vitest';
import { CUSTODY_ROOT_REFS, CustodialKeyring, isCustodyRootRef, type KeyRootSource } from './custody.js';

function memorySource(): KeyRootSource & { roots: Map<string, string> } {
  const roots = new Map<string, string>();
  return {
    roots,
    ensureKeyRoot(network, rootRef, generate) {
      const key = `${network}:${rootRef}`;
      if (!roots.has(key)) roots.set(key, generate());
      return roots.get(key)!;
    },
  };
}

describe('C02 CustodialKeyring (ADR-001 D2/D3)', () => {
  it('creates four separate roots and derives distinct, deterministic accounts', async () => {
    const source = memorySource();
    const keyring = await CustodialKeyring.create(source, 'preprod');
    expect(source.roots.size).toBe(4);
    for (const ref of Object.values(CUSTODY_ROOT_REFS)) {
      expect(source.roots.get(`preprod:${ref}`)!.split(' ')).toHaveLength(24);
      expect(isCustodyRootRef(ref)).toBe(true);
    }
    expect(isCustodyRootRef('default-sponsor-root')).toBe(false);

    const t1 = keyring.account('treasury', 1);
    const t2 = keyring.account('treasury', 2);
    const s1 = keyring.account('sponsor', 1);
    expect(t1.address).toMatch(/^addr_test1v/);
    expect(t1.keyHash).toHaveLength(56);
    expect(t1.derivationPath).toBe("m/1852'/1815'/1'/0/0");
    expect(new Set([t1.address, t2.address, s1.address, keyring.distributor().address]).size).toBe(4);

    // Same mnemonics → same addresses after a restart
    const again = await CustodialKeyring.create(source, 'preprod');
    expect(again.account('treasury', 1).address).toBe(t1.address);
    expect(source.roots.size).toBe(4);
  });

  it('signs a real transaction with one witness per custodial signer', async () => {
    const keyring = await CustodialKeyring.create(memorySource(), 'preprod');
    const owner = keyring.account('treasury', 1);
    const sponsor = keyring.account('sponsor', 1);

    const utxos: UTxO[] = [
      {
        input: { txHash: 'a'.repeat(64), outputIndex: 0 },
        output: { address: owner.address, amount: [{ unit: 'lovelace', quantity: '20000000' }] },
      },
      {
        input: { txHash: 'b'.repeat(64), outputIndex: 1 },
        output: { address: sponsor.address, amount: [{ unit: 'lovelace', quantity: '5000000' }] },
      },
    ];
    const fetcher = {
      fetchUTxOs: async (hash: string, index?: number) =>
        utxos.filter((u) => u.input.txHash === hash && (index === undefined || u.input.outputIndex === index)),
    } as unknown as IFetcher;

    const txHex = await new MeshTxBuilder({ fetcher })
      .txIn('a'.repeat(64), 0, [{ unit: 'lovelace', quantity: '20000000' }], owner.address)
      .txIn('b'.repeat(64), 1, [{ unit: 'lovelace', quantity: '5000000' }], sponsor.address)
      .txOut(owner.address, [{ unit: 'lovelace', quantity: '10000000' }])
      .changeAddress(sponsor.address)
      .complete();

    const signed = keyring.signTx(txHex, [
      { root: 'treasury', accountIndex: 1 },
      { root: 'sponsor', accountIndex: 1 },
    ]);
    expect(signed).not.toBe(txHex);
    // Two vkey witnesses → the witness set grows by two (pubkey + signature) entries
    expect(signed.length).toBeGreaterThan(txHex.length + 2 * (64 + 128));
  });
});
