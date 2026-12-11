/**
 * Access control for the Agent-Leash API (ADR-001, custodial model).
 *
 * Who can call the API:
 *  - admin  → Agent-Leash operators. Either the `API_AUTH_TOKEN` bearer, or *any* caller when
 *             `API_AUTH_TOKEN` is unset (open local-dev mode, as before this module existed).
 *  - owner  → a client organization (e.g. FRAVEGA). Bearer `al_own_…`, scoped to its org.
 *  - agent  → one AI agent of an organization. Bearer `al_agt_…`, scoped to its own missions.
 *
 * Tokens are random, shown once at issuance, and stored only as SHA-256 hashes (`api_credentials`).
 * No private key, seed or address-spending capability is ever handed out: the server signs.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { ErrorCodes, errCode, type Network, type Result } from '../shared/index.js';
import type { CredentialKind, SqliteMissionStore } from '../storage/index.js';

export type Principal =
  | { kind: 'admin'; via: 'open-dev' | 'admin-token' }
  | { kind: 'owner'; orgId: string; credentialId: string }
  | { kind: 'agent'; orgId: string; agentId: string; credentialId: string }
  | { kind: 'anonymous' };

const TOKEN_PREFIXES: Record<CredentialKind, string> = {
  owner: 'al_own_',
  agent: 'al_agt_',
};

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export interface GeneratedToken {
  credentialId: string;
  token: string;
  tokenHash: string;
  /** Non-secret prefix shown in the dashboard to identify which token is active. */
  tokenPrefix: string;
}

export function generateToken(kind: CredentialKind): GeneratedToken {
  const token = `${TOKEN_PREFIXES[kind]}${randomBytes(24).toString('base64url')}`;
  return {
    credentialId: randomUUID(),
    token,
    tokenHash: hashToken(token),
    tokenPrefix: `${token.slice(0, TOKEN_PREFIXES[kind].length + 6)}…`,
  };
}

export function getPrincipal(res: Response): Principal {
  return (res.locals.principal as Principal | undefined) ?? { kind: 'anonymous' };
}

export function isAdmin(p: Principal): p is Extract<Principal, { kind: 'admin' }> {
  return p.kind === 'admin';
}

/** Routes an agent token may call (paths relative to `/api`). Everything else is forbidden. */
const AGENT_ALLOWED: ReadonlyArray<{ method: string; pattern: RegExp }> = [
  { method: 'GET', pattern: /^\/missions\/?$/ },
  { method: 'GET', pattern: /^\/missions\/[^/]+\/?$/ },
  { method: 'GET', pattern: /^\/exposure\/?$/ },
  { method: 'GET', pattern: /^\/operations(\/[^/]+)?\/?$/ },
  { method: 'POST', pattern: /^\/missions\/[^/]+\/(pay|delegate|purchase)\/?$/ },
];

/** Routes reserved to Agent-Leash operators (admin), even for an owner token. */
const OWNER_DENIED: ReadonlyArray<{ method: string; pattern: RegExp }> = [
  { method: 'POST', pattern: /^\/admin\// },
  { method: 'GET', pattern: /^\/admin\// },
  { method: 'PATCH', pattern: /^\/config\/?$/ },
  { method: 'POST', pattern: /^\/orgs\/?$/ },
  { method: 'POST', pattern: /^\/orgs\/[^/]+\/archive\/?$/ },
  { method: 'POST', pattern: /^\/owner\/wallets\/link\/?$/ },
  { method: 'POST', pattern: /^\/agents\/?$/ },
];

function matches(
  rules: ReadonlyArray<{ method: string; pattern: RegExp }>,
  method: string,
  path: string,
): boolean {
  return rules.some((r) => r.method === method && r.pattern.test(path));
}

function deny(res: Response, result: Result<never>, status: number): void {
  res.status(status).json(result);
}

function firstQueryValue(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0].trim() || undefined;
  return undefined;
}

export interface AccessMiddlewareOptions {
  store: SqliteMissionStore;
  network: Network;
  adminToken?: string;
}

/**
 * Resolve the caller and enforce coarse scoping before any route runs:
 *  - authenticates the bearer token (admin token or a stored owner/agent credential);
 *  - pins owner/agent callers to their organization (`orgId` query + `x-org-id` header),
 *    rejecting any attempt to address another organization;
 *  - applies the per-role route allow/deny lists;
 *  - checks mission ownership for mission-level calls and blocks writes on archived orgs.
 * Finer filtering of list responses happens in the route handlers via `getPrincipal`.
 */
export function createAccessMiddleware(options: AccessMiddlewareOptions) {
  const adminToken = options.adminToken?.trim() || undefined;
  const { store, network } = options;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.path.startsWith('/api/')) {
      next();
      return;
    }
    try {
      const path = req.path.slice('/api'.length);
      const method = req.method.toUpperCase();
      const isPublic = method === 'GET' && (path === '/health' || path === '/manifest');

      const header = req.header('authorization') ?? '';
      const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';

      let principal: Principal = { kind: 'anonymous' };
      if (token) {
        if (adminToken && token === adminToken) {
          principal = { kind: 'admin', via: 'admin-token' };
        } else {
          const cred = store.findActiveCredentialByHash(hashToken(token));
          const org = cred ? store.getOrganization(cred.orgId) : null;
          if (cred && org && org.status === 'ACTIVE') {
            principal =
              cred.kind === 'agent' && cred.agentId
                ? {
                    kind: 'agent',
                    orgId: cred.orgId,
                    agentId: cred.agentId,
                    credentialId: cred.credentialId,
                  }
                : { kind: 'owner', orgId: cred.orgId, credentialId: cred.credentialId };
          }
        }
        if (principal.kind === 'anonymous' && !isPublic) {
          deny(res, errCode(ErrorCodes.UNAUTHORIZED, 'Invalid, revoked or missing bearer token'), 401);
          return;
        }
      } else if (!adminToken) {
        principal = { kind: 'admin', via: 'open-dev' };
      } else if (!isPublic) {
        deny(res, errCode(ErrorCodes.UNAUTHORIZED, 'Invalid or missing bearer token'), 401);
        return;
      }
      res.locals.principal = principal;

      const requestedOrg =
        firstQueryValue(req.query.orgId) ?? (req.header('x-org-id')?.trim() || undefined);

      if (principal.kind === 'owner' || principal.kind === 'agent') {
        if (requestedOrg && requestedOrg !== principal.orgId) {
          deny(
            res,
            errCode(ErrorCodes.FORBIDDEN, `This credential belongs to org '${principal.orgId}'`),
            403,
          );
          return;
        }
        // Pin the organization for every handler (query and header).
        req.headers['x-org-id'] = principal.orgId;
        if (!requestedOrg) {
          const sep = req.url.includes('?') ? '&' : '?';
          req.url = `${req.url}${sep}orgId=${encodeURIComponent(principal.orgId)}`;
        }

        const allowed =
          principal.kind === 'agent'
            ? matches(AGENT_ALLOWED, method, path)
            : !matches(OWNER_DENIED, method, path);
        if (!allowed) {
          deny(
            res,
            errCode(ErrorCodes.FORBIDDEN, `A ${principal.kind} credential cannot call ${method} /api${path}`),
            403,
          );
          return;
        }

        // /api/orgs/:orgId/... must target the caller's own organization.
        const orgRoute = /^\/orgs\/([^/]+)/.exec(path);
        if (orgRoute && decodeURIComponent(orgRoute[1]!) !== principal.orgId) {
          deny(res, errCode(ErrorCodes.FORBIDDEN, `This credential belongs to org '${principal.orgId}'`), 403);
          return;
        }
      }

      const isWrite = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
      const missionRoute = /^\/missions\/([^/]+)(\/[a-z]+)?\/?$/.exec(path);
      const missionId =
        missionRoute && missionRoute[1] !== 'root' ? decodeURIComponent(missionRoute[1]!) : undefined;

      let targetOrg: string | undefined =
        principal.kind === 'owner' || principal.kind === 'agent' ? principal.orgId : requestedOrg;

      if (missionId) {
        const mission = await store.getMission(missionId);
        if (mission) {
          const missionOrg = store.findOrgIdForMission(
            network,
            mission.ownerReturnAddress,
            mission.sponsorAddress,
          );
          if (principal.kind === 'owner' && missionOrg !== principal.orgId) {
            deny(res, errCode(ErrorCodes.FORBIDDEN, 'Mission belongs to another organization'), 403);
            return;
          }
          if (principal.kind === 'agent') {
            const agent = store.getAgent(principal.agentId);
            if (!agent || agent.keyHash !== mission.agentPkh) {
              deny(res, errCode(ErrorCodes.FORBIDDEN, 'Mission is not assigned to this agent'), 403);
              return;
            }
          }
          if (missionOrg) targetOrg = missionOrg;
        }
      }

      if (isWrite && !path.startsWith('/orgs')) {
        if (targetOrg) {
          const org = store.getOrganization(targetOrg);
          if (org?.status === 'ARCHIVED') {
            deny(res, errCode(ErrorCodes.ORG_ARCHIVED, `Organization '${targetOrg}' is archived`), 403);
            return;
          }
        }

        const body = (typeof req.body === 'object' && req.body !== null ? req.body : {}) as Record<
          string,
          unknown
        >;

        // Agents funded or delegated to must belong to the organization paying for them.
        const agentIds: string[] = [];
        if (path === '/missions/root' && typeof body.agentId === 'string') agentIds.push(body.agentId);
        if (/\/delegate\/?$/.test(path) && Array.isArray(body.children)) {
          for (const child of body.children as Array<Record<string, unknown>>) {
            if (typeof child?.agentId === 'string') agentIds.push(child.agentId);
          }
        }
        for (const agentId of agentIds) {
          const agent = store.getAgent(agentId.trim());
          if (agent?.orgId && targetOrg && agent.orgId !== targetOrg) {
            deny(
              res,
              errCode(ErrorCodes.FORBIDDEN, `Agent '${agentId}' belongs to another organization`),
              403,
            );
            return;
          }
          if (principal.kind !== 'admin' && (!agent || agent.orgId !== targetOrg)) {
            deny(
              res,
              errCode(
                ErrorCodes.UNKNOWN_AGENT,
                `Agent '${agentId}' is not registered in org '${targetOrg}'. Create it first (POST /api/orgs/${targetOrg}/agents).`,
              ),
              400,
            );
            return;
          }
        }

        // CreateRoot always draws from the organization's own Treasury.
        if (path === '/missions/root' && targetOrg) {
          const ownerWallet = await store.getOwnerWallet(targetOrg, network);
          if (ownerWallet) {
            if (body.ownerAddress === undefined) {
              body.ownerAddress = ownerWallet.returnAddress;
              req.body = body;
            } else if (
              principal.kind !== 'admin' &&
              body.ownerAddress !== ownerWallet.returnAddress
            ) {
              deny(
                res,
                errCode(ErrorCodes.FORBIDDEN, "ownerAddress must be the organization's Treasury"),
                403,
              );
              return;
            }
          }
        }
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}
