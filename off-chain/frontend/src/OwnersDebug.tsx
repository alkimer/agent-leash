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
import type { IssuedCredential, McpConfig, OrgDebugView, OrgSummary } from './types';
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
            <span>Configuración MCP del agente (incluye el token)</span>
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
      onError(err, 'No se pudieron cargar los owners');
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
        title: `API key del owner ${res.org.orgId}`,
        credential: res.ownerCredential,
        apiBaseUrl: res.apiBaseUrl,
      });
      onSuccess(`Owner ${res.org.orgId} creado con su Treasury y su Sponsor.`);
      setNewOrgId('');
      setNewName('');
      await load();
      onOrgsChanged();
    } catch (err) {
      onError(err, 'No se pudo crear el owner');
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
        `Owner ${orgId} archivado. Sus credenciales quedaron revocadas.${
          res.warnings.length > 0 ? ` Atención: ${res.warnings.join('; ')}` : ''
        }`,
      );
      await load();
      onOrgsChanged();
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'ORG_ARCHIVE_BLOCKED') {
        setBlocked({ orgId, message: err.message, canForce: !/active mission/.test(err.message) });
      } else {
        onError(err, 'No se pudo archivar el owner');
      }
    } finally {
      setBusyOrg(null);
    }
  };

  return (
    <div className="owners-view">
      <div className="panel">
        <div className="panel-header">
          <h2>Nuevo owner</h2>
        </div>
        <p className="muted-note">
          Crea la organización cliente, su <strong>Treasury</strong> y su <strong>Sponsor</strong>{' '}
          (custodiadas por Agent-Leash, una sola vez) y emite la <strong>API key del owner</strong>.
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
            {creating ? 'Creando…' : 'Crear owner y wallets'}
          </button>
        </form>
        {secret && <SecretBox secret={secret} onDismiss={() => setSecret(null)} />}
      </div>

      <div className="panel">
        <div className="panel-header">
          <h2>Owners</h2>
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
                  <td>{o.custody === 'custodial' ? 'Custodiada' : o.custody === 'linked' ? 'Vinculada (demo)' : '—'}</td>
                  <td className="mono-dim">{o.treasuryAddress ? truncateMiddle(o.treasuryAddress, 12, 6) : '—'}</td>
                  <td>{o.agentCount}</td>
                  <td>{o.activeMissionCount}</td>
                  <td>{o.hasOwnerCredential ? 'Emitida' : '—'}</td>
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
                    No hay owners.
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
      onError(err, 'No se pudo cargar el debug del owner');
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

  const rotateOwner = async () => {
    setBusy(true);
    try {
      const cred = await api.rotateOwnerCredential(orgId);
      setSecret({ title: `Nueva API key del owner ${orgId}`, credential: cred, apiBaseUrl: view?.handoff.apiBaseUrl });
      onSuccess('API key del owner emitida. La anterior quedó revocada.');
      await load();
    } catch (err) {
      onError(err, 'No se pudo emitir la API key');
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
              Debug · Wallets — {view.org.name ?? view.org.orgId}{' '}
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
        {view.simulatedKeys && (
          <div className="wallet-alert">
            Fase 1: las claves de estas wallets son <strong>simuladas</strong> (derivación determinística de prueba).
            Las direcciones son válidas pero <strong>nadie puede firmar con ellas en la red real</strong>: no les
            envíes tADA. Las claves reales llegan en la Fase 2 (ADR-001).
          </div>
        )}
        {secret && <SecretBox secret={secret} onDismiss={() => setSecret(null)} />}
      </div>

      {/* Wallets */}
      <div className="panel">
        <div className="panel-header">
          <h2>Wallets del owner</h2>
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
          {view.wallets.length === 0 && <p className="muted-note">Este owner no tiene wallets.</p>}
        </div>
      </div>

      {/* Agents */}
      <div className="panel">
        <div className="panel-header">
          <h2>Agentes ({view.agents.length})</h2>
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
                    Este owner todavía no tiene agentes.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Handoff */}
      <div className="panel handoff">
        <div className="panel-header">
          <h2>Qué entregar al owner</h2>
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
            <strong>API key del owner</strong> — para el dashboard o la API del cliente (
            <code>{view.handoff.owner.usage}</code>). Sirve solo para su organización: crear agentes, asignar
            presupuestos (misiones), cerrarlas y ver saldos.
            <div className="debug-kv">
              <span>Activa</span>
              <code>
                {view.handoff.owner.credential
                  ? `${view.handoff.owner.credential.tokenPrefix} (emitida ${new Date(
                      view.handoff.owner.credential.createdAt,
                    ).toLocaleString()})`
                  : 'ninguna'}
              </code>
              {active && (
                <button type="button" className="btn btn-sm btn-secondary" disabled={busy} onClick={() => void rotateOwner()}>
                  {view.handoff.owner.credential ? 'Rotar API key' : 'Emitir API key'}
                </button>
              )}
            </div>
          </li>
          <li>
            <strong>Por cada agente: su token + la configuración MCP</strong> — el owner se la da a cada agente. El
            agente solo puede pagar o delegar dentro de los límites de <em>sus</em> misiones.
            {view.handoff.agents.length === 0 && <p className="muted-note">Todavía no hay agentes.</p>}
            {view.handoff.agents.map((a) => {
              const json = JSON.stringify(a.mcpConfig, null, 2);
              return (
                <div key={a.agentId} className="handoff-agent">
                  <div className="debug-kv">
                    <span>{a.agentId}</span>
                    <code>{a.credential ? a.credential.tokenPrefix : 'sin token'}</code>
                    <CopyButton id={`mcp-${a.agentId}`} text={json} {...c} />
                  </div>
                  <pre className="code-block">{json}</pre>
                </div>
              );
            })}
            <p className="muted-note">
              El token real se ve solo al crearlo o rotarlo; acá aparece como marcador.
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
                  <td>{cr.kind === 'owner' ? 'API key owner' : 'Token agente'}</td>
                  <td className="mono-dim">{cr.agentId ?? '—'}</td>
                  <td className="mono-dim">{cr.tokenPrefix}</td>
                  <td>{new Date(cr.createdAt).toLocaleString()}</td>
                  <td>
                    {cr.revokedAt ? (
                      <span className="status-badge status-badge--closed">Revocada</span>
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
