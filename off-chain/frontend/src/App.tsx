import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiClientError, setAuthToken } from './api';
import { DebugWalletsView, OwnersView } from './OwnersDebug';
import type {
  ChildRequest,
  ClientWalletsView,
  CloseMode,
  ExposureResponse,
  FeeRecord,
  HealthResponse,
  MissionId,
  MissionView,
  Network,
  NetworkManifest,
  Operation,
  OperationDetails,
  OrgSummary,
  OwnerMode,
  PublicationState,
  TopUpRecord,
} from './types';
import {
  buildMissionTree,
  connectCip30Wallet,
  detectCip30Wallets,
  formatExpiry,
  formatLovelaceAsAda,
  formatLovelaceExact,
  newOperationId,
  parseAmountToLovelace,
  truncateMiddle,
  type Cip30ProviderInfo,
  type MissionTreeNode,
} from './utils';

type AmountUnit = 'ada' | 'lovelace';
type OrgId = string;
type View = 'ops' | 'owners' | 'debug';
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
  agentId: string;
  amount: string;
  maxPayment: string;
  recipients: string;
  expiryHours: string;
  mayDelegate: boolean;
};

function makeChildDraft(parent: MissionView, index: number): ChildDraft {
  const remainingHours = Math.max(
    1,
    Math.floor((parent.policy.expiryMs - Date.now()) / 3_600_000),
  );
  const childIds = ['B', 'C', 'D', 'E'];
  return {
    key: `child-${Date.now()}-${index}-${Math.random().toString(16).slice(2, 6)}`,
    agentId: childIds[index] ?? 'B',
    amount: '30',
    maxPayment: '10',
    recipients: parent.policy.recipients.join(', '),
    expiryHours: String(Math.min(remainingHours, 12)),
    mayDelegate: parent.depth + 1 < parent.policy.maxDepth,
  };
}

export function App() {
  // System & connection state
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [manifest, setManifest] = useState<NetworkManifest | null>(null);
  const [missions, setMissions] = useState<MissionView[]>([]);
  const [exposure, setExposure] = useState<ExposureResponse | null>(null);
  const [operations, setOperations] = useState<Operation[]>([]);
  const [loading, setLoading] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);

  // Owner mode & optional in-memory bearer token
  const [ownerMode, setOwnerMode] = useState<OwnerMode>('demo');
  const [cip30Wallets, setCip30Wallets] = useState<Cip30ProviderInfo[]>([]);
  const [connectedWallet, setConnectedWallet] = useState<string | null>(null);
  const [connectedAddressHex, setConnectedAddressHex] = useState<string | null>(null);
  const [authTokenInput, setAuthTokenInput] = useState('');

  // Feedback banner
  const [banner, setBanner] = useState<{ kind: 'success' | 'error' | 'info'; text: string } | null>(
    null,
  );

  // Create Root Mission form state
  const [rootOwnerAddress, setRootOwnerAddress] = useState('');
  const [rootAgentId, setRootAgentId] = useState('A');
  const [rootAmount, setRootAmount] = useState('100');
  const [rootMaxPayment, setRootMaxPayment] = useState('10');
  const [rootUnit, setRootUnit] = useState<AmountUnit>('ada');
  const [rootRecipients, setRootRecipients] = useState(
    'addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f2, addr_test1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq0000f3',
  );
  const [rootExpiryHours, setRootExpiryHours] = useState('24');
  const [rootMayDelegate, setRootMayDelegate] = useState(true);
  const [rootMaxDepth, setRootMaxDepth] = useState('3');
  const [rootSubmitting, setRootSubmitting] = useState(false);

  // Direct Payment panel state
  const [payOperationId, setPayOperationId] = useState<string>(() => newOperationId());
  const [payMissionId, setPayMissionId] = useState<MissionId>('');
  const [payRecipient, setPayRecipient] = useState('');
  const [payAmount, setPayAmount] = useState('2');
  const [payUnit, setPayUnit] = useState<AmountUnit>('ada');
  const [payDescription, setPayDescription] = useState('');
  const [payCategory, setPayCategory] = useState('');
  const [payReference, setPayReference] = useState('');
  const [payProvider, setPayProvider] = useState('');
  const [payInvoiceId, setPayInvoiceId] = useState('');
  const [payOptionalExpanded, setPayOptionalExpanded] = useState(false);
  const [payPublishOnChain, setPayPublishOnChain] = useState(false);
  const [payPublicDescription, setPayPublicDescription] = useState('');
  const [payValidationError, setPayValidationError] = useState<string | null>(null);
  const [paySubmitting, setPaySubmitting] = useState(false);
  const [payModalTarget, setPayModalTarget] = useState<MissionView | null>(null);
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
  const [orgId, setOrgId] = useState<OrgId>('org-a');
  const [orgs, setOrgs] = useState<OrgSummary[]>([]);
  const [view, setView] = useState<View>('ops');
  const [wallets, setWallets] = useState<ClientWalletsView | null>(null);
  const [fees, setFees] = useState<FeeRecord[]>([]);
  const [topups, setTopups] = useState<TopUpRecord[]>([]);
  const [ensuringSponsor, setEnsuringSponsor] = useState(false);
  const [copiedField, setCopiedField] = useState<'treasury' | 'sponsor' | null>(null);
  const [logTab, setLogTab] = useState<LogTab>('operations');

  // Test Top-Up Modal state
  const [topupModalOpen, setTopupModalOpen] = useState(false);
  const [topupTreasuryAda, setTopupTreasuryAda] = useState('50');
  const [topupSponsorAda, setTopupSponsorAda] = useState('10');
  const [topupSubmitting, setTopupSubmitting] = useState(false);

  // Close mission loading state
  const [closingId, setClosingId] = useState<MissionId | null>(null);

  const showError = useCallback((err: unknown, fallback: string) => {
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
      setOrgs(list);
      setOrgId((current) =>
        list.length > 0 && !list.some((o) => o.orgId === current) ? list[0]!.orgId : current,
      );
    } catch {
      // Keep the last known list; health/banners already surface API problems.
    }
  }, []);

  const refreshAll = useCallback(async () => {
    setLoading(true);
    void refreshOrgs();
    try {
      const healthRes = await api.getHealth();
      setHealth(healthRes);
      setHealthError(null);
    } catch (err) {
      setHealth(null);
      setHealthError(err instanceof Error ? err.message : 'API unreachable');
    }

    const [manifestRes, missionsRes, exposureRes, opsRes, walletsRes, feesRes, topupsRes] =
      await Promise.allSettled([
        api.getManifest(),
        api.getMissions(),
        api.getExposure(),
        api.getOperations(),
        api.getOwnerWallets(orgId),
        api.getOwnerFees(orgId),
        api.getOwnerTopUps(orgId),
      ]);

    if (manifestRes.status === 'fulfilled') {
      setManifest(manifestRes.value);
    }
    if (missionsRes.status === 'fulfilled') {
      setMissions(missionsRes.value);
    }
    if (exposureRes.status === 'fulfilled') {
      setExposure(exposureRes.value);
    }
    if (opsRes.status === 'fulfilled') {
      setOperations(opsRes.value);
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
    setCip30Wallets(detectCip30Wallets());
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = window.setInterval(() => {
      void refreshAll();
    }, 6000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, refreshAll]);

  // Keep selected payment mission synced to an active mission
  const activeMissions = useMemo(
    () => missions.filter((m) => m.status === 'ACTIVE'),
    [missions],
  );

  useEffect(() => {
    if (activeMissions.length === 0) {
      setPayMissionId('');
      return;
    }
    const stillValid = activeMissions.some((m) => m.id === payMissionId);
    if (!stillValid) {
      const first = activeMissions[0];
      setPayMissionId(first.id);
      setPayRecipient(first.policy.recipients[0] ?? '');
    }
  }, [activeMissions, payMissionId]);

  const selectedPayMission = useMemo(
    () => missions.find((m) => m.id === payMissionId) ?? null,
    [missions, payMissionId],
  );

  const missionTree = useMemo(() => buildMissionTree(missions), [missions]);

  // Fallback exposure calculation if /api/exposure is unavailable
  const computedExposure = useMemo<ExposureResponse>(() => {
    if (exposure) return exposure;
    let totalReserved = 0n;
    let totalSpendable = 0n;
    const byAgentMap = new Map<
      string,
      { agentId: string; reserved: bigint; spendable: bigint; activeMissions: number }
    >();

    for (const m of activeMissions) {
      const res = BigInt(m.reserved || '0');
      const sp = BigInt(m.spendable || '0');
      totalReserved += res;
      totalSpendable += sp;
      const key = m.agentId || m.agentPkh;
      const existing = byAgentMap.get(key) ?? {
        agentId: key,
        reserved: 0n,
        spendable: 0n,
        activeMissions: 0,
      };
      existing.reserved += res;
      existing.spendable += sp;
      existing.activeMissions += 1;
      byAgentMap.set(key, existing);
    }

    return {
      totalReserved: totalReserved.toString(),
      totalSpendable: totalSpendable.toString(),
      activeMissions: activeMissions.length,
      byAgent: Array.from(byAgentMap.values()).map((a) => ({
        agentId: a.agentId,
        reserved: a.reserved.toString(),
        spendable: a.spendable.toString(),
        activeMissions: a.activeMissions,
      })),
    };
  }, [exposure, activeMissions]);

  const networkName = manifest?.network ?? health?.network ?? 'devnet';
  const apiOnline = Boolean(health?.ok) && !healthError;

  const handleConnectWallet = async (key: string) => {
    try {
      const res = await connectCip30Wallet(key);
      setConnectedWallet(key);
      setConnectedAddressHex(res.addressHex);
      setBanner({ kind: 'success', text: `Connected CIP-30 wallet: ${key}` });
    } catch (err) {
      showError(err, 'Failed to connect CIP-30 wallet');
    }
  };

  const handleCreateRoot = async (e: React.FormEvent) => {
    e.preventDefault();
    const amountLov = parseAmountToLovelace(rootAmount, rootUnit);
    const maxPayLov = parseAmountToLovelace(rootMaxPayment, rootUnit);
    const expiryHoursNum = Number(rootExpiryHours);
    const maxDepthNum = rootMayDelegate ? Number(rootMaxDepth) : 0;
    const recipientsList = rootRecipients
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    if (!rootAgentId.trim()) {
      setBanner({ kind: 'error', text: 'Agent ID is required.' });
      return;
    }
    if (!amountLov || !maxPayLov) {
      setBanner({ kind: 'error', text: 'Enter valid positive amounts for budget and maxPayment.' });
      return;
    }
    if (BigInt(maxPayLov) > BigInt(amountLov)) {
      setBanner({ kind: 'error', text: 'maxPayment cannot exceed total mission amount.' });
      return;
    }
    if (recipientsList.length === 0) {
      setBanner({ kind: 'error', text: 'Provide at least one recipient address.' });
      return;
    }
    if (!Number.isFinite(expiryHoursNum) || expiryHoursNum <= 0) {
      setBanner({ kind: 'error', text: 'Expiry hours must be greater than 0.' });
      return;
    }
    if (!Number.isInteger(maxDepthNum) || maxDepthNum < 0 || maxDepthNum > 5) {
      setBanner({ kind: 'error', text: 'Max depth must be an integer between 0 and 5.' });
      return;
    }

    setRootSubmitting(true);
    try {
      const op = await api.createRootMission({
        operationId: newOperationId(),
        ownerAddress: rootOwnerAddress.trim() || wallets?.treasury.address || undefined,
        agentId: rootAgentId.trim(),
        amount: amountLov,
        policy: {
          maxPayment: maxPayLov,
          recipients: recipientsList,
          expiryMs: Date.now() + Math.round(expiryHoursNum * 3_600_000),
          mayDelegate: rootMayDelegate,
          maxDepth: maxDepthNum,
        },
      });
      setBanner({
        kind: 'success',
        text: `Root mission submitted (${op.paymentState})${op.txHash ? ` · tx ${truncateMiddle(op.txHash, 8, 6)}` : ''}`,
      });
      await refreshAll();
    } catch (err) {
      showError(err, 'Failed to create root mission');
    } finally {
      setRootSubmitting(false);
    }
  };

  const failPayValidation = (msg: string) => {
    setPayValidationError(msg);
    setBanner({ kind: 'error', text: msg });
  };

  const handlePay = async (e: React.FormEvent) => {
    e.preventDefault();
    setPayValidationError(null);

    if (!selectedPayMission) {
      failPayValidation('Select an active mission first.');
      return;
    }
    const amountLov = parseAmountToLovelace(payAmount, payUnit);
    const recipient = payRecipient.trim();
    if (!recipient) {
      failPayValidation('Select or enter a recipient address.');
      return;
    }
    if (!selectedPayMission.policy.recipients.includes(recipient)) {
      failPayValidation('Recipient is not in the mission whitelist.');
      return;
    }
    if (!amountLov) {
      failPayValidation('Enter a valid positive payment amount.');
      return;
    }
    if (BigInt(amountLov) > BigInt(selectedPayMission.policy.maxPayment)) {
      failPayValidation(
        `Amount exceeds mission cap (${formatLovelaceAsAda(selectedPayMission.policy.maxPayment)}).`,
      );
      return;
    }
    if (BigInt(amountLov) > BigInt(selectedPayMission.spendable)) {
      failPayValidation(
        `Amount exceeds spendable balance (${formatLovelaceAsAda(selectedPayMission.spendable)}).`,
      );
      return;
    }

    const descTrimmed = payDescription.trim();
    if (!descTrimmed) {
      failPayValidation('Payment description is required.');
      return;
    }
    if (utf8ByteLength(descTrimmed) > 240) {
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
    if (refTrimmed && utf8ByteLength(refTrimmed) > 64) {
      failPayValidation('Reference must be 64 UTF-8 bytes or fewer.');
      return;
    }
    if (provTrimmed && utf8ByteLength(provTrimmed) > 80) {
      failPayValidation('Provider must be 80 UTF-8 bytes or fewer.');
      return;
    }
    if (invTrimmed && utf8ByteLength(invTrimmed) > 64) {
      failPayValidation('Invoice ID must be 64 UTF-8 bytes or fewer.');
      return;
    }

    const pubTrimmed = payPublicDescription.trim();
    if (payPublishOnChain) {
      if (!pubTrimmed) {
        failPayValidation('Public description is required when publishing on-chain.');
        return;
      }
      const pubBytes = utf8ByteLength(pubTrimmed);
      if (pubBytes > 52) {
        failPayValidation(
          `Public description exceeds 52 UTF-8 bytes (${pubBytes} / 52 bytes). Shorten the text before sending.`,
        );
        return;
      }
    }

    const details: OperationDetails = {
      description: descTrimmed,
      ...(catTrimmed ? { category: catTrimmed } : {}),
      ...(refTrimmed ? { reference: refTrimmed } : {}),
      ...(provTrimmed ? { provider: provTrimmed } : {}),
      ...(invTrimmed ? { invoiceId: invTrimmed } : {}),
      publishOnChain: payPublishOnChain,
      ...(payPublishOnChain ? { publicDescription: pubTrimmed } : {}),
    };

    setPaySubmitting(true);
    try {
      const op = await api.payFromMission(selectedPayMission.id, {
        operationId: payOperationId,
        recipient,
        amount: amountLov,
        details,
      });
      setBanner({
        kind: 'success',
        text: `Payment ${op.paymentState}${op.txHash ? ` · tx ${truncateMiddle(op.txHash, 8, 6)}` : ''}`,
      });
      setPayOperationId(newOperationId());
      setPayDescription('');
      setPayCategory('');
      setPayReference('');
      setPayProvider('');
      setPayInvoiceId('');
      setPayPublishOnChain(false);
      setPayPublicDescription('');
      setPayValidationError(null);
      setPayModalTarget(null);
      await refreshAll();
    } catch (err) {
      const msg =
        err instanceof ApiClientError
          ? `[${err.code}] ${err.message}`
          : err instanceof Error
            ? err.message
            : 'Payment failed';
      setPayValidationError(msg);
      showError(err, 'Payment failed');
    } finally {
      setPaySubmitting(false);
    }
  };

  const openDelegateModal = (mission: MissionView) => {
    setDelegateError(null);
    setDelegateTarget(mission);
    setDelegateUnit('ada');
    setChildDrafts([makeChildDraft(mission, 0)]);
  };

  const handleDelegateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!delegateTarget) return;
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

      if (!draft.agentId.trim()) {
        setDelegateError(`Child #${i + 1}: Agent ID is required.`);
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
        agentId: draft.agentId.trim(),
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

    setDelegateSubmitting(true);
    try {
      const op = await api.delegateMission(delegateTarget.id, {
        operationId: newOperationId(),
        children,
      });
      setDelegateTarget(null);
      setDelegateError(null);
      setBanner({
        kind: 'success',
        text: `Delegated ${children.length} sub-mission(s) · ${op.paymentState}`,
      });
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
    const treasuryLov = parseNonNegativeAdaToLovelace(topupTreasuryAda);
    const sponsorLov = parseNonNegativeAdaToLovelace(topupSponsorAda);
    if (treasuryLov === null || sponsorLov === null) {
      setBanner({ kind: 'error', text: 'Enter valid non-negative tADA amounts (up to 6 decimals).' });
      return;
    }
    if (BigInt(treasuryLov) + BigInt(sponsorLov) <= 0n) {
      setBanner({ kind: 'error', text: 'At least one of Treasury or Sponsor top-up must be > 0.' });
      return;
    }

    setTopupSubmitting(true);
    try {
      const rec = await api.createTestTopUp({
        topupId: newOperationId(),
        orgId,
        treasuryLovelace: treasuryLov,
        sponsorLovelace: sponsorLov,
      });
      setTopupModalOpen(false);
      setBanner({
        kind: 'success',
        text: `Test top-up ${rec.status} · Treasury ${formatLovelaceAsAda(rec.treasuryLovelace)}, Sponsor ${formatLovelaceAsAda(rec.sponsorLovelace)}`,
      });
      await refreshAll();
    } catch (err) {
      showError(err, 'Test top-up failed');
    } finally {
      setTopupSubmitting(false);
    }
  };

  const handleCloseMission = async (mission: MissionView, mode: CloseMode = 'sponsored') => {
    setClosingId(mission.id);
    try {
      const op = await api.closeMission(mission.id, {
        operationId: newOperationId(),
        mode,
      });
      setBanner({
        kind: 'success',
        text: `Close (${mode}) mission ${truncateMiddle(mission.id, 8, 6)} · ${op.paymentState}`,
      });
      await refreshAll();
    } catch (err) {
      showError(err, `Failed to close mission (${mode})`);
    } finally {
      setClosingId(null);
    }
  };

  const selectMissionForPay = (mission: MissionView) => {
    setPayValidationError(null);
    setPayMissionId(mission.id);
    setPayRecipient(mission.policy.recipients[0] ?? '');
    setPayModalTarget(mission);
  };

  const renderPaymentDetailsSection = () => {
    const publicDescBytes = utf8ByteLength(payPublicDescription);
    const publicDescTooLong = publicDescBytes > 52;
    const cip20Messages = [
      'Agent-Leash',
      `operation:${payOperationId}`,
      'type:Pay',
      `description:${payPublicDescription.trim()}`,
    ];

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
            Description <small className="field-hint">Required · private by default</small>
          </span>
          <input
            type="text"
            value={payDescription}
            onChange={(e) => setPayDescription(e.target.value)}
            placeholder="e.g. Satellite imagery analysis"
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
          <span>Publish description on-chain</span>
        </label>

        {payPublishOnChain && (
          <div className="cip20-panel">
            <div className="cip20-warning" role="alert">
              Público y permanente — visible en Cardano
            </div>

            <label className="field">
              <span>
                Public description
                <small
                  className={`byte-counter ${publicDescTooLong ? 'byte-counter--error' : ''}`}
                >
                  {publicDescBytes} / 52 bytes
                </small>
              </span>
              <input
                type="text"
                value={payPublicDescription}
                onChange={(e) => setPayPublicDescription(e.target.value)}
                placeholder="e.g. Satellite imagery"
              />
            </label>

            <div className="cip20-preview">
              <div className="cip20-preview__label">CIP-20 Preview (label 674 · msg)</div>
              <ul className="cip20-preview__list">
                {cip20Messages.map((line, idx) => (
                  <li key={idx}>
                    <code>{line}</code>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}

        {payValidationError && (
          <div className="pay-error-box" role="alert">
            {payValidationError}
          </div>
        )}
      </div>
    );
  };

  const renderTreeNode = (node: MissionTreeNode): React.ReactNode => {
    const m = node.mission;
    const isActive = m.status === 'ACTIVE';
    const canDelegate = isActive && m.policy.mayDelegate && m.depth < m.policy.maxDepth;
    const canClose = m.status !== 'CLOSED';
    const depthLabel = m.depth === 0 ? 'Root' : m.depth === 1 ? 'Child' : `Depth ${m.depth}`;

    return (
      <div key={m.id} className="tree-branch">
        <div
          className={`mission-card ${payMissionId === m.id ? 'mission-card--selected' : ''}`}
          style={{ cursor: isActive ? 'pointer' : 'default' }}
          onClick={() => {
            if (!isActive) return;
            setPayMissionId(m.id);
            setPayRecipient(m.policy.recipients[0] ?? '');
          }}
        >
          <div className="mission-card__top">
            <div className="mission-card__identity">
              <span className="depth-pill">{depthLabel}</span>
              <strong className="agent-name">{m.agentId || truncateMiddle(m.agentPkh, 8, 6)}</strong>
              <code className="mono-dim" title={m.id}>
                {truncateMiddle(m.id, 8, 6)}
              </code>
            </div>
            <span className={`status-badge status-badge--${m.status.toLowerCase()}`}>
              {m.status}
            </span>
          </div>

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
              disabled={!isActive}
              onClick={() => selectMissionForPay(m)}
            >
              Pay
            </button>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              disabled={!canDelegate}
              onClick={() => openDelegateModal(m)}
              title={
                !m.policy.mayDelegate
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
              className="btn btn-sm btn-danger"
              disabled={!canClose || closingId === m.id}
              onClick={() => void handleCloseMission(m, 'sponsored')}
            >
              {closingId === m.id ? 'Closing…' : 'Close'}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-sovereign"
              disabled={!canClose || closingId === m.id}
              onClick={() => void handleCloseMission(m, 'sovereign')}
              title="Sovereign Close: fee paid by Treasury, 0 Sponsor needed"
            >
              Close (Sovereign)
            </button>
          </div>
        </div>

        {node.children.length > 0 && (
          <div className="tree-children">{node.children.map((child) => renderTreeNode(child))}</div>
        )}
      </div>
    );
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

          <label className="org-select-wrap">
            <span className="org-select-label">Org</span>
            <select
              className="org-select"
              value={orgId}
              onChange={(e) => setOrgId(e.target.value)}
              aria-label="Organization selector"
            >
              {!orgs.some((o) => o.orgId === orgId) && <option value={orgId}>{orgId}</option>}
              {orgs.map((o) => (
                <option key={o.orgId} value={o.orgId}>
                  {o.name ? `${o.name} (${o.orgId})` : o.orgId}
                </option>
              ))}
            </select>
          </label>

          <div className="owner-toggle" role="group" aria-label="Owner signing mode">
            <button
              type="button"
              className={`toggle-btn ${ownerMode === 'demo' ? 'toggle-btn--active' : ''}`}
              onClick={() => setOwnerMode('demo')}
            >
              Local Demo Owner
            </button>
            <button
              type="button"
              className={`toggle-btn ${ownerMode === 'cip30' ? 'toggle-btn--active' : ''}`}
              onClick={() => {
                setOwnerMode('cip30');
                setCip30Wallets(detectCip30Wallets());
              }}
            >
              CIP-30 Browser Wallet
            </button>
          </div>

          {ownerMode === 'cip30' && (
            <div className="wallet-bar">
              {connectedWallet ? (
                <span className="wallet-connected" title={connectedAddressHex ?? undefined}>
                  {connectedWallet} connected
                </span>
              ) : cip30Wallets.length > 0 ? (
                cip30Wallets.map((w) => (
                  <button
                    key={w.key}
                    type="button"
                    className="btn btn-sm btn-secondary"
                    onClick={() => void handleConnectWallet(w.key)}
                  >
                    Connect {w.name}
                  </button>
                ))
              ) : (
                <span className="muted-note">No CIP-30 wallet detected</span>
              )}
            </div>
          )}

          <input
            type="password"
            className="token-input"
            placeholder="Bearer token (optional)"
            value={authTokenInput}
            onChange={(e) => {
              setAuthTokenInput(e.target.value);
              setAuthToken(e.target.value);
            }}
            aria-label="In-memory API bearer token"
          />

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
        </div>
      </header>

      {banner && (
        <div className={`banner banner--${banner.kind}`}>
          <span>{banner.text}</span>
          <button type="button" className="banner-close" onClick={() => setBanner(null)}>
            ×
          </button>
        </div>
      )}

      <nav className="view-tabs" aria-label="Vistas">
        {(
          [
            ['ops', 'Operación'],
            ['owners', 'Owners'],
            ['debug', 'Debug · Wallets'],
          ] as Array<[View, string]>
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={`log-tab ${view === key ? 'log-tab--active' : ''}`}
            onClick={() => setView(key)}
          >
            {label}
          </button>
        ))}
      </nav>

      {view === 'owners' && (
        <OwnersView
          onOpenDebug={(id) => {
            setOrgId(id);
            setView('debug');
          }}
          onOrgsChanged={() => void refreshOrgs()}
          onError={showError}
          onSuccess={showSuccess}
        />
      )}

      {view === 'debug' && (
        <DebugWalletsView orgId={orgId} onError={showError} onSuccess={showSuccess} />
      )}

      {view === 'ops' && (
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
            onClick={() => setTopupModalOpen(true)}
          >
            Test Top-Up (Simulación Demo)
          </button>
        </div>

        <div className="wallets-grid">
          {/* Treasury Wallet (External · CIP-30) */}
          <div className="wallet-card">
            <div className="wallet-card__header">
              <div className="wallet-card__title">
                <h3>Treasury Wallet</h3>
                <span className="wallet-badge">External · CIP-30</span>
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
                    Low liquidity (&lt; 5 tADA free or &lt; 2 UTxOs) — run Test Top-Up to fund
                    sponsored fees &amp; concurrent collateral.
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
                  disabled={ensuringSponsor}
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

            <form className="form-grid" onSubmit={(e) => void handleCreateRoot(e)}>
              <label className="field">
                <span>Agent ID</span>
                <input
                  type="text"
                  value={rootAgentId}
                  onChange={(e) => setRootAgentId(e.target.value)}
                  placeholder="agent-alpha"
                  required
                />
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

              <label className="field">
                <span>Allowed Recipients (comma-separated addresses)</span>
                <textarea
                  rows={2}
                  value={rootRecipients}
                  onChange={(e) => setRootRecipients(e.target.value)}
                  placeholder="addr_test1..., addr_test1..."
                  required
                />
              </label>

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
                    max={manifest?.operationalCaps.maxDepth ?? 5}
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

              {ownerMode === 'cip30' && (
                <label className="field">
                  <span>Owner Return Address (optional override)</span>
                  <input
                    type="text"
                    value={rootOwnerAddress}
                    onChange={(e) => setRootOwnerAddress(e.target.value)}
                    placeholder="addr_test1... (defaults to server owner)"
                  />
                </label>
              )}

              <button type="submit" className="btn btn-primary" disabled={rootSubmitting}>
                {rootSubmitting ? 'Creating Root Mission…' : 'Create Root Mission'}
              </button>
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

            <form className="form-grid" onSubmit={(e) => void handlePay(e)}>
              <label className="field">
                <span>Source Mission</span>
                <select
                  value={payMissionId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setPayMissionId(id);
                    const found = activeMissions.find((m) => m.id === id);
                    setPayRecipient(found?.policy.recipients[0] ?? '');
                  }}
                >
                  {activeMissions.length === 0 ? (
                    <option value="">No active missions</option>
                  ) : (
                    activeMissions.map((m) => (
                      <option key={m.id} value={m.id}>
                        [{m.depth === 0 ? 'Root' : `D${m.depth}`}] {m.agentId || truncateMiddle(m.agentPkh, 6, 4)} — {formatLovelaceAsAda(m.spendable)}
                      </option>
                    ))
                  )}
                </select>
              </label>

              <label className="field">
                <span>Allowed Recipient</span>
                {selectedPayMission && selectedPayMission.policy.recipients.length > 0 ? (
                  <select
                    value={payRecipient}
                    onChange={(e) => setPayRecipient(e.target.value)}
                  >
                    {selectedPayMission.policy.recipients.map((addr) => (
                      <option key={addr} value={addr}>
                        {truncateMiddle(addr, 18, 12)}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={payRecipient}
                    onChange={(e) => setPayRecipient(e.target.value)}
                    placeholder="addr_test1..."
                  />
                )}
              </label>

              <label className="field">
                <span>
                  Amount ({payUnit === 'ada' ? 'tADA' : 'lovelace'})
                  {selectedPayMission && (
                    <small className="field-hint">
                      Cap: {formatLovelaceAsAda(selectedPayMission.policy.maxPayment)}
                    </small>
                  )}
                </span>
                <input
                  ref={payAmountRef}
                  type="text"
                  value={payAmount}
                  onChange={(e) => setPayAmount(e.target.value)}
                  placeholder={payUnit === 'ada' ? '2' : '2000000'}
                  required
                />
              </label>

              {renderPaymentDetailsSection()}

              <button
                type="submit"
                className="btn btn-primary"
                disabled={paySubmitting || !selectedPayMission}
              >
                {paySubmitting ? 'Sending Payment…' : 'Send Direct Payment'}
              </button>
            </form>
          </div>
        </section>

        {/* Center/Right Column: Mission Hierarchy Tree + Exposure & Operations */}
        <section className="column-stack">
          <div className="panel">
            <div className="panel-header">
              <h2>Mission Hierarchy Tree</h2>
              <span className="count-pill">{missions.length} total</span>
            </div>

            {missionTree.length === 0 ? (
              <div className="empty-state">
                No missions found yet. Create a Root Mission on the left to initialize an on-chain
                spending leash.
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

            <div className="exposure-summary">
              <div className="stat-box">
                <span className="metric-label">Total Reserved</span>
                <strong className="stat-value">
                  {formatLovelaceAsAda(computedExposure.totalReserved)}
                </strong>
              </div>
              <div className="stat-box">
                <span className="metric-label">Total Spendable</span>
                <strong className="stat-value stat-value--accent">
                  {formatLovelaceAsAda(computedExposure.totalSpendable)}
                </strong>
              </div>
              <div className="stat-box">
                <span className="metric-label">Active Missions</span>
                <strong className="stat-value">{computedExposure.activeMissions}</strong>
              </div>
            </div>

            {computedExposure.byAgent.length > 0 && (
              <div className="sub-section">
                <h3>Per-Agent Exposure</h3>
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Agent</th>
                        <th>Active</th>
                        <th>Reserved</th>
                        <th>Spendable</th>
                      </tr>
                    </thead>
                    <tbody>
                      {computedExposure.byAgent.map((row) => (
                        <tr key={row.agentId}>
                          <td>{row.agentId}</td>
                          <td>{row.activeMissions}</td>
                          <td>{formatLovelaceAsAda(row.reserved)}</td>
                          <td>{formatLovelaceAsAda(row.spendable)}</td>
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
                        {fees.slice(0, 20).map((f) => (
                          <tr key={f.id}>
                            <td>
                              <span className="op-kind">{f.costType}</span>
                            </td>
                            <td title={formatLovelaceExact(f.feeLovelace)}>
                              {formatLovelaceAsAda(f.feeLovelace)}
                            </td>
                            <td>
                              <span className={`op-state op-state--${f.status.toLowerCase()}`}>
                                {f.status}
                              </span>
                            </td>
                            <td>
                              <code className="mono-dim" title={f.operationId}>
                                {truncateMiddle(f.operationId, 6, 4)}
                              </code>
                            </td>
                            <td>
                              <code className="mono-dim" title={f.txHash}>
                                {truncateMiddle(f.txHash, 8, 6)}
                              </code>
                            </td>
                            <td className="mono-dim">
                              {new Date(f.createdAt).toLocaleTimeString()}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ))}

              {logTab === 'topups' &&
                (topups.length === 0 ? (
                  <div className="empty-state">No test top-ups recorded for {orgId} yet.</div>
                ) : (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Treasury</th>
                          <th>Sponsor</th>
                          <th>Sim. Total (USD)</th>
                          <th>State</th>
                          <th>TxHash</th>
                          <th>Created</th>
                        </tr>
                      </thead>
                      <tbody>
                        {topups.slice(0, 20).map((t) => {
                          const baseUsd = (t.simulatedUsdCents / 100).toFixed(2);
                          const markupUsd = (t.simulatedMarkupCents / 100).toFixed(2);
                          const totalUsd = (
                            (t.simulatedUsdCents + t.simulatedMarkupCents) /
                            100
                          ).toFixed(2);
                          return (
                            <tr key={t.topupId}>
                              <td title={formatLovelaceExact(t.treasuryLovelace)}>
                                {formatLovelaceAsAda(t.treasuryLovelace)}
                              </td>
                              <td title={formatLovelaceExact(t.sponsorLovelace)}>
                                {formatLovelaceAsAda(t.sponsorLovelace)}
                              </td>
                              <td title={`Base $${baseUsd} + 20% Recargo $${markupUsd} (SIMULACIÓN)`}>
                                ${totalUsd}
                              </td>
                              <td>
                                <span className={`op-state op-state--${t.status.toLowerCase()}`}>
                                  {t.status}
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
        <div className="modal-backdrop" role="dialog" aria-modal="true">
          <div className="modal-card">
            <div className="panel-header">
              <div>
                <h2>Delegate Sub-Missions (1–4)</h2>
                <p className="subtitle">
                  Parent: {delegateTarget.agentId || truncateMiddle(delegateTarget.agentPkh, 8, 6)}{' '}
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
                        <span>Agent ID <small className="field-hint">(ej. B-1, A, B, C...)</small></span>
                        <input
                          type="text"
                          value={draft.agentId}
                          onChange={(e) =>
                            setChildDrafts((prev) =>
                              prev.map((c) =>
                                c.key === draft.key ? { ...c, agentId: e.target.value } : c,
                              ),
                            )
                          }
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
                  <button type="submit" className="btn btn-primary" disabled={delegateSubmitting}>
                    {delegateSubmitting ? 'Delegating…' : 'Confirm Delegation'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Direct Payment Modal */}
      {payModalTarget && (
        <div className="modal-backdrop" role="dialog" aria-modal="true">
          <div className="modal-card">
            <div className="panel-header">
              <div>
                <h2>Direct Payment</h2>
                <p className="subtitle">
                  Mission: {payModalTarget.agentId || truncateMiddle(payModalTarget.agentPkh, 8, 6)}{' '}
                  · Spendable: {formatLovelaceAsAda(payModalTarget.spendable)} · Cap:{' '}
                  {formatLovelaceAsAda(payModalTarget.policy.maxPayment)}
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

            <form onSubmit={(e) => void handlePay(e)} className="form-grid">
              <label className="field">
                <span>Allowed Recipient</span>
                {payModalTarget.policy.recipients.length > 0 ? (
                  <select
                    value={payRecipient}
                    onChange={(e) => setPayRecipient(e.target.value)}
                  >
                    {payModalTarget.policy.recipients.map((addr) => (
                      <option key={addr} value={addr}>
                        {truncateMiddle(addr, 18, 12)}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="text"
                    value={payRecipient}
                    onChange={(e) => setPayRecipient(e.target.value)}
                    placeholder="addr_test1..."
                  />
                )}
              </label>

              <label className="field">
                <span>
                  Amount ({payUnit === 'ada' ? 'tADA' : 'lovelace'})
                  <small className="field-hint">
                    Cap: {formatLovelaceAsAda(payModalTarget.policy.maxPayment)}
                  </small>
                </span>
                <input
                  type="text"
                  value={payAmount}
                  onChange={(e) => setPayAmount(e.target.value)}
                  placeholder={payUnit === 'ada' ? '2' : '2000000'}
                  autoFocus
                  required
                />
              </label>

              {renderPaymentDetailsSection()}

              <div className="modal-footer">
                <div />
                <div className="modal-footer__right">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setPayModalTarget(null)}
                  >
                    Cancel
                  </button>
                  <button type="submit" className="btn btn-primary" disabled={paySubmitting}>
                    {paySubmitting ? 'Sending Payment…' : 'Send Direct Payment'}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Test Top-Up (Simulación Demo) Modal */}
      {topupModalOpen && (() => {
        const tLov = parseNonNegativeAdaToLovelace(topupTreasuryAda) ?? '0';
        const sLov = parseNonNegativeAdaToLovelace(topupSponsorAda) ?? '0';
        const totalAda = Number(BigInt(tLov) + BigInt(sLov)) / 1_000_000;
        const baseUsd = totalAda * 0.5;
        const markupUsd = baseUsd * 0.2;
        const totalUsd = baseUsd + markupUsd;

        return (
          <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Test Top-Up">
            <div className="modal-card">
              <div className="panel-header">
                <div>
                  <h2>Test Top-Up (Simulación Demo)</h2>
                  <p className="subtitle">
                    Org: <strong>{orgId}</strong> · Faucet/Distributor transfer on test network
                  </p>
                </div>
              </div>

              <form onSubmit={(e) => void handleTopUpSubmit(e)} className="form-grid">
                <div className="field-row">
                  <label className="field">
                    <span>Treasury (tADA)</span>
                    <input
                      type="text"
                      value={topupTreasuryAda}
                      onChange={(e) => setTopupTreasuryAda(e.target.value)}
                      placeholder="50"
                      required
                    />
                  </label>

                  <label className="field">
                    <span>Sponsor (tADA)</span>
                    <input
                      type="text"
                      value={topupSponsorAda}
                      onChange={(e) => setTopupSponsorAda(e.target.value)}
                      placeholder="10"
                      required
                    />
                  </label>
                </div>

                <div className="topup-calc-box">
                  <div className="topup-calc-row">
                    <span>Total tADA</span>
                    <span>{totalAda.toLocaleString(undefined, { maximumFractionDigits: 6 })} tADA</span>
                  </div>
                  <div className="topup-calc-row">
                    <span>Base USD @ $0.50/ADA</span>
                    <span>${baseUsd.toFixed(2)}</span>
                  </div>
                  <div className="topup-calc-row">
                    <span>20% Recargo</span>
                    <span>+${markupUsd.toFixed(2)}</span>
                  </div>
                  <div className="topup-calc-total">
                    <span>Total USD — SIMULACIÓN</span>
                    <span>${totalUsd.toFixed(2)} USD</span>
                  </div>
                </div>

                <div className="modal-footer">
                  <span className="muted-note">Refreshes both wallet cards immediately on submit.</span>
                  <div className="modal-footer__right">
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setTopupModalOpen(false)}
                    >
                      Cancel
                    </button>
                    <button type="submit" className="btn btn-primary" disabled={topupSubmitting}>
                      {topupSubmitting ? 'Submitting…' : 'Submit Test Top-Up'}
                    </button>
                  </div>
                </div>
              </form>
            </div>
          </div>
        );
      })()}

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
