/**
 * Owners management + Debug · Wallets views (ADR-001 phase 1, custodial model).
 *
 * - OwnersView: create an owner (Treasury + Sponsor + owner API key) and archive owners.
 * - DebugWalletsView: per-owner wallets, agents, credentials and "what to hand over".
 *
 * Secrets (owner API key, agent tokens) are returned by the API only once, at issuance; they
 * live in component state until dismissed and are never persisted by the dashboard.
 */

import { useCallback, useEffect, useState } from 'react';
import { api, ApiClientError } from './api';
import type {
  CustodyWallet,
  CustodyWalletsView,
  IssuedCredential,
  McpConfig,
  OrgDebugView,
  OrgSummary,
} from './types';
import { formatLovelaceAsAda, truncateMiddle } from './utils';

interface Notify {
  onError: (err: unknown, fallback: string) => void;
  onSuccess: (text: string) => void;
}

interface RevealedSecret {
  title: string;
  credential: IssuedCredential;
  mcpConfig?: McpConfig;
  apiBaseUrl?: string;
}

function useCopy() {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = useCallback((key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(key);
      window.setTimeout(() => setCopied((c) => (c === key ? null : c)), 1500);
    });
  }, []);
  return { copied, copy };
}

function CopyButton({ id, text, copied, copy }: { id: string; text: string } & ReturnType<typeof useCopy>) {
  return (
    <button type="button" className="copy-btn" onClick={() => copy(id, text)}>
      {copied === id ? 'Copiado' : 'Copiar'}
    </button>
  );
}

function SimulatedBadge() {
  return (
    <span className="sim-badge" title="Clave simulada: la dirección no tiene una clave privada real detrás">
      SIMULADA · no enviar fondos
    </span>
  );
}

function SecretBox({ secret, onDismiss }: { secret: RevealedSecret; onDismiss: () => void }) {
  const c = useCopy();
  const mcpJson = secret.mcpConfig ? JSON.stringify(secret.mcpConfig, null, 2) : null;
  return (
    <div className="secret-box" role="alert">
      <div className="secret-box__head">
        <strong>{secret.title}</strong>
        <span className="secret-box__warn">Se muestra una sola vez: guardalo ahora.</span>
      </div>
      <div className="wallet-address-row">
        <code>{secret.credential.token}</code>
        <CopyButton id="token" text={secret.credential.token} {...c} />
      </div>
      {secret.apiBaseUrl && (
        <div className="debug-kv">
          <span>URL de la API</span>
          <code>{secret.apiBaseUrl}</code>
        </div>
      )}
      {mcpJson && (
        <>
          <div className="debug-kv">
            <span>Configuración MCP (incluye el token)</span>
            <CopyButton id="mcp" text={mcpJson} {...c} />
          </div>
          <pre className="code-block">{mcpJson}</pre>
        </>
      )}
      <button type="button" className="btn btn-sm btn-secondary" onClick={onDismiss}>
        Ya lo guardé, ocultar
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Owners view
// ---------------------------------------------------------------------------

export function OwnersView({
  onOpenDebug,
  onOrgsChanged,
  onError,
  onSuccess,
}: Notify & { onOpenDebug: (orgId: string) => void; onOrgsChanged: () => void }) {
  const [orgs, setOrgs] = useState<OrgSummary[]>([]);
  const [showArchived, setShowArchived] = useState(false);
  const [newOrgId, setNewOrgId] = useState('');
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [secret, setSecret] = useState<RevealedSecret | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<{ orgId: string; message: string; canForce: boolean } | null>(
    null,
  );
  const [busyOrg, setBusyOrg] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setOrgs(await api.listOrgs(showArchived));
    } catch (err) {
      onError(err, 'No se pudieron cargar los clientes');
    }
  }, [showArchived, onError]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    try {
      const res = await api.createOrg(newOrgId.trim(), newName.trim());
      setSecret({
        title: `TOKEN_CLIENTE de ${res.org.orgId}`,
        credential: res.clientCredential,
        ...(res.mcpConfig ? { mcpConfig: res.mcpConfig } : {}),
        apiBaseUrl: res.apiBaseUrl,
      });
      onSuccess(`Cliente ${res.org.orgId} creado con su Treasury y su Sponsor.`);
      setNewOrgId('');
      setNewName('');
      await load();
      onOrgsChanged();
    } catch (err) {
      onError(err, 'No se pudo crear el cliente');
    } finally {
      setCreating(false);
    }
  };

  const handleArchive = async (orgId: string, force: boolean) => {
    setBusyOrg(orgId);
    try {
      const res = await api.archiveOrg(orgId, force);
      setConfirming(null);
      setBlocked(null);
      onSuccess(
        `Cliente ${orgId} archivado. Sus credenciales quedaron revocadas.${
          res.warnings.length > 0 ? ` Atención: ${res.warnings.join('; ')}` : ''
        }`,
      );
      await load();
      onOrgsChanged();
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'ORG_ARCHIVE_BLOCKED') {
        setBlocked({ orgId, message: err.message, canForce: !/active mission/.test(err.message) });
      } else {
        onError(err, 'No se pudo archivar el cliente');
      }
    } finally {
      setBusyOrg(null);
    }
  };

  return (
    <div className="owners-view">
      <div className="panel">
        <div className="panel-header">
          <h2>Nuevo cliente</h2>
        </div>
        <p className="muted-note">
          Crea la organización cliente, su <strong>Treasury</strong> y su <strong>Sponsor</strong>{' '}
          (custodiadas por Agent-Leash, una sola vez) y emite la <strong>API key del cliente</strong>.
        </p>
        <form className="owners-form" onSubmit={(e) => void handleCreate(e)}>
          <label className="field">
            <span>ID (slug)</span>
            <input
              value={newOrgId}
              onChange={(e) => setNewOrgId(e.target.value.toLowerCase())}
              placeholder="fravega"
              pattern="[a-z0-9][a-z0-9-]{1,39}"
              required
            />
          </label>
          <label className="field">
            <span>Nombre</span>
            <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Fravega" required />
          </label>
          <button type="submit" className="btn btn-primary" disabled={creating}>
            {creating ? 'Creando…' : 'Crear cliente y wallets'}
          </button>
        </form>
        {secret && <SecretBox secret={secret} onDismiss={() => setSecret(null)} />}
      </div>

      <div className="panel">
        <div className="panel-header">
          <h2>Clients</h2>
          <label className="poll-toggle">
            <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
            Mostrar archivados
          </label>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>ID</th>
                <th>Nombre</th>
                <th>Estado</th>
                <th>Custodia</th>
                <th>Treasury</th>
                <th>Agentes</th>
                <th>Misiones activas</th>
                <th>API key</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {orgs.map((o) => (
                <tr key={o.orgId}>
                  <td className="mono-dim">{o.orgId}</td>
                  <td>{o.name ?? '—'}</td>
                  <td>
                    <span className={`status-badge status-badge--${o.status === 'ACTIVE' ? 'active' : 'closed'}`}>
                      {o.status === 'ACTIVE' ? 'Activo' : 'Archivado'}
                    </span>
                  </td>
                  <td>
                    {o.realKeys
                      ? 'Custodiada · claves reales'
                      : o.custody === 'none'
                        ? '—'
                        : 'Simulada (no opera en preprod)'}
                  </td>
                  <td>{o.treasuryAddress ? truncateMiddle(o.treasuryAddress, 12, 6) : '—'}</td>
                  <td>{o.agentCount}</td>
                  <td>{o.activeMissionCount}</td>
                  <td>{o.hasClientCredential ? 'Emitida' : '—'}</td>
                  <td className="owners-actions">
                    <button type="button" className="btn btn-sm btn-secondary" onClick={() => onOpenDebug(o.orgId)}>
                      Debug
                    </button>
                    {o.status === 'ACTIVE' &&
                      (confirming === o.orgId ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={busyOrg === o.orgId}
                            onClick={() => void handleArchive(o.orgId, false)}
                          >
                            Confirmar
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-secondary"
                            onClick={() => {
                              setConfirming(null);
                              setBlocked(null);
                            }}
                          >
                            Cancelar
                          </button>
                        </>
                      ) : (
                        <button type="button" className="btn btn-sm btn-danger" onClick={() => setConfirming(o.orgId)}>
                          Archivar
                        </button>
                      ))}
                  </td>
                </tr>
              ))}
              {orgs.length === 0 && (
                <tr>
                  <td colSpan={9} className="muted-note">
                    No hay clientes.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {blocked && (
          <div className="wallet-alert owners-blocked">
            <div>
              No se puede archivar <strong>{blocked.orgId}</strong>: {blocked.message}
            </div>
            {blocked.canForce && (
              <button
                type="button"
                className="btn btn-sm btn-danger"
                disabled={busyOrg === blocked.orgId}
                onClick={() => void handleArchive(blocked.orgId, true)}
              >
                Archivar igual (las wallets se conservan y los fondos siguen recuperables)
              </button>
            )}
          </div>
        )}
        <p className="muted-note">
          Archivar no borra nada: revoca las credenciales, bloquea nuevas operaciones y conserva las wallets y su
          índice de derivación (nunca se reusan). Requiere no tener misiones activas.
        </p>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Debug · Wallets view
// ---------------------------------------------------------------------------

export function DebugWalletsView({ orgId, onError, onSuccess }: Notify & { orgId: string }) {
  const [view, setView] = useState<OrgDebugView | null>(null);
  const [loading, setLoading] = useState(false);
  const [newAgentId, setNewAgentId] = useState('');
  const [secret, setSecret] = useState<RevealedSecret | null>(null);
  const [busy, setBusy] = useState(false);
  const c = useCopy();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setView(await api.getOrgDebug(orgId));
    } catch (err) {
      setView(null);
      onError(err, 'No se pudo cargar el debug del cliente');
    } finally {
      setLoading(false);
    }
  }, [orgId, onError]);

  useEffect(() => {
    setSecret(null);
    void load();
  }, [load]);

  const active = view?.org.status === 'ACTIVE';

  const createAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.createOrgAgent(orgId, newAgentId.trim());
      setSecret({
        title: `Token del agente ${res.agent.agentId}`,
        credential: res.agentCredential,
        mcpConfig: res.mcpConfig,
      });
      setNewAgentId('');
      onSuccess(`Agente ${res.agent.agentId} creado para ${orgId}.`);
      await load();
    } catch (err) {
      onError(err, 'No se pudo crear el agente');
    } finally {
      setBusy(false);
    }
  };

  const rotateClient = async () => {
    setBusy(true);
    try {
      const cred = await api.rotateClientCredential(orgId);
      setSecret({
        title: `Nuevo TOKEN_CLIENTE de ${orgId}`,
        credential: cred,
        ...(cred.mcpConfig ? { mcpConfig: cred.mcpConfig } : {}),
        apiBaseUrl: view?.handoff.apiBaseUrl,
      });
      onSuccess('TOKEN_CLIENTE emitido. El anterior quedó revocado.');
      await load();
    } catch (err) {
      onError(err, 'No se pudo emitir el TOKEN_CLIENTE');
    } finally {
      setBusy(false);
    }
  };

  const rotateMissionToken = async (missionId: string, label?: string) => {
    setBusy(true);
    try {
      const res = await api.rotateMissionToken(missionId);
      setSecret({
        title: `Nuevo TOKEN_MISSION — ${label || truncateMiddle(missionId, 8, 6)}`,
        credential: res.missionCredential,
        mcpConfig: res.mcpConfig,
      });
      onSuccess(`TOKEN_MISSION emitido para ${label || truncateMiddle(missionId, 8, 6)}. El anterior quedó revocado.`);
      await load();
    } catch (err) {
      onError(err, 'No se pudo emitir el TOKEN_MISSION');
    } finally {
      setBusy(false);
    }
  };

  const revokeMissionToken = async (missionId: string, label?: string) => {
    setBusy(true);
    try {
      await api.revokeMissionToken(missionId);
      onSuccess(`TOKEN_MISSION revocado para ${label || truncateMiddle(missionId, 8, 6)}.`);
      await load();
    } catch (err) {
      onError(err, 'No se pudo revocar el TOKEN_MISSION');
    } finally {
      setBusy(false);
    }
  };

  const rotateAgent = async (agentId: string) => {
    setBusy(true);
    try {
      const res = await api.rotateAgentCredential(orgId, agentId);
      setSecret({ title: `Nuevo token del agente ${agentId}`, credential: res.agentCredential, mcpConfig: res.mcpConfig });
      onSuccess(`Token del agente ${agentId} emitido. El anterior quedó revocado.`);
      await load();
    } catch (err) {
      onError(err, 'No se pudo rotar el token');
    } finally {
      setBusy(false);
    }
  };

  if (!view) {
    return (
      <div className="panel">
        <p className="muted-note">{loading ? 'Cargando…' : `Sin datos para ${orgId}.`}</p>
      </div>
    );
  }

  return (
    <div className="debug-view">
      <div className="panel">
        <div className="panel-header">
          <div>
            <h2>
              Detalle del cliente — {view.org.name ?? view.org.orgId}{' '}
              <span className="count-pill">{view.org.orgId}</span>
            </h2>
            <p className="muted-note">
              Red {view.network} · modo {view.mode} · {view.org.status === 'ACTIVE' ? 'activo' : 'ARCHIVADO'} ·
              observado {new Date(view.observedAt).toLocaleTimeString()}
            </p>
          </div>
          <button type="button" className="btn btn-sm btn-secondary" onClick={() => void load()} disabled={loading}>
            {loading ? 'Actualizando…' : 'Actualizar'}
          </button>
        </div>
        {view.simulatedKeys ? (
          <div className="wallet-alert">
            Las claves de este cliente son <strong>simuladas</strong> (creado antes de las claves reales, o modo memoria).
            Las direcciones son válidas pero <strong>nadie puede firmar con ellas</strong>: no les envíes tADA. En preprod
            no puede operar; creá un cliente nuevo.
          </div>
        ) : (
          <div className="wallet-alert wallet-alert--info">
            Claves <strong>reales</strong> (BIP-39 / CIP-1852), una raíz separada para Treasury, Sponsor, agentes y
            Distributor. Mejora pendiente <strong>crucial</strong>: hoy las raíces se guardan en la base SQLite; deben
            pasar a un KMS/HSM antes de manejar valor real.
          </div>
        )}
        {secret && <SecretBox secret={secret} onDismiss={() => setSecret(null)} />}
      </div>

      {/* Wallets */}
      <div className="panel">
        <div className="panel-header">
          <h2>Wallets del cliente {view.org.orgId}</h2>
          <span className="muted-note">
            {view.missions.active} misiones activas · {formatLovelaceAsAda(view.missions.reservedLovelace)} reservados en el
            contrato
          </span>
        </div>
        <div className="debug-wallets">
          {view.wallets.map((w) => (
            <div key={w.role} className="wallet-card">
              <div className="wallet-card__header">
                <div className="wallet-card__title">
                  <h3>{w.label}</h3>
                  {view.simulatedKeys && <SimulatedBadge />}
                </div>
                <span className="muted-note">{w.balance.freshness}</span>
              </div>
              <p className="wallet-helper">{w.purpose}</p>
              <div className="wallet-address-row">
                <code>{w.address}</code>
                <CopyButton id={`addr-${w.role}`} text={w.address} {...c} />
              </div>
              <div className="debug-kv">
                <span>Key hash</span>
                <code>{w.paymentKeyHash}</code>
              </div>
              <div className="debug-kv">
                <span>Origen</span>
                <code>{w.source === 'custodial-hd' ? 'Custodiada (HD)' : 'Vinculada (wallet demo/externa)'}</code>
              </div>
              {w.derivationPath && (
                <div className="debug-kv">
                  <span>Derivación</span>
                  <code>
                    {w.rootRef} · cuenta {w.accountIndex} · {w.derivationPath}
                  </code>
                </div>
              )}
              <div className="wallet-metrics">
                <div className="wallet-metric-box">
                  <span className="metric-label">Confirmado</span>
                  <span className="metric-value">{formatLovelaceAsAda(w.balance.confirmedLovelace)}</span>
                </div>
                <div className="wallet-metric-box">
                  <span className="metric-label">Libre</span>
                  <span className="metric-value">{formatLovelaceAsAda(w.balance.freeLovelace)}</span>
                </div>
                <div className="wallet-metric-box">
                  <span className="metric-label">UTxOs</span>
                  <span className="metric-value">{w.balance.utxoCount}</span>
                </div>
              </div>
            </div>
          ))}
          {view.wallets.length === 0 && <p className="muted-note">Este cliente no tiene wallets.</p>}
        </div>
      </div>

      {/* Mission Tokens (ADR-002) */}
      <div className="panel">
        <div className="panel-header">
          <h2>Tokens de misión ({view.missionTokens?.length ?? 0})</h2>
          <span className="muted-note">
            Cada misión tiene su propia clave derivada y su <code>TOKEN_MISSION</code> (<code>al_msn_…</code>).
          </span>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Misión</th>
                <th>Estado</th>
                <th>Reservado</th>
                <th>Token</th>
                <th>Vence</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(view.missionTokens ?? []).map((mt) => (
                <tr key={mt.missionId}>
                  <td>
                    <div>
                      <strong>{mt.name || truncateMiddle(mt.missionId, 8, 6)}</strong>
                    </div>
                    <code className="mono-dim" title={mt.missionId}>
                      {truncateMiddle(mt.missionId, 8, 6)}
                    </code>
                  </td>
                  <td>
                    <span className={`status-badge status-badge--${mt.status.toLowerCase()}`}>
                      {mt.status}
                    </span>
                  </td>
                  <td>{formatLovelaceAsAda(mt.reserved)}</td>
                  <td className="mono-dim">{mt.credential ? mt.credential.tokenPrefix : 'sin token activo'}</td>
                  <td className="mono-dim">{new Date(mt.expiryMs).toLocaleString()}</td>
                  <td className="owners-actions">
                    {active && mt.status === 'ACTIVE' && (
                      <>
                        <button
                          type="button"
                          className="btn btn-sm btn-secondary"
                          disabled={busy}
                          onClick={() => void rotateMissionToken(mt.missionId, mt.name)}
                        >
                          {mt.credential ? 'Rotar token' : 'Emitir token'}
                        </button>
                        {mt.credential && (
                          <button
                            type="button"
                            className="btn btn-sm btn-danger"
                            disabled={busy}
                            onClick={() => void revokeMissionToken(mt.missionId, mt.name)}
                          >
                            Revocar
                          </button>
                        )}
                      </>
                    )}
                  </td>
                </tr>
              ))}
              {(view.missionTokens?.length ?? 0) === 0 && (
                <tr>
                  <td colSpan={6} className="muted-note">
                    Este cliente todavía no tiene misiones.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Agents (legacy ADR-001) */}
      {view.agents.length > 0 && (
      <div className="panel">
        <div className="panel-header">
          <h2>Agentes heredados ({view.agents.length})</h2>
        </div>
        {active && (
          <form className="owners-form" onSubmit={(e) => void createAgent(e)}>
            <label className="field">
              <span>Nuevo agente (ID)</span>
              <input
                value={newAgentId}
                onChange={(e) => setNewAgentId(e.target.value)}
                placeholder={`${view.org.orgId}-compras`}
                required
              />
            </label>
            <button type="submit" className="btn btn-primary" disabled={busy}>
              Crear agente y token
            </button>
          </form>
        )}
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Agente</th>
                <th>Dirección (solo firma)</th>
                <th>Misiones activas</th>
                <th>Reservado</th>
                <th>Token</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {view.agents.map((a) => (
                <tr key={a.agentId}>
                  <td className="mono-dim">{a.agentId}</td>
                  <td className="mono-dim" title={a.address}>
                    {truncateMiddle(a.address, 12, 6)}
                  </td>
                  <td>
                    {a.activeMissionCount} / {a.totalMissionCount}
                  </td>
                  <td>{formatLovelaceAsAda(a.reservedLovelace)}</td>
                  <td className="mono-dim">{a.credential ? a.credential.tokenPrefix : 'sin token'}</td>
                  <td>
                    {active && (
                      <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        disabled={busy}
                        onClick={() => void rotateAgent(a.agentId)}
                      >
                        {a.credential ? 'Rotar token' : 'Emitir token'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {view.agents.length === 0 && (
                <tr>
                  <td colSpan={6} className="muted-note">
                    Este cliente todavía no tiene agentes heredados.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
      )}

      {/* Handoff */}
      <div className="panel handoff">
        <div className="panel-header">
          <h2>Qué entregar al cliente</h2>
        </div>
        <ol className="handoff-list">
          <li>
            <strong>URL de la API</strong>
            <div className="wallet-address-row">
              <code>{view.handoff.apiBaseUrl}</code>
              <CopyButton id="api-url" text={view.handoff.apiBaseUrl} {...c} />
            </div>
          </li>
          <li>
            <strong>TOKEN_CLIENTE</strong> — para el dashboard, la API o el MCP del cliente (
            <code>{view.handoff.client.usage}</code>). Permite crear misiones, cerrarlas y revocar tokens.
            <div className="wallet-alert" style={{ marginTop: 6 }}>
              Atención: el <code>TOKEN_CLIENTE</code> controla toda la Treasury del cliente. Usalo solo en un
              orquestador de confianza; a los agentes trabajadores entregales únicamente un <code>TOKEN_MISSION</code>.
            </div>
            <div className="debug-kv">
              <span>Activo</span>
              <code>
                {view.handoff.client.credential
                  ? `${view.handoff.client.credential.tokenPrefix} (emitido ${new Date(
                      view.handoff.client.credential.createdAt,
                    ).toLocaleString()})`
                  : 'ninguno'}
              </code>
              {active && (
                <button type="button" className="btn btn-sm btn-secondary" disabled={busy} onClick={() => void rotateClient()}>
                  {view.handoff.client.credential ? 'Rotar TOKEN_CLIENTE' : 'Emitir TOKEN_CLIENTE'}
                </button>
              )}
            </div>
            {view.handoff.client.mcpConfig && (
              <pre className="code-block">{JSON.stringify(view.handoff.client.mcpConfig, null, 2)}</pre>
            )}
          </li>
          <li>
            <strong>Por cada misión: su TOKEN_MISSION + configuración MCP</strong> — el cliente se lo da al agente
            que ejecutará esa misión. Solo puede pagar o delegar dentro de los límites de <em>esa</em> misión.
            {(view.handoff.missions?.length ?? 0) === 0 && (
              <p className="muted-note">Todavía no hay misiones.</p>
            )}
            {(view.handoff.missions ?? []).map((m) => {
              const json = JSON.stringify(m.mcpConfig, null, 2);
              return (
                <div key={m.missionId} className="handoff-agent">
                  <div className="debug-kv">
                    <span>{m.name || truncateMiddle(m.missionId, 8, 6)}</span>
                    <code>{m.credential ? m.credential.tokenPrefix : 'sin token'}</code>
                    <CopyButton id={`mcp-msn-${m.missionId}`} text={json} {...c} />
                  </div>
                  <pre className="code-block">{json}</pre>
                </div>
              );
            })}
            <p className="muted-note">
              El token real se ve solo al crear la misión o rotar su token; acá aparece como marcador.
            </p>
          </li>
        </ol>
        <div className="handoff-never">
          <strong>Nunca se entrega:</strong>
          <ul>
            {view.handoff.neverShared.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        </div>
      </div>

      {/* Credentials */}
      <div className="panel">
        <div className="panel-header">
          <h2>Historial de credenciales</h2>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Tipo</th>
                <th>Agente</th>
                <th>Prefijo</th>
                <th>Emitida</th>
                <th>Estado</th>
              </tr>
            </thead>
            <tbody>
              {view.credentials.map((cr) => (
                <tr key={cr.credentialId}>
                  <td>
                    {cr.kind === 'client'
                      ? 'TOKEN_CLIENTE'
                      : cr.kind === 'mission'
                        ? 'TOKEN_MISSION'
                        : 'Token agente (legacy)'}
                  </td>
                  <td className="mono-dim">
                    {cr.missionId ? truncateMiddle(cr.missionId, 8, 6) : cr.agentId ?? '—'}
                  </td>
                  <td className="mono-dim">{cr.tokenPrefix}</td>
                  <td>{new Date(cr.createdAt).toLocaleString()}</td>
                  <td>
                    {cr.revokedAt ? (
                      <span className="status-badge status-badge--closed">Revocada</span>
                    ) : cr.expiresAt && Date.parse(cr.expiresAt) <= Date.now() ? (
                      <span className="status-badge status-badge--expired">Expirada</span>
                    ) : (
                      <span className="status-badge status-badge--active">Activa</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

const ROLE_LABELS: Record<string, string> = {
  distributor: 'Distributor · stock para recargas',
  treasury: 'Treasury · ADA disponibles',
  sponsor: 'Sponsor · fees + collateral',
  agent: 'Agente · solo firma',
  'smoke-owner': 'Smoke · cliente de prueba',
  'smoke-sponsor': 'Smoke · sponsor de prueba',
  'smoke-agent': 'Smoke · agente de prueba',
  'smoke-recipient': 'Smoke · destinatario de prueba',
};

function sumLovelace(ws: CustodyWallet[]): string {
  return ws.reduce((acc, w) => acc + BigInt(w.confirmedLovelace ?? '0'), 0n).toString();
}

/**
 * Inventory of every REAL wallet on the network (seed kept in the DB), grouped by holder:
 * Agent-Leash first, then each client. Balances are read live from the chain.
 */
export function RealWalletsInventory({
  onSelectOrg,
  selectedOrgId,
  onError,
}: {
  onSelectOrg: (orgId: string) => void;
  selectedOrgId: string;
  onError: Notify['onError'];
}) {
  const [data, setData] = useState<CustodyWalletsView | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [loading, setLoading] = useState(false);
  const c = useCopy();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await api.getCustodyWallets());
      setUnavailable(false);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 404) setUnavailable(true);
      else onError(err, 'No se pudo cargar el inventario de wallets reales');
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void load();
  }, [load]);

  if (unavailable) {
    return (
      <div className="panel">
        <h2>Wallets reales</h2>
        <p className="muted-note">
          Solo existen en preprod (<code>CHAIN_MODE=preprod</code>). En modo memoria todas las claves son simuladas.
        </p>
      </div>
    );
  }

  const wallets = data?.wallets ?? [];
  const groups = new Map<string, CustodyWallet[]>();
  for (const w of wallets) {
    const key = w.holder === 'agent-leash' ? '__agent-leash' : (w.orgId ?? '?');
    groups.set(key, [...(groups.get(key) ?? []), w]);
  }
  const ordered = [...groups.entries()].sort(([a], [b]) =>
    a === '__agent-leash' ? -1 : b === '__agent-leash' ? 1 : a.localeCompare(b),
  );
  const explorer = (addr: string) =>
    `https://${data?.network === 'preprod' ? 'preprod.' : ''}cardanoscan.io/address/${addr}`;

  return (
    <div className="panel">
      <div className="panel-header">
        <div>
          <h2>
            Wallets reales en {data?.network ?? 'preprod'}{' '}
            <span className="count-pill">{wallets.length}</span>
          </h2>
          <p className="muted-note">
            Todas las billeteras con clave real guardada en la base (<code>key_roots</code>), por titular. Saldos leídos
            de la cadena{data ? ` a las ${new Date(data.observedAt).toLocaleTimeString()}` : ''}. Total:{' '}
            <strong>{formatLovelaceAsAda(sumLovelace(wallets))}</strong>.
          </p>
        </div>
        <button type="button" className="btn btn-sm btn-secondary" onClick={() => void load()} disabled={loading}>
          {loading ? 'Actualizando…' : 'Actualizar'}
        </button>
      </div>

      {ordered.map(([key, ws]) => {
        const isHouse = key === '__agent-leash';
        return (
          <div key={key} className={`inventory-group ${!isHouse && key === selectedOrgId ? 'inventory-group--selected' : ''}`}>
            <div className="inventory-group__header">
              <h3>
                {isHouse ? 'Agent-Leash (nuestras)' : `Cliente ${key}`}{' '}
                <span className="muted-note">{formatLovelaceAsAda(sumLovelace(ws))}</span>
              </h3>
              {!isHouse && (
                <button type="button" className="btn btn-sm btn-secondary" onClick={() => onSelectOrg(key)}>
                  Ver detalle del cliente
                </button>
              )}
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Rol</th>
                    <th>Dirección</th>
                    <th>Clave (raíz · ruta)</th>
                    <th>Saldo</th>
                    <th>UTxOs</th>
                  </tr>
                </thead>
                <tbody>
                  {ws.map((w) => (
                    <tr key={`${w.role}-${w.address}`}>
                      <td>
                        {ROLE_LABELS[w.role] ?? w.role}
                        {w.role === 'agent' && <div className="muted-note">{w.walletRef}</div>}
                      </td>
                      <td>
                        <a href={explorer(w.address)} target="_blank" rel="noreferrer" title={w.address}>
                          <code>{truncateMiddle(w.address, 14, 8)}</code>
                        </a>{' '}
                        <CopyButton id={`inv-${w.address}`} text={w.address} {...c} />
                      </td>
                      <td>
                        <code>
                          {w.rootRef} · {w.derivationPath}
                        </code>
                      </td>
                      <td>{w.confirmedLovelace === null ? '¿?' : formatLovelaceAsAda(w.confirmedLovelace)}</td>
                      <td>{w.utxoCount ?? '¿?'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        );
      })}
      {data && wallets.length === 0 && <p className="muted-note">Todavía no hay wallets reales.</p>}
      <p className="muted-note">
        ⚠️ Las semillas están en texto plano en SQLite (mejora pendiente crucial: KMS/HSM). Esta vista nunca las
        muestra.
      </p>
    </div>
  );
}
