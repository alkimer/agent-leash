/**
 * Clients (organizations) API — ADR-001 (custodial model) + ADR-002 (client/mission tokens).
 *
 *   GET  /api/orgs                              list clients (admin: all; client: its own)
 *   POST /api/orgs                              create client → Treasury + Sponsor + TOKEN_CLIENTE
 *   POST /api/orgs/:orgId/archive               archive (soft-delete) a client
 *   POST /api/orgs/:orgId/client-credential     rotate TOKEN_CLIENTE (al_cli_…)
 *   POST /api/orgs/:orgId/agents                create a legacy agent of that client → al_agt_…
 *   POST /api/orgs/:orgId/agents/:agentId/credential   rotate a legacy agent token
 *   GET  /api/orgs/:orgId/debug                 wallets, missions, credentials & handoff (debug)
 */

import { createHash } from 'node:crypto';
import { ORG_ID_PATTERN, orgIdCandidates } from './orgId.js';
import path from 'node:path';
import type { Express, NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import {
  CUSTODY_ROOT_REFS,
  encodeEnterpriseTestnetAddress,
  isCustodyRootRef,
  type ChainMode,
  type CustodialKeyring,
  type HdSponsorManager,
  type LocalKeyRegistry,
} from '../chain/index.js';
import {
  ErrorCodes,
  errCode,
  ok,
  type Address,
  type Network,
  type Result,
  type WalletBalanceView,
} from '../shared/index.js';
import type {
  OrganizationRecord,
  SponsorWalletRecord,
  SqliteMissionStore,
} from '../storage/index.js';
import { generateToken, getPrincipal, isAdmin } from './access.js';

export const TREASURY_ROOT_REF = 'default-treasury-root';

export function buildMcpConfig(params: {
  apiUrl: string;
  mcpEntryPath: string;
  token: string;
  orgId?: string;
  missionId?: string;
  legacyAgentEnv?: boolean;
}) {
  const env: Record<string, string> = {
    AGENT_LEASH_API_URL: params.apiUrl,
    ...(params.orgId ? { AGENT_LEASH_ORG_ID: params.orgId } : {}),
    ...(params.missionId ? { AGENT_LEASH_MISSION_ID: params.missionId } : {}),
    ...(params.legacyAgentEnv
      ? { AGENT_LEASH_AGENT_TOKEN: params.token }
      : { AGENT_LEASH_TOKEN: params.token }),
  };
  return {
    mcpServers: {
      'agent-leash': {
        command: 'node',
        args: [params.mcpEntryPath],
        env,
      },
    },
  };
}

export interface OrgRoutesContext {
  network: Network;
  mode: ChainMode;
  store: SqliteMissionStore;
  registry: LocalKeyRegistry;
  /** Derivation manager for Treasuries: separate root material from sponsors and agents. */
  treasuryManager: HdSponsorManager;
  ensureOrgSponsor: (orgId: string) => Promise<SponsorWalletRecord>;
  computeBalance: (address: Address) => Promise<WalletBalanceView>;
  deriveAgentKey: (agentId: string) => { keyHash: string; address: Address };
  publicApiUrl?: string;
  mcpEntryPath?: string;
  /** Real custodial keys (preprod). Absent → simulated keys. */
  keyring?: CustodialKeyring;
}

const OrgIdSchema = z
  .string()
  .trim()
  .regex(ORG_ID_PATTERN, 'orgId: 2-40 chars, lowercase letters, digits or "-"');

const CreateOrgSchema = z
  .object({
    // Optional: when omitted the service generates one from the name (never reusing an id).
    orgId: OrgIdSchema.optional(),
    name: z.string().trim().min(1).max(80),
  })
  .strict();

const ArchiveOrgSchema = z
  .object({
    force: z.boolean().optional(),
  })
  .strict();

const AgentIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/, 'agentId: 1-64 chars, letters, digits, "_", "." or "-"');

const CreateAgentSchema = z.object({ agentId: AgentIdSchema }).strict();

function send<T>(res: Response, result: Result<T>, status = 200): void {
  res.status(result.ok ? status : statusFor(result.error.code)).json(result);
}

function statusFor(code: string): number {
  switch (code) {
    case ErrorCodes.VALIDATION_ERROR:
      return 400;
    case ErrorCodes.UNAUTHORIZED:
      return 401;
    case ErrorCodes.FORBIDDEN:
    case ErrorCodes.ORG_ARCHIVED:
      return 403;
    case ErrorCodes.ORG_NOT_FOUND:
    case ErrorCodes.UNKNOWN_AGENT:
      return 404;
    case ErrorCodes.ORG_CONFLICT:
    case ErrorCodes.ORG_ARCHIVE_BLOCKED:
      return 409;
    default:
      return 500;
  }
}

function zodMessage(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
}

function sumLovelace(...values: string[]): bigint {
  return values.reduce((acc, v) => acc + BigInt(v || '0'), 0n);
}

export function registerOrgRoutes(app: Express, ctx: OrgRoutesContext): void {
  /** True when the client's Treasury and Sponsor were derived from real custodial roots. */
  const orgHasRealKeys = (orgId: string): boolean => {
    const t = ctx.store.getTreasuryWallet(orgId, ctx.network);
    const sp = ctx.store.getSponsorWalletSync(orgId, ctx.network);
    return isCustodyRootRef(t?.rootRef) && isCustodyRootRef(sp?.rootRef);
  };
  const { store, network, registry } = ctx;
  const mcpEntryPath =
    ctx.mcpEntryPath ?? path.resolve(process.cwd(), 'dist', 'mcp', 'index.js');

  const apiUrlFor = (req: Request): string =>
    ctx.publicApiUrl ?? `${req.protocol}://${req.get('host') ?? '127.0.0.1:3001'}/api`;

  const registerClientTreasuryActor = (orgId: string, ownerPkh: string, address: Address) => {
    if (!registry.getActorByKeyHash(ownerPkh)) {
      registry.registerActor({
        actorId: `client:${orgId}`,
        role: 'owner',
        keyHash: ownerPkh,
        address,
        keyTag: `custodial-treasury-${orgId}`,
      });
    }
  };

  const registerAgentActor = (agentId: string, keyHash: string, address: Address) => {
    if (!registry.getActor(agentId)) {
      registry.registerActor({
        actorId: agentId,
        role: 'agent',
        keyHash,
        address,
        keyTag: `auto-agent-${agentId}`,
      });
    }
  };

  /** Missions of a client: matched by its Treasury or Sponsor address. */
  const missionsOfOrg = async (orgId: string) => {
    const all = await store.listMissions();
    return all.filter(
      (m) => store.findOrgIdForMission(network, m.ownerReturnAddress, m.sponsorAddress) === orgId,
    );
  };

  const summarize = async (org: OrganizationRecord) => {
    const treasury = store.getTreasuryWallet(org.orgId, network);
    const clientTreasury = await store.getClientTreasury(org.orgId, network);
    const sponsor = await store.getSponsorWallet(org.orgId, network);
    const agents = store.listAgents(org.orgId).filter((a) => !a.agentId.startsWith('msn-'));
    const missions = await missionsOfOrg(org.orgId);
    const credentials = store.listCredentials(org.orgId);
    return {
      ...org,
      custody: treasury ? 'custodial' : clientTreasury ? 'linked' : 'none',
      realKeys: orgHasRealKeys(org.orgId),
      treasuryAddress: treasury?.treasuryAddress ?? clientTreasury?.returnAddress ?? null,
      sponsorAddress: sponsor?.sponsorAddress ?? null,
      agentCount: agents.length,
      activeMissionCount: missions.filter((m) => m.status === 'ACTIVE').length,
      hasClientCredential: credentials.some((c) => c.kind === 'client' && !c.revokedAt),
    };
  };

  const loadOrg = (orgId: string): Result<OrganizationRecord> => {
    const org = store.getOrganization(orgId);
    // On a real network simulated clients do not exist for the dashboard/API consumers.
    if (org && ctx.keyring && !orgHasRealKeys(orgId)) {
      return errCode(ErrorCodes.ORG_NOT_FOUND, `Client '${orgId}' not found on ${network}`);
    }
    return org ? ok(org) : errCode(ErrorCodes.ORG_NOT_FOUND, `Client '${orgId}' not found`);
  };

  /**
   * Second, independent authorization check at the service layer (AL-01/AL-02): the route table
   * in `access.ts` already refused every other principal, but these handlers hand out credentials
   * and client data, so they never rely on a single middleware. `anonymous` is always refused and
   * a client principal only ever reaches its own organization.
   */
  const authorize = (
    res: Response,
    allowed: ReadonlyArray<'admin' | 'client'>,
    orgId?: string,
  ): boolean => {
    const principal = getPrincipal(res);
    if (principal.kind === 'admin') return allowed.includes('admin');
    if (principal.kind === 'client' && allowed.includes('client')) {
      return orgId === undefined || orgId === principal.orgId;
    }
    return false;
  };

  const refuse = (res: Response): void => {
    const principal = getPrincipal(res);
    if (principal.kind === 'anonymous') {
      send(res, errCode(ErrorCodes.UNAUTHORIZED, 'Authentication required'));
      return;
    }
    send(res, errCode(ErrorCodes.FORBIDDEN, 'This credential cannot perform this operation'));
  };

  // ---------------------------------------------------------------- list
  app.get('/api/orgs', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const principal = getPrincipal(res);
      if (!authorize(res, ['admin', 'client'])) {
        refuse(res);
        return;
      }
      const includeArchived = req.query.includeArchived === 'true';
      let orgs = store.listOrganizations({ includeArchived: isAdmin(principal) && includeArchived });
      if (principal.kind === 'client') orgs = orgs.filter((o) => o.orgId === principal.orgId);
      // Real network: hide clients with simulated keys (they cannot operate here).
      if (ctx.keyring) orgs = orgs.filter((o) => orgHasRealKeys(o.orgId));
      send(res, ok(await Promise.all(orgs.map(summarize))));
    } catch (error) {
      next(error);
    }
  });

  // ---------------------------------------------------------------- create
  app.post('/api/orgs', async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!authorize(res, ['admin'])) {
        refuse(res);
        return;
      }
      const parsed = CreateOrgSchema.safeParse(req.body);
      if (!parsed.success) {
        send(res, errCode(ErrorCodes.VALIDATION_ERROR, zodMessage(parsed.error)));
        return;
      }
      const { name } = parsed.data;
      // No orgId given: generate one from the name. createOrganization (INSERT OR IGNORE)
      // is the atomic uniqueness check, so the first free candidate wins even under races.
      const orgId =
        parsed.data.orgId ??
        orgIdCandidates(name).find((candidate) => store.createOrganization(candidate, name) !== null);
      if (!orgId) {
        send(res, errCode(ErrorCodes.ORG_CONFLICT, 'Could not generate a free client id; try again'));
        return;
      }
      const created = parsed.data.orgId
        ? store.createOrganization(orgId, name)
        : store.getOrganization(orgId);
      if (!created) {
        const existing = store.getOrganization(orgId);
        send(
          res,
          errCode(
            ErrorCodes.ORG_CONFLICT,
            existing?.status === 'ARCHIVED'
              ? `Client '${orgId}' exists and is archived; ids are never reused`
              : `Client '${orgId}' already exists`,
          ),
        );
        return;
      }

      // Wallets are created once per client and reused for every top-up (ADR-001 §2.2).
      const keyring = ctx.keyring;
      const treasury = store.ensureTreasuryWallet({
        orgId,
        network,
        rootRef: keyring ? CUSTODY_ROOT_REFS.treasury : TREASURY_ROOT_REF,
        deriveFn: (accountIndex) => {
          const acc = keyring
            ? keyring.account('treasury', accountIndex)
            : ctx.treasuryManager.derivePublicAccount(network, TREASURY_ROOT_REF, accountIndex);
          return {
            treasuryAddress: acc.address,
            treasuryPkh: acc.keyHash,
            derivationPath: acc.derivationPath,
          };
        },
      });
      registerClientTreasuryActor(orgId, treasury.treasuryPkh, treasury.treasuryAddress);
      await ctx.ensureOrgSponsor(orgId);

      const token = generateToken('client');
      const credential = store.issueCredential({
        credentialId: token.credentialId,
        orgId,
        kind: 'client',
        tokenHash: token.tokenHash,
        tokenPrefix: token.tokenPrefix,
      });
      const apiUrl = apiUrlFor(req);

      send(
        res,
        ok({
          org: await summarize(created),
          clientCredential: { ...credential, token: token.token },
          mcpConfig: buildMcpConfig({ apiUrl, mcpEntryPath, token: token.token, orgId }),
          apiBaseUrl: apiUrl,
          simulatedKeys: !ctx.keyring,
        }),
        201,
      );
    } catch (error) {
      next(error);
    }
  });

  // ---------------------------------------------------------------- archive
  app.post('/api/orgs/:orgId/archive', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = String(req.params.orgId);
      if (!authorize(res, ['admin'], orgId)) {
        refuse(res);
        return;
      }
      const parsed = ArchiveOrgSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        send(res, errCode(ErrorCodes.VALIDATION_ERROR, zodMessage(parsed.error)));
        return;
      }
      const found = loadOrg(orgId);
      if (!found.ok) {
        send(res, found);
        return;
      }
      if (found.data.status === 'ARCHIVED') {
        send(res, ok({ org: await summarize(found.data), warnings: [] as string[] }));
        return;
      }

      const active = (await missionsOfOrg(orgId)).filter((m) => m.status === 'ACTIVE');
      if (active.length > 0) {
        send(
          res,
          errCode(
            ErrorCodes.ORG_ARCHIVE_BLOCKED,
            `Client '${orgId}' has ${active.length} active mission(s). Close them first so the funds return to its Treasury.`,
          ),
        );
        return;
      }

      const clientTreasury = await store.getClientTreasury(orgId, network);
      const sponsor = await store.getSponsorWallet(orgId, network);
      const balances: Array<{ role: string; view: WalletBalanceView }> = [];
      if (clientTreasury) {
        balances.push({ role: 'Treasury', view: await ctx.computeBalance(clientTreasury.returnAddress) });
      }
      if (sponsor) balances.push({ role: 'Sponsor', view: await ctx.computeBalance(sponsor.sponsorAddress) });

      const warnings: string[] = [];
      for (const b of balances) {
        if (b.view.freshness !== 'LIVE') {
          warnings.push(`${b.role} balance could not be verified (${b.view.freshness})`);
        } else if (BigInt(b.view.confirmedLovelace) > 0n) {
          warnings.push(`${b.role} still holds ${b.view.confirmedLovelace} lovelace`);
        }
      }
      if (warnings.length > 0 && !parsed.data.force) {
        send(
          res,
          errCode(
            ErrorCodes.ORG_ARCHIVE_BLOCKED,
            `${warnings.join('; ')}. Withdraw the funds, or archive with force=true (wallets are kept, so the funds stay recoverable).`,
          ),
        );
        return;
      }

      const archived = store.archiveOrganization(orgId);
      send(res, ok({ org: await summarize(archived!), warnings }));
    } catch (error) {
      next(error);
    }
  });

  // ---------------------------------------------------------------- client key rotation (TOKEN_CLIENTE)
  app.post(
    '/api/orgs/:orgId/client-credential',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const orgId = String(req.params.orgId);
        // Issuing a TOKEN_CLIENTE grants authority over the whole Treasury: operators only.
        if (!authorize(res, ['admin'], orgId)) {
          refuse(res);
          return;
        }
        const found = loadOrg(orgId);
        if (!found.ok) {
          send(res, found);
          return;
        }
        if (found.data.status !== 'ACTIVE') {
          send(res, errCode(ErrorCodes.ORG_ARCHIVED, `Client '${orgId}' is archived`));
          return;
        }
        const token = generateToken('client');
        const credential = store.issueCredential({
          credentialId: token.credentialId,
          orgId,
          kind: 'client',
          tokenHash: token.tokenHash,
          tokenPrefix: token.tokenPrefix,
        });
        send(
          res,
          ok({
            ...credential,
            token: token.token,
            mcpConfig: buildMcpConfig({
              apiUrl: apiUrlFor(req),
              mcpEntryPath,
              token: token.token,
              orgId,
            }),
          }),
          201,
        );
      } catch (error) {
        next(error);
      }
    },
  );

  // ---------------------------------------------------------------- legacy agents (ADR-001 compatibility)
  app.post('/api/orgs/:orgId/agents', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = String(req.params.orgId);
      if (!authorize(res, ['admin', 'client'], orgId)) {
        refuse(res);
        return;
      }
      const parsed = CreateAgentSchema.safeParse(req.body);
      if (!parsed.success) {
        send(res, errCode(ErrorCodes.VALIDATION_ERROR, zodMessage(parsed.error)));
        return;
      }
      const found = loadOrg(orgId);
      if (!found.ok) {
        send(res, found);
        return;
      }
      if (found.data.status !== 'ACTIVE') {
        send(res, errCode(ErrorCodes.ORG_ARCHIVED, `Client '${orgId}' is archived`));
        return;
      }
      const { agentId } = parsed.data;
      const existing = store.getAgent(agentId);
      if (existing) {
        send(
          res,
          errCode(
            ErrorCodes.ORG_CONFLICT,
            existing.orgId === orgId
              ? `Agent '${agentId}' already exists in '${orgId}' (rotate its token instead)`
              : `Agent id '${agentId}' is already taken`,
          ),
        );
        return;
      }
      if (registry.getActor(agentId)) {
        send(res, errCode(ErrorCodes.ORG_CONFLICT, `Agent id '${agentId}' is reserved`));
        return;
      }

      if (ctx.keyring && !orgHasRealKeys(orgId)) {
        send(
          res,
          errCode(
            ErrorCodes.ORG_KEYS_SIMULATED,
            `Client '${orgId}' has simulated wallets; create a new client to operate on ${network}`,
          ),
        );
        return;
      }
      const keyring = ctx.keyring;
      const agent = keyring
        ? store.createHdAgent({
            agentId,
            orgId,
            rootRef: CUSTODY_ROOT_REFS.agent,
            deriveFn: (accountIndex) => keyring.account('agent', accountIndex),
          })
        : store.ensureAgent(agentId, () => ctx.deriveAgentKey(agentId), orgId);
      if (!agent) {
        send(res, errCode(ErrorCodes.ORG_CONFLICT, `Agent id '${agentId}' is already taken`));
        return;
      }
      registerAgentActor(agent.agentId, agent.keyHash, agent.address);

      const token = generateToken('agent');
      const credential = store.issueCredential({
        credentialId: token.credentialId,
        orgId,
        kind: 'agent',
        agentId,
        tokenHash: token.tokenHash,
        tokenPrefix: token.tokenPrefix,
      });
      const apiUrl = apiUrlFor(req);
      send(
        res,
        ok({
          agent,
          agentCredential: { ...credential, token: token.token },
          mcpConfig: buildMcpConfig({
            apiUrl,
            mcpEntryPath,
            token: token.token,
            orgId,
            legacyAgentEnv: true,
          }),
          simulatedKeys: !isCustodyRootRef(agent.rootRef),
        }),
        201,
      );
    } catch (error) {
      next(error);
    }
  });

  app.post(
    '/api/orgs/:orgId/agents/:agentId/credential',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const orgId = String(req.params.orgId);
        const agentId = String(req.params.agentId);
        if (!authorize(res, ['admin'], orgId)) {
          refuse(res);
          return;
        }
        const found = loadOrg(orgId);
        if (!found.ok) {
          send(res, found);
          return;
        }
        if (found.data.status !== 'ACTIVE') {
          send(res, errCode(ErrorCodes.ORG_ARCHIVED, `Client '${orgId}' is archived`));
          return;
        }
        const agent = store.getAgent(agentId);
        if (!agent || agent.orgId !== orgId) {
          send(res, errCode(ErrorCodes.UNKNOWN_AGENT, `Agent '${agentId}' not found in '${orgId}'`));
          return;
        }
        const token = generateToken('agent');
        const credential = store.issueCredential({
          credentialId: token.credentialId,
          orgId,
          kind: 'agent',
          agentId,
          tokenHash: token.tokenHash,
          tokenPrefix: token.tokenPrefix,
        });
        send(
          res,
          ok({
            agentCredential: { ...credential, token: token.token },
            mcpConfig: buildMcpConfig({
              apiUrl: apiUrlFor(req),
              mcpEntryPath,
              token: token.token,
              orgId,
              legacyAgentEnv: true,
            }),
          }),
          201,
        );
      } catch (error) {
        next(error);
      }
    },
  );

  // ---------------------------------------------------------------- debug view
  app.get('/api/orgs/:orgId/debug', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = String(req.params.orgId);
      if (!authorize(res, ['admin', 'client'], orgId)) {
        refuse(res);
        return;
      }
      const found = loadOrg(orgId);
      if (!found.ok) {
        send(res, found);
        return;
      }
      const org = found.data;
      const treasury = store.getTreasuryWallet(orgId, network);
      const clientTreasury = await store.getClientTreasury(orgId, network);
      const sponsor = await store.getSponsorWallet(orgId, network);
      const agents = store.listAgents(orgId).filter((a) => !a.agentId.startsWith('msn-'));
      const missions = await missionsOfOrg(orgId);
      const credentials = store.listCredentials(orgId);
      const activeClientCred = credentials.find((c) => c.kind === 'client' && !c.revokedAt) ?? null;
      const activeAgentCred = (agentId: string) =>
        credentials.find((c) => c.kind === 'agent' && !c.revokedAt && c.agentId === agentId) ?? null;

      const wallets: Array<Record<string, unknown>> = [];
      if (clientTreasury) {
        wallets.push({
          role: 'treasury',
          label: 'Treasury (cliente)',
          purpose: 'ADA disponibles del cliente: capital de CreateRoot y retorno de Close',
          address: clientTreasury.returnAddress,
          paymentKeyHash: clientTreasury.ownerPkh,
          source: treasury ? 'custodial-hd' : 'linked',
          rootRef: treasury?.rootRef ?? null,
          accountIndex: treasury?.accountIndex ?? null,
          derivationPath: treasury?.derivationPath ?? null,
          balance: await ctx.computeBalance(clientTreasury.returnAddress),
        });
      }
      if (sponsor) {
        wallets.push({
          role: 'sponsor',
          label: 'Sponsor',
          purpose: 'Paga fees y collateral de las transacciones de este cliente',
          address: sponsor.sponsorAddress,
          paymentKeyHash: sponsor.sponsorPkh,
          source: 'custodial-hd',
          rootRef: sponsor.rootRef,
          accountIndex: sponsor.accountIndex,
          derivationPath: sponsor.derivationPath ?? null,
          balance: await ctx.computeBalance(sponsor.sponsorAddress),
        });
      }

      const apiUrl = apiUrlFor(req);
      const agentViews = agents.map((a) => {
        const own = missions.filter((m) => m.agentPkh === a.keyHash);
        const cred = activeAgentCred(a.agentId);
        return {
          ...a,
          role: 'agent',
          purpose: 'Solo firma Pay/Delegate de sus misiones; nunca tiene fondos',
          activeMissionCount: own.filter((m) => m.status === 'ACTIVE').length,
          totalMissionCount: own.length,
          reservedLovelace: sumLovelace(
            ...own.filter((m) => m.status === 'ACTIVE').map((m) => m.reserved),
          ).toString(),
          credential: cred,
          mcpConfig: buildMcpConfig({
            apiUrl,
            mcpEntryPath,
            token: `<token del agente ${a.agentId}>`,
            orgId,
            legacyAgentEnv: true,
          }),
        };
      });

      const missionViews = missions.map((m) => {
        const cred = store.getActiveMissionCredential(m.id);
        return {
          missionId: m.id,
          rootId: m.rootId,
          parentId: m.parentId,
          ...(m.name ? { name: m.name } : {}),
          depth: m.depth,
          status: m.status,
          reserved: m.reserved,
          spendable: m.spendable,
          expiryMs: m.policy.expiryMs,
          credential: cred,
          mcpConfig: buildMcpConfig({
            apiUrl,
            mcpEntryPath,
            token: `<TOKEN_MISSION de ${m.name ?? m.id.slice(0, 8)}>`,
            missionId: m.id,
          }),
        };
      });

      send(
        res,
        ok({
          org: await summarize(org),
          network,
          mode: ctx.mode,
          simulatedKeys: !orgHasRealKeys(orgId),
          observedAt: new Date().toISOString(),
          wallets,
          agents: agentViews,
          missionTokens: missionViews,
          credentials,
          missions: {
            active: missions.filter((m) => m.status === 'ACTIVE').length,
            total: missions.length,
            reservedLovelace: sumLovelace(
              ...missions.filter((m) => m.status === 'ACTIVE').map((m) => m.reserved),
            ).toString(),
          },
          handoff: {
            apiBaseUrl: apiUrl,
            client: {
              credential: activeClientCred,
              usage: 'Authorization: Bearer <TOKEN_CLIENTE>',
              mcpConfig: buildMcpConfig({
                apiUrl,
                mcpEntryPath,
                token: '<TOKEN_CLIENTE>',
                orgId,
              }),
            },
            missions: missionViews.map((m) => ({
              missionId: m.missionId,
              ...(m.name ? { name: m.name } : {}),
              status: m.status,
              credential: m.credential,
              mcpConfig: m.mcpConfig,
            })),
            agents: agentViews.map((a) => ({
              agentId: a.agentId,
              credential: a.credential,
              mcpConfig: a.mcpConfig,
            })),
            neverShared: [
              'Claves privadas o frases semilla de Treasury, Sponsor o misiones',
              'Direcciones para gastar: los ADA solo se mueven por la API, firmados por Agent-Leash',
            ],
          },
        }),
      );
    } catch (error) {
      next(error);
    }
  });
}

/** Deterministic simulated agent key (same scheme as the legacy memory-mode auto-provisioning). */
export function deriveSimulatedAgentKey(agentId: string): { keyHash: string; address: Address } {
  const keyHash = createHash('sha256').update(`agent-leash:agent:${agentId}`).digest('hex').slice(0, 56);
  return { keyHash, address: encodeEnterpriseTestnetAddress(keyHash) };
}
