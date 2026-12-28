import type { ClientTokenId, Profile, ProfileRule, ProfileUpstream, TokenProfileAssignment, Upstream, UpstreamId } from '@approval-mcp/contracts';
import { describe, expect, it } from 'vitest';
import { countEffectiveProfileRules, resolveProfileRules } from './profiles.js';

const versioned = { schemaVersion: 1, version: 1, createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z' };
const upstreamId = 'mail' as UpstreamId;
const inherited = { ...versioned, id: 'binding', profileId: 'default', upstreamId, mode: 'inherit' } as ProfileUpstream;
const upstream = { ...versioned, id: upstreamId, alias: 'mail', url: 'https://example.test/mcp', allowPrivateNetwork: false,
  defaultRules: [{ outcome: 'require_approval', predicates: [], enabled: true },
    { toolName: 'read', outcome: 'allow', predicates: [{ path: 'args.folder', operator: 'equals', value: 'work' }], enabled: true }] } as Upstream;
const profile = { ...versioned, id: 'default', name: 'Default', isDefault: true, approvalTimeoutSeconds: 60, toolCallTimeoutSeconds: 60 } as Profile;
const base = { clientTokenId: 'agent' as ClientTokenId, upstreamId, toolName: 'read', profiles: [profile],
  rules: [] as ProfileRule[], assignments: [] as TokenProfileAssignment[], upstreams: [upstream] };

describe('upstream default rules', () => {
  it('inherits by default and fails closed for explicit disabling, missing defaults or upstream', () => {
    expect(resolveProfileRules(base).outcome).toBe('allow');
    expect(resolveProfileRules({ ...base, upstreamBindings: [inherited] }).outcome).toBe('allow');
    expect(resolveProfileRules({ ...base, upstreamBindings: [{ ...inherited, mode: 'disabled' }] }).outcome).toBe('unconfigured');
    expect(resolveProfileRules({ ...base, upstreamBindings: [inherited], upstreams: [] }).outcome).toBe('unconfigured');
    expect(resolveProfileRules({ ...base, upstreamBindings: [inherited], upstreams: [{ ...upstream, defaultRules: [] }] }).outcome).toBe('unconfigured');
    expect(resolveProfileRules({ ...base, upstreams: [] }).outcome).toBe('unconfigured');
    expect(resolveProfileRules({ ...base, upstreams: [{ ...upstream, defaultRules: [] }] }).outcome).toBe('unconfigured');
    expect(resolveProfileRules({ ...base, upstreamBindings: [{ ...inherited, mode: 'custom' }] }).outcome).toBe('unconfigured');
  });
  it('uses tool overrides and preserves argument conditions', () => {
    const result = resolveProfileRules({ ...base, upstreamBindings: [inherited] });
    expect(result.rules[0]?.predicates).toEqual(upstream.defaultRules![1]!.predicates);
    expect(resolveProfileRules({ ...base, toolName: 'send', upstreamBindings: [inherited] }).outcome).toBe('require_approval');
  });
  it('follows changes live without altering legacy or custom rules', () => {
    const rules = [{ ...versioned, id: 'legacy', profileId: profile.id, upstreamId, outcome: 'deny', predicates: [], enabled: true }] as ProfileRule[];
    expect(resolveProfileRules({ ...base, rules }).outcome).toBe('deny');
    expect(resolveProfileRules({ ...base, rules, upstreamBindings: [inherited] }).outcome).toBe('allow');
    expect(resolveProfileRules({ ...base, rules, upstreamBindings: [{ ...inherited, mode: 'custom' }] }).rules[0]?.id).toBe('legacy');
    const changed = { ...upstream, defaultRules: [{ outcome: 'deny' as const, predicates: [], enabled: true }] };
    expect(resolveProfileRules({ ...base, rules, upstreamBindings: [inherited], upstreams: [changed] }).outcome).toBe('deny');
    expect(resolveProfileRules({ ...base, upstreams: [changed] }).outcome).toBe('deny');
    expect(resolveProfileRules({ ...base, rules: rules.map((rule) => ({ ...rule, enabled: false })) }).outcome).toBe('unconfigured');
  });
  it('counts implicit inheritance without double-counting custom or disabled rules', () => {
    const counts = { profileId: profile.id, upstreams: [upstream], rules: [] as ProfileRule[], upstreamBindings: [] as ProfileUpstream[] };
    expect(countEffectiveProfileRules(counts)).toBe(2);
    expect(countEffectiveProfileRules({ ...counts, upstreamBindings: [inherited] })).toBe(2);
    expect(countEffectiveProfileRules({ ...counts, upstreamBindings: [{ ...inherited, mode: 'disabled' }] })).toBe(0);
    expect(countEffectiveProfileRules({ ...counts, upstreamBindings: [{ ...inherited, mode: 'custom' }] })).toBe(0);
    const rules = [{ ...versioned, id: 'legacy', profileId: profile.id, upstreamId, outcome: 'deny', predicates: [], enabled: true }] as ProfileRule[];
    expect(countEffectiveProfileRules({ ...counts, rules })).toBe(1);
    expect(countEffectiveProfileRules({ ...counts, rules: rules.map((rule) => ({ ...rule, enabled: false })) })).toBe(0);
    expect(countEffectiveProfileRules({ ...counts, rules, upstreamBindings: [inherited] })).toBe(2);
  });
  it('keeps unspecified and disabled defaults hidden, with conservative multi-profile precedence', () => {
    const custom = { ...profile, id: 'custom' } as Profile;
    const assignments = [profile, custom].map((item) => ({ ...versioned, id: `assigned-${item.id}`, clientTokenId: base.clientTokenId, profileId: item.id })) as TokenProfileAssignment[];
    const rules = [{ ...versioned, id: 'custom-rule', profileId: custom.id, upstreamId, outcome: 'deny', predicates: [], enabled: true }] as ProfileRule[];
    expect(resolveProfileRules({ ...base, profiles: [profile, custom], assignments, rules, upstreamBindings: [inherited] }).outcome).toBe('deny');
    const limited = { ...upstream, defaultRules: [{ toolName: 'read', outcome: 'allow' as const, predicates: [], enabled: false }] };
    expect(resolveProfileRules({ ...base, upstreams: [limited], upstreamBindings: [inherited] }).outcome).toBe('unconfigured');
    expect(resolveProfileRules({ ...base, toolName: 'unlisted', upstreams: [limited], upstreamBindings: [inherited] }).outcome).toBe('unconfigured');
  });
});
