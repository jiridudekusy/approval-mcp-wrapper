import { useI18n } from '../i18n/i18n.js';
import { configFilePatch, UpstreamConfigFiles, type ConfigFileDraft } from './upstream-config-files.js';

export interface StdioDraft { command: string; args: string; cwd: string; env: string; files?: ConfigFileDraft[] }
export function stdioPayload(draft: StdioDraft) {
  const args: unknown = JSON.parse(draft.args.trim() || '[]');
  if (!Array.isArray(args) || args.some((value) => typeof value !== 'string')) throw new Error('Invalid arguments');
  const env: unknown = draft.env.trim() === '' ? undefined : JSON.parse(draft.env);
  if (env !== undefined && (env === null || typeof env !== 'object' || Array.isArray(env) ||
    Object.values(env).some((value) => typeof value !== 'string'))) throw new Error('Invalid environment');
  const files = configFilePatch(draft.files);
  return {
    transport: 'stdio' as const,
    stdio: { command: draft.command, args: args as string[], ...(draft.cwd.trim() === '' ? {} : { cwd: draft.cwd.trim() }) },
    ...(env === undefined && files === undefined ? {} : { credentials: {
      ...(env === undefined ? {} : { env: env as Record<string, string> }), ...(files === undefined ? {} : { files }),
    } }),
  };
}

export function UpstreamStdioFields({ value, onChange, disabledSecrets = false, replacing = false }: {
  value: StdioDraft; onChange(value: StdioDraft): void; disabledSecrets?: boolean; replacing?: boolean;
}) {
  const { t } = useI18n();
  return <>
    <p className="warning field-wide" role="note">{t('upstreams.stdioWarning')}</p>
    <label className="field field-wide">
      <span>{t('upstreams.command')}</span>
      <input required maxLength={4096} placeholder="node" value={value.command} onChange={(event) => onChange({ ...value, command: event.target.value })} />
    </label>
    <label className="field field-wide">
      <span>{t('upstreams.arguments')}</span>
      <textarea rows={3} spellCheck={false} placeholder={'["/opt/mcp/server.mjs"]'} value={value.args} onChange={(event) => onChange({ ...value, args: event.target.value })} />
      <small>{t('upstreams.argumentsHint')}</small>
    </label>
    <label className="field field-wide">
      <span>{t('upstreams.cwd')}</span>
      <input placeholder="/opt/mcp" value={value.cwd} onChange={(event) => onChange({ ...value, cwd: event.target.value })} />
    </label>
    <label className="field field-wide">
      <span>{t(replacing ? 'upstreams.replaceEnvironment' : 'upstreams.environment')}</span>
      <textarea rows={3} autoComplete="off" spellCheck={false} disabled={disabledSecrets} placeholder={'{"API_TOKEN":"…"}'} value={value.env} onChange={(event) => onChange({ ...value, env: event.target.value })} />
      <small>{t('upstreams.environmentHint')}</small>
    </label>
    <UpstreamConfigFiles files={value.files ?? []} onChange={(files) => onChange({ ...value, files })} />
  </>;
}
