/**
 * C06 — MCP Server for Agent-Leash (stdio and Streamable HTTP).
 *
 * Role separation:
 *  - TOKEN_CLIENTE (`al_cli_…`, tokenKind='client'):
 *      Permanent connector credential with full read-only visibility (`list_missions`,
 *      `get_mission`, `get_balance`, `get_exposure`, `list_operations`, `get_operation`,
 *      `list_providers`) plus `consolidate_treasury`. Has NO financial authority on its own:
 *      cannot create root missions, rotate/revoke tokens, or spend/delegate/close without
 *      a valid `missionToken` (`al_msn_…`).
 *  - TOKEN_MISSION (`al_msn_…`, tokenKind='mission', or open local dev):
 *      The sole financial authority for `pay`, `delegate_budget`, and `close_mission`
 *      (missionId is resolved automatically from the missionToken).
 *
 * When connected with `TOKEN_CLIENTE`, `pay`, `delegate_budget`, and `close_mission` require
 * `missionToken` (`al_msn_…`), verify it belongs to the same organization, and execute against
 * the API using that `missionToken` as Bearer.
 */

import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  AddressSchema,
  ChildRequestSchema,
  ErrorCodes,
  MissionIdSchema,
  OperationDetailsSchema,
  OperationIdSchema,
  PositiveLovelaceSchema,
  createApiError,
  type Result,
} from '../shared/index.js';
import { AgentLeashApiClient } from './client.js';

export type McpTokenKind = 'client' | 'mission';

export interface CreateMcpServerOptions {
  apiUrl?: string;
  token?: string;
  /** Legacy alias for `token`. */
  agentToken?: string;
  tokenKind?: McpTokenKind;
  orgId?: string;
  missionId?: string;
  agentLabel?: string;
  /**
   * Accepted for compatibility and ignored: the x402 purchase tool is not registered while the
   * gateway stays disabled (decision 6 of 12/12/2026).
   */
  x402Enabled?: boolean;
}

function formatToolResult<T>(result: Result<T>) {
  if (result.ok) {
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  }
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(result, null, 2),
      },
    ],
    isError: true,
  };
}

export function createMcpServer(options: CreateMcpServerOptions = {}): McpServer {
  const apiUrl =
    options.apiUrl ??
    process.env.AGENT_LEASH_API_URL ??
    'http://127.0.0.1:3001/api';
  const token =
    options.token ??
    options.agentToken ??
    process.env.AGENT_LEASH_TOKEN ??
    process.env.AGENT_LEASH_MISSION_TOKEN ??
    process.env.AGENT_LEASH_CLIENT_TOKEN ??
    process.env.AGENT_LEASH_AGENT_TOKEN;
  const orgId = options.orgId ?? process.env.AGENT_LEASH_ORG_ID;
  const defaultMissionId = options.missionId ?? process.env.AGENT_LEASH_MISSION_ID;
  const agentLabel = options.agentLabel ?? process.env.AGENT_LEASH_AGENT_LABEL;
  const tokenKind: McpTokenKind =
    options.tokenKind ?? (token?.startsWith('al_cli_') ? 'client' : 'mission');

  const api = new AgentLeashApiClient({ apiUrl, token, orgId, agentLabel });

  const server = new McpServer({
    name: 'agent-leash-mcp',
    version: '0.2.0',
  });

  const resolveMissionId = (missionId?: string): string | null =>
    missionId ?? defaultMissionId ?? null;

  const missingMissionIdResult = () =>
    formatToolResult({
      ok: false,
      error: createApiError(
        ErrorCodes.VALIDATION_ERROR,
        'missionId is required',
        false,
      ),
    });

  let cachedClientOrgId: string | undefined = orgId;
  const getClientOrgId = async (): Promise<string | undefined> => {
    if (cachedClientOrgId) return cachedClientOrgId;
    if (tokenKind !== 'client' || !token) return undefined;
    const who = await api.whoami();
    if (who.ok && who.data.orgId) {
      cachedClientOrgId = who.data.orgId;
    }
    return cachedClientOrgId;
  };

  /**
   * Resolve the API client and target missionId for financial write operations
   * (`pay`, `delegate_budget`, `close_mission`).
   *  - Under `TOKEN_CLIENTE`, `missionToken` (`al_msn_…`) is mandatory, verified via `/auth/whoami`,
   *    pinned to the same client organization, and used as the Bearer token for the API request.
   *  - Under `TOKEN_MISSION`, `missionToken` is optional (defaults to the connection's token).
   *  - In open local dev mode (no token), falls back to the unauthenticated local client + `missionId`.
   */
  const verifyMissionMatch = (
    resolvedId: string,
    explicitId?: string,
  ): Result<string> => {
    if (explicitId && explicitId !== resolvedId) {
      return {
        ok: false,
        error: createApiError(
          ErrorCodes.FORBIDDEN,
          `missionId '${explicitId}' does not match missionToken (authorized for '${resolvedId}')`,
          false,
        ),
      };
    }
    return { ok: true, data: resolvedId };
  };

  const resolveMissionClient = async (
    missionToken?: string,
    explicitMissionId?: string,
  ): Promise<Result<{ client: AgentLeashApiClient; missionId: string }>> => {
    const trimmed = missionToken?.trim();
    if (tokenKind === 'client') {
      if (!trimmed) {
        return {
          ok: false,
          error: createApiError(
            ErrorCodes.UNAUTHORIZED,
            'missionToken (al_msn_…) is required to authorize this operation',
            false,
          ),
        };
      }
      if (!trimmed.startsWith('al_msn_')) {
        return {
          ok: false,
          error: createApiError(
            ErrorCodes.UNAUTHORIZED,
            'Invalid missionToken format: expected al_msn_…',
            false,
          ),
        };
      }
      const missionApi = new AgentLeashApiClient({ apiUrl, token: trimmed, agentLabel });
      const [who, clientOrg] = await Promise.all([missionApi.whoami(), getClientOrgId()]);
      if (!who.ok) return who;
      if (who.data.kind !== 'mission' || !who.data.missionId) {
        return {
          ok: false,
          error: createApiError(
            ErrorCodes.UNAUTHORIZED,
            'Provided token is not an active TOKEN_MISSION',
            false,
          ),
        };
      }
      if (clientOrg && who.data.orgId && who.data.orgId !== clientOrg) {
        return {
          ok: false,
          error: createApiError(
            ErrorCodes.FORBIDDEN,
            `missionToken belongs to client '${who.data.orgId}', not '${clientOrg}'`,
            false,
          ),
        };
      }
      const matched = verifyMissionMatch(who.data.missionId, explicitMissionId);
      if (!matched.ok) return matched;
      return { ok: true, data: { client: missionApi, missionId: matched.data } };
    }

    const effectiveToken = trimmed || token;
    if (effectiveToken) {
      if (!effectiveToken.startsWith('al_msn_')) {
        return {
          ok: false,
          error: createApiError(
            ErrorCodes.UNAUTHORIZED,
            'Invalid missionToken format: expected al_msn_…',
            false,
          ),
        };
      }
      const missionApi =
        effectiveToken === token
          ? api
          : new AgentLeashApiClient({ apiUrl, token: effectiveToken, agentLabel });
      if (effectiveToken === token && defaultMissionId) {
        const matched = verifyMissionMatch(defaultMissionId, explicitMissionId);
        if (!matched.ok) return matched;
        return { ok: true, data: { client: missionApi, missionId: matched.data } };
      }
      const who = await missionApi.whoami();
      if (!who.ok) return who;
      if (who.data.kind !== 'mission' || !who.data.missionId) {
        return {
          ok: false,
          error: createApiError(
            ErrorCodes.UNAUTHORIZED,
            'Provided token is not an active TOKEN_MISSION',
            false,
          ),
        };
      }
      const matched = verifyMissionMatch(who.data.missionId, explicitMissionId);
      if (!matched.ok) return matched;
      return { ok: true, data: { client: missionApi, missionId: matched.data } };
    }

    const fallbackId = explicitMissionId ?? defaultMissionId;
    if (!fallbackId) {
      return {
        ok: false,
        error: createApiError(ErrorCodes.VALIDATION_ERROR, 'missionId is required', false),
      };
    }
    return { ok: true, data: { client: api, missionId: fallbackId } };
  };

  const missionTokenSchema =
    tokenKind === 'client'
      ? z.string().trim().min(1, 'missionToken (al_msn_…) is required')
      : z.string().trim().min(1).optional();

  // ---------------------------------------------------------------------------
  // Shared tools (TOKEN_CLIENTE and TOKEN_MISSION)
  // ---------------------------------------------------------------------------

  server.tool(
    'get_mission',
    'Get full details, balances, and spending policy for a specific mission.',
    {
      missionId: MissionIdSchema.optional(),
    },
    async ({ missionId }) => {
      const resolvedId = resolveMissionId(missionId);
      if (!resolvedId) return missingMissionIdResult();
      const result = await api.getMission(resolvedId);
      return formatToolResult(result);
    },
  );

  server.tool(
    'get_exposure',
    'Get current financial exposure summary across visible active missions (without double-counting).',
    {
      agentId: z.string().trim().min(1).max(64).optional(),
    },
    async ({ agentId }) => {
      const result = await api.getExposure(agentId);
      return formatToolResult(result);
    },
  );

  server.tool(
    'delegate_budget',
    'Atomically delegate 1-4 child sub-missions with narrowed policies from the mission identified by missionToken. Returns a new TOKEN_MISSION (al_msn_...) for each child mission to hand to sub-agents. Retrying with the same operationId within 5 minutes recovers the issued tokens.',
    {
      missionToken: missionTokenSchema,
      missionId: MissionIdSchema.optional(),
      operationId: OperationIdSchema,
      children: z.array(ChildRequestSchema).min(1).max(4),
      details: OperationDetailsSchema.optional(),
    },
    async ({ missionToken, missionId, operationId, children, details }) => {
      const resolved = await resolveMissionClient(missionToken, missionId);
      if (!resolved.ok) return formatToolResult(resolved);
      const result = await resolved.data.client.delegateBudget({
        missionId: resolved.data.missionId,
        operationId,
        children,
        details,
      });
      return formatToolResult(result);
    },
  );

  server.tool(
    'pay',
    'Execute a policy-constrained payment from the mission identified by missionToken to an allowed recipient. Pass a unique UUID v4 operationId per intent; if status is uncertain, query get_operation instead of retrying with a new operationId.',
    {
      missionToken: missionTokenSchema,
      missionId: MissionIdSchema.optional(),
      operationId: OperationIdSchema,
      recipient: AddressSchema,
      amount: PositiveLovelaceSchema,
      details: OperationDetailsSchema.optional(),
    },
    async ({ missionToken, missionId, operationId, recipient, amount, details }) => {
      const resolved = await resolveMissionClient(missionToken, missionId);
      if (!resolved.ok) return formatToolResult(resolved);
      const normalizedDetails = details
        ? {
            ...details,
            publishOnChain: details.publishOnChain ?? false,
          }
        : undefined;
      const result = await resolved.data.client.pay({
        missionId: resolved.data.missionId,
        operationId,
        recipient,
        amount,
        details: normalizedDetails,
      });
      return formatToolResult(result);
    },
  );

  server.tool(
    'close_mission',
    'Close the mission identified by missionToken and automatically cascade-close all pending descendants in its branch (leaves first, returning remainder to client Treasury). Revokes the mission token when settled. Pass async=true to enqueue and poll progress with get_operation(operationId).',
    {
      missionToken: missionTokenSchema,
      missionId: MissionIdSchema.optional(),
      operationId: OperationIdSchema.optional(),
      async: z.boolean().optional(),
      details: OperationDetailsSchema.optional(),
    },
    async ({ missionToken, missionId, operationId, async: asyncMode, details }) => {
      const resolved = await resolveMissionClient(missionToken, missionId);
      if (!resolved.ok) return formatToolResult(resolved);
      const resolvedOpId = operationId ?? randomUUID();
      const result = await resolved.data.client.closeMission({
        missionId: resolved.data.missionId,
        operationId: resolvedOpId,
        ...(asyncMode !== undefined ? { async: asyncMode } : {}),
        details,
      });
      return formatToolResult(result);
    },
  );

  server.tool(
    'get_operation',
    'Read-only check of paymentState, publicationState, and live cascade progress (completedNodes/totalNodes, phase, blockingMissionId, blockingTxHash, lastReason, nextCheckAt) by public UUID v4 operationId. Safe to poll repeatedly; never signs or re-sends transactions.',
    {
      operationId: OperationIdSchema,
    },
    async ({ operationId }) => {
      const result = await api.getOperation(operationId);
      return formatToolResult(result);
    },
  );

  server.tool(
    'list_operations',
    'List operations visible to this token, optionally filtered by missionId.',
    {
      missionId: MissionIdSchema.optional(),
    },
    async ({ missionId }) => {
      const result = await api.getOperations(missionId);
      return formatToolResult(result);
    },
  );

  server.tool(
    'list_providers',
    'List registered service providers and their Cardano recipient addresses.',
    {},
    async () => {
      const result = await api.getProviders();
      return formatToolResult(result);
    },
  );

  // ---------------------------------------------------------------------------
  // Client connector read-only & Treasury consolidation tools (TOKEN_CLIENTE)
  // ---------------------------------------------------------------------------

  if (tokenKind === 'client') {
    server.tool(
      'list_missions',
      'List all missions belonging to the client organization, optionally filtered by rootId or status.',
      {
        rootId: MissionIdSchema.optional(),
        status: z.enum(['ACTIVE', 'EXPIRED', 'CLOSED', 'UNKNOWN']).optional(),
      },
      async ({ rootId, status }) => {
        const result = await api.getMissions(rootId, status);
        return formatToolResult(result);
      },
    );

    server.tool(
      'get_balance',
      'Get the client Treasury and Sponsor balances plus current mission exposure.',
      {},
      async () => {
        const [wallets, exposure] = await Promise.all([
          api.getClientWallets(),
          api.getExposure(),
        ]);
        if (!wallets.ok) return formatToolResult(wallets);
        if (!exposure.ok) return formatToolResult(exposure);
        return formatToolResult({
          ok: true,
          data: {
            wallets: wallets.data,
            exposure: exposure.data,
          },
        });
      },
    );

    server.tool(
      'consolidate_treasury',
      'Merge fragmented ADA-only UTxOs in the client Treasury into a single UTxO (Sponsor pays the tx fee; Treasury ADA is preserved 100%). No-op if <= 1 UTxO.',
      {
        maxInputs: z.number().int().min(2).max(80).optional(),
      },
      async ({ maxInputs }) => {
        const result = await api.consolidateTreasury(maxInputs);
        return formatToolResult(result);
      },
    );

    return server;
  }

  // ---------------------------------------------------------------------------
  // Mission token tools (TOKEN_MISSION: al_msn_…)
  // ---------------------------------------------------------------------------

  server.tool(
    'get_missions',
    'List active and historical missions visible to this token (its own mission and descendants), optionally filtered by rootId.',
    {
      rootId: MissionIdSchema.optional(),
    },
    async ({ rootId }) => {
      const result = await api.getMissions(rootId);
      return formatToolResult(result);
    },
  );

  // `purchase_service` (x402) stays unregistered on purpose (decision 6 of 12/12/2026): the x402
  // gateway has no verified facilitator, so it must not be advertised as an available capability.

  return server;
}
