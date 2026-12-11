/**
 * C06 — MCP stdio Server for Agent-Leash.
 * Exposes mission query, delegation, payment, exposure, and operation lookup tools
 * over stdio. Never exposes create_root, close, admin, set_policy, or sign_arbitrary_tx.
 */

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

export interface CreateMcpServerOptions {
  apiUrl?: string;
  agentToken?: string;
  orgId?: string;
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
  const agentToken =
    options.agentToken ?? process.env.AGENT_LEASH_AGENT_TOKEN;
  const orgId = options.orgId ?? process.env.AGENT_LEASH_ORG_ID;
  const x402Enabled =
    options.x402Enabled ?? process.env.X402_ENABLED === 'true';

  const api = new AgentLeashApiClient({ apiUrl, agentToken, orgId });

  const server = new McpServer({
    name: 'agent-leash-mcp',
    version: '0.1.0',
  });

  server.tool(
    'get_missions',
    'List active and historical missions visible to the agent, optionally filtered by rootId.',
    {
      rootId: MissionIdSchema.optional(),
    },
    async ({ rootId }) => {
      const result = await api.getMissions(rootId);
      return formatToolResult(result);
    },
  );

  server.tool(
    'get_mission',
    'Get full details, balances, and spending policy for a specific mission.',
    {
      missionId: MissionIdSchema,
    },
    async ({ missionId }) => {
      const result = await api.getMission(missionId);
      return formatToolResult(result);
    },
  );

  server.tool(
    'get_exposure',
    'Get current financial exposure summary across active missions (without double-counting).',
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
    'Atomically delegate 1-4 child sub-missions from an active delegable mission with narrowed policies. Always pass a unique UUID v4 operationId per intent.',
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
