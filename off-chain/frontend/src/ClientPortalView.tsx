import { useMemo, useRef, useState } from 'react';
import { api, ApiClientError } from './api';
import {
  bigIntOrZero,
  buildUnifiedMovements,
  countSubMissions,
  formatAdaClean,
  formatDateShortSpanish,
  formatExpirySpanish,
  getCardanoExplorerUrl,
  missionDisplayName,
  type ClientMovement,
} from './clientPortalHelpers';
import { classifyPaymentState, classifyTopUpStatus, bannerKindFor } from './features/payments/payIntent';
import { MAX_MISSION_DEPTH } from './protocolLimits';
import type { ExposureView } from './features/exposure/exposureView';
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

const SAMPLE_SMOKE_RECIPIENT =
  'addr_test1qpzqu289qjvq3m7czytcxs4f7n0f96ljzcrr3jj2y36jsa9f443rpz98plz2uhd98w0nh8qe62nhg9s83pun5ydzq06schlpw8';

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
    name: `Sub-misión #${index + 1}`,
    amount: '20',
    maxPayment: '10',
    recipients: [...parent.policy.recipients],
    expiryHours: String(Math.min(remainingHours, 12)),
    mayDelegate: parent.depth + 1 < parent.policy.maxDepth,
  };
}

function missionStatusSpanish(status: MissionView['status']): { label: string; pillClass: string } {
  switch (status) {
    case 'ACTIVE':
      return { label: 'Activa', pillClass: 'cp-pill--active' };
    case 'EXPIRED':
      return { label: 'Vencida', pillClass: 'cp-pill--expired' };
    case 'CLOSED':
      return { label: 'Cerrada', pillClass: 'cp-pill--closed' };
    default:
      return { label: 'Desconocida', pillClass: 'cp-pill--neutral' };
  }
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
  const [topupError, setTopupError] = useState<string | null>(null);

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

  const treasuryFree = bigIntOrZero(wallets?.treasury.freeLovelace);
  const inMissions = bigIntOrZero(exposureView.reserved.lovelace);
  const recoverable = bigIntOrZero(exposureView.expiredRecoverable.lovelace);
  const sponsorFree = bigIntOrZero(wallets?.sponsor?.freeLovelace);
  const totalManaged = treasuryFree + inMissions + recoverable + sponsorFree;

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

  // --- Create Mission ---
  const openCreateModal = () => {
    setCreateError(null);
    setNewName('');
    setNewBudget('50');
    setNewMaxPay('15');
    setNewExpiryHours('24');
    setNewMayDelegate(true);
    setNewMaxDepth('3');
    setNewRecipients(vendors.length > 0 ? [vendors[0]!.walletAddress] : []);
    setCustomRecipient('');
    setCreateOpen(true);
  };

  const handleCreateMission = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateError(null);

    const trimmedName = newName.trim();
    if (!trimmedName) {
      setCreateError('Ingresá un nombre para identificar la misión.');
      return;
    }
    const amountLov = parseAmountToLovelace(newBudget, 'ada');
    const maxPayLov = parseAmountToLovelace(newMaxPay, 'ada');
    if (!amountLov || !maxPayLov) {
      setCreateError('Ingresá montos válidos mayores a 0.');
      return;
    }
    if (BigInt(maxPayLov) > BigInt(amountLov)) {
      setCreateError('El límite por pago no puede superar el presupuesto total de la misión.');
      return;
    }
    if (wallets?.treasury && BigInt(amountLov) > treasuryFree) {
      setCreateError(
        `Tu Cuenta Principal tiene ${formatAdaClean(treasuryFree.toString())} disponibles. Reducí el presupuesto o recargá tu cuenta.`,
      );
      return;
    }
    if (newRecipients.length === 0) {
      setCreateError('Elegí al menos un proveedor autorizado.');
      return;
    }
    const expiryHoursNum = Number(newExpiryHours);
    if (!Number.isFinite(expiryHoursNum) || expiryHoursNum <= 0) {
      setCreateError('La duración debe ser mayor a 0 horas.');
      return;
    }
    const maxDepthCap = manifest?.operationalCaps.maxDepth ?? MAX_MISSION_DEPTH;
    const maxDepthNum = newMayDelegate ? Number(newMaxDepth) : 0;
    if (!Number.isInteger(maxDepthNum) || maxDepthNum < 0 || maxDepthNum > maxDepthCap) {
      setCreateError(`La profundidad debe estar entre 0 y ${maxDepthCap}.`);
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
      }, network);
      const op = res.operation;
      const outcome = classifyPaymentState(op.paymentState);
      onBanner({
        kind: bannerKindFor(outcome),
        text:
          outcome === 'CONFIRMED'
            ? `Misión "${trimmedName}" creada con éxito (${formatAdaClean(amountLov)}).`
            : outcome === 'FAILED'
              ? `No se pudo crear "${trimmedName}": ${op.error?.message || op.paymentState}`
              : `La creación de "${trimmedName}" está en proceso. Verificá su estado en Movimientos.`,
      });
      if (res.missionToken && res.mission) {
        onIssuedTokens({
          title: `Credencial lista para "${res.mission.name ?? trimmedName}"`,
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
        setCreateError(op.error?.message || 'La operación no fue confirmada.');
      }
      await onRefresh();
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'No se pudo crear la misión';
      setCreateError(msg);
      onError(err, 'No se pudo crear la misión');
    } finally {
      setCreateSubmitting(false);
    }
  };

  // --- Delegate Sub-missions ---
  const openDelegate = (mission: MissionView) => {
    setDelegateError(null);
    setDelegateTarget(mission);
    setChildDrafts([makeClientChildDraft(mission, 0)]);
  };

  const handleDelegate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!delegateTarget) return;
    setDelegateError(null);

    const children: ChildRequest[] = [];
    let totalAllocated = 0n;

    for (let i = 0; i < childDrafts.length; i += 1) {
      const draft = childDrafts[i]!;
      if (!draft.name.trim()) {
        setDelegateError(`Sub-misión #${i + 1}: ingresá un nombre.`);
        return;
      }
      const amt = parseAmountToLovelace(draft.amount, 'ada');
      const cap = parseAmountToLovelace(draft.maxPayment, 'ada');
      if (!amt || !cap) {
        setDelegateError(`Sub-misión #${i + 1}: ingresá montos válidos.`);
        return;
      }
      if (BigInt(cap) > BigInt(delegateTarget.policy.maxPayment)) {
        setDelegateError(
          `Sub-misión #${i + 1}: el límite por pago no puede superar el de la misión padre (${formatAdaClean(delegateTarget.policy.maxPayment)}).`,
        );
        return;
      }
      if (draft.recipients.length === 0) {
        setDelegateError(`Sub-misión #${i + 1}: seleccioná al menos un proveedor.`);
        return;
      }
      const hours = Number(draft.expiryHours);
      if (!Number.isFinite(hours) || hours <= 0) {
        setDelegateError(`Sub-misión #${i + 1}: la duración debe ser mayor a 0.`);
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
        `El total asignado (${formatAdaClean(totalAllocated.toString())}) supera el saldo disponible de la misión (${formatAdaClean(delegateTarget.spendable)}).`,
      );
      return;
    }

    if (blockedIds?.has(delegateTarget.id)) {
      setDelegateError('La misión está en cierre o pendiente de conciliación.');
      return;
    }
    setDelegateSubmitting(true);
    try {
      const op = await api.delegateMission(delegateTarget.id, {
        operationId: newOperationId(),
        children,
      }, orgId, network);
      const outcome = classifyPaymentState(op.paymentState);
      onBanner({
        kind: bannerKindFor(outcome),
        text:
          outcome === 'CONFIRMED'
            ? `${children.length} sub-misión(es) creadas dentro de "${missionDisplayName(delegateTarget)}".`
            : outcome === 'FAILED'
              ? `No se pudo delegar: ${op.error?.message || op.paymentState}`
              : 'Delegación en proceso. Revisá Movimientos para confirmar.',
      });
      if (op.childMissions && op.childMissions.length > 0) {
        onIssuedTokens({
          title: `Credenciales generadas (${op.childMissions.length} sub-misiones)`,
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
        setDelegateError(op.error?.message || 'La delegación no se completó.');
      }
      await onRefresh();
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'No se pudo delegar la misión';
      setDelegateError(msg);
      onError(err, 'No se pudo delegar');
    } finally {
      setDelegateSubmitting(false);
    }
  };

  // --- Top-up ---
  const handleTopUp = async (e: React.FormEvent) => {
    e.preventDefault();
    setTopupError(null);
    const totalLov = parseAmountToLovelace(topupAmount, 'ada');
    if (!totalLov) {
      setTopupError('Ingresá un monto mayor a 0.');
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
      }, network);
      const outcome = classifyTopUpStatus(rec.state ?? rec.status);
      onBanner({
        kind: bannerKindFor(outcome),
        text:
          outcome === 'CONFIRMED'
            ? `Recarga confirmada: +${formatAdaClean(totalLov)} acreditados en tus cuentas.`
            : outcome === 'FAILED'
              ? `La recarga no pudo completarse (${rec.state ?? rec.status}).`
              : 'Recarga en proceso. Podés verificarla en Movimientos.',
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
            : 'Error al recargar';
      setTopupError(msg);
      onError(err, 'Error al recargar');
    } finally {
      setTopupSubmitting(false);
    }
  };

  const renderVendorLabel = (addr: string) => {
    const v = vendorByAddress.get(addr);
    if (v) return v.name;
    return advancedMode ? truncateMiddle(addr, 10, 6) : 'Proveedor autorizado';
  };

  const renderMissionCardTree = (node: MissionTreeNode, isChild = false): React.ReactNode => {
    const m = node.mission;
    const isActive = m.status === 'ACTIVE' && !blockedIds?.has(m.id);
    const canDelegate = isActive && m.policy.mayDelegate && m.depth < m.policy.maxDepth;
    const canClose = m.status !== 'CLOSED';
    const statusInfo = missionStatusSpanish(m.status);
    const hasChildren = node.children.length > 0;
    const isCollapsed = collapsedIds.has(m.id);
    const subStats = countSubMissions(m.id, visibleMissions);
    const utxoTxUrl = m.utxo ? getCardanoExplorerUrl(network, 'tx', m.utxo.txHash) : null;

    return (
      <div key={m.id} className="cp-tree-branch" data-testid={`cp-mission-branch-${m.id}`}>
        <article
          className={`cp-mission-card ${isChild ? 'cp-mission-card--child' : ''} ${m.status === 'CLOSED' ? 'cp-mission-card--closed' : ''}`}
          data-testid={`cp-mission-card-${m.id}`}
        >
          <div className="cp-mission-card__top">
            <div className="cp-mission-card__identity">
              <div className="cp-mission-card__badges">
                <span className="cp-level-tag">
                  {m.depth === 0 ? 'Misión principal' : `Sub-misión · Nivel ${m.depth}`}
                </span>
                <span className={`cp-pill ${statusInfo.pillClass}`}>{statusInfo.label}</span>
                {subStats.total > 0 && (
                  <span className="cp-pill cp-pill--blue">
                    {subStats.total} sub-misi{subStats.total === 1 ? 'ón' : 'ones'}
                  </span>
                )}
              </div>
              <h3 className="cp-mission-card__name">{missionDisplayName(m)}</h3>
            </div>

            <div className="cp-mission-card__balance-wrap">
              <span className="cp-mission-card__balance-label">Disponible</span>
              <div className="cp-mission-card__balance cp-num">{formatAdaClean(m.spendable)}</div>
            </div>
          </div>

          <div className="cp-mission-card__meta">
            <div className="cp-meta-item">
              <span className="cp-meta-item__label">Límite por pago</span>
              <span className="cp-meta-item__value cp-num">
                {formatAdaClean(m.policy.maxPayment)}
              </span>
            </div>
            <div className="cp-meta-item">
              <span className="cp-meta-item__label">Vigencia</span>
              <span className="cp-meta-item__value">
                {m.status === 'CLOSED' ? 'Finalizada' : formatExpirySpanish(m.policy.expiryMs)}
              </span>
            </div>
            <div className="cp-meta-item">
              <span className="cp-meta-item__label">
                Proveedores autorizados ({m.policy.recipients.length})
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
                      {copiedKey === `mid-${m.id}` ? 'Copiado' : 'Copiar'}
                    </button>
                  </div>
                </div>
                <div className="cp-tech-kv">
                  <span>UTxO en Cardano</span>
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
                    <code>Sin UTxO activo</code>
                  )}
                </div>
                <div className="cp-tech-kv">
                  <span>Reservado / Min-UTxO</span>
                  <code title={formatLovelaceExact(m.reserved)}>
                    {formatAdaClean(m.reserved)} · min {formatAdaClean(m.minContinuation)}
                  </code>
                </div>
                <div className="cp-tech-kv">
                  <span>Profundidad / Agent PKH</span>
                  <code>
                    {m.depth}/{m.policy.maxDepth} · {truncateMiddle(m.agentPkh, 8, 6)}
                  </code>
                </div>
              </div>
            </div>
          )}

          <div className="cp-mission-card__actions">
            <div className="cp-mission-card__actions-left">
              {isActive && (
                <button
                  type="button"
                  className="cp-btn cp-btn--primary cp-btn--sm"
                  onClick={() => onOpenPay(m)}
                >
                  Pagar
                </button>
              )}
              {canDelegate && (
                <button
                  type="button"
                  className="cp-btn cp-btn--secondary cp-btn--sm"
                  onClick={() => openDelegate(m)}
                >
                  Delegar sub-misión
                </button>
              )}
              <button
                type="button"
                className="cp-btn cp-btn--subtle cp-btn--sm"
                onClick={() => focusMissionMovements(m.id)}
              >
                Movimientos
              </button>
              {advancedMode && isActive && (
                <button
                  type="button"
                  className="cp-btn cp-btn--secondary cp-btn--sm"
                  disabled={tokenBusyId === m.id}
                  onClick={() => void onRotateMissionToken(m)}
                >
                  {tokenBusyId === m.id ? 'Generando…' : 'Rotar Token'}
                </button>
              )}
              {canClose && (
                <button
                  type="button"
                  className="cp-btn cp-btn--danger-soft cp-btn--sm"
                  disabled={closingId === m.id}
                  onClick={() => onCloseMission(m)}
                >
                  {closingId === m.id ? 'Cerrando…' : 'Cerrar y recuperar'}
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
                  ? `Mostrar ${node.children.length} sub-misión(es) ▾`
                  : `Ocultar sub-misiones ▴`}
              </button>
            )}
          </div>
        </article>

        {hasChildren && !isCollapsed && (
          <div className="cp-tree-children" role="group" aria-label={`Sub-misiones de ${missionDisplayName(m)}`}>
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
    ? getCardanoExplorerUrl(network, 'address', wallets.treasury.address)
    : null;
  const sponsorExplorerUrl = wallets?.sponsor?.address
    ? getCardanoExplorerUrl(network, 'address', wallets.sponsor.address)
    : null;
  const scriptExplorerUrl = manifest?.scriptAddress
    ? getCardanoExplorerUrl(network, 'address', manifest.scriptAddress)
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
            Portal de Cliente · {apiOnline ? 'Conectado' : 'Sin conexión'}
          </span>
          <h2 className="cp-title">{orgName || orgId || 'Mi Cuenta'}</h2>
        </div>

        <div className="cp-header__actions">
          <div className="cp-segmented" role="group" aria-label="Nivel de detalle">
            <button
              type="button"
              className={`cp-segmented__btn ${!advancedMode ? 'cp-segmented__btn--active' : ''}`}
              aria-pressed={!advancedMode}
              onClick={() => {
                setAdvancedMode(false);
                if (movementFilter === 'fee') setMovementFilter('all');
              }}
            >
              Vista Simple
            </button>
            <button
              type="button"
              className={`cp-segmented__btn ${advancedMode ? 'cp-segmented__btn--active' : ''}`}
              aria-pressed={advancedMode}
              data-testid="client-advanced-toggle"
              onClick={() => setAdvancedMode(true)}
            >
              Modo Avanzado
            </button>
          </div>

          <button
            type="button"
            className="cp-btn cp-btn--secondary"
            onClick={() => {
              setTopupError(null);
              setTopupOpen(true);
            }}
          >
            Recargar fondos
          </button>

          <button
            type="button"
            className="cp-btn cp-btn--primary"
            onClick={openCreateModal}
          >
            + Nueva Misión
          </button>
        </div>
      </header>

      {/* Hero Wealth Card */}
      <section className="cp-card cp-hero" aria-label="Resumen de dinero">
        <div className="cp-hero__top">
          <div>
            <div className="cp-hero__label">Dinero total en tu cuenta</div>
            <div className="cp-hero__amount cp-num" data-testid="cp-total-balance">
              {formatAdaClean(totalManaged.toString())}
            </div>
            <p className="cp-hero__sub">
              {exposureView.activeMissions}{' '}
              {exposureView.activeMissions === 1 ? 'misión activa' : 'misiones activas'} · Fondo
              protegido por reglas automáticas de gasto
            </p>
          </div>

          {recoverable > 0n && (
            <div className="cp-recoverable-pill">
              <span className="cp-dot cp-dot--amber" />
              <span>{formatAdaClean(recoverable.toString())} listos para recuperar</span>
            </div>
          )}
        </div>

        <div className="cp-alloc-bar" aria-hidden="true">
          {treasuryFree > 0n && (
            <div className="cp-alloc-seg--free" style={{ width: `${pct(treasuryFree)}%` }} />
          )}
          {inMissions > 0n && (
            <div className="cp-alloc-seg--missions" style={{ width: `${pct(inMissions)}%` }} />
          )}
          {recoverable > 0n && (
            <div className="cp-alloc-seg--expired" style={{ width: `${pct(recoverable)}%` }} />
          )}
          {sponsorFree > 0n && (
            <div className="cp-alloc-seg--sponsor" style={{ width: `${pct(sponsorFree)}%` }} />
          )}
        </div>

        <div className="cp-hero__metrics">
          <div className="cp-metric">
            <span className="cp-metric__label">
              <span className="cp-dot cp-dot--blue" />
              Disponible para asignar
            </span>
            <strong className="cp-metric__value cp-num" data-testid="cp-treasury-free">
              {formatAdaClean(treasuryFree.toString())}
            </strong>
            <span className="cp-metric__hint">Listo para nuevas misiones</span>
          </div>

          <div className="cp-metric">
            <span className="cp-metric__label">
              <span className="cp-dot cp-dot--green" />
              Asignado en misiones
            </span>
            <strong className="cp-metric__value cp-num" data-testid="cp-missions-reserved">
              {formatAdaClean(inMissions.toString())}
            </strong>
            <span className="cp-metric__hint">Bajo control de tus agentes</span>
          </div>

          <div className="cp-metric">
            <span className="cp-metric__label">
              <span className="cp-dot cp-dot--purple" />
              Reserva para red
            </span>
            <strong className="cp-metric__value cp-num" data-testid="cp-sponsor-free">
              {formatAdaClean(sponsorFree.toString())}
            </strong>
            <span className="cp-metric__hint">Cubre costos de transacción</span>
          </div>

          {recoverable > 0n && (
            <div className="cp-metric">
              <span className="cp-metric__label">
                <span className="cp-dot cp-dot--amber" />
                Vencido recuperable
              </span>
              <strong className="cp-metric__value cp-num">
                {formatAdaClean(recoverable.toString())}
              </strong>
              <span className="cp-metric__hint">Cerrá la misión para recuperarlo</span>
            </div>
          )}
        </div>

        {advancedMode && (
          <div className="cp-tech-drawer" data-testid="cp-hero-tech">
            <div className="cp-tech-grid">
              <div className="cp-tech-kv">
                <span>Red Cardano</span>
                <code>{(manifest?.network ?? network ?? 'devnet').toUpperCase()}</code>
              </div>
              <div className="cp-tech-kv">
                <span>Contrato (Script Address)</span>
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
                  <code>No disponible</code>
                )}
              </div>
              <div className="cp-tech-kv">
                <span>Policy ID</span>
                <code>{manifest?.policyId ? truncateMiddle(manifest.policyId, 12, 8) : '—'}</code>
              </div>
              <div className="cp-tech-kv">
                <span>Observado</span>
                <code>
                  {wallets?.observedAt
                    ? new Date(wallets.observedAt).toLocaleTimeString('es-AR')
                    : '—'}
                </code>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Wallets Section */}
      <section className="cp-section" aria-label="Mis cuentas">
        <div className="cp-section__header">
          <div className="cp-section__title-group">
            <h3 className="cp-section__title">Mis Wallets</h3>
          </div>
        </div>

        <div className="cp-wallets-grid">
          {/* Cuenta Principal (Treasury) */}
          <div className="cp-card cp-wallet-card" data-testid="cp-wallet-treasury">
            <div className="cp-wallet-card__head">
              <div>
                <div className="cp-wallet-card__name">Cuenta Principal</div>
                <div className="cp-wallet-card__desc">
                  Financia tus misiones y recibe el saldo cuando se cierran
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
                {wallets?.treasury ? 'Activa' : 'Sin cuenta'}
              </span>
            </div>

            {wallets?.treasury ? (
              <div>
                <div className="cp-wallet-card__balance cp-num">
                  {formatAdaClean(wallets.treasury.freeLovelace)}
                </div>
                <div className="cp-wallet-card__sub">
                  Disponible
                  {bigIntOrZero(wallets.treasury.reservedLovelace) > 0n
                    ? ` · ${formatAdaClean(wallets.treasury.reservedLovelace)} en espera`
                    : ''}
                </div>
              </div>
            ) : (
              <div className="cp-wallet-card__sub">Sin cuenta vinculada aún.</div>
            )}

            {advancedMode && wallets?.treasury && (
              <div className="cp-tech-drawer">
                <div className="cp-tech-kv">
                  <span>Dirección Cardano</span>
                  <div className="cp-inline-copy">
                    <code>{truncateMiddle(wallets.treasury.address, 16, 10)}</code>
                    <button
                      type="button"
                      className="cp-copy-chip"
                      onClick={() => void handleCopy('w-treasury', wallets.treasury.address)}
                    >
                      {copiedKey === 'w-treasury' ? 'Copiado' : 'Copiar'}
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
                    <span>Confirmado / UTxOs</span>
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
                onClick={() => {
                  setTopupTarget('split');
                  setTopupError(null);
                  setTopupOpen(true);
                }}
              >
                Recargar cuenta
              </button>
            </div>
          </div>

          {/* Cuenta de Comisiones (Sponsor) */}
          <div className="cp-card cp-wallet-card" data-testid="cp-wallet-sponsor">
            <div className="cp-wallet-card__head">
              <div>
                <div className="cp-wallet-card__name">Cuenta de Comisiones</div>
                <div className="cp-wallet-card__desc">
                  Paga automáticamente los costos operativos de la red
                </div>
              </div>
              <span
                className={`cp-pill ${
                  wallets?.sponsor ? 'cp-pill--active' : 'cp-pill--neutral'
                }`}
              >
                {wallets?.sponsor ? 'Activa' : 'Sin activar'}
              </span>
            </div>

            {wallets?.sponsor ? (
              <>
                <div>
                  <div className="cp-wallet-card__balance cp-num">
                    {formatAdaClean(wallets.sponsor.freeLovelace)}
                  </div>
                  <div className="cp-wallet-card__sub">
                    Disponible · Comisiones pagadas:{' '}
                    <strong className="cp-num">
                      {formatAdaClean(wallets.sponsor.totalFeesPaid)}
                    </strong>
                  </div>
                </div>

                {(bigIntOrZero(wallets.sponsor.freeLovelace) < 5_000_000n ||
                  wallets.sponsor.utxoCount < 2) && (
                  <div className="cp-alert-soft">
                    Saldo bajo para cubrir envíos en la red. Te recomendamos recargar.
                  </div>
                )}

                {advancedMode && (
                  <div className="cp-tech-drawer">
                    <div className="cp-tech-kv">
                      <span>Dirección Cardano</span>
                      <div className="cp-inline-copy">
                        <code>{truncateMiddle(wallets.sponsor.address, 16, 10)}</code>
                        <button
                          type="button"
                          className="cp-copy-chip"
                          onClick={() => void handleCopy('w-sponsor', wallets.sponsor!.address)}
                        >
                          {copiedKey === 'w-sponsor' ? 'Copiado' : 'Copiar'}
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
                        <span>Derivación HD</span>
                        <code>m/1852&apos;/1815&apos;/{wallets.sponsor.accountIndex}&apos;/0/0</code>
                      </div>
                      <div className="cp-tech-kv">
                        <span>UTxOs / PKH</span>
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
                    onClick={() => {
                      setTopupTarget('sponsor');
                      setTopupError(null);
                      setTopupOpen(true);
                    }}
                  >
                    Recargar reserva
                  </button>
                </div>
              </>
            ) : (
              <div className="cp-wallet-card__footer">
                <span className="cp-wallet-card__sub">
                  Aún no está activada para este cliente.
                </span>
                <button
                  type="button"
                  className="cp-btn cp-btn--primary cp-btn--sm"
                  disabled={ensuringSponsor}
                  onClick={() => void onEnsureSponsor()}
                >
                  {ensuringSponsor ? 'Activando…' : 'Activar cuenta'}
                </button>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Missions & Sub-missions Hierarchy Section */}
      <section className="cp-section" aria-label="Misiones">
        <div className="cp-section__header">
          <div className="cp-section__title-group">
            <h3 className="cp-section__title">Misiones</h3>
            <span className="cp-count-badge">{visibleMissions.length}</span>
          </div>

          <div className="cp-segmented" role="group" aria-label="Filtro de misiones">
            <button
              type="button"
              className={`cp-segmented__btn ${missionScope === 'active' ? 'cp-segmented__btn--active' : ''}`}
              onClick={() => setMissionScope('active')}
            >
              Activas
            </button>
            <button
              type="button"
              className={`cp-segmented__btn ${missionScope === 'all' ? 'cp-segmented__btn--active' : ''}`}
              onClick={() => setMissionScope('all')}
            >
              Todas ({missions.length})
            </button>
          </div>
        </div>

        {missionTree.length === 0 ? (
          <div className="cp-empty">
            <h3>
              {missions.length === 0
                ? 'Todavía no creaste misiones'
                : 'No hay misiones activas en este momento'}
            </h3>
            <p>
              Creá una misión para asignar un presupuesto con límites claros a un agente o equipo.
            </p>
            <button type="button" className="cp-btn cp-btn--primary" onClick={openCreateModal}>
              + Crear primera misión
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
        aria-label="Movimientos"
      >
        <div className="cp-section__header">
          <div className="cp-section__title-group">
            <h3 className="cp-section__title">Movimientos</h3>
            <span className="cp-count-badge">{filteredMovements.length}</span>
          </div>

          <div className="cp-movements-controls">
            {missionFilterId ? (
              <span className="cp-filter-chip">
                Misión: {missionDisplayName(missionsById.get(missionFilterId), missionFilterId)}
                <button
                  type="button"
                  aria-label="Quitar filtro de misión"
                  onClick={() => setMissionFilterId('')}
                >
                  ×
                </button>
              </span>
            ) : (
              missions.length > 0 && (
                <select
                  className="cp-mission-select"
                  aria-label="Filtrar movimientos por misión"
                  value={missionFilterId}
                  onChange={(e) => setMissionFilterId(e.target.value)}
                >
                  <option value="">Por misión: Todas</option>
                  {missions.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.depth > 0 ? `${'↳ '.repeat(m.depth)}` : ''}
                      {missionDisplayName(m)}
                    </option>
                  ))}
                </select>
              )
            )}

            <div className="cp-segmented" role="tablist" aria-label="Tipo de movimiento">
              {(
                [
                  ['all', 'Todos'],
                  ['payment', 'Pagos'],
                  ['topup', 'Ingresos'],
                  ['mission', 'Misiones'],
                  ...(advancedMode ? ([['fee', 'Comisiones']] as const) : []),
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
              <p>No hay movimientos para mostrar con este filtro.</p>
            </div>
          ) : (
            <div className="cp-movement-list" data-testid="cp-movements-list">
              {filteredMovements.slice(0, 30).map((mov) => {
                const iconSymbol =
                  mov.direction === 'in' ? '↙' : mov.direction === 'out' ? '↗' : '◈';
                const amountPrefix =
                  mov.direction === 'in' ? '+ ' : mov.direction === 'out' ? '− ' : '';
                const txExplorer = mov.txHash
                  ? getCardanoExplorerUrl(network, 'tx', mov.txHash)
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
                          <span>{formatDateShortSpanish(mov.timestamp)}</span>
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

      {/* Modal: Nueva Misión */}
      {createOpen && (
        <div
          className="cp-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Nueva Misión"
          onClick={() => setCreateOpen(false)}
        >
          <div className="cp-modal" onClick={(e) => e.stopPropagation()}>
            <div className="cp-modal__header">
              <div>
                <h3 className="cp-modal__title">Nueva Misión</h3>
                <p className="cp-modal__sub">
                  Disponible en tu Cuenta Principal:{' '}
                  <strong className="cp-num">{formatAdaClean(treasuryFree.toString())}</strong>
                </p>
              </div>
              <button
                type="button"
                className="cp-modal__close"
                aria-label="Cerrar"
                onClick={() => setCreateOpen(false)}
              >
                ×
              </button>
            </div>

            <form className="cp-form" onSubmit={(e) => void handleCreateMission(e)}>
              <label className="cp-field">
                <span className="cp-field__label">Nombre de la misión</span>
                <input
                  className="cp-input"
                  type="text"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Ej. Compras de infraestructura Q4"
                  maxLength={80}
                  autoFocus
                  required
                />
              </label>

              <div className="cp-field-row">
                <label className="cp-field">
                  <span className="cp-field__label">Presupuesto total (tADA)</span>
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
                  <span className="cp-field__label">Tope por cada pago (tADA)</span>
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
                  Proveedores autorizados ({newRecipients.length})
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
                  <div className="cp-summary-box">
                    <span className="cp-switch-row__hint">
                      No hay proveedores cargados en Vendors todavía.
                    </span>
                    <button
                      type="button"
                      className="cp-btn cp-btn--secondary cp-btn--sm"
                      onClick={() =>
                        setNewRecipients((prev) =>
                          prev.includes(SAMPLE_SMOKE_RECIPIENT)
                            ? prev
                            : [...prev, SAMPLE_SMOKE_RECIPIENT],
                        )
                      }
                    >
                      Usar proveedor de prueba
                    </button>
                  </div>
                )}

                {advancedMode && (
                  <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                    <input
                      className="cp-input"
                      type="text"
                      value={customRecipient}
                      onChange={(e) => setCustomRecipient(e.target.value)}
                      placeholder="Agregar dirección addr_test1..."
                    />
                    <button
                      type="button"
                      className="cp-btn cp-btn--subtle cp-btn--sm"
                      onClick={() => {
                        const addr = customRecipient.trim();
                        if (!addr) return;
                        setNewRecipients((prev) => (prev.includes(addr) ? prev : [...prev, addr]));
                        setCustomRecipient('');
                      }}
                    >
                      Agregar
                    </button>
                  </div>
                )}
              </div>

              <div className="cp-field">
                <span className="cp-field__label">Duración</span>
                <div className="cp-chip-grid">
                  {[
                    ['24', '24 horas'],
                    ['48', '48 horas'],
                    ['168', '7 días'],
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
                    style={{ width: 96 }}
                    type="number"
                    min="1"
                    value={newExpiryHours}
                    onChange={(e) => setNewExpiryHours(e.target.value)}
                    aria-label="Horas de vigencia"
                  />
                </div>
              </div>

              <div className="cp-switch-row">
                <div className="cp-switch-row__text">
                  <span className="cp-switch-row__title">Permitir sub-misiones</span>
                  <span className="cp-switch-row__hint">
                    La misión podrá dividir su presupuesto en sub-misiones hijas
                  </span>
                </div>
                <input
                  type="checkbox"
                  checked={newMayDelegate}
                  onChange={(e) => setNewMayDelegate(e.target.checked)}
                />
              </div>

              {newMayDelegate && advancedMode && (
                <label className="cp-field">
                  <span className="cp-field__label">Niveles máximos de jerarquía</span>
                  <input
                    className="cp-input"
                    type="number"
                    min="1"
                    max={manifest?.operationalCaps.maxDepth ?? MAX_MISSION_DEPTH}
                    value={newMaxDepth}
                    onChange={(e) => setNewMaxDepth(e.target.value)}
                  />
                </label>
              )}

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
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="cp-btn cp-btn--primary"
                  disabled={createSubmitting}
                >
                  {createSubmitting ? 'Creando misión…' : 'Crear Misión'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Delegar Sub-misiones */}
      {delegateTarget && (
        <div
          className="cp-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Delegar Sub-misiones"
          onClick={() => setDelegateTarget(null)}
        >
          <div className="cp-modal cp-modal--wide" onClick={(e) => e.stopPropagation()}>
            <div className="cp-modal__header">
              <div>
                <h3 className="cp-modal__title">Delegar Sub-misiones</h3>
                <p className="cp-modal__sub">
                  Desde <strong>{missionDisplayName(delegateTarget)}</strong> · Disponible:{' '}
                  <strong className="cp-num">{formatAdaClean(delegateTarget.spendable)}</strong>
                </p>
              </div>
              <button
                type="button"
                className="cp-modal__close"
                aria-label="Cerrar"
                onClick={() => setDelegateTarget(null)}
              >
                ×
              </button>
            </div>

            <form className="cp-form" onSubmit={(e) => void handleDelegate(e)}>
              {childDrafts.map((draft, idx) => (
                <div key={draft.key} className="cp-child-box">
                  <div className="cp-child-box__head">
                    <strong>Sub-misión #{idx + 1}</strong>
                    {childDrafts.length > 1 && (
                      <button
                        type="button"
                        className="cp-btn cp-btn--danger-soft cp-btn--sm"
                        onClick={() =>
                          setChildDrafts((prev) => prev.filter((c) => c.key !== draft.key))
                        }
                      >
                        Quitar
                      </button>
                    )}
                  </div>

                  <div className="cp-field-row">
                    <label className="cp-field">
                      <span className="cp-field__label">Nombre</span>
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
                      <span className="cp-field__label">Presupuesto (tADA)</span>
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
                      <span className="cp-field__label">Tope por pago (tADA)</span>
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
                      <span className="cp-field__label">Vigencia (h)</span>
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
                    <span className="cp-field__label">Proveedores habilitados</span>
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
                  + Agregar sub-misión ({childDrafts.length}/4)
                </button>

                <div style={{ display: 'flex', gap: 10 }}>
                  <button
                    type="button"
                    className="cp-btn cp-btn--subtle"
                    onClick={() => setDelegateTarget(null)}
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    className="cp-btn cp-btn--primary"
                    disabled={delegateSubmitting}
                  >
                    {delegateSubmitting ? 'Delegando…' : 'Confirmar delegación'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Recargar Fondos */}
      {topupOpen && (
        <div
          className="cp-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Recargar fondos"
          onClick={() => setTopupOpen(false)}
        >
          <div className="cp-modal" onClick={(e) => e.stopPropagation()}>
            <div className="cp-modal__header">
              <div>
                <h3 className="cp-modal__title">Recargar fondos</h3>
                <p className="cp-modal__sub">
                  Acreditá saldo en las cuentas de {orgName || orgId}
                </p>
              </div>
              <button
                type="button"
                className="cp-modal__close"
                aria-label="Cerrar"
                onClick={() => setTopupOpen(false)}
              >
                ×
              </button>
            </div>

            <form className="cp-form" onSubmit={(e) => void handleTopUp(e)}>
              <div className="cp-field">
                <span className="cp-field__label">Monto a recargar (tADA)</span>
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
                  <span className="cp-field__label">Destino de la recarga</span>
                  <select
                    className="cp-input"
                    value={topupTarget}
                    onChange={(e) =>
                      setTopupTarget(e.target.value as 'split' | 'treasury' | 'sponsor')
                    }
                  >
                    <option value="split">
                      Reparto automático ({(10_000 - Number(sponsorShareBps)) / 100}% Principal /{' '}
                      {Number(sponsorShareBps) / 100}% Comisiones)
                    </option>
                    <option value="treasury">Solo Cuenta Principal (Treasury)</option>
                    <option value="sponsor">Solo Cuenta de Comisiones (Sponsor)</option>
                  </select>
                </label>
              )}

              <div className="cp-summary-box">
                <div className="cp-summary-row">
                  <span>Para nuevas misiones (Cuenta Principal)</span>
                  <strong className="cp-num">
                    {formatAdaClean(topupPreviewTreasury.toString())}
                  </strong>
                </div>
                <div className="cp-summary-row">
                  <span>Reserva para comisiones de red</span>
                  <strong className="cp-num">
                    {formatAdaClean(topupPreviewSponsor.toString())}
                  </strong>
                </div>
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
                  Cancelar
                </button>
                <button
                  type="submit"
                  className="cp-btn cp-btn--primary"
                  disabled={topupSubmitting}
                >
                  {topupSubmitting ? 'Confirmando…' : 'Confirmar recarga'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Detalle de Movimiento (destino, misión y modo avanzado) */}
      {selectedMovement && (() => {
        const mov = selectedMovement;
        const explorerTx = mov.txHash ? getCardanoExplorerUrl(network, 'tx', mov.txHash) : null;
        const explorerDest = mov.recipientAddress
          ? getCardanoExplorerUrl(network, 'address', mov.recipientAddress)
          : null;
        const amountPrefix = mov.direction === 'in' ? '+ ' : mov.direction === 'out' ? '− ' : '';

        return (
          <div
            className="cp-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="Detalle de movimiento"
            onClick={() => setSelectedMovement(null)}
          >
            <div className="cp-modal" onClick={(e) => e.stopPropagation()}>
              <div className="cp-modal__header">
                <div>
                  <h3 className="cp-modal__title">{mov.title}</h3>
                  <p className="cp-modal__sub">{formatDateShortSpanish(mov.timestamp)}</p>
                </div>
                <button
                  type="button"
                  className="cp-modal__close"
                  aria-label="Cerrar"
                  onClick={() => setSelectedMovement(null)}
                >
                  ×
                </button>
              </div>

              <div className="cp-receipt-hero">
                <div className="cp-receipt-amount cp-num">
                  {mov.amountLovelace
                    ? `${amountPrefix}${formatAdaClean(mov.amountLovelace)}`
                    : 'Operación de estructura'}
                </div>
                <span className={`cp-pill cp-pill--${mov.statusKind}`}>{mov.statusLabel}</span>
              </div>

              <div className="cp-detail-list">
                {(mov.recipientName || mov.recipientAddress) && (
                  <div className="cp-detail-row">
                    <span>Hacia dónde salió</span>
                    <strong>
                      {mov.recipientName ||
                        (detailShowTech && mov.recipientAddress
                          ? truncateMiddle(mov.recipientAddress, 14, 10)
                          : 'Proveedor autorizado')}
                    </strong>
                  </div>
                )}
                {(mov.missionPath || mov.missionName) && (
                  <div className="cp-detail-row">
                    <span>Misión asociada</span>
                    <strong>{mov.missionPath ?? mov.missionName}</strong>
                  </div>
                )}
                {mov.description && (
                  <div className="cp-detail-row">
                    <span>Detalle</span>
                    <strong>{mov.description}</strong>
                  </div>
                )}
                {mov.categoryLabel && (
                  <div className="cp-detail-row">
                    <span>Categoría</span>
                    <strong>{mov.categoryLabel}</strong>
                  </div>
                )}
                {mov.invoiceId && (
                  <div className="cp-detail-row">
                    <span>Factura</span>
                    <strong>{mov.invoiceId}</strong>
                  </div>
                )}
                {mov.reference && (
                  <div className="cp-detail-row">
                    <span>Referencia</span>
                    <strong>{mov.reference}</strong>
                  </div>
                )}
                {mov.errorMessage && (
                  <div className="cp-error-box">{mov.errorMessage}</div>
                )}
              </div>

              {!detailShowTech ? (
                <div>
                  <button
                    type="button"
                    className="cp-btn cp-btn--subtle cp-btn--sm"
                    onClick={() => setDetailShowTech(true)}
                  >
                    Ver datos técnicos (Cardano)
                  </button>
                </div>
              ) : (
                <div className="cp-tech-drawer" data-testid="cp-movement-tech">
                  <div className="cp-tech-kv">
                    <span>Transacción en Cardano (TxHash)</span>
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
                            Ver en Cardanoscan ↗
                          </a>
                        )}
                      </div>
                    ) : (
                      <code>Sin hash registrado</code>
                    )}
                  </div>
                  {mov.recipientAddress && (
                    <div className="cp-tech-kv">
                      <span>Dirección destino</span>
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
                        <span>Comisión de red</span>
                        <code>{formatAdaClean(mov.feeLovelace)}</code>
                      </div>
                    )}
                    {mov.publicationState && (
                      <div className="cp-tech-kv">
                        <span>Metadata CIP-20</span>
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
                  Listo
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
