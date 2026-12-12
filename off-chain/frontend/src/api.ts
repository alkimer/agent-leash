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

// MVP: the dashboard sends no token. The local Vite proxy adds the admin token server-side
// (vite.config.ts), so nothing secret lives in the browser. Clear any token saved by older builds.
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

  async createRootMission(orgId: string, payload: RootRequest): Promise<CreateRootResponse> {
    const qs = `?orgId=${encodeURIComponent(orgId)}`;
    return request<CreateRootResponse>(`/api/missions/root${qs}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async delegateMission(missionId: MissionId, payload: DelegateRequest): Promise<DelegateResponse> {
    return request<DelegateResponse>(
      `/api/missions/${encodeURIComponent(missionId)}/delegate`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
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

  async createTestTopUp(payload: TopUpRequest): Promise<TopUpRecord> {
    const res = await request<TopUpRecord | { topup: TopUpRecord }>('/api/admin/test-topups', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return 'topup' in res ? res.topup : res;
  },

  // --- Organizations (owners), credentials & debug (ADR-001 phase 1)
  listOrgs(includeArchived = false): Promise<OrgSummary[]> {
    return request<OrgSummary[]>(`/api/orgs${includeArchived ? '?includeArchived=true' : ''}`);
  },

  createOrg(orgId: string, name: string): Promise<CreateOrgResponse> {
    return request<CreateOrgResponse>('/api/orgs', {
      method: 'POST',
      body: JSON.stringify({ orgId, name }),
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
