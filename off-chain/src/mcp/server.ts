/**
 * C06 — MCP Server for Agent-Leash (stdio and Streamable HTTP).
 *
 * The tool catalogue mirrors the REST authorization matrix one-for-one (`src/api/access.ts`,
 * §9 of the audit of 12/12/2026): a tool is only registered when the token kind is allowed to
 * perform that action over REST, so MCP can never advertise a capability the API refuses
 * (AL-24).
 *
 * Shared tools (TOKEN_CLIENTE and TOKEN_MISSION):
 *   get_mission, get_exposure, delegate_budget, pay, close_mission,
 *   get_operation, list_operations, list_providers.
 *
 * `close_mission` is shared on purpose: ADR-003 §2.1 (which amends ADR-002 §2.1/§2.4) grants the
 * mission's own token the ability to close THAT mission — agent autonomy. The REST layer resolves
 * the target mission against the token identity, so the same tool cannot touch a parent, a child,
 * a sibling or another organization's mission (ADR-003 §4).
 *
 * Role-specific tools:
 *  - TOKEN_CLIENTE (`al_cli_…`, tokenKind='client'):
 *      create_mission, list_missions, revoke_mission_token, rotate_mission_token, get_balance.
 *  - TOKEN_MISSION (`al_msn_…`, tokenKind='mission', or open local dev):
 *      get_missions (its own mission and descendants).
 *
 * Deliberately NOT exposed (decision 6 of 12/12/2026):
 *  - `purchase_service` (x402) and `consolidate_treasury`: both are disabled until they have a
 *    complete proof, so they must not look operative to an agent or a client.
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

  // ADR-003 §2.1-§2.3 (amends ADR-002 §2.1/§2.4): a TOKEN_MISSION may close ITS OWN mission —
  // that is the agent's autonomy — and nothing else directly. When accepted, the service closes
  // any pending descendants of that branch from leaves up to the target (§2.2), returning each
  // node's remainder to the client Treasury (`owner_return_address`, §2.3); the agent decides
  // *when* its mission ends, never *where* the money goes.
  server.tool(
    'close_mission',
    'Close a mission and automatically cascade-close all pending descendants in its branch (leaves first, one transaction per node). Returns the aggregate Operation (including its public UUID v4 operationId and result.cascade progress). Pass async=true to enqueue and poll progress with get_operation(operationId). Self-close revokes the mission token when settled. The authorized client can read the final result after revocation. Equivalent retries recover the active branch without duplicating spends.',
    {
      missionId: MissionIdSchema.optional(),
      operationId: OperationIdSchema.optional(),
      async: z.boolean().optional(),
      details: OperationDetailsSchema.optional(),
    },
    async ({ missionId, operationId, async: asyncMode, details }) => {
      const resolvedId = resolveMissionId(missionId);
      if (!resolvedId) return missingMissionIdResult();
      const resolvedOpId = operationId ?? randomUUID();
      const result = await api.closeMission({
        missionId: resolvedId,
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
  // Client orchestrator tools (TOKEN_CLIENTE: al_cli_…)
  // ---------------------------------------------------------------------------

  if (tokenKind === 'client') {
    server.tool(
      'create_mission',
      'If setting operationId, reuse an absolute expiryMs. Create a new Root Mission from the client Treasury and issue a one-time TOKEN_MISSION (al_msn_...) for the agent that will spend it.',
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
        // A relative duration is evaluated only for a fresh command. Replayable requests
        // must pin their timestamp across restarts and independent MCP sessions.
        if (operationId && expiryMs === undefined) {
          return formatToolResult({ ok: false, error: createApiError(
            ErrorCodes.VALIDATION_ERROR,
            'When supplying operationId, supply an absolute expiryMs and reuse it on every retry.',
            false,
          ) });
        }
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

    // `consolidate_treasury` stays unregistered on purpose (decision 6 of 12/12/2026): Treasury
    // consolidation is disabled until it has a complete proof.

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
