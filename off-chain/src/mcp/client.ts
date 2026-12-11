/**
 * C06 — HTTP client for Agent-Leash REST API (used by MCP stdio server).
 * Never stores private keys, never builds/signs CBOR, never writes to stdout.
 */

import type {
  ApiError,
  ChildRequest,
  Lovelace,
  MissionId,
  MissionView,
  Operation,
  OperationDetails,
  Result,
  RiskExposureSummary,
} from '../shared/index.js';

export interface McpApiClientConfig {
  apiUrl: string;
  agentToken?: string;
  orgId?: string;
}

export class AgentLeashApiClient {
  private readonly baseUrl: string;
  private readonly agentToken?: string;
  private readonly orgId?: string;

  constructor(config: McpApiClientConfig) {
    this.baseUrl = config.apiUrl.replace(/\/+$/, '');
    this.agentToken = config.agentToken?.trim() || undefined;
    this.orgId = config.orgId?.trim() || undefined;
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
    if (this.agentToken) {
      headers['Authorization'] = `Bearer ${this.agentToken}`;
    }
    if (this.orgId) {
      headers['x-org-id'] = this.orgId;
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

  async getMissions(
    rootId?: MissionId,
  ): Promise<Result<{ missions: MissionView[]; tree: unknown[] }>> {
    const qs = rootId ? `?rootId=${encodeURIComponent(rootId)}` : '';
    return this.request(`/missions${qs}`);
  }

  async getMission(missionId: MissionId): Promise<Result<MissionView>> {
    return this.request(`/missions/${encodeURIComponent(missionId)}`);
  }

  async getExposure(agentId?: string): Promise<Result<RiskExposureSummary>> {
    const qs = agentId ? `?agentId=${encodeURIComponent(agentId)}` : '';
    return this.request(`/exposure${qs}`);
  }

  async delegateBudget(params: {
    missionId: MissionId;
    operationId: string;
    children: ChildRequest[];
    details?: OperationDetails;
  }): Promise<Result<Operation>> {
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
}
