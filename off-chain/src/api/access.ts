/**
 * Access control for the Agent-Leash API (ADR-001 custodial model + ADR-002 mission tokens).
 *
 * Who can call the API:
 *  - admin   → Agent-Leash operators. The `API_AUTH_TOKEN` bearer. When `API_AUTH_TOKEN` is unset
 *              the API only runs open on a local/simulated network (`devnet`); on `preprod` it
 *              fails closed (AL-01: no anonymous caller ever gets write/admin authority).
 *  - client  → a client organization (e.g. FRAVEGA). Bearer `al_cli_…` (`TOKEN_CLIENTE`),
 *              scoped to its org; can create/close its missions, rotate/revoke mission tokens,
 *              and connect to the Client MCP.
 *  - mission → one mission UTxO (`al_msn_…`, `TOKEN_MISSION`). May read itself and its
 *              descendants and execute `pay`/`delegate`/`close` ONLY on its own mission.
 *              Self-close is intentional (team clarification of 12/12/2026): an agent finishes
 *              its own mission and releases the remainder without human intervention. It can
 *              never close any other mission — parent, child, sibling or foreign.
 *  - agent   → legacy per-agent token (`al_agt_…`, ADR-001 Phase 1 compatibility): same reads and
 *              writes as a mission token, restricted to the missions assigned to its key hash.
 *
 * Authorization model (AL-02):
 *  - One policy table keyed by `(method, canonical path, principal kind)`, **deny by default**:
 *    a route that is not in the table is refused for every non-admin principal, so adding a new
 *    route can never silently widen access.
 *  - The path is canonicalized the same way Express routes it (case-insensitive literals,
 *    optional trailing slash, percent-decoded parameters), so `/API/MISSIONS/x/CLOSE` cannot
 *    reach a handler without passing this check.
 *  - Every denial happens here, before any handler resolves wallets, derives keys or signs.
 *
 * Organization isolation (AL-05):
 *  - For client/mission/agent principals `principal.orgId` is the ONLY source of organization:
 *    ambiguous (`?orgId=a&orgId=b`) or contradictory (`?orgId=a` + `x-org-id: b`) requests are
 *    refused, and the query is rewritten so handlers always see exactly one `orgId` — the
 *    principal's — even if the caller sent none or sent it only in a header.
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

export type PrincipalKind = Principal['kind'];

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

// ---------------------------------------------------------------------------
// Authorization policy table (one entry per route, deny by default)
// ---------------------------------------------------------------------------

type RoleSet = readonly PrincipalKind[];

/** Reads and writes a mission/legacy-agent credential may perform (ADR-002 §2.1). */
const SCOPED_WORKERS: RoleSet = ['admin', 'client', 'mission', 'agent'];
/** Client organization surface (its own org only). */
const CLIENT: RoleSet = ['admin', 'client'];
/** Agent-Leash operators only. */
const ADMIN_ONLY: RoleSet = ['admin'];
/** Unauthenticated, read-only service metadata. */
const PUBLIC: RoleSet = ['admin', 'client', 'mission', 'agent', 'anonymous'];

interface RouteRule {
  /** Uppercase HTTP methods; HEAD is matched as GET (Express answers HEAD from GET routes). */
  readonly methods: readonly string[];
  /** Path relative to `/api`; `:name` marks a parameter. Literals are matched case-insensitively. */
  readonly path: string;
  readonly roles: RoleSet;
  /** Parameter holding a mission id (ownership/scope is resolved before any handler runs). */
  readonly missionParam?: string;
  /** Parameter holding an organization id (must be the caller's own org). */
  readonly orgParam?: string;
}

/**
 * Every route exposed under `/api` (app.ts, orgs.ts, providers.ts, real-engine.ts).
 * Anything missing from this table is denied to client/mission/agent/anonymous callers.
 *
 * `purchase` (x402) and `client/wallets/consolidate` are intentionally operator-only: both are
 * disabled for the 12/12/2026 delivery (decision 6) and must not look operative to a client or
 * an agent.
 */
const ROUTE_RULES: readonly RouteRule[] = [
  // --- service metadata -----------------------------------------------------
  { methods: ['GET'], path: '/health', roles: PUBLIC },
  { methods: ['GET'], path: '/manifest', roles: PUBLIC },
  { methods: ['GET'], path: '/config', roles: CLIENT },
  { methods: ['PATCH'], path: '/config', roles: ADMIN_ONLY },
  { methods: ['GET'], path: '/auth/whoami', roles: SCOPED_WORKERS },

  // --- missions -------------------------------------------------------------
  { methods: ['GET'], path: '/missions', roles: SCOPED_WORKERS },
  { methods: ['POST'], path: '/missions/root', roles: CLIENT },
  { methods: ['GET'], path: '/missions/:id', roles: SCOPED_WORKERS, missionParam: 'id' },
  { methods: ['POST'], path: '/missions/:id/pay', roles: SCOPED_WORKERS, missionParam: 'id' },
  { methods: ['POST'], path: '/missions/:id/delegate', roles: SCOPED_WORKERS, missionParam: 'id' },
  // ADR-003 §2.1 & §2.2 (AL-10): a close may be ordered by the owning client, an authenticated
  // admin, or the mission's own token (self-close, agent autonomy). The `missionParam` scope
  // check refuses any mission token targeting a parent, child, sibling, or foreign org before any
  // wallet is resolved or key derived. When accepted, the service closes all pending descendants
  // of that branch from leaves up to the target mission.
  { methods: ['POST'], path: '/missions/:id/close', roles: SCOPED_WORKERS, missionParam: 'id' },
  { methods: ['POST'], path: '/missions/:id/reconcile', roles: CLIENT, missionParam: 'id' },
  { methods: ['POST'], path: '/missions/:id/token', roles: CLIENT, missionParam: 'id' },
  { methods: ['POST'], path: '/missions/:id/token/revoke', roles: CLIENT, missionParam: 'id' },
  { methods: ['POST'], path: '/missions/:id/purchase', roles: ADMIN_ONLY, missionParam: 'id' },

  // --- reads & reconciliation -----------------------------------------------
  { methods: ['GET'], path: '/exposure', roles: SCOPED_WORKERS },
  { methods: ['GET'], path: '/operations', roles: SCOPED_WORKERS },
  { methods: ['GET'], path: '/operations/review', roles: SCOPED_WORKERS },
  { methods: ['GET'], path: '/operations/:operationId', roles: SCOPED_WORKERS },
  { methods: ['POST'], path: '/operations/:operationId/reconcile', roles: CLIENT },
  { methods: ['GET'], path: '/close-cascades', roles: CLIENT },
  { methods: ['GET'], path: '/providers', roles: SCOPED_WORKERS },

  // --- providers (operator catalogue) ---------------------------------------
  { methods: ['POST'], path: '/providers', roles: ADMIN_ONLY },
  { methods: ['POST'], path: '/providers/generate-wallet', roles: ADMIN_ONLY },
  { methods: ['PATCH'], path: '/providers/:providerId', roles: ADMIN_ONLY },
  { methods: ['DELETE'], path: '/providers/:providerId', roles: ADMIN_ONLY },

  // --- client wallets -------------------------------------------------------
  { methods: ['GET'], path: '/client/wallets', roles: CLIENT },
  { methods: ['POST'], path: '/client/wallets/link', roles: ADMIN_ONLY },
  { methods: ['POST'], path: '/client/wallets/consolidate', roles: ADMIN_ONLY },
  { methods: ['POST'], path: '/client/sponsor/ensure', roles: CLIENT },
  { methods: ['GET'], path: '/client/fees', roles: CLIENT },
  { methods: ['GET'], path: '/client/topups', roles: CLIENT },

  // --- organizations --------------------------------------------------------
  { methods: ['GET'], path: '/orgs', roles: CLIENT },
  { methods: ['POST'], path: '/orgs', roles: ADMIN_ONLY },
  { methods: ['POST'], path: '/orgs/:orgId/archive', roles: ADMIN_ONLY, orgParam: 'orgId' },
  { methods: ['GET'], path: '/orgs/:orgId/debug', roles: CLIENT, orgParam: 'orgId' },
  { methods: ['POST'], path: '/orgs/:orgId/agents', roles: CLIENT, orgParam: 'orgId' },
  {
    methods: ['POST'],
    path: '/orgs/:orgId/client-credential',
    roles: ADMIN_ONLY,
    orgParam: 'orgId',
  },
  {
    methods: ['POST'],
    path: '/orgs/:orgId/agents/:agentId/credential',
    roles: ADMIN_ONLY,
    orgParam: 'orgId',
  },

  // --- legacy agents & operator tooling -------------------------------------
  { methods: ['GET'], path: '/agents', roles: ADMIN_ONLY },
  { methods: ['POST'], path: '/agents', roles: ADMIN_ONLY },
  { methods: ['GET'], path: '/admin/distributor', roles: ADMIN_ONLY },
  { methods: ['GET'], path: '/admin/wallets', roles: ADMIN_ONLY },
  { methods: ['GET'], path: '/admin/house-wallets/transactions', roles: ADMIN_ONLY },
  { methods: ['POST'], path: '/admin/test-topups', roles: ADMIN_ONLY },
];

interface CompiledRule extends RouteRule {
  readonly segments: readonly string[];
  readonly paramCount: number;
}

const COMPILED_RULES: readonly CompiledRule[] = ROUTE_RULES.map((rule) => {
  const segments = rule.path.split('/').filter((s) => s.length > 0);
  return {
    ...rule,
    segments,
    paramCount: segments.filter((s) => s.startsWith(':')).length,
  };
}).sort((a, b) => a.paramCount - b.paramCount || a.segments.length - b.segments.length);

/**
 * Split the request path the way Express will route it:
 *  - the `/api` prefix is matched case-insensitively (Express routes are case-insensitive by
 *    default, so `/API/orgs` reaches `app.get('/api/orgs')`);
 *  - a single trailing slash is optional (`strict routing` is off by default);
 *  - literal segments stay percent-encoded (Express matches the raw pathname) while parameters
 *    are decoded exactly as `req.params` will be.
 */
function apiSegments(rawPath: string): readonly string[] | null {
  const trimmed = rawPath.length > 1 && rawPath.endsWith('/') ? rawPath.slice(0, -1) : rawPath;
  const segments = trimmed.split('/');
  // A well-formed path starts with '/', so the first segment is always empty.
  if (segments.length < 2 || segments[0] !== '') return null;
  if (segments[1]?.toLowerCase() !== 'api') return null;
  return segments.slice(2);
}

type MatchResult =
  | { status: 'match'; rule: CompiledRule; params: Record<string, string> }
  | { status: 'unknown' }
  | { status: 'malformed' };

function matchRoute(method: string, segments: readonly string[]): MatchResult {
  const effectiveMethod = method === 'HEAD' ? 'GET' : method;
  let malformed = false;
  for (const rule of COMPILED_RULES) {
    if (!rule.methods.includes(effectiveMethod)) continue;
    if (rule.segments.length !== segments.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < rule.segments.length; i += 1) {
      const spec = rule.segments[i]!;
      const raw = segments[i]!;
      if (spec.startsWith(':')) {
        // Express never matches an empty path segment against a parameter.
        if (raw.length === 0) {
          ok = false;
          break;
        }
        let decoded: string;
        try {
          decoded = decodeURIComponent(raw);
        } catch {
          malformed = true;
          ok = false;
          break;
        }
        params[spec.slice(1)] = decoded;
      } else if (spec !== raw.toLowerCase()) {
        ok = false;
        break;
      }
    }
    if (ok) return { status: 'match', rule, params };
  }
  return malformed ? { status: 'malformed' } : { status: 'unknown' };
}

function deny(res: Response, result: Result<never>, status: number): void {
  res.status(status).json(result);
}

/**
 * Collect every organization id the caller asked for, from the query string and the `x-org-id`
 * header. Returns `ambiguous` when the request carries more than one distinct value (or repeats
 * the query parameter), so it can be refused instead of silently picking one (AL-05).
 */
function requestedOrgIds(req: Request): { values: string[]; ambiguous: boolean } {
  const values: string[] = [];
  let ambiguous = false;

  const fromQuery = req.query.orgId;
  if (typeof fromQuery === 'string') {
    const trimmed = fromQuery.trim();
    if (trimmed.length > 0) values.push(trimmed);
  } else if (Array.isArray(fromQuery)) {
    // `?orgId=a&orgId=b` (or the same value twice) is never a well-formed request.
    if (fromQuery.length > 1) ambiguous = true;
    for (const entry of fromQuery) {
      if (typeof entry !== 'string') {
        ambiguous = true;
        continue;
      }
      const trimmed = entry.trim();
      if (trimmed.length > 0) values.push(trimmed);
    }
  } else if (fromQuery !== undefined) {
    // Anything else (nested object syntax) is not a plain organization id.
    ambiguous = true;
  }

  const fromHeader = req.header('x-org-id');
  if (typeof fromHeader === 'string' && fromHeader.trim().length > 0) {
    // Repeated headers are joined with ', ' by Node.
    const parts = fromHeader
      .split(',')
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    if (parts.length > 1) ambiguous = true;
    values.push(...parts);
  }

  const distinct = [...new Set(values)];
  if (distinct.length > 1) ambiguous = true;
  return { values: distinct, ambiguous };
}

/** Rewrite the query string so handlers see exactly one `orgId`: the authenticated one. */
function pinOrgId(req: Request, orgId: string): void {
  const queryIndex = req.url.indexOf('?');
  const pathPart = queryIndex >= 0 ? req.url.slice(0, queryIndex) : req.url;
  const search = new URLSearchParams(queryIndex >= 0 ? req.url.slice(queryIndex + 1) : '');
  search.delete('orgId');
  search.set('orgId', orgId);
  req.url = `${pathPart}?${search.toString()}`;
  req.headers['x-org-id'] = orgId;
}

export interface AccessMiddlewareOptions {
  store: SqliteMissionStore;
  network: Network;
  adminToken?: string;
  /**
   * Allow the legacy open local-dev mode (no `API_AUTH_TOKEN` ⇒ admin). Defaults to `false` on
   * `preprod`: on a real network a missing admin token fails closed instead of handing admin
   * authority to anonymous callers (AL-01).
   */
  allowOpenDev?: boolean;
}

/**
 * Resolve the caller and enforce the authorization policy before any route runs:
 *  - authenticates the bearer token (admin token or a stored client/mission/agent credential);
 *  - pins client/mission/agent callers to their organization, refusing ambiguous or foreign ones;
 *  - applies the per-role route table (deny-by-default, canonical paths);
 *  - checks mission ownership/descendant scope and blocks writes on archived orgs.
 * Finer filtering of list responses happens in the route handlers via `getPrincipal`.
 */
export function createAccessMiddleware(options: AccessMiddlewareOptions) {
  const adminToken = options.adminToken?.trim() || undefined;
  const { store, network } = options;
  const allowOpenDev = options.allowOpenDev ?? network !== 'preprod';

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const segments = apiSegments(req.path);
    if (!segments) {
      next();
      return;
    }
    // CORS preflight carries no credentials and is answered by the cors() middleware.
    if (req.method.toUpperCase() === 'OPTIONS') {
      next();
      return;
    }
    try {
      const path = `/${segments.join('/')}`;
      const method = req.method.toUpperCase();
      const match = matchRoute(method, segments);
      if (match.status === 'malformed') {
        deny(res, errCode(ErrorCodes.VALIDATION_ERROR, 'Malformed request path'), 400);
        return;
      }
      const rule = match.status === 'match' ? match.rule : undefined;
      const params = match.status === 'match' ? match.params : {};
      const isPublic = rule !== undefined && rule.roles.includes('anonymous');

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
      } else if (!adminToken && allowOpenDev) {
        // Local simulated network without API_AUTH_TOKEN: open dev mode (never on preprod).
        principal = { kind: 'admin', via: 'open-dev' };
      } else if (!isPublic) {
        deny(res, errCode(ErrorCodes.UNAUTHORIZED, 'Invalid or missing bearer token'), 401);
        return;
      }
      res.locals.principal = principal;

      // Deny-by-default: an unlisted route is refused for every non-admin principal, and an
      // anonymous caller never reaches a handler other than the public ones.
      if (principal.kind === 'anonymous' && !isPublic) {
        deny(res, errCode(ErrorCodes.UNAUTHORIZED, 'Invalid or missing bearer token'), 401);
        return;
      }
      if (principal.kind !== 'admin' && (!rule || !rule.roles.includes(principal.kind))) {
        deny(
          res,
          errCode(
            ErrorCodes.FORBIDDEN,
            `A ${principal.kind} credential cannot call ${method} /api${path}`,
          ),
          403,
        );
        return;
      }

      const { values: requestedOrgs, ambiguous } = requestedOrgIds(req);
      if (ambiguous) {
        deny(
          res,
          errCode(
            ErrorCodes.VALIDATION_ERROR,
            'Ambiguous organization: send orgId at most once and never with a different x-org-id',
          ),
          400,
        );
        return;
      }
      const requestedOrg = requestedOrgs[0];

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
        // The authenticated principal is the only source of organization for every handler.
        pinOrgId(req, principal.orgId);

        // /api/orgs/:orgId/... must target the caller's own organization.
        if (rule?.orgParam && params[rule.orgParam] !== principal.orgId) {
          deny(
            res,
            errCode(ErrorCodes.FORBIDDEN, `This credential belongs to client '${principal.orgId}'`),
            403,
          );
          return;
        }
      }

      const isWrite = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
      const missionParam = rule?.missionParam ? params[rule.missionParam] : undefined;
      const missionId = missionParam && missionParam !== 'root' ? missionParam : undefined;

      let targetOrg: string | undefined =
        principal.kind === 'client' || principal.kind === 'mission' || principal.kind === 'agent'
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
                  errCode(
                    ErrorCodes.FORBIDDEN,
                    'Mission token may only spend or delegate its own mission',
                  ),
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
            errCode(
              ErrorCodes.FORBIDDEN,
              'Mission token may only spend or delegate its own mission',
            ),
            403,
          );
          return;
        }
      }

      // Canonical rule path (never the caller's casing) drives the per-route body checks.
      const rulePath = rule?.path;
      if (isWrite && !(rulePath ?? '').startsWith('/orgs')) {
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
        if (rulePath === '/missions/root' && typeof body.agentId === 'string') {
          agentIds.push(body.agentId);
        }
        if (rulePath === '/missions/:id/delegate' && Array.isArray(body.children)) {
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

        // Close: the remainder always returns to `owner_return_address` (the client Treasury,
        // enforced on-chain), and a mission/legacy-agent token may not change who funds the
        // transaction either: `mode: 'sovereign'` spends the client's Treasury UTxOs for the fee,
        // so it stays reserved to the client and the admin (revised decision 1, point 4).
        if (
          rulePath === '/missions/:id/close' &&
          body.mode === 'sovereign' &&
          (principal.kind === 'mission' || principal.kind === 'agent')
        ) {
          deny(
            res,
            errCode(
              ErrorCodes.FORBIDDEN,
              "A mission credential may only close in 'sponsored' mode; it cannot make the client Treasury pay the fee",
            ),
            403,
          );
          return;
        }

        // CreateRoot always draws from the client's own Treasury.
        if (rulePath === '/missions/root' && targetOrg) {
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
