import { useState, type FormEvent } from 'react';
import type { UpstreamDefaultRule } from '@approval-mcp/contracts';

import { api } from '../api/client.js';
import { useI18n } from '../i18n/i18n.js';
import { UpstreamStdioFields, stdioPayload, type StdioDraft } from './upstream-stdio-fields.js';
import { UpstreamRulesEditor } from './upstream-rules-editor.js';
import type { ToolCatalogView } from './tool-catalog.js';
import {
  metadataRecord,
  metadataRows,
  UpstreamMetadataEditor,
  type UpstreamMetadataRow,
} from './upstream-metadata-editor.js';

export interface ManagedUpstream {
  id: string;
  alias: string;
  displayName?: string;
  description?: string;
  metadata?: Record<string, string>;
  defaultRules?: UpstreamDefaultRule[];
  url: string;
  transport?: 'http' | 'stdio';
  stdio?: { command: string; args: string[]; cwd?: string };
  configFiles?: { name: string; size: number; updatedAt: string }[];
  allowPrivateNetwork: boolean;
  credentialsConfigured: boolean;
  version: number;
  pluginId?: string;
  pluginVersion?: string;
}

export interface DeletionImpact {
  policies: number;
  profileRules: number;
  profileBindings?: number;
  grants: number;
}

export function UpstreamEditForm({
  upstream,
  csrfToken,
  plugins,
  onSaved,
  onCancel,
  catalog,
  discovering = false,
  discoveryError = false,
  onDiscover,
}: {
  upstream: ManagedUpstream;
  csrfToken: string;
  plugins: readonly Readonly<{ id: string; version: string }>[];
  onSaved(upstream: ManagedUpstream): void;
  onCancel(): void;
  catalog?: ToolCatalogView | undefined;
  discovering?: boolean;
  discoveryError?: boolean;
  onDiscover?(): void;
}) {
  const { t } = useI18n();
  const [alias, setAlias] = useState(upstream.alias);
  const [defaultRules, setDefaultRules] = useState<UpstreamDefaultRule[]>(upstream.defaultRules ?? []);
  const [displayName, setDisplayName] = useState(upstream.displayName ?? '');
  const [description, setDescription] = useState(upstream.description ?? '');
  const [metadata, setMetadata] = useState<UpstreamMetadataRow[]>(() =>
    metadataRows(upstream.metadata),
  );
  const [url, setUrl] = useState(upstream.url);
  const [privateNetwork, setPrivateNetwork] = useState(
    upstream.allowPrivateNetwork,
  );
  const [authorization, setAuthorization] = useState('');
  const [removeCredential, setRemoveCredential] = useState(false);
  const [pluginPin, setPluginPin] = useState(
    upstream.pluginId === undefined || upstream.pluginVersion === undefined
      ? ''
      : `${upstream.pluginId}@${upstream.pluginVersion}`,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const isStdio = upstream.transport === 'stdio';
  const [stdio, setStdio] = useState<StdioDraft>({
    command: upstream.stdio?.command ?? '', args: JSON.stringify(upstream.stdio?.args ?? [], null, 2),
    cwd: upstream.stdio?.cwd ?? '', env: '',
    files: upstream.configFiles?.map((file) => ({ ...file, content: '', existing: true })) ?? [],
  });

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(false);
    try {
      const updated = await api<ManagedUpstream>(
        `/api/admin/upstreams/${upstream.id}`,
        {
          method: 'PUT',
          body: JSON.stringify({
            version: upstream.version,
            alias,
            defaultRules,
            displayName: displayName.trim() === '' ? null : displayName,
            description: description.trim() === '' ? null : description,
            metadata: metadataRecord(metadata),
            ...(isStdio ? stdioPayload({ ...stdio, env: removeCredential ? '{}' : stdio.env }) : { url, allowPrivateNetwork: privateNetwork }),
            ...(pluginPin === ''
              ? { pluginId: null, pluginVersion: null }
              : {
                  pluginId: pluginPin.slice(0, pluginPin.lastIndexOf('@')),
                  pluginVersion: pluginPin.slice(pluginPin.lastIndexOf('@') + 1),
                }),
            ...(removeCredential && !isStdio
              ? { credentials: null }
              : authorization === '' || isStdio
                ? {}
                : { credentials: { authorization } }),
          }),
        },
        csrfToken,
      );
      onSaved(updated);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="upstream-edit-form"
      onSubmit={(event) => void submit(event)}
    >
      <div className="form-heading">
        <div><h3>{t('upstreams.editTitle')}</h3><p>{t('upstreams.editDetail')}</p></div>
      </div>
      <div className="form-grid">
        <label className="field">
          <span>{t('upstreams.displayName')}</span>
          <input
            maxLength={120}
            placeholder={t('upstreams.displayNamePlaceholder')}
            value={displayName}
            onChange={(event) => setDisplayName(event.target.value)}
          />
          <small>{t('upstreams.displayNameHint')}</small>
        </label>
        <label className="field">
          <span>{t('upstreams.alias')}</span>
          <input
            required
            pattern="[a-z0-9_-]+"
            value={alias}
            onChange={(event) => setAlias(event.target.value)}
          />
        </label>
        {isStdio ? <UpstreamStdioFields value={stdio} onChange={setStdio} replacing disabledSecrets={removeCredential} /> : <label className="field field-wide">
          <span>{t('upstreams.url')}</span>
          <input
            required
            type="url"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
        </label>}
        <label className="field field-wide">
          <span>{t('upstreams.description')}</span>
          <textarea
            maxLength={1000}
            rows={3}
            placeholder={t('upstreams.descriptionPlaceholder')}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
        <UpstreamMetadataEditor rows={metadata} onChange={setMetadata} />
        <UpstreamRulesEditor value={defaultRules} onChange={setDefaultRules} alias={alias} displayName={displayName}
          catalog={catalog} busy={busy} refreshing={discovering} discoveryError={discoveryError} {...(onDiscover ? { onDiscover } : {})} />
        {!isStdio && <label className="field field-wide">
          <span>{t('upstreams.replaceCredential')}</span>
          <input
            type="password"
            autoComplete="off"
            disabled={removeCredential}
            value={authorization}
            onChange={(event) => setAuthorization(event.target.value)}
          />
        </label>}
        <label className="field field-wide">
          <span>{t('upstreams.plugin')}</span>
          <select value={pluginPin} onChange={(event) => setPluginPin(event.target.value)}>
            <option value="">{t('upstreams.noPlugin')}</option>
            {upstream.pluginId !== undefined && upstream.pluginVersion !== undefined &&
              !plugins.some((plugin) => plugin.id === upstream.pluginId && plugin.version === upstream.pluginVersion) && (
                <option value={`${upstream.pluginId}@${upstream.pluginVersion}`}>{upstream.pluginId} · {upstream.pluginVersion} ({t('plugins.disabled')})</option>
              )}
            {plugins.map((plugin) => (
              <option key={`${plugin.id}@${plugin.version}`} value={`${plugin.id}@${plugin.version}`}>
                {plugin.id} · {plugin.version}
              </option>
            ))}
          </select>
          <small>{t('upstreams.pluginHint')}</small>
        </label>
      </div>
      <div className="form-options">
        {!isStdio && <label className="check-row">
          <input
            type="checkbox"
            checked={privateNetwork}
            onChange={(event) => setPrivateNetwork(event.target.checked)}
          />
          <span><strong>{t('upstreams.private')}</strong><small>{t('upstreams.privateHint')}</small></span>
        </label>}
        {upstream.credentialsConfigured && (
          <label className="check-row destructive-option">
            <input
              type="checkbox"
              checked={removeCredential}
              onChange={(event) => setRemoveCredential(event.target.checked)}
            />
            <span><strong>{t(isStdio ? 'upstreams.removeEnvironment' : 'upstreams.removeCredential')}</strong><small>{t(isStdio ? 'upstreams.removeEnvironmentHint' : 'upstreams.removeCredentialHint')}</small></span>
          </label>
        )}
      </div>
      {error && <p className="catalog-error" role="alert">{t('upstreams.connectionSaveFailed')}</p>}
      <div className="form-actions">
        <button className="secondary-button" type="button" onClick={onCancel}>{t('common.cancel')}</button>
        <button className="primary compact" type="submit" disabled={busy}>
          {busy ? t('common.loading') : t('common.save')}
        </button>
      </div>
    </form>
  );
}

export function UpstreamDeleteConfirmation({
  alias,
  impact,
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  alias: string;
  impact: DeletionImpact;
  busy: boolean;
  error?: boolean;
  onConfirm(): void;
  onCancel(): void;
}) {
  const { t, formatNumber } = useI18n();
  return (
    <div className="delete-confirmation" role="alertdialog">
      <strong>{t('upstreams.deleteTitle')}</strong>
      <p>{t('upstreams.deleteWarning')} <code>{alias}</code></p>
      <dl>
        <div><dt>{t('upstreams.affectedPolicies')}</dt><dd>{formatNumber(impact.policies)}</dd></div>
        <div><dt>{t('upstreams.affectedProfileRules')}</dt><dd>{formatNumber(impact.profileRules)}</dd></div>
        {impact.profileBindings !== undefined && <div><dt>{t('upstreams.affectedProfileBindings')}</dt><dd>{formatNumber(impact.profileBindings)}</dd></div>}
        <div><dt>{t('upstreams.affectedGrants')}</dt><dd>{formatNumber(impact.grants)}</dd></div>
      </dl>
      {error === true && (
        <p className="catalog-error">{t('upstreams.deleteFailed')}</p>
      )}
      <div className="management-actions">
        <button type="button" onClick={onCancel}>{t('common.cancel')}</button>
        <button
          className="danger-button"
          type="button"
          disabled={busy}
          onClick={onConfirm}
        >
          {busy ? t('common.loading') : t('upstreams.confirmDelete')}
        </button>
      </div>
    </div>
  );
}
