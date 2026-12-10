import { useI18n } from '../i18n/i18n.js';

export interface ConfigFileDraft {
  name: string; content: string; existing?: boolean; replace?: boolean; remove?: boolean;
  size?: number; updatedAt?: string;
}
export async function readConfigurationFile(file: File): Promise<string> {
  if (file.size > 256 * 1024) throw new Error('Invalid configuration file');
  return new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
}
export function configFilePatch(files: readonly ConfigFileDraft[] = []): Record<string, string | null> | undefined {
  const entries = files.filter((file) => file.existing ? file.remove || file.replace : !file.remove);
  if (new Set(entries.map((file) => file.name)).size !== entries.length) throw new Error('Duplicate configuration file names');
  for (const file of entries) if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(file.name) || ['.', '..'].includes(file.name)) throw new Error('Invalid configuration file name');
  return entries.length === 0 ? undefined : Object.fromEntries(entries.map((file) => [file.name, file.remove ? null : file.content]));
}

export function UpstreamConfigFiles({ files, onChange }: { files: ConfigFileDraft[]; onChange(files: ConfigFileDraft[]): void }) {
  const { t, formatDate } = useI18n();
  const update = (index: number, patch: Partial<ConfigFileDraft>) => onChange(files.map((file, current) => current === index ? { ...file, ...patch } : file));
  return <fieldset className="field-wide metadata-editor">
    <legend>{t('upstreams.configFiles')}</legend>
    <p>{t('upstreams.configFilesHint')}</p>
    {files.map((file, index) => <div className="field" key={index}>
      <label className="field"><span>{t('upstreams.configFileName')}</span>
        <input required={!file.remove} disabled={file.remove} readOnly={file.existing} pattern="[A-Za-z0-9][A-Za-z0-9_.-]{0,63}" maxLength={64}
          placeholder="kubeconfig" value={file.name} onChange={(event) => update(index, { name: event.target.value })} />
      </label>
      {file.existing && <small>{file.size} B{file.updatedAt === undefined ? '' : ` · ${formatDate(file.updatedAt)}`}</small>}
      {file.name !== '' && <code>{`{{file:${file.name}}}`}</code>}
      <label className="field"><span>{t(file.existing ? 'upstreams.replaceConfigFile' : 'upstreams.configFileContent')}</span>
        <textarea rows={4} autoComplete="off" spellCheck={false} disabled={file.remove} value={file.content}
          placeholder={file.existing ? t('upstreams.keepConfigFile') : ''}
          onChange={(event) => update(index, { content: event.target.value, replace: true })} />
      </label>
      <label className="field"><span>{t('upstreams.uploadConfigFile')}</span>
        <input type="file" disabled={file.remove} onChange={(event) => {
          const input = event.currentTarget;
          const selected = input.files?.[0];
          if (selected === undefined) return;
          input.setCustomValidity('');
          void readConfigurationFile(selected)
            .then((content) => update(index, { content, replace: true, ...(file.name === '' ? { name: selected.name } : {}) }))
            .catch(() => { input.setCustomValidity(t('upstreams.configFileInvalid')); input.reportValidity(); });
        }} />
      </label>
      <label className="check-row"><input type="checkbox" checked={file.remove === true}
        onChange={(event) => update(index, { remove: event.target.checked })} /><span>{t('upstreams.removeConfigFile')}</span></label>
    </div>)}
    <button className="secondary-button" type="button" disabled={files.length >= 8} onClick={() => onChange([...files, { name: '', content: '' }])}>{t('upstreams.addConfigFile')}</button>
  </fieldset>;
}
