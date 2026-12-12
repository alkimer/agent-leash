import { useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiClientError } from './api';
import {
  bigIntOrZero,
  buildUnifiedMovements,
  countSubMissions,
  formatAdaClean,
  formatDateShortEn,
  formatExpiryEn,
  getCardanoExplorerUrl,
  missionDisplayName,
  type ClientMovement,
} from './clientPortalHelpers';
import { isMissionExpired, type ExposureView } from './features/exposure/exposureView';
import {
  bannerKindFor,
  classifyPaymentState,
  classifyTopUpStatus,
} from './features/payments/payIntent';
import { MAX_MISSION_DEPTH } from './protocolLimits';
import type {
  ChildRequest,
  ClientWalletsView,
  DistributorView,
  FeeRecord,
  McpConfig,
  MissionId,
  MissionView,
  Network,
  NetworkManifest,
  Operation,
  ProviderRecord,
  TopUpRecord,
} from './types';
import {
  buildMissionTree,
  formatLovelaceExact,
  newOperationId,
  parseAmountToLovelace,
  truncateMiddle,
  type MissionTreeNode,
} from './utils';
import './clientPortal.css';
import { BUSY_HINT, BusyOverlay, busyHostClass } from './BusyOverlay';

type IssuedTokenModalPayload = {
  title: string;
  tokens: Array<{
    missionId: string;
    name?: string;
    token: string;
    mcpConfig?: McpConfig;
  }>;
};

export interface ClientPortalViewProps {
  blockedIds?: ReadonlySet<string>;
  orgId: string;
  orgName?: string;
  network: Network | undefined;
  apiOnline: boolean;
  manifest: NetworkManifest | null;
  wallets: ClientWalletsView | null;
  missions: MissionView[];
  exposureView: ExposureView;
  operations: Operation[];
  topups: TopUpRecord[];
  fees: FeeRecord[];
  vendors: ProviderRecord[];
  distributor: DistributorView | null;
  onRefresh: () => Promise<void>;
  onError: (err: unknown, fallback: string) => void;
  onBanner: (banner: { kind: 'success' | 'error' | 'info'; text: string }) => void;
  onOpenPay: (mission: MissionView) => void;
  onCloseMission: (mission: MissionView) => void;
  closingId: MissionId | null;
  onEnsureSponsor: () => Promise<void>;
  ensuringSponsor: boolean;
  onRotateMissionToken: (mission: MissionView) => Promise<void>;
  tokenBusyId: MissionId | null;
  onIssuedTokens: (modal: IssuedTokenModalPayload) => void;
  /** An operation started outside this view (pay, close, token, sponsor…) is in flight. */
  operationBusy?: boolean;
  /** Reports this view's own in-flight operations (create, delegate, top-up) to the App. */
  onBusyChange?: (busy: boolean) => void;
}

type MovementFilter = 'all' | 'payment' | 'topup' | 'mission' | 'fee';

type ClientChildDraft = {
  key: string;
  name: string;
  amount: string;
  maxPayment: string;
  recipients: string[];
  expiryHours: string;
  mayDelegate: boolean;
};

function makeClientChildDraft(parent: MissionView, index: number): ClientChildDraft {
  const remainingHours = Math.max(
    1,
    Math.floor((parent.policy.expiryMs - Date.now()) / 3_600_000),
  );
  return {
    key: `cp-child-${Date.now()}-${index}-${Math.random().toString(16).slice(2, 6)}`,
    name: `Sub-Mission #${index + 1}`,
    amount: '20',
    maxPayment: '10',
    recipients: [...parent.policy.recipients],
    expiryHours: String(Math.min(remainingHours, 12)),
    mayDelegate: parent.depth + 1 < parent.policy.maxDepth,
  };
}

function missionStatusEn(
  mission: MissionView,
  nowMs: number,
): { label: string; pillClass: string; expired: boolean } {
  if (mission.status === 'CLOSED') {
    return { label: 'Closed', pillClass: 'cp-pill--closed', expired: false };
  }
  if (mission.status === 'UNKNOWN') {
    return { label: 'Unknown', pillClass: 'cp-pill--neutral', expired: false };
  }
  if (isMissionExpired(mission, nowMs)) {
    return { label: 'Expired', pillClass: 'cp-pill--expired', expired: true };
  }
  return { label: 'Active', pillClass: 'cp-pill--active', expired: false };
}

export function ClientPortalView({
  blockedIds,
  orgId,
  orgName,
  network,
  apiOnline,
  manifest,
  wallets,
  missions,
  exposureView,
  operations,
  topups,
  fees,
  vendors,
  distributor,
  onRefresh,
  onError,
  onBanner,
  onOpenPay,
  onCloseMission,
  closingId,
  onEnsureSponsor,
  ensuringSponsor,
  onRotateMissionToken,
  tokenBusyId,
  onIssuedTokens,
  operationBusy = false,
  onBusyChange,
}: ClientPortalViewProps) {
  const [advancedMode, setAdvancedMode] = useState(false);
  const [missionScope, setMissionScope] = useState<'active' | 'all'>('active');
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set());
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Movements state
  const [movementFilter, setMovementFilter] = useState<MovementFilter>('all');
  const [missionFilterId, setMissionFilterId] = useState<string>('');
  const [selectedMovement, setSelectedMovement] = useState<ClientMovement | null>(null);
  const [detailShowTech, setDetailShowTech] = useState(false);
  const movementsSectionRef = useRef<HTMLElement | null>(null);

  // New Mission Modal
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newBudget, setNewBudget] = useState('50');
  const [newMaxPay, setNewMaxPay] = useState('15');
  const [newExpiryHours, setNewExpiryHours] = useState('24');
  const [newMayDelegate, setNewMayDelegate] = useState(true);
  const [newMaxDepth, setNewMaxDepth] = useState('3');
  const [newRecipients, setNewRecipients] = useState<string[]>([]);
  const [customRecipient, setCustomRecipient] = useState('');
  const [createSubmitting, setCreateSubmitting] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  // Delegate Modal
  const [delegateTarget, setDelegateTarget] = useState<MissionView | null>(null);
  const [childDrafts, setChildDrafts] = useState<ClientChildDraft[]>([]);
  const [delegateSubmitting, setDelegateSubmitting] = useState(false);
  const [delegateError, setDelegateError] = useState<string | null>(null);

  // Top-up Modal
  const [topupOpen, setTopupOpen] = useState(false);
  const [topupAmount, setTopupAmount] = useState('100');
  const [topupTarget, setTopupTarget] = useState<'split' | 'treasury' | 'sponsor'>('split');
  const [topupSubmitting, setTopupSubmitting] = useState(false);

  // While any slow operation is in flight, every other write action is disabled.
  const localBusy = createSubmitting || delegateSubmitting || topupSubmitting;
  const busy = operationBusy || localBusy;
  const busyTitle = busy ? BUSY_HINT : undefined;
  useEffect(() => {
    onBusyChange?.(localBusy);
  }, [localBusy, onBusyChange]);
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);
  const [topupError, setTopupError] = useState<string | null>(null);

  const nowMs = Date.now();
  const effectiveNetwork = manifest?.network ?? wallets?.network ?? network;
  const maxDepthCap = manifest?.operationalCaps.maxDepth ?? MAX_MISSION_DEPTH;

  const vendorByAddress = useMemo(() => {
    const map = new Map<string, ProviderRecord>();
    for (const v of vendors) {
      if (!map.has(v.walletAddress)) map.set(v.walletAddress, v);
    }
    return map;
  }, [vendors]);

  const missionsById = useMemo(() => {
    const map = new Map<string, MissionView>();
    for (const m of missions) map.set(m.id, m);
    return map;
  }, [missions]);

  const visibleMissions = useMemo(
    () => (missionScope === 'active' ? missions.filter((m) => m.status === 'ACTIVE') : missions),
    [missions, missionScope],
  );

  const missionTree = useMemo(() => buildMissionTree(visibleMissions), [visibleMissions]);

  const allMovements = useMemo(
    () =>
      buildUnifiedMovements({
        operations,
        topups,
        fees,
        missionsById,
        vendorByAddress,
      }),
    [operations, topups, fees, missionsById, vendorByAddress],
  );

  const filteredMovements = useMemo(() => {
    return allMovements.filter((m) => {
      if (!advancedMode && m.category === 'fee') return false;
      if (movementFilter === 'payment' && m.category !== 'payment') return false;
      if (movementFilter === 'topup' && m.category !== 'topup' && m.category !== 'close') return false;
      if (movementFilter === 'mission' && m.category !== 'mission') return false;
      if (movementFilter === 'fee' && m.category !== 'fee') return false;
      if (missionFilterId && m.missionId !== missionFilterId) return false;
      return true;
    });
  }, [allMovements, advancedMode, movementFilter, missionFilterId]);

  // Exact on-chain + exposure magnitudes (no double-counting of expiredRecoverable,
  // since exposureView.reserved already includes active unexpired + expired pending close).
  const treasuryConfirmed = bigIntOrZero(wallets?.treasury.confirmedLovelace);
  const treasuryFree = bigIntOrZero(wallets?.treasury.freeLovelace);
  const treasuryInFlight = bigIntOrZero(wallets?.treasury.reservedLovelace);

  const inMissionsTotal = bigIntOrZero(exposureView.reserved.lovelace);
  const spendableInMissions = bigIntOrZero(exposureView.availableCurrent.lovelace);
  const recoverable = bigIntOrZero(exposureView.expiredRecoverable.lovelace);
  const activeUnexpiredReserved =
    inMissionsTotal > recoverable ? inMissionsTotal - recoverable : 0n;

  const sponsorConfirmed = bigIntOrZero(wallets?.sponsor?.confirmedLovelace);
  const sponsorFree = bigIntOrZero(wallets?.sponsor?.freeLovelace);

  const totalManaged = treasuryConfirmed + inMissionsTotal + sponsorConfirmed;

  const pct = (part: bigint): number => {
    if (totalManaged <= 0n || part <= 0n) return 0;
    return Math.max(2, Number((part * 1000n) / totalManaged) / 10);
  };

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1600);
    } catch {
      // clipboard unavailable
    }
  };

  const toggleBranch = (missionId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(missionId)) next.delete(missionId);
      else next.add(missionId);
      return next;
    });
  };

  const focusMissionMovements = (missionId: string) => {
    setMissionFilterId(missionId);
    setMovementFilter('all');
    if (typeof movementsSectionRef.current?.scrollIntoView === 'function') {
      movementsSectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  // --- New Mission ---
  const openCreateModal = () => {
    setCreateError(null);
    setNewName('');
    setNewBudget('50');
    setNewMaxPay('15');
    setNewExpiryHours('24');
    setNewMayDelegate(true);
    setNewMaxDepth(String(Math.min(3, maxDepthCap)));
    setNewRecipients(vendors.length > 0 ? [vendors[0]!.walletAddress] : []);
    setCustomRecipient('');
    setCreateOpen(true);
  };

  const addCustomRecipient = () => {
    const addr = customRecipient.trim();
    if (!addr) return;
    setNewRecipients((prev) => (prev.includes(addr) ? prev : [...prev, addr]));
    setCustomRecipient('');
  };

  const handleCreateMission = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setCreateError(null);

    const trimmedName = newName.trim();
    if (!trimmedName) {
      setCreateError('Enter a mission name.');
      return;
    }
    const amountLov = parseAmountToLovelace(newBudget, 'ada');
    const maxPayLov = parseAmountToLovelace(newMaxPay, 'ada');
    if (!amountLov || !maxPayLov) {
      setCreateError('Enter valid positive amounts for budget and max payment.');
      return;
    }
    if (BigInt(maxPayLov) > BigInt(amountLov)) {
      setCreateError('Max Payment cannot exceed the total mission budget.');
      return;
    }
    if (wallets?.treasury && BigInt(amountLov) > treasuryFree) {
      setCreateError(
        `Treasury Wallet has ${formatAdaClean(treasuryFree.toString())} free and the budget is ${formatAdaClean(amountLov)}. Lower the budget or top up first.`,
      );
      return;
    }
    if (newRecipients.length === 0) {
      setCreateError('Select or add at least one allowed vendor address.');
      return;
    }
    const expiryHoursNum = Number(newExpiryHours);
    if (!Number.isFinite(expiryHoursNum) || expiryHoursNum <= 0) {
      setCreateError('Expiry hours must be greater than 0.');
      return;
    }
    const maxDepthNum = newMayDelegate ? Number(newMaxDepth) : 0;
    if (!Number.isInteger(maxDepthNum) || maxDepthNum < 0 || maxDepthNum > maxDepthCap) {
      setCreateError(`Max depth must be an integer between 0 and ${maxDepthCap}.`);
      return;
    }

    setCreateSubmitting(true);
    try {
      const res = await api.createRootMission(orgId, {
        operationId: newOperationId(),
        ownerAddress: wallets?.treasury.address || undefined,
        name: trimmedName,
        amount: amountLov,
        policy: {
          maxPayment: maxPayLov,
          recipients: [...newRecipients],
          expiryMs: Date.now() + Math.round(expiryHoursNum * 3_600_000),
          mayDelegate: newMayDelegate,
          maxDepth: maxDepthNum,
        },
      }, effectiveNetwork);
      const op = res.operation;
      const outcome = classifyPaymentState(op.paymentState);
      onBanner({
        kind: bannerKindFor(outcome),
        text:
          outcome === 'CONFIRMED'
            ? `Mission "${trimmedName}" confirmed (${formatAdaClean(amountLov)}).`
            : outcome === 'FAILED'
              ? `Creation of "${trimmedName}" failed: ${op.error?.message || op.paymentState}`
              : `Mission "${trimmedName}" is pending (${op.paymentState}). Check Movements for status.`,
      });
      if (res.missionToken && res.mission) {
        onIssuedTokens({
          title: `TOKEN_MISSION ready for "${res.mission.name ?? trimmedName}"`,
          tokens: [
            {
              missionId: res.mission.id,
              name: res.mission.name ?? trimmedName,
              token: res.missionToken,
              mcpConfig: res.mcpConfig,
            },
          ],
        });
      }
      if (outcome === 'CONFIRMED') {
        setCreateOpen(false);
      } else if (outcome === 'FAILED') {
        setCreateError(op.error?.message || `Operation ended with ${op.paymentState}.`);
      }
      await onRefresh();
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Failed to create mission';
      setCreateError(msg);
      onError(err, 'Failed to create mission');
    } finally {
      setCreateSubmitting(false);
    }
  };

  // --- Delegate Sub-Missions ---
  const openDelegate = (mission: MissionView) => {
    setDelegateError(null);
    setDelegateTarget(mission);
    setChildDrafts([makeClientChildDraft(mission, 0)]);
  };

  const handleDelegate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!delegateTarget || busy) return;
    setDelegateError(null);

    const children: ChildRequest[] = [];
    let totalAllocated = 0n;

    for (let i = 0; i < childDrafts.length; i += 1) {
      const draft = childDrafts[i]!;
      if (!draft.name.trim()) {
        setDelegateError(`Sub-Mission #${i + 1}: name is required.`);
        return;
      }
      const amt = parseAmountToLovelace(draft.amount, 'ada');
      const cap = parseAmountToLovelace(draft.maxPayment, 'ada');
      if (!amt || !cap) {
        setDelegateError(`Sub-Mission #${i + 1}: enter valid positive amounts.`);
        return;
      }
      if (BigInt(cap) > BigInt(delegateTarget.policy.maxPayment)) {
        setDelegateError(
          `Sub-Mission #${i + 1}: Max Payment cannot exceed parent cap (${formatAdaClean(delegateTarget.policy.maxPayment)}).`,
        );
        return;
      }
      if (draft.recipients.length === 0) {
        setDelegateError(`Sub-Mission #${i + 1}: select at least one allowed vendor.`);
        return;
      }
      const hours = Number(draft.expiryHours);
      if (!Number.isFinite(hours) || hours <= 0) {
        setDelegateError(`Sub-Mission #${i + 1}: expiry hours must be greater than 0.`);
        return;
      }
      const childExpiryMs = Math.min(
        delegateTarget.policy.expiryMs,
        Date.now() + Math.round(hours * 3_600_000),
      );
      totalAllocated += BigInt(amt);
      children.push({
        name: draft.name.trim(),
        amount: amt,
        policy: {
          maxPayment: cap,
          recipients: [...draft.recipients],
          expiryMs: childExpiryMs,
          mayDelegate:
            draft.mayDelegate && delegateTarget.depth + 1 < delegateTarget.policy.maxDepth,
        },
      });
    }

    if (totalAllocated > BigInt(delegateTarget.spendable)) {
      setDelegateError(
        `Total delegated (${formatAdaClean(totalAllocated.toString())}) exceeds parent spendable (${formatAdaClean(delegateTarget.spendable)}).`,
      );
      return;
    }

    if (blockedIds?.has(delegateTarget.id)) {
      setDelegateError('This mission is closing or pending reconciliation.');
      return;
    }
    setDelegateSubmitting(true);
    try {
      const op = await api.delegateMission(delegateTarget.id, {
        operationId: newOperationId(),
        children,
      }, orgId, effectiveNetwork);
      const outcome = classifyPaymentState(op.paymentState);
      onBanner({
        kind: bannerKindFor(outcome),
        text:
          outcome === 'CONFIRMED'
            ? `${children.length} sub-mission(s) confirmed under "${missionDisplayName(delegateTarget)}".`
            : outcome === 'FAILED'
              ? `Delegation failed: ${op.error?.message || op.paymentState}`
              : 'Delegation pending. Check Movements for confirmation.',
      });
      if (op.childMissions && op.childMissions.length > 0) {
        onIssuedTokens({
          title: `TOKEN_MISSION issued (${op.childMissions.length} sub-missions)`,
          tokens: op.childMissions.map((cm) => ({
            missionId: cm.missionId,
            name: cm.name,
            token: cm.missionToken,
            mcpConfig: cm.mcpConfig,
          })),
        });
      }
      if (outcome === 'CONFIRMED') {
        setDelegateTarget(null);
      } else if (outcome === 'FAILED') {
        setDelegateError(op.error?.message || `Operation ended with ${op.paymentState}.`);
      }
      await onRefresh();
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Delegation failed';
      setDelegateError(msg);
      onError(err, 'Delegation failed');
    } finally {
      setDelegateSubmitting(false);
    }
  };

  // --- Top-up ---
  const handleTopUp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setTopupError(null);
    const totalLov = parseAmountToLovelace(topupAmount, 'ada');
    if (!totalLov) {
      setTopupError('Enter a valid amount greater than 0.');
      return;
    }
    setTopupSubmitting(true);
    try {
      const targetPayload =
        topupTarget === 'treasury'
          ? { treasuryLovelace: totalLov, sponsorLovelace: '0' }
          : topupTarget === 'sponsor'
            ? { treasuryLovelace: '0', sponsorLovelace: totalLov }
            : { totalLovelace: totalLov };
      const rec = await api.createTestTopUp({
        topupId: newOperationId(),
        orgId,
        ...targetPayload,
      }, effectiveNetwork);
      const outcome = classifyTopUpStatus(rec.state ?? rec.status);
      onBanner({
        kind: bannerKindFor(outcome),
        text:
          outcome === 'CONFIRMED'
            ? `Top-Up confirmed: +${formatAdaClean(totalLov)} credited.`
            : outcome === 'FAILED'
              ? `Top-Up failed (${rec.state ?? rec.status}).`
              : 'Top-Up pending confirmation. Check Movements for status.',
      });
      if (outcome === 'CONFIRMED') {
        setTopupOpen(false);
      }
      await onRefresh();
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'Top-Up failed';
      setTopupError(msg);
      onError(err, 'Top-Up failed');
    } finally {
      setTopupSubmitting(false);
    }
  };

  const renderVendorLabel = (addr: string) => {
    const v = vendorByAddress.get(addr);
    if (v) return v.name;
    return truncateMiddle(addr, 10, 6);
  };

  const renderMissionCardTree = (node: MissionTreeNode, isChild = false): React.ReactNode => {
    const m = node.mission;
    const statusInfo = missionStatusEn(m, nowMs);
    const isBlocked = Boolean(blockedIds?.has(m.id));
    const isLive = m.status === 'ACTIVE' && !statusInfo.expired && !isBlocked;
    const canDelegate = isLive && m.policy.mayDelegate && m.depth < m.policy.maxDepth;
    const canClose = m.status !== 'CLOSED' && !isBlocked;
    const hasChildren = node.children.length > 0;
    const isCollapsed = collapsedIds.has(m.id);
    const subStats = countSubMissions(m.id, visibleMissions);
    const utxoTxUrl = m.utxo ? getCardanoExplorerUrl(effectiveNetwork, 'tx', m.utxo.txHash) : null;
    const cardSpendable = m.status === 'CLOSED' || statusInfo.expired ? '0' : m.spendable;

    return (
      <div key={m.id} className="cp-tree-branch" data-testid={`cp-mission-branch-${m.id}`}>
        <article
          className={`cp-mission-card ${isChild ? 'cp-mission-card--child' : ''} ${m.status === 'CLOSED' ? 'cp-mission-card--closed' : ''} ${busyHostClass(closingId === m.id || tokenBusyId === m.id)}`}
          data-testid={`cp-mission-card-${m.id}`}
        >
          {closingId === m.id && <BusyOverlay label="Closing mission…" testId={`cp-mission-closing-overlay-${m.id}`} />}
          {closingId !== m.id && tokenBusyId === m.id && (
            <BusyOverlay label="Generating token…" testId={`cp-mission-token-overlay-${m.id}`} />
          )}
          <div className="cp-mission-card__top">
            <div className="cp-mission-card__identity">
              <div className="cp-mission-card__badges">
                <span className="cp-level-tag">
                  {m.depth === 0 ? 'Root Mission' : `Sub-Mission · Depth ${m.depth}`}
                </span>
                <span className={`cp-pill ${statusInfo.pillClass}`}>{statusInfo.label}</span>
                {subStats.total > 0 && (
                  <span className="cp-pill cp-pill--blue">
                    {subStats.total} sub-mission{subStats.total === 1 ? '' : 's'}
                  </span>
                )}
              </div>
              <h3 className="cp-mission-card__name">{missionDisplayName(m)}</h3>
            </div>

            <div className="cp-mission-card__balance-wrap">
              <span className="cp-mission-card__balance-label">
                {statusInfo.expired ? 'Recoverable' : 'Spendable'}
              </span>
              <div className="cp-mission-card__balance cp-num">
                {statusInfo.expired ? formatAdaClean(m.reserved) : formatAdaClean(cardSpendable)}
              </div>
            </div>
          </div>

          <div className="cp-mission-card__meta">
            <div className="cp-meta-item">
              <span className="cp-meta-item__label">Reserved</span>
              <span className="cp-meta-item__value cp-num">{formatAdaClean(m.reserved)}</span>
            </div>
            <div className="cp-meta-item">
              <span className="cp-meta-item__label">Per-Tx Cap</span>
              <span className="cp-meta-item__value cp-num">
                {formatAdaClean(m.policy.maxPayment)}
              </span>
            </div>
            <div className="cp-meta-item">
              <span className="cp-meta-item__label">Depth</span>
              <span className="cp-meta-item__value cp-num">
                {m.depth}/{m.policy.maxDepth}
              </span>
            </div>
            <div className="cp-meta-item">
              <span className="cp-meta-item__label">Expiry</span>
              <span className="cp-meta-item__value">
                {m.status === 'CLOSED' ? 'Closed' : formatExpiryEn(m.policy.expiryMs, nowMs)}
              </span>
            </div>
            <div className="cp-meta-item">
              <span className="cp-meta-item__label">
                Allowed Vendors ({m.policy.recipients.length})
              </span>
              <div className="cp-vendor-pills">
                {m.policy.recipients.map((addr) => (
                  <span
                    key={addr}
                    className="cp-vendor-pill"
                    title={advancedMode ? addr : undefined}
                  >
                    {renderVendorLabel(addr)}
                  </span>
                ))}
              </div>
            </div>
          </div>

          {advancedMode && (
            <div className="cp-tech-drawer" data-testid={`cp-mission-tech-${m.id}`}>
              <div className="cp-tech-grid">
                <div className="cp-tech-kv">
                  <span>Mission ID</span>
                  <div className="cp-inline-copy">
                    <code>{truncateMiddle(m.id, 12, 8)}</code>
                    <button
                      type="button"
                      className="cp-copy-chip"
                      onClick={() => void handleCopy(`mid-${m.id}`, m.id)}
                    >
                      {copiedKey === `mid-${m.id}` ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                </div>
                <div className="cp-tech-kv">
                  <span>Cardano UTxO</span>
                  {m.utxo ? (
                    <div className="cp-inline-copy">
                      <code>{`${truncateMiddle(m.utxo.txHash, 10, 6)}#${m.utxo.outputIndex}`}</code>
                      {utxoTxUrl && (
                        <a
                          href={utxoTxUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="cp-ext-link"
                        >
                          Cardanoscan ↗
                        </a>
                      )}
                    </div>
                  ) : (
                    <code>No active UTxO</code>
                  )}
                </div>
                <div className="cp-tech-kv">
                  <span>Reserved / Min-UTxO</span>
                  <code title={formatLovelaceExact(m.reserved)}>
                    {formatAdaClean(m.reserved)} · min {formatAdaClean(m.minContinuation)}
                  </code>
                </div>
                <div className="cp-tech-kv">
                  <span>Agent PKH</span>
                  <code>{truncateMiddle(m.agentPkh, 10, 8)}</code>
                </div>
              </div>
            </div>
          )}

          <div className="cp-mission-card__actions">
            <div className="cp-mission-card__actions-left">
              {isLive && (
                <button
                  type="button"
                  className="cp-btn cp-btn--primary cp-btn--sm"
                  disabled={busy}
                  title={busyTitle}
                  onClick={() => onOpenPay(m)}
                >
                  Pay
                </button>
              )}
              {canDelegate && (
                <button
                  type="button"
                  className="cp-btn cp-btn--secondary cp-btn--sm"
                  disabled={busy}
                  title={busyTitle}
                  onClick={() => openDelegate(m)}
                >
                  Delegate
                </button>
              )}
              <button
                type="button"
                className="cp-btn cp-btn--subtle cp-btn--sm"
                onClick={() => focusMissionMovements(m.id)}
              >
                Movements
              </button>
              {advancedMode && isLive && (
                <button
                  type="button"
                  className="cp-btn cp-btn--secondary cp-btn--sm"
                  disabled={busy}
                  title={busyTitle}
                  onClick={() => void onRotateMissionToken(m)}
                >
                  {tokenBusyId === m.id ? 'Generating…' : 'Rotate Token'}
                </button>
              )}
              {canClose && (
                <button
                  type="button"
                  className="cp-btn cp-btn--danger-soft cp-btn--sm"
                  disabled={busy}
                  title={busyTitle}
                  onClick={() => onCloseMission(m)}
                >
                  {closingId === m.id ? 'Closing…' : 'Close'}
                </button>
              )}
            </div>

            {hasChildren && (
              <button
                type="button"
                className="cp-collapse-btn"
                onClick={() => toggleBranch(m.id)}
              >
                {isCollapsed
                  ? `Show ${node.children.length} sub-mission${node.children.length === 1 ? '' : 's'} ▾`
                  : 'Hide sub-missions ▴'}
              </button>
            )}
          </div>
        </article>

        {hasChildren && !isCollapsed && (
          <div
            className="cp-tree-children"
            role="group"
            aria-label={`Sub-missions of ${missionDisplayName(m)}`}
          >
            {node.children.map((child) => (
              <div key={child.mission.id} className="cp-tree-child-wrap">
                {renderMissionCardTree(child, true)}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  };

  const treasuryExplorerUrl = wallets?.treasury.address
    ? getCardanoExplorerUrl(effectiveNetwork, 'address', wallets.treasury.address)
    : null;
  const sponsorExplorerUrl = wallets?.sponsor?.address
    ? getCardanoExplorerUrl(effectiveNetwork, 'address', wallets.sponsor.address)
    : null;
  const scriptExplorerUrl = manifest?.scriptAddress
    ? getCardanoExplorerUrl(effectiveNetwork, 'address', manifest.scriptAddress)
    : null;
  const sponsorShareBps = BigInt(distributor?.sponsorShareBps ?? 1000);
  const topupPreviewTotal = BigInt(parseAmountToLovelace(topupAmount, 'ada') ?? '0');
  const topupPreviewSponsor =
    topupTarget === 'treasury'
      ? 0n
      : topupTarget === 'sponsor'
        ? topupPreviewTotal
        : (topupPreviewTotal * sponsorShareBps) / 10_000n;
  const topupPreviewTreasury = topupPreviewTotal - topupPreviewSponsor;

  return (
    <div className="cp-root" data-testid="client-portal">
      {/* Portal Sub-header */}
      <header className="cp-header">
        <div className="cp-header__title-wrap">
          <span className="cp-eyebrow">
            Client Portal · {(effectiveNetwork ?? 'preprod').toUpperCase()} ·{' '}
            {apiOnline ? 'Online' : 'Offline'}
          </span>
          <h2 className="cp-title">{orgName || orgId || 'Client Account'}</h2>
        </div>

        <div className="cp-header__actions">
          <div className="cp-segmented" role="group" aria-label="Detail level">
            <button
              type="button"
              className={`cp-segmented__btn ${!advancedMode ? 'cp-segmented__btn--active' : ''}`}
              aria-pressed={!advancedMode}
              onClick={() => {
                setAdvancedMode(false);
                if (movementFilter === 'fee') setMovementFilter('all');
              }}
            >
              Simple View
            </button>
            <button
              type="button"
              className={`cp-segmented__btn ${advancedMode ? 'cp-segmented__btn--active' : ''}`}
              aria-pressed={advancedMode}
              data-testid="client-advanced-toggle"
              onClick={() => setAdvancedMode(true)}
            >
              Advanced Mode
            </button>
          </div>

          <button
            type="button"
            className="cp-btn cp-btn--secondary"
            disabled={busy}
            title={busyTitle}
            onClick={() => {
              setTopupError(null);
              setTopupOpen(true);
            }}
          >
            Top-Up
          </button>

          <button
            type="button"
            className="cp-btn cp-btn--primary"
            disabled={busy}
            title={busyTitle}
            onClick={openCreateModal}
          >
            + New Mission
          </button>
        </div>
      </header>

      {/* Hero Balance Card */}
      <section className="cp-card cp-hero" aria-label="Balance summary">
        <div className="cp-hero__top">
          <div>
            <div className="cp-hero__label">Total Balance Across Accounts &amp; Missions</div>
            <div className="cp-hero__amount cp-num" data-testid="cp-total-balance">
              {formatAdaClean(totalManaged.toString())}
            </div>
            <p className="cp-hero__sub">
              {exposureView.activeMissions} active{' '}
              {exposureView.activeMissions === 1 ? 'mission' : 'missions'} · Spendable now:{' '}
              <strong className="cp-num">{formatAdaClean(spendableInMissions.toString())}</strong>
            </p>
          </div>

          {recoverable > 0n && (
            <div className="cp-recoverable-pill">
              <span className="cp-dot cp-dot--amber" />
              <span>{formatAdaClean(recoverable.toString())} expired recoverable</span>
            </div>
          )}
        </div>

        <div className="cp-alloc-bar" aria-hidden="true">
          {treasuryConfirmed > 0n && (
            <div className="cp-alloc-seg--free" style={{ width: `${pct(treasuryConfirmed)}%` }} />
          )}
          {activeUnexpiredReserved > 0n && (
            <div
              className="cp-alloc-seg--missions"
              style={{ width: `${pct(activeUnexpiredReserved)}%` }}
            />
          )}
          {recoverable > 0n && (
            <div className="cp-alloc-seg--expired" style={{ width: `${pct(recoverable)}%` }} />
          )}
          {sponsorConfirmed > 0n && (
            <div className="cp-alloc-seg--sponsor" style={{ width: `${pct(sponsorConfirmed)}%` }} />
          )}
        </div>

        <div className="cp-hero__metrics">
          <div className="cp-metric">
            <span className="cp-metric__label">
              <span className="cp-dot cp-dot--blue" />
              Treasury Available
            </span>
            <strong className="cp-metric__value cp-num" data-testid="cp-treasury-free">
              {formatAdaClean(treasuryFree.toString())}
            </strong>
            <span className="cp-metric__hint">
              {treasuryInFlight > 0n
                ? `${formatAdaClean(treasuryInFlight.toString())} in-flight`
                : 'Ready for new missions'}
            </span>
          </div>

          <div className="cp-metric">
            <span className="cp-metric__label">
              <span className="cp-dot cp-dot--green" />
              Allocated to Missions
            </span>
            <strong className="cp-metric__value cp-num" data-testid="cp-missions-reserved">
              {formatAdaClean(inMissionsTotal.toString())}
            </strong>
            <span className="cp-metric__hint">
              {formatAdaClean(spendableInMissions.toString())} spendable now
            </span>
          </div>

          <div className="cp-metric">
            <span className="cp-metric__label">
              <span className="cp-dot cp-dot--purple" />
              Sponsor Reserve
            </span>
            <strong className="cp-metric__value cp-num" data-testid="cp-sponsor-free">
              {formatAdaClean(sponsorFree.toString())}
            </strong>
            <span className="cp-metric__hint">
              Fees paid: {formatAdaClean(wallets?.sponsor?.totalFeesPaid ?? '0')}
            </span>
          </div>

          {recoverable > 0n && (
            <div className="cp-metric">
              <span className="cp-metric__label">
                <span className="cp-dot cp-dot--amber" />
                Expired Recoverable
              </span>
              <strong className="cp-metric__value cp-num">
                {formatAdaClean(recoverable.toString())}
              </strong>
              <span className="cp-metric__hint">Close expired missions to return</span>
            </div>
          )}
        </div>

        {advancedMode && (
          <div className="cp-tech-drawer" data-testid="cp-hero-tech">
            <div className="cp-tech-grid">
              <div className="cp-tech-kv">
                <span>Cardano Network</span>
                <code>{(effectiveNetwork ?? 'preprod').toUpperCase()}</code>
              </div>
              <div className="cp-tech-kv">
                <span>Script Address</span>
                {manifest?.scriptAddress ? (
                  <div className="cp-inline-copy">
                    <code>{truncateMiddle(manifest.scriptAddress, 14, 8)}</code>
                    {scriptExplorerUrl && (
                      <a
                        href={scriptExplorerUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="cp-ext-link"
                      >
                        Cardanoscan ↗
                      </a>
                    )}
                  </div>
                ) : (
                  <code>Unavailable</code>
                )}
              </div>
              <div className="cp-tech-kv">
                <span>Policy ID</span>
                <code>{manifest?.policyId ? truncateMiddle(manifest.policyId, 12, 8) : '—'}</code>
              </div>
              <div className="cp-tech-kv">
                <span>Observed At</span>
                <code>
                  {wallets?.observedAt
                    ? new Date(wallets.observedAt).toLocaleTimeString('en-US')
                    : '—'}
                </code>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Wallets Section */}
      <section className="cp-section" aria-label="Client Wallets">
        <div className="cp-section__header">
          <div className="cp-section__title-group">
            <h3 className="cp-section__title">Wallets</h3>
          </div>
        </div>

        <div className="cp-wallets-grid">
          {/* Treasury Wallet */}
          <div className="cp-card cp-wallet-card" data-testid="cp-wallet-treasury">
            <div className="cp-wallet-card__head">
              <div>
                <div className="cp-wallet-card__name">Treasury Wallet</div>
                <div className="cp-wallet-card__desc">
                  CreateRoot capital &amp; Close returns
                </div>
              </div>
              <span
                className={`cp-pill ${
                  wallets?.treasury.freshness === 'LIVE'
                    ? 'cp-pill--active'
                    : wallets?.treasury.freshness === 'STALE'
                      ? 'cp-pill--pending'
                      : 'cp-pill--neutral'
                }`}
              >
                {wallets?.treasury ? wallets.treasury.freshness : 'UNLINKED'}
              </span>
            </div>

            {wallets?.treasury ? (
              <div>
                <div className="cp-wallet-card__balance cp-num">
                  {formatAdaClean(wallets.treasury.freeLovelace)}
                </div>
                <div className="cp-wallet-card__sub">
                  Free · Confirmed: {formatAdaClean(wallets.treasury.confirmedLovelace)}
                  {treasuryInFlight > 0n
                    ? ` · Reserved: ${formatAdaClean(wallets.treasury.reservedLovelace)}`
                    : ''}
                </div>
              </div>
            ) : (
              <div className="cp-wallet-card__sub">No Treasury wallet linked for {orgId}.</div>
            )}

            {advancedMode && wallets?.treasury && (
              <div className="cp-tech-drawer">
                <div className="cp-tech-kv">
                  <span>Cardano Address</span>
                  <div className="cp-inline-copy">
                    <code>{truncateMiddle(wallets.treasury.address, 16, 10)}</code>
                    <button
                      type="button"
                      className="cp-copy-chip"
                      onClick={() => void handleCopy('w-treasury', wallets.treasury.address)}
                    >
                      {copiedKey === 'w-treasury' ? 'Copied' : 'Copy'}
                    </button>
                    {treasuryExplorerUrl && (
                      <a
                        href={treasuryExplorerUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="cp-ext-link"
                      >
                        Cardanoscan ↗
                      </a>
                    )}
                  </div>
                </div>
                <div className="cp-tech-grid">
                  <div className="cp-tech-kv">
                    <span>Confirmed / UTxOs</span>
                    <code>
                      {formatAdaClean(wallets.treasury.confirmedLovelace)} ·{' '}
                      {wallets.treasury.utxoCount} UTxO(s)
                    </code>
                  </div>
                  <div className="cp-tech-kv">
                    <span>Owner PKH</span>
                    <code>{truncateMiddle(wallets.treasury.ownerPkh, 10, 8)}</code>
                  </div>
                </div>
              </div>
            )}

            <div className="cp-wallet-card__footer">
              <button
                type="button"
                className="cp-btn cp-btn--subtle cp-btn--sm"
                disabled={busy}
                title={busyTitle}
                onClick={() => {
                  setTopupTarget('split');
                  setTopupError(null);
                  setTopupOpen(true);
                }}
              >
                Top-Up Client
              </button>
            </div>
          </div>

          {/* Sponsor Wallet */}
          <div
            className={`cp-card cp-wallet-card ${busyHostClass(ensuringSponsor)}`}
            data-testid="cp-wallet-sponsor"
          >
            {ensuringSponsor && <BusyOverlay label="Provisioning sponsor…" testId="cp-sponsor-busy" />}
            <div className="cp-wallet-card__head">
              <div>
                <div className="cp-wallet-card__name">Sponsor Wallet</div>
                <div className="cp-wallet-card__desc">
                  Covers Cardano transaction fees &amp; collateral
                </div>
              </div>
              <span
                className={`cp-pill ${
                  wallets?.sponsor
                    ? wallets.sponsor.freshness === 'LIVE'
                      ? 'cp-pill--active'
                      : 'cp-pill--pending'
                    : 'cp-pill--neutral'
                }`}
              >
                {wallets?.sponsor ? wallets.sponsor.freshness : 'UNPROVISIONED'}
              </span>
            </div>

            {wallets?.sponsor ? (
              <>
                <div>
                  <div className="cp-wallet-card__balance cp-num">
                    {formatAdaClean(wallets.sponsor.freeLovelace)}
                  </div>
                  <div className="cp-wallet-card__sub">
                    Free · Total Fees Paid:{' '}
                    <strong className="cp-num">
                      {formatAdaClean(wallets.sponsor.totalFeesPaid)}
                    </strong>
                  </div>
                </div>

                {(bigIntOrZero(wallets.sponsor.freeLovelace) < 5_000_000n ||
                  wallets.sponsor.utxoCount < 2) && (
                  <div className="cp-alert-soft">
                    Low Sponsor liquidity (&lt; 5 tADA free or &lt; 2 UTxOs). Top up to cover fees
                    and collateral.
                  </div>
                )}

                {advancedMode && (
                  <div className="cp-tech-drawer">
                    <div className="cp-tech-kv">
                      <span>Cardano Address</span>
                      <div className="cp-inline-copy">
                        <code>{truncateMiddle(wallets.sponsor.address, 16, 10)}</code>
                        <button
                          type="button"
                          className="cp-copy-chip"
                          onClick={() => void handleCopy('w-sponsor', wallets.sponsor!.address)}
                        >
                          {copiedKey === 'w-sponsor' ? 'Copied' : 'Copy'}
                        </button>
                        {sponsorExplorerUrl && (
                          <a
                            href={sponsorExplorerUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="cp-ext-link"
                          >
                            Cardanoscan ↗
                          </a>
                        )}
                      </div>
                    </div>
                    <div className="cp-tech-grid">
                      <div className="cp-tech-kv">
                        <span>Derivation Path</span>
                        <code>m/1852&apos;/1815&apos;/{wallets.sponsor.accountIndex}&apos;/0/0</code>
                      </div>
                      <div className="cp-tech-kv">
                        <span>UTxOs / Payment PKH</span>
                        <code>
                          {wallets.sponsor.utxoCount} UTxO(s) ·{' '}
                          {truncateMiddle(wallets.sponsor.paymentPkh, 8, 6)}
                        </code>
                      </div>
                    </div>
                  </div>
                )}

                <div className="cp-wallet-card__footer">
                  <button
                    type="button"
                    className="cp-btn cp-btn--subtle cp-btn--sm"
                    disabled={busy}
                    title={busyTitle}
                    onClick={() => {
                      setTopupTarget('sponsor');
                      setTopupError(null);
                      setTopupOpen(true);
                    }}
                  >
                    Top-Up Sponsor
                  </button>
                </div>
              </>
            ) : (
              <div className="cp-wallet-card__footer">
                <span className="cp-wallet-card__sub">
                  Sponsor HD account not provisioned for {orgId}.
                </span>
                <button
                  type="button"
                  className="cp-btn cp-btn--primary cp-btn--sm"
                  disabled={busy}
                  title={busyTitle}
                  onClick={() => void onEnsureSponsor()}
                >
                  {ensuringSponsor ? 'Provisioning…' : '+ Ensure Sponsor'}
                </button>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Missions & Sub-Missions Hierarchy Section */}
      <section className="cp-section" aria-label="Missions">
        <div className="cp-section__header">
          <div className="cp-section__title-group">
            <h3 className="cp-section__title">Missions</h3>
            <span className="cp-count-badge">{visibleMissions.length}</span>
          </div>

          <div className="cp-segmented" role="group" aria-label="Mission filter">
            <button
              type="button"
              className={`cp-segmented__btn ${missionScope === 'active' ? 'cp-segmented__btn--active' : ''}`}
              onClick={() => setMissionScope('active')}
            >
              Active
            </button>
            <button
              type="button"
              className={`cp-segmented__btn ${missionScope === 'all' ? 'cp-segmented__btn--active' : ''}`}
              onClick={() => setMissionScope('all')}
            >
              All ({missions.length})
            </button>
          </div>
        </div>

        {missionTree.length === 0 ? (
          <div className="cp-empty">
            <h3>
              {missions.length === 0
                ? 'No missions found yet'
                : 'No active missions right now'}
            </h3>
            <p>
              Create a Root Mission to lock a budget on Cardano with clear spending rules.
            </p>
            <button
              type="button"
              className="cp-btn cp-btn--primary"
              disabled={busy}
              title={busyTitle}
              onClick={openCreateModal}
            >
              + New Mission
            </button>
          </div>
        ) : (
          <div className="cp-tree" data-testid="cp-mission-tree">
            {missionTree.map((rootNode) => renderMissionCardTree(rootNode, false))}
          </div>
        )}
      </section>

      {/* Movements Section */}
      <section
        ref={movementsSectionRef}
        id="cp-movements-section"
        className="cp-section"
        aria-label="Movements"
      >
        <div className="cp-section__header">
          <div className="cp-section__title-group">
            <h3 className="cp-section__title">Movements</h3>
            <span className="cp-count-badge">{filteredMovements.length}</span>
          </div>

          <div className="cp-movements-controls">
            {missionFilterId ? (
              <span className="cp-filter-chip">
                Mission: {missionDisplayName(missionsById.get(missionFilterId), missionFilterId)}
                <button
                  type="button"
                  aria-label="Clear mission filter"
                  onClick={() => setMissionFilterId('')}
                >
                  ×
                </button>
              </span>
            ) : (
              missions.length > 0 && (
                <select
                  className="cp-mission-select"
                  aria-label="Filter movements by mission"
                  value={missionFilterId}
                  onChange={(e) => setMissionFilterId(e.target.value)}
                >
                  <option value="">By mission: All</option>
                  {missions.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.depth > 0 ? `${'↳ '.repeat(m.depth)}` : ''}
                      {missionDisplayName(m)}
                    </option>
                  ))}
                </select>
              )
            )}

            <div className="cp-segmented" role="tablist" aria-label="Movement type">
              {(
                [
                  ['all', 'All'],
                  ['payment', 'Payments'],
                  ['topup', 'Top-Ups'],
                  ['mission', 'Missions'],
                  ...(advancedMode ? ([['fee', 'Sponsor Fees']] as const) : []),
                ] as Array<[MovementFilter, string]>
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={movementFilter === key}
                  className={`cp-segmented__btn ${movementFilter === key ? 'cp-segmented__btn--active' : ''}`}
                  onClick={() => setMovementFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="cp-card" style={{ padding: '8px 16px' }}>
          {filteredMovements.length === 0 ? (
            <div className="cp-empty" style={{ border: 'none', padding: '28px 12px' }}>
              <p>No movements recorded for this filter.</p>
            </div>
          ) : (
            <div className="cp-movement-list" data-testid="cp-movements-list">
              {filteredMovements.slice(0, 30).map((mov) => {
                const iconSymbol =
                  mov.direction === 'in' ? '↙' : mov.direction === 'out' ? '↗' : '◈';
                const amountPrefix =
                  mov.direction === 'in' ? '+ ' : mov.direction === 'out' ? '− ' : '';
                const txExplorer = mov.txHash
                  ? getCardanoExplorerUrl(effectiveNetwork, 'tx', mov.txHash)
                  : null;

                return (
                  <button
                    key={mov.id}
                    type="button"
                    className="cp-movement-row"
                    data-testid={`cp-movement-${mov.id}`}
                    onClick={() => {
                      setDetailShowTech(advancedMode);
                      setSelectedMovement(mov);
                    }}
                  >
                    <div className="cp-movement-row__left">
                      <span className={`cp-mov-icon cp-mov-icon--${mov.direction}`}>
                        {iconSymbol}
                      </span>
                      <div className="cp-movement-row__text">
                        <span className="cp-movement-row__title">{mov.title}</span>
                        <span className="cp-movement-row__sub">
                          <span>{formatDateShortEn(mov.timestamp)}</span>
                          <span>·</span>
                          <span className={`cp-pill cp-pill--${mov.statusKind}`}>
                            {mov.statusLabel}
                          </span>
                          {advancedMode && mov.txHash && (
                            <>
                              <span>·</span>
                              <code>{truncateMiddle(mov.txHash, 8, 6)}</code>
                              {txExplorer && <span>(Cardanoscan)</span>}
                            </>
                          )}
                        </span>
                      </div>
                    </div>

                    <div className="cp-movement-row__right">
                      <span
                        className={`cp-movement-row__amount cp-num ${
                          mov.direction === 'in' ? 'cp-movement-row__amount--in' : ''
                        }`}
                      >
                        {mov.amountLovelace
                          ? `${amountPrefix}${formatAdaClean(mov.amountLovelace)}`
                          : '—'}
                      </span>
                      <span className="cp-chevron" aria-hidden="true">
                        ›
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Modal: New Mission */}
      {createOpen && (
        <div
          className={`cp-modal-backdrop ${busyHostClass(createSubmitting)}`}
          role="dialog"
          aria-modal="true"
          aria-label="New Mission"
          aria-busy={createSubmitting}
          onClick={() => {
            if (!createSubmitting) setCreateOpen(false);
          }}
        >
          {createSubmitting && <BusyOverlay label="Creating mission — confirming on-chain…" testId="cp-create-busy" />}
          <div className="cp-modal" onClick={(e) => e.stopPropagation()}>
            <div className="cp-modal__header">
              <div>
                <h3 className="cp-modal__title">New Mission</h3>
                <p className="cp-modal__sub">
                  Treasury Free:{' '}
                  <strong className="cp-num">{formatAdaClean(treasuryFree.toString())}</strong>
                </p>
              </div>
              <button
                type="button"
                className="cp-modal__close"
                aria-label="Close"
                onClick={() => setCreateOpen(false)}
              >
                ×
              </button>
            </div>

            <form className="cp-form" onSubmit={(e) => void handleCreateMission(e)}>
              <label className="cp-field">
                <span className="cp-field__label">Mission Name</span>
                <input
                  className="cp-input"
                  type="text"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. Q4 Infrastructure Spend"
                  maxLength={80}
                  autoFocus
                  required
                />
              </label>

              <div className="cp-field-row">
                <label className="cp-field">
                  <span className="cp-field__label">Budget (tADA)</span>
                  <input
                    className="cp-input cp-num"
                    type="text"
                    value={newBudget}
                    onChange={(e) => setNewBudget(e.target.value)}
                    placeholder="50"
                    required
                  />
                </label>

                <label className="cp-field">
                  <span className="cp-field__label">Max Payment (tADA)</span>
                  <input
                    className="cp-input cp-num"
                    type="text"
                    value={newMaxPay}
                    onChange={(e) => setNewMaxPay(e.target.value)}
                    placeholder="15"
                    required
                  />
                </label>
              </div>

              <div className="cp-field">
                <span className="cp-field__label">
                  Allowed Vendors ({newRecipients.length})
                </span>
                {vendors.length > 0 ? (
                  <div className="cp-chip-grid">
                    {vendors.map((v) => {
                      const selected = newRecipients.includes(v.walletAddress);
                      return (
                        <button
                          key={v.providerId}
                          type="button"
                          className={`cp-select-chip ${selected ? 'cp-select-chip--selected' : ''}`}
                          onClick={() =>
                            setNewRecipients((prev) =>
                              selected
                                ? prev.filter((a) => a !== v.walletAddress)
                                : [...prev, v.walletAddress],
                            )
                          }
                        >
                          {selected ? '✓ ' : '+ '}
                          {v.name}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <p className="cp-switch-row__hint">
                    No vendors registered yet. Add them in the Vendors tab or paste a recipient
                    address below.
                  </p>
                )}

                {newRecipients.some((addr) => !vendorByAddress.has(addr)) && (
                  <div className="cp-chip-grid">
                    {newRecipients
                      .filter((addr) => !vendorByAddress.has(addr))
                      .map((addr) => (
                        <button
                          key={addr}
                          type="button"
                          className="cp-select-chip cp-select-chip--selected"
                          onClick={() =>
                            setNewRecipients((prev) => prev.filter((a) => a !== addr))
                          }
                        >
                          ✓ {truncateMiddle(addr, 10, 6)} ×
                        </button>
                      ))}
                  </div>
                )}

                {(advancedMode || vendors.length === 0) && (
                  <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                    <input
                      className="cp-input"
                      type="text"
                      value={customRecipient}
                      onChange={(e) => setCustomRecipient(e.target.value)}
                      placeholder="addr_test1..."
                      aria-label="Recipient address"
                    />
                    <button
                      type="button"
                      className="cp-btn cp-btn--subtle cp-btn--sm"
                      onClick={addCustomRecipient}
                    >
                      Add
                    </button>
                  </div>
                )}
              </div>

              <div className="cp-field-row">
                <label className="cp-field">
                  <span className="cp-field__label">Expiry (hours)</span>
                  <div className="cp-chip-grid">
                    {[
                      ['24', '24h'],
                      ['48', '48h'],
                      ['168', '7d'],
                    ].map(([hrs, label]) => (
                      <button
                        key={hrs}
                        type="button"
                        className={`cp-select-chip ${newExpiryHours === hrs ? 'cp-select-chip--selected' : ''}`}
                        onClick={() => setNewExpiryHours(hrs)}
                      >
                        {label}
                      </button>
                    ))}
                    <input
                      className="cp-input cp-num"
                      style={{ width: 84 }}
                      type="number"
                      min="1"
                      value={newExpiryHours}
                      onChange={(e) => setNewExpiryHours(e.target.value)}
                      aria-label="Expiry (hours)"
                      required
                    />
                  </div>
                </label>

                <label className="cp-field">
                  <span className="cp-field__label">Max Depth (0–{maxDepthCap})</span>
                  <input
                    className="cp-input cp-num"
                    type="number"
                    min="0"
                    max={maxDepthCap}
                    value={newMayDelegate ? newMaxDepth : '0'}
                    disabled={!newMayDelegate}
                    onChange={(e) => setNewMaxDepth(e.target.value)}
                    aria-label="Max Depth"
                    required
                  />
                </label>
              </div>

              <div className="cp-switch-row">
                <div className="cp-switch-row__text">
                  <span className="cp-switch-row__title">Allow hierarchical delegation</span>
                  <span className="cp-switch-row__hint">
                    Permits splitting this budget into stricter sub-missions
                  </span>
                </div>
                <input
                  type="checkbox"
                  checked={newMayDelegate}
                  onChange={(e) => setNewMayDelegate(e.target.checked)}
                />
              </div>

              {createError && (
                <div className="cp-error-box" role="alert">
                  {createError}
                </div>
              )}

              <div className="cp-modal__footer">
                <button
                  type="button"
                  className="cp-btn cp-btn--subtle"
                  onClick={() => setCreateOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="cp-btn cp-btn--primary"
                  disabled={busy}
                >
                  {createSubmitting ? 'Creating…' : 'Create Root Mission'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Delegate Sub-Missions */}
      {delegateTarget && (
        <div
          className={`cp-modal-backdrop ${busyHostClass(delegateSubmitting)}`}
          role="dialog"
          aria-modal="true"
          aria-label="Delegate Sub-Missions"
          aria-busy={delegateSubmitting}
          onClick={() => {
            if (!delegateSubmitting) setDelegateTarget(null);
          }}
        >
          {delegateSubmitting && <BusyOverlay label="Delegating sub-missions — confirming on-chain…" testId="cp-delegate-busy" />}
          <div className="cp-modal cp-modal--wide" onClick={(e) => e.stopPropagation()}>
            <div className="cp-modal__header">
              <div>
                <h3 className="cp-modal__title">Delegate Sub-Missions (1–4)</h3>
                <p className="cp-modal__sub">
                  Parent: <strong>{missionDisplayName(delegateTarget)}</strong> · Spendable:{' '}
                  <strong className="cp-num">{formatAdaClean(delegateTarget.spendable)}</strong>
                </p>
              </div>
              <button
                type="button"
                className="cp-modal__close"
                aria-label="Close"
                onClick={() => setDelegateTarget(null)}
              >
                ×
              </button>
            </div>

            <form className="cp-form" onSubmit={(e) => void handleDelegate(e)}>
              {childDrafts.map((draft, idx) => (
                <div key={draft.key} className="cp-child-box">
                  <div className="cp-child-box__head">
                    <strong>Sub-Mission #{idx + 1}</strong>
                    {childDrafts.length > 1 && (
                      <button
                        type="button"
                        className="cp-btn cp-btn--danger-soft cp-btn--sm"
                        onClick={() =>
                          setChildDrafts((prev) => prev.filter((c) => c.key !== draft.key))
                        }
                      >
                        Remove
                      </button>
                    )}
                  </div>

                  <div className="cp-field-row">
                    <label className="cp-field">
                      <span className="cp-field__label">Name</span>
                      <input
                        className="cp-input"
                        type="text"
                        value={draft.name}
                        onChange={(e) =>
                          setChildDrafts((prev) =>
                            prev.map((c) =>
                              c.key === draft.key ? { ...c, name: e.target.value } : c,
                            ),
                          )
                        }
                        required
                      />
                    </label>
                    <label className="cp-field">
                      <span className="cp-field__label">Budget (tADA)</span>
                      <input
                        className="cp-input cp-num"
                        type="text"
                        value={draft.amount}
                        onChange={(e) =>
                          setChildDrafts((prev) =>
                            prev.map((c) =>
                              c.key === draft.key ? { ...c, amount: e.target.value } : c,
                            ),
                          )
                        }
                        required
                      />
                    </label>
                    <label className="cp-field">
                      <span className="cp-field__label">Max Payment (tADA)</span>
                      <input
                        className="cp-input cp-num"
                        type="text"
                        value={draft.maxPayment}
                        onChange={(e) =>
                          setChildDrafts((prev) =>
                            prev.map((c) =>
                              c.key === draft.key ? { ...c, maxPayment: e.target.value } : c,
                            ),
                          )
                        }
                        required
                      />
                    </label>
                    <label className="cp-field">
                      <span className="cp-field__label">Expiry (hours)</span>
                      <input
                        className="cp-input cp-num"
                        type="number"
                        min="1"
                        value={draft.expiryHours}
                        onChange={(e) =>
                          setChildDrafts((prev) =>
                            prev.map((c) =>
                              c.key === draft.key ? { ...c, expiryHours: e.target.value } : c,
                            ),
                          )
                        }
                        required
                      />
                    </label>
                  </div>

                  <div className="cp-field">
                    <span className="cp-field__label">Allowed Vendors</span>
                    <div className="cp-chip-grid">
                      {delegateTarget.policy.recipients.map((addr) => {
                        const selected = draft.recipients.includes(addr);
                        return (
                          <button
                            key={addr}
                            type="button"
                            className={`cp-select-chip ${selected ? 'cp-select-chip--selected' : ''}`}
                            onClick={() =>
                              setChildDrafts((prev) =>
                                prev.map((c) => {
                                  if (c.key !== draft.key) return c;
                                  return {
                                    ...c,
                                    recipients: selected
                                      ? c.recipients.filter((a) => a !== addr)
                                      : [...c.recipients, addr],
                                  };
                                }),
                              )
                            }
                          >
                            {selected ? '✓ ' : '+ '}
                            {renderVendorLabel(addr)}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              ))}

              {delegateError && (
                <div className="cp-error-box" role="alert">
                  {delegateError}
                </div>
              )}

              <div className="cp-modal__footer" style={{ justifyContent: 'space-between' }}>
                <button
                  type="button"
                  className="cp-btn cp-btn--secondary cp-btn--sm"
                  disabled={childDrafts.length >= 4}
                  onClick={() =>
                    setChildDrafts((prev) => [
                      ...prev,
                      makeClientChildDraft(delegateTarget, prev.length),
                    ])
                  }
                >
                  + Add Sub-Mission ({childDrafts.length}/4)
                </button>

                <div style={{ display: 'flex', gap: 10 }}>
                  <button
                    type="button"
                    className="cp-btn cp-btn--subtle"
                    onClick={() => setDelegateTarget(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="cp-btn cp-btn--primary"
                    disabled={busy}
                  >
                    {delegateSubmitting ? 'Delegating…' : 'Confirm Delegation'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Top-Up */}
      {topupOpen && (
        <div
          className={`cp-modal-backdrop ${busyHostClass(topupSubmitting)}`}
          role="dialog"
          aria-modal="true"
          aria-label="Top-Up"
          aria-busy={topupSubmitting}
          onClick={() => {
            if (!topupSubmitting) setTopupOpen(false);
          }}
        >
          {topupSubmitting && <BusyOverlay label="Confirming top-up on-chain…" testId="cp-topup-busy" />}
          <div className="cp-modal" onClick={(e) => e.stopPropagation()}>
            <div className="cp-modal__header">
              <div>
                <h3 className="cp-modal__title">Top-Up Client</h3>
                <p className="cp-modal__sub">
                  Transfer funds to {orgName || orgId} from the Distributor
                </p>
              </div>
              <button
                type="button"
                className="cp-modal__close"
                aria-label="Close"
                onClick={() => setTopupOpen(false)}
              >
                ×
              </button>
            </div>

            <form className="cp-form" onSubmit={(e) => void handleTopUp(e)}>
              <div className="cp-field">
                <span className="cp-field__label">Amount (tADA)</span>
                <div className="cp-chip-grid" style={{ marginBottom: 6 }}>
                  {['50', '100', '250', '500'].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`cp-select-chip cp-num ${topupAmount === preset ? 'cp-select-chip--selected' : ''}`}
                      onClick={() => setTopupAmount(preset)}
                    >
                      {preset} tADA
                    </button>
                  ))}
                </div>
                <input
                  className="cp-input cp-num"
                  type="text"
                  value={topupAmount}
                  onChange={(e) => setTopupAmount(e.target.value)}
                  placeholder="100"
                  required
                />
              </div>

              {advancedMode && (
                <label className="cp-field">
                  <span className="cp-field__label">Destination Account</span>
                  <select
                    className="cp-input"
                    value={topupTarget}
                    onChange={(e) =>
                      setTopupTarget(e.target.value as 'split' | 'treasury' | 'sponsor')
                    }
                  >
                    <option value="split">
                      Automatic split ({(10_000 - Number(sponsorShareBps)) / 100}% Treasury /{' '}
                      {Number(sponsorShareBps) / 100}% Sponsor)
                    </option>
                    <option value="treasury">Treasury Wallet only</option>
                    <option value="sponsor">Sponsor Wallet only</option>
                  </select>
                </label>
              )}

              <div className="cp-summary-box">
                <div className="cp-summary-row">
                  <span>→ Treasury Wallet (mission budget)</span>
                  <strong className="cp-num">
                    {formatAdaClean(topupPreviewTreasury.toString())}
                  </strong>
                </div>
                <div className="cp-summary-row">
                  <span>→ Sponsor Wallet (fees &amp; collateral)</span>
                  <strong className="cp-num">
                    {formatAdaClean(topupPreviewSponsor.toString())}
                  </strong>
                </div>
                {distributor && (
                  <div className="cp-summary-row">
                    <span>Distributor available</span>
                    <strong className="cp-num">
                      {formatAdaClean(distributor.confirmedLovelace)}
                    </strong>
                  </div>
                )}
              </div>

              {topupError && (
                <div className="cp-error-box" role="alert">
                  {topupError}
                </div>
              )}

              <div className="cp-modal__footer">
                <button
                  type="button"
                  className="cp-btn cp-btn--subtle"
                  onClick={() => setTopupOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="cp-btn cp-btn--primary"
                  disabled={busy}
                >
                  {topupSubmitting ? 'Confirming…' : 'Confirm Top-Up'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Movement Detail */}
      {selectedMovement && (() => {
        const mov = selectedMovement;
        const explorerTx = mov.txHash
          ? getCardanoExplorerUrl(effectiveNetwork, 'tx', mov.txHash)
          : null;
        const explorerDest = mov.recipientAddress
          ? getCardanoExplorerUrl(effectiveNetwork, 'address', mov.recipientAddress)
          : null;
        const amountPrefix = mov.direction === 'in' ? '+ ' : mov.direction === 'out' ? '− ' : '';

        return (
          <div
            className="cp-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="Movement Detail"
            onClick={() => setSelectedMovement(null)}
          >
            <div className="cp-modal" onClick={(e) => e.stopPropagation()}>
              <div className="cp-modal__header">
                <div>
                  <h3 className="cp-modal__title">{mov.title}</h3>
                  <p className="cp-modal__sub">{formatDateShortEn(mov.timestamp)}</p>
                </div>
                <button
                  type="button"
                  className="cp-modal__close"
                  aria-label="Close"
                  onClick={() => setSelectedMovement(null)}
                >
                  ×
                </button>
              </div>

              <div className="cp-receipt-hero">
                <div className="cp-receipt-amount cp-num">
                  {mov.amountLovelace
                    ? `${amountPrefix}${formatAdaClean(mov.amountLovelace)}`
                    : 'Mission Structure'}
                </div>
                <span className={`cp-pill cp-pill--${mov.statusKind}`}>{mov.statusLabel}</span>
              </div>

              <div className="cp-detail-list">
                {(mov.recipientName || mov.recipientAddress) && (
                  <div className="cp-detail-row">
                    <span>Destination</span>
                    <strong>
                      {mov.recipientName ||
                        (detailShowTech && mov.recipientAddress
                          ? truncateMiddle(mov.recipientAddress, 14, 10)
                          : 'Allowed Vendor')}
                    </strong>
                  </div>
                )}
                {(mov.missionPath || mov.missionName) && (
                  <div className="cp-detail-row">
                    <span>Mission</span>
                    <strong>{mov.missionPath ?? mov.missionName}</strong>
                  </div>
                )}
                {mov.description && (
                  <div className="cp-detail-row">
                    <span>Description</span>
                    <strong>{mov.description}</strong>
                  </div>
                )}
                {mov.categoryLabel && (
                  <div className="cp-detail-row">
                    <span>Category</span>
                    <strong>{mov.categoryLabel}</strong>
                  </div>
                )}
                {mov.invoiceId && (
                  <div className="cp-detail-row">
                    <span>Invoice ID</span>
                    <strong>{mov.invoiceId}</strong>
                  </div>
                )}
                {mov.reference && (
                  <div className="cp-detail-row">
                    <span>Reference</span>
                    <strong>{mov.reference}</strong>
                  </div>
                )}
                {mov.errorMessage && <div className="cp-error-box">{mov.errorMessage}</div>}
              </div>

              {!detailShowTech ? (
                <div>
                  <button
                    type="button"
                    className="cp-btn cp-btn--subtle cp-btn--sm"
                    onClick={() => setDetailShowTech(true)}
                  >
                    View technical details (Cardano)
                  </button>
                </div>
              ) : (
                <div className="cp-tech-drawer" data-testid="cp-movement-tech">
                  <div className="cp-tech-kv">
                    <span>Cardano Transaction (TxHash)</span>
                    {mov.txHash ? (
                      <div className="cp-inline-copy">
                        <code>{mov.txHash}</code>
                        {explorerTx && (
                          <a
                            href={explorerTx}
                            target="_blank"
                            rel="noreferrer"
                            className="cp-ext-link"
                          >
                            View on Cardanoscan ↗
                          </a>
                        )}
                      </div>
                    ) : (
                      <code>No transaction hash recorded</code>
                    )}
                  </div>
                  {mov.recipientAddress && (
                    <div className="cp-tech-kv">
                      <span>Recipient Address</span>
                      <div className="cp-inline-copy">
                        <code>{truncateMiddle(mov.recipientAddress, 16, 10)}</code>
                        {explorerDest && (
                          <a
                            href={explorerDest}
                            target="_blank"
                            rel="noreferrer"
                            className="cp-ext-link"
                          >
                            Cardanoscan ↗
                          </a>
                        )}
                      </div>
                    </div>
                  )}
                  <div className="cp-tech-grid">
                    {mov.operationId && (
                      <div className="cp-tech-kv">
                        <span>Operation ID</span>
                        <code>{mov.operationId}</code>
                      </div>
                    )}
                    {mov.feeLovelace && (
                      <div className="cp-tech-kv">
                        <span>Network Fee</span>
                        <code>{formatAdaClean(mov.feeLovelace)}</code>
                      </div>
                    )}
                    {mov.publicationState && (
                      <div className="cp-tech-kv">
                        <span>CIP-20 Metadata</span>
                        <code>{mov.publicationState}</code>
                      </div>
                    )}
                  </div>
                </div>
              )}

              <div className="cp-modal__footer">
                <button
                  type="button"
                  className="cp-btn cp-btn--primary"
                  onClick={() => setSelectedMovement(null)}
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
