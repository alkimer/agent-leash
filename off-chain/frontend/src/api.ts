import type {
  ApiError,
  CascadeProgress,
  ClientWalletsView,
  CloseRequest,
  CreateAgentResponse,
  CreateOrgResponse,
  CreateRootResponse,
  CustodyWalletsView,
  DelegateRequest,
  DelegateResponse,
  DistributorView,
  ExposureResponse,
  FeeRecord,
  GeneratedProviderWallet,
  HealthResponse,
  HouseWalletTransactionsView,
  IssuedCredential,
  LinkOwnerWalletRequest,
  McpConfig,
  MissionId,
  MissionView,
  Network,
  NetworkManifest,
  Operation,
  OperationReviewClassification,
  OrgDebugView,
  OrgSummary,
  OwnerWalletRecord,
  PayRequest,
  ProviderRecord,
  Result,
  RootRequest,
  TopUpRecord,
  TopUpRequest,
} from './types';

export class ApiClientError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly status: number;

  constructor(err: ApiError, status: number) {
    super(err.message);
    this.name = 'ApiClientError';
    this.code = err.code;
    this.retryable = err.retryable;
    this.status = status;
  }
}

// Operator credentials are supplied explicitly, scoped to this page's lifetime.
let sessionToken = '';
export function setSessionToken(value: string): void {
  sessionToken = value.trim();
}
export function hasSessionToken(): boolean {
  return sessionToken.length > 0;
}

try {
  sessionStorage.removeItem('agent-leash.api-token');
} catch {
  // storage unavailable
}
function isResultEnvelope<T>(payload: unknown): payload is Result<T> {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    'ok' in payload &&
    typeof (payload as { ok: unknown }).ok === 'boolean' &&
    ('data' in payload || 'error' in payload)
  );
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (sessionToken) headers.Authorization = 'Bearer ' + sessionToken;
  if (init?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(path, {
    ...init,
    headers: {
      ...headers,
      ...(init?.headers as Record<string, string> | undefined),
    },
  });

  const text = await res.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (!res.ok) {
        throw new ApiClientError(
          {
            code: 'HTTP_ERROR',
            message: `HTTP ${res.status}: ${text.slice(0, 160)}`,
            retryable: res.status >= 500,
          },
          res.status,
        );
      }
      throw new ApiClientError(
        {
          code: 'INVALID_JSON',
          message: 'Server returned non-JSON response',
          retryable: false,
        },
        res.status,
      );
    }
  }

  if (isResultEnvelope<T>(parsed)) {
    if (parsed.ok) {
      return parsed.data;
    }
    throw new ApiClientError(parsed.error, res.status);
  }

  if (!res.ok) {
    const errObj =
      typeof parsed === 'object' && parsed !== null && 'error' in parsed
        ? (parsed as { error: Partial<ApiError> }).error
        : null;
    const message =
      errObj?.message ??
      (typeof parsed === 'object' && parsed !== null && 'message' in parsed
        ? String((parsed as { message: unknown }).message)
        : `HTTP ${res.status}`);
    throw new ApiClientError(
      {
        code: errObj?.code ?? 'HTTP_ERROR',
        message,
        retryable: errObj?.retryable ?? res.status >= 500,
      },
      res.status,
    );
  }

  return parsed as T;
}

// One pending command per organization and target, shared by both dashboards.
// No response or credential is cached. Keep the original expiry on an explicit retry.
const busyKeys = new Set<string>();
const terminal = (state: string) => ['CONFIRMED','FAILED','REJECTED','EXPIRED'].includes(state);
function intentKey(network: string, org: string, target: string) {
  return 'agent-leash.pending.' + JSON.stringify([network, org, target]);
}

type MissionCommand = RootRequest | DelegateRequest;
async function runMissionCommand<P extends MissionCommand, T>(
  key: string, payload: P, submit: (frozen: P) => Promise<T>, operation: (result: T) => Operation,
): Promise<T> {
  if (busyKeys.has(key)) throw new Error('Hay una solicitud en curso.');
  const previous = sessionStorage.getItem(key);
  const frozen: P = previous ? JSON.parse(previous) : payload;
  const id = frozen.operationId;
  busyKeys.add(key);
  try {
    if (previous) {
      let op: Operation | undefined;
      try {
        op = await api.getOperation(id);
      } catch (error) {
        // GET hides inaccessible IDs as well. Never generate another identifier on absence.
        if (!(error instanceof ApiClientError && error.code === 'VALIDATION_ERROR' &&
              error.message === `Operation '${id}' not found`)) throw error;
      }
      if (op) {
        if (terminal(op.paymentState)) sessionStorage.removeItem(key);
        throw new Error(`Orden anterior ${id} · ${op.paymentState}. No se envió otra orden. Revisá el registro antes de continuar.`);
      }
      if (!window.confirm(`No se encontró la operación ${id}. ¿Reenviar exactamente la solicitud original con el mismo identificador y vencimiento? Los cambios del formulario se descartan.`)) {
        throw new Error('Se conservó la solicitud original.');
      }
    }
    sessionStorage.setItem(key, JSON.stringify(frozen));
    const result = await submit(frozen);
    if (terminal(operation(result).paymentState)) sessionStorage.removeItem(key);
    return result;
  } catch (err) {
    if (err instanceof ApiClientError && !previous && [400,401,403,404,422].includes(err.status)) {
      sessionStorage.removeItem(key);
      throw err;
    }
    if (sessionStorage.getItem(key)) {
      throw new Error(`Operación ${id} pendiente. Consultá su estado antes de continuar. ${err instanceof Error ? err.message : ''}`);
    }
    throw err;
  } finally {
    busyKeys.delete(key);
  }
}

/** Reload recovery only reads existing UUIDs and never issues a second command. */
export async function recoverMissionCommands(network: string, org: string): Promise<string[]> {
  const labels: string[] = [];
  const prefix = 'agent-leash.pending.' + JSON.stringify([network, org]).slice(0, -1) + ',';
  for (const key of Object.keys(sessionStorage).filter(k => k.startsWith(prefix))) {
    if (busyKeys.has(key)) continue;
    const saved = sessionStorage.getItem(key);
    if (!saved) continue;
    try {
      const { operationId, topupId } = JSON.parse(saved);
      if (topupId) {
        const record = (await api.getClientTopUps(org)).find(r => r.topupId === topupId);
        const status = record?.state ?? record?.status;
        if (status && terminal(status) && sessionStorage.getItem(key) === saved) sessionStorage.removeItem(key);
        labels.push(`Recarga ${topupId} · ${status ?? 'pendiente'}`);
      } else if (operationId) {
        const op = await api.getOperation(operationId);
        if (terminal(op.paymentState) && sessionStorage.getItem(key) === saved) sessionStorage.removeItem(key);
        labels.push(`${op.kind} ${operationId} · ${op.paymentState}`);
      }
    } catch {
      labels.push('Queda una orden pendiente de consulta. Conservamos su identificador.');
    }
  }
  return labels;
}

export const api = {
  getHealth(): Promise<HealthResponse> {
    return request<HealthResponse>('/api/health');
  },

  getManifest(): Promise<NetworkManifest> {
    return request<NetworkManifest>('/api/manifest');
  },

  async getMissions(rootId?: MissionId, orgId?: string): Promise<MissionView[]> {
    const params = new URLSearchParams();
    if (rootId) params.set('rootId', rootId);
    if (orgId) params.set('orgId', orgId);
    const qs = params.size > 0 ? `?${params.toString()}` : '';
    const res = await request<MissionView[] | { missions: MissionView[] }>(`/api/missions${qs}`);
    return Array.isArray(res) ? res : res.missions;
  },

  async createRootMission(orgId: string, payload: RootRequest, network = 'devnet'): Promise<CreateRootResponse> {
    return runMissionCommand(intentKey(network, orgId, 'root'), payload,
      frozen => request<CreateRootResponse>(`/api/missions/root?orgId=${encodeURIComponent(orgId)}`, {
        method: 'POST', body: JSON.stringify(frozen),
      }), result => result.operation);
  },

  async delegateMission(missionId: MissionId, payload: DelegateRequest, orgId = '', network = 'devnet'): Promise<DelegateResponse> {
    return runMissionCommand(intentKey(network, orgId, 'delegate:' + missionId), payload,
      frozen => request<DelegateResponse>(`/api/missions/${encodeURIComponent(missionId)}/delegate`, {
        method: 'POST', body: JSON.stringify(frozen),
      }), result => result);
  },

  rotateMissionToken(
    missionId: MissionId,
  ): Promise<{
    missionId: MissionId;
    name?: string;
    missionToken: string;
    missionCredential: IssuedCredential;
    mcpConfig: McpConfig;
  }> {
    return request(`/api/missions/${encodeURIComponent(missionId)}/token`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  revokeMissionToken(
    missionId: MissionId,
  ): Promise<{ missionId: MissionId; revokedCount: number }> {
    return request(`/api/missions/${encodeURIComponent(missionId)}/token/revoke`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  async payFromMission(missionId: MissionId, payload: PayRequest): Promise<Operation> {
    const res = await request<Operation | { operation: Operation }>(
      `/api/missions/${encodeURIComponent(missionId)}/pay`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
    return 'operation' in res ? res.operation : res;
  },

  async closeMission(missionId: MissionId, payload: CloseRequest): Promise<Operation> {
    const res = await request<Operation | { operation: Operation }>(
      `/api/missions/${encodeURIComponent(missionId)}/close`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
    return 'operation' in res ? res.operation : res;
  },

  getExposure(agentId?: string, orgId?: string): Promise<ExposureResponse> {
    const params = new URLSearchParams();
    if (agentId) params.set('agentId', agentId);
    if (orgId) params.set('orgId', orgId);
    const qs = params.size > 0 ? `?${params.toString()}` : '';
    return request<ExposureResponse>(`/api/exposure${qs}`);
  },

  /**
   * Read-only status of a single operation (AL-30): recovers `paymentState`,
   * `txHash` and amounts for an order whose response was UNKNOWN or lost,
   * without ever repeating the write.
   */
  getOperation(operationId: string): Promise<Operation> {
    return request<Operation>(`/api/operations/${encodeURIComponent(operationId)}`);
  },

  getOperations(missionId?: MissionId, orgId?: string): Promise<Operation[]> {
    const params = new URLSearchParams();
    if (missionId) params.set('missionId', missionId);
    if (orgId) params.set('orgId', orgId);
    const qs = params.size > 0 ? `?${params.toString()}` : '';
    return request<Operation[]>(`/api/operations${qs}`);
  },

  getCloseCascades(orgId?: string): Promise<CascadeProgress[]> {
    const qs = orgId ? `?orgId=${encodeURIComponent(orgId)}` : '';
    return request<CascadeProgress[]>(`/api/close-cascades${qs}`);
  },

  getOperationReview(orgId?: string): Promise<OperationReviewClassification> {
    const qs = orgId ? `?orgId=${encodeURIComponent(orgId)}` : '';
    return request<OperationReviewClassification>(`/api/operations/review${qs}`);
  },

  getClientWallets(orgId: string): Promise<ClientWalletsView> {
    const qs = `?orgId=${encodeURIComponent(orgId)}`;
    return request<ClientWalletsView>(`/api/client/wallets${qs}`);
  },

  linkClientTreasury(orgId: string, payload: LinkOwnerWalletRequest): Promise<OwnerWalletRecord> {
    const qs = `?orgId=${encodeURIComponent(orgId)}`;
    return request<OwnerWalletRecord>(`/api/client/wallets/link${qs}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  ensureSponsor(orgId: string, network?: Network): Promise<ClientWalletsView['sponsor']> {
    const qs = `?orgId=${encodeURIComponent(orgId)}`;
    return request<ClientWalletsView['sponsor']>(`/api/client/sponsor/ensure${qs}`, {
      method: 'POST',
      body: JSON.stringify(network ? { network } : {}),
    });
  },

  async getClientFees(orgId: string): Promise<FeeRecord[]> {
    const qs = `?orgId=${encodeURIComponent(orgId)}`;
    const res = await request<FeeRecord[] | { fees: FeeRecord[] }>(`/api/client/fees${qs}`);
    return Array.isArray(res) ? res : res.fees;
  },

  async getClientTopUps(orgId: string): Promise<TopUpRecord[]> {
    const qs = `?orgId=${encodeURIComponent(orgId)}`;
    const res = await request<TopUpRecord[] | { topups: TopUpRecord[] }>(`/api/client/topups${qs}`);
    return Array.isArray(res) ? res : res.topups;
  },

  async createTestTopUp(payload: TopUpRequest, network = 'devnet'): Promise<TopUpRecord> {
    const key = intentKey(network, payload.orgId, 'topup');
    if (busyKeys.has(key)) throw new Error('Recarga en curso.');
    const saved = sessionStorage.getItem(key);
    const frozen: TopUpRequest = saved ? JSON.parse(saved) : payload;
    if (saved && JSON.stringify({ ...payload, topupId: frozen.topupId }) !== saved) {
      throw new Error(`Recarga pendiente ${frozen.topupId}. Revisá la recarga anterior antes de cambiar el importe o destino.`);
    }
    sessionStorage.setItem(key, JSON.stringify(frozen));
    busyKeys.add(key);
    try {
      const res = await request<TopUpRecord | { topup: TopUpRecord }>('/api/admin/test-topups', {
        method: 'POST', body: JSON.stringify(frozen),
      });
      const record = 'topup' in res ? res.topup : res;
      if (terminal(record.state ?? record.status)) sessionStorage.removeItem(key);
      return record;
    } catch (err) {
      if (!saved && err instanceof ApiClientError && [400,401,403,404,422].includes(err.status)) {
        sessionStorage.removeItem(key);
        throw err;
      }
      throw new Error(`Recarga ${frozen.topupId} sin confirmar. Volvé a consultar con el mismo importe y destino.`);
    } finally {
      busyKeys.delete(key);
    }
  },

  // --- Organizations (owners), credentials & debug (ADR-001 phase 1)
  listOrgs(includeArchived = false): Promise<OrgSummary[]> {
    return request<OrgSummary[]>(`/api/orgs${includeArchived ? '?includeArchived=true' : ''}`);
  },

  /** The service generates the client id from the name. */
  createOrg(name: string): Promise<CreateOrgResponse> {
    return request<CreateOrgResponse>('/api/orgs', {
      method: 'POST',
      body: JSON.stringify({ name }),
    });
  },

  archiveOrg(orgId: string, force = false): Promise<{ org: OrgSummary; warnings: string[] }> {
    return request(`/api/orgs/${encodeURIComponent(orgId)}/archive`, {
      method: 'POST',
      body: JSON.stringify(force ? { force: true } : {}),
    });
  },

  rotateClientCredential(orgId: string): Promise<IssuedCredential & { mcpConfig?: McpConfig }> {
    return request<IssuedCredential & { mcpConfig?: McpConfig }>(
      `/api/orgs/${encodeURIComponent(orgId)}/client-credential`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  },

  createOrgAgent(orgId: string, agentId: string): Promise<CreateAgentResponse> {
    return request<CreateAgentResponse>(`/api/orgs/${encodeURIComponent(orgId)}/agents`, {
      method: 'POST',
      body: JSON.stringify({ agentId }),
    });
  },

  rotateAgentCredential(
    orgId: string,
    agentId: string,
  ): Promise<{ agentCredential: IssuedCredential; mcpConfig: McpConfig }> {
    return request(
      `/api/orgs/${encodeURIComponent(orgId)}/agents/${encodeURIComponent(agentId)}/credential`,
      { method: 'POST', body: JSON.stringify({}) },
    );
  },

  /** Distributor (Agent-Leash tADA stock); 404 in memory mode → caller treats as absent. */
  getDistributor(): Promise<DistributorView> {
    return request<DistributorView>('/api/admin/distributor');
  },

  /** Every real wallet (Agent-Leash's and clients') with on-chain balance. Preprod only. */
  getCustodyWallets(): Promise<CustodyWalletsView> {
    return request<CustodyWalletsView>('/api/admin/wallets');
  },

  /** Transaction history for Agent-Leash house wallets (distributor + any secondary house wallets). */
  getHouseWalletTransactions(address?: string): Promise<HouseWalletTransactionsView> {
    const qs = address ? `?address=${encodeURIComponent(address)}` : '';
    return request<HouseWalletTransactionsView>(`/api/admin/house-wallets/transactions${qs}`);
  },

  /** Agents that can receive budget (on preprod: real HD agents only), with their organization. */
  listAgents(): Promise<Array<{ agentId: string; keyHash: string; address: string; orgId?: string | null }>> {
    return request('/api/agents');
  },

  getOrgDebug(orgId: string): Promise<OrgDebugView> {
    return request<OrgDebugView>(`/api/orgs/${encodeURIComponent(orgId)}/debug`);
  },

  // --- Providers (ABM de proveedores)
  listProviders(): Promise<ProviderRecord[]> {
    return request<ProviderRecord[]>('/api/providers');
  },

  createProvider(input: {
    name: string;
    description: string;
    walletAddress: string;
    serviceUrl?: string;
    category?: string;
  }): Promise<ProviderRecord> {
    return request<ProviderRecord>('/api/providers', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  updateProvider(
    providerId: string,
    patch: {
      name?: string;
      description?: string;
      walletAddress?: string;
      serviceUrl?: string | null;
      category?: string | null;
    },
  ): Promise<ProviderRecord> {
    return request<ProviderRecord>(`/api/providers/${encodeURIComponent(providerId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  deleteProvider(providerId: string): Promise<{ providerId: string; deleted: boolean }> {
    return request<{ providerId: string; deleted: boolean }>(
      `/api/providers/${encodeURIComponent(providerId)}`,
      { method: 'DELETE' },
    );
  },

  generateProviderWallet(): Promise<GeneratedProviderWallet> {
    return request<GeneratedProviderWallet>('/api/providers/generate-wallet', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },
};
