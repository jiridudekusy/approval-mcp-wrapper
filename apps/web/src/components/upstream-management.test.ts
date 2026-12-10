import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { I18nProvider } from '../i18n/i18n.js';
import { stdioPayload } from './upstream-stdio-fields.js';
import {
  UpstreamDeleteConfirmation,
  UpstreamEditForm,
} from './upstream-management.js';

describe('upstream management UI', () => {
  it('renders stdio configuration with blank write-only environment and no HTTP fields', () => {
    const html = renderToStaticMarkup(createElement(I18nProvider, null, createElement(UpstreamEditForm, {
      upstream: { id: 'local', alias: 'local', transport: 'stdio', url: '',
        stdio: { command: 'node', args: ['/opt/mcp/server.mjs'], cwd: '/opt/mcp' },
        allowPrivateNetwork: false, credentialsConfigured: true, version: 1 },
      plugins: [], csrfToken: 'csrf', onSaved: () => undefined, onCancel: () => undefined,
    })));
    expect(html).toContain('value="node"');
    expect(html).toContain('/opt/mcp/server.mjs');
    expect(html).toContain('not a process sandbox');
    expect(html).toContain('Replace environment variables');
    expect(html).not.toContain('type="url"');
    expect(html).not.toContain('Authorization header');
    expect(html).not.toContain('private network addresses');
  });

  it('parses exact stdio arguments, preserves blank environment and rejects invalid JSON shapes', () => {
    const draft = { command: 'node', args: '["argument with spaces", "$(no shell)"]', cwd: '', env: '' };
    expect(stdioPayload(draft)).toEqual({ transport: 'stdio', stdio: { command: 'node', args: ['argument with spaces', '$(no shell)'] } });
    expect(stdioPayload({ ...draft, env: '{"TOKEN":"secret"}' }).credentials).toEqual({ env: { TOKEN: 'secret' } });
    expect(stdioPayload({ ...draft, env: '{}' }).credentials).toEqual({ env: {} });
    for (const env of ['[]', 'null', '{"TOKEN":123}', '{']) expect(() => stdioPayload({ ...draft, env })).toThrow();
    for (const args of ['{}', 'null', '[1]', '[']) expect(() => stdioPayload({ ...draft, args })).toThrow();
  });
  it('renders editable non-secret fields without credential material', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UpstreamEditForm, {
          upstream: {
            id: 'upstream-1',
            alias: 'signal',
            displayName: 'Work messages',
            description: 'Primary work account',
            metadata: { account: 'work' },
            url: 'https://signal.example/mcp',
            allowPrivateNetwork: true,
            credentialsConfigured: true,
            version: 3,
            pluginId: 'minutes',
            pluginVersion: '1.0.0',
          },
          plugins: [],
          csrfToken: 'csrf',
          onSaved: () => undefined,
          onCancel: () => undefined,
        }),
      ),
    );

    expect(html).toContain('value="signal"');
    expect(html).toContain('value="Work messages"');
    expect(html).toContain('Primary work account');
    expect(html).toContain('value="account"');
    expect(html).toContain('value="work"');
    expect(html).toContain('value="https://signal.example/mcp"');
    expect(html).not.toContain('Bearer');
    expect(html).toContain('type="password"');
    expect(html).toContain('value="minutes@1.0.0"');
    expect(html).toContain('minutes · 1.0.0 (Disabled)');
  });

  it('shows cascade impact before removal', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(UpstreamDeleteConfirmation, {
          alias: 'signal',
          impact: { policies: 2, profileRules: 4, grants: 3 },
          busy: false,
          error: false,
          onConfirm: () => undefined,
          onCancel: () => undefined,
        }),
      ),
    );

    expect(html).toContain('signal');
    expect(html).toContain('2');
    expect(html).toContain('3');
    expect(html).toContain('4');
  });
});
