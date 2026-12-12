/**
 * C06 — MCP Server for Agent-Leash (stdio and Streamable HTTP).
 *
 * Shared tools (available to both TOKEN_CLIENTE and TOKEN_MISSION):
 *   get_mission, get_exposure, delegate_budget, pay, close_mission,
 *   get_operation, list_operations, list_providers.
 *
 * Role-specific tools:
 *  - TOKEN_CLIENTE (`al_cli_…`, tokenKind='client'):
 *      create_mission, list_missions, revoke_mission_token,
 *      rotate_mission_token, get_balance, consolidate_treasury.
 *  - TOKEN_MISSION (`al_msn_…`, tokenKind='mission', or open local dev):
 *      get_missions, purchase_service (scoped to that mission and its descendants).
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
  const x402Enabled =
    options.x402Enabled ?? process.env.X402_ENABLED === 'true';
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
    'Atomically delegate 1-4 child sub-missions with narrowed policies. Returns a new TOKEN_MISSION (al_msn_...) for each child mission to hand to sub-agents.',
    {
      missionId: MissionIdSchema,
      operationId: OperationIdSchema,
      children: z.array(ChildRequestSchema).min(1).max(4),
      details: OperationDetailsSchema.optional(),
    },
    async ({ missionId, operationId, children, details }) => {
      const result = await api.delegateBudget({
        missionId,
        operationId,
        children,
        details,
      });
      return formatToolResult(result);
    },
  );

  server.tool(
    'pay',
    'Execute a policy-constrained payment from an active mission to an allowed recipient. Pass a unique UUID v4 operationId per intent; if status is uncertain, query get_operation instead of retrying with a new operationId.',
    {
      missionId: MissionIdSchema,
      operationId: OperationIdSchema,
      recipient: AddressSchema,
      amount: PositiveLovelaceSchema,
      details: OperationDetailsSchema.optional(),
    },
    async ({ missionId, operationId, recipient, amount, details }) => {
      const normalizedDetails = details
        ? {
            ...details,
            publishOnChain: details.publishOnChain ?? false,
          }
        : undefined;
      const result = await api.pay({
        missionId,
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
    'Close a mission on-chain, return remaining ADA to the client Treasury, and revoke its TOKEN_MISSION. A mission token can only close its own mission.',
    {
      missionId: MissionIdSchema.optional(),
      operationId: OperationIdSchema.optional(),
      details: OperationDetailsSchema.optional(),
    },
    async ({ missionId, operationId, details }) => {
      const resolvedId = resolveMissionId(missionId);
      if (!resolvedId) return missingMissionIdResult();
      const result = await api.closeMission({
        missionId: resolvedId,
        operationId: operationId ?? randomUUID(),
        details,
      });
      return formatToolResult(result);
    },
  );

  server.tool(
    'get_operation',
    'Check the current paymentState and publicationState of an operation by operationId before retrying.',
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
  // Client orchestrator tools (TOKEN_CLIENTE: al_cli_…)
  // ---------------------------------------------------------------------------

  if (tokenKind === 'client') {
    server.tool(
      'create_mission',
      'Create a new Root Mission from the client Treasury and issue a one-time TOKEN_MISSION (al_msn_...) for the agent that will spend it.',
      {
        name: z.string().trim().min(1).max(80),
        amount: PositiveLovelaceSchema,
        maxPayment: PositiveLovelaceSchema,
        recipients: z.array(AddressSchema).min(1).max(16),
        expiryHours: z.number().positive().max(8760).optional(),
        expiryMs: z.number().int().positive().safe().optional(),
        mayDelegate: z.boolean().optional().default(true),
        maxDepth: z.number().int().min(0).max(4).optional().default(2),
        operationId: OperationIdSchema.optional(),
        details: OperationDetailsSchema.optional(),
      },
      async ({
        name,
        amount,
        maxPayment,
        recipients,
        expiryHours,
        expiryMs,
        mayDelegate,
        maxDepth,
        operationId,
        details,
      }) => {
        const resolvedExpiryMs =
          expiryMs ?? Date.now() + Math.round((expiryHours ?? 24) * 3_600_000);
        const result = await api.createRootMission({
          operationId: operationId ?? randomUUID(),
          name,
          amount,
          policy: {
            maxPayment,
            recipients,
            expiryMs: resolvedExpiryMs,
            mayDelegate,
            maxDepth: mayDelegate ? maxDepth : 0,
          },
          details,
        });
        return formatToolResult(result);
      },
    );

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
      'revoke_mission_token',
      'Revoke the active TOKEN_MISSION of a mission immediately without closing the mission on-chain.',
      {
        missionId: MissionIdSchema,
      },
      async ({ missionId }) => {
        const result = await api.revokeMissionToken(missionId);
        return formatToolResult(result);
      },
    );

    server.tool(
      'rotate_mission_token',
      'Issue a fresh TOKEN_MISSION for an active mission (revoking the previous one) without touching the on-chain UTxO.',
      {
        missionId: MissionIdSchema,
      },
      async ({ missionId }) => {
        const result = await api.rotateMissionToken(missionId);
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

  server.tool(
    'purchase_service',
    'Purchase an x402-protected service from an active mission (available only when X402_ENABLED=true and G1x is verified).',
    {
      missionId: MissionIdSchema,
      operationId: OperationIdSchema,
      serviceId: z.literal('hello'),
      maxAmount: PositiveLovelaceSchema,
      input: z.object({ name: z.string().trim().min(1).max(80) }).strict(),
    },
    async () => {
      if (!x402Enabled) {
        return formatToolResult({
          ok: false,
          error: createApiError(
            ErrorCodes.X402_DISABLED,
            'X402_UNAVAILABLE: x402 service gateway is disabled in this environment',
            false,
          ),
        });
      }
      return formatToolResult({
        ok: false,
        error: createApiError(
          ErrorCodes.X402_DISABLED,
          'X402_UNAVAILABLE: C05 x402 gateway is not yet wired to a verified facilitator',
          false,
        ),
      });
    },
  );

  return server;
}
