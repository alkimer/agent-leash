import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BUSY_HINT, BusyOverlay, busyHostClass } from './BusyOverlay';
import { api, ApiClientError, hasSessionToken, setSessionToken, recoverMissionCommands } from './api';
import { ClientPortalView } from './ClientPortalView';
import { DebugWalletsView, OwnersView, RealWalletsInventory } from './OwnersDebug';
import { AgentLeashWalletsView } from './AgentLeashWalletsView';
import { ProvidersView } from './ProvidersView';
import type {
  CascadeProgress,
  ChildRequest,
  ClientWalletsView,
  CloseMode,
  ExposureResponse,
  FeeRecord,
  HealthResponse,
  McpConfig,
  MissionId,
  MissionView,
  Network,
  NetworkManifest,
  Operation,
  OperationDetails,
  OperationReviewClassification,
  DistributorView,
  OrgSummary,
  ProviderRecord,
  PublicationState,
  TopUpRecord,
} from './types';
import {
  buildExposureView,
  type ExposureView,
} from './features/exposure/exposureView';
import {
  PayIntentLedger,
  bannerKindFor,
  forgetPendingSettlement,
  loadPendingSettlements,
  rememberPendingSettlement,
  classifyPaymentState,
  classifyTopUpStatus,
  checkPayAmount,
  missionLabel,
  openPayIntent,
  payBlockMessage,
  pinPayRecipient,
  reconcilePaySettlement,
  resolvePayTarget,
  restartPayIntent,
  settlementHeadline,
  submitPayIntent,
  type MissionsLoad,
  type PayIntent,
  type PaySettlement,
  type PayTargetResolution,
} from './features/payments/payIntent';
import { MAX_MISSION_DEPTH } from './protocolLimits';
import {
  buildMissionTree,
  formatExpiry,
  formatLovelaceAsAda,
  formatLovelaceExact,
  newOperationId,
  parseAmountToLovelace,
  truncateMiddle,
  type MissionTreeNode,
} from './utils';

type AmountUnit = 'ada' | 'lovelace';
type OrgId = string;
type View = 'ops' | 'client' | 'owners' | 'providers' | 'debug' | 'house';
type LogTab = 'operations' | 'fees' | 'topups';

const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

function formatPublicationStateLabel(state?: PublicationState): string {
  switch (state) {
    case 'VERIFIED':
      return 'Verificado on-chain';
    case 'PENDING':
      return 'Pendiente de verificación';
    case 'MISMATCH':
      return 'Mismatch';
    case 'NOT_CONFIRMED':
      return 'No confirmado';
    case 'NOT_REQUESTED':
    default:
      return 'No publicado';
  }
}

/**
 * Sample data, never preloaded: Agent-Leash's own smoke-test recipient on
 * preprod. Only enters the whitelist when the user asks for it explicitly.
 */
const SAMPLE_SMOKE_RECIPIENT =
  'addr_test1qpzqu289qjvq3m7czytcxs4f7n0f96ljzcrr3jj2y36jsa9f443rpz98plz2uhd98w0nh8qe62nhg9s83pun5ydzq06schlpw8';

function sessionStorageOrUndefined(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.sessionStorage;
  } catch {
    return undefined;
  }
}

function closeIntentStorageKey(network: string, orgId: string, missionId: string): string {
  return `al.close.intent:${network}:${orgId}:${missionId}`;
}

function loadPendingCloseIntentId(network: string, orgId: string, missionId: string): string | null {
  try {
    const raw = sessionStorageOrUndefined()?.getItem(closeIntentStorageKey(network, orgId, missionId));
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function savePendingCloseIntentId(
  network: string,
  orgId: string,
  missionId: string,
  operationId: string,
): void {
  try {
    sessionStorageOrUndefined()?.setItem(
      closeIntentStorageKey(network, orgId, missionId),
      operationId,
    );
  } catch {
    // storage unavailable
  }
}

function clearPendingCloseIntentId(network: string, orgId: string, missionId: string): void {
  try {
    sessionStorageOrUndefined()?.removeItem(closeIntentStorageKey(network, orgId, missionId));
  } catch {
    // storage unavailable
  }
}

function sourceLabel(source: 'api' | 'panel' | 'unavailable'): string {
  if (source === 'api') return 'valor de /api/exposure';
  if (source === 'panel') return 'calculado en el panel';
  return 'sin dato';
}

function isOperationOnChain(op: Operation): boolean {
  return Boolean(
    op.publicationRequested ||
      op.details?.publishOnChain ||
      op.publicationState === 'VERIFIED' ||
      op.publicationState === 'PENDING' ||
      op.publicationState === 'MISMATCH',
  );
}

function getExplorerTxUrl(network: Network | undefined, txHash: string): string | null {
  if (network === 'preprod') {
    return `https://preprod.cardanoscan.io/transaction/${txHash}`;
  }
  return null;
}

function parseNonNegativeAdaToLovelace(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return '0';
  if (/^0(?:\.0{1,6})?$/.test(trimmed)) return '0';
  return parseAmountToLovelace(trimmed, 'ada');
}

type ChildDraft = {
  key: string;
  name: string;
  amount: string;
  maxPayment: string;
  recipients: string;
  expiryHours: string;
  mayDelegate: boolean;
};

type IssuedMissionTokenEntry = {
  missionId: string;
  name?: string;
  token: string;
  mcpConfig?: McpConfig;
};

function makeChildDraft(parent: MissionView, index: number): ChildDraft {
  const remainingHours = Math.max(
    1,
    Math.floor((parent.policy.expiryMs - Date.now()) / 3_600_000),
  );
  return {
    key: `child-${Date.now()}-${index}-${Math.random().toString(16).slice(2, 6)}`,
    name: `Sub-misión #${index + 1}`,
    amount: '30',
    maxPayment: '10',
    recipients: parent.policy.recipients.join(', '),
    expiryHours: String(Math.min(remainingHours, 12)),
    mayDelegate: parent.depth + 1 < parent.policy.maxDepth,
  };
}

export type AppProps = {
  initialView?: View;
  initialDebugMode?: boolean;
  skipClientGate?: boolean;
};

function resolveInitialUrlMode(): { view: View; debug: boolean } {
  if (typeof window !== 'undefined') {
    const hash = window.location.hash.toLowerCase();
    const params = new URLSearchParams(window.location.search);
    const paramView = params.get('view')?.toLowerCase();
    const target = paramView || hash.replace(/^#/, '');
    if (
      target === 'ops' ||
      target === 'owners' ||
      target === 'providers' ||
      target === 'debug' ||
      target === 'house'
    ) {
      return { view: target, debug: true };
    }
  }
  return { view: 'client', debug: false };
}

export function App({ initialView, initialDebugMode, skipClientGate = false }: AppProps = {}) {
  const [orgId, setOrgId] = useState<OrgId>('');
  const orgPickedRef = useRef(false);
  const [orgs, setOrgs] = useState<OrgSummary[]>([]);
  const urlInit = useMemo(() => resolveInitialUrlMode(), []);

  const [view, setView] = useState<View>(initialView ?? urlInit.view);
  const [debugMode, setDebugMode] = useState<boolean>(initialDebugMode ?? urlInit.debug);
  const [unlockedOrgId, setUnlockedOrgId] = useState<string | null>(
    skipClientGate ? 'unlocked' : null,
  );

  // A different organization gets a fresh tree, including forms, consent and modal state.
  return (
    <Workspace
      key={orgId}
      {...{
        orgId,
        setOrgId,
        orgPickedRef,
        orgs,
        setOrgs,
        view,
        setView,
        debugMode,
        setDebugMode,
        unlockedOrgId,
        setUnlockedOrgId,
      }}
    />
  );
}

function Workspace({
  orgId,
  setOrgId,
  orgPickedRef,
  orgs,
  setOrgs,
  view,
  setView,
  debugMode,
  setDebugMode,
  unlockedOrgId,
  setUnlockedOrgId,
}: {
  orgId: string;
  setOrgId: React.Dispatch<React.SetStateAction<string>>;
  orgPickedRef: React.MutableRefObject<boolean>;
  orgs: OrgSummary[];
  setOrgs: React.Dispatch<React.SetStateAction<OrgSummary[]>>;
  view: View;
  setView: React.Dispatch<React.SetStateAction<View>>;
  debugMode: boolean;
  setDebugMode: React.Dispatch<React.SetStateAction<boolean>>;
  unlockedOrgId: string | null;
  setUnlockedOrgId: React.Dispatch<React.SetStateAction<string | null>>;
}) {
  const [pendingClient, setPendingClient] = useState<OrgSummary | null>(null);
  const [gatePassword, setGatePassword] = useState('');
  const [gateError, setGateError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // System & connection state
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [manifest, setManifest] = useState<NetworkManifest | null>(null);
  const [missions, setMissions] = useState<MissionView[]>([]);
  // AL-29: which load the mission list on screen belongs to. A payment opened
  // for org X is never validated against a list loaded for org Y.
  const [missionsMeta, setMissionsMeta] = useState<{ orgId: string; loadSeq: number } | null>(null);
  const [exposure, setExposure] = useState<ExposureResponse | null>(null);
  const [operations, setOperations] = useState<Operation[]>([]);
  const [loading, setLoading] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);

  // API access token (custodial model: the backend signs; the browser holds no keys)
  const [needsToken, setNeedsToken] = useState(false);
  const [distributor, setDistributor] = useState<DistributorView | null>(null);

  // Feedback banner
  const [banner, setBanner] = useState<{ kind: 'success' | 'error' | 'info'; text: string } | null>(
    null,
  );

  // Create Root Mission form state
  const [rootName, setRootName] = useState('');
  const [rootAmount, setRootAmount] = useState('100');
  const [rootMaxPayment, setRootMaxPayment] = useState('10');
  const [rootUnit, setRootUnit] = useState<AmountUnit>('ada');
  // The whitelist starts empty on purpose: no address is pre-authorised for the
  // user. The smoke-test recipient below is sample data and is only added when
  // the user clicks the explicit "sample data" button.
  const [rootRecipients, setRootRecipients] = useState<string[]>([]);
  const [rootExpiryHours, setRootExpiryHours] = useState('24');
  const [rootMayDelegate, setRootMayDelegate] = useState(true);
  const [rootMaxDepth, setRootMaxDepth] = useState('3');
  const [rootSubmitting, setRootSubmitting] = useState(false);
  const [rootError, setRootError] = useState<string | null>(null);
  const [issuedTokensModal, setIssuedTokensModal] = useState<{
    title: string;
    tokens: IssuedMissionTokenEntry[];
  } | null>(null);
  const [copiedTokenKey, setCopiedTokenKey] = useState<string | null>(null);
  const [tokenBusyId, setTokenBusyId] = useState<MissionId | null>(null);
  const [issuedTokensByMission, setIssuedTokensByMission] = useState<Record<string, string>>({});
  const [issuedClientTokensByOrg, setIssuedClientTokensByOrg] = useState<Record<string, string>>({});

  // Direct Payment panel state.
  // AL-29: the whole identity of a payment (organization + mission id +
  // recipient + the snapshot the user saw) lives in ONE object fixed when the
  // form is opened. No background effect may rewrite it.
  const [payIntent, setPayIntent] = useState<PayIntent | null>(null);
  const [payModalOpen, setPayModalOpen] = useState(false);
  // AL-30: the business outcome of the last order of this intent, kept until the
  // user decides what to do with it.
  const [paySettlement, setPaySettlement] = useState<PaySettlement | null>(null);
  const [settlementChecking, setSettlementChecking] = useState<string | null>(null);
  // AL-30: orders still awaiting reconciliation survive a screen refresh. Only
  // non-secret references are stored (operationId, mission, destination,
  // amount) — never a single-use token.
  const [pendingSettlements, setPendingSettlements] = useState<PaySettlement[]>(() =>
    loadPendingSettlements(typeof window === 'undefined' ? undefined : window.sessionStorage),
  );
  const payLedgerRef = useRef(new PayIntentLedger());
  const [payAmount, setPayAmount] = useState('2');
  const [payUnit, setPayUnit] = useState<AmountUnit>('ada');
  const [payDescription, setPayDescription] = useState('');
  const [payCategory, setPayCategory] = useState('');
  const [payReference, setPayReference] = useState('');
  const [payProvider, setPayProvider] = useState('');
  const [payInvoiceId, setPayInvoiceId] = useState('');
  const [payOptionalExpanded, setPayOptionalExpanded] = useState(false);
  const [payPublishOnChain, setPayPublishOnChain] = useState(false);
  const [payValidationError, setPayValidationError] = useState<string | null>(null);
  const [paySubmitting, setPaySubmitting] = useState(false);
  const [selectedOperation, setSelectedOperation] = useState<Operation | null>(null);
  const payPanelRef = useRef<HTMLDivElement | null>(null);
  const payAmountRef = useRef<HTMLInputElement | null>(null);

  // Delegation modal state
  const [delegateTarget, setDelegateTarget] = useState<MissionView | null>(null);
  const [childDrafts, setChildDrafts] = useState<ChildDraft[]>([]);
  const [delegateUnit, setDelegateUnit] = useState<AmountUnit>('ada');
  const [delegateSubmitting, setDelegateSubmitting] = useState(false);
  const [delegateError, setDelegateError] = useState<string | null>(null);

  // Organization & Wallets / Top-Ups / Fees state
  const [vendors, setVendors] = useState<ProviderRecord[]>([]);
  const [wallets, setWallets] = useState<ClientWalletsView | null>(null);
  const [fees, setFees] = useState<FeeRecord[]>([]);
  const [topups, setTopups] = useState<TopUpRecord[]>([]);
  const [ensuringSponsor, setEnsuringSponsor] = useState(false);
  const [copiedField, setCopiedField] = useState<'treasury' | 'sponsor' | null>(null);
  const [logTab, setLogTab] = useState<LogTab>('operations');

  // Test Top-Up Modal state
  const [topupModalOpen, setTopupModalOpen] = useState(false);
  const [topupTotalAda, setTopupTotalAda] = useState('100');
  const [topupTarget, setTopupTarget] = useState<'split' | 'treasury' | 'sponsor'>('split');
  const [topupSubmitting, setTopupSubmitting] = useState(false);

  // Close mission loading state
  const [closingId, setClosingId] = useState<MissionId | null>(null);
  const [closeCascades, setCloseCascades] = useState<CascadeProgress[]>([]);
  // In-flight operations owned by the Client Portal (create, delegate, top-up).
  const [portalBusy, setPortalBusy] = useState(false);
  const [cascadesFetchStatus, setCascadesFetchStatus] = useState<'idle' | 'ok' | 'error'>('idle');
  const [operationReview, setOperationReview] = useState<OperationReviewClassification | null>(null);
  const [pendingLocalCloses, setPendingLocalCloses] = useState<
    Record<MissionId, { operationId: string; targetMissionId: MissionId; totalNodes: number }>
  >({});
  const [cascadeCheckingId, setCascadeCheckingId] = useState<string | null>(null);

  const showError = useCallback((err: unknown, fallback: string) => {
    if (err instanceof ApiClientError && err.status === 401) {
      // Missing/invalid token: the access screen explains it; no red banner.
      setNeedsToken(true);
      return;
    }
    if (err instanceof ApiClientError) {
      setBanner({ kind: 'error', text: `[${err.code}] ${err.message}` });
    } else if (err instanceof Error) {
      setBanner({ kind: 'error', text: err.message });
    } else {
      setBanner({ kind: 'error', text: fallback });
    }
  }, []);

  const showSuccess = useCallback((text: string) => {
    setBanner({ kind: 'success', text });
  }, []);

  const refreshOrgs = useCallback(async () => {
    try {
      const list = await api.listOrgs();
      if (!mounted.current) return;
      setOrgs(list);
      setOrgId((current) => {
        if (list.length === 0) return current;
        const real = list.find((o) => o.realKeys && o.status === 'ACTIVE');
        // First load (or a vanished org): prefer an owner with real keys (can operate on preprod).
        if (!orgPickedRef.current || !list.some((o) => o.orgId === current)) {
          orgPickedRef.current = true;
          return real?.orgId ?? list[0]!.orgId;
        }
        return current;
      });
    } catch (err) {
      if (mounted.current && err instanceof ApiClientError && err.status === 401) {
        setNeedsToken(true);
      }
      // Keep the last known list; health/banners already surface API problems.
    }
  }, []);

  const refreshVendors = useCallback(async () => {
    try {
      setVendors(await api.listProviders());
    } catch {
      // Keep last known vendors list.
    }
  }, []);

  const vendorByAddress = useMemo(() => {
    const map = new Map<string, ProviderRecord>();
    for (const v of vendors) {
      if (!map.has(v.walletAddress)) map.set(v.walletAddress, v);
    }
    return map;
  }, [vendors]);

  // AL-29: every load gets a sequence number; a response that is not the newest
  // load is discarded instead of overwriting the screen with data from a
  // previous organization.
  const loadSeqRef = useRef(0);

  const refreshAll = useCallback(async () => {
    const seq = loadSeqRef.current + 1;
    loadSeqRef.current = seq;
    const loadOrgId = orgId;
    const isCurrent = () => mounted.current && loadSeqRef.current === seq;

    setLoading(true);
    void refreshOrgs();
    void refreshVendors();
    try {
      const healthRes = await api.getHealth();
      if (isCurrent()) {
        setHealth(healthRes);
        setHealthError(null);
      }
    } catch (err) {
      if (isCurrent()) {
        setHealth(null);
        setHealthError(err instanceof Error ? err.message : 'API unreachable');
      }
    }

    const [
      manifestRes,
      missionsRes,
      exposureRes,
      opsRes,
      cascadesRes,
      reviewRes,
      walletsRes,
      feesRes,
      topupsRes,
      distRes,
    ] = await Promise.allSettled([
      api.getManifest(),
      api.getMissions(undefined, loadOrgId),
      api.getExposure(undefined, loadOrgId),
      api.getOperations(undefined, loadOrgId),
      api.getCloseCascades(loadOrgId),
      api.getOperationReview(loadOrgId),
      api.getClientWallets(loadOrgId),
      api.getClientFees(loadOrgId),
      api.getClientTopUps(loadOrgId),
      api.getDistributor(),
    ]);
    if (!isCurrent()) {
      // A newer load already started (typically an organization switch): drop
      // this late response entirely.
      return;
    }
    setNeedsToken(
      [missionsRes, walletsRes].some(
        (r) => r.status === 'rejected' && r.reason instanceof ApiClientError && r.reason.status === 401,
      ),
    );
    setDistributor(distRes.status === 'fulfilled' ? distRes.value : null);

    if (manifestRes.status === 'fulfilled') {
      setManifest(manifestRes.value);
    }
    if (missionsRes.status === 'fulfilled') {
      setMissions(missionsRes.value);
      setMissionsMeta({ orgId: loadOrgId, loadSeq: seq });
    } else {
      setMissions([]);
      setMissionsMeta(null);
    }
    if (exposureRes.status === 'fulfilled') {
      setExposure(exposureRes.value);
    } else {
      setExposure(null);
    }
    if (opsRes.status === 'fulfilled') {
      setOperations(opsRes.value);
      setPendingLocalCloses(prev => {
        const acknowledged = Object.entries(prev).filter(([,local]) =>
          opsRes.value.some(op => op.operationId === local.operationId &&
            (op.result?.cascade || ['CONFIRMED','REJECTED','FAILED'].includes(op.paymentState))));
        if (!acknowledged.length) return prev;
        const next = { ...prev };
        for (const [id] of acknowledged) delete next[id];
        return next;
      });
    } else {
      setOperations([]);
    }
    if (cascadesRes.status === 'fulfilled') {
      setCloseCascades(cascadesRes.value);
      setCascadesFetchStatus('ok');
    } else {
      setCloseCascades([]);
      setCascadesFetchStatus('error');
    }
    if (reviewRes.status === 'fulfilled') {
      setOperationReview(reviewRes.value);
    } else {
      setOperationReview(null);
    }
    if (walletsRes.status === 'fulfilled') {
      setWallets(walletsRes.value);
    } else {
      setWallets(null);
    }
    if (feesRes.status === 'fulfilled') {
      setFees(feesRes.value);
    } else {
      setFees([]);
    }
    if (topupsRes.status === 'fulfilled') {
      setTopups(topupsRes.value);
    } else {
      setTopups([]);
    }
    setLoading(false);
  }, [orgId, refreshOrgs]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const activeCascades = useMemo<CascadeProgress[]>(() => {
    const isNonTerminalPhase = (phase?: CascadeProgress['phase']) =>
      !phase ||
      phase === 'QUEUED' ||
      phase === 'RUNNING' ||
      phase === 'WAITING' ||
      phase === 'NEEDS_REVIEW';

    const byId = new Map<string, CascadeProgress>();
    // Authoritative persisted cascades from GET /api/close-cascades.
    for (const c of closeCascades) {
      const key = c.cascadeId ?? c.targetMissionId;
      if (isNonTerminalPhase(c.phase)) {
        byId.set(key, c);
      }
    }

    // Include ONLY unacknowledged local close intents triggered in this session (never historical rows).
    for (const localIntent of Object.values(pendingLocalCloses)) {
      if (!byId.has(localIntent.operationId)) {
        byId.set(localIntent.operationId, {
          cascadeId: localIntent.operationId,
          targetMissionId: localIntent.targetMissionId,
          totalNodes: localIntent.totalNodes,
          completedNodes: 0,
          pendingNodes: localIntent.totalNodes,
          phase: 'QUEUED',
          lastReason: 'Enviando solicitud de cierre al servidor…',
          nodes: [
            {
              missionId: localIntent.targetMissionId,
              depth: 0,
              parentId: null,
              operationId: localIntent.operationId,
              status: 'PENDING',
              phase: 'PENDING',
            },
          ],
        });
      }
    }

    // Degraded fallback ONLY when /api/close-cascades failed: reconstruct live cascades without
    // ever treating bare historical CLOSE/CREATED rows (no txHash, no cascade state) as active.
    if (cascadesFetchStatus === 'error') {
      for (const op of operations) {
        if (op.kind !== 'CLOSE') continue;
        const c = op.result?.cascade;
        if (c && isNonTerminalPhase(c.phase)) {
          const key = c.cascadeId ?? op.operationId;
          if (!byId.has(key)) {
            byId.set(key, {
              ...c,
              cascadeId: key,
              phase:
                c.phase ??
                (op.paymentState === 'SUBMITTED' || op.paymentState === 'SIGNED'
                  ? 'RUNNING'
                  : 'WAITING'),
              ...(op.result?.reconciliation?.reason && !c.lastReason
                ? { lastReason: op.result.reconciliation.reason }
                : {}),
            });
          }
          continue;
        }
        const hasRealCloseActivity =
          op.paymentState === 'SIGNED' ||
          op.paymentState === 'SUBMITTED' ||
          (op.paymentState === 'UNKNOWN' &&
            (Boolean(op.txHash) || Boolean(op.result?.reconciliation?.required)));
        if (hasRealCloseActivity && op.missionId && !byId.has(op.operationId)) {
          byId.set(op.operationId, {
            cascadeId: op.operationId,
            targetMissionId: op.missionId,
            totalNodes: 1,
            completedNodes: 0,
            pendingNodes: 1,
            phase:
              op.paymentState === 'SUBMITTED' || op.paymentState === 'SIGNED'
                ? 'RUNNING'
                : 'WAITING',
            lastReason: op.result?.reconciliation?.reason ?? op.result?.message,
            nodes: [
              {
                missionId: op.missionId,
                depth: 0,
                parentId: null,
                operationId: op.operationId,
                status: op.paymentState === 'UNKNOWN' ? 'UNKNOWN' : 'PENDING',
                txHash: op.txHash,
                lastReason: op.result?.reconciliation?.reason,
              },
            ],
          });
        }
      }
    }
    return Array.from(byId.values());
  }, [closeCascades, pendingLocalCloses, cascadesFetchStatus, operations]);

  const activeCascadeByMissionId = useMemo(() => {
    const map = new Map<MissionId, CascadeProgress>();
    for (const c of activeCascades) {
      map.set(c.targetMissionId, c);
      for (const n of c.nodes) {
        map.set(n.missionId, c);
      }
    }
    return map;
  }, [activeCascades]);

  const { reviewOperations, historicalUnsubmittedCount, uncertainMissionIds } = useMemo(() => {
    const activeCascadeOpIds = new Set<string>();
    for (const c of activeCascades) {
      if (c.cascadeId) activeCascadeOpIds.add(c.cascadeId);
      for (const n of c.nodes) activeCascadeOpIds.add(n.operationId);
    }

    let requiresReview: Operation[];
    let historicalUnsubmitted: Operation[];
    if (operationReview) {
      requiresReview = operationReview.requiresReview.filter(
        (op) => !activeCascadeOpIds.has(op.operationId),
      );
      historicalUnsubmitted = operationReview.historicalUnsubmitted.filter(
        (op) => !activeCascadeOpIds.has(op.operationId),
      );
    } else {
      requiresReview = [];
      historicalUnsubmitted = [];
      for (const op of operations) {
        if (activeCascadeOpIds.has(op.operationId)) continue;
        if (
          op.paymentState !== 'CREATED' &&
          op.paymentState !== 'SIGNED' &&
          op.paymentState !== 'SUBMITTED' &&
          op.paymentState !== 'UNKNOWN'
        ) {
          continue;
        }
        const isUncertain =
          Boolean(op.txHash) ||
          op.paymentState === 'SIGNED' ||
          op.paymentState === 'SUBMITTED' ||
          (op.kind !== 'CLOSE' && op.paymentState === 'UNKNOWN') ||
          (op.kind === 'CLOSE' &&
            op.paymentState === 'UNKNOWN' &&
            Boolean(op.result?.reconciliation?.required));
        if (isUncertain) {
          requiresReview.push(op);
        } else if (op.kind === 'CLOSE') {
          historicalUnsubmitted.push(op);
        }
      }
    }

    const missionIds = new Set<MissionId>();
    for (const op of requiresReview) {
      if (op.missionId) missionIds.add(op.missionId);
    }
    return {
      reviewOperations: requiresReview,
      historicalUnsubmittedCount: historicalUnsubmitted.length,
      uncertainMissionIds: missionIds,
    };
  }, [activeCascades, operationReview, operations]);

  const hasPollingCascade = useMemo(
    () =>
      activeCascades.some(
        (c) => c.phase === 'QUEUED' || c.phase === 'RUNNING' || c.phase === 'WAITING' || !c.phase,
      ),
    [activeCascades],
  );

  // One timer, scheduled after a completed read. A slow provider cannot starve progress.
  useEffect(() => {
    if (loading || (!autoRefresh && !hasPollingCascade)) return;
    let cancelled = false;
    let timer: number;
    const poll = async () => {
      if (!hasPollingCascade) return refreshAll();
      try {
        const next = await api.getCloseCascades(orgId);
        if (cancelled) return;
        setCloseCascades(next);
        setCascadesFetchStatus('ok');
        if (Object.keys(pendingLocalCloses).length || activeCascades.some(c =>
            !next.some(n => n.targetMissionId === c.targetMissionId))) {
          await refreshAll();
          return;
        }
      } catch {
        if (!cancelled) setCascadesFetchStatus('error');
      }
      if (!cancelled) timer = window.setTimeout(poll, 2500);
    };
    timer = window.setTimeout(poll, hasPollingCascade ? 2500 : 6000);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [loading, autoRefresh, hasPollingCascade, activeCascades, orgId, pendingLocalCloses, refreshAll]);

  // One slow write at a time: while any of these is in flight, every other write
  // action (and switching view or client) is disabled so nothing races it.
  const operationBusy =
    rootSubmitting ||
    paySubmitting ||
    delegateSubmitting ||
    topupSubmitting ||
    ensuringSponsor ||
    closingId !== null ||
    tokenBusyId !== null ||
    portalBusy;
  const operationBusyRef = useRef(operationBusy);
  operationBusyRef.current = operationBusy;
  const busyTitle = operationBusy ? BUSY_HINT : undefined;

  const blockedIds = useMemo(() => new Set([
    ...activeCascadeByMissionId.keys(), ...uncertainMissionIds,
  ]), [activeCascadeByMissionId, uncertainMissionIds]);
  const activeMissions = useMemo(
    () => missions.filter(m => m.status === 'ACTIVE' && !blockedIds.has(m.id)),
    [missions, blockedIds],
  );

  /** The mission list on screen together with the load it came from (AL-29). */
  const missionsLoad = useMemo<MissionsLoad | null>(
    () =>
      missionsMeta
        ? { orgId: missionsMeta.orgId, loadSeq: missionsMeta.loadSeq, missions }
        : null,
    [missionsMeta, missions],
  );

  const clearPayFields = useCallback(() => {
    setPayOptionalExpanded(false);
    setPayDescription('');
    setPayCategory('');
    setPayReference('');
    setPayProvider('');
    setPayInvoiceId('');
    setPayPublishOnChain(false);
    setPayValidationError(null);
  }, []);

  const openPayFormFor = useCallback(
    (mission: MissionView, opts?: { modal?: boolean }) => {
      if (blockedIds.has(mission.id)) return;
      clearPayFields();
      setPaySettlement(null);
      setPayIntent(
        openPayIntent({
          intentId: newOperationId(),
          orgId,
          mission,
          loadSeq: missionsMeta?.loadSeq ?? 0,
        }),
      );
      if (opts?.modal) setPayModalOpen(true);
    },
    [orgId, missionsMeta, blockedIds, clearPayFields],
  );

  const closePayForm = useCallback(() => {
    clearPayFields();
    setPayModalOpen(false);
    setPayIntent(null);
    setPaySettlement(null);
    setPayValidationError(null);
  }, [clearPayFields]);

  // AL-29: while an intent is open nothing substitutes it. The only automatic
  // action left is picking a first default when the user has chosen nothing yet
  // (no open intent at all).
  useEffect(() => {
    if (payIntent) return;
    if (activeMissions.length === 0) return;
    const first = activeMissions[0];
    setPayIntent(
      openPayIntent({
        intentId: newOperationId(),
        orgId,
        mission: first,
        loadSeq: missionsMeta?.loadSeq ?? 0,
      }),
    );
  }, [payIntent, activeMissions, orgId, missionsMeta]);

  /**
   * AL-29: re-read the mission of the *same identity* the form was opened on.
   * Blocks confirmation (with a reason) on organization change, missing /
   * inactive / expired mission, data from another load, or a recipient that is
   * no longer whitelisted.
   */
  const payTarget: PayTargetResolution = useMemo(
    () =>
      resolvePayTarget(payIntent, {
        currentOrgId: orgId,
        load: missionsLoad,
        nowMs: Date.now(),
      }),
    [payIntent, orgId, missionsLoad],
  );
  const payTargetMission = payTarget.ok ? payTarget.mission : null;
  const payBlockReason = !payTarget.ok ? payTarget.message : blockedIds.has(payTarget.mission.id)
    ? 'Misión en cierre o con una operación pendiente de conciliación.' : null;
  // Shown identity always comes from the intent, never from the live list.
  const payDisplay = payIntent?.snapshot ?? null;
  const payRecipient = payIntent?.recipient ?? '';
  const payRecipientOptions = payTargetMission
    ? payTargetMission.policy.recipients
    : (payDisplay?.recipients ?? []);
  const setPayRecipient = useCallback((addr: string) => {
    setPayIntent((prev) => (prev ? pinPayRecipient(prev, addr) : prev));
  }, []);

  const [showAllMissions, setShowAllMissions] = useState(false);
  const [missionDateFrom, setMissionDateFrom] = useState('');
  const [missionDateTo, setMissionDateTo] = useState('');

  const filteredMissions = useMemo(() => {
    const fromMs = missionDateFrom ? new Date(`${missionDateFrom}T00:00:00`).getTime() : null;
    const toMs = missionDateTo ? new Date(`${missionDateTo}T23:59:59.999`).getTime() : null;
    return missions.filter((m) => {
      if (
        !showAllMissions &&
        m.status !== 'ACTIVE' &&
        m.status !== 'UNKNOWN' &&
        !activeCascadeByMissionId.has(m.id)
      ) {
        return false;
      }
      if (fromMs !== null || toMs !== null) {
        const ts = Date.parse(m.observedAt);
        if (Number.isNaN(ts)) return false;
        if (fromMs !== null && ts < fromMs) return false;
        if (toMs !== null && ts > toMs) return false;
      }
      return true;
    });
  }, [missions, showAllMissions, missionDateFrom, missionDateTo, activeCascadeByMissionId]);

  const missionTree = useMemo(() => buildMissionTree(filteredMissions), [filteredMissions]);

  /**
   * AL-32 (dashboard side): four magnitudes kept apart and labelled — reserved,
   * available right now, maximum per payment, and expired balance pending
   * return. API values are preferred; anything the panel had to derive is
   * tagged `panel` so the screen can say so instead of passing an estimate off
   * as an API number.
   */
  const exposureView: ExposureView = useMemo(
    () => buildExposureView(exposure, missions, Date.now()),
    [exposure, missions],
  );

  const networkName = manifest?.network ?? health?.network ?? 'devnet';
  useEffect(() => {
    if (!orgId || !manifest?.network || needsToken) return;
    let current = true;
    void recoverMissionCommands(manifest.network, orgId).then(labels => {
      if (current && labels.length) setBanner({ kind: 'info', text: labels.join(' · ') });
    }).catch(() => {
      if (current) setBanner({ kind: 'error', text: 'No se pudo leer el registro de la sesión.' });
    });
    return () => { current = false; };
  }, [manifest?.network, orgId, needsToken]);

  const apiOnline = Boolean(health?.ok) && !healthError;

  const copyTokenText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedTokenKey(key);
      window.setTimeout(() => setCopiedTokenKey((prev) => (prev === key ? null : prev)), 1500);
    } catch {
      // clipboard unavailable
    }
  };

  const handleCreateRoot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (operationBusyRef.current) return;
    setRootError(null);
    const failRoot = (text: string) => {
      setRootError(text);
      setBanner({ kind: 'error', text });
    };
    const trimmedName = rootName.trim();
    const amountLov = parseAmountToLovelace(rootAmount, rootUnit);
    const maxPayLov = parseAmountToLovelace(rootMaxPayment, rootUnit);
    const expiryHoursNum = Number(rootExpiryHours);
    const maxDepthNum = rootMayDelegate ? Number(rootMaxDepth) : 0;
    const recipientsList = [...rootRecipients];

    const treasuryFree = wallets?.treasury ? BigInt(wallets.treasury.freeLovelace || '0') : null;
    if (amountLov && treasuryFree !== null && BigInt(amountLov) > treasuryFree) {
      failRoot(
        `La Treasury de ${orgId} tiene ${formatLovelaceAsAda(treasuryFree.toString())} disponibles y el presupuesto es ${formatLovelaceAsAda(amountLov)}. Bajá el presupuesto o recargá al cliente.`,
      );
      return;
    }
    if (!trimmedName) {
      failRoot('Ingresá un nombre para la misión.');
      return;
    }
    if (!amountLov || !maxPayLov) {
      failRoot('Enter valid positive amounts for budget and maxPayment.');
      return;
    }
    if (BigInt(maxPayLov) > BigInt(amountLov)) {
      failRoot('maxPayment cannot exceed total mission amount.');
      return;
    }
    if (recipientsList.length === 0) {
      failRoot('Provide at least one recipient address.');
      return;
    }
    if (!Number.isFinite(expiryHoursNum) || expiryHoursNum <= 0) {
      failRoot('Expiry hours must be greater than 0.');
      return;
    }
    // Aligned with Zod (`schemas.ts`) and Aiken (`max_allowed_depth`): 4.
    const maxDepthCap = manifest?.operationalCaps.maxDepth ?? MAX_MISSION_DEPTH;
    if (!Number.isInteger(maxDepthNum) || maxDepthNum < 0 || maxDepthNum > maxDepthCap) {
      failRoot(`Max depth must be an integer between 0 and ${maxDepthCap}.`);
      return;
    }

    setRootSubmitting(true);
    try {
      const res = await api.createRootMission(orgId, {
        operationId: newOperationId(),
        ownerAddress: wallets?.treasury.address || undefined,
        name: trimmedName,
        amount: amountLov,
        policy: {
          maxPayment: maxPayLov,
          recipients: recipientsList,
          expiryMs: Date.now() + Math.round(expiryHoursNum * 3_600_000),
          mayDelegate: rootMayDelegate,
          maxDepth: maxDepthNum,
        },
      }, networkName);
      const op = res.operation;
      // AL-30: HTTP 200 is not a confirmed mission. Only CONFIRMED is success.
      const outcome = classifyPaymentState(op.paymentState);
      const facts = `${op.missionId ? ` · Mission ID ${op.missionId}` : ''}${op.txHash ? ` · tx ${truncateMiddle(op.txHash, 8, 6)}` : ''} · operationId ${op.operationId}`;
      setBanner({
        kind: bannerKindFor(outcome),
        text:
          outcome === 'CONFIRMED'
            ? `Misión "${trimmedName}" confirmada (CONFIRMED)${facts}`
            : outcome === 'FAILED'
              ? `La creación de "${trimmedName}" falló (${op.paymentState})${facts}${op.error?.message ? ` · ${op.error.message}` : ''}`
              : `Misión "${trimmedName}" sin confirmar (${op.paymentState})${facts}. Guardá el operationId: consultá el estado en el log de operaciones, no repitas la creación.`,
      });
      if (res.missionToken && res.mission) {
        const createdMissionId = res.mission.id;
        const createdToken = res.missionToken;
        setIssuedTokensByMission((prev) => ({ ...prev, [createdMissionId]: createdToken }));
        setIssuedTokensModal({
          title: 'TOKEN_MISSION generado para la nueva misión',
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
        setRootName('');
      } else if (outcome === 'FAILED') {
        setRootError(
          `La operación ${op.operationId} terminó en ${op.paymentState}. Revisá el motivo antes de volver a enviar.`,
        );
      }
      await refreshAll();
    } catch (err) {
      if (err instanceof ApiClientError) failRoot(`[${err.code}] ${err.message}`);
      else showError(err, 'Failed to create root mission');
    } finally {
      setRootSubmitting(false);
    }
  };

  const failPayValidation = (msg: string) => {
    setPayValidationError(msg);
    setBanner({ kind: 'error', text: msg });
  };

  const describeApiError = (err: unknown): string => {
    if (err instanceof ApiClientError) return `[${err.code}] ${err.message}`;
    if (err instanceof Error) return err.message;
    return 'Error desconocido';
  };

  const handlePay = async (e: React.FormEvent) => {
    e.preventDefault();
    // Another operation in flight: refuse. Our own double-submit is handled below
    // (AL-29/AL-30 single-order guarantees), so paySubmitting is left to that path.
    if (operationBusyRef.current && !paySubmitting) return;
    setPayValidationError(null);

    const intent = payIntent;
    if (!intent) {
      failPayValidation(payBlockMessage('NO_INTENT'));
      return;
    }
    // AL-29: the identity fixed when the form opened must still be valid. If it
    // is not, nothing is sent and the reason is shown.
    if (!payTarget.ok || payBlockReason) {
      failPayValidation(payBlockReason ?? payBlockMessage('NO_INTENT'));
      return;
    }
    // AL-30: one write per intention — a double click cannot produce a second
    // order, and neither can a re-render.
    if (paySubmitting || payLedgerRef.current.isClaimed(intent.intentId)) {
      failPayValidation(payBlockMessage('ALREADY_SUBMITTED'));
      return;
    }
    const mission = payTarget.mission;

    const amountLov = parseAmountToLovelace(payAmount, payUnit);
    const amountCheck = checkPayAmount(mission, amountLov);
    if (!amountCheck.ok) {
      const detail =
        amountCheck.code === 'AMOUNT_OVER_CAP'
          ? ` (${formatLovelaceAsAda(mission.policy.maxPayment)})`
          : amountCheck.code === 'AMOUNT_OVER_SPENDABLE'
            ? ` (${formatLovelaceAsAda(mission.spendable)})`
            : '';
      failPayValidation(`${amountCheck.message}${detail}`);
      return;
    }

    const descTrimmed = payDescription.trim();
    if (!descTrimmed) {
      failPayValidation('Payment description is required.');
      return;
    }
    const descBytes = utf8ByteLength(descTrimmed);
    if (payPublishOnChain) {
      if (descBytes > 52) {
        failPayValidation(
          `On-chain description exceeds 52 UTF-8 bytes (${descBytes} / 52 bytes). Shorten the text before sending.`,
        );
        return;
      }
    } else if (descBytes > 240) {
      failPayValidation('Description must be 240 UTF-8 bytes or fewer.');
      return;
    }

    const catTrimmed = payCategory.trim();
    const refTrimmed = payReference.trim();
    const provTrimmed = payProvider.trim();
    const invTrimmed = payInvoiceId.trim();

    if (catTrimmed && utf8ByteLength(catTrimmed) > 48) {
      failPayValidation('Category must be 48 UTF-8 bytes or fewer.');
      return;
    }
    const refLimit = payPublishOnChain ? 54 : 64;
    if (refTrimmed && utf8ByteLength(refTrimmed) > refLimit) {
      failPayValidation(`Reference must be ${refLimit} UTF-8 bytes or fewer.`);
      return;
    }
    const provLimit = payPublishOnChain ? 55 : 80;
    if (provTrimmed && utf8ByteLength(provTrimmed) > provLimit) {
      failPayValidation(`Provider must be ${provLimit} UTF-8 bytes or fewer.`);
      return;
    }
    const invLimit = payPublishOnChain ? 54 : 64;
    if (invTrimmed && utf8ByteLength(invTrimmed) > invLimit) {
      failPayValidation(`Invoice ID must be ${invLimit} UTF-8 bytes or fewer.`);
      return;
    }

    const details: OperationDetails = {
      description: descTrimmed,
      ...(catTrimmed ? { category: catTrimmed } : {}),
      ...(refTrimmed ? { reference: refTrimmed } : {}),
      ...(provTrimmed ? { provider: provTrimmed } : {}),
      ...(invTrimmed ? { invoiceId: invTrimmed } : {}),
      publishOnChain: payPublishOnChain,
      ...(payPublishOnChain ? { publicDescription: descTrimmed } : {}),
    };

    setPaySubmitting(true);
    try {
      const result = await submitPayIntent(
        { intent, target: mission, amount: amountLov!, details },
        {
          pay: (missionId, payload) => api.payFromMission(missionId, payload),
          ledger: payLedgerRef.current,
          describeError: describeApiError,
        },
      );

      if (result.status === 'blocked') {
        failPayValidation(result.message);
        return;
      }

      const settlement = result.settlement;
      setPaySettlement(settlement);
      setPendingSettlements((current) =>
        rememberPendingSettlement(sessionStorageOrUndefined(), current, settlement),
      );
      setBanner({
        kind: bannerKindFor(settlement.outcome),
        text: `${settlementHeadline(settlement)}${settlement.message ? ` · ${settlement.message}` : ''}`,
      });

      // AL-30: only CONFIRMED is success. Anything else keeps the identifier,
      // the amount, the destination and the form so the order can be
      // reconciled instead of re-issued.
      if (settlement.outcome === 'CONFIRMED') {
        clearPayFields();
        setPayModalOpen(false);
        setPayIntent(null);
        setPaySettlement(settlement);
      } else {
        setPayValidationError(settlementHeadline(settlement));
      }
    } finally {
      setPaySubmitting(false);
      await refreshAll();
    }
  };

  /** AL-30: read-only status query of the order; never repeats the write. */
  const handleCheckSettlement = async (target: PaySettlement) => {
    if (settlementChecking) return;
    setSettlementChecking(target.operationId);
    try {
      const next = await reconcilePaySettlement(target, {
        getOperation: (operationId) => api.getOperation(operationId),
        describeError: describeApiError,
      });
      setPaySettlement((prev) =>
        prev && prev.operationId === next.operationId ? next : prev,
      );
      setPendingSettlements((current) =>
        rememberPendingSettlement(sessionStorageOrUndefined(), current, next),
      );
      setBanner({
        kind: bannerKindFor(next.outcome),
        text: `${settlementHeadline(next)}${next.message ? ` · ${next.message}` : ''}`,
      });
      if (next.outcome === 'CONFIRMED') {
        clearPayFields();
        setPayModalOpen(false);
      }
    } finally {
      setSettlementChecking(null);
    }
  };

  const handleDiscardSettlement = (operationId: string) => {
    setPendingSettlements((current) =>
      forgetPendingSettlement(sessionStorageOrUndefined(), current, operationId),
    );
    setPaySettlement((prev) => (prev && prev.operationId === operationId ? null : prev));
  };

  /**
   * AL-30: a second order is only ever created by an explicit user decision and
   * always carries a brand new identifier.
   */
  const handleNewPayOrder = () => {
    setPayIntent((prev) => (prev ? restartPayIntent(prev, newOperationId()) : prev));
    setPaySettlement(null);
    setPayValidationError(null);
  };

  const renderPaySettlement = () => {
    if (!paySettlement) return null;
    const s = paySettlement;
    const canRetry = s.outcome === 'FAILED';
    return (
      <div
        className={`form-notice form-notice--${bannerKindFor(s.outcome)}`}
        role="status"
        data-testid="pay-settlement"
      >
        <strong data-testid="pay-settlement-headline">{settlementHeadline(s)}</strong>
        <ul className="settlement-facts">
          <li>
            Operation ID: <code data-testid="pay-settlement-operation">{s.operationId}</code>
          </li>
          <li>Misión: {s.missionLabel}</li>
          <li>
            Destino: <code>{truncateMiddle(s.recipient, 14, 10)}</code>
          </li>
          <li>Monto: {formatLovelaceAsAda(s.amount)}</li>
          {s.txHash && (
            <li>
              tx: <code>{truncateMiddle(s.txHash, 10, 8)}</code>
            </li>
          )}
          {s.paymentState && <li>paymentState: {s.paymentState}</li>}
          {s.message && <li>{s.message}</li>}
        </ul>
        {s.outcome !== 'CONFIRMED' && (
          <div className="settlement-actions">
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              onClick={() => void handleCheckSettlement(s)}
              disabled={settlementChecking === s.operationId}
              data-testid="pay-settlement-check"
            >
              {settlementChecking === s.operationId ? 'Consultando…' : 'Consultar estado'}
            </button>
            {canRetry && (
              <button
                type="button"
                className="btn btn-sm btn-danger"
                onClick={handleNewPayOrder}
                data-testid="pay-settlement-new-order"
              >
                Emitir otra orden (decisión explícita)
              </button>
            )}
          </div>
        )}
      </div>
    );
  };

  const openDelegateModal = (mission: MissionView) => {
    if (operationBusyRef.current) return;
    setDelegateError(null);
    setDelegateTarget(mission);
    setDelegateUnit('ada');
    setChildDrafts([makeChildDraft(mission, 0)]);
  };

  const handleDelegateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!delegateTarget || operationBusyRef.current) return;
    setDelegateError(null);

    const children: ChildRequest[] = [];
    let totalAllocated = 0n;

    for (let i = 0; i < childDrafts.length; i += 1) {
      const draft = childDrafts[i];
      const amt = parseAmountToLovelace(draft.amount, delegateUnit);
      const cap = parseAmountToLovelace(draft.maxPayment, delegateUnit);
      const hours = Number(draft.expiryHours);
      const recips = draft.recipients
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      if (!draft.name.trim()) {
        setDelegateError(`Sub-misión #${i + 1}: el nombre es obligatorio.`);
        return;
      }
      if (!amt || !cap) {
        setDelegateError(`Child #${i + 1}: Invalid amount or maxPayment.`);
        return;
      }
      if (BigInt(cap) > BigInt(delegateTarget.policy.maxPayment)) {
        setDelegateError(
          `Child #${i + 1}: maxPayment cannot exceed parent cap (${formatLovelaceAsAda(delegateTarget.policy.maxPayment)}).`,
        );
        return;
      }
      if (recips.length === 0) {
        setDelegateError(`Child #${i + 1}: At least one recipient is required.`);
        return;
      }
      const invalidRecip = recips.find((r) => !delegateTarget.policy.recipients.includes(r));
      if (invalidRecip) {
        setDelegateError(
          `Child #${i + 1}: Recipient ${truncateMiddle(invalidRecip)} is not in parent whitelist.`,
        );
        return;
      }
      if (!Number.isFinite(hours) || hours <= 0) {
        setDelegateError(`Child #${i + 1}: Invalid expiry hours.`);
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
          recipients: recips,
          expiryMs: childExpiryMs,
          mayDelegate:
            draft.mayDelegate && delegateTarget.depth + 1 < delegateTarget.policy.maxDepth,
        },
      });
    }

    if (totalAllocated > BigInt(delegateTarget.spendable)) {
      setDelegateError(
        `Total delegated (${formatLovelaceAsAda(totalAllocated.toString())}) exceeds parent spendable (${formatLovelaceAsAda(delegateTarget.spendable)}).`,
      );
      return;
    }

    if (blockedIds.has(delegateTarget.id)) {
      setDelegateError('La misión está en cierre o pendiente de conciliación.');
      return;
    }
    setDelegateSubmitting(true);
    try {
      const op = await api.delegateMission(delegateTarget.id, {
        operationId: newOperationId(),
        children,
      }, orgId, networkName);
      // AL-30: the delegation is only done when the operation is CONFIRMED.
      const outcome = classifyPaymentState(op.paymentState);
      setBanner({
        kind: bannerKindFor(outcome),
        text:
          outcome === 'CONFIRMED'
            ? `${children.length} sub-misión(es) confirmadas (CONFIRMED) · operationId ${op.operationId}`
            : outcome === 'FAILED'
              ? `La delegación falló (${op.paymentState}) · operationId ${op.operationId}${op.error?.message ? ` · ${op.error.message}` : ''}`
              : `Delegación sin confirmar (${op.paymentState}) · operationId ${op.operationId}. Consultá el estado en el log de operaciones; no repitas la delegación.`,
      });
      if (outcome === 'CONFIRMED') {
        setDelegateTarget(null);
        setDelegateError(null);
      } else {
        setDelegateError(
          outcome === 'FAILED'
            ? `La operación ${op.operationId} terminó en ${op.paymentState}. Para otra orden hace falta una decisión explícita.`
            : `La operación ${op.operationId} quedó en ${op.paymentState}: todavía no hay sub-misiones confirmadas. Revisá el log antes de reintentar.`,
        );
      }
      if (op.childMissions && op.childMissions.length > 0) {
        setIssuedTokensModal({
          title: `TOKEN_MISSION generados (${op.childMissions.length} sub-misiones)`,
          tokens: op.childMissions.map((cm) => ({
            missionId: cm.missionId,
            name: cm.name,
            token: cm.missionToken,
            mcpConfig: cm.mcpConfig,
          })),
        });
      }
      await refreshAll();
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? `[${err.code}] ${err.message}`
          : err instanceof Error
            ? err.message
            : 'Delegation failed';
      setDelegateError(msg);
      showError(err, 'Delegation failed');
    } finally {
      setDelegateSubmitting(false);
    }
  };

  const handleCopyAddress = async (addr: string, field: 'treasury' | 'sponsor') => {
    try {
      await navigator.clipboard.writeText(addr);
      setCopiedField(field);
      window.setTimeout(() => setCopiedField((prev) => (prev === field ? null : prev)), 1800);
    } catch {
      setBanner({ kind: 'info', text: `Address: ${addr}` });
    }
  };

  const handleEnsureSponsor = async () => {
    if (operationBusyRef.current) return;
    setEnsuringSponsor(true);
    try {
      await api.ensureSponsor(orgId, manifest?.network);
      setBanner({ kind: 'success', text: `Sponsor wallet ensured for ${orgId}.` });
      await refreshAll();
    } catch (err) {
      showError(err, 'Failed to ensure sponsor wallet');
    } finally {
      setEnsuringSponsor(false);
    }
  };

  const handleTopUpSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (operationBusyRef.current) return;
    const totalLov = parseNonNegativeAdaToLovelace(topupTotalAda);
    if (totalLov === null || BigInt(totalLov) <= 0n) {
      setBanner({ kind: 'error', text: 'Ingresá un monto de tADA válido mayor a 0 (hasta 6 decimales).' });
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
      }, networkName);
      // AL-30: the top-up `status` carries the same PaymentState union.
      const outcome = classifyTopUpStatus(rec.state ?? rec.status);
      const facts = `Treasury ${formatLovelaceAsAda(rec.treasuryLovelace)}, Sponsor ${formatLovelaceAsAda(rec.sponsorLovelace)}${rec.txHash ? ` · tx ${truncateMiddle(rec.txHash, 8, 6)}` : ''} · topupId ${rec.topupId}`;
      setBanner({
        kind: bannerKindFor(outcome),
        text:
          outcome === 'CONFIRMED'
            ? `Recarga confirmada (CONFIRMED) · ${facts}`
            : outcome === 'FAILED'
              ? `La recarga falló (${rec.state ?? rec.status}) · ${facts}`
              : `Recarga sin confirmar (${rec.state ?? rec.status}) · ${facts}. Consultá el estado antes de volver a recargar.`,
      });
      if (outcome === 'CONFIRMED') {
        setTopupModalOpen(false);
      }
      await refreshAll();
    } catch (err) {
      showError(err, 'La recarga falló');
    } finally {
      setTopupSubmitting(false);
    }
  };

  const handleRotateMissionToken = async (mission: MissionView) => {
    if (operationBusyRef.current) return;
    setTokenBusyId(mission.id);
    try {
      const res = await api.rotateMissionToken(mission.id);
      setIssuedTokensByMission((prev) => ({ ...prev, [res.missionId]: res.missionToken }));
      setIssuedTokensModal({
        title: `Nuevo TOKEN_MISSION — ${mission.name || truncateMiddle(mission.id, 8, 6)}`,
        tokens: [
          {
            missionId: res.missionId,
            name: mission.name ?? res.name,
            token: res.missionToken,
            mcpConfig: res.mcpConfig,
          },
        ],
      });
      setBanner({
        kind: 'success',
        text: `TOKEN_MISSION emitido para ${mission.name || truncateMiddle(mission.id, 8, 6)}. El anterior quedó revocado.`,
      });
    } catch (err) {
      showError(err, 'No se pudo emitir el TOKEN_MISSION');
    } finally {
      setTokenBusyId(null);
    }
  };

  const handleCloseMission = async (mission: MissionView, mode: CloseMode = 'sponsored') => {
    if (operationBusyRef.current) return;
    const existingCascade = activeCascadeByMissionId.get(mission.id);
    if (existingCascade) {
      setBanner({
        kind: 'info',
        text: `Ya hay un cierre en curso para esta rama (${existingCascade.completedNodes}/${existingCascade.totalNodes}, ${existingCascade.phase ?? 'RUNNING'}). Consultá su progreso abajo sin volver a enviar.`,
      });
      await refreshAll();
      return;
    }

    const missionLabelText = mission.name || truncateMiddle(mission.id, 8, 6);
    // ADR-003 §2.2 (AL-10): closing a mission automatically cascades to all pending
    // descendants in its branch, from leaves up to this mission (one tx per node).
    const pendingDescendants: MissionView[] = [];
    const queue: string[] = [mission.id];
    const seen = new Set<string>([mission.id]);
    while (queue.length > 0) {
      const parentId = queue.shift()!;
      for (const m of missions) {
        if (m.parentId === parentId && !seen.has(m.id)) {
          seen.add(m.id);
          if (m.status !== 'CLOSED') pendingDescendants.push(m);
          queue.push(m.id);
        }
      }
    }
    const childWarning =
      pendingDescendants.length > 0
        ? `Esta misión tiene ${pendingDescendants.length} submisión(es) pendiente(s) en su rama. Al cerrarla, el servicio cerrará automáticamente toda la rama de abajo hacia arriba (una transacción por nodo) y devolverá cada remanente a la Treasury del cliente.\n\n`
        : '';
    const confirmText = `${childWarning}¿Cerrar "${missionLabelText}" (${mode})? El remanente vuelve a la Treasury del cliente (owner_return_address).`;
    if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
      let confirmed = false;
      try {
        confirmed = window.confirm(confirmText) === true;
      } catch {
        confirmed = true; // environment without dialogs: do not block the action
      }
      if (!confirmed) return;
    }

    // AL-10 / Plan §4: persist non-secret UUID before POST so a lost response reuses the same intent.
    const existingIntentId = loadPendingCloseIntentId(networkName, orgId, mission.id);
    const operationId = existingIntentId ?? newOperationId();
    savePendingCloseIntentId(networkName, orgId, mission.id, operationId);
    const clearLocalIntent = () =>
      setPendingLocalCloses((prev) => {
        if (!(mission.id in prev)) return prev;
        const next = { ...prev };
        delete next[mission.id];
        return next;
      });
    setPendingLocalCloses((prev) => ({
      ...prev,
      [mission.id]: {
        operationId,
        targetMissionId: mission.id,
        totalNodes: pendingDescendants.length + 1,
      },
    }));

    setClosingId(mission.id);
    try {
      const op = await api.closeMission(mission.id, {
        operationId,
        mode,
        async: true,
      });
      // AL-30 / AL-10: a close is only done when CONFIRMED across the whole branch.
      const outcome = classifyPaymentState(op.paymentState);
      if (outcome === 'CONFIRMED' || outcome === 'FAILED') {
        clearPendingCloseIntentId(networkName, orgId, mission.id);
      }
      const label = mission.name || truncateMiddle(mission.id, 8, 6);
      const cascade = op.result?.cascade;
      const cascadeText =
        cascade && cascade.totalNodes > 1
          ? ` (${cascade.completedNodes}/${cascade.totalNodes} nodos cerrados${cascade.pendingNodes > 0 ? `, ${cascade.pendingNodes} pendiente(s)` : ''})`
          : '';
      setBanner({
        kind: bannerKindFor(outcome),
        text:
          outcome === 'CONFIRMED'
            ? `Cierre (${mode}) confirmado para ${label}${cascadeText} · operationId ${op.operationId}`
            : outcome === 'FAILED'
              ? `El cierre (${mode}) de ${label} falló (${op.paymentState})${cascadeText} · operationId ${op.operationId}${op.error?.message ? ` · ${op.error.message}` : ''}`
              : `Cierre (${mode}) de ${label} en curso (${cascade?.phase ?? op.paymentState})${cascadeText} · operationId ${op.operationId}. Continúa en segundo plano en el servidor; podés recargar o cerrar esta pestaña.`,
      });
      await refreshAll();
      clearLocalIntent();
    } catch (err) {
      // If the HTTP response was lost, try read-only lookup by UUID before surfacing the error.
      try {
        const recovered = await api.getOperation(operationId);
        if (recovered) {
          const outcome = classifyPaymentState(recovered.paymentState);
          if (outcome === 'CONFIRMED' || outcome === 'FAILED') {
            clearPendingCloseIntentId(networkName, orgId, mission.id);
          }
          setBanner({
            kind: bannerKindFor(outcome),
            text: `Operación ${operationId} recuperada (${recovered.result?.cascade?.phase ?? recovered.paymentState}).`,
          });
          await refreshAll();
          clearLocalIntent();
          return;
        }
      } catch {
        // Keep stored operationId so a manual retry reuses the same intent.
      }
      if (err instanceof ApiClientError) {
        clearLocalIntent();
      }
      showError(err, `Failed to close mission (${mode})`);
    } finally {
      setClosingId(null);
    }
  };

  const handleCheckOperationById = async (operationId: string, targetMissionId?: MissionId) => {
    setCascadeCheckingId(operationId);
    try {
      const op = await api.getOperation(operationId);
      if ((op.paymentState === 'CONFIRMED' || op.paymentState === 'FAILED' || op.paymentState === 'REJECTED') && targetMissionId) {
        clearPendingCloseIntentId(networkName, orgId, targetMissionId);
        setPendingLocalCloses(prev => {
          if (prev[targetMissionId]?.operationId !== operationId) return prev;
          const next = { ...prev };
          delete next[targetMissionId];
          return next;
        });
      }
      setBanner({
        kind: bannerKindFor(classifyPaymentState(op.paymentState)),
        text: `${op.result?.message ?? `Operación ${operationId}: ${op.paymentState}`} · operationId ${op.operationId}`,
      });
      await refreshAll();
    } catch (err) {
      showError(err, 'No se pudo consultar el estado de la operación');
    } finally {
      setCascadeCheckingId(null);
    }
  };

  const handleCheckCascade = async (cascade: CascadeProgress) => {
    if (!cascade.cascadeId) {
      await refreshAll();
      return;
    }
    await handleCheckOperationById(cascade.cascadeId, cascade.targetMissionId);
  };

  const renderActiveCloseCascades = () => {
    if (activeCascades.length === 0 && cascadesFetchStatus !== 'error') return null;
    return (
      <>
        {cascadesFetchStatus === 'error' && (
          <div className="form-notice form-notice--error" role="status" data-testid="cascades-fetch-error">
            No se pudo consultar `/api/close-cascades` en el servidor. Se protegen operaciones
            inciertas y en curso conocidas hasta recuperar la lectura.
          </div>
        )}
        {activeCascades.length > 0 && (
          <div className="panel" data-testid="active-close-cascades">
            <div className="panel-header">
              <h2>Cierres en cascada en curso</h2>
              <span className="count-pill">{activeCascades.length}</span>
            </div>
            <p className="muted-note">
              El servidor procesa y concilia la cascada automáticamente en segundo plano. Podés
              cerrar o recargar esta pestaña sin perder el progreso ni duplicar transacciones.
            </p>
            <ul className="recipient-list">
              {activeCascades.map((c) => {
                const targetMission = missions.find((m) => m.id === c.targetMissionId);
                const targetName =
                  targetMission?.name || truncateMiddle(c.targetMissionId, 8, 6);
                const cid = c.cascadeId ?? c.targetMissionId;
                return (
                  <li key={cid} data-testid={`active-cascade-${cid}`}>
                    <div style={{ width: '100%' }}>
                      <div className="mission-card__top">
                        <div>
                          <strong>{targetName}</strong> ·{' '}
                          <code>{truncateMiddle(cid, 10, 6)}</code>
                        </div>
                        <span className={`status-badge status-badge--${(c.phase ?? 'WAITING').toLowerCase()}`}>
                          {c.completedNodes}/{c.totalNodes} · {c.phase ?? 'WAITING'}
                        </span>
                      </div>
                      {(c.blockingMissionId || c.lastReason || c.nextCheckAt) && (
                        <div className="muted-note" style={{ marginTop: 4 }}>
                          {c.blockingMissionId && (
                            <span>
                              Bloqueado en <code>{truncateMiddle(c.blockingMissionId, 8, 6)}</code>
                              {c.blockingTxHash ? (
                                <>
                                  {' '}
                                  (tx <code>{truncateMiddle(c.blockingTxHash, 8, 6)}</code>)
                                </>
                              ) : null}
                              {' · '}
                            </span>
                          )}
                          {c.lastReason && <span>{c.lastReason}</span>}
                          {c.nextCheckAt && (
                            <span>
                              {' '}
                              · Próximo control: {new Date(c.nextCheckAt).toLocaleTimeString()}
                            </span>
                          )}
                        </div>
                      )}
                      <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {c.nodes.map((n) => (
                          <span
                            key={n.missionId}
                            className="addr-chip"
                            title={n.lastReason ?? n.reason ?? n.missionId}
                          >
                            {truncateMiddle(n.missionId, 6, 4)}: {n.phase ?? n.status}
                            {n.txHash ? ` (${truncateMiddle(n.txHash, 6, 4)})` : ''}
                          </span>
                        ))}
                      </div>
                      {c.cascadeId && (
                        <div style={{ marginTop: 8 }}>
                          <button
                            type="button"
                            className="btn btn-sm btn-secondary"
                            disabled={cascadeCheckingId === c.cascadeId}
                            onClick={() => void handleCheckCascade(c)}
                            data-testid={`cascade-check-${c.cascadeId}`}
                          >
                            {cascadeCheckingId === c.cascadeId ? 'Consultando…' : 'Consultar estado'}
                          </button>
                        </div>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </>
    );
  };

  const renderReviewOperations = () => {
    if (reviewOperations.length === 0) return null;
    return (
      <div className="panel" data-testid="review-operations">
        <div className="panel-header">
          <h2>Operaciones inciertas / pendientes de revisión</h2>
          <span className="count-pill">{reviewOperations.length}</span>
        </div>
        <p className="muted-note">
          Estas operaciones no pertenecen a una cascada activa en curso, pero tienen actividad
          pendiente o txHash sin confirmar. Consultá su estado antes de operar sobre la misma misión.
          {historicalUnsubmittedCount > 0
            ? ` (${historicalUnsubmittedCount} intento(s) histórico(s) sin envío se conservan solo en el historial.)`
            : ''}
        </p>
        <ul className="recipient-list">
          {reviewOperations.map((op) => {
            const targetMission = op.missionId
              ? missions.find((m) => m.id === op.missionId)
              : undefined;
            const targetName =
              targetMission?.name ||
              (op.missionId ? truncateMiddle(op.missionId, 8, 6) : 'Org operation');
            return (
              <li key={op.operationId} data-testid={`review-op-${op.operationId}`}>
                <div style={{ width: '100%' }}>
                  <div className="mission-card__top">
                    <div>
                      <strong>
                        {op.kind} · {targetName}
                      </strong>{' '}
                      · <code>{truncateMiddle(op.operationId, 10, 6)}</code>
                    </div>
                    <span className="status-badge status-badge--unknown">{op.paymentState}</span>
                  </div>
                  {(op.txHash || op.result?.reconciliation?.reason || op.result?.message) && (
                    <div className="muted-note" style={{ marginTop: 4 }}>
                      {op.txHash && (
                        <span>
                          tx <code>{truncateMiddle(op.txHash, 8, 6)}</code> ·{' '}
                        </span>
                      )}
                      <span>{op.result?.reconciliation?.reason ?? op.result?.message}</span>
                    </div>
                  )}
                  <div style={{ marginTop: 8 }}>
                    <button
                      type="button"
                      className="btn btn-sm btn-secondary"
                      disabled={cascadeCheckingId === op.operationId}
                      onClick={() => void handleCheckOperationById(op.operationId, op.missionId)}
                      data-testid={`review-check-${op.operationId}`}
                    >
                      {cascadeCheckingId === op.operationId ? 'Consultando…' : 'Consultar estado'}
                    </button>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    );
  };

  // AL-29: opening the form fixes organization + mission id + recipient.
  const selectMissionForPay = (mission: MissionView) => {
    if (operationBusyRef.current) return;
    openPayFormFor(mission, { modal: true });
  };

  /**
   * AL-30: orders without a CONFIRMED outcome stay visible until the user
   * reconciles or discards them, and survive a screen refresh.
   */
  const renderPendingSettlements = () => {
    const rows = pendingSettlements.filter((s) => s.orgId === orgId);
    if (rows.length === 0) return null;
    return (
      <div className="panel" data-testid="pending-settlements">
        <div className="panel-header">
          <h2>Órdenes sin conciliar</h2>
          <span className="count-pill">{rows.length}</span>
        </div>
        <p className="muted-note">
          Estas órdenes no terminaron en <code>CONFIRMED</code>. Consultá su estado: la consulta
          es de lectura y no vuelve a enviar el pago.
        </p>
        <ul className="recipient-list">
          {rows.map((s) => (
            <li key={s.operationId} data-testid={`pending-settlement-${s.operationId}`}>
              <span>
                <strong>{settlementHeadline(s)}</strong>
                <br />
                <code>{s.operationId}</code> · {s.missionLabel} ·{' '}
                {formatLovelaceAsAda(s.amount)} → <code>{truncateMiddle(s.recipient, 12, 8)}</code>
              </span>
              <span className="settlement-actions">
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  onClick={() => void handleCheckSettlement(s)}
                  disabled={settlementChecking === s.operationId}
                  data-testid={`pending-check-${s.operationId}`}
                >
                  {settlementChecking === s.operationId ? 'Consultando…' : 'Consultar estado'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  onClick={() => handleDiscardSettlement(s.operationId)}
                  data-testid={`pending-discard-${s.operationId}`}
                >
                  Descartar referencia
                </button>
              </span>
            </li>
          ))}
        </ul>
      </div>
    );
  };

  const renderPaymentDetailsSection = () => {
    const descBytes = utf8ByteLength(payDescription.trim());
    const descTooLongOnChain = payPublishOnChain && descBytes > 52;

    return (
      <div className="payment-details-box">
        <div className="payment-details-box__header">
          <span className="payment-details-box__title">Payment Details</span>
          <button
            type="button"
            className="btn-link"
            onClick={() => setPayOptionalExpanded((prev) => !prev)}
          >
            {payOptionalExpanded ? 'Hide optional fields' : '+ Optional fields'}
          </button>
        </div>

        <label className="field">
          <span>
            Description{' '}
            {payPublishOnChain ? (
              <small
                className={`byte-counter ${descTooLongOnChain ? 'byte-counter--error' : ''}`}
              >
                {descBytes} / 52 bytes
              </small>
            ) : (
              <small className="field-hint">Required · private by default</small>
            )}
          </span>
          <input
            type="text"
            value={payDescription}
            aria-label="Description"
            onChange={(e) => setPayDescription(e.target.value)}
            placeholder={
              payPublishOnChain ? 'e.g. Satellite imagery' : 'e.g. Satellite imagery analysis'
            }
            required
          />
        </label>

        {payOptionalExpanded && (
          <div className="field-row">
            <label className="field">
              <span>Category</span>
              <input
                type="text"
                value={payCategory}
                onChange={(e) => setPayCategory(e.target.value)}
                placeholder="Data Processing"
              />
            </label>
            <label className="field">
              <span>Reference</span>
              <input
                type="text"
                value={payReference}
                onChange={(e) => setPayReference(e.target.value)}
                placeholder="TASK-0042"
              />
            </label>
            <label className="field">
              <span>Provider</span>
              <input
                type="text"
                value={payProvider}
                onChange={(e) => setPayProvider(e.target.value)}
                placeholder="Satellite API"
              />
            </label>
            <label className="field">
              <span>Invoice ID</span>
              <input
                type="text"
                value={payInvoiceId}
                onChange={(e) => setPayInvoiceId(e.target.value)}
                placeholder="INV-2026-001"
              />
            </label>
          </div>
        )}

        <label className="checkbox-field">
          <input
            type="checkbox"
            checked={payPublishOnChain}
            onChange={(e) => setPayPublishOnChain(e.target.checked)}
          />
          <span>Publish details on-chain (CIP-20)</span>
        </label>

        {payValidationError && (
          <div className="pay-error-box" role="alert" data-testid="pay-validation-error">
            {payValidationError}
          </div>
        )}
      </div>
    );
  };

  const renderTreeNode = (node: MissionTreeNode, ancestorClosing = false): React.ReactNode => {
    const m = node.mission;
    const nodeCascade = activeCascadeByMissionId.get(m.id);
    const nodeProgress = nodeCascade?.nodes.find((n) => n.missionId === m.id);
    const isClosingCascade = Boolean(nodeCascade);
    const isSelfClosing = isClosingCascade || closingId === m.id;
    const isBranchClosing = isSelfClosing || ancestorClosing;
    const isClosing = isBranchClosing && m.status !== 'CLOSED';
    const hasUncertainSpend = uncertainMissionIds.has(m.id);
    const isActive = m.status === 'ACTIVE' && !isClosing && !hasUncertainSpend;
    const canDelegate = isActive && m.policy.mayDelegate && m.depth < m.policy.maxDepth;
    const canClose = m.status !== 'CLOSED' && !isClosing && !hasUncertainSpend;
    const depthLabel = m.depth === 0 ? 'Root' : m.depth === 1 ? 'Child' : `Depth ${m.depth}`;

    return (
      <div key={m.id} className="tree-branch">
        <div
          className={`mission-card ${payIntent?.missionId === m.id ? 'mission-card--selected' : ''} ${isClosing ? 'mission-card--closing' : ''}`}
          style={{ cursor: isActive && !operationBusy ? 'pointer' : 'default' }}
          onClick={() => {
            if (!isActive || operationBusy) return;
            openPayFormFor(m);
          }}
        >
          {isClosing && (
            <div
              className="mission-card__closing-overlay"
              aria-label="Closing mission"
              data-testid={`mission-closing-overlay-${m.id}`}
            >
              <div className="mission-card__spinner" aria-hidden="true" />
            </div>
          )}

          <div className="mission-card__top">
            <div className="mission-card__identity">
              <span className="depth-pill">{depthLabel}</span>
              <strong className="agent-name">
                {m.name || m.agentId || truncateMiddle(m.id, 8, 6)}
              </strong>
              <code className="mono-dim" title={m.id}>
                {truncateMiddle(m.id, 8, 6)}
              </code>
            </div>
            <span className={`status-badge status-badge--${m.status.toLowerCase()}`}>
              {m.status}
            </span>
          </div>

          {nodeCascade && (
            <div className="muted-note" style={{ marginBottom: 6 }} data-testid={`mission-cascade-badge-${m.id}`}>
              Cierre en curso ({nodeCascade.completedNodes}/{nodeCascade.totalNodes} ·{' '}
              {nodeProgress?.phase ?? nodeCascade.phase ?? 'RUNNING'})
              {nodeProgress?.lastReason ? ` · ${nodeProgress.lastReason}` : ''}
            </div>
          )}
          {!nodeCascade && hasUncertainSpend && (
            <div className="muted-note" style={{ marginBottom: 6 }} data-testid={`mission-review-badge-${m.id}`}>
              Operación incierta pendiente de revisión (acciones protegidas hasta conciliar).
            </div>
          )}

          <div className="mission-card__metrics">
            <div>
              <span className="metric-label">Spendable</span>
              <span className="metric-value" title={formatLovelaceExact(m.spendable)}>
                {formatLovelaceAsAda(m.spendable)}
              </span>
            </div>
            <div>
              <span className="metric-label">Reserved</span>
              <span className="metric-value" title={formatLovelaceExact(m.reserved)}>
                {formatLovelaceAsAda(m.reserved)}
              </span>
            </div>
            <div>
              <span className="metric-label">Min-UTxO</span>
              <span className="metric-value" title={formatLovelaceExact(m.minContinuation)}>
                {formatLovelaceAsAda(m.minContinuation)}
              </span>
            </div>
            <div>
              <span className="metric-label">Per-Tx Cap</span>
              <span className="metric-value">{formatLovelaceAsAda(m.policy.maxPayment)}</span>
            </div>
            <div>
              <span className="metric-label">Depth / Expiry</span>
              <span className="metric-value">
                {m.depth}/{m.policy.maxDepth} · {formatExpiry(m.policy.expiryMs)}
              </span>
            </div>
          </div>

          <div className="mission-card__whitelist">
            <span className="metric-label">Whitelist ({m.policy.recipients.length}):</span>
            <div className="whitelist-chips">
              {m.policy.recipients.map((addr) => (
                <code key={addr} className="addr-chip" title={addr}>
                  {truncateMiddle(addr, 12, 8)}
                </code>
              ))}
            </div>
          </div>

          <div className="mission-card__actions" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={!isActive || operationBusy}
              title={busyTitle}
              onClick={() => selectMissionForPay(m)}
            >
              Pay
            </button>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={!canDelegate || operationBusy}
              onClick={() => openDelegateModal(m)}
              title={
                operationBusy
                  ? BUSY_HINT
                  : isClosing
                  ? 'Cierre en cascada en curso'
                  : !m.policy.mayDelegate
                    ? 'Delegation disabled by policy'
                    : m.depth >= m.policy.maxDepth
                      ? 'Max depth reached'
                      : 'Delegate sub-missions'
              }
            >
              Delegate
            </button>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={!isActive || operationBusy}
              onClick={() => void handleRotateMissionToken(m)}
              title={busyTitle ?? 'Emitir o rotar TOKEN_MISSION para esta misión'}
            >
              {tokenBusyId === m.id ? 'Generando…' : 'Token'}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-danger"
              disabled={!canClose || operationBusy}
              title={busyTitle}
              onClick={() => void handleCloseMission(m, 'sponsored')}
            >
              {isClosing ? 'Closing…' : 'Close'}
            </button>
          </div>
        </div>

        {node.children.length > 0 && (
          <div className="tree-children">
            {node.children.map((child) => renderTreeNode(child, isBranchClosing))}
          </div>
        )}
      </div>
    );
  };

  const showingClientGate = unlockedOrgId === null && !debugMode;
  const activeOrg = orgs.find((o) => o.orgId === orgId);
  const visibleGateOrgs = useMemo(() => {
    const active = orgs.filter((o) => o.status === 'ACTIVE');
    return active.length > 0 ? active : orgs;
  }, [orgs]);

  const toggleDebugMode = () => {
    if (debugMode) {
      setDebugMode(false);
      setView('client');
      return;
    }
    setDebugMode(true);
    if (unlockedOrgId === null) {
      setUnlockedOrgId(orgId || visibleGateOrgs[0]?.orgId || 'debug');
    }
  };

  const handleClientPasswordSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingClient) return;
    if (gatePassword !== '1234') {
      setGateError('Incorrect password.');
      return;
    }
    setGateError(null);
    setGatePassword('');
    const chosenId = pendingClient.orgId;
    setPendingClient(null);
    orgPickedRef.current = true;
    setOrgId(chosenId);
    setUnlockedOrgId(chosenId);
    setView('client');
  };

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar__brand">
          <div className="brand-mark">AL</div>
          <div>
            <h1>Agent-Leash</h1>
            <p className="subtitle">On-Chain Mission Vault &amp; Hierarchical Spending Leash</p>
          </div>
        </div>

        <div className="topbar__controls">
          <span className={`network-badge network-badge--${networkName}`}>
            {networkName.toUpperCase()}
          </span>

          <div className={`health-pill ${apiOnline ? 'health-pill--ok' : 'health-pill--err'}`}>
            <span className="health-dot" />
            <span>{apiOnline ? 'API Online' : 'API Offline'}</span>
          </div>

          {!showingClientGate && !debugMode && (
            <>
              <span className="count-pill">{activeOrg?.name || orgId}</span>
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                disabled={operationBusy}
                onClick={() => {
                  setPendingClient(null);
                  setGatePassword('');
                  setGateError(null);
                  setUnlockedOrgId(null);
                }}
              >
                Switch Client
              </button>
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={() => void refreshAll()}
                disabled={loading}
              >
                {loading ? 'Syncing…' : 'Refresh'}
              </button>
            </>
          )}

          {debugMode && (
            <>
              <label className="org-select-wrap">
                <span className="org-select-label">Cliente</span>
                <select
                  className="org-select"
                  value={orgId}
                  onChange={(e) => setOrgId(e.target.value)}
                  disabled={operationBusy}
                  title={busyTitle}
                  aria-label="Client selector"
                >
                  {orgId && !orgs.some((o) => o.orgId === orgId) && <option value={orgId}>{orgId}</option>}
                  {orgs.map((o) => (
                    <option key={o.orgId} value={o.orgId}>
                      {o.name ? `${o.name} (${o.orgId})` : o.orgId}
                    </option>
                  ))}
                </select>
              </label>

              <label className="poll-toggle">
                <input
                  type="checkbox"
                  checked={autoRefresh}
                  onChange={(e) => setAutoRefresh(e.target.checked)}
                />
                Auto-sync
              </label>

              <button
                type="button"
                className="btn btn-sm btn-secondary"
                onClick={() => void refreshAll()}
                disabled={loading}
              >
                {loading ? 'Syncing…' : 'Refresh'}
              </button>
            </>
          )}

          <button
            type="button"
            className={`debug-icon-btn ${debugMode ? 'debug-icon-btn--active' : ''}`}
            data-testid="debug-mode-toggle"
            aria-label={debugMode ? 'Hide debug tabs' : 'Enable debug mode'}
            aria-pressed={debugMode}
            title={debugMode ? 'Exit Debug Mode' : 'Debug / Operator Mode'}
            onClick={toggleDebugMode}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m8 2 1.88 1.88" />
              <path d="M14.12 3.88 16 2" />
              <path d="M9 7.13v-1a3.003 3.003 0 1 1 6 0v1" />
              <path d="M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6" />
              <path d="M12 20v-9" />
              <path d="M6.53 9C4.6 8.8 3 7.1 3 5" />
              <path d="M6 13H2" />
              <path d="M3 21c0-2.1 1.7-3.9 3.8-4" />
              <path d="M20.97 5c0 2.1-1.6 3.8-3.5 4" />
              <path d="M22 13h-4" />
              <path d="M17.2 17c2.1.1 3.8 1.9 3.8 4" />
            </svg>
          </button>
        </div>
        {debugMode && hasSessionToken() && <button type="button" onClick={() => {
          setSessionToken('');
          window.location.reload();
        }}>Salir</button>}
      </header>

      {banner && (
        <div className={`banner banner--${banner.kind}`}>
          <span>{banner.text}</span>
          <button type="button" className="banner-close" onClick={() => setBanner(null)}>
            ×
          </button>
        </div>
      )}

      {debugMode && (
        <nav className="view-tabs" aria-label="Vistas">
          {(
            [
              ['client', 'Client Portal'],
              ['ops', 'Operación'],
              ['owners', 'Clients'],
              ['providers', 'Vendors'],
              ['debug', 'Debug · Client Wallets'],
              ['house', 'Agent-Leash Wallets'],
            ] as Array<[View, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`log-tab ${view === key ? 'log-tab--active' : ''}`}
              disabled={operationBusy && view !== key}
              title={busyTitle}
              onClick={() => setView(key)}
            >
              {label}
            </button>
          ))}
        </nav>
      )}

      {needsToken && (
        <section className="panel access-gate" aria-label="Acceso">
          <h2>Acceso a la API</h2>
          <p>Ingresá la credencial de operador de esta instalación. Solo se conserva en memoria hasta recargar o salir.</p>
          <form onSubmit={event => {
            event.preventDefault();
            const field = event.currentTarget.elements.namedItem('credential') as HTMLInputElement;
            setSessionToken(field.value);
            field.value = '';
            void refreshAll();
          }}>
            <label>Credencial de operador <input name="credential" type="password" required autoComplete="off" /></label>
            <button type="submit" disabled={loading}>Ingresar</button>
          </form>
        </section>
      )}

      {!needsToken && showingClientGate && (
        <section className="cp-gate" data-testid="client-gate" aria-label="Select Client">
          <div className="cp-gate__head">
            <span className="cp-eyebrow">Cardano {networkName.toUpperCase()} · Client Access</span>
            <h2 className="cp-gate__title">
              {pendingClient ? `Sign in to ${pendingClient.name || pendingClient.orgId}` : 'Select Client'}
            </h2>
            <p className="cp-gate__sub">
              {pendingClient
                ? 'Enter your access password to open your Client Portal.'
                : 'Choose your organization to manage missions, wallets, and movements.'}
            </p>
          </div>

          {!pendingClient ? (
            visibleGateOrgs.length === 0 ? (
              <div className="cp-empty">
                <h3>{loading ? 'Loading clients…' : 'No clients available'}</h3>
                <p>Wait a moment or open Debug mode to create an organization.</p>
              </div>
            ) : (
              <div className="cp-gate-grid" data-testid="client-gate-list">
                {visibleGateOrgs.map((o) => (
                  <button
                    key={o.orgId}
                    type="button"
                    className="cp-gate-card"
                    data-testid={`client-gate-card-${o.orgId}`}
                    onClick={() => {
                      setPendingClient(o);
                      setGatePassword('');
                      setGateError(null);
                    }}
                  >
                    <div>
                      <div className="cp-gate-card__name">{o.name || o.orgId}</div>
                      <div className="cp-gate-card__id">{o.orgId}</div>
                    </div>
                    <div className="cp-gate-card__foot">
                      <span>Sign in</span>
                      <span aria-hidden="true">→</span>
                    </div>
                  </button>
                ))}
              </div>
            )
          ) : (
            <form
              className="cp-card cp-form cp-gate-auth"
              data-testid="client-gate-password-form"
              onSubmit={handleClientPasswordSubmit}
            >
              <label className="cp-field">
                <span className="cp-field__label">Password</span>
                <input
                  className="cp-input"
                  type="password"
                  value={gatePassword}
                  onChange={(e) => {
                    setGatePassword(e.target.value);
                    if (gateError) setGateError(null);
                  }}
                  placeholder="Enter password"
                  aria-label="Password"
                  autoFocus
                  required
                />
              </label>

              {gateError && (
                <div className="cp-error-box" role="alert" data-testid="client-gate-error">
                  {gateError}
                </div>
              )}

              <div className="cp-modal__footer" style={{ justifyContent: 'space-between' }}>
                <button
                  type="button"
                  className="cp-btn cp-btn--subtle"
                  onClick={() => {
                    setPendingClient(null);
                    setGatePassword('');
                    setGateError(null);
                  }}
                >
                  ← Back
                </button>
                <button type="submit" className="cp-btn cp-btn--primary">
                  Sign In
                </button>
              </div>
            </form>
          )}
        </section>
      )}

      {!needsToken && !showingClientGate && (view === 'client' || !debugMode) && (
        <ClientPortalView
          blockedIds={blockedIds}
          orgId={orgId}
          orgName={orgs.find((o) => o.orgId === orgId)?.name}
          network={manifest?.network ?? wallets?.network ?? health?.network}
          apiOnline={apiOnline}
          manifest={manifest}
          wallets={wallets}
          missions={missions}
          exposureView={exposureView}
          operations={operations}
          topups={topups}
          fees={fees}
          vendors={vendors}
          distributor={distributor}
          onRefresh={refreshAll}
          onError={showError}
          onBanner={setBanner}
          onCloseMission={(m) => void handleCloseMission(m, 'sponsored')}
          closingId={closingId}
          onEnsureSponsor={handleEnsureSponsor}
          ensuringSponsor={ensuringSponsor}
          issuedTokensByMission={issuedTokensByMission}
          onStoreMissionToken={(missionId, token) =>
            setIssuedTokensByMission((prev) => ({ ...prev, [missionId]: token }))
          }
          issuedClientTokensByOrg={issuedClientTokensByOrg}
          onStoreClientToken={(targetOrgId, token) =>
            setIssuedClientTokensByOrg((prev) => ({ ...prev, [targetOrgId]: token }))
          }
          operationBusy={operationBusy}
          canTopUp={debugMode}
          onBusyChange={setPortalBusy}
        />
      )}

      {!needsToken && !showingClientGate && debugMode && view === 'owners' && (
        <OwnersView
          onOpenDebug={(id) => {
            setOrgId(id);
            setView('debug');
          }}
          onOrgsChanged={() => void refreshOrgs()}
          onClientTokenIssued={(targetOrgId, token) =>
            setIssuedClientTokensByOrg((prev) => ({ ...prev, [targetOrgId]: token }))
          }
          onError={showError}
          onSuccess={showSuccess}
        />
      )}

      {!needsToken && !showingClientGate && debugMode && view === 'providers' && (
        <ProvidersView
          onError={showError}
          onSuccess={showSuccess}
          onVendorsChanged={() => void refreshVendors()}
        />
      )}

      {!needsToken && !showingClientGate && debugMode && view === 'debug' && (
        <RealWalletsInventory
          selectedOrgId={orgId}
          onSelectOrg={(id) => setOrgId(id)}
          onError={showError}
        />
      )}

      {!needsToken && !showingClientGate && debugMode && view === 'debug' && orgId && (
        <DebugWalletsView orgId={orgId} onError={showError} onSuccess={showSuccess} />
      )}

      {!needsToken && !showingClientGate && debugMode && view === 'house' && (
        <AgentLeashWalletsView
          network={manifest?.network ?? wallets?.network ?? health?.network}
          distributor={distributor}
          onError={showError}
        />
      )}

      {!needsToken && !showingClientGate && debugMode && view === 'ops' && (
      <>
      {/* Client Wallets (Live On-Chain UTxOs) */}
      <section className="wallets-section" aria-label="Client Wallets">
        <div className="wallets-section__header">
          <div className="wallets-section__title">
            <h2>Client Wallets (Live On-Chain UTxOs)</h2>
            <span className="count-pill">{orgId}</span>
            {wallets?.observedAt && (
              <span className="muted-note">
                Observed {new Date(wallets.observedAt).toLocaleTimeString()}
              </span>
            )}
          </div>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            disabled={operationBusy}
            title={busyTitle}
            onClick={() => setTopupModalOpen(true)}
          >
            Recargar cliente
          </button>
        </div>

        {(() => {
          const confirmedTopups = topups.filter((t) => (t.state ?? t.status) === 'CONFIRMED');
          const topupTotal = confirmedTopups.reduce(
            (acc, t) =>
              acc +
              BigInt(t.amount ?? (BigInt(t.treasuryLovelace ?? '0') + BigInt(t.sponsorLovelace ?? '0')).toString()),
            0n,
          );
          const byMission = exposureView.byMission.filter((m) => BigInt(m.reserved) > 0n);
          return (
            <div className="client-summary" aria-label="Vista del cliente">
              <div className="client-summary__item">
                <span className="metric-label">ADA disponibles (Treasury)</span>
                <span className="metric-value">
                  {wallets?.treasury ? formatLovelaceAsAda(wallets.treasury.freeLovelace) : '—'}
                </span>
              </div>
              <div className="client-summary__item">
                <span className="metric-label">Asignado a misiones</span>
                <span className="metric-value">
                  {formatLovelaceAsAda(exposureView.reserved.lovelace)}
                </span>
                {byMission.length > 0 && (
                  <ul className="client-summary__agents">
                    {byMission.map((m) => (
                      <li key={m.missionId}>
                        <span>{m.name || truncateMiddle(m.missionId, 6, 4)}</span>
                        <span>{formatLovelaceAsAda(m.reserved)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="client-summary__item">
                <span className="metric-label">Comisiones de red pagadas</span>
                <span className="metric-value">
                  {formatLovelaceAsAda(wallets?.sponsor?.totalFeesPaid ?? '0')}
                </span>
              </div>
              <div className="client-summary__item">
                <span className="metric-label">Recargas confirmadas</span>
                <span className="metric-value">{formatLovelaceAsAda(topupTotal.toString())}</span>
                <span className="muted-note">{confirmedTopups.length} recarga(s)</span>
              </div>
            </div>
          );
        })()}

        <div className="wallets-grid">
          {/* Treasury Wallet (custodial HD account of the client) */}
          <div className="wallet-card">
            <div className="wallet-card__header">
              <div className="wallet-card__title">
                <h3>Treasury Wallet</h3>
                <span className="wallet-badge">Custodia · HD CIP-1852</span>
              </div>
              <span
                className={`freshness-badge freshness-badge--${(wallets?.treasury.freshness ?? 'UNKNOWN').toLowerCase()}`}
              >
                {wallets?.treasury.freshness ?? 'UNKNOWN'}
              </span>
            </div>

            {wallets?.treasury ? (
              <>
                <div className="wallet-address-row">
                  <code title={wallets.treasury.address}>{wallets.treasury.address}</code>
                  <button
                    type="button"
                    className="copy-btn"
                    onClick={() => void handleCopyAddress(wallets.treasury.address, 'treasury')}
                  >
                    {copiedField === 'treasury' ? 'Copied' : 'Copy'}
                  </button>
                </div>

                <div className="wallet-metrics">
                  <div className="wallet-metric-box">
                    <span className="metric-label">Confirmed</span>
                    <span
                      className="metric-value"
                      title={formatLovelaceExact(wallets.treasury.confirmedLovelace)}
                    >
                      {formatLovelaceAsAda(wallets.treasury.confirmedLovelace)}
                    </span>
                  </div>
                  <div className="wallet-metric-box">
                    <span className="metric-label">Free</span>
                    <span
                      className="metric-value"
                      title={formatLovelaceExact(wallets.treasury.freeLovelace)}
                    >
                      {formatLovelaceAsAda(wallets.treasury.freeLovelace)}
                    </span>
                  </div>
                  <div className="wallet-metric-box">
                    <span className="metric-label">Reserved</span>
                    <span
                      className="metric-value"
                      title={formatLovelaceExact(wallets.treasury.reservedLovelace)}
                    >
                      {formatLovelaceAsAda(wallets.treasury.reservedLovelace)}
                    </span>
                  </div>
                  <div className="wallet-metric-box">
                    <span className="metric-label">UTxOs</span>
                    <span className="metric-value">{wallets.treasury.utxoCount}</span>
                  </div>
                </div>
              </>
            ) : (
              <div className="wallet-empty">
                <span className="muted-note">
                  No Treasury wallet linked for <strong>{orgId}</strong> yet.
                </span>
              </div>
            )}

            <p className="wallet-helper">CreateRoot capital &amp; Close returns</p>
          </div>

          {/* Sponsor Wallet (Managed · HD CIP-1852) */}
          <div className="wallet-card">
            <div className="wallet-card__header">
              <div className="wallet-card__title">
                <h3>Sponsor Wallet</h3>
                <span className="wallet-badge wallet-badge--sponsor">Managed · HD CIP-1852</span>
              </div>
              {wallets?.sponsor ? (
                <span
                  className={`freshness-badge freshness-badge--${wallets.sponsor.freshness.toLowerCase()}`}
                >
                  {wallets.sponsor.freshness}
                </span>
              ) : (
                <span className="freshness-badge freshness-badge--unknown">UNPROVISIONED</span>
              )}
            </div>

            {wallets?.sponsor ? (
              <>
                <div className="wallet-address-row">
                  <code title={wallets.sponsor.address}>{wallets.sponsor.address}</code>
                  <button
                    type="button"
                    className="copy-btn"
                    onClick={() => void handleCopyAddress(wallets.sponsor!.address, 'sponsor')}
                  >
                    {copiedField === 'sponsor' ? 'Copied' : 'Copy'}
                  </button>
                </div>

                <div className="derivation-path">
                  Derivation: m/1852&apos;/1815&apos;/{wallets.sponsor.accountIndex}&apos;/0/0
                </div>

                <div className="wallet-metrics">
                  <div className="wallet-metric-box">
                    <span className="metric-label">Confirmed</span>
                    <span
                      className="metric-value"
                      title={formatLovelaceExact(wallets.sponsor.confirmedLovelace)}
                    >
                      {formatLovelaceAsAda(wallets.sponsor.confirmedLovelace)}
                    </span>
                  </div>
                  <div className="wallet-metric-box">
                    <span className="metric-label">Free</span>
                    <span
                      className="metric-value"
                      title={formatLovelaceExact(wallets.sponsor.freeLovelace)}
                    >
                      {formatLovelaceAsAda(wallets.sponsor.freeLovelace)}
                    </span>
                  </div>
                  <div className="wallet-metric-box">
                    <span className="metric-label">Reserved</span>
                    <span
                      className="metric-value"
                      title={formatLovelaceExact(wallets.sponsor.reservedLovelace)}
                    >
                      {formatLovelaceAsAda(wallets.sponsor.reservedLovelace)}
                    </span>
                  </div>
                  <div className="wallet-metric-box">
                    <span className="metric-label">UTxOs</span>
                    <span className="metric-value">{wallets.sponsor.utxoCount}</span>
                  </div>
                  <div className="wallet-metric-box">
                    <span className="metric-label">Total Fees Paid</span>
                    <span
                      className="metric-value"
                      title={formatLovelaceExact(wallets.sponsor.totalFeesPaid)}
                    >
                      {formatLovelaceAsAda(wallets.sponsor.totalFeesPaid)}
                    </span>
                  </div>
                </div>

                {(BigInt(wallets.sponsor.freeLovelace || '0') < 5_000_000n ||
                  wallets.sponsor.utxoCount < 2) && (
                  <div className="wallet-alert">
                    Poca liquidez en el Sponsor (&lt; 5 tADA libres o &lt; 2 UTxOs): no puede pagar
                    fees + collateral. Usá «Recargar cliente».
                  </div>
                )}
              </>
            ) : (
              <div className="wallet-empty">
                <span className="muted-note">
                  Sponsor HD account not provisioned for <strong>{orgId}</strong>.
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={operationBusy}
                  title={busyTitle}
                  onClick={() => void handleEnsureSponsor()}
                >
                  {ensuringSponsor ? 'Provisioning…' : '+ Ensure Sponsor'}
                </button>
              </div>
            )}
          </div>
        </div>
      </section>

      <main className="dashboard-grid">
        {/* Left Column: Create Root + Direct Payment */}
        <section className="column-stack">
          <div className="panel">
            <div className="panel-header">
              <h2>Create Root Mission</h2>
              <div className="unit-switch">
                <button
                  type="button"
                  className={rootUnit === 'ada' ? 'active' : ''}
                  onClick={() => setRootUnit('ada')}
                >
                  tADA
                </button>
                <button
                  type="button"
                  className={rootUnit === 'lovelace' ? 'active' : ''}
                  onClick={() => setRootUnit('lovelace')}
                >
                  lovelace
                </button>
              </div>
            </div>

            <form
              className={`form-grid ${busyHostClass(rootSubmitting)}`}
              aria-busy={rootSubmitting}
              onSubmit={(e) => void handleCreateRoot(e)}
            >
              {rootSubmitting && (
                <BusyOverlay label="Creating mission — confirming on-chain…" testId="root-create-busy" />
              )}
              <label className="field">
                <span>Nombre de la misión</span>
                <input
                  type="text"
                  value={rootName}
                  onChange={(e) => setRootName(e.target.value)}
                  placeholder="Ej. Compras Fravega Q4"
                  maxLength={80}
                  required
                />
                <small className="muted-note">
                  Al crearla se genera un <code>TOKEN_MISSION</code> único para entregarle al agente que la ejecute.
                </small>
              </label>

              <div className="field-row">
                <label className="field">
                  <span>Budget ({rootUnit === 'ada' ? 'tADA' : 'lovelace'})</span>
                  <input
                    type="text"
                    value={rootAmount}
                    onChange={(e) => setRootAmount(e.target.value)}
                    placeholder={rootUnit === 'ada' ? '25' : '25000000'}
                    required
                  />
                </label>

                <label className="field">
                  <span>Max Payment ({rootUnit === 'ada' ? 'tADA' : 'lovelace'})</span>
                  <input
                    type="text"
                    value={rootMaxPayment}
                    onChange={(e) => setRootMaxPayment(e.target.value)}
                    placeholder={rootUnit === 'ada' ? '10' : '10000000'}
                    required
                  />
                </label>
              </div>

              <div className="field">
                <span>Allowed Vendors ({rootRecipients.length})</span>
                {rootRecipients.length === 0 ? (
                  <div className="muted-note">
                    <p>Ninguno todavía: agregá al menos un vendor destino.</p>
                    <button
                      type="button"
                      className="btn btn-sm btn-secondary"
                      onClick={() => setRootRecipients((list) => (list.includes(SAMPLE_SMOKE_RECIPIENT) ? list : [...list, SAMPLE_SMOKE_RECIPIENT]))}
                    >
                      Cargar dato de ejemplo (receptor del smoke de preprod)
                    </button>
                  </div>
                ) : (
                  <ul className="recipient-list">
                    {rootRecipients.map((addr) => {
                      const v = vendorByAddress.get(addr);
                      return (
                        <li key={addr}>
                          <span>
                            {v && <strong>{v.name} · </strong>}
                            <code title={addr}>{truncateMiddle(addr, 18, 10)}</code>
                          </span>
                          <button
                            type="button"
                            className="btn btn-sm btn-secondary"
                            onClick={() => setRootRecipients((list) => list.filter((a) => a !== addr))}
                            aria-label={`Quitar ${addr}`}
                          >
                            Quitar
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
                {vendors.length > 0 ? (
                  <select
                    value=""
                    onChange={(e) => {
                      const addr = e.target.value;
                      if (!addr) return;
                      setRootRecipients((list) => (list.includes(addr) ? list : [...list, addr]));
                    }}
                  >
                    <option value="">+ Agregar desde Vendors registrados…</option>
                    {vendors.map((v) => (
                      <option
                        key={v.providerId}
                        value={v.walletAddress}
                        disabled={rootRecipients.includes(v.walletAddress)}
                      >
                        {v.name} ({truncateMiddle(v.walletAddress, 12, 8)})
                      </option>
                    ))}
                  </select>
                ) : (
                  <p className="muted-note">No hay vendors registrados. Crealos en la pestaña Vendors.</p>
                )}
              </div>

              <div className="field-row">
                <label className="field">
                  <span>Expiry (hours)</span>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={rootExpiryHours}
                    onChange={(e) => setRootExpiryHours(e.target.value)}
                    required
                  />
                </label>

                <label className="field">
                  <span>Max Depth</span>
                  <input
                    type="number"
                    min="0"
                    max={manifest?.operationalCaps.maxDepth ?? MAX_MISSION_DEPTH}
                    value={rootMayDelegate ? rootMaxDepth : '0'}
                    disabled={!rootMayDelegate}
                    onChange={(e) => setRootMaxDepth(e.target.value)}
                  />
                </label>
              </div>

              <label className="checkbox-field">
                <input
                  type="checkbox"
                  checked={rootMayDelegate}
                  onChange={(e) => setRootMayDelegate(e.target.checked)}
                />
                <span>Allow hierarchical delegation (`mayDelegate`)</span>
              </label>


              <button type="submit" className="btn btn-primary" disabled={operationBusy}>
                {rootSubmitting ? 'Creando misión (confirmando on-chain)…' : 'Create Root Mission'}
              </button>
              {rootError && (
                <div className="form-error" role="alert">
                  {rootError}
                </div>
              )}
            </form>
          </div>

          <div ref={payPanelRef} className="panel">
            <div className="panel-header">
              <h2>Direct Payment</h2>
              <div className="unit-switch">
                <button
                  type="button"
                  className={payUnit === 'ada' ? 'active' : ''}
                  onClick={() => setPayUnit('ada')}
                >
                  tADA
                </button>
                <button
                  type="button"
                  className={payUnit === 'lovelace' ? 'active' : ''}
                  onClick={() => setPayUnit('lovelace')}
                >
                  lovelace
                </button>
              </div>
            </div>

            <form
              className={`form-grid ${busyHostClass(paySubmitting)}`}
              data-testid="pay-form-inline"
              aria-busy={paySubmitting}
              onSubmit={(e) => void handlePay(e)}
            >
              {paySubmitting && <BusyOverlay label="Sending payment…" testId="pay-inline-busy" />}
              <label className="field">
                <span>Source Mission</span>
                <select
                  value={payIntent?.missionId ?? ''}
                  aria-label="Source Mission"
                  disabled={operationBusy}
                  onChange={(e) => {
                    const found = activeMissions.find((m) => m.id === e.target.value);
                    if (found) openPayFormFor(found);
                  }}
                >
                  {activeMissions.length === 0 ? (
                    <option value="">No active missions</option>
                  ) : (
                    activeMissions.map((m) => (
                      <option key={m.id} value={m.id}>
                        [{m.depth === 0 ? 'Root' : `D${m.depth}`}] {m.name || m.agentId || truncateMiddle(m.id, 6, 4)} — {formatLovelaceAsAda(m.spendable)}
                      </option>
                    ))
                  )}
                </select>
                {payDisplay && (
                  <small className="field-hint" data-testid="pay-inline-identity">
                    Pago de: {missionLabel(payDisplay)} · {payDisplay.missionId}
                  </small>
                )}
              </label>

              <label className="field">
                <span>Allowed Vendor</span>
                {payRecipientOptions.length > 0 ? (
                  <select
                    value={payRecipient}
                    aria-label="Allowed Vendor"
                    onChange={(e) => setPayRecipient(e.target.value)}
                  >
                    {payRecipientOptions.map((addr) => {
                      const v = vendorByAddress.get(addr);
                      return (
                        <option key={addr} value={addr}>
                          {v ? `${v.name} (${truncateMiddle(addr, 12, 8)})` : truncateMiddle(addr, 18, 12)}
                        </option>
                      );
                    })}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={payRecipient}
                    aria-label="Allowed Vendor"
                    onChange={(e) => setPayRecipient(e.target.value)}
                    placeholder="addr_test1..."
                  />
                )}
              </label>

              <label className="field">
                <span>
                  Amount ({payUnit === 'ada' ? 'tADA' : 'lovelace'})
                  {payTargetMission && (
                    <small className="field-hint">
                      Cap: {formatLovelaceAsAda(payTargetMission.policy.maxPayment)} · Disponible:{' '}
                      {formatLovelaceAsAda(payTargetMission.spendable)}
                    </small>
                  )}
                </span>
                <input
                  ref={payAmountRef}
                  type="text"
                  value={payAmount}
                  aria-label="Amount"
                  onChange={(e) => setPayAmount(e.target.value)}
                  placeholder={payUnit === 'ada' ? '2' : '2000000'}
                  required
                />
              </label>

              {renderPaymentDetailsSection()}

              {payBlockReason && (
                <div className="form-error" role="alert" data-testid="pay-block-reason">
                  {payBlockReason}
                </div>
              )}
              {/* Shown here only when the modal is not the active form. */}
              {!payModalOpen && renderPaySettlement()}

              <button
                type="submit"
                className="btn btn-primary"
                disabled={operationBusy || !!payBlockReason}
              >
                {paySubmitting ? 'Sending Payment…' : 'Send Direct Payment'}
              </button>
            </form>
          </div>

          {renderPendingSettlements()}
        </section>

        {/* Center/Right Column: Active Cascades + Mission Hierarchy Tree + Exposure & Operations */}
        <section className="column-stack">
          {renderActiveCloseCascades()}
          {renderReviewOperations()}
          <div className="panel">
            <div className="panel-header">
              <h2>Mission Hierarchy Tree</h2>
              <div className="owners-actions">
                <button
                  type="button"
                  className={`btn btn-sm ${showAllMissions ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => setShowAllMissions((v) => !v)}
                >
                  {showAllMissions ? 'Solo activas' : 'Ver todas'}
                </button>
                <span className="count-pill">
                  {filteredMissions.length} / {missions.length}
                </span>
              </div>
            </div>

            <div className="tree-filters">
              <label className="tree-filter-date">
                <span>Desde</span>
                <input
                  type="date"
                  value={missionDateFrom}
                  onChange={(e) => setMissionDateFrom(e.target.value)}
                />
              </label>
              <label className="tree-filter-date">
                <span>Hasta</span>
                <input
                  type="date"
                  value={missionDateTo}
                  onChange={(e) => setMissionDateTo(e.target.value)}
                />
              </label>
              {(missionDateFrom || missionDateTo) && (
                <button
                  type="button"
                  className="btn btn-sm btn-secondary"
                  onClick={() => {
                    setMissionDateFrom('');
                    setMissionDateTo('');
                  }}
                >
                  Limpiar fechas
                </button>
              )}
            </div>

            {missionTree.length === 0 ? (
              <div className="empty-state">
                {missions.length === 0
                  ? 'No missions found yet. Create a Root Mission on the left to initialize an on-chain spending leash.'
                  : 'No hay misiones que coincidan con el filtro actual. Probá con "Ver todas" o ajustá las fechas.'}
              </div>
            ) : (
              <div className="tree-container">
                {missionTree.map((rootNode) => renderTreeNode(rootNode))}
              </div>
            )}
          </div>

          <div className="panel">
            <div className="panel-header">
              <h2>Financial Exposure &amp; Operations Log</h2>
            </div>

            {/* AL-32: four distinct magnitudes, each labelled with its source. */}
            <div className="exposure-summary" data-testid="exposure-summary">
              <div className="stat-box">
                <span className="metric-label">Reservado</span>
                <strong className="stat-value" data-testid="exposure-reserved">
                  {formatLovelaceAsAda(exposureView.reserved.lovelace)}
                </strong>
                <small className="muted-note">{sourceLabel(exposureView.reserved.source)}</small>
              </div>
              <div className="stat-box">
                <span className="metric-label">Disponible vigente</span>
                <strong className="stat-value stat-value--accent" data-testid="exposure-available">
                  {formatLovelaceAsAda(exposureView.availableCurrent.lovelace)}
                </strong>
                <small className="muted-note">
                  {sourceLabel(exposureView.availableCurrent.source)}
                </small>
              </div>
              <div className="stat-box">
                <span className="metric-label">Máximo por pago</span>
                <strong className="stat-value" data-testid="exposure-max-single">
                  {formatLovelaceAsAda(exposureView.maxSinglePayment.lovelace)}
                </strong>
                <small className="muted-note">
                  {`min(tope, disponible) · ${sourceLabel(exposureView.maxSinglePayment.source)}`}
                </small>
              </div>
              <div className="stat-box">
                <span className="metric-label">Saldo vencido recuperable</span>
                <strong className="stat-value" data-testid="exposure-expired">
                  {formatLovelaceAsAda(exposureView.expiredRecoverable.lovelace)}
                </strong>
                <small className="muted-note">
                  {`${exposureView.expiredMissions} misión(es) vencidas · pendiente de devolución · ${sourceLabel(exposureView.expiredRecoverable.source)}`}
                </small>
              </div>
              <div className="stat-box">
                <span className="metric-label">Misiones activas</span>
                <strong className="stat-value">{exposureView.activeMissions}</strong>
              </div>
            </div>
            {exposureView.degraded && (
              <p className="muted-note" role="status">
                /api/exposure no respondió: los importes de arriba los calculó el panel a partir
                de la lista de misiones y pueden no coincidir con el servidor.
              </p>
            )}

            {exposureView.byMission.length > 0 && (
              <div className="sub-section">
                <h3>Exposición por misión</h3>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Misión</th>
                        <th>Nivel</th>
                        <th>Reservado</th>
                        <th>Disponible vigente</th>
                        <th>Máximo por pago</th>
                        <th>Vencimiento</th>
                      </tr>
                    </thead>
                    <tbody>
                      {exposureView.byMission.map((row) => (
                        <tr key={row.missionId} className={row.expired ? 'row--expired' : undefined}>
                          <td>
                            <strong>{row.name || truncateMiddle(row.missionId, 8, 6)}</strong>{' '}
                            <code className="mono-dim">{truncateMiddle(row.missionId, 6, 4)}</code>
                          </td>
                          <td>{row.depth === 0 ? 'Root' : `D${row.depth}`}</td>
                          <td>{formatLovelaceAsAda(row.reserved)}</td>
                          <td>{formatLovelaceAsAda(row.availableCurrent)}</td>
                          <td>{formatLovelaceAsAda(row.maxSinglePayment)}</td>
                          <td>
                            {row.expired
                              ? 'Vencida · saldo por recuperar'
                              : formatExpiry(row.expiryMs)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            <div className="sub-section">
              <div className="log-tabs" role="tablist" aria-label="Activity logs">
                <button
                  type="button"
                  role="tab"
                  aria-selected={logTab === 'operations'}
                  className={`log-tab ${logTab === 'operations' ? 'log-tab--active' : ''}`}
                  onClick={() => setLogTab('operations')}
                >
                  Operations <span className="count-pill">{operations.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={logTab === 'fees'}
                  className={`log-tab ${logTab === 'fees' ? 'log-tab--active' : ''}`}
                  onClick={() => setLogTab('fees')}
                >
                  Sponsor Fees <span className="count-pill">{fees.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={logTab === 'topups'}
                  className={`log-tab ${logTab === 'topups' ? 'log-tab--active' : ''}`}
                  onClick={() => setLogTab('topups')}
                >
                  Top-Ups <span className="count-pill">{topups.length}</span>
                </button>
              </div>

              {logTab === 'operations' &&
                (operations.length === 0 ? (
                  <div className="empty-state">No operations recorded yet.</div>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Kind</th>
                          <th>Mission</th>
                          <th>Description</th>
                          <th>Amount</th>
                          <th>State</th>
                          <th>TxHash</th>
                          <th>Updated</th>
                        </tr>
                      </thead>
                      <tbody>
                        {operations.slice(0, 15).map((op) => {
                          const desc = op.details?.description || 'Sin descripción';
                          const onChain = isOperationOnChain(op);
                          return (
                            <tr
                              key={op.operationId}
                              className="op-row-clickable"
                              tabIndex={0}
                              onClick={() => setSelectedOperation(op)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  setSelectedOperation(op);
                                }
                              }}
                            >
                              <td>
                                <span className="op-kind">{op.kind}</span>
                              </td>
                              <td>
                                <code className="mono-dim">
                                  {op.missionId ? truncateMiddle(op.missionId, 6, 4) : '—'}
                                </code>
                              </td>
                              <td>
                                <div className="op-desc-cell">
                                  <span className="op-desc-text" title={desc}>
                                    {desc}
                                  </span>
                                  <span
                                    className={`meta-badge ${onChain ? 'meta-badge--onchain' : 'meta-badge--private'}`}
                                  >
                                    {onChain ? 'On-Chain' : 'Private'}
                                  </span>
                                </div>
                              </td>
                              <td>{op.amount ? formatLovelaceAsAda(op.amount) : '—'}</td>
                              <td>
                                <span
                                  className={`op-state op-state--${op.paymentState.toLowerCase()}`}
                                  title={op.error?.message}
                                >
                                  {op.paymentState}
                                </span>
                              </td>
                              <td>
                                {op.txHash ? (
                                  <code className="mono-dim" title={op.txHash}>
                                    {truncateMiddle(op.txHash, 8, 6)}
                                  </code>
                                ) : (
                                  '—'
                                )}
                              </td>
                              <td className="mono-dim">
                                {new Date(op.updatedAt).toLocaleTimeString()}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ))}

              {logTab === 'fees' &&
                (fees.length === 0 ? (
                  <div className="empty-state">No sponsor fees recorded for {orgId} yet.</div>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Cost Type</th>
                          <th>Fee</th>
                          <th>State</th>
                          <th>Operation</th>
                          <th>TxHash</th>
                          <th>Recorded</th>
                        </tr>
                      </thead>
                      <tbody>
                        {fees.slice(0, 20).map((f) => {
                          const feeAmt = f.amount ?? f.feeLovelace;
                          const feeStatus = f.status ?? 'CONFIRMED';
                          const feeTime = f.recordedAt ?? f.createdAt;
                          return (
                            <tr key={f.id}>
                              <td>
                                <span className="op-kind">{f.costType}</span>
                              </td>
                              <td title={formatLovelaceExact(feeAmt)}>
                                {formatLovelaceAsAda(feeAmt)}
                              </td>
                              <td>
                                <span className={`op-state op-state--${feeStatus.toLowerCase()}`}>
                                  {feeStatus}
                                </span>
                              </td>
                              <td>
                                {f.operationId ? (
                                  <code className="mono-dim" title={f.operationId}>
                                    {truncateMiddle(f.operationId, 6, 4)}
                                  </code>
                                ) : (
                                  '—'
                                )}
                              </td>
                              <td>
                                <code className="mono-dim" title={f.txHash}>
                                  {truncateMiddle(f.txHash, 8, 6)}
                                </code>
                              </td>
                              <td className="mono-dim">
                                {feeTime ? new Date(feeTime).toLocaleTimeString() : '—'}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ))}

              {logTab === 'topups' &&
                (topups.length === 0 ? (
                  <div className="empty-state">Todavía no hay recargas para {orgId}.</div>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Total</th>
                          <th>State</th>
                          <th>TxHash</th>
                          <th>Created</th>
                        </tr>
                      </thead>
                      <tbody>
                        {topups.slice(0, 20).map((t) => {
                          return (
                            <tr key={t.topupId}>
                              <td>
                                {formatLovelaceAsAda(
                                  t.amount ??
                                    (BigInt(t.treasuryLovelace ?? '0') + BigInt(t.sponsorLovelace ?? '0')).toString(),
                                )}
                              </td>
                              <td>
                                <span className={`op-state op-state--${(t.state ?? t.status ?? 'UNKNOWN').toLowerCase()}`}>
                                  {t.state ?? t.status}
                                </span>
                              </td>
                              <td>
                                {t.txHash ? (
                                  <code className="mono-dim" title={t.txHash}>
                                    {truncateMiddle(t.txHash, 8, 6)}
                                  </code>
                                ) : (
                                  '—'
                                )}
                              </td>
                              <td className="mono-dim">
                                {new Date(t.createdAt).toLocaleTimeString()}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ))}
            </div>
          </div>
        </section>
      </main>
      </>
      )}

      {/* Hierarchical Delegation Modal */}
      {delegateTarget && (
        <div className={`modal-backdrop ${busyHostClass(delegateSubmitting)}`} role="dialog" aria-modal="true" aria-busy={delegateSubmitting}>
          {delegateSubmitting && (
            <BusyOverlay label="Delegating sub-missions — confirming on-chain…" testId="delegate-busy" />
          )}
          <div className="modal-card">
            <div className="panel-header">
              <div>
                <h2>Delegate Sub-Missions (1–4)</h2>
                <p className="subtitle">
                  Parent: {delegateTarget.name || delegateTarget.agentId || truncateMiddle(delegateTarget.id, 8, 6)}{' '}
                  · Spendable: {formatLovelaceAsAda(delegateTarget.spendable)} · Cap:{' '}
                  {formatLovelaceAsAda(delegateTarget.policy.maxPayment)}
                </p>
              </div>
              <div className="unit-switch">
                <button
                  type="button"
                  className={delegateUnit === 'ada' ? 'active' : ''}
                  onClick={() => setDelegateUnit('ada')}
                >
                  tADA
                </button>
                <button
                  type="button"
                  className={delegateUnit === 'lovelace' ? 'active' : ''}
                  onClick={() => setDelegateUnit('lovelace')}
                >
                  lovelace
                </button>
              </div>
            </div>

            <form onSubmit={(e) => void handleDelegateSubmit(e)} className="form-grid">
              <div className="child-drafts">
                {childDrafts.map((draft, idx) => (
                  <div key={draft.key} className="child-draft-card">
                    <div className="child-draft-header">
                      <strong>Sub-Mission #{idx + 1}</strong>
                      {childDrafts.length > 1 && (
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          onClick={() =>
                            setChildDrafts((prev) => prev.filter((c) => c.key !== draft.key))
                          }
                        >
                          Remove
                        </button>
                      )}
                    </div>

                    <div className="field-row">
                      <label className="field">
                        <span>Nombre de la sub-misión</span>
                        <input
                          type="text"
                          value={draft.name}
                          onChange={(e) =>
                            setChildDrafts((prev) =>
                              prev.map((c) =>
                                c.key === draft.key ? { ...c, name: e.target.value } : c,
                              ),
                            )
                          }
                          placeholder={`Sub-misión #${idx + 1}`}
                          maxLength={80}
                          required
                        />
                      </label>
                      <label className="field">
                        <span>Amount ({delegateUnit === 'ada' ? 'tADA' : 'lovelace'})</span>
                        <input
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
                      <label className="field">
                        <span>Max Payment</span>
                        <input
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
                      <label className="field">
                        <span>Expiry (hrs)</span>
                        <input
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

                    <label className="field">
                      <span>Whitelist subset (comma-separated)</span>
                      <input
                        type="text"
                        value={draft.recipients}
                        onChange={(e) =>
                          setChildDrafts((prev) =>
                            prev.map((c) =>
                              c.key === draft.key ? { ...c, recipients: e.target.value } : c,
                            ),
                          )
                        }
                        required
                      />
                    </label>

                    <label className="checkbox-field">
                      <input
                        type="checkbox"
                        checked={draft.mayDelegate}
                        disabled={delegateTarget.depth + 1 >= delegateTarget.policy.maxDepth}
                        onChange={(e) =>
                          setChildDrafts((prev) =>
                            prev.map((c) =>
                              c.key === draft.key ? { ...c, mayDelegate: e.target.checked } : c,
                            ),
                          )
                        }
                      />
                      <span>
                        Allow further delegation (
                        {delegateTarget.depth + 1 >= delegateTarget.policy.maxDepth
                          ? 'depth limit reached'
                          : `next depth ${delegateTarget.depth + 1}/${delegateTarget.policy.maxDepth}`}
                        )
                      </span>
                    </label>
                  </div>
                ))}
              </div>

              {delegateError && <div className="banner banner--error">{delegateError}</div>}

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={childDrafts.length >= 4}
                  onClick={() =>
                    setChildDrafts((prev) => [
                      ...prev,
                      makeChildDraft(delegateTarget, prev.length),
                    ])
                  }
                >
                  + Add Sub-Mission ({childDrafts.length}/4)
                </button>

                <div className="modal-footer__right">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setDelegateTarget(null)}
                  >
                    Cancel
                  </button>
                  <button type="submit" className="btn btn-primary" disabled={operationBusy}>
                    {delegateSubmitting ? 'Delegating…' : 'Confirm Delegation'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Direct Payment Modal */}
      {payModalOpen && payDisplay && (
        <div className={`modal-backdrop ${busyHostClass(paySubmitting)}`} role="dialog" aria-modal="true" aria-busy={paySubmitting}>
          {paySubmitting && <BusyOverlay label="Sending payment…" testId="pay-modal-busy" />}
          <div className="modal-card">
            <div className="panel-header">
              <div>
                <h2>Direct Payment</h2>
                {/*
                  AL-29: identity and figures both come from the intent fixed at
                  open time. The live numbers are only shown once the resolution
                  proved they belong to that same mission.
                */}
                <p className="subtitle" data-testid="pay-modal-identity">
                  Mission: {missionLabel(payDisplay)} · {payDisplay.missionId}
                </p>
                <p className="subtitle">
                  {payTargetMission ? (
                    <>
                      Disponible vigente: {formatLovelaceAsAda(payTargetMission.spendable)} · Tope por
                      pago: {formatLovelaceAsAda(payTargetMission.policy.maxPayment)}
                    </>
                  ) : (
                    <>
                      Al abrir: {formatLovelaceAsAda(payDisplay.spendable)} disponible · tope{' '}
                      {formatLovelaceAsAda(payDisplay.maxPayment)} (sin dato vigente)
                    </>
                  )}
                </p>
              </div>
              <div className="unit-switch">
                <button
                  type="button"
                  className={payUnit === 'ada' ? 'active' : ''}
                  onClick={() => setPayUnit('ada')}
                >
                  tADA
                </button>
                <button
                  type="button"
                  className={payUnit === 'lovelace' ? 'active' : ''}
                  onClick={() => setPayUnit('lovelace')}
                >
                  lovelace
                </button>
              </div>
            </div>

            <form
              onSubmit={(e) => void handlePay(e)}
              className="form-grid"
              data-testid="pay-form-modal"
            >
              <label className="field">
                <span>Allowed Vendor</span>
                {payRecipientOptions.length > 0 ? (
                  <select
                    value={payRecipient}
                    aria-label="Allowed Vendor"
                    onChange={(e) => setPayRecipient(e.target.value)}
                  >
                    {payRecipientOptions.map((addr: string) => {
                      const v = vendorByAddress.get(addr);
                      return (
                        <option key={addr} value={addr}>
                          {v ? `${v.name} (${truncateMiddle(addr, 12, 8)})` : truncateMiddle(addr, 18, 12)}
                        </option>
                      );
                    })}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={payRecipient}
                    aria-label="Allowed Vendor"
                    onChange={(e) => setPayRecipient(e.target.value)}
                    placeholder="addr_test1..."
                  />
                )}
              </label>

              <label className="field">
                <span>
                  Amount ({payUnit === 'ada' ? 'tADA' : 'lovelace'})
                  <small className="field-hint">
                    Cap:{' '}
                    {formatLovelaceAsAda(
                      payTargetMission?.policy.maxPayment ?? payDisplay.maxPayment,
                    )}
                  </small>
                </span>
                <input
                  type="text"
                  value={payAmount}
                  aria-label="Amount"
                  onChange={(e) => setPayAmount(e.target.value)}
                  placeholder={payUnit === 'ada' ? '2' : '2000000'}
                  autoFocus
                  required
                />
              </label>

              {renderPaymentDetailsSection()}

              {payBlockReason && (
                <div className="form-error" role="alert" data-testid="pay-modal-block-reason">
                  {payBlockReason}
                </div>
              )}
              {renderPaySettlement()}

              <div className="modal-footer">
                <div />
                <div className="modal-footer__right">
                  <button type="button" className="btn btn-secondary" onClick={closePayForm}>
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={operationBusy || !!payBlockReason}
                    data-testid="pay-modal-submit"
                  >
                    {paySubmitting ? 'Sending Payment…' : 'Send Direct Payment'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Top-up (Distributor → Treasury/Sponsor) Modal */}
      {topupModalOpen && (() => {
        const totalLov = BigInt(parseNonNegativeAdaToLovelace(topupTotalAda) ?? '0');
        const sponsorBps = BigInt(distributor?.sponsorShareBps ?? 1000);
        const sLov =
          topupTarget === 'treasury'
            ? 0n
            : topupTarget === 'sponsor'
              ? totalLov
              : (totalLov * sponsorBps) / 10_000n;
        const tLov = totalLov - sLov;
        const treasuryPct =
          topupTarget === 'treasury' ? 100 : topupTarget === 'sponsor' ? 0 : (10_000 - Number(sponsorBps)) / 100;
        const sponsorPct =
          topupTarget === 'treasury' ? 0 : topupTarget === 'sponsor' ? 100 : Number(sponsorBps) / 100;

        return (
          <div
            className={`modal-backdrop ${busyHostClass(topupSubmitting)}`}
            role="dialog"
            aria-modal="true"
            aria-label="Test Top-Up"
            aria-busy={topupSubmitting}
          >
            {topupSubmitting && <BusyOverlay label="Confirming top-up on-chain…" testId="topup-busy" />}
            <div className="modal-card">
              <div className="panel-header">
                <div>
                  <h2>Recargar cliente</h2>
                  <p className="subtitle">
                    Org: <strong>{orgId}</strong> · transferencia real desde el Distributor
                  </p>
                </div>
              </div>

              <form onSubmit={(e) => void handleTopUpSubmit(e)} className="form-grid">
                <label className="field">
                  <span>Cuenta destino</span>
                  <select
                    value={topupTarget}
                    onChange={(e) => setTopupTarget(e.target.value as 'split' | 'treasury' | 'sponsor')}
                  >
                    <option value="split">
                      Reparto automático ({(10_000 - Number(sponsorBps)) / 100}% Treasury / {Number(sponsorBps) / 100}% Sponsor)
                    </option>
                    <option value="treasury">Solo Treasury (ADA disponibles)</option>
                    <option value="sponsor">Solo Sponsor (fees + collateral)</option>
                  </select>
                </label>

                <label className="field">
                  <span>Monto total a recargar (tADA)</span>
                  <input
                    type="text"
                    value={topupTotalAda}
                    onChange={(e) => setTopupTotalAda(e.target.value)}
                    placeholder="100"
                    required
                  />
                </label>

                <div className="topup-calc-box">
                  <div className="topup-calc-row">
                    <span>→ Treasury (ADA disponibles) · {treasuryPct}%</span>
                    <span>{formatLovelaceAsAda(tLov.toString())}</span>
                  </div>
                  <div className="topup-calc-row">
                    <span>→ Sponsor (fees + collateral) · {sponsorPct}%</span>
                    <span>{formatLovelaceAsAda(sLov.toString())}</span>
                  </div>
                  <div className="topup-calc-row">
                    <span>Origen: Distributor</span>
                    <span>
                      {distributor
                        ? `${formatLovelaceAsAda(distributor.confirmedLovelace)} disponibles`
                        : '—'}
                    </span>
                  </div>
                </div>

                <div className="modal-footer">
                  <span className="muted-note">Espera la confirmación on-chain (~20–60 s en preprod).</span>
                  <div className="modal-footer__right">
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setTopupModalOpen(false)}
                    >
                      Cancel
                    </button>
                    <button type="submit" className="btn btn-primary" disabled={operationBusy}>
                      {topupSubmitting ? 'Confirmando on-chain…' : 'Recargar'}
                    </button>
                  </div>
                </div>
              </form>
            </div>
          </div>
        );
      })()}

      {/* Issued TOKEN_MISSION Modal (shown once on CreateRoot / Delegate / Rotate) */}
      {issuedTokensModal && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="TOKEN_MISSION generado">
          <div className="modal-card">
            <div className="panel-header">
              <div>
                <h2>{issuedTokensModal.title}</h2>
                <p className="subtitle">
                  Se muestra una sola vez. Asígnelo al agente que operará la misión (preferiblemente mediante el encabezado{' '}
                  <code>Authorization: Bearer …</code>, no en el prompt).
                </p>
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setIssuedTokensModal(null)}
              >
                Cerrar
              </button>
            </div>

            <div className="form-grid">
              {issuedTokensModal.tokens.map((item) => {
                const mcpJson = item.mcpConfig ? JSON.stringify(item.mcpConfig, null, 2) : null;
                return (
                  <div key={item.missionId} className="secret-box">
                    <div className="secret-box__head">
                      <strong>{item.name || truncateMiddle(item.missionId, 8, 6)}</strong>
                      <code className="mono-dim">{item.missionId}</code>
                    </div>
                    <div className="wallet-address-row">
                      <code>{item.token}</code>
                      <button
                        type="button"
                        className="copy-btn"
                        onClick={() => void copyTokenText(`tok-${item.missionId}`, item.token)}
                      >
                        {copiedTokenKey === `tok-${item.missionId}` ? 'Copiado' : 'Copiar token'}
                      </button>
                    </div>
                    {mcpJson && (
                      <>
                        <div className="debug-kv">
                          <span>Configuración MCP (stdio)</span>
                          <button
                            type="button"
                            className="copy-btn"
                            onClick={() => void copyTokenText(`mcp-${item.missionId}`, mcpJson)}
                          >
                            {copiedTokenKey === `mcp-${item.missionId}` ? 'Copiado' : 'Copiar MCP'}
                          </button>
                        </div>
                        <pre className="code-block">{mcpJson}</pre>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Operation Audit Detail Modal */}
      {selectedOperation && (() => {
        const op = selectedOperation;
        const pubStateLabel = formatPublicationStateLabel(op.publicationState);
        const pubStateKey = (op.publicationState ?? 'NOT_REQUESTED').toLowerCase();
        const feeValue = op.confirmedFeeLovelace ?? op.fee;
        const explorerUrl = op.txHash ? getExplorerTxUrl(manifest?.network, op.txHash) : null;
        const cip20Msgs = op.publishedMetadata?.['674']?.msg;

        return (
          <div
            className="modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="Operation Audit Detail"
            onClick={() => setSelectedOperation(null)}
          >
            <div className="modal-card" onClick={(e) => e.stopPropagation()}>
              <div className="panel-header">
                <div>
                  <h2>Operation Audit Detail</h2>
                  <p className="subtitle">
                    <span className="op-kind">{op.kind}</span> ·{' '}
                    <span className={`op-state op-state--${op.paymentState.toLowerCase()}`}>
                      {op.paymentState}
                    </span>
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setSelectedOperation(null)}
                >
                  Close
                </button>
              </div>

              <div className="audit-grid">
                <div className="audit-section">
                  <h3>Transaction & Lifecycle</h3>
                  <dl className="audit-dl">
                    <div className="audit-row">
                      <dt>Operation ID</dt>
                      <dd>
                        <code>{op.operationId}</code>
                      </dd>
                    </div>
                    {op.missionId && (
                      <div className="audit-row">
                        <dt>Mission ID</dt>
                        <dd>
                          <code>{op.missionId}</code>
                        </dd>
                      </div>
                    )}
                    {op.amount && (
                      <div className="audit-row">
                        <dt>Amount</dt>
                        <dd title={formatLovelaceExact(op.amount)}>
                          {formatLovelaceAsAda(op.amount)} ({formatLovelaceExact(op.amount)})
                        </dd>
                      </div>
                    )}
                    <div className="audit-row">
                      <dt>
                        {op.confirmedFeeLovelace ? 'Confirmed Network Fee' : 'Network Fee'}
                      </dt>
                      <dd>
                        {feeValue
                          ? `${formatLovelaceAsAda(feeValue)} (${formatLovelaceExact(feeValue)})`
                          : '—'}
                      </dd>
                    </div>
                    <div className="audit-row">
                      <dt>TxHash</dt>
                      <dd>
                        {op.txHash ? (
                          <div className="audit-txhash">
                            <code>{op.txHash}</code>
                            {explorerUrl && (
                              <a
                                href={explorerUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="btn-link"
                              >
                                View on Preprod Explorer ↗
                              </a>
                            )}
                          </div>
                        ) : (
                          '—'
                        )}
                      </dd>
                    </div>
                    <div className="audit-row">
                      <dt>Created At</dt>
                      <dd>{new Date(op.createdAt).toLocaleString()}</dd>
                    </div>
                    <div className="audit-row">
                      <dt>Updated At</dt>
                      <dd>{new Date(op.updatedAt).toLocaleString()}</dd>
                    </div>
                    {op.error && (
                      <div className="audit-row">
                        <dt>Error</dt>
                        <dd className="audit-error">
                          [{op.error.code}] {op.error.message}
                        </dd>
                      </div>
                    )}
                  </dl>
                </div>

                <div className="audit-section">
                  <h3>Private Operation Details</h3>
                  {op.details ? (
                    <dl className="audit-dl">
                      <div className="audit-row">
                        <dt>Description</dt>
                        <dd>{op.details.description}</dd>
                      </div>
                      {op.details.category && (
                        <div className="audit-row">
                          <dt>Category</dt>
                          <dd>{op.details.category}</dd>
                        </div>
                      )}
                      {op.details.reference && (
                        <div className="audit-row">
                          <dt>Reference</dt>
                          <dd>{op.details.reference}</dd>
                        </div>
                      )}
                      {op.details.provider && (
                        <div className="audit-row">
                          <dt>Provider</dt>
                          <dd>{op.details.provider}</dd>
                        </div>
                      )}
                      {op.details.invoiceId && (
                        <div className="audit-row">
                          <dt>Invoice ID</dt>
                          <dd>{op.details.invoiceId}</dd>
                        </div>
                      )}
                    </dl>
                  ) : (
                    <p className="muted-note">Sin descripción (operación sin detalles privados).</p>
                  )}
                </div>

                <div className="audit-section">
                  <h3>CIP-20 On-Chain Publication</h3>
                  <dl className="audit-dl">
                    <div className="audit-row">
                      <dt>Publication State</dt>
                      <dd>
                        <span className={`pub-badge pub-badge--${pubStateKey}`}>
                          {pubStateLabel}
                        </span>
                      </dd>
                    </div>
                    {op.metadataVerifiedAt && (
                      <div className="audit-row">
                        <dt>Verified At</dt>
                        <dd>{new Date(op.metadataVerifiedAt).toLocaleString()}</dd>
                      </div>
                    )}
                  </dl>

                  {cip20Msgs && cip20Msgs.length > 0 && (
                    <div className="cip20-preview" style={{ marginTop: 10 }}>
                      <div className="cip20-preview__label">
                        Verified CIP-20 Metadata (label 674 · msg)
                      </div>
                      <ul className="cip20-preview__list">
                        {cip20Msgs.map((line, idx) => (
                          <li key={idx}>
                            <code>{line}</code>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
