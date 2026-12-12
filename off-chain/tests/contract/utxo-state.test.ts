/**
 * T07 — a historical output must never be read as a live one (AL-07), and a UTxO listing
 * must not silently truncate (AL-18).
 *
 * Shared contract 2 of the remediation brief: an output is current, spent or unknown.
 * Shared contract 3: `CONFIRMED` is the only success; a missing proof stays pending.
 */

import { describe, expect, it } from 'vitest';
import {
  DemeterBlockfrostProvider,
  InMemoryChainProvider,
  type OutputState,
} from '../../src/chain/index.js';

const SPONSOR = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq000020';
const RECIPIENT = 'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3';

/** Drive `DemeterBlockfrostProvider` against a scripted HTTP surface, with no network. */
function withStubbedFetch<T>(
  routes: Record<string, (url: URL) => { status: number; body: unknown }>,
  run: (provider: DemeterBlockfrostProvider, calls: string[]) => Promise<T>,
): Promise<T> {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(`${url.pathname}${url.search}`);
    const handler = routes[url.pathname];
    if (!handler) {
      return new Response('not stubbed', { status: 500 });
    }
    const { status, body } = handler(url);
    return new Response(status === 404 ? 'not found' : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const provider = new DemeterBlockfrostProvider({
    indexerUrl: 'https://indexer.invalid',
    apiKey: 'test-key',
    network: 'preprod',
    pageSize: 2,
    maxPages: 10,
  });

  return run(provider, calls).finally(() => {
    globalThis.fetch = original;
  });
}

const TX = 'a'.repeat(64);
const SPENDER = 'b'.repeat(64);

const txOutputs = (consumedByTx: string | null | undefined) => ({
  inputs: [],
  outputs: [
    {
      address: SPONSOR,
      output_index: 0,
      amount: [{ unit: 'lovelace', quantity: '15000000' }],
      ...(consumedByTx === undefined ? {} : { consumed_by_tx: consumedByTx }),
    },
  ],
});

describe('T07 — historical vs. unspent outputs (real provider)', () => {
  it('reports SPENT from consumed_by_tx and refuses to hand back a live UTxO', async () => {
    await withStubbedFetch(
      {
        [`/txs/${TX}/utxos`]: () => ({ status: 200, body: txOutputs(SPENDER) }),
      },
      async (provider) => {
        const ref = { txHash: TX, outputIndex: 0 };

        const historical = await provider.getHistoricalOutput(ref);
        expect(historical).not.toBeNull();
        expect(historical?.lovelace).toBe('15000000');

        const state = await provider.getOutputState(ref);
        expect(state.state satisfies OutputState).toBe('SPENT');
        expect(state).toMatchObject({ consumedByTx: SPENDER });

        // The live reads must not surface a spent output, i.e. no phantom balance.
        expect(await provider.getUnspentOutput(ref)).toBeNull();
        expect(await provider.getUtxo(ref)).toBeNull();
      },
    );
  });

  it('normalizes the spending hash for comparison and never attributes an invalid hash', async () => {
    for (const raw of [SPENDER.toUpperCase(), 'incomplete']) {
      await withStubbedFetch(
        { [`/txs/${TX}/utxos`]: () => ({ status: 200, body: txOutputs(raw) }) },
        async (provider) => {
          const state = await provider.getOutputState({ txHash: TX, outputIndex: 0 });
          if (raw === 'incomplete') {
            expect(state.state).toBe('UNKNOWN');
            expect(state.consumedByTx).toBeUndefined();
          } else {
            expect(state).toMatchObject({ state: 'SPENT', consumedByTx: SPENDER });
          }
        },
      );
    }
  });

  it('reports UNSPENT when the adapter answers consumed_by_tx: null', async () => {
    await withStubbedFetch(
      { [`/txs/${TX}/utxos`]: () => ({ status: 200, body: txOutputs(null) }) },
      async (provider) => {
        const ref = { txHash: TX, outputIndex: 0 };
        expect((await provider.getOutputState(ref)).state).toBe('UNSPENT');
        expect(await provider.getUtxo(ref)).not.toBeNull();
      },
    );
  });

  it('falls back to the address UTxO set when consumed_by_tx is absent', async () => {
    // Output exists historically but is no longer in the address UTxO set -> SPENT.
    await withStubbedFetch(
      {
        [`/txs/${TX}/utxos`]: () => ({ status: 200, body: txOutputs(undefined) }),
        [`/addresses/${SPONSOR}/utxos`]: () => ({ status: 200, body: [] }),
      },
      async (provider) => {
        const ref = { txHash: TX, outputIndex: 0 };
        expect((await provider.getOutputState(ref)).state).toBe('SPENT');
        expect(await provider.getUtxo(ref)).toBeNull();
      },
    );

    // Still in the address UTxO set -> UNSPENT.
    await withStubbedFetch(
      {
        [`/txs/${TX}/utxos`]: () => ({ status: 200, body: txOutputs(undefined) }),
        [`/addresses/${SPONSOR}/utxos`]: () => ({
          status: 200,
          body: [
            {
              tx_hash: TX,
              output_index: 0,
              amount: [{ unit: 'lovelace', quantity: '15000000' }],
            },
          ],
        }),
      },
      async (provider) => {
        expect((await provider.getOutputState({ txHash: TX, outputIndex: 0 })).state).toBe(
          'UNSPENT',
        );
      },
    );
  });

  it('does not close a row on an isolated 404: the state is UNKNOWN, not SPENT', async () => {
    await withStubbedFetch(
      { [`/txs/${TX}/utxos`]: () => ({ status: 404, body: null }) },
      async (provider) => {
        const state = await provider.getOutputState({ txHash: TX, outputIndex: 0 });
        expect(state.state).toBe('UNKNOWN');
        expect(state.utxo).toBeNull();
      },
    );
  });

  it('treats a transport failure as UNKNOWN rather than spent', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('ECONNRESET');
    }) as typeof fetch;
    try {
      const provider = new DemeterBlockfrostProvider({
        indexerUrl: 'https://indexer.invalid',
        apiKey: 'k',
        network: 'preprod',
      });
      const state = await provider.getOutputState({ txHash: TX, outputIndex: 0 });
      expect(state.state).toBe('UNKNOWN');
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('T23 — transaction status requires positive evidence', () => {
  const statusRoutes = (body: unknown, status = 200) => ({
    [`/txs/${TX}`]: () => ({ status, body }),
  });

  it('CONFIRMED only when valid_contract is true and the tx is in a block', async () => {
    await withStubbedFetch(
      statusRoutes({ hash: TX, block: 'c'.repeat(64), block_height: 10, valid_contract: true }),
      async (p) => expect(await p.transactionStatus(TX)).toBe('CONFIRMED'),
    );
  });

  it('never CONFIRMED when the scripts failed (valid_contract false)', async () => {
    await withStubbedFetch(
      statusRoutes({ hash: TX, block: 'c'.repeat(64), block_height: 10, valid_contract: false }),
      async (p) => expect(await p.transactionStatus(TX)).toBe('UNKNOWN'),
    );
  });

  it('stays UNKNOWN on a 200 with no block and no valid_contract', async () => {
    await withStubbedFetch(statusRoutes({ hash: TX }), async (p) =>
      expect(await p.transactionStatus(TX)).toBe('UNKNOWN'),
    );
  });

  it('reports NOT_FOUND only on a definitive 404', async () => {
    await withStubbedFetch(statusRoutes(null, 404), async (p) =>
      expect(await p.transactionStatus(TX)).toBe('NOT_FOUND'),
    );
  });
});

describe('T07/AL-18 — UTxO listings are paginated', () => {
  it('walks every page and stops on a short page', async () => {
    const page = (n: number) =>
      Array.from({ length: n }, (_unused, i) => ({
        tx_hash: `${i}`.padStart(64, 'd'),
        output_index: i,
        amount: [{ unit: 'lovelace', quantity: '1000000' }],
      }));

    await withStubbedFetch(
      {
        [`/addresses/${SPONSOR}/utxos`]: (url) => {
          const p = Number(url.searchParams.get('page'));
          // pageSize is 2: two full pages, then a short one.
          if (p === 1) return { status: 200, body: page(2) };
          if (p === 2) {
            return {
              status: 200,
              body: [
                {
                  tx_hash: 'e'.repeat(64),
                  output_index: 0,
                  amount: [{ unit: 'lovelace', quantity: '1000000' }],
                },
                {
                  tx_hash: 'e'.repeat(64),
                  output_index: 1,
                  amount: [{ unit: 'lovelace', quantity: '1000000' }],
                },
              ],
            };
          }
          return {
            status: 200,
            body: [
              {
                tx_hash: 'f'.repeat(64),
                output_index: 0,
                amount: [{ unit: 'lovelace', quantity: '1000000' }],
              },
            ],
          };
        },
      },
      async (provider, calls) => {
        const utxos = await provider.listAddressUtxos(SPONSOR);
        expect(utxos).toHaveLength(5);
        expect(calls.filter((c) => c.includes('page=')).length).toBe(3);
        expect(calls[0]).toContain('count=2&page=1');
      },
    );
  });

  it('refuses to report a truncated balance when the page budget is exhausted', async () => {
    await withStubbedFetch(
      {
        [`/addresses/${SPONSOR}/utxos`]: (url) => {
          const p = Number(url.searchParams.get('page'));
          return {
            status: 200,
            body: [
              {
                tx_hash: `${p}`.padStart(64, '1'),
                output_index: 0,
                amount: [{ unit: 'lovelace', quantity: '1000000' }],
              },
              {
                tx_hash: `${p}`.padStart(64, '2'),
                output_index: 0,
                amount: [{ unit: 'lovelace', quantity: '1000000' }],
              },
            ],
          };
        },
      },
      async (provider) => {
        await expect(provider.listAddressUtxos(SPONSOR)).rejects.toThrow(
          /refusing to report a truncated balance/,
        );
      },
    );
  });
});

describe('T07 — in-memory provider mirrors the same three states', () => {
  it('an externally spent output stays historical but is never live', async () => {
    const chain = new InMemoryChainProvider({ network: 'devnet' });
    const utxo = chain.seedAddressUtxo(SPONSOR, '15000000');

    expect((await chain.getOutputState(utxo.ref)).state).toBe('UNSPENT');
    expect(await chain.getUtxo(utxo.ref)).not.toBeNull();

    chain.spendExternally(utxo.ref);

    // No phantom balance: the live reads are empty…
    expect(await chain.getUtxo(utxo.ref)).toBeNull();
    expect(await chain.getUnspentOutput(utxo.ref)).toBeNull();
    expect(await chain.listAddressUtxos(SPONSOR)).toHaveLength(0);
    // …while the historical read still resolves, and the state is explicitly SPENT.
    expect((await chain.getHistoricalOutput(utxo.ref))?.lovelace).toBe('15000000');
    expect((await chain.getOutputState(utxo.ref)).state).toBe('SPENT');
  });

  it('an unknown reference is UNKNOWN, not SPENT', async () => {
    const chain = new InMemoryChainProvider({ network: 'devnet' });
    const state = await chain.getOutputState({ txHash: '9'.repeat(64), outputIndex: 7 });
    expect(state.state).toBe('UNKNOWN');
    expect(state.utxo).toBeNull();
  });

  it('keeps the recipient output live after a normal spend of the input', async () => {
    const chain = new InMemoryChainProvider({ network: 'devnet' });
    const funded = chain.seedAddressUtxo(SPONSOR, '15000000');
    chain.spendExternally(funded.ref);
    const replacement = chain.seedAddressUtxo(RECIPIENT, '14000000');
    expect((await chain.getOutputState(replacement.ref)).state).toBe('UNSPENT');
  });
});
