import type { Address, ChainPort, Network } from '../shared/index.js';
import type { SqliteMissionStore } from '../storage/index.js';

export interface HouseWalletRef {
  role: string;
  address: Address;
  walletRef?: string;
}

export interface HouseWalletTransactionEntry {
  id: string;
  txHash?: string;
  walletAddress: Address;
  walletRole: string;
  kind: 'TOP_UP' | 'INCOMING' | 'OUTGOING' | 'SELF';
  direction: 'in' | 'out' | 'self';
  amountLovelace: string;
  netLovelace: string;
  fee?: string;
  status: string;
  timestamp: string;
  blockHeight?: number;
  orgId?: string;
  topupId?: string;
  counterparties: Address[];
  errorMessage?: string | null;
}

export interface HouseWalletTransactionsResponse {
  network: Network;
  observedAt: string;
  transactions: HouseWalletTransactionEntry[];
}

export async function buildHouseWalletTransactions(params: {
  store: SqliteMissionStore;
  chain: ChainPort;
  network: Network;
  houseWallets: HouseWalletRef[];
  addressFilter?: string;
}): Promise<HouseWalletTransactionsResponse> {
  const { store, chain, network, houseWallets, addressFilter } = params;
  const targets = addressFilter
    ? houseWallets.filter((w) => w.address === addressFilter)
    : houseWallets;

  const topups = await store.listAllTopUps(network, 100);
  const topupByHash = new Map(
    topups.filter((t) => Boolean(t.txHash)).map((t) => [t.txHash!.toLowerCase(), t] as const),
  );

  const seenHashes = new Set<string>();
  const transactions: HouseWalletTransactionEntry[] = [];

  if (typeof chain.listAddressTransactions === 'function') {
    const perWallet = await Promise.all(
      targets.map(async (w) => {
        try {
          const txs = await chain.listAddressTransactions!(w.address, 25);
          return { wallet: w, txs };
        } catch {
          return { wallet: w, txs: [] };
        }
      }),
    );

    for (const { wallet, txs } of perWallet) {
      for (const tx of txs) {
        const hashKey = `${wallet.address}:${tx.txHash.toLowerCase()}`;
        if (seenHashes.has(hashKey)) continue;
        seenHashes.add(hashKey);

        const matchedTopup = topupByHash.get(tx.txHash.toLowerCase());
        const timestamp = tx.blockTimeMs
          ? new Date(tx.blockTimeMs).toISOString()
          : matchedTopup?.createdAt ?? new Date().toISOString();

        if (matchedTopup) {
          const outMagnitude = matchedTopup.amount;
          transactions.push({
            id: `tx-${wallet.role}-${tx.txHash}`,
            txHash: tx.txHash,
            walletAddress: wallet.address,
            walletRole: wallet.role,
            kind: 'TOP_UP',
            direction: 'out',
            amountLovelace: outMagnitude,
            netLovelace: `-${outMagnitude}`,
            ...(tx.fee ? { fee: tx.fee } : {}),
            status: matchedTopup.state,
            timestamp,
            ...(typeof tx.blockHeight === 'number' ? { blockHeight: tx.blockHeight } : {}),
            orgId: matchedTopup.orgId,
            topupId: matchedTopup.topupId,
            counterparties: tx.counterparties,
            ...(matchedTopup.error ? { errorMessage: matchedTopup.error.message } : {}),
          });
          continue;
        }

        const netBig = BigInt(tx.netLovelace);
        const receivedBig = BigInt(tx.receivedLovelace);
        const sentBig = BigInt(tx.sentLovelace);

        let direction: 'in' | 'out' | 'self' = 'self';
        let kind: HouseWalletTransactionEntry['kind'] = 'SELF';
        let amountLovelace = tx.receivedLovelace;
        let netLovelace = tx.netLovelace;

        if (netBig > 0n) {
          direction = 'in';
          kind = 'INCOMING';
          amountLovelace = netBig.toString();
        } else if (netBig < 0n) {
          direction = 'out';
          kind = 'OUTGOING';
          amountLovelace = (-netBig).toString();
        } else if (sentBig === 0n && receivedBig > 0n) {
          direction = 'in';
          kind = 'INCOMING';
          amountLovelace = receivedBig.toString();
          netLovelace = receivedBig.toString();
        }

        transactions.push({
          id: `tx-${wallet.role}-${tx.txHash}`,
          txHash: tx.txHash,
          walletAddress: wallet.address,
          walletRole: wallet.role,
          kind,
          direction,
          amountLovelace,
          netLovelace,
          ...(tx.fee ? { fee: tx.fee } : {}),
          status: 'CONFIRMED',
          timestamp,
          ...(typeof tx.blockHeight === 'number' ? { blockHeight: tx.blockHeight } : {}),
          counterparties: tx.counterparties,
        });
      }
    }
  }

  // Include any DB-recorded top-ups not already seen from on-chain history (e.g., pending/failed or simulator).
  const recordedTopupHashes = new Set(
    transactions.filter((t) => t.txHash).map((t) => t.txHash!.toLowerCase()),
  );
  for (const topup of topups) {
    if (topup.txHash && recordedTopupHashes.has(topup.txHash.toLowerCase())) continue;
    const matchedWallet =
      houseWallets.find((w) => w.address === topup.fromAddress) ??
      houseWallets.find((w) => w.role === 'distributor') ??
      houseWallets[0];
    if (!matchedWallet) continue;
    if (addressFilter && matchedWallet.address !== addressFilter) continue;

    transactions.push({
      id: `topup-${topup.topupId}`,
      ...(topup.txHash ? { txHash: topup.txHash } : {}),
      walletAddress: topup.fromAddress ?? matchedWallet.address,
      walletRole: matchedWallet.role,
      kind: 'TOP_UP',
      direction: 'out',
      amountLovelace: topup.amount,
      netLovelace: `-${topup.amount}`,
      ...(topup.fee ? { fee: topup.fee } : {}),
      status: topup.state,
      timestamp: topup.createdAt,
      orgId: topup.orgId,
      topupId: topup.topupId,
      counterparties: [topup.sponsorAddress],
      ...(topup.error ? { errorMessage: topup.error.message } : {}),
    });
  }

  transactions.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));

  return {
    network,
    observedAt: new Date().toISOString(),
    transactions,
  };
}
