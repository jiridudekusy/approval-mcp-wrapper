import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { I18nProvider } from '../i18n/i18n.js';
import { ProfileMatrix, profileToolOutcome, profileUpstreamMode, updateVisibleSelection } from './profile-matrix.js';

describe('profile tool matrix', () => {
  it('distinguishes live defaults, independent customizations, and unused connections', () => {
    const upstream = { id: 'mail', defaultRules: [{ outcome: 'require_approval' as const, predicates: [], enabled: true }] };
    const rules = [{ id: 'custom', profileId: 'p', upstreamId: 'mail', outcome: 'allow' as const }];
    expect(profileUpstreamMode('mail', [], {})).toBe('inherit');
    expect(profileUpstreamMode('mail', rules, {})).toBe('custom');
    expect(profileUpstreamMode('mail', rules.map((rule) => ({ ...rule, enabled: false })), {})).toBe('custom');
    expect(profileUpstreamMode('mail', [], { mail: 'custom' })).toBe('custom');
    expect(profileUpstreamMode('mail', rules, { mail: 'disabled' })).toBe('disabled');
    expect(profileUpstreamMode('approval-mcp-self', [], {})).toBe('custom');
    expect(profileToolOutcome(upstream, rules, 'inherit', 'read')).toBe('require_approval');
    expect(profileToolOutcome(upstream, rules, 'custom', 'read')).toBe('allow');
    expect(profileToolOutcome(upstream, rules, 'disabled', 'read')).toBeUndefined();
  });
  it('removes only tools visible under the active filter', () => {
    expect([...updateVisibleSelection(new Set(['visible', 'hidden']), ['visible'], false)]).toEqual(['hidden']);
  });
  it('groups tools by MCP server and exposes server, tool, and bulk controls', () => {
    const html = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ProfileMatrix, {
          upstreams: [{ id: 'signal', alias: 'signal_work', displayName: 'Work messages' }],
          catalogs: {
            signal: {
              upstreamId: 'signal',
              refreshedAt: '2026-07-30T00:00:00.000Z',
              tools: [
                { name: 'get_messages', inputSchema: {} },
                { name: 'send_message', inputSchema: {} },
              ],
            },
          },
          rules: [
            {
              id: 'server-rule',
              profileId: 'profile-1',
              upstreamId: 'signal',
              outcome: 'allow',
            },
            {
              id: 'tool-rule',
              profileId: 'profile-1',
              upstreamId: 'signal',
              toolName: 'send_message',
              outcome: 'require_approval',
            },
          ],
          busy: false,
          refreshingCatalogs: false,
          onRefreshCatalogs: () => undefined,
          onSetRule: () => undefined,
          onSetRules: async () => undefined,
          onRemoveRule: () => undefined,
        }),
      ),
    );

    expect(html).toContain('Work messages');
    expect(html).toContain('signal_work');
    expect(html).toContain('All tools');
    expect(html).toContain('Discover tools');
    expect(html).toContain('get_messages');
    expect(html).toContain('send_message');
    expect(html).toContain('Select all visible tools');
    expect(html).toContain('Require approval');
    expect(html).toContain('via server rule');
    expect(html).toContain('OVERRIDE');
    expect(html).toContain('aria-pressed="true"');
  });
});
