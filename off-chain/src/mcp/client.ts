/**
 * C06 — HTTP client for Agent-Leash REST API (used by MCP stdio and Streamable HTTP servers).
 * Never stores private keys, never builds/signs CBOR, never writes to stdout.
 */

import type {
  Address,
  ApiError,
  ChildRequest,
  ClientWalletsView,
  Lovelace,
  MissionId,
  MissionStatus,
  MissionView,
  Operation,
  OperationDetails,
  Policy,
  Result,
  RiskExposureSummary,
} from '../shared/index.js';

export interface McpApiClientConfig {
  apiUrl: string;
  token?: string;
  /** Legacy alias for `token`. */
  agentToken?: string;
  orgId?: string;
  agentLabel?: string;
}

export class AgentLeashApiClient {
  private readonly baseUrl: string;
  private readonly token?: string;
  private readonly orgId?: string;
  private readonly agentLabel?: string;

  constructor(config: McpApiClientConfig) {
    this.baseUrl = config.apiUrl.replace(/\/+$/, '');
    this.token = (config.token ?? config.agentToken)?.trim() || undefined;
    this.orgId = config.orgId?.trim() || undefined;
    this.agentLabel = config.agentLabel?.trim() || undefined;
  }

  private async request<T>(
    path: string,
    init?: RequestInit,
  ): Promise<Result<T>> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (init?.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (this.token) {
      headers['Authorization'] = `Bearer ${this.token}`;
    }
    if (this.orgId) {
      headers['x-org-id'] = this.orgId;
    }
    if (this.agentLabel) {
      headers['x-agent-label'] = this.agentLabel;
    }

    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          ...headers,
          ...(init?.headers as Record<string, string> | undefined),
        },
      });
    } catch (error) {
      return {
        ok: false,
        error: {
          code: 'CHAIN_UNAVAILABLE',
          message:
            error instanceof Error
              ? `Failed to reach Agent-Leash API: ${error.message}`
              : 'Failed to reach Agent-Leash API',
          retryable: true,
        },
      };
    }

    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      return {
        ok: false,
        error: {
          code: 'HTTP_ERROR',
          message: `Invalid JSON response from API (HTTP ${res.status})`,
          retryable: res.status >= 500,
        },
      };
    }

    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'ok' in parsed &&
      typeof (parsed as { ok: unknown }).ok === 'boolean'
    ) {
      return parsed as Result<T>;
    }

    if (!res.ok) {
      const errObj =
        typeof parsed === 'object' && parsed !== null && 'error' in parsed
          ? (parsed as { error: Partial<ApiError> }).error
          : undefined;
      return {
        ok: false,
        error: {
          code: errObj?.code ?? 'HTTP_ERROR',
          message: errObj?.message ?? `HTTP ${res.status}`,
          retryable: errObj?.retryable ?? res.status >= 500,
        },
      };
    }

    return { ok: true, data: parsed as T };
  }

  async whoami(): Promise<Result<{ kind: string; orgId?: string; missionId?: string; rootId?: string }>> {
    return this.request('/auth/whoami');
  }

  async getMissions(
    rootId?: MissionId,
    status?: MissionStatus,
  ): Promise<Result<{ missions: MissionView[]; tree: unknown[] }>> {
    const params = new URLSearchParams();
    if (rootId) params.set('rootId', rootId);
    if (status) params.set('status', status);
    const qs = params.size > 0 ? `?${params.toString()}` : '';
    return this.request(`/missions${qs}`);
  }

  async getMission(missionId: MissionId): Promise<Result<MissionView>> {
    return this.request(`/missions/${encodeURIComponent(missionId)}`);
  }

  async getExposure(agentId?: string): Promise<Result<RiskExposureSummary>> {
    const qs = agentId ? `?agentId=${encodeURIComponent(agentId)}` : '';
    return this.request(`/exposure${qs}`);
  }

  async getClientWallets(): Promise<Result<ClientWalletsView>> {
    return this.request('/client/wallets');
  }

  async createRootMission(params: {
    operationId: string;
    name?: string;
    amount: Lovelace;
    policy: Policy;
    ownerAddress?: Address;
    details?: OperationDetails;
  }): Promise<
    Result<{
      operation: Operation;
      mission: MissionView | null;
      missionToken?: string;
      missionCredential?: unknown;
      mcpConfig?: unknown;
    }>
  > {
    return this.request('/missions/root', {
      method: 'POST',
      body: JSON.stringify({
        operationId: params.operationId,
        ...(params.ownerAddress ? { ownerAddress: params.ownerAddress } : {}),
        ...(params.name ? { name: params.name } : {}),
        amount: params.amount,
        policy: params.policy,
        ...(params.details ? { details: params.details } : {}),
      }),
    });
  }

  async closeMission(params: {
    missionId: MissionId;
    operationId: string;
    details?: OperationDetails;
    async?: boolean;
  }): Promise<Result<Operation>> {
    return this.request(`/missions/${encodeURIComponent(params.missionId)}/close`, {
      method: 'POST',
      body: JSON.stringify({
        operationId: params.operationId,
        ...(params.async !== undefined ? { async: params.async } : {}),
        ...(params.details ? { details: params.details } : {}),
      }),
    });
  }

  async revokeMissionToken(missionId: MissionId): Promise<Result<{ missionId: MissionId; revokedCount: number }>> {
    return this.request(`/missions/${encodeURIComponent(missionId)}/token/revoke`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  async rotateMissionToken(
    missionId: MissionId,
  ): Promise<Result<{ missionId: MissionId; missionToken: string; missionCredential: unknown; mcpConfig: unknown }>> {
    return this.request(`/missions/${encodeURIComponent(missionId)}/token`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  async delegateBudget(params: {
    missionId: MissionId;
    operationId: string;
    children: ChildRequest[];
    details?: OperationDetails;
  }): Promise<Result<Operation & { childMissions?: unknown[] }>> {
    return this.request(
      `/missions/${encodeURIComponent(params.missionId)}/delegate`,
      {
        method: 'POST',
        body: JSON.stringify({
          operationId: params.operationId,
          children: params.children,
          ...(params.details ? { details: params.details } : {}),
        }),
      },
    );
  }

  async pay(params: {
    missionId: MissionId;
    operationId: string;
    recipient: string;
    amount: Lovelace;
    details?: OperationDetails;
  }): Promise<Result<Operation>> {
    return this.request(`/missions/${encodeURIComponent(params.missionId)}/pay`, {
      method: 'POST',
      body: JSON.stringify({
        operationId: params.operationId,
        recipient: params.recipient,
        amount: params.amount,
        ...(params.details ? { details: params.details } : {}),
      }),
    });
  }

  async getOperation(operationId: string): Promise<Result<Operation>> {
    return this.request(`/operations/${encodeURIComponent(operationId)}`);
  }

  async getOperations(missionId?: MissionId): Promise<Result<Operation[]>> {
    const qs = missionId ? `?missionId=${encodeURIComponent(missionId)}` : '';
    return this.request(`/operations${qs}`);
  }

  async getProviders(): Promise<
    Result<Array<{ providerId: string; name: string; address: Address; description?: string }>>
  > {
    return this.request('/providers');
  }

  async consolidateTreasury(maxInputs?: number): Promise<
    Result<{
      consolidated: boolean;
      orgId: string;
      treasuryAddress: Address;
      inputUtxoCount: number;
      totalLovelace: Lovelace;
      txHash?: string;
      fee?: Lovelace;
      status?: string;
      message?: string;
    }>
  > {
    return this.request('/client/wallets/consolidate', {
      method: 'POST',
      body: JSON.stringify(maxInputs !== undefined ? { maxInputs } : {}),
    });
  }
}
