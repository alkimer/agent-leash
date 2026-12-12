/**
 * Access control for the Agent-Leash API (ADR-001 custodial model + ADR-002 mission tokens).
 *
 * Who can call the API:
 *  - admin   → Agent-Leash operators. Either the `API_AUTH_TOKEN` bearer, or *any* caller when
 *              `API_AUTH_TOKEN` is unset (open local-dev mode).
 *  - client  → a client organization (e.g. FRAVEGA). Bearer `al_cli_…` (`TOKEN_CLIENTE`),
 *              scoped to its org; can create/close missions, rotate/revoke mission tokens, and
 *              connect to the Client MCP.
 *  - mission → one mission UTxO (`al_msn_…`, `TOKEN_MISSION`). May read itself and its
 *              descendants, and execute `pay`/`delegate`/`purchase`/`close` ONLY on its own mission.
 *              Expires with `expiry_ms` and is revoked on `Close`.
 *  - agent   → legacy per-agent token (`al_agt_…`, ADR-001 Phase 1 compatibility).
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
  | { kind: 'client'; orgId: string; credentialId: string }
  | { kind: 'mission'; orgId: string; missionId: string; rootId: string; credentialId: string }
  | { kind: 'agent'; orgId: string; agentId: string; credentialId: string }
  | { kind: 'anonymous' };

export const TOKEN_PREFIXES: Record<CredentialKind, string> = {
  client: 'al_cli_',
  mission: 'al_msn_',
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

/** Routes a mission or legacy agent token may call (paths relative to `/api`). */
const MISSION_OR_AGENT_ALLOWED: ReadonlyArray<{ method: string; pattern: RegExp }> = [
  { method: 'GET', pattern: /^\/auth\/whoami\/?$/ },
  { method: 'GET', pattern: /^\/missions\/?$/ },
  { method: 'GET', pattern: /^\/missions\/[^/]+\/?$/ },
  { method: 'GET', pattern: /^\/exposure\/?$/ },
  { method: 'GET', pattern: /^\/operations(\/[^/]+)?\/?$/ },
  { method: 'GET', pattern: /^\/providers\/?$/ },
  { method: 'POST', pattern: /^\/missions\/[^/]+\/(pay|delegate|purchase|close)\/?$/ },
];

/** Routes reserved to Agent-Leash operators (admin), even for a client token. */
const CLIENT_DENIED: ReadonlyArray<{ method: string; pattern: RegExp }> = [
  { method: 'POST', pattern: /^\/admin\// },
  { method: 'GET', pattern: /^\/admin\// },
  { method: 'PATCH', pattern: /^\/config\/?$/ },
  { method: 'POST', pattern: /^\/orgs\/?$/ },
  { method: 'POST', pattern: /^\/orgs\/[^/]+\/archive\/?$/ },
  { method: 'POST', pattern: /^\/providers\/?$/ },
  { method: 'POST', pattern: /^\/providers\/generate-wallet\/?$/ },
  { method: 'PATCH', pattern: /^\/providers\/[^/]+\/?$/ },
  { method: 'DELETE', pattern: /^\/providers\/[^/]+\/?$/ },
  { method: 'POST', pattern: /^\/client\/wallets\/link\/?$/ },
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
 *  - authenticates the bearer token (admin token or a stored client/mission/agent credential);
 *  - pins client/mission/agent callers to their organization (`orgId` query + `x-org-id` header),
 *    rejecting any attempt to address another organization;
 *  - applies the per-role route allow/deny lists;
 *  - checks mission ownership/descendant scope and blocks writes on archived orgs.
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
      let authErrorMessage = 'Invalid, revoked or missing bearer token';
      if (token) {
        if (adminToken && token === adminToken) {
          principal = { kind: 'admin', via: 'admin-token' };
        } else {
          const cred = store.findActiveCredentialByHash(hashToken(token));
          const org = cred ? store.getOrganization(cred.orgId) : null;
          const expired = Boolean(cred?.expiresAt && Date.parse(cred.expiresAt) <= Date.now());
          if (cred && expired) {
            authErrorMessage = 'Credential has expired';
          } else if (cred && org && org.status === 'ACTIVE') {
            if (cred.kind === 'client') {
              principal = { kind: 'client', orgId: cred.orgId, credentialId: cred.credentialId };
            } else if (cred.kind === 'mission' && cred.missionId) {
              const mission = await store.getMission(cred.missionId);
              if (mission && mission.status !== 'CLOSED' && Date.now() < mission.policy.expiryMs) {
                principal = {
                  kind: 'mission',
                  orgId: cred.orgId,
                  missionId: mission.id,
                  rootId: mission.rootId,
                  credentialId: cred.credentialId,
                };
              } else if (mission) {
                authErrorMessage =
                  mission.status === 'CLOSED' ? 'Mission is closed' : 'Mission token has expired';
              }
            } else if (cred.kind === 'agent' && cred.agentId) {
              principal = {
                kind: 'agent',
                orgId: cred.orgId,
                agentId: cred.agentId,
                credentialId: cred.credentialId,
              };
            }
          }
        }
        if (principal.kind === 'anonymous' && !isPublic) {
          deny(res, errCode(ErrorCodes.UNAUTHORIZED, authErrorMessage), 401);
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

      if (
        principal.kind === 'client' ||
        principal.kind === 'mission' ||
        principal.kind === 'agent'
      ) {
        if (requestedOrg && requestedOrg !== principal.orgId) {
          deny(
            res,
            errCode(ErrorCodes.FORBIDDEN, `This credential belongs to client '${principal.orgId}'`),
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
          principal.kind === 'client'
            ? !matches(CLIENT_DENIED, method, path)
            : matches(MISSION_OR_AGENT_ALLOWED, method, path);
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
          deny(
            res,
            errCode(ErrorCodes.FORBIDDEN, `This credential belongs to client '${principal.orgId}'`),
            403,
          );
          return;
        }
      }

      const isWrite = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
      const missionRoute = /^\/missions\/([^/]+)(\/[a-z]+(\/[a-z]+)?)?\/?$/.exec(path);
      const missionId =
        missionRoute && missionRoute[1] !== 'root' ? decodeURIComponent(missionRoute[1]!) : undefined;

      let targetOrg: string | undefined =
        principal.kind === 'client' ||
        principal.kind === 'mission' ||
        principal.kind === 'agent'
          ? principal.orgId
          : requestedOrg;

      if (missionId) {
        const mission = await store.getMission(missionId);
        if (mission) {
          const missionOrg = store.findOrgIdForMission(
            network,
            mission.ownerReturnAddress,
            mission.sponsorAddress,
          );
          if (principal.kind === 'client' && missionOrg !== principal.orgId) {
            deny(res, errCode(ErrorCodes.FORBIDDEN, 'Mission belongs to another client'), 403);
            return;
          }
          if (principal.kind === 'mission') {
            if (isWrite) {
              if (mission.id !== principal.missionId) {
                deny(
                  res,
                  errCode(ErrorCodes.FORBIDDEN, 'Mission token may only spend or delegate its own mission'),
                  403,
                );
                return;
              }
            } else if (!store.isMissionDescendant(principal.missionId, mission.id)) {
              deny(
                res,
                errCode(ErrorCodes.FORBIDDEN, 'Mission is outside the scope of this mission token'),
                403,
              );
              return;
            }
          }
          if (principal.kind === 'agent') {
            const agent = store.getAgent(principal.agentId);
            if (!agent || agent.keyHash !== mission.agentPkh) {
              deny(res, errCode(ErrorCodes.FORBIDDEN, 'Mission is not assigned to this agent'), 403);
              return;
            }
          }
          if (missionOrg) targetOrg = missionOrg;
        } else if (principal.kind === 'mission' && isWrite && missionId !== principal.missionId) {
          deny(
            res,
            errCode(ErrorCodes.FORBIDDEN, 'Mission token may only spend or delegate its own mission'),
            403,
          );
          return;
        }
      }

      if (isWrite && !path.startsWith('/orgs')) {
        if (targetOrg) {
          const org = store.getOrganization(targetOrg);
          if (org?.status === 'ARCHIVED') {
            deny(res, errCode(ErrorCodes.ORG_ARCHIVED, `Client '${targetOrg}' is archived`), 403);
            return;
          }
        }

        const body = (typeof req.body === 'object' && req.body !== null ? req.body : {}) as Record<
          string,
          unknown
        >;

        // Optional legacy agentIds: if supplied, they must belong to the organization paying for them.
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
              errCode(ErrorCodes.FORBIDDEN, `Agent '${agentId}' belongs to another client`),
              403,
            );
            return;
          }
          if (principal.kind !== 'admin' && (!agent || agent.orgId !== targetOrg)) {
            deny(
              res,
              errCode(
                ErrorCodes.UNKNOWN_AGENT,
                `Agent '${agentId}' is not registered in client '${targetOrg}'.`,
              ),
              400,
            );
            return;
          }
        }

        // CreateRoot always draws from the client's own Treasury.
        if (path === '/missions/root' && targetOrg) {
          const clientTreasury = await store.getClientTreasury(targetOrg, network);
          if (clientTreasury) {
            if (body.ownerAddress === undefined) {
              body.ownerAddress = clientTreasury.returnAddress;
              req.body = body;
            } else if (
              principal.kind !== 'admin' &&
              body.ownerAddress !== clientTreasury.returnAddress
            ) {
              deny(
                res,
                errCode(ErrorCodes.FORBIDDEN, "ownerAddress must be the client's Treasury"),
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
