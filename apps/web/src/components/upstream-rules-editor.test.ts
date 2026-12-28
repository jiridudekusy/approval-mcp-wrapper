import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { UpstreamDefaultRule } from '@approval-mcp/contracts';
import { I18nProvider } from '../i18n/i18n.js';
import { ProfileMatrix, ToolRulesMatrix } from './profile-matrix.js';
import { UpstreamRulesEditor, defaultRuleTools, setDefaultRule } from './upstream-rules-editor.js';
import { SetupRulesReview } from './setup-rules-review.js';
import { defaultRuleChanges } from './setup-approval-model.js';

const rules: UpstreamDefaultRule[] = [
  { outcome: 'require_approval', predicates: [], enabled: true },
  { toolName: 'send', outcome: 'allow', enabled: false, predicates: [{ path: 'recipient', operator: 'equals', value: 'trusted' }] },
];

describe('shared upstream rule matrix', () => {
  it('uses the exact profile component with catalog rows, descriptions, bulk selection and no raw tool-name inputs', () => {
    expect(ProfileMatrix).toBe(ToolRulesMatrix);
    const html = renderToStaticMarkup(createElement(I18nProvider, null, createElement(UpstreamRulesEditor, {
      value: rules, onChange: () => undefined, alias: 'mail', catalog: {
        upstreamId: 'mail', refreshedAt: '', tools: [{ name: 'read', description: 'Read inbox', inputSchema: {} }],
      },
    })));
    for (const text of ['profile-matrix', 'profile-tool-row', 'outcome-segments', 'Read inbox', 'All tools', 'Select all visible tools', 'send', 'Argument conditions', 'Use shared rule']) expect(html).toContain(text);
    expect(html).not.toContain('Rule options');
    expect(html).not.toContain('Enabled');
    expect(html).not.toContain('empty means all');
    expect(html).not.toContain('value="send"');
    expect(html).toContain('trusted');
  });
  it('keeps offline, unknown and disabled rules visible without inventing duplicate rows', () => {
    expect(defaultRuleTools(rules).map((tool) => tool.name)).toEqual(['send']);
    expect(defaultRuleTools(rules, [{ name: 'send', inputSchema: {} }])).toHaveLength(1);
  });
  it('preserves predicates and unrelated defaults on outcome and bulk edits, and explicitly clears overrides', () => {
    expect(setDefaultRule(rules, 'send', 'deny')).toEqual([rules[0], { ...rules[1], outcome: 'deny', enabled: true }]);
    expect(setDefaultRule(rules, undefined, 'allow')[1]).toBe(rules[1]);
    expect(setDefaultRule(rules, 'send', '')).toEqual([rules[0]]);
    expect(setDefaultRule(rules, 'new_tool', 'allow')[2]).toEqual({ toolName: 'new_tool', outcome: 'allow', predicates: [], enabled: true });
    expect(rules[1]?.enabled).toBe(false);
  });
  it('uses the same editable matrix in setup and reviews additions, deletions and disabled/conditional changes', () => {
    const after = setDefaultRule(setDefaultRule(rules, 'send', 'deny'), 'read', 'allow');
    const changes = defaultRuleChanges(rules, after);
    expect(changes.map((change) => change.toolName)).toEqual(['send', 'read']);
    expect(defaultRuleChanges(after, [])).toHaveLength(3);
    const html = renderToStaticMarkup(createElement(I18nProvider, null, createElement(SetupRulesReview, {
      item: { alias: 'mail', action: 'update', changes: ['defaultRules'], previousDefaultRules: rules,
        desired: { url: 'https://mail.example/mcp', allowPrivateNetwork: false }, credentials: 'keep',
        inheritingProfiles: [{ id: 'work', name: 'Work agents' }] },
      value: after, onChange: () => undefined, busy: false,
    })));
    for (const text of ['profile-matrix', 'outcome-segments', 'Currently', 'After approval', 'Work agents', 'trusted', 'Disabled']) expect(html).toContain(text);
    expect(html).not.toContain('outcome-segments disabled');
  });
});
