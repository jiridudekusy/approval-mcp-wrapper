import { startAuthentication } from '@simplewebauthn/browser';
import { useEffect, useState } from 'react';
import type { UpstreamDefaultRule } from '@approval-mcp/contracts';

import { api } from '../api/client.js';
import { Icon } from '../components/icon.js';
import { LanguageSwitch } from '../components/language-switch.js';
import { readConfigurationFile } from '../components/upstream-config-files.js';
import { SetupRulesReview } from '../components/setup-rules-review.js';
import { useSetupCatalogs } from '../components/use-setup-catalogs.js';
import {
  approvalCredentials,
  credentialInputs,
  credentialInputKey,
  enteredValue,
  valueRows,
  warnsAboutPrivateNetwork,
  type SetupDisplayValue,
  type SetupRequestView,
  type SetupValueField,
} from '../components/setup-approval-model.js';
import type { MessageKey } from '../i18n/en.js';
import { useI18n } from '../i18n/i18n.js';
import { useTheme } from '../theme/theme.js';

type Outcome = 'pending' | 'applied' | 'denied';
interface Verification {
  verificationId?: string;
  checkedAt: string;
  expiresAt?: string;
  results: { alias: string; status: 'ok' | 'error'; toolCount?: number; tools?: { name: string; description?: string }[]; code?: 'auth_required' | 'address_blocked' | 'timeout' | 'connection_failed' }[];
}

export function SetupApproval({ requestId, csrfToken }: { requestId: string; csrfToken: string }) {
  const { t, formatDate } = useI18n();
  const { theme, toggle } = useTheme();
  const [request, setRequest] = useState<SetupRequestView>();
  const [entered, setEntered] = useState<Record<string, string>>({});
  const [outcome, setOutcome] = useState<Outcome>('pending');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [verification, setVerification] = useState<Verification>();
  const [now, setNow] = useState(() => Date.now());
  const [trustProcesses, setTrustProcesses] = useState(false);
  const [draftRules, setDraftRules] = useState<Record<string, UpstreamDefaultRule[]>>({});
  const discovery = useSetupCatalogs({ request, entered, trustProcesses, csrfToken, suspended: busy || outcome !== 'pending' });

  useEffect(() => {
    let active = true;
    setRequest(undefined);
    setError(false);
    setEntered({});
    setVerification(undefined);
    setTrustProcesses(false);
    setDraftRules({});
    void api<SetupRequestView>(`/api/setup/requests/${encodeURIComponent(requestId)}`)
      .then((result) => { if (active) setRequest(result); })
      .catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [requestId]);

  useEffect(() => {
    const timer = globalThis.setInterval(() => setNow(Date.now()), 1000);
    return () => globalThis.clearInterval(timer);
  }, []);

  const credentials = request === undefined ? undefined : approvalCredentials(request.items, entered);
  const verified = Object.keys(draftRules).length === 0 && verification?.verificationId !== undefined && verification.expiresAt !== undefined && Date.parse(verification.expiresAt) > now;
  const needsProcessTrust = request?.items.some((item) => item.desired.transport === 'stdio') ?? false;

  async function verify() {
    if (request === undefined || credentials === undefined) return;
    setBusy(true);
    setError(false);
    setVerification(undefined);
    try {
      let proposal = request;
      if (Object.keys(draftRules).length > 0) {
        proposal = await api<SetupRequestView>(`/api/setup/requests/${encodeURIComponent(requestId)}/rules`, {
          method: 'PUT', body: JSON.stringify({ planDigest: request.planDigest,
            changes: Object.entries(draftRules).map(([alias, defaultRules]) => ({ alias, defaultRules })) }),
        }, csrfToken);
        setRequest(proposal);
        setDraftRules({});
      }
      const result = await api<Verification>(`/api/setup/requests/${encodeURIComponent(requestId)}/verify`, {
        method: 'POST', body: JSON.stringify({ planDigest: proposal.planDigest, credentials, ...(needsProcessTrust ? { allowProcessExecution: trustProcesses } : {}) }),
      }, csrfToken);
      setVerification(result);
      discovery.receive(result);
      setNow(Date.now());
    } catch { setError(true); }
    finally { setBusy(false); }
  }

  function display(field: SetupValueField, value: SetupDisplayValue) {
    if (typeof value === 'boolean') return <span>{t(value ? 'setup.yes' : 'setup.no')}</span>;
    if (field === 'stdio') return <pre className="setup-program">{value}</pre>;
    return field === 'displayName' || field === 'description' ? <span>{value}</span> : <code>{value}</code>;
  }

  async function approve() {
    if (request === undefined || credentials === undefined || !verified) return;
    setBusy(true);
    setError(false);
    try {
      const options = await api<Parameters<typeof startAuthentication>[0]['optionsJSON']>(
        '/api/auth/login/options', { method: 'POST' },
      );
      const passkey = await startAuthentication({ optionsJSON: options });
      await api(
        `/api/setup/requests/${encodeURIComponent(requestId)}/approve`,
        {
          method: 'POST',
          body: JSON.stringify({
            planDigest: request.planDigest,
            passkey,
            verificationId: verification?.verificationId,
            ...(Object.keys(credentials).length === 0 ? {} : { credentials }),
          }),
        },
        csrfToken,
      );
      setEntered({});
      setOutcome('applied');
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  async function deny() {
    setBusy(true);
    setError(false);
    try {
      await api(`/api/setup/requests/${encodeURIComponent(requestId)}/deny`, { method: 'POST', body: '{}' }, csrfToken);
      setEntered({});
      setOutcome('denied');
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return <main className="oauth-page">
    <header className="login-header">
      <div className="brand"><span className="brand-mark"><Icon name="shield-check" size={20} /></span><div><strong>{t('app.name')}</strong><small>{t('app.controlPlane')}</small></div></div>
      <div className="login-preferences"><LanguageSwitch /><button className="theme-toggle" type="button" onClick={toggle}><Icon name={theme === 'dark' ? 'moon' : 'sun'} /><span>{theme === 'dark' ? t('status.darkTheme') : t('status.lightTheme')}</span></button></div>
    </header>
    <section className="oauth-card setup-approval-card" aria-busy={busy}>
      <div className="oauth-heading"><span className="oauth-heading-icon"><Icon name="database" size={26} /></span><div><p className="eyebrow">{t('setup.eyebrow')}</p><h1>{t('setup.title')}</h1><p className="oauth-intro">{t('setup.description')}</p></div></div>
      {outcome !== 'pending'
        ? <div className="setup-outcome" role="status"><p>{t(outcome === 'applied' ? 'setup.applied' : 'setup.denied')}</p><a className="secondary-button" href="/upstreams">{t('setup.openUpstreams')}</a></div>
        : request === undefined
          ? <p>{error ? t('setup.failed') : t('common.loading')}</p>
          : <>
            <div className="oauth-client">
              <div className="oauth-client-heading"><span className="oauth-client-icon"><Icon name="chip" size={22} /></span><div><small>{t('setup.requestedBy')}</small><strong>{request.source}</strong><span>{t('setup.unverified')}</span></div></div>
              <div className="oauth-client-route"><span>{t('setup.requestedWith')}</span><code>{request.requestedWith}</code></div>
              <div className="oauth-client-route"><span>{t('setup.expiresAt')}</span><code>{formatDate(new Date(request.expiresAt))}</code></div>
            </div>
            <ul className="setup-items">
              {request.items.map((item) => <li className="setup-item" key={item.alias}>
                <div className="setup-item-heading">
                  <span className={`setup-action setup-action-${item.action}`}>{t(`setup.${item.action}` as MessageKey)}</span>
                  <strong>{item.desired.displayName ?? item.alias}</strong>
                  <code>{item.alias}</code>
                </div>
                <dl>
                  {valueRows(item).map((row) => <div key={row.field} style={{ display: 'contents' }}>
                    <dt>{t(`setup.field.${row.field}` as MessageKey)}</dt>
                    <dd>
                      {item.action === 'update' && row.changed && <span className="setup-changed">{t('setup.changed')}</span>}
                      {row.before !== undefined && <>
                        <span className="setup-before-label">{t('setup.before')}</span>
                        <span className="setup-before"><code>{row.before}</code></span>
                      </>}
                      {display(row.field, row.value)}
                    </dd>
                  </div>)}
                  <dt>{t('setup.field.credentials')}</dt><dd>{t(`setup.credentials.${item.credentials}` as MessageKey)}</dd>
                  {item.configFiles?.map((file) => <div key={file.name} style={{ display: 'contents' }}><dt>{t('upstreams.configFiles')}</dt><dd><code>{file.name}</code> · {t(`setup.credentials.${file.status}` as MessageKey)}</dd></div>)}
                </dl>
                <SetupRulesReview item={item} value={Object.hasOwn(draftRules, item.alias) ? draftRules[item.alias]! : item.desired.defaultRules ?? []}
                  busy={busy} catalog={Object.hasOwn(discovery.catalogs, item.alias) ? discovery.catalogs[item.alias] : undefined}
                  discovering={discovery.loadingAliases.includes(item.alias)} discoveryError={discovery.errors[item.alias] === true}
                  discoveryDisabled={busy || discovery.loadingAliases.length > 0 || !discovery.readyAliases.includes(item.alias)}
                  discoveryHint={t(discovery.readyAliases.includes(item.alias) ? 'setup.catalogAuto' : item.desired.transport === 'stdio' && !trustProcesses ? 'setup.catalogNeedsTrust' : 'setup.catalogNeedsCredentials')}
                  onDiscover={() => discovery.retry(item.alias)} onChange={(rules) => {
                    setVerification(undefined);
                    setDraftRules((current) => ({ ...current, [item.alias]: rules }));
                  }} />
                {warnsAboutPrivateNetwork(item) && <p className="oauth-warning"><Icon name="alert" size={18} /><span>{t('setup.privateNetwork')}</span></p>}
                {credentialInputs(item).map((field) => <div key={field}><label className="oauth-field">{field}{item.credentials === 'none' ? ` (${t('setup.optionalCredential')})` : ''}
                  {field.startsWith('file:') && item.desired.transport === 'stdio' ? <textarea rows={5} autoComplete="off" spellCheck={false} disabled={busy}
                    value={enteredValue(entered, credentialInputKey(item.alias, field))} onChange={(event) => {
                      setVerification(undefined); setEntered((previous) => ({ ...previous, [credentialInputKey(item.alias, field)]: event.target.value }));
                    }} /> : <input type="password" autoComplete="off" spellCheck={false} disabled={busy} value={enteredValue(entered, credentialInputKey(item.alias, field))} onChange={(event) => {
                    const value = event.target.value;
                    setVerification(undefined);
                    setEntered((previous) => {
                      const next = { ...previous };
                      Object.defineProperty(next, credentialInputKey(item.alias, field), { value, enumerable: true, writable: true, configurable: true });
                      return next;
                    });
                  }} />}
                  <small>{t(item.desired.transport === 'stdio' ? 'upstreams.configFilesHint' : field.toLowerCase() === 'authorization' ? 'setup.credentialHint' : 'setup.customCredentialHint')}</small>
                </label>{field.startsWith('file:') && item.desired.transport === 'stdio' && <label className="oauth-field">{t('upstreams.uploadConfigFile')}: {field.slice(5)}
                  <input type="file" disabled={busy} onChange={(event) => {
                    const input = event.currentTarget;
                    const file = input.files?.[0];
                    if (file === undefined) return;
                    input.setCustomValidity('');
                    void readConfigurationFile(file).then((content) => {
                      setVerification(undefined); setEntered((previous) => ({ ...previous, [credentialInputKey(item.alias, field)]: content }));
                    }).catch(() => { input.setCustomValidity(t('upstreams.configFileInvalid')); input.reportValidity(); });
                  }} />
                </label>}</div>)}
                {verification?.results.filter((result) => result.alias === item.alias).map((result) => <p key={result.alias} role="status" className={result.status === 'error' ? 'oauth-error' : 'setup-probe-ok'}>
                  {result.status === 'ok' && <Icon name="shield-check" size={18} />}
                  {result.status === 'ok' ? `${t('setup.connectionOk')} · ${result.toolCount} ${t('setup.toolCount')}` : t(`setup.probe.${result.code ?? 'connection_failed'}`)}
                </p>)}
              </li>)}
            </ul>
            {request.items.some((item) => item.action === 'create') && <p className="oauth-warning"><Icon name="info" size={18} /><span>{t('setup.toolsHidden')}</span></p>}
            <section className="setup-verification" aria-label={t('setup.verifyTitle')}>
            <div className="oauth-form-heading"><h2>{t('setup.verifyTitle')}</h2><p>{t('setup.verifyHint')}</p></div>
            {needsProcessTrust && <label className="check-row"><input type="checkbox" checked={trustProcesses} onChange={(event) => { setTrustProcesses(event.target.checked); setVerification(undefined); }} /><span>{t('setup.trustProcesses')}</span></label>}
            <button type="button" className="secondary-button" disabled={busy || discovery.loadingAliases.length > 0 || credentials === undefined || (needsProcessTrust && !trustProcesses)} onClick={() => void verify()}>{t(busy ? 'setup.checking' : 'setup.verify')}</button>
            {verification && <p className="oauth-intro">{t('setup.checkedAt')}: {formatDate(new Date(verification.checkedAt))}{verification.verificationId && !verified ? ` · ${t('setup.verificationExpired')}` : ''}</p>}
            </section>
            {error && <p className="oauth-error" role="alert">{t('setup.failed')}</p>}
            <div className="oauth-actions">
              <button type="button" className="secondary-button" disabled={busy} onClick={() => void deny()}>{t('setup.deny')}</button>
              <button type="button" className="primary" disabled={busy || credentials === undefined || !verified} onClick={() => void approve()}><Icon name="fingerprint" size={18} />{t('setup.approve')}</button>
            </div>
          </>}
    </section>
  </main>;
}
