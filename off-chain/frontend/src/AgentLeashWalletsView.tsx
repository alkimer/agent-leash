import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, ApiClientError } from './api';
import { formatAdaClean, getCardanoExplorerUrl } from './clientPortalHelpers';
import type {
  CustodyWallet,
  CustodyWalletsView,
  DistributorView,
  HouseWalletTransactionEntry,
  HouseWalletTransactionsView,
  Network,
} from './types';
import { formatLovelaceAsAda, formatLovelaceExact, truncateMiddle } from './utils';

interface AgentLeashWalletsViewProps {
  network?: Network;
  distributor: DistributorView | null;
  onError: (err: unknown, fallback: string) => void;
}

const HOUSE_ROLE_LABELS: Record<string, string> = {
  distributor: 'Distributor · Primary Funding Stock',
  'smoke-owner': 'Smoke · Test Client',
  'smoke-sponsor': 'Smoke · Test Sponsor',
  'smoke-agent': 'Smoke · Test Agent',
  'smoke-recipient': 'Smoke · Test Recipient',
};

export function AgentLeashWalletsView({
  network: fallbackNetwork,
  distributor: initialDistributor,
  onError,
}: AgentLeashWalletsViewProps) {
  const [distributor, setDistributor] = useState<DistributorView | null>(initialDistributor);
  const [custody, setCustody] = useState<CustodyWalletsView | null>(null);
  const [custodyUnavailable, setCustodyUnavailable] = useState(false);
  const [txHistory, setTxHistory] = useState<HouseWalletTransactionsView | null>(null);
  const [txUnavailable, setTxUnavailable] = useState(false);
  const [loading, setLoading] = useState(false);
  const [walletFilter, setWalletFilter] = useState<string>('all');
  const [directionFilter, setDirectionFilter] = useState<'all' | 'in' | 'out'>('all');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (initialDistributor) setDistributor(initialDistributor);
  }, [initialDistributor]);

  const copyText = useCallback((key: string, value: string) => {
    if (!navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(value).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1500);
    });
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    const [distRes, custodyRes, txRes] = await Promise.allSettled([
      api.getDistributor(),
      api.getCustodyWallets(),
      api.getHouseWalletTransactions(),
    ]);

    if (distRes.status === 'fulfilled') {
      setDistributor(distRes.value);
    } else if (distRes.reason instanceof ApiClientError && distRes.reason.status === 404) {
      setDistributor(null);
    }

    if (custodyRes.status === 'fulfilled') {
      setCustody(custodyRes.value);
      setCustodyUnavailable(false);
    } else if (custodyRes.reason instanceof ApiClientError && custodyRes.reason.status === 404) {
      setCustody(null);
      setCustodyUnavailable(true);
    } else if (custodyRes.status === 'rejected') {
      onError(custodyRes.reason, 'Could not load Agent-Leash custody wallets');
    }

    if (txRes.status === 'fulfilled') {
      setTxHistory(txRes.value);
      setTxUnavailable(false);
    } else if (txRes.reason instanceof ApiClientError && txRes.reason.status === 404) {
      setTxHistory(null);
      setTxUnavailable(true);
    } else if (txRes.status === 'rejected') {
      onError(txRes.reason, 'Could not load house wallet transaction history');
    }

    setLoading(false);
  }, [onError]);

  useEffect(() => {
    void load();
  }, [load]);

  const effectiveNetwork: Network | undefined =
    custody?.network ?? distributor?.network ?? txHistory?.network ?? fallbackNetwork;

  const houseWallets = useMemo<CustodyWallet[]>(() => {
    return (custody?.wallets ?? []).filter((w) => w.holder === 'agent-leash');
  }, [custody]);

  const distributorCustody = useMemo(
    () => houseWallets.find((w) => w.role === 'distributor') ?? null,
    [houseWallets],
  );

  const otherHouseWallets = useMemo(
    () => houseWallets.filter((w) => w.role !== 'distributor'),
    [houseWallets],
  );

  const primaryAddress = distributorCustody?.address ?? distributor?.address ?? '';
  const primaryBalance =
    distributorCustody?.confirmedLovelace ?? distributor?.confirmedLovelace ?? null;
  const primaryUtxoCount = distributorCustody?.utxoCount ?? distributor?.utxoCount ?? null;
  const primaryRootRef = distributorCustody?.rootRef ?? distributor?.rootRef ?? null;
  const primaryDerivationPath =
    distributorCustody?.derivationPath ?? distributor?.derivationPath ?? null;
  const primaryKeyHash = distributorCustody?.keyHash ?? null;

  const totalHouseBalance = useMemo(() => {
    if (houseWallets.length === 0) return primaryBalance ?? '0';
    return houseWallets
      .reduce((acc, w) => acc + BigInt(w.confirmedLovelace ?? '0'), 0n)
      .toString();
  }, [houseWallets, primaryBalance]);

  const sponsorSharePct = ((distributor?.sponsorShareBps ?? 1000) / 100).toFixed(0);
  const treasurySharePct = (100 - (distributor?.sponsorShareBps ?? 1000) / 100).toFixed(0);

  const filteredTxs = useMemo<HouseWalletTransactionEntry[]>(() => {
    const list = txHistory?.transactions ?? [];
    return list.filter((tx) => {
      if (walletFilter !== 'all' && tx.walletAddress !== walletFilter) return false;
      if (directionFilter === 'in' && tx.direction !== 'in') return false;
      if (directionFilter === 'out' && tx.direction !== 'out') return false;
      return true;
    });
  }, [txHistory, walletFilter, directionFilter]);

  const primaryExplorerUrl = primaryAddress
    ? getCardanoExplorerUrl(effectiveNetwork, 'address', primaryAddress)
    : null;

  return (
    <div className="house-wallets-view" data-testid="agent-leash-wallets-view">
      {/* 1. Primary Featured Funding Wallet (Distributor) */}
      <section
        className="panel house-hero"
        aria-label="Primary Funding Wallet — Distributor"
        data-testid="house-distributor-hero"
      >
        <div className="house-hero__top">
          <div>
            <span className="house-hero__eyebrow">
              Primary Funding Wallet · {(effectiveNetwork ?? 'preprod').toUpperCase()}
            </span>
            <h2 className="house-hero__title">Agent-Leash Distributor (Funding Stock)</h2>
            <p className="muted-note">
              Main house wallet that funds client Treasury &amp; Sponsor wallets ({treasurySharePct}%
              Treasury / {sponsorSharePct}% Sponsor per top-up).
            </p>
          </div>

          <div className="house-hero__actions">
            {custody?.observedAt && (
              <span className="muted-note">
                Observed {new Date(custody.observedAt).toLocaleTimeString()}
              </span>
            )}
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              onClick={() => void load()}
              disabled={loading}
            >
              {loading ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
        </div>

        {primaryAddress ? (
          <>
            <div className="house-hero__balance-row">
              <div>
                <div className="house-hero__balance-label">Available Stock Balance</div>
                <div
                  className="house-hero__balance"
                  data-testid="house-distributor-balance"
                  title={primaryBalance !== null ? formatLovelaceExact(primaryBalance) : undefined}
                >
                  {primaryBalance !== null ? formatAdaClean(primaryBalance) : '—'}
                </div>
                <div className="muted-note">
                  {primaryBalance !== null ? formatLovelaceExact(primaryBalance) : 'Balance unavailable'}{' '}
                  · {primaryUtxoCount ?? '—'} UTxO(s)
                  {houseWallets.length > 1 && (
                    <> · All House Wallets: {formatLovelaceAsAda(totalHouseBalance)}</>
                  )}
                </div>
              </div>
            </div>

            <div className="house-hero__address-box">
              <span className="house-hero__meta-label">Cardano Address</span>
              <div className="wallet-address-row">
                <code data-testid="house-distributor-address">{primaryAddress}</code>
                <button
                  type="button"
                  className="copy-btn"
                  onClick={() => copyText('dist-addr', primaryAddress)}
                >
                  {copiedKey === 'dist-addr' ? 'Copied' : 'Copy'}
                </button>
                {primaryExplorerUrl && (
                  <a
                    href={primaryExplorerUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="btn btn-sm btn-secondary"
                  >
                    Cardanoscan ↗
                  </a>
                )}
              </div>
            </div>

            <div className="house-hero__meta-grid">
              <div className="house-hero__meta-item">
                <span className="house-hero__meta-label">Root Ref</span>
                <code>{primaryRootRef ?? '—'}</code>
              </div>
              <div className="house-hero__meta-item">
                <span className="house-hero__meta-label">Derivation Path</span>
                <code>{primaryDerivationPath ?? '—'}</code>
              </div>
              <div className="house-hero__meta-item">
                <span className="house-hero__meta-label">Payment Key Hash</span>
                <code>{primaryKeyHash ? truncateMiddle(primaryKeyHash, 14, 10) : '—'}</code>
              </div>
              <div className="house-hero__meta-item">
                <span className="house-hero__meta-label">Address Type</span>
                <code>{distributorCustody?.addressKind ?? 'enterprise'}</code>
              </div>
            </div>
          </>
        ) : (
          <p className="muted-note">
            {custodyUnavailable
              ? 'Distributor HD wallet is provisioned in preprod mode (CHAIN_MODE=preprod).'
              : loading
                ? 'Loading Distributor wallet…'
                : 'No Distributor wallet found.'}
          </p>
        )}
      </section>

      {/* 2. Other Agent-Leash House Wallets */}
      <section className="panel" aria-label="Other Agent-Leash Wallets">
        <div className="panel-header">
          <div>
            <h2>
              Other Agent-Leash Wallets{' '}
              <span className="count-pill">{otherHouseWallets.length}</span>
            </h2>
            <p className="muted-note">
              Auxiliary house wallets under Agent-Leash custody (excluding the primary Distributor
              above).
            </p>
          </div>
        </div>

        {otherHouseWallets.length > 0 ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Role</th>
                  <th>Address</th>
                  <th>Key (Root · Path)</th>
                  <th>Balance</th>
                  <th>UTxOs</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {otherHouseWallets.map((w) => {
                  const addrUrl = getCardanoExplorerUrl(effectiveNetwork, 'address', w.address);
                  return (
                    <tr key={`${w.role}-${w.address}`}>
                      <td>
                        <strong>{HOUSE_ROLE_LABELS[w.role] ?? w.role}</strong>
                        <div className="muted-note">{w.walletRef}</div>
                      </td>
                      <td>
                        {addrUrl ? (
                          <a href={addrUrl} target="_blank" rel="noreferrer" title={w.address}>
                            <code>{truncateMiddle(w.address, 14, 8)}</code>
                          </a>
                        ) : (
                          <code>{truncateMiddle(w.address, 14, 8)}</code>
                        )}{' '}
                        <button
                          type="button"
                          className="copy-btn"
                          onClick={() => copyText(`hw-${w.address}`, w.address)}
                        >
                          {copiedKey === `hw-${w.address}` ? 'Copied' : 'Copy'}
                        </button>
                      </td>
                      <td>
                        <code>
                          {w.rootRef} · {w.derivationPath}
                        </code>
                      </td>
                      <td>
                        {w.confirmedLovelace === null ? '—' : formatLovelaceAsAda(w.confirmedLovelace)}
                      </td>
                      <td>{w.utxoCount ?? '—'}</td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-sm btn-secondary"
                          onClick={() => setWalletFilter(w.address)}
                        >
                          Filter Txs
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted-note">No auxiliary Agent-Leash house wallets registered.</p>
        )}
      </section>

      {/* 3. Transaction History */}
      <section className="panel" aria-label="House Wallet Transaction History">
        <div className="panel-header">
          <div>
            <h2>
              Transaction History{' '}
              <span className="count-pill">{filteredTxs.length}</span>
            </h2>
            <p className="muted-note">
              On-chain transfers and top-ups involving Agent-Leash house wallets.
            </p>
          </div>

          <div className="house-filter-bar">
            <label className="house-filter-item">
              <span>Wallet</span>
              <select
                aria-label="Filter transactions by wallet"
                value={walletFilter}
                onChange={(e) => setWalletFilter(e.target.value)}
              >
                <option value="all">All House Wallets</option>
                {primaryAddress && (
                  <option value={primaryAddress}>Distributor ({truncateMiddle(primaryAddress, 10, 6)})</option>
                )}
                {otherHouseWallets.map((w) => (
                  <option key={w.address} value={w.address}>
                    {w.role} ({truncateMiddle(w.address, 10, 6)})
                  </option>
                ))}
              </select>
            </label>

            <div className="house-filter-pills" role="group" aria-label="Direction filter">
              {(
                [
                  ['all', 'All'],
                  ['in', 'Incoming (+)'],
                  ['out', 'Top-Ups / Out (-)'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`btn btn-sm ${directionFilter === key ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setDirectionFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {txUnavailable ? (
          <p className="muted-note">Transaction history endpoint unavailable on this backend.</p>
        ) : filteredTxs.length === 0 ? (
          <p className="muted-note">
            {loading ? 'Loading transaction history…' : 'No transactions match the selected filters.'}
          </p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Wallet</th>
                  <th>Type</th>
                  <th>Amount</th>
                  <th>Counterparty / Client</th>
                  <th>Status</th>
                  <th>Tx Hash</th>
                </tr>
              </thead>
              <tbody>
                {filteredTxs.map((tx) => {
                  const txExplorer = tx.txHash
                    ? getCardanoExplorerUrl(effectiveNetwork, 'tx', tx.txHash)
                    : null;
                  const amountClass =
                    tx.direction === 'in'
                      ? 'house-tx-amount--in'
                      : tx.direction === 'out'
                        ? 'house-tx-amount--out'
                        : '';
                  const sign = tx.direction === 'in' ? '+' : tx.direction === 'out' ? '-' : '';
                  const firstCp = tx.counterparties[0];
                  return (
                    <tr key={tx.id}>
                      <td className="mono-dim">
                        {new Date(tx.timestamp).toLocaleString()}
                      </td>
                      <td>
                        <span className="count-pill">{tx.walletRole}</span>
                      </td>
                      <td>
                        {tx.kind === 'TOP_UP'
                          ? 'Client Top-Up'
                          : tx.kind === 'INCOMING'
                            ? 'Incoming Funding'
                            : tx.kind === 'OUTGOING'
                              ? 'Outgoing Transfer'
                              : 'Self / Consolidate'}
                      </td>
                      <td className={amountClass}>
                        <strong>
                          {sign}
                          {formatAdaClean(tx.amountLovelace)}
                        </strong>
                      </td>
                      <td>
                        {tx.orgId ? (
                          <span>
                            Client <strong>{tx.orgId}</strong>
                          </span>
                        ) : firstCp ? (
                          <span title={firstCp}>
                            <code>{truncateMiddle(firstCp, 12, 6)}</code>{' '}
                            <button
                              type="button"
                              className="copy-btn"
                              onClick={() => copyText(`cp-${tx.id}`, firstCp)}
                            >
                              {copiedKey === `cp-${tx.id}` ? 'Copied' : 'Copy'}
                            </button>
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        <span
                          className={`status-badge status-badge--${
                            tx.status === 'CONFIRMED'
                              ? 'active'
                              : tx.status === 'FAILED' || tx.status === 'REJECTED'
                                ? 'closed'
                                : 'expired'
                          }`}
                        >
                          {tx.status}
                        </span>
                        {tx.errorMessage && <div className="muted-note">{tx.errorMessage}</div>}
                      </td>
                      <td>
                        {tx.txHash ? (
                          <>
                            {txExplorer ? (
                              <a href={txExplorer} target="_blank" rel="noreferrer" title={tx.txHash}>
                                <code>{truncateMiddle(tx.txHash, 10, 8)}</code> ↗
                              </a>
                            ) : (
                              <code>{truncateMiddle(tx.txHash, 10, 8)}</code>
                            )}{' '}
                            <button
                              type="button"
                              className="copy-btn"
                              onClick={() => copyText(`tx-${tx.id}`, tx.txHash!)}
                            >
                              {copiedKey === `tx-${tx.id}` ? 'Copied' : 'Copy'}
                            </button>
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
