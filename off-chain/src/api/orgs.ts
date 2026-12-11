/**
 * Organizations (owners/clients) API — Phase 1 of ADR-001 (custodial model).
 *
 *   GET  /api/orgs                              list owners (admin: all; owner: its own)
 *   POST /api/orgs                              create owner → Treasury + Sponsor + owner API key
 *   POST /api/orgs/:orgId/archive               archive (soft-delete) an owner
 *   POST /api/orgs/:orgId/owner-credential      rotate the owner API key
 *   POST /api/orgs/:orgId/agents                create an agent of that owner → agent token
 *   POST /api/orgs/:orgId/agents/:agentId/credential   rotate an agent token
 *   GET  /api/orgs/:orgId/debug                 wallets, agents, credentials & handoff (debug)
 *
 * Keys: with a `CustodialKeyring` (preprod, ADR-001 D2/D3) the Treasury, Sponsor and agents are
 * real BIP-39/CIP-1852 accounts derived from separate roots. Without it (memory/devnet tests) they
 * are *simulated* (HMAC derivation, no private key behind the address) and responses carry
 * `simulatedKeys: true`: such wallets must never receive real funds.
 */

import { createHash } from 'node:crypto';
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
  .regex(/^[a-z0-9][a-z0-9-]{1,39}$/, 'orgId: 2-40 chars, lowercase letters, digits or "-"');

const CreateOrgSchema = z
  .object({
    orgId: OrgIdSchema,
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
  /** True when the org's Treasury and Sponsor were derived from real custodial roots. */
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

  const registerOwnerActor = (orgId: string, ownerPkh: string, address: Address) => {
    if (!registry.getActorByKeyHash(ownerPkh)) {
      registry.registerActor({
        actorId: `owner:${orgId}`,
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

  /** Missions of an org: matched by its Treasury (owner) or Sponsor address. */
  const missionsOfOrg = async (orgId: string) => {
    const all = await store.listMissions();
    return all.filter(
      (m) => store.findOrgIdForMission(network, m.ownerReturnAddress, m.sponsorAddress) === orgId,
    );
  };

  const mcpConfigFor = (apiUrl: string, orgId: string, agentId: string, token?: string) => ({
    mcpServers: {
      'agent-leash': {
        command: 'node',
        args: [mcpEntryPath],
        env: {
          AGENT_LEASH_API_URL: apiUrl,
          AGENT_LEASH_ORG_ID: orgId,
          AGENT_LEASH_AGENT_TOKEN: token ?? `<token del agente ${agentId}>`,
        },
      },
    },
  });

  const summarize = async (org: OrganizationRecord) => {
    const treasury = store.getTreasuryWallet(org.orgId, network);
    const ownerWallet = await store.getOwnerWallet(org.orgId, network);
    const sponsor = await store.getSponsorWallet(org.orgId, network);
    const agents = store.listAgents(org.orgId);
    const missions = await missionsOfOrg(org.orgId);
    const credentials = store.listCredentials(org.orgId);
    return {
      ...org,
      custody: treasury ? 'custodial' : ownerWallet ? 'linked' : 'none',
      realKeys: orgHasRealKeys(org.orgId),
      treasuryAddress: treasury?.treasuryAddress ?? ownerWallet?.returnAddress ?? null,
      sponsorAddress: sponsor?.sponsorAddress ?? null,
      agentCount: agents.length,
      activeMissionCount: missions.filter((m) => m.status === 'ACTIVE').length,
      hasOwnerCredential: credentials.some((c) => c.kind === 'owner' && !c.revokedAt),
    };
  };

  const loadOrg = (orgId: string): Result<OrganizationRecord> => {
    const org = store.getOrganization(orgId);
    // On a real network simulated organizations do not exist for the dashboard/API consumers.
    if (org && ctx.keyring && !orgHasRealKeys(orgId)) {
      return errCode(ErrorCodes.ORG_NOT_FOUND, `Organization '${orgId}' not found on ${network}`);
    }
    return org ? ok(org) : errCode(ErrorCodes.ORG_NOT_FOUND, `Organization '${orgId}' not found`);
  };

  // ---------------------------------------------------------------- list
  app.get('/api/orgs', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const principal = getPrincipal(res);
      const includeArchived = req.query.includeArchived === 'true';
      let orgs = store.listOrganizations({ includeArchived: isAdmin(principal) && includeArchived });
      if (principal.kind === 'owner') orgs = orgs.filter((o) => o.orgId === principal.orgId);
      // Real network: hide organizations with simulated keys (they cannot operate here).
      if (ctx.keyring) orgs = orgs.filter((o) => orgHasRealKeys(o.orgId));
      send(res, ok(await Promise.all(orgs.map(summarize))));
    } catch (error) {
      next(error);
    }
  });

  // ---------------------------------------------------------------- create
  app.post('/api/orgs', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = CreateOrgSchema.safeParse(req.body);
      if (!parsed.success) {
        send(res, errCode(ErrorCodes.VALIDATION_ERROR, zodMessage(parsed.error)));
        return;
      }
      const { orgId, name } = parsed.data;
      const created = store.createOrganization(orgId, name);
      if (!created) {
        const existing = store.getOrganization(orgId);
        send(
          res,
          errCode(
            ErrorCodes.ORG_CONFLICT,
            existing?.status === 'ARCHIVED'
              ? `Organization '${orgId}' exists and is archived; ids are never reused`
              : `Organization '${orgId}' already exists`,
          ),
        );
        return;
      }

      // Wallets are created once per organization and reused for every top-up (ADR-001 §2.2).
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
      registerOwnerActor(orgId, treasury.treasuryPkh, treasury.treasuryAddress);
      await ctx.ensureOrgSponsor(orgId);

      const token = generateToken('owner');
      const credential = store.issueCredential({
        credentialId: token.credentialId,
        orgId,
        kind: 'owner',
        tokenHash: token.tokenHash,
        tokenPrefix: token.tokenPrefix,
      });

      send(
        res,
        ok({
          org: await summarize(created),
          ownerCredential: { ...credential, token: token.token },
          apiBaseUrl: apiUrlFor(req),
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
            `Organization '${orgId}' has ${active.length} active mission(s). Close them first so the funds return to its Treasury.`,
          ),
        );
        return;
      }

      const ownerWallet = await store.getOwnerWallet(orgId, network);
      const sponsor = await store.getSponsorWallet(orgId, network);
      const balances: Array<{ role: string; view: WalletBalanceView }> = [];
      if (ownerWallet) balances.push({ role: 'Treasury', view: await ctx.computeBalance(ownerWallet.returnAddress) });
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

  // ---------------------------------------------------------------- owner key rotation
  app.post(
    '/api/orgs/:orgId/owner-credential',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const orgId = String(req.params.orgId);
        const found = loadOrg(orgId);
        if (!found.ok) {
          send(res, found);
          return;
        }
        if (found.data.status !== 'ACTIVE') {
          send(res, errCode(ErrorCodes.ORG_ARCHIVED, `Organization '${orgId}' is archived`));
          return;
        }
        const token = generateToken('owner');
        const credential = store.issueCredential({
          credentialId: token.credentialId,
          orgId,
          kind: 'owner',
          tokenHash: token.tokenHash,
          tokenPrefix: token.tokenPrefix,
        });
        send(res, ok({ ...credential, token: token.token }), 201);
      } catch (error) {
        next(error);
      }
    },
  );

  // ---------------------------------------------------------------- agents
  app.post('/api/orgs/:orgId/agents', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = String(req.params.orgId);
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
        send(res, errCode(ErrorCodes.ORG_ARCHIVED, `Organization '${orgId}' is archived`));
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
            `Organization '${orgId}' has simulated wallets; create a new owner to operate on ${network}`,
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
          mcpConfig: mcpConfigFor(apiUrl, orgId, agentId, token.token),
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
        const found = loadOrg(orgId);
        if (!found.ok) {
          send(res, found);
          return;
        }
        if (found.data.status !== 'ACTIVE') {
          send(res, errCode(ErrorCodes.ORG_ARCHIVED, `Organization '${orgId}' is archived`));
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
            mcpConfig: mcpConfigFor(apiUrlFor(req), orgId, agentId, token.token),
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
      const found = loadOrg(orgId);
      if (!found.ok) {
        send(res, found);
        return;
      }
      const org = found.data;
      const treasury = store.getTreasuryWallet(orgId, network);
      const ownerWallet = await store.getOwnerWallet(orgId, network);
      const sponsor = await store.getSponsorWallet(orgId, network);
      const agents = store.listAgents(orgId);
      const missions = await missionsOfOrg(orgId);
      const credentials = store.listCredentials(orgId);
      const activeCred = (kind: 'owner' | 'agent', agentId?: string) =>
        credentials.find(
          (c) => c.kind === kind && !c.revokedAt && (kind === 'owner' || c.agentId === agentId),
        ) ?? null;

      const wallets: Array<Record<string, unknown>> = [];
      if (ownerWallet) {
        wallets.push({
          role: 'treasury',
          label: 'Treasury (owner)',
          purpose: 'ADA disponibles del cliente: capital de CreateRoot y retorno de Close',
          address: ownerWallet.returnAddress,
          paymentKeyHash: ownerWallet.ownerPkh,
          source: treasury ? 'custodial-hd' : 'linked',
          rootRef: treasury?.rootRef ?? null,
          accountIndex: treasury?.accountIndex ?? null,
          derivationPath: treasury?.derivationPath ?? null,
          balance: await ctx.computeBalance(ownerWallet.returnAddress),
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
        const cred = activeCred('agent', a.agentId);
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
          mcpConfig: mcpConfigFor(apiUrl, orgId, a.agentId),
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
            owner: {
              credential: activeCred('owner'),
              usage: 'Authorization: Bearer <API key del owner>',
            },
            agents: agentViews.map((a) => ({
              agentId: a.agentId,
              credential: a.credential,
              mcpConfig: a.mcpConfig,
            })),
            neverShared: [
              'Claves privadas o frases semilla de Treasury, Sponsor o agentes',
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
