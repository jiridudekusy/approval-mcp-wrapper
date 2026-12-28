import { describe, expect, it } from 'vitest';

import { readySetupConnections } from './use-setup-catalogs.js';
import type { SetupRequestView } from './setup-approval-model.js';

const request: SetupRequestView = { id: 'review', source: 'workspace', requestedWith: 'test', createdAt: '', expiresAt: '', planDigest: 'digest', items: [
  { alias: 'public', action: 'create', changes: ['url'], desired: { url: 'https://public.example/mcp', allowPrivateNetwork: false }, credentials: 'none' },
  { alias: 'private', action: 'create', changes: ['url'], desired: { url: 'https://private.example/mcp', allowPrivateNetwork: false }, credentials: 'required' },
  { alias: 'local', action: 'unchanged', changes: [], desired: { url: '', allowPrivateNetwork: false, transport: 'stdio', stdio: { command: 'node', args: [] } }, credentials: 'keep' },
] };

describe('setup catalog readiness', () => {
  it('discovers ready HTTP connections independently of missing secrets and stdio consent', () => {
    expect(readySetupConnections(request, {}, false).map((item) => item.alias)).toEqual(['public']);
    expect(readySetupConnections(request, { private: 'entered' }, false).map((item) => item.alias)).toEqual(['public', 'private']);
    expect(readySetupConnections(request, {}, true).map((item) => item.alias)).toEqual(['public', 'local']);
    expect(readySetupConnections(undefined, {}, true)).toEqual([]);
  });
  it('invalidates catalogs when credentials or connection change but not on rule edits', () => {
    const first = readySetupConnections(request, { private: 'first' }, false);
    const second = readySetupConnections(request, { private: 'second' }, false);
    expect(first[0]?.key).toBe(second[0]?.key);
    expect(first[1]?.key).not.toBe(second[1]?.key);
    const policyEdit: SetupRequestView = { ...request, planDigest: 'new-digest', items: request.items.map((item) => ({ ...item,
      desired: { ...item.desired, defaultRules: [{ outcome: 'deny', enabled: true, predicates: [] }] },
    })) };
    expect(readySetupConnections(policyEdit, { private: 'first' }, false).map((item) => item.key)).toEqual(first.map((item) => item.key));
  });
});
