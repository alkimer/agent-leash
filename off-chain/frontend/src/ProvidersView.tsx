/**
 * ABM de Vendors (nombre, descripción, wallet relacionada, URL x402, categoría).
 */

import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import type { GeneratedProviderWallet, ProviderRecord } from './types';
import { truncateMiddle } from './utils';

interface Notify {
  onError: (err: unknown, fallback: string) => void;
  onSuccess: (text: string) => void;
  onVendorsChanged?: () => void;
}

export function ProvidersView({ onError, onSuccess, onVendorsChanged }: Notify) {
  const [providers, setProviders] = useState<ProviderRecord[]>([]);
  const [loading, setLoading] = useState(false);

  // Create form state
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [walletAddress, setWalletAddress] = useState('');
  const [serviceUrl, setServiceUrl] = useState('');
  const [category, setCategory] = useState('');
  const [creating, setCreating] = useState(false);
  const [generatingWallet, setGeneratingWallet] = useState(false);
  const [generatedWallet, setGeneratedWallet] = useState<GeneratedProviderWallet | null>(null);

  // Inline edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editWalletAddress, setEditWalletAddress] = useState('');
  const [editServiceUrl, setEditServiceUrl] = useState('');
  const [editCategory, setEditCategory] = useState('');
  const [savingId, setSavingId] = useState<string | null>(null);

  // Delete confirmation state
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Copy feedback
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setProviders(await api.listProviders());
    } catch (err) {
      onError(err, 'No se pudieron cargar los vendors');
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCopy = (id: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((c) => (c === id ? null : c)), 1500);
    });
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    try {
      const created = await api.createProvider({
        name: name.trim(),
        description: description.trim(),
        walletAddress: walletAddress.trim(),
        ...(serviceUrl.trim() ? { serviceUrl: serviceUrl.trim() } : {}),
        ...(category.trim() ? { category: category.trim() } : {}),
      });
      onSuccess(`Vendor "${created.name}" creado.`);
      setName('');
      setDescription('');
      setWalletAddress('');
      setServiceUrl('');
      setCategory('');
      await load();
      onVendorsChanged?.();
    } catch (err) {
      onError(err, 'No se pudo crear el vendor');
    } finally {
      setCreating(false);
    }
  };

  const startEdit = (p: ProviderRecord) => {
    setConfirmDeleteId(null);
    setEditingId(p.providerId);
    setEditName(p.name);
    setEditDescription(p.description);
    setEditWalletAddress(p.walletAddress);
    setEditServiceUrl(p.serviceUrl ?? '');
    setEditCategory(p.category ?? '');
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditName('');
    setEditDescription('');
    setEditWalletAddress('');
    setEditServiceUrl('');
    setEditCategory('');
  };

  const handleSave = async (providerId: string) => {
    setSavingId(providerId);
    try {
      const updated = await api.updateProvider(providerId, {
        name: editName.trim(),
        description: editDescription.trim(),
        walletAddress: editWalletAddress.trim(),
        serviceUrl: editServiceUrl.trim(),
        category: editCategory.trim(),
      });
      onSuccess(`Vendor "${updated.name}" actualizado.`);
      cancelEdit();
      await load();
      onVendorsChanged?.();
    } catch (err) {
      onError(err, 'No se pudo actualizar el vendor');
    } finally {
      setSavingId(null);
    }
  };

  const handleDelete = async (p: ProviderRecord) => {
    setDeletingId(p.providerId);
    try {
      await api.deleteProvider(p.providerId);
      setConfirmDeleteId(null);
      onSuccess(`Vendor "${p.name}" eliminado.`);
      await load();
      onVendorsChanged?.();
    } catch (err) {
      onError(err, 'No se pudo eliminar el vendor');
    } finally {
      setDeletingId(null);
    }
  };

  const handleGenerateWallet = async () => {
    setGeneratingWallet(true);
    try {
      const res = await api.generateProviderWallet();
      setWalletAddress(res.walletAddress);
      setGeneratedWallet(res);
      onSuccess(`Wallet generada para ${res.network}. Guardá la mnemonic si la vas a operar.`);
    } catch (err) {
      onError(err, 'No se pudo generar la wallet');
    } finally {
      setGeneratingWallet(false);
    }
  };

  return (
    <div className="owners-view">
      <div className="panel">
        <div className="panel-header">
          <h2>Nuevo vendor</h2>
        </div>
        <p className="muted-note">
          Registrá vendors con su nombre, descripción, wallet de Cardano y (opcional) URL del servicio x402 y categoría.
        </p>
        <form className="owners-form" onSubmit={(e) => void handleCreate(e)}>
          <label className="field">
            <span>Nombre</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Ej. Vendor A — x402"
              maxLength={80}
              required
            />
          </label>
          <label className="field">
            <span>Descripción</span>
            <input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Servicio de API / Hosting / ..."
              maxLength={500}
            />
          </label>
          <label className="field">
            <span>Categoría (opcional)</span>
            <input
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder="x402 / ia / auditoria"
              maxLength={48}
            />
          </label>
          <label className="field">
            <span>URL servicio x402 (opcional)</span>
            <input
              type="url"
              value={serviceUrl}
              onChange={(e) => setServiceUrl(e.target.value)}
              placeholder="https://servicesx402.hrsi.com.ar"
              maxLength={300}
            />
          </label>
          <label className="field">
            <span>Wallet relacionada</span>
            <input
              value={walletAddress}
              onChange={(e) => setWalletAddress(e.target.value)}
              placeholder="addr_test1..."
              required
            />
          </label>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={generatingWallet || creating}
            onClick={() => void handleGenerateWallet()}
          >
            {generatingWallet ? 'Generando…' : 'Generar wallet'}
          </button>
          <button type="submit" className="btn btn-primary" disabled={creating}>
            {creating ? 'Creando…' : 'Crear vendor'}
          </button>
        </form>

        {generatedWallet && (
          <div className="secret-box" role="alert">
            <div className="secret-box__head">
              <strong>Wallet generada ({generatedWallet.network})</strong>
              <span className="secret-box__warn">
                Se muestra una sola vez: guardá la mnemonic si vas a mover fondos.
              </span>
            </div>
            <div className="debug-kv">
              <span>Address</span>
              <div className="wallet-address-row">
                <code>{generatedWallet.walletAddress}</code>
                <button
                  type="button"
                  className="copy-btn"
                  onClick={() => handleCopy('gen-addr', generatedWallet.walletAddress)}
                >
                  {copiedId === 'gen-addr' ? 'Copiado' : 'Copiar'}
                </button>
              </div>
            </div>
            <div className="debug-kv">
              <span>Mnemonic (24 palabras)</span>
              <button
                type="button"
                className="copy-btn"
                onClick={() => handleCopy('gen-mnemonic', generatedWallet.mnemonic)}
              >
                {copiedId === 'gen-mnemonic' ? 'Copiado' : 'Copiar'}
              </button>
            </div>
            <pre className="code-block">{generatedWallet.mnemonic}</pre>
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              onClick={() => setGeneratedWallet(null)}
            >
              Cerrar
            </button>
          </div>
        )}
      </div>

      <div className="panel">
        <div className="panel-header">
          <h2>Vendors ({providers.length})</h2>
          <button
            type="button"
            className="btn btn-sm btn-secondary"
            onClick={() => void load()}
            disabled={loading}
          >
            {loading ? 'Actualizando…' : 'Actualizar'}
          </button>
        </div>
        {providers.length === 0 ? (
          <p className="muted-note">Todavía no hay vendors registrados.</p>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Nombre</th>
                <th>Categoría</th>
                <th>Descripción</th>
                <th>URL servicio (x402)</th>
                <th>Wallet relacionada</th>
                <th className="num">Acciones</th>
              </tr>
            </thead>
            <tbody>
              {providers.map((p) => {
                const isEditing = editingId === p.providerId;
                const isConfirmingDelete = confirmDeleteId === p.providerId;
                const busy = savingId === p.providerId || deletingId === p.providerId;

                if (isEditing) {
                  return (
                    <tr key={p.providerId}>
                      <td>
                        <input
                          value={editName}
                          onChange={(e) => setEditName(e.target.value)}
                          placeholder="Nombre"
                          maxLength={80}
                          required
                        />
                      </td>
                      <td>
                        <input
                          value={editCategory}
                          onChange={(e) => setEditCategory(e.target.value)}
                          placeholder="Categoría"
                          maxLength={48}
                        />
                      </td>
                      <td>
                        <input
                          value={editDescription}
                          onChange={(e) => setEditDescription(e.target.value)}
                          placeholder="Descripción"
                          maxLength={500}
                        />
                      </td>
                      <td>
                        <input
                          type="url"
                          value={editServiceUrl}
                          onChange={(e) => setEditServiceUrl(e.target.value)}
                          placeholder="https://servicesx402.hrsi.com.ar"
                          maxLength={300}
                        />
                      </td>
                      <td>
                        <input
                          value={editWalletAddress}
                          onChange={(e) => setEditWalletAddress(e.target.value)}
                          placeholder="addr_test1..."
                          required
                        />
                      </td>
                      <td className="num">
                        <div className="owners-actions">
                          <button
                            type="button"
                            className="btn btn-sm btn-primary"
                            disabled={busy || !editName.trim() || !editWalletAddress.trim()}
                            onClick={() => void handleSave(p.providerId)}
                          >
                            {savingId === p.providerId ? 'Guardando…' : 'Guardar'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-secondary"
                            disabled={busy}
                            onClick={cancelEdit}
                          >
                            Cancelar
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                }

                return (
                  <tr key={p.providerId}>
                    <td>
                      <strong>{p.name}</strong>
                    </td>
                    <td>{p.category ? <code>{p.category}</code> : <span className="muted-note">—</span>}</td>
                    <td>{p.description || <span className="muted-note">—</span>}</td>
                    <td>
                      {p.serviceUrl ? (
                        <div className="wallet-address-row">
                          <a href={p.serviceUrl} target="_blank" rel="noreferrer" title={p.serviceUrl}>
                            {truncateMiddle(p.serviceUrl, 24, 10)}
                          </a>
                          <button
                            type="button"
                            className="copy-btn"
                            onClick={() => handleCopy(`url-${p.providerId}`, p.serviceUrl!)}
                          >
                            {copiedId === `url-${p.providerId}` ? 'Copiado' : 'Copiar'}
                          </button>
                        </div>
                      ) : (
                        <span className="muted-note">—</span>
                      )}
                    </td>
                    <td>
                      <div className="wallet-address-row">
                        <a
                          href={`https://${p.walletAddress.startsWith('addr_test1') ? 'preprod.' : ''}cardanoscan.io/address/${p.walletAddress}`}
                          target="_blank"
                          rel="noreferrer"
                          title={p.walletAddress}
                        >
                          <code>{truncateMiddle(p.walletAddress, 14, 10)}</code>
                        </a>
                        <button
                          type="button"
                          className="copy-btn"
                          onClick={() => handleCopy(p.providerId, p.walletAddress)}
                        >
                          {copiedId === p.providerId ? 'Copiado' : 'Copiar'}
                        </button>
                      </div>
                    </td>
                    <td className="num">
                      <div className="owners-actions">
                        {isConfirmingDelete ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={busy}
                              onClick={() => void handleDelete(p)}
                            >
                              {deletingId === p.providerId ? 'Eliminando…' : 'Confirmar'}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-secondary"
                              disabled={busy}
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              Cancelar
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm btn-secondary"
                              onClick={() => startEdit(p)}
                            >
                              Editar
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              onClick={() => setConfirmDeleteId(p.providerId)}
                            >
                              Eliminar
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
