import type {
  ApiError,
  ClientWalletsView,
  CloseRequest,
  CreateAgentResponse,
  CreateOrgResponse,
  IssuedCredential,
  McpConfig,
  OrgDebugView,
  OrgSummary,
  DelegateRequest,
  ExposureResponse,
  FeeRecord,
  HealthResponse,
  LinkOwnerWalletRequest,
  MissionId,
  MissionView,
  Network,
  NetworkManifest,
  Operation,
  OwnerWalletRecord,
  PayRequest,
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

let inMemoryAuthToken = '';

export function setAuthToken(token: string): void {
  inMemoryAuthToken = token.trim();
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
  if (inMemoryAuthToken.length > 0) {
    headers['Authorization'] = `Bearer ${inMemoryAuthToken}`;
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

  async getMissions(rootId?: MissionId): Promise<MissionView[]> {
    const qs = rootId ? `?rootId=${encodeURIComponent(rootId)}` : '';
    const res = await request<MissionView[] | { missions: MissionView[] }>(`/api/missions${qs}`);
    return Array.isArray(res) ? res : res.missions;
  },

  async createRootMission(payload: RootRequest): Promise<Operation> {
    const res = await request<Operation | { operation: Operation }>('/api/missions/root', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    return 'operation' in res ? res.operation : res;
  },

  async delegateMission(missionId: MissionId, payload: DelegateRequest): Promise<Operation> {
    const res = await request<Operation | { operation: Operation }>(
      `/api/missions/${encodeURIComponent(missionId)}/delegate`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
    return 'operation' in res ? res.operation : res;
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

  getExposure(agentId?: string): Promise<ExposureResponse> {
    const qs = agentId ? `?agentId=${encodeURIComponent(agentId)}` : '';
    return request<ExposureResponse>(`/api/exposure${qs}`);
  },

  getOperations(missionId?: MissionId): Promise<Operation[]> {
    const qs = missionId ? `?missionId=${encodeURIComponent(missionId)}` : '';
    return request<Operation[]>(`/api/operations${qs}`);
  },

  getOwnerWallets(orgId: string): Promise<ClientWalletsView> {
    const qs = `?orgId=${encodeURIComponent(orgId)}`;
    return request<ClientWalletsView>(`/api/owner/wallets${qs}`);
  },

  linkOwnerWallet(orgId: string, payload: LinkOwnerWalletRequest): Promise<OwnerWalletRecord> {
    const qs = `?orgId=${encodeURIComponent(orgId)}`;
    return request<OwnerWalletRecord>(`/api/owner/wallets/link${qs}`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  ensureSponsor(orgId: string, network?: Network): Promise<ClientWalletsView['sponsor']> {
    const qs = `?orgId=${encodeURIComponent(orgId)}`;
    return request<ClientWalletsView['sponsor']>(`/api/owner/sponsor/ensure${qs}`, {
      method: 'POST',
      body: JSON.stringify(network ? { network } : {}),
    });
  },

  async getOwnerFees(orgId: string): Promise<FeeRecord[]> {
    const qs = `?orgId=${encodeURIComponent(orgId)}`;
    const res = await request<FeeRecord[] | { fees: FeeRecord[] }>(`/api/owner/fees${qs}`);
    return Array.isArray(res) ? res : res.fees;
  },

  async getOwnerTopUps(orgId: string): Promise<TopUpRecord[]> {
    const qs = `?orgId=${encodeURIComponent(orgId)}`;
    const res = await request<TopUpRecord[] | { topups: TopUpRecord[] }>(`/api/owner/topups${qs}`);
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

  rotateOwnerCredential(orgId: string): Promise<IssuedCredential> {
    return request<IssuedCredential>(`/api/orgs/${encodeURIComponent(orgId)}/owner-credential`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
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

  getOrgDebug(orgId: string): Promise<OrgDebugView> {
    return request<OrgDebugView>(`/api/orgs/${encodeURIComponent(orgId)}/debug`);
  },
};
