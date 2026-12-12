/**
 * C04 — Express REST API for Agent-Leash MVP.
 * Orchestrates C00 (schemas/types/errors), C02 (chain/builder/signer/settlement),
 * and C03 (SQLite store/locks/exposure).
 */

import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import cors from 'cors';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import { z } from 'zod';
import {
  DEFAULT_POLICY_ID,
  DEFAULT_SCRIPT_ADDRESS,
  DEFAULT_SCRIPT_HASH,
  HdSponsorManager,
  MAX_CHILDREN_PER_DELEGATE,
  MAX_DEPTH_LIMIT,
  MAX_RECIPIENTS_LIMIT,
  MIN_UTXO_LOVELACE,
  TEST_DISTRIBUTOR,
  buildCip20Metadata,
  buildCloseTx,
  buildCreateRootTx,
  buildDelegateTx,
  buildPayTx,
  buildTopUpTx,
  decodeMissionDatum,
  encodeEnterpriseTestnetAddress,
  extractCip20Metadata,
  loadBlueprint,
  signAsAgent,
  signAsOwnerDemo,
  signAsSponsor,
  submitAndConfirm,
  type BuiltTx,
  type ChainMode,
  type Cip20Metadata,
  type LocalKeyRegistry,
  CUSTODY_ROOT_REFS,
  DemeterBlockfrostProvider,
  type CustodialKeyring,
  isCustodyRootRef,
} from '../chain/index.js';
import {
  CloseRequestSchema,
  DelegateRequestSchema,
  EnsureSponsorSchema,
  ErrorCodes,
  LinkClientTreasurySchema,
  PayRequestSchema,
  RootRequestSchema,
  TopUpRequestSchema,
  createApiError,
  errCode,
  ok,
  resolveTopUpSplit,
  type Address,
  type ApiError,
  type ChainPort,
  type ClientWalletsView,
  type KeyHash,
  type MissionStatus,
  type MissionView,
  type Network,
  type NetworkManifest,
  type Operation,
  type OperationDetails,
  type OperationKind,
  type PublicationState,
  type Result,
  type WalletBalanceView,
} from '../shared/index.js';
import type { MissionTreeNode, SqliteMissionStore } from '../storage/index.js';
import { createAccessMiddleware, generateToken, getPrincipal, type Principal } from './access.js';
import { buildMcpConfig, deriveSimulatedAgentKey, registerOrgRoutes } from './orgs.js';
import { registerProviderRoutes } from './providers.js';
import { registerRealChainRoutes } from './real-engine.js';

export interface ApiDependencies {
  network: Network;
  mode: ChainMode;
  chain: ChainPort;
  store: SqliteMissionStore;
  registry: LocalKeyRegistry;
  scriptAddress?: Address;
  policyId?: string;
  scriptHash?: string;
  blueprintHash?: string;
  authToken?: string;
  sponsorId?: string;
  ownerId?: string;
  sponsorManager?: HdSponsorManager;
  distributorAddress?: Address;
  defaultOrgId?: string;
  testTopupsEnabled?: boolean;
  /** Derivation manager for custodial Treasuries (separate root from sponsors). */
  treasuryManager?: HdSponsorManager;
  /** Public base URL of this API (e.g. http://127.0.0.1:3001/api) shown in owner/agent handoff. */
  publicApiUrl?: string;
  /** Absolute path of the built MCP stdio entrypoint shown in agent MCP configs. */
  mcpEntryPath?: string;
  /** Real custodial HD keys (ADR-001 D3). Required to run the real engine on preprod. */
  keyring?: CustodialKeyring;
}

/** Keep only visible missions; visible descendants of hidden nodes are lifted to the top level. */
function pruneMissionTree(
  nodes: MissionTreeNode[],
  visible: ReadonlySet<string>,
): MissionTreeNode[] {
  const out: MissionTreeNode[] = [];
  for (const node of nodes) {
    const children = pruneMissionTree(node.children, visible);
    if (visible.has(node.mission.id)) {
      out.push({ ...node, children });
    } else {
      out.push(...children);
    }
  }
  return out;
}

function hashRequestPayload(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function errorStatusCode(code: string): number {
  switch (code) {
    case ErrorCodes.VALIDATION_ERROR:
    case ErrorCodes.INVALID_ADDRESS:
    case ErrorCodes.INVALID_AMOUNT:
    case ErrorCodes.MAINNET_BLOCKED:
    case ErrorCodes.POLICY_VIOLATION:
    case ErrorCodes.RECIPIENT_NOT_ALLOWED:
    case ErrorCodes.MAX_PAYMENT_EXCEEDED:
    case ErrorCodes.DELEGATION_NOT_ALLOWED:
    case ErrorCodes.MAX_DEPTH_EXCEEDED:
    case ErrorCodes.INSUFFICIENT_FUNDS:
    case ErrorCodes.UNKNOWN_AGENT:
    case ErrorCodes.MISSION_EXPIRED:
      return 400;
    case ErrorCodes.UNAUTHORIZED:
      return 401;
    case ErrorCodes.FORBIDDEN:
      return 403;
    case ErrorCodes.MISSION_NOT_FOUND:
    case ErrorCodes.ORG_NOT_FOUND:
      return 404;
    case ErrorCodes.ORG_CONFLICT:
    case ErrorCodes.ORG_ARCHIVE_BLOCKED:
    case ErrorCodes.ORG_KEYS_SIMULATED:
      return 409;
    case ErrorCodes.ORG_ARCHIVED:
      return 403;
    case ErrorCodes.IDEMPOTENCY_CONFLICT:
    case ErrorCodes.UTXO_LOCKED:
    case ErrorCodes.SPONSOR_LOCKED:
    case ErrorCodes.MISSION_NOT_ACTIVE:
      return 409;
    case ErrorCodes.X402_DISABLED:
      return 501;
    case ErrorCodes.CHAIN_UNAVAILABLE:
    case ErrorCodes.TX_STATUS_UNKNOWN:
      return 503;
    default:
      return 500;
  }
}

function sendResult<T>(res: Response, result: Result<T>, successStatus = 200): void {
  if (result.ok) {
    res.status(successStatus).json(result);
    return;
  }
  res.status(errorStatusCode(result.error.code)).json(result);
}

function sendError(res: Response, error: ApiError): void {
  res.status(errorStatusCode(error.code)).json(errCode(error.code, error.message, error.retryable));
}

function extractMissionViewFromOutput(
  output: BuiltTx['outputs'][number],
  agentId: string | undefined,
  observedAt: string,
  name?: string,
): MissionView | null {
  if (!output.inlineDatumCbor) {
    return null;
  }
  const decoded = decodeMissionDatum(output.inlineDatumCbor);
  if (!decoded.ok) {
    return null;
  }
  const datum = decoded.data;
  const reservedBig = BigInt(output.lovelace);
  const spendableBig =
    reservedBig > MIN_UTXO_LOVELACE ? reservedBig - MIN_UTXO_LOVELACE : 0n;

  return {
    id: datum.missionId,
    rootId: datum.rootId,
    parentId: datum.parentId,
    ...(name ? { name } : {}),
    ownerPkh: datum.ownerPkh,
    ownerReturnAddress: datum.ownerReturnAddress,
    sponsorAddress: datum.sponsorAddress,
    agentPkh: datum.agentPkh,
    ...(agentId && !agentId.startsWith('msn-') ? { agentId } : {}),
    depth: datum.depth,
    policy: datum.policy,
    asset: datum.asset,
    reserved: reservedBig.toString(),
    minContinuation: MIN_UTXO_LOVELACE.toString(),
    spendable: spendableBig.toString(),
    utxo: output.ref,
    status: 'ACTIVE',
    observedAt,
  };
}

function paramString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) {
    return value[0] ?? '';
  }
  return value ?? '';
}

function queryString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value.trim();
  }
  return undefined;
}

export function createApp(deps: ApiDependencies): Express {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '1mb' }));

  const loadedBlueprint = loadBlueprint();
  const scriptAddress = deps.scriptAddress ?? DEFAULT_SCRIPT_ADDRESS;
  const scriptHash = deps.scriptHash ?? loadedBlueprint.scriptHash ?? DEFAULT_SCRIPT_HASH;
  const policyId = deps.policyId ?? loadedBlueprint.policyId ?? DEFAULT_POLICY_ID;
  const blueprintHash =
    deps.blueprintHash ??
    createHash('sha256')
      .update(JSON.stringify(loadedBlueprint.raw ?? { scriptHash }))
      .digest('hex');

  // Bearer auth + per-organization scoping (admin / owner / agent). See ./access.ts.
  app.use(
    createAccessMiddleware({
      store: deps.store,
      network: deps.network,
      ...(deps.authToken ? { adminToken: deps.authToken } : {}),
    }),
  );

  const resolveSponsor = () => {
    return deps.sponsorId
      ? deps.registry.getActor(deps.sponsorId)
      : deps.registry.findFirstByRole('sponsor');
  };

  const resolveOwner = (ownerAddress?: Address) => {
    if (ownerAddress) {
      const matched = deps.registry
        .listActors()
        .find((a) => a.role === 'owner' && a.address === ownerAddress);
      if (matched) return matched;
    }
    return deps.ownerId
      ? deps.registry.getActor(deps.ownerId)
      : deps.registry.findFirstByRole('owner');
  };

  const sponsorManager =
    deps.sponsorManager ?? new HdSponsorManager({ defaultNetwork: deps.network });
  const distributorAddress = deps.distributorAddress ?? TEST_DISTRIBUTOR.address;
  const defaultOrgId = deps.defaultOrgId?.trim() || 'org-a';
  const testTopupsEnabled = deps.testTopupsEnabled ?? true;
  const DEFAULT_SPONSOR_ROOT_REF = 'default-sponsor-root';

  const registerDerivedSponsor = (
    orgId: string,
    record: {
      rootRef: string;
      accountIndex: number;
      sponsorAddress: Address;
      sponsorPkh: KeyHash;
    },
  ) => {
    sponsorManager.derivePublicAccount(
      deps.network,
      record.rootRef,
      record.accountIndex,
    );
    const actorId = `sponsor:${orgId}:${record.accountIndex}`;
    const actor = {
      actorId,
      role: 'sponsor' as const,
      keyHash: record.sponsorPkh,
      address: record.sponsorAddress,
      keyTag: `hd-sponsor-${record.rootRef}-${record.accountIndex}`,
    };
    deps.registry.registerActor(actor);
    return actor;
  };

  const ensureOrgSponsorWallet = async (orgId: string) => {
    const keyring = deps.keyring;
    const wallet = await deps.store.ensureSponsorWallet({
      orgId,
      network: deps.network,
      rootRef: keyring ? CUSTODY_ROOT_REFS.sponsor : DEFAULT_SPONSOR_ROOT_REF,
      deriveFn: (accountIndex) => {
        if (keyring) {
          const acc = keyring.account('sponsor', accountIndex);
          return {
            sponsorAddress: acc.address,
            sponsorPkh: acc.keyHash,
            derivationPath: acc.derivationPath,
          };
        }
        const acc = sponsorManager.derivePublicAccount(
          deps.network,
          DEFAULT_SPONSOR_ROOT_REF,
          accountIndex,
        );
        return {
          sponsorAddress: acc.address,
          sponsorPkh: acc.keyHash,
          derivationPath: acc.derivationPath,
        };
      },
    });
    registerDerivedSponsor(orgId, wallet);
    return wallet;
  };

  /**
   * Missions visible to the caller: undefined = everything (admin); otherwise the ids of the
   * owner's organization missions, or of the missions assigned to the agent.
   */
  /**
   * On a real network nothing simulated is shown (user decision 11/12/2026): only organizations
   * whose Treasury and Sponsor come from real HD roots, and their missions/operations/agents.
   */
  const realNetwork = deps.mode === 'preprod';
  const isRealOrg = (orgId: string | null | undefined): boolean => {
    if (!orgId) return false;
    const treasury = deps.store.getTreasuryWallet(orgId, deps.network);
    const sponsor = deps.store.getSponsorWalletSync(orgId, deps.network);
    return isCustodyRootRef(treasury?.rootRef) && isCustodyRootRef(sponsor?.rootRef);
  };
  const missionOrgId = (m: MissionView): string | null =>
    deps.store.findOrgIdForMission(deps.network, m.ownerReturnAddress, m.sponsorAddress);

  const visibleMissionIds = async (
    principal: Principal,
    orgFilter?: string,
  ): Promise<Set<string> | undefined> => {
    const base = await scopedMissionIds(principal, orgFilter);
    if (!realNetwork) return base;
    const all = await deps.store.listMissions();
    return new Set(
      all.filter((m) => (!base || base.has(m.id)) && isRealOrg(missionOrgId(m))).map((m) => m.id),
    );
  };

  const scopedMissionIds = async (
    principal: Principal,
    orgFilter?: string,
  ): Promise<Set<string> | undefined> => {
    // Admins see everything unless they pick a client (?orgId=, e.g. the dashboard selector).
    const scopedOrg =
      principal.kind === 'client'
        ? principal.orgId
        : principal.kind === 'mission' || principal.kind === 'agent'
          ? undefined
          : orgFilter;
    if (principal.kind !== 'agent' && principal.kind !== 'mission' && !scopedOrg) return undefined;
    const all = await deps.store.listMissions();
    if (scopedOrg) {
      return new Set(
        all
          .filter(
            (m) =>
              deps.store.findOrgIdForMission(deps.network, m.ownerReturnAddress, m.sponsorAddress) ===
              scopedOrg,
          )
          .map((m) => m.id),
      );
    }
    if (principal.kind === 'mission') {
      return new Set(
        all
          .filter((m) => deps.store.isMissionDescendant(principal.missionId, m.id))
          .map((m) => m.id),
      );
    }
    if (principal.kind !== 'agent') return undefined;
    const agent = deps.store.getAgent(principal.agentId);
    return new Set(all.filter((m) => agent && m.agentPkh === agent.keyHash).map((m) => m.id));
  };

  const resolveOrgIdForAddress = (
    ownerAddress?: Address,
    sponsorAddress?: Address,
    explicitOrgId?: string,
  ): string => {
    if (explicitOrgId && explicitOrgId.trim().length > 0) {
      return explicitOrgId.trim();
    }
    if (sponsorAddress) {
      const sponsorRow = deps.store.db
        .prepare(
          `SELECT org_id FROM sponsor_wallets WHERE network = ? AND sponsor_address = ? LIMIT 1`,
        )
        .get(deps.network, sponsorAddress) as { org_id: string } | undefined;
      if (sponsorRow?.org_id) return sponsorRow.org_id;
    }
    if (ownerAddress) {
      const ownerRow = deps.store.db
        .prepare(
          `SELECT org_id FROM owner_wallets WHERE network = ? AND return_address = ? LIMIT 1`,
        )
        .get(deps.network, ownerAddress) as { org_id: string } | undefined;
      if (ownerRow?.org_id) return ownerRow.org_id;
    }
    return defaultOrgId;
  };

  const resolveOrgSponsor = async (orgId: string, ownerAddress?: Address) => {
    const resolvedOrgId = resolveOrgIdForAddress(ownerAddress, undefined, orgId);
    const existingSponsor = await deps.store.getSponsorWallet(
      resolvedOrgId,
      deps.network,
    );
    if (existingSponsor) {
      return registerDerivedSponsor(resolvedOrgId, existingSponsor);
    }

    if (resolvedOrgId === defaultOrgId) {
      const fallback = resolveSponsor();
      if (fallback) {
        return fallback;
      }
    }

    const ensured = await deps.store.ensureSponsorWallet({
      orgId: resolvedOrgId,
      network: deps.network,
      rootRef: DEFAULT_SPONSOR_ROOT_REF,
      deriveFn: (accountIndex) => {
        const acc = sponsorManager.derivePublicAccount(
          deps.network,
          DEFAULT_SPONSOR_ROOT_REF,
          accountIndex,
        );
        return {
          sponsorAddress: acc.address,
          sponsorPkh: acc.keyHash,
          derivationPath: acc.derivationPath,
        };
      },
    });
    return registerDerivedSponsor(resolvedOrgId, ensured);
  };

  const resolveOrgSponsorForMission = async (
    orgId: string,
    mission: MissionView,
  ) => {
    const byMissionAddress = deps.registry
      .listActors()
      .find(
        (a) => a.role === 'sponsor' && a.address === mission.sponsorAddress,
      );
    if (byMissionAddress) {
      return byMissionAddress;
    }
    return resolveOrgSponsor(orgId, mission.ownerReturnAddress);
  };

  const computeWalletBalanceView = async (
    address: Address,
    lockedKeys: Set<string>,
  ): Promise<WalletBalanceView> => {
    try {
      const utxos = await deps.chain.listAddressUtxos(address);
      let confirmed = 0n;
      let reserved = 0n;
      for (const utxo of utxos) {
        const value = BigInt(utxo.lovelace);
        confirmed += value;
        const refKey = `${utxo.ref.txHash}#${utxo.ref.outputIndex}`;
        if (lockedKeys.has(refKey) || lockedKeys.has(`utxo:${refKey}`)) {
          reserved += value;
        }
      }
      const free = confirmed > reserved ? confirmed - reserved : 0n;
      return {
        address,
        confirmedLovelace: confirmed.toString(),
        freeLovelace: free.toString(),
        reservedLovelace: reserved.toString(),
        utxoCount: utxos.length,
        freshness: 'LIVE',
      };
    } catch {
      return {
        address,
        confirmedLovelace: '0',
        freeLovelace: '0',
        reservedLovelace: '0',
        utxoCount: 0,
        freshness: 'UNKNOWN',
      };
    }
  };

  const makeInitialOperation = (
    operationId: string,
    kind: OperationKind,
    missionId?: string,
    orgId?: string,
    details?: OperationDetails,
    agentLabel?: string,
  ): Operation => {
    const now = new Date().toISOString();
    const publicationRequested = Boolean(details?.publishOnChain);
    return {
      operationId,
      ...(orgId ? { orgId } : {}),
      ...(agentLabel ? { agentLabel } : {}),
      kind,
      ...(missionId ? { missionId } : {}),
      paymentState: 'CREATED',
      serviceState: 'NOT_REQUESTED',
      rail: 'direct',
      ...(details !== undefined ? { details } : {}),
      publicationRequested,
      publicationState: publicationRequested ? 'PENDING' : 'NOT_REQUESTED',
      createdAt: now,
      updatedAt: now,
    };
  };

  const mcpEntryPath =
    deps.mcpEntryPath ?? path.resolve(process.cwd(), 'dist', 'mcp', 'index.js');
  const apiUrlFor = (req: Request): string =>
    deps.publicApiUrl ?? `${req.protocol}://${req.get('host') ?? '127.0.0.1:3001'}/api`;
  const readAgentLabel = (req: Request): string | undefined => {
    const raw = req.header('x-agent-label')?.trim();
    return raw ? raw.slice(0, 64) : undefined;
  };
  const issueMissionCredential = (params: {
    req: Request;
    orgId: string;
    missionId: string;
    expiryMs: number;
  }) => {
    const tok = generateToken('mission');
    const credential = deps.store.issueCredential({
      credentialId: tok.credentialId,
      orgId: params.orgId,
      kind: 'mission',
      missionId: params.missionId,
      tokenHash: tok.tokenHash,
      tokenPrefix: tok.tokenPrefix,
      expiresAt: new Date(params.expiryMs).toISOString(),
    });
    return {
      missionToken: tok.token,
      missionCredential: { ...credential, token: tok.token },
      mcpConfig: buildMcpConfig({
        apiUrl: apiUrlFor(params.req),
        mcpEntryPath,
        token: tok.token,
        missionId: params.missionId,
      }),
    };
  };

  registerOrgRoutes(app, {
    network: deps.network,
    mode: deps.mode,
    store: deps.store,
    registry: deps.registry,
    treasuryManager:
      deps.treasuryManager ??
      new HdSponsorManager({
        rootMaterial: 'agent-leash-hd-treasury-devnet-v1',
        defaultNetwork: deps.network,
        defaultRootRef: 'default-treasury-root',
      }),
    ensureOrgSponsor: ensureOrgSponsorWallet,
    computeBalance: (address) =>
      computeWalletBalanceView(address, new Set(deps.store.listLockedUtxoKeys())),
    deriveAgentKey: deriveSimulatedAgentKey,
    ...(deps.keyring ? { keyring: deps.keyring } : {}),
    ...(deps.publicApiUrl ? { publicApiUrl: deps.publicApiUrl } : {}),
    ...(deps.mcpEntryPath ? { mcpEntryPath: deps.mcpEntryPath } : {}),
  });

  registerProviderRoutes(app, { store: deps.store, network: deps.network });

  app.get('/api/health', (_req: Request, res: Response) => {
    sendResult(
      res,
      ok({
        ok: true,
        network: deps.network,
        mode: deps.mode,
        timestamp: new Date().toISOString(),
      }),
    );
  });

  const getRuntimeSetting = (key: string, fallback: string): string => {
    return deps.store.getRuntimeConfigValue(key) ?? fallback;
  };

  const checkOnChainPublicationPolicy = (
    details?: OperationDetails,
  ): Result<void> => {
    if (details?.publishOnChain === true) {
      const allowed = getRuntimeSetting('allow_onchain_metadata', 'true');
      if (allowed === 'false' || allowed === '0') {
        return errCode(
          ErrorCodes.FORBIDDEN,
          'Publication on-chain is disabled by organization policy',
        );
      }
    }
    return ok(undefined);
  };

  const reconcileOperationMetadata = async (params: {
    txHash: string;
    builtFee: string;
    operationId: string;
    kind: OperationKind;
    details?: OperationDetails;
  }): Promise<{
    confirmedFeeLovelace: string;
    publicationState: PublicationState;
    metadataVerifiedAt?: string;
    publishedMetadata?: Cip20Metadata;
  }> => {
    const confirmedTx = await deps.chain.getConfirmedTx(params.txHash);
    const confirmedFeeLovelace = confirmedTx?.fee ?? params.builtFee;

    if (params.details?.publishOnChain !== true) {
      return {
        confirmedFeeLovelace,
        publicationState: 'NOT_REQUESTED',
      };
    }

    if (!confirmedTx) {
      return {
        confirmedFeeLovelace,
        publicationState: 'PENDING',
      };
    }

    const publishedMetadata = extractCip20Metadata(confirmedTx);
    const expectedRes = buildCip20Metadata(
      params.operationId,
      params.kind,
      params.details.publicDescription,
      params.details,
    );
    const expectedMsg = expectedRes.ok ? expectedRes.data['674'].msg : null;
    const actualMsg = publishedMetadata?.['674']?.msg;
    const matched =
      expectedMsg !== null &&
      Array.isArray(actualMsg) &&
      actualMsg.length === expectedMsg.length &&
      actualMsg.every((line, idx) => line === expectedMsg[idx]);

    if (matched && publishedMetadata) {
      return {
        confirmedFeeLovelace,
        publicationState: 'VERIFIED',
        metadataVerifiedAt: new Date().toISOString(),
        publishedMetadata,
      };
    }

    return {
      confirmedFeeLovelace,
      publicationState: 'MISMATCH',
      ...(publishedMetadata ? { publishedMetadata } : {}),
    };
  };

  // ADR-001 D4/D5: on a real network every chain-writing route is served by the real engine
  // (MeshJS + custodial keys). The simulated handlers below are only reachable in memory/devnet.
  if (deps.mode === 'preprod') {
    if (!deps.keyring || !(deps.chain instanceof DemeterBlockfrostProvider)) {
      throw new Error('preprod mode needs a CustodialKeyring and a Demeter chain provider');
    }
    registerRealChainRoutes(app, {
      network: deps.network,
      store: deps.store,
      chain: deps.chain,
      keyring: deps.keyring,
      makeInitialOperation,
      checkPublication: checkOnChainPublicationPolicy,
      reconcile: reconcileOperationMetadata,
      runtimeSetting: getRuntimeSetting,
      statusCode: errorStatusCode,
      ...(deps.publicApiUrl ? { publicApiUrl: deps.publicApiUrl } : {}),
      mcpEntryPath,
    });
  }

  app.get('/api/config', (_req: Request, res: Response) => {
    sendResult(res, ok(deps.store.listRuntimeConfig()));
  });

  app.patch('/api/config', (req: Request, res: Response) => {
    const parsed = z
      .object({
        key: z.string().trim().min(1).max(64),
        value: z
          .string()
          .regex(
            /^(0|[1-9][0-9]*|true|false)$/,
            "value must be an unsigned integer string or 'true'/'false'",
          ),
        description: z.string().trim().max(256).optional(),
      })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) {
      sendResult(
        res,
        errCode(
          ErrorCodes.VALIDATION_ERROR,
          parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        ),
      );
      return;
    }
    const updated = deps.store.setRuntimeConfigValue(
      parsed.data.key,
      parsed.data.value,
      parsed.data.description,
    );
    sendResult(res, ok(updated));
  });

  // Rehydrate client Treasury actors of every organization so CreateRoot/Close can resolve them
  for (const treasury of deps.store.listClientTreasuries(deps.network)) {
    if (!deps.registry.getActorByKeyHash(treasury.ownerPkh)) {
      deps.registry.registerActor({
        actorId: `client:${treasury.orgId}`,
        role: 'owner',
        keyHash: treasury.ownerPkh,
        address: treasury.returnAddress,
        keyTag: `custodial-treasury-${treasury.orgId}`,
      });
    }
  }

  // Rehydrate any previously provisioned agents from SQLite into the in-memory registry
  for (const savedAgent of deps.store.listAgents()) {
    if (!deps.registry.getActor(savedAgent.agentId)) {
      deps.registry.registerActor({
        actorId: savedAgent.agentId,
        role: 'agent',
        keyHash: savedAgent.keyHash,
        address: savedAgent.address,
        keyTag: `sqlite-agent-${savedAgent.agentId}`,
      });
    }
  }

  const resolveOrProvisionAgent = (agentId: string, orgId?: string) => {
    const existing = deps.registry.getActor(agentId);
    if (existing) {
      return existing;
    }
    if (deps.mode === 'preprod') {
      return undefined;
    }
    const provisioned = deps.store.ensureAgent(agentId, () => deriveSimulatedAgentKey(agentId), orgId);
    deps.registry.registerActor({
      actorId: provisioned.agentId,
      role: 'agent',
      keyHash: provisioned.keyHash,
      address: provisioned.address,
      keyTag: `auto-agent-${provisioned.agentId}`,
    });
    return deps.registry.getActor(provisioned.agentId);
  };

  app.get('/api/auth/whoami', (_req: Request, res: Response) => {
    const principal = getPrincipal(res);
    sendResult(res, ok(principal));
  });

  app.get('/api/agents', (_req: Request, res: Response) => {
    const principal = getPrincipal(res);
    if (realNetwork) {
      // Only custodial HD agents of real clients (excluding internal per-mission keys `msn-*`).
      const real = deps.store
        .listAgents(principal.kind === 'client' ? principal.orgId : undefined)
        .filter((a) => !a.agentId.startsWith('msn-') && isCustodyRootRef(a.rootRef) && isRealOrg(a.orgId))
        .map((a) => ({ agentId: a.agentId, keyHash: a.keyHash, address: a.address, orgId: a.orgId }));
      sendResult(res, ok(real));
      return;
    }
    const orgAgentIds =
      principal.kind === 'client'
        ? new Set(deps.store.listAgents(principal.orgId).map((a) => a.agentId))
        : undefined;
    const fromRegistry = deps.registry
      .listActors()
      .filter(
        (a) =>
          a.role === 'agent' &&
          !a.actorId.startsWith('msn-') &&
          (!orgAgentIds || orgAgentIds.has(a.actorId)),
      )
      .map((a) => ({
        agentId: a.actorId,
        keyHash: a.keyHash,
        address: a.address,
      }));
    sendResult(res, ok(fromRegistry));
  });

  app.post('/api/agents', (req: Request, res: Response) => {
    const parsed = z
      .object({
        agentId: z.string().trim().min(1).max(64),
      })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) {
      sendResult(
        res,
        errCode(
          ErrorCodes.VALIDATION_ERROR,
          parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        ),
      );
      return;
    }
    const actor = resolveOrProvisionAgent(parsed.data.agentId);
    if (!actor || actor.role !== 'agent') {
      sendResult(
        res,
        errCode(
          ErrorCodes.UNKNOWN_AGENT,
          `Agent '${parsed.data.agentId}' could not be provisioned in ${deps.mode} mode`,
        ),
      );
      return;
    }
    sendResult(
      res,
      ok({
        agentId: actor.actorId,
        keyHash: actor.keyHash,
        address: actor.address,
      }),
    );
  });

  app.get('/api/manifest', (_req: Request, res: Response) => {
    const manifest: NetworkManifest = {
      protocolVersion: 1,
      network: deps.network,
      networkIdentity: {
        networkId: 0,
        protocolMagic: deps.network === 'preprod' ? 1 : 42,
      },
      scriptHash,
      policyId,
      scriptAddress,
      blueprintHash,
      operationalCaps: {
        maxRootAmountLovelace: '50000000000',
        maxFeeLovelace: '2000000',
        maxCollateralLovelace: '5000000',
        maxChildrenPerDelegate: MAX_CHILDREN_PER_DELEGATE,
        maxDepth: MAX_DEPTH_LIMIT,
        maxRecipients: MAX_RECIPIENTS_LIMIT,
      },
    };
    sendResult(res, ok(manifest));
  });

  app.get('/api/missions', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const rootId = queryString(req.query.rootId);
      const statusRaw = queryString(req.query.status);
      const status = statusRaw as MissionStatus | undefined;
      const [allMissions, fullTree, visible] = await Promise.all([
        deps.store.listMissions({ rootId, status }),
        deps.store.getMissionTree(rootId),
        visibleMissionIds(getPrincipal(res), queryString(req.query.orgId)),
      ]);
      const missions = visible ? allMissions.filter((m) => visible.has(m.id)) : allMissions;
      const tree = visible ? pruneMissionTree(fullTree, visible) : fullTree;
      sendResult(res, ok({ missions, tree }));
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/missions/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = paramString(req.params.id);
      const mission = await deps.store.getMission(id);
      if (!mission || (realNetwork && !isRealOrg(missionOrgId(mission)))) {
        sendResult(res, errCode(ErrorCodes.MISSION_NOT_FOUND, `Mission '${id}' not found`));
        return;
      }
      const principal = getPrincipal(res);
      if (principal.kind === 'mission' && !deps.store.isMissionDescendant(principal.missionId, mission.id)) {
        sendResult(
          res,
          errCode(ErrorCodes.FORBIDDEN, 'Mission is outside the scope of this mission token'),
        );
        return;
      }
      sendResult(res, ok(mission));
    } catch (error) {
      next(error);
    }
  });

  // Rotate / issue a fresh TOKEN_MISSION (al_msn_…) for an active mission (admin or client).
  app.post('/api/missions/:id/token', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = paramString(req.params.id);
      const mission = await deps.store.getMission(id);
      if (!mission || (realNetwork && !isRealOrg(missionOrgId(mission)))) {
        sendResult(res, errCode(ErrorCodes.MISSION_NOT_FOUND, `Mission '${id}' not found`));
        return;
      }
      const orgId = missionOrgId(mission);
      if (!orgId) {
        sendResult(res, errCode(ErrorCodes.ORG_NOT_FOUND, `No client owns mission '${id}'`));
        return;
      }
      const org = deps.store.getOrganization(orgId);
      if (org?.status === 'ARCHIVED') {
        sendResult(res, errCode(ErrorCodes.ORG_ARCHIVED, `Client '${orgId}' is archived`));
        return;
      }
      if (mission.status !== 'ACTIVE') {
        sendResult(res, errCode(ErrorCodes.MISSION_NOT_ACTIVE, `Mission '${id}' is ${mission.status}`));
        return;
      }
      if (Date.now() >= mission.policy.expiryMs) {
        sendResult(res, errCode(ErrorCodes.MISSION_EXPIRED, `Mission '${id}' has expired`));
        return;
      }
      const issued = issueMissionCredential({
        req,
        orgId,
        missionId: mission.id,
        expiryMs: mission.policy.expiryMs,
      });
      sendResult(res, ok({ missionId: mission.id, ...(mission.name ? { name: mission.name } : {}), ...issued }), 201);
    } catch (error) {
      next(error);
    }
  });

  // Revoke the active TOKEN_MISSION (al_msn_…) of a mission without touching the on-chain UTxO.
  app.post('/api/missions/:id/token/revoke', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = paramString(req.params.id);
      const mission = await deps.store.getMission(id);
      if (!mission || (realNetwork && !isRealOrg(missionOrgId(mission)))) {
        sendResult(res, errCode(ErrorCodes.MISSION_NOT_FOUND, `Mission '${id}' not found`));
        return;
      }
      const orgId = missionOrgId(mission);
      if (!orgId) {
        sendResult(res, errCode(ErrorCodes.ORG_NOT_FOUND, `No client owns mission '${id}'`));
        return;
      }
      const revokedCount = deps.store.revokeMissionCredentials(orgId, mission.id);
      sendResult(res, ok({ missionId: mission.id, revokedCount }));
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/missions/root', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const defaultOwner = resolveOwner();
      const rawBody =
        typeof req.body === 'object' && req.body !== null
          ? {
              ...(req.body as Record<string, unknown>),
              ...((req.body as Record<string, unknown>).ownerAddress === undefined && defaultOwner
                ? { ownerAddress: defaultOwner.address }
                : {}),
            }
          : req.body;

      const parsed = RootRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        sendResult(
          res,
          errCode(
            ErrorCodes.VALIDATION_ERROR,
            parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          ),
        );
        return;
      }

      const payload = parsed.data;
      const orgId = resolveOrgIdForAddress(
        payload.ownerAddress,
        undefined,
        queryString(req.query.orgId) ?? queryString(req.header('x-org-id')),
      );
      const sponsor = await resolveOrgSponsor(orgId, payload.ownerAddress);
      const owner = resolveOwner(payload.ownerAddress);
      if (!owner) {
        sendResult(
          res,
          errCode(ErrorCodes.VALIDATION_ERROR, 'No matching client Treasury actor registered'),
        );
        return;
      }
      const assignedAgentId = payload.agentId ?? `msn-${randomBytes(6).toString('hex')}`;
      const agent = resolveOrProvisionAgent(assignedAgentId, orgId);
      if (!agent || agent.role !== 'agent') {
        sendResult(
          res,
          errCode(
            ErrorCodes.UNKNOWN_AGENT,
            `Agent '${assignedAgentId}' is not registered`,
          ),
        );
        return;
      }
      if (payload.policy.recipients.includes(agent.address)) {
        sendResult(
          res,
          errCode(ErrorCodes.POLICY_VIOLATION, 'The mission agent cannot be one of its own recipients'),
        );
        return;
      }

      const policyCheck = checkOnChainPublicationPolicy(payload.details);
      if (!policyCheck.ok) {
        sendResult(res, policyCheck);
        return;
      }

      const agentLabel = readAgentLabel(req);
      const requestHash = hashRequestPayload({ ...payload, details: payload.details });
      const idem = await deps.store.createOperationIdempotent(
        owner.actorId,
        makeInitialOperation(
          payload.operationId,
          'CREATE_ROOT',
          undefined,
          orgId,
          payload.details,
          agentLabel,
        ),
        requestHash,
      );
      if (!idem.ok) {
        sendResult(res, idem);
        return;
      }
      if (!idem.data.created) {
        const existingOp = idem.data.operation;
        const existingMission = existingOp.missionId
          ? await deps.store.getMission(existingOp.missionId)
          : null;
        sendResult(res, ok({ operation: existingOp, mission: existingMission }));
        return;
      }

      const sponsorLock = deps.store.acquireLock(
        `sponsor:${sponsor.address}`,
        payload.operationId,
        'sponsor',
      );
      if (!sponsorLock.ok) {
        await deps.store.updateOperationState(payload.operationId, {
          paymentState: 'FAILED',
          error: sponsorLock.error,
        });
        sendResult(res, sponsorLock);
        return;
      }

      try {
        const [ownerUtxos, sponsorUtxos, tip] = await Promise.all([
          deps.chain.listAddressUtxos(payload.ownerAddress),
          deps.chain.listAddressUtxos(sponsor.address),
          deps.chain.chainTip(),
        ]);

        const built = buildCreateRootTx({
          request: payload,
          ownerPkh: owner.keyHash,
          agentPkh: agent.keyHash,
          sponsorAddress: sponsor.address,
          sponsorPkh: sponsor.keyHash,
          ownerUtxos,
          sponsorUtxos,
          nowMs: tip.timeMs,
          currentSlot: tip.slot,
          scriptAddress,
          policyId,
          feeLovelace: getRuntimeSetting('sim_fee_lovelace', '250000'),
          ...(payload.details?.publishOnChain === true
            ? {
                publishOnChain: true,
                publicDescription: payload.details.publicDescription,
              }
            : {}),
        });

        if (!built.ok) {
          await deps.store.updateOperationState(payload.operationId, {
            paymentState: 'FAILED',
            error: built.error,
          });
          sendResult(res, built);
          return;
        }

        const ownerSigned = signAsOwnerDemo(
          built.data.txCbor,
          owner.actorId,
          deps.registry,
        );
        if (!ownerSigned.ok) {
          await deps.store.updateOperationState(payload.operationId, {
            paymentState: 'FAILED',
            error: ownerSigned.error,
          });
          sendResult(res, ownerSigned);
          return;
        }

        const sponsorSigned = signAsSponsor(
          ownerSigned.data.txCbor,
          sponsor.actorId,
          deps.registry,
        );
        if (!sponsorSigned.ok) {
          await deps.store.updateOperationState(payload.operationId, {
            paymentState: 'FAILED',
            error: sponsorSigned.error,
          });
          sendResult(res, sponsorSigned);
          return;
        }

        const settlement = await submitAndConfirm(deps.chain, sponsorSigned.data.txCbor);
        if (!settlement.ok) {
          await deps.store.updateOperationState(payload.operationId, {
            paymentState: 'FAILED',
            error: settlement.error,
          });
          sendResult(res, settlement);
          return;
        }

        const observedAt = new Date().toISOString();
        const missionOutput = built.data.outputs[0];
        const mission = missionOutput
          ? extractMissionViewFromOutput(missionOutput, assignedAgentId, observedAt, payload.name)
          : null;

        const reconciled = await reconcileOperationMetadata({
          txHash: settlement.data.txHash,
          builtFee: built.data.fee,
          operationId: payload.operationId,
          kind: 'CREATE_ROOT',
          details: payload.details,
        });

        if (settlement.data.status === 'CONFIRMED') {
          if (mission) {
            await deps.store.upsertMission(mission);
          }
          await deps.store.recordFee({
            orgId,
            network: deps.network,
            txHash: settlement.data.txHash,
            costType: 'NETWORK_FEE',
            amount: reconciled.confirmedFeeLovelace,
            operationId: payload.operationId,
            missionId: built.data.missionId,
            sponsorAddress: sponsor.address,
          });
        }

        const finalState =
          settlement.data.status === 'CONFIRMED'
            ? 'CONFIRMED'
            : settlement.data.status === 'REJECTED'
              ? 'REJECTED'
              : 'UNKNOWN';

        const updatedOp = await deps.store.updateOperationState(payload.operationId, {
          paymentState: finalState,
          missionId: built.data.missionId,
          txHash: settlement.data.txHash,
          fee: built.data.fee,
          confirmedFeeLovelace: reconciled.confirmedFeeLovelace,
          publicationState: reconciled.publicationState,
          ...(reconciled.metadataVerifiedAt
            ? { metadataVerifiedAt: reconciled.metadataVerifiedAt }
            : {}),
          ...(reconciled.publishedMetadata
            ? { publishedMetadata: reconciled.publishedMetadata }
            : {}),
          amount: payload.amount,
          rail: 'direct',
          ...(settlement.data.reason
            ? {
                error: {
                  code: ErrorCodes.TX_SUBMIT_FAILED,
                  message: settlement.data.reason,
                  retryable: finalState === 'UNKNOWN',
                },
              }
            : {}),
        });

        if (!updatedOp.ok) {
          sendResult(res, updatedOp);
          return;
        }

        const issued =
          settlement.data.status === 'CONFIRMED' && mission
            ? issueMissionCredential({
                req,
                orgId,
                missionId: mission.id,
                expiryMs: mission.policy.expiryMs,
              })
            : null;

        sendResult(res, ok({ operation: updatedOp.data, mission, ...(issued ?? {}) }), 201);
      } finally {
        deps.store.releaseLocksForOperation(payload.operationId);
      }
    } catch (error) {
      next(error);
    }
  });

  app.post(
    '/api/missions/:id/delegate',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const missionId = paramString(req.params.id);
        const parsed = DelegateRequestSchema.safeParse(req.body);
        if (!parsed.success) {
          sendResult(
            res,
            errCode(
              ErrorCodes.VALIDATION_ERROR,
              parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
            ),
          );
          return;
        }
        const payload = parsed.data;

        const parentMission = await deps.store.getMission(missionId);
        if (!parentMission) {
          sendResult(
            res,
            errCode(ErrorCodes.MISSION_NOT_FOUND, `Mission '${missionId}' not found`),
          );
          return;
        }

        const orgId = resolveOrgIdForAddress(
          parentMission.ownerReturnAddress,
          parentMission.sponsorAddress,
          queryString(req.query.orgId) ?? queryString(req.header('x-org-id')),
        );
        const sponsor = await resolveOrgSponsorForMission(orgId, parentMission);

        const parentAgent = deps.registry.getActorByKeyHash(parentMission.agentPkh);
        if (!parentAgent || parentAgent.role !== 'agent') {
          sendResult(
            res,
            errCode(
              ErrorCodes.UNKNOWN_AGENT,
              `Parent mission agent '${parentMission.agentPkh}' is not registered`,
            ),
          );
          return;
        }

        const childAgentPkhs: Record<string, KeyHash> = {};
        for (let i = 0; i < payload.children.length; i += 1) {
          const child = payload.children[i]!;
          const childAgentId = child.agentId ?? `msn-${randomBytes(6).toString('hex')}`;
          const childActor = resolveOrProvisionAgent(childAgentId, orgId);
          if (!childActor || childActor.role !== 'agent') {
            sendResult(
              res,
              errCode(
                ErrorCodes.UNKNOWN_AGENT,
                `Child agent '${childAgentId}' is not registered`,
              ),
            );
            return;
          }
          if (child.policy.recipients.includes(childActor.address)) {
            sendResult(
              res,
              errCode(
                ErrorCodes.POLICY_VIOLATION,
                `Child agent '${child.agentId ?? `#${i + 1}`}' cannot be its own recipient`,
              ),
            );
            return;
          }
          if (child.agentId) {
            childAgentPkhs[child.agentId] = childActor.keyHash;
          }
          childAgentPkhs[`__idx:${i}`] = childActor.keyHash;
        }

        const policyCheck = checkOnChainPublicationPolicy(payload.details);
        if (!policyCheck.ok) {
          sendResult(res, policyCheck);
          return;
        }

        const agentLabel = readAgentLabel(req);
        const requestHash = hashRequestPayload({
          missionId,
          ...payload,
          details: payload.details,
        });
        const idem = await deps.store.createOperationIdempotent(
          parentAgent.actorId,
          makeInitialOperation(
            payload.operationId,
            'DELEGATE',
            missionId,
            orgId,
            payload.details,
            agentLabel,
          ),
          requestHash,
        );
        if (!idem.ok) {
          sendResult(res, idem);
          return;
        }
        if (!idem.data.created) {
          sendResult(res, ok(idem.data.operation));
          return;
        }

        const missionLock = deps.store.acquireLock(
          `mission:${missionId}`,
          payload.operationId,
          'utxo',
        );
        if (!missionLock.ok) {
          await deps.store.updateOperationState(payload.operationId, {
            paymentState: 'FAILED',
            error: missionLock.error,
          });
          sendResult(res, missionLock);
          return;
        }

        const sponsorLock = deps.store.acquireLock(
          `sponsor:${sponsor.address}`,
          payload.operationId,
          'sponsor',
        );
        if (!sponsorLock.ok) {
          deps.store.releaseLocksForOperation(payload.operationId);
          await deps.store.updateOperationState(payload.operationId, {
            paymentState: 'FAILED',
            error: sponsorLock.error,
          });
          sendResult(res, sponsorLock);
          return;
        }

        try {
          const parentUtxo = parentMission.utxo
            ? await deps.chain.getUtxo(parentMission.utxo)
            : null;
          if (!parentUtxo) {
            const apiError = createApiError(
              ErrorCodes.MISSION_NOT_ACTIVE,
              `Parent mission '${missionId}' UTxO is not active on chain`,
            );
            await deps.store.updateOperationState(payload.operationId, {
              paymentState: 'FAILED',
              error: apiError,
            });
            sendError(res, apiError);
            return;
          }

          const [sponsorUtxos, tip] = await Promise.all([
            deps.chain.listAddressUtxos(sponsor.address),
            deps.chain.chainTip(),
          ]);

          const built = buildDelegateTx({
            request: payload,
            parentMission,
            parentUtxo,
            childAgentPkhs,
            sponsorPkh: sponsor.keyHash,
            sponsorUtxos,
            nowMs: tip.timeMs,
            currentSlot: tip.slot,
            scriptAddress,
            policyId,
            feeLovelace: getRuntimeSetting('sim_fee_lovelace', '250000'),
            ...(payload.details?.publishOnChain === true
              ? {
                  publishOnChain: true,
                  publicDescription: payload.details.publicDescription,
                }
              : {}),
          });

          if (!built.ok) {
            await deps.store.updateOperationState(payload.operationId, {
              paymentState: 'FAILED',
              error: built.error,
            });
            sendResult(res, built);
            return;
          }

          const agentSigned = signAsAgent(
            built.data.txCbor,
            parentAgent.actorId,
            deps.registry,
          );
          if (!agentSigned.ok) {
            await deps.store.updateOperationState(payload.operationId, {
              paymentState: 'FAILED',
              error: agentSigned.error,
            });
            sendResult(res, agentSigned);
            return;
          }

          const sponsorSigned = signAsSponsor(
            agentSigned.data.txCbor,
            sponsor.actorId,
            deps.registry,
          );
          if (!sponsorSigned.ok) {
            await deps.store.updateOperationState(payload.operationId, {
              paymentState: 'FAILED',
              error: sponsorSigned.error,
            });
            sendResult(res, sponsorSigned);
            return;
          }

          const settlement = await submitAndConfirm(deps.chain, sponsorSigned.data.txCbor);
          if (!settlement.ok) {
            await deps.store.updateOperationState(payload.operationId, {
              paymentState: 'FAILED',
              error: settlement.error,
            });
            sendResult(res, settlement);
            return;
          }

          const reconciled = await reconcileOperationMetadata({
            txHash: settlement.data.txHash,
            builtFee: built.data.fee,
            operationId: payload.operationId,
            kind: 'DELEGATE',
            details: payload.details,
          });

          const observedAt = new Date().toISOString();
          const childIdList = built.data.childIds ?? [];
          if (settlement.data.status === 'CONFIRMED') {
            const childAgentById = new Map<string, string>();
            const childNameById = new Map<string, string>();
            childIdList.forEach((cid, idx) => {
              const reqChild = payload.children[idx];
              if (reqChild?.agentId) childAgentById.set(cid, reqChild.agentId);
              if (reqChild?.name) childNameById.set(cid, reqChild.name);
            });

            let parentUpdated = false;
            for (const out of built.data.outputs) {
              if (!out.inlineDatumCbor) continue;
              const decoded = decodeMissionDatum(out.inlineDatumCbor);
              if (!decoded.ok) continue;
              const mid = decoded.data.missionId;
              const agentId =
                mid === parentMission.id
                  ? parentMission.agentId
                  : childAgentById.get(mid);
              const name =
                mid === parentMission.id ? parentMission.name : childNameById.get(mid);
              const view = extractMissionViewFromOutput(out, agentId, observedAt, name);
              if (view) {
                await deps.store.upsertMission(view);
                if (mid === parentMission.id) parentUpdated = true;
              }
            }
            if (!parentUpdated) {
              await deps.store.upsertMission({
                ...parentMission,
                reserved: '0',
                spendable: '0',
                utxo: null,
                status: 'CLOSED',
                observedAt,
              });
            }
            await deps.store.recordFee({
              orgId,
              network: deps.network,
              txHash: settlement.data.txHash,
              costType: 'NETWORK_FEE',
              amount: reconciled.confirmedFeeLovelace,
              operationId: payload.operationId,
              missionId,
              sponsorAddress: sponsor.address,
            });
          }

          const finalState =
            settlement.data.status === 'CONFIRMED'
              ? 'CONFIRMED'
              : settlement.data.status === 'REJECTED'
                ? 'REJECTED'
                : 'UNKNOWN';

          const updatedOp = await deps.store.updateOperationState(payload.operationId, {
            paymentState: finalState,
            missionId,
            childIds: built.data.childIds,
            txHash: settlement.data.txHash,
            fee: built.data.fee,
            confirmedFeeLovelace: reconciled.confirmedFeeLovelace,
            publicationState: reconciled.publicationState,
            ...(reconciled.metadataVerifiedAt
              ? { metadataVerifiedAt: reconciled.metadataVerifiedAt }
              : {}),
            ...(reconciled.publishedMetadata
              ? { publishedMetadata: reconciled.publishedMetadata }
              : {}),
            rail: 'direct',
            ...(settlement.data.reason
              ? {
                  error: {
                    code: ErrorCodes.TX_SUBMIT_FAILED,
                    message: settlement.data.reason,
                    retryable: finalState === 'UNKNOWN',
                  },
                }
              : {}),
          });

          if (!updatedOp.ok) {
            sendResult(res, updatedOp);
            return;
          }

          const childMissions =
            settlement.data.status === 'CONFIRMED' && childIdList.length > 0
              ? childIdList.map((cid, idx) => {
                  const childReq = payload.children[idx]!;
                  const issued = issueMissionCredential({
                    req,
                    orgId,
                    missionId: cid,
                    expiryMs: childReq.policy.expiryMs,
                  });
                  return {
                    missionId: cid,
                    ...(childReq.name ? { name: childReq.name } : {}),
                    ...issued,
                  };
                })
              : undefined;

          sendResult(
            res,
            ok({
              ...updatedOp.data,
              ...(childMissions ? { childMissions } : {}),
            }),
          );
        } finally {
          deps.store.releaseLocksForOperation(payload.operationId);
        }
      } catch (error) {
        next(error);
      }
    },
  );

  app.post('/api/missions/:id/pay', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const missionId = paramString(req.params.id);
      const parsed = PayRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        sendResult(
          res,
          errCode(
            ErrorCodes.VALIDATION_ERROR,
            parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          ),
        );
        return;
      }
      const payload = parsed.data;

      const mission = await deps.store.getMission(missionId);
      if (!mission) {
        sendResult(res, errCode(ErrorCodes.MISSION_NOT_FOUND, `Mission '${missionId}' not found`));
        return;
      }

      const orgId = resolveOrgIdForAddress(
        mission.ownerReturnAddress,
        mission.sponsorAddress,
        queryString(req.query.orgId) ?? queryString(req.header('x-org-id')),
      );
      const sponsor = await resolveOrgSponsorForMission(orgId, mission);

      const agent = deps.registry.getActorByKeyHash(mission.agentPkh);
      if (!agent || agent.role !== 'agent') {
        sendResult(
          res,
          errCode(
            ErrorCodes.UNKNOWN_AGENT,
            `Mission agent '${mission.agentPkh}' is not registered`,
          ),
        );
        return;
      }

      const policyCheck = checkOnChainPublicationPolicy(payload.details);
      if (!policyCheck.ok) {
        sendResult(res, policyCheck);
        return;
      }

      const agentLabel = readAgentLabel(req);
      const requestHash = hashRequestPayload({
        missionId,
        ...payload,
        details: payload.details,
      });
      const idem = await deps.store.createOperationIdempotent(
        agent.actorId,
        makeInitialOperation(
          payload.operationId,
          'PAY',
          missionId,
          orgId,
          payload.details,
          agentLabel,
        ),
        requestHash,
      );
      if (!idem.ok) {
        sendResult(res, idem);
        return;
      }
      if (!idem.data.created) {
        sendResult(res, ok(idem.data.operation));
        return;
      }

      const missionLock = deps.store.acquireLock(
        `mission:${missionId}`,
        payload.operationId,
        'utxo',
      );
      if (!missionLock.ok) {
        await deps.store.updateOperationState(payload.operationId, {
          paymentState: 'FAILED',
          error: missionLock.error,
        });
        sendResult(res, missionLock);
        return;
      }

      const sponsorLock = deps.store.acquireLock(
        `sponsor:${sponsor.address}`,
        payload.operationId,
        'sponsor',
      );
      if (!sponsorLock.ok) {
        deps.store.releaseLocksForOperation(payload.operationId);
        await deps.store.updateOperationState(payload.operationId, {
          paymentState: 'FAILED',
          error: sponsorLock.error,
        });
        sendResult(res, sponsorLock);
        return;
      }

      try {
        const missionUtxo = mission.utxo ? await deps.chain.getUtxo(mission.utxo) : null;
        if (!missionUtxo) {
          const apiError = createApiError(
            ErrorCodes.MISSION_NOT_ACTIVE,
            `Mission '${missionId}' UTxO is not active on chain`,
          );
          await deps.store.updateOperationState(payload.operationId, {
            paymentState: 'FAILED',
            error: apiError,
          });
          sendError(res, apiError);
          return;
        }

        const [sponsorUtxos, tip] = await Promise.all([
          deps.chain.listAddressUtxos(sponsor.address),
          deps.chain.chainTip(),
        ]);

        const built = buildPayTx({
          request: payload,
          mission,
          missionUtxo,
          sponsorPkh: sponsor.keyHash,
          sponsorUtxos,
          nowMs: tip.timeMs,
          currentSlot: tip.slot,
          scriptAddress,
          policyId,
          feeLovelace: getRuntimeSetting('sim_fee_lovelace', '250000'),
          ...(payload.details?.publishOnChain === true
            ? {
                publishOnChain: true,
                publicDescription: payload.details.publicDescription,
              }
            : {}),
        });

        if (!built.ok) {
          await deps.store.updateOperationState(payload.operationId, {
            paymentState: 'FAILED',
            error: built.error,
          });
          sendResult(res, built);
          return;
        }

        const agentSigned = signAsAgent(built.data.txCbor, agent.actorId, deps.registry);
        if (!agentSigned.ok) {
          await deps.store.updateOperationState(payload.operationId, {
            paymentState: 'FAILED',
            error: agentSigned.error,
          });
          sendResult(res, agentSigned);
          return;
        }

        const sponsorSigned = signAsSponsor(
          agentSigned.data.txCbor,
          sponsor.actorId,
          deps.registry,
        );
        if (!sponsorSigned.ok) {
          await deps.store.updateOperationState(payload.operationId, {
            paymentState: 'FAILED',
            error: sponsorSigned.error,
          });
          sendResult(res, sponsorSigned);
          return;
        }

        const settlement = await submitAndConfirm(deps.chain, sponsorSigned.data.txCbor);
        if (!settlement.ok) {
          await deps.store.updateOperationState(payload.operationId, {
            paymentState: 'FAILED',
            error: settlement.error,
          });
          sendResult(res, settlement);
          return;
        }

        const reconciled = await reconcileOperationMetadata({
          txHash: settlement.data.txHash,
          builtFee: built.data.fee,
          operationId: payload.operationId,
          kind: 'PAY',
          details: payload.details,
        });

        const observedAt = new Date().toISOString();
        if (settlement.data.status === 'CONFIRMED') {
          let updatedMission: MissionView | null = null;
          for (const out of built.data.outputs) {
            if (!out.inlineDatumCbor) continue;
            const decoded = decodeMissionDatum(out.inlineDatumCbor);
            if (decoded.ok && decoded.data.missionId === mission.id) {
              updatedMission = extractMissionViewFromOutput(out, mission.agentId, observedAt);
              break;
            }
          }
          if (updatedMission) {
            await deps.store.upsertMission(updatedMission);
          } else {
            await deps.store.upsertMission({
              ...mission,
              reserved: '0',
              spendable: '0',
              utxo: null,
              status: 'CLOSED',
              observedAt,
            });
          }
          await deps.store.recordFee({
            orgId,
            network: deps.network,
            txHash: settlement.data.txHash,
            costType: 'NETWORK_FEE',
            amount: reconciled.confirmedFeeLovelace,
            operationId: payload.operationId,
            missionId,
            sponsorAddress: sponsor.address,
          });
        }

        const finalState =
          settlement.data.status === 'CONFIRMED'
            ? 'CONFIRMED'
            : settlement.data.status === 'REJECTED'
              ? 'REJECTED'
              : 'UNKNOWN';

        const updatedOp = await deps.store.updateOperationState(payload.operationId, {
          paymentState: finalState,
          missionId,
          txHash: settlement.data.txHash,
          fee: built.data.fee,
          confirmedFeeLovelace: reconciled.confirmedFeeLovelace,
          publicationState: reconciled.publicationState,
          ...(reconciled.metadataVerifiedAt
            ? { metadataVerifiedAt: reconciled.metadataVerifiedAt }
            : {}),
          ...(reconciled.publishedMetadata
            ? { publishedMetadata: reconciled.publishedMetadata }
            : {}),
          amount: payload.amount,
          rail: 'direct',
          ...(settlement.data.reason
            ? {
                error: {
                  code: ErrorCodes.TX_SUBMIT_FAILED,
                  message: settlement.data.reason,
                  retryable: finalState === 'UNKNOWN',
                },
              }
            : {}),
        });

        sendResult(res, updatedOp);
      } finally {
        deps.store.releaseLocksForOperation(payload.operationId);
      }
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/missions/:id/close', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const missionId = paramString(req.params.id);
      const parsed = CloseRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        sendResult(
          res,
          errCode(
            ErrorCodes.VALIDATION_ERROR,
            parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          ),
        );
        return;
      }
      const payload = parsed.data;
      const closeMode = payload.mode ?? 'sponsored';

      const mission = await deps.store.getMission(missionId);
      if (!mission) {
        sendResult(res, errCode(ErrorCodes.MISSION_NOT_FOUND, `Mission '${missionId}' not found`));
        return;
      }

      const orgId = resolveOrgIdForAddress(
        mission.ownerReturnAddress,
        mission.sponsorAddress,
        queryString(req.query.orgId) ?? queryString(req.header('x-org-id')),
      );
      const sponsor =
        closeMode === 'sponsored'
          ? await resolveOrgSponsorForMission(orgId, mission)
          : null;

      const owner =
        deps.registry.getActorByKeyHash(mission.ownerPkh) ??
        resolveOwner(mission.ownerReturnAddress);
      if (!owner || owner.role !== 'owner') {
        sendResult(
          res,
          errCode(
            ErrorCodes.FORBIDDEN,
            `Owner for mission '${missionId}' is not registered`,
          ),
        );
        return;
      }

      const policyCheck = checkOnChainPublicationPolicy(payload.details);
      if (!policyCheck.ok) {
        sendResult(res, policyCheck);
        return;
      }

      const agentLabel = readAgentLabel(req);
      const requestHash = hashRequestPayload({
        missionId,
        ...payload,
        details: payload.details,
      });
      const idem = await deps.store.createOperationIdempotent(
        owner.actorId,
        makeInitialOperation(
          payload.operationId,
          'CLOSE',
          missionId,
          orgId,
          payload.details,
          agentLabel,
        ),
        requestHash,
      );
      if (!idem.ok) {
        sendResult(res, idem);
        return;
      }
      if (!idem.data.created) {
        sendResult(res, ok(idem.data.operation));
        return;
      }

      const missionLock = deps.store.acquireLock(
        `mission:${missionId}`,
        payload.operationId,
        'utxo',
      );
      if (!missionLock.ok) {
        await deps.store.updateOperationState(payload.operationId, {
          paymentState: 'FAILED',
          error: missionLock.error,
        });
        sendResult(res, missionLock);
        return;
      }

      if (sponsor) {
        const sponsorLock = deps.store.acquireLock(
          `sponsor:${sponsor.address}`,
          payload.operationId,
          'sponsor',
        );
        if (!sponsorLock.ok) {
          deps.store.releaseLocksForOperation(payload.operationId);
          await deps.store.updateOperationState(payload.operationId, {
            paymentState: 'FAILED',
            error: sponsorLock.error,
          });
          sendResult(res, sponsorLock);
          return;
        }
      }

      try {
        const descendants = await deps.store.listActiveDescendants(missionId);
        for (const desc of descendants) {
          const descUtxo = desc.utxo ? await deps.chain.getUtxo(desc.utxo) : null;
          if (!descUtxo) {
            await deps.store.upsertMission({
              ...desc,
              reserved: '0',
              spendable: '0',
              utxo: null,
              status: 'CLOSED',
              observedAt: new Date().toISOString(),
            });
            deps.store.revokeMissionCredentials(orgId, desc.id);
            continue;
          }

          const descOpId = `${payload.operationId}:cascade:${desc.id.slice(0, 8)}`;
          const [descFeePayerUtxos, descTip] = await Promise.all([
            closeMode === 'sovereign'
              ? deps.chain.listAddressUtxos(desc.ownerReturnAddress)
              : deps.chain.listAddressUtxos(sponsor!.address),
            deps.chain.chainTip(),
          ]);

          const descBuilt = buildCloseTx({
            mission: desc,
            missionUtxo: descUtxo,
            mode: closeMode,
            ...(closeMode === 'sovereign'
              ? { ownerUtxos: descFeePayerUtxos }
              : { sponsorPkh: sponsor!.keyHash, sponsorUtxos: descFeePayerUtxos }),
            currentSlot: descTip.slot,
            policyId,
            feeLovelace: getRuntimeSetting('sim_fee_lovelace', '250000'),
            operationId: descOpId,
          });
          if (!descBuilt.ok) {
            await deps.store.updateOperationState(payload.operationId, {
              paymentState: 'FAILED',
              error: descBuilt.error,
            });
            sendResult(res, descBuilt);
            return;
          }

          const descOwnerSigned = signAsOwnerDemo(descBuilt.data.txCbor, owner.actorId, deps.registry);
          if (!descOwnerSigned.ok) {
            await deps.store.updateOperationState(payload.operationId, {
              paymentState: 'FAILED',
              error: descOwnerSigned.error,
            });
            sendResult(res, descOwnerSigned);
            return;
          }

          let descFinalTxCbor = descOwnerSigned.data.txCbor;
          if (closeMode === 'sponsored' && sponsor) {
            const descSponsorSigned = signAsSponsor(
              descOwnerSigned.data.txCbor,
              sponsor.actorId,
              deps.registry,
            );
            if (!descSponsorSigned.ok) {
              await deps.store.updateOperationState(payload.operationId, {
                paymentState: 'FAILED',
                error: descSponsorSigned.error,
              });
              sendResult(res, descSponsorSigned);
              return;
            }
            descFinalTxCbor = descSponsorSigned.data.txCbor;
          }

          const descSettlement = await submitAndConfirm(deps.chain, descFinalTxCbor);
          if (!descSettlement.ok) {
            await deps.store.updateOperationState(payload.operationId, {
              paymentState: 'FAILED',
              error: descSettlement.error,
            });
            sendResult(res, descSettlement);
            return;
          }

          if (descSettlement.data.status === 'CONFIRMED') {
            await deps.store.upsertMission({
              ...desc,
              reserved: '0',
              spendable: '0',
              utxo: null,
              status: 'CLOSED',
              observedAt: new Date().toISOString(),
            });
            deps.store.revokeMissionCredentials(orgId, desc.id);
            await deps.store.recordFee({
              orgId,
              network: deps.network,
              txHash: descSettlement.data.txHash,
              costType: closeMode === 'sovereign' ? 'SOVEREIGN_FEE' : 'NETWORK_FEE',
              amount: descBuilt.data.fee,
              operationId: descOpId,
              missionId: desc.id,
              sponsorAddress: closeMode === 'sovereign' ? desc.ownerReturnAddress : sponsor?.address,
            });
          }
        }

        const missionUtxo = mission.utxo ? await deps.chain.getUtxo(mission.utxo) : null;
        if (!missionUtxo) {
          const apiError = createApiError(
            ErrorCodes.MISSION_NOT_ACTIVE,
            `Mission '${missionId}' UTxO is not active on chain`,
          );
          await deps.store.updateOperationState(payload.operationId, {
            paymentState: 'FAILED',
            error: apiError,
          });
          sendError(res, apiError);
          return;
        }

        const [feePayerUtxos, tip] = await Promise.all([
          closeMode === 'sovereign'
            ? deps.chain.listAddressUtxos(mission.ownerReturnAddress)
            : deps.chain.listAddressUtxos(sponsor!.address),
          deps.chain.chainTip(),
        ]);

        const built = buildCloseTx({
          mission,
          missionUtxo,
          mode: closeMode,
          ...(closeMode === 'sovereign'
            ? { ownerUtxos: feePayerUtxos }
            : { sponsorPkh: sponsor!.keyHash, sponsorUtxos: feePayerUtxos }),
          currentSlot: tip.slot,
          policyId,
          feeLovelace: getRuntimeSetting('sim_fee_lovelace', '250000'),
          operationId: payload.operationId,
          ...(payload.details?.publishOnChain === true
            ? {
                publishOnChain: true,
                publicDescription: payload.details.publicDescription,
                extraDetails: payload.details,
              }
            : {}),
        });

        if (!built.ok) {
          await deps.store.updateOperationState(payload.operationId, {
            paymentState: 'FAILED',
            error: built.error,
          });
          sendResult(res, built);
          return;
        }

        const ownerSigned = signAsOwnerDemo(
          built.data.txCbor,
          owner.actorId,
          deps.registry,
        );
        if (!ownerSigned.ok) {
          await deps.store.updateOperationState(payload.operationId, {
            paymentState: 'FAILED',
            error: ownerSigned.error,
          });
          sendResult(res, ownerSigned);
          return;
        }

        let finalTxCbor = ownerSigned.data.txCbor;
        if (closeMode === 'sponsored' && sponsor) {
          const sponsorSigned = signAsSponsor(
            ownerSigned.data.txCbor,
            sponsor.actorId,
            deps.registry,
          );
          if (!sponsorSigned.ok) {
            await deps.store.updateOperationState(payload.operationId, {
              paymentState: 'FAILED',
              error: sponsorSigned.error,
            });
            sendResult(res, sponsorSigned);
            return;
          }
          finalTxCbor = sponsorSigned.data.txCbor;
        }

        const settlement = await submitAndConfirm(deps.chain, finalTxCbor);
        if (!settlement.ok) {
          await deps.store.updateOperationState(payload.operationId, {
            paymentState: 'FAILED',
            error: settlement.error,
          });
          sendResult(res, settlement);
          return;
        }

        const reconciled = await reconcileOperationMetadata({
          txHash: settlement.data.txHash,
          builtFee: built.data.fee,
          operationId: payload.operationId,
          kind: 'CLOSE',
          details: payload.details,
        });

        const observedAt = new Date().toISOString();
        if (settlement.data.status === 'CONFIRMED') {
          await deps.store.upsertMission({
            ...mission,
            reserved: '0',
            spendable: '0',
            utxo: null,
            status: 'CLOSED',
            observedAt,
          });
          deps.store.revokeMissionCredentials(orgId, mission.id);
          await deps.store.recordFee({
            orgId,
            network: deps.network,
            txHash: settlement.data.txHash,
            costType: closeMode === 'sovereign' ? 'SOVEREIGN_FEE' : 'NETWORK_FEE',
            amount: reconciled.confirmedFeeLovelace,
            operationId: payload.operationId,
            missionId,
            sponsorAddress:
              closeMode === 'sovereign' ? mission.ownerReturnAddress : sponsor?.address,
          });
        }

        const finalState =
          settlement.data.status === 'CONFIRMED'
            ? 'CONFIRMED'
            : settlement.data.status === 'REJECTED'
              ? 'REJECTED'
              : 'UNKNOWN';

        const updatedOp = await deps.store.updateOperationState(payload.operationId, {
          paymentState: finalState,
          missionId,
          txHash: settlement.data.txHash,
          fee: built.data.fee,
          confirmedFeeLovelace: reconciled.confirmedFeeLovelace,
          publicationState: reconciled.publicationState,
          ...(reconciled.metadataVerifiedAt
            ? { metadataVerifiedAt: reconciled.metadataVerifiedAt }
            : {}),
          ...(reconciled.publishedMetadata
            ? { publishedMetadata: reconciled.publishedMetadata }
            : {}),
          rail: 'direct',
          ...(settlement.data.reason
            ? {
                error: {
                  code: ErrorCodes.TX_SUBMIT_FAILED,
                  message: settlement.data.reason,
                  retryable: finalState === 'UNKNOWN',
                },
              }
            : {}),
        });

        sendResult(res, updatedOp);
      } finally {
        deps.store.releaseLocksForOperation(payload.operationId);
      }
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/exposure', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const agentIdFilter = queryString(req.query.agentId);
      const visible = await visibleMissionIds(getPrincipal(res), queryString(req.query.orgId));
      const summary = await deps.store.getRiskExposureSummary(deps.network, visible);
      const byAgent = summary.byAgent
        .filter((a) => !agentIdFilter || a.agentId === agentIdFilter)
        .map((a) => ({
          ...a,
          agentId: a.agentId ?? a.agentPkh,
          spendable: a.maxSinglePayment,
          activeMissions: a.missionCount,
        }));

      sendResult(
        res,
        ok({
          ...summary,
          activeMissions: summary.activeMissionCount,
          byAgent,
        }),
      );
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/operations', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = queryString(req.query.orgId);
      const missionId = queryString(req.query.missionId);
      const filter: { orgId?: string; missionId?: string } = {};
      if (orgId) filter.orgId = orgId;
      if (missionId) filter.missionId = missionId;
      const principal = getPrincipal(res);
      const ops = await deps.store.listOperations(
        Object.keys(filter).length > 0 ? filter : undefined,
      );
      if (principal.kind === 'mission' || principal.kind === 'agent') {
        const visible = (await visibleMissionIds(principal, queryString(req.query.orgId))) ?? new Set<string>();
        sendResult(res, ok(ops.filter((op) => op.missionId && visible.has(op.missionId))));
        return;
      }
      if (realNetwork) {
        const visible = (await visibleMissionIds(principal, orgId)) ?? new Set<string>();
        sendResult(
          res,
          ok(
            ops.filter((op) =>
              op.orgId ? isRealOrg(op.orgId) : !!op.missionId && visible.has(op.missionId),
            ),
          ),
        );
        return;
      }
      sendResult(res, ok(ops));
    } catch (error) {
      next(error);
    }
  });

  app.get(
    '/api/operations/:operationId',
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const operationId = paramString(req.params.operationId);
        const op = await deps.store.getOperation(operationId);
        const principal = getPrincipal(res);
        let hidden = false;
        if (op && (principal.kind === 'client' || principal.kind === 'mission' || principal.kind === 'agent')) {
          hidden = op.orgId !== principal.orgId;
          if (!hidden && (principal.kind === 'mission' || principal.kind === 'agent')) {
            const visible = (await visibleMissionIds(principal, queryString(req.query.orgId))) ?? new Set<string>();
            hidden = !op.missionId || !visible.has(op.missionId);
          }
        }
        if (!op || hidden) {
          sendResult(
            res,
            errCode(ErrorCodes.VALIDATION_ERROR, `Operation '${operationId}' not found`),
          );
          return;
        }
        sendResult(res, ok(op));
      } catch (error) {
        next(error);
      }
    },
  );

  app.get('/api/client/wallets', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = queryString(req.query.orgId) ?? defaultOrgId;
      const clientTreasury = await deps.store.getClientTreasury(orgId, deps.network);

      let treasuryAddress: Address;
      let ownerPkh: KeyHash;
      if (clientTreasury) {
        treasuryAddress = clientTreasury.returnAddress;
        ownerPkh = clientTreasury.ownerPkh;
      } else if (orgId === defaultOrgId) {
        const fallbackOwner = resolveOwner();
        if (!fallbackOwner) {
          sendResult(
            res,
            errCode(ErrorCodes.VALIDATION_ERROR, `No Treasury wallet linked for client '${orgId}'`),
          );
          return;
        }
        treasuryAddress = fallbackOwner.address;
        ownerPkh = fallbackOwner.keyHash;
      } else {
        sendResult(
          res,
          errCode(ErrorCodes.VALIDATION_ERROR, `No Treasury wallet linked for client '${orgId}'`),
        );
        return;
      }

      const sponsorWallet = await deps.store.getSponsorWallet(orgId, deps.network);
      const lockedKeys = new Set(deps.store.listLockedUtxoKeys());
      const [treasuryBalance, totalFeesPaid, sponsorBalance] = await Promise.all([
        computeWalletBalanceView(treasuryAddress, lockedKeys),
        deps.store.getTotalFeesPaid(orgId, deps.network),
        sponsorWallet
          ? computeWalletBalanceView(sponsorWallet.sponsorAddress, lockedKeys)
          : Promise.resolve(null),
      ]);

      const view: ClientWalletsView = {
        orgId,
        network: deps.network,
        treasury: {
          ...treasuryBalance,
          ownerPkh,
        },
        sponsor:
          sponsorWallet && sponsorBalance
            ? {
                ...sponsorBalance,
                accountIndex: sponsorWallet.accountIndex,
                paymentPkh: sponsorWallet.sponsorPkh,
                totalFeesPaid,
              }
            : null,
        observedAt: new Date().toISOString(),
      };

      sendResult(res, ok(view));
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/client/wallets/link', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = LinkClientTreasurySchema.safeParse(req.body);
      if (!parsed.success) {
        sendResult(
          res,
          errCode(
            ErrorCodes.VALIDATION_ERROR,
            parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          ),
        );
        return;
      }
      const payload = parsed.data;
      if (payload.network !== deps.network) {
        sendResult(
          res,
          errCode(
            ErrorCodes.VALIDATION_ERROR,
            `Network mismatch: expected '${deps.network}', got '${payload.network}'`,
          ),
        );
        return;
      }

      const orgId =
        queryString(req.query.orgId) ??
        queryString(req.header('x-org-id')) ??
        defaultOrgId;

      await deps.store.ensureOrganization(orgId);
      const clientTreasury = await deps.store.linkClientTreasury({
        orgId,
        network: payload.network,
        ownerPkh: payload.ownerPkh,
        returnAddress: payload.returnAddress,
      });

      if (!deps.registry.getActorByKeyHash(payload.ownerPkh)) {
        deps.registry.registerActor({
          actorId: `client:${orgId}`,
          role: 'owner',
          keyHash: payload.ownerPkh,
          address: payload.returnAddress,
          keyTag: `linked-client-${orgId}`,
        });
      }

      sendResult(res, ok(clientTreasury));
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/client/sponsor/ensure', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = EnsureSponsorSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        sendResult(
          res,
          errCode(
            ErrorCodes.VALIDATION_ERROR,
            parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          ),
        );
        return;
      }
      const network = parsed.data.network ?? deps.network;
      if (network !== deps.network) {
        sendResult(
          res,
          errCode(
            ErrorCodes.VALIDATION_ERROR,
            `Network mismatch: expected '${deps.network}', got '${network}'`,
          ),
        );
        return;
      }

      const orgId =
        queryString(req.query.orgId) ??
        queryString(req.header('x-org-id')) ??
        defaultOrgId;

      const sponsorWallet = await deps.store.ensureSponsorWallet({
        orgId,
        network,
        rootRef: DEFAULT_SPONSOR_ROOT_REF,
        deriveFn: (accountIndex) => {
          const acc = sponsorManager.derivePublicAccount(
            network,
            DEFAULT_SPONSOR_ROOT_REF,
            accountIndex,
          );
          return {
            sponsorAddress: acc.address,
            sponsorPkh: acc.keyHash,
            derivationPath: acc.derivationPath,
          };
        },
      });

      registerDerivedSponsor(orgId, sponsorWallet);
      sendResult(res, ok(sponsorWallet));
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/client/fees', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = queryString(req.query.orgId) ?? defaultOrgId;
      const [fees, totalFeesPaid] = await Promise.all([
        deps.store.listFees(orgId, deps.network),
        deps.store.getTotalFeesPaid(orgId, deps.network),
      ]);
      sendResult(res, ok({ fees, totalFeesPaid }));
    } catch (error) {
      next(error);
    }
  });

  app.post('/api/admin/test-topups', async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!testTopupsEnabled) {
        sendResult(res, errCode(ErrorCodes.FORBIDDEN, 'Test top-ups are disabled'));
        return;
      }
      if ((deps.network as string) === 'mainnet') {
        sendResult(
          res,
          errCode(ErrorCodes.MAINNET_BLOCKED, 'Test top-ups are blocked on mainnet'),
        );
        return;
      }

      const parsed = TopUpRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        sendResult(
          res,
          errCode(
            ErrorCodes.VALIDATION_ERROR,
            parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
          ),
        );
        return;
      }
      const payload = {
        ...parsed.data,
        ...resolveTopUpSplit(
          parsed.data,
          Number(getRuntimeSetting('topup_sponsor_share_bps', '1000')),
        ),
      };
      const treasuryBig = BigInt(payload.treasuryLovelace);
      const sponsorBig = BigInt(payload.sponsorLovelace);

      let treasuryAddress: Address | undefined;
      if (treasuryBig > 0n) {
        const clientTreasury = await deps.store.getClientTreasury(payload.orgId, deps.network);
        if (clientTreasury) {
          treasuryAddress = clientTreasury.returnAddress;
        } else if (payload.orgId === defaultOrgId) {
          treasuryAddress = resolveOwner()?.address;
        }
        if (!treasuryAddress) {
          sendResult(
            res,
            errCode(
              ErrorCodes.VALIDATION_ERROR,
              `No Treasury wallet linked for client '${payload.orgId}'`,
            ),
          );
          return;
        }
      }

      let sponsorAddress: Address | undefined;
      if (sponsorBig > 0n) {
        const sponsorActor = await resolveOrgSponsor(payload.orgId, treasuryAddress);
        sponsorAddress = sponsorActor.address;
      }

      const totalLovelaceBig = treasuryBig + sponsorBig;
      const usdCentsPerAda = BigInt(
        getRuntimeSetting('topup_sim_usd_cents_per_ada', '50'),
      );
      const markupBps = BigInt(getRuntimeSetting('topup_markup_bps', '2000'));
      const baseUsdCentsBig = (totalLovelaceBig * usdCentsPerAda) / 1_000_000n;
      const markupCentsBig = (baseUsdCentsBig * markupBps) / 10_000n;
      const simulatedUsdCents = Number(baseUsdCentsBig);
      const simulatedMarkupCents = Number(markupCentsBig);

      const requestHash = hashRequestPayload(payload);
      const idem = await deps.store.createTopUpIdempotent({
        topupId: payload.topupId,
        orgId: payload.orgId,
        network: deps.network,
        actorId: 'admin',
        requestHash,
        sponsorAddress: sponsorAddress ?? treasuryAddress ?? '',
        fromAddress: distributorAddress,
        amount: totalLovelaceBig.toString(),
      });
      if (!idem.ok) {
        sendResult(res, idem);
        return;
      }
      if (!idem.data.created) {
        const existing = idem.data.topup;
        sendResult(
          res,
          ok({
            ...existing,
            treasuryLovelace: payload.treasuryLovelace,
            sponsorLovelace: payload.sponsorLovelace,
            simulatedUsdCents,
            simulatedMarkupCents,
            status: existing.state,
          }),
        );
        return;
      }

      const built = await buildTopUpTx({
        chain: deps.chain,
        network: deps.network,
        distributorAddress,
        treasuryAddress,
        sponsorAddress,
        treasuryLovelace: payload.treasuryLovelace,
        sponsorLovelace: payload.sponsorLovelace,
        topupId: payload.topupId,
        feeLovelace: getRuntimeSetting('sim_fee_lovelace', '250000'),
      });
      if (!built.ok) {
        await deps.store.updateTopUpState(payload.topupId, {
          state: 'FAILED',
          error: built.error,
        });
        sendResult(res, built);
        return;
      }

      const settlement = await submitAndConfirm(deps.chain, built.data.txCbor);
      if (!settlement.ok) {
        await deps.store.updateTopUpState(payload.topupId, {
          state: 'FAILED',
          error: settlement.error,
        });
        sendResult(res, settlement);
        return;
      }

      const finalState =
        settlement.data.status === 'CONFIRMED'
          ? 'CONFIRMED'
          : settlement.data.status === 'REJECTED'
            ? 'REJECTED'
            : 'UNKNOWN';

      const updatedTopUp = await deps.store.updateTopUpState(payload.topupId, {
        state: finalState,
        txHash: settlement.data.txHash,
        fee: built.data.fee,
        ...(settlement.data.reason
          ? {
              error: {
                code: ErrorCodes.TX_SUBMIT_FAILED,
                message: settlement.data.reason,
                retryable: finalState === 'UNKNOWN',
              },
            }
          : {}),
      });
      if (!updatedTopUp.ok) {
        sendResult(res, updatedTopUp);
        return;
      }

      sendResult(
        res,
        ok({
          ...updatedTopUp.data,
          treasuryLovelace: payload.treasuryLovelace,
          sponsorLovelace: payload.sponsorLovelace,
          simulatedUsdCents,
          simulatedMarkupCents,
          status: updatedTopUp.data.state,
        }),
      );
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/client/topups', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = queryString(req.query.orgId) ?? defaultOrgId;
      const topups = await deps.store.listTopUps(orgId, deps.network);
      sendResult(res, ok(topups));
    } catch (error) {
      next(error);
    }
  });

  // Express error handler (no stack trace leaks)
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : 'Internal server error';
    sendError(res, {
      code: ErrorCodes.INTERNAL_ERROR,
      message,
      retryable: false,
    });
  });

  return app;
}
