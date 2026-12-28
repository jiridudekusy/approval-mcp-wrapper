import type {
  ClientTokenId,
  PolicyOutcome,
  Profile,
  ProfileRule,
  ProfileRuleId,
  ProfileUpstream,
  Upstream,
  TokenProfileAssignment,
  UpstreamId,
} from '@approval-mcp/contracts';
import {
  DEFAULT_APPROVAL_TIMEOUT_SECONDS,
  DEFAULT_TOOL_CALL_TIMEOUT_SECONDS,
  resolveProfileUpstreamMode,
} from '@approval-mcp/contracts';

const outcomePriority: Record<PolicyOutcome, number> = {
  allow: 1,
  require_approval: 2,
  deny: 3,
};

export function resolveActiveProfiles(input: {
  clientTokenId: ClientTokenId;
  profiles: readonly Profile[];
  assignments: readonly TokenProfileAssignment[];
}): Profile[] {
  const assignedIds = new Set(
    input.assignments
      .filter((value) => value.clientTokenId === input.clientTokenId)
      .map((value) => value.profileId),
  );
  return input.profiles.filter((profile) =>
    assignedIds.size > 0 ? assignedIds.has(profile.id) : profile.isDefault,
  );
}

export function countEffectiveProfileRules(input: {
  profileId: Profile['id']; rules: readonly ProfileRule[];
  upstreams: readonly Upstream[]; upstreamBindings: readonly ProfileUpstream[];
}): number {
  const bindings = input.upstreamBindings.filter((value) => value.profileId === input.profileId);
  const custom = input.rules.filter((rule) => rule.profileId === input.profileId && rule.enabled &&
    !bindings.some((binding) => binding.upstreamId === rule.upstreamId && binding.mode !== 'custom')).length;
  return custom + input.upstreams.reduce((count, upstream) => {
    const binding = bindings.find((value) => value.upstreamId === upstream.id);
    const hasCustomRules = input.rules.some((rule) => rule.profileId === input.profileId && rule.upstreamId === upstream.id);
    return count + (resolveProfileUpstreamMode(binding?.mode, hasCustomRules) === 'inherit'
      ? (upstream.defaultRules ?? []).filter((rule) => rule.enabled).length : 0);
  }, 0);
}

export function resolveToolCallTimeoutSeconds(input: {
  clientTokenId: ClientTokenId;
  profiles: readonly Profile[];
  assignments: readonly TokenProfileAssignment[];
}): number {
  const timeouts = resolveActiveProfiles(input).map((profile) =>
    Number.isInteger(profile.toolCallTimeoutSeconds) &&
    profile.toolCallTimeoutSeconds > 0
      ? profile.toolCallTimeoutSeconds
      : DEFAULT_TOOL_CALL_TIMEOUT_SECONDS,
  );
  return timeouts.length === 0
    ? DEFAULT_TOOL_CALL_TIMEOUT_SECONDS
    : Math.max(...timeouts);
}

export function resolveApprovalTimeoutSeconds(input: {
  clientTokenId: ClientTokenId;
  profiles: readonly Profile[];
  assignments: readonly TokenProfileAssignment[];
}): number {
  const timeouts = resolveActiveProfiles(input).map((profile) =>
    Number.isInteger(profile.approvalTimeoutSeconds) &&
    profile.approvalTimeoutSeconds > 0
      ? profile.approvalTimeoutSeconds
      : DEFAULT_APPROVAL_TIMEOUT_SECONDS,
  );
  return timeouts.length === 0
    ? DEFAULT_APPROVAL_TIMEOUT_SECONDS
    : Math.max(...timeouts);
}

export function resolveProfileRules(input: {
  clientTokenId: ClientTokenId;
  upstreamId: UpstreamId;
  toolName: string;
  profiles: readonly Profile[];
  rules: readonly ProfileRule[];
  assignments: readonly TokenProfileAssignment[];
  upstreams?: readonly Upstream[];
  upstreamBindings?: readonly ProfileUpstream[];
}): { outcome: PolicyOutcome | 'unconfigured'; rules: ProfileRule[] } {
  const activeProfileIds = new Set(resolveActiveProfiles(input).map((profile) => profile.id));
  const selected: ProfileRule[] = [];
  for (const profileId of activeProfileIds) {
    const binding = input.upstreamBindings?.find((value) => value.profileId === profileId && value.upstreamId === input.upstreamId);
    const mode = resolveProfileUpstreamMode(binding?.mode,
      input.rules.some((rule) => rule.profileId === profileId && rule.upstreamId === input.upstreamId));
    if (mode === 'disabled') continue;
    const upstream = input.upstreams?.find((value) => value.id === input.upstreamId);
    const source: readonly ProfileRule[] = mode === 'inherit'
      ? (upstream?.defaultRules ?? []).map((rule, index) => ({
          ...rule, id: `upstream-default:${profileId}:${input.upstreamId}:${index}` as ProfileRuleId,
          profileId, upstreamId: input.upstreamId, schemaVersion: 1,
          createdAt: upstream!.createdAt, updatedAt: upstream!.updatedAt, version: upstream!.version,
        }))
      : input.rules;
    const candidates = source.filter(
      (rule) =>
        rule.enabled &&
        rule.profileId === profileId &&
        rule.upstreamId === input.upstreamId,
    );
    const toolRules = candidates.filter(
      (rule) => rule.toolName === input.toolName,
    );
    selected.push(
      ...(toolRules.length > 0
        ? toolRules
        : candidates.filter((rule) => rule.toolName === undefined)),
    );
  }
  if (selected.length === 0) {
    return { outcome: 'unconfigured', rules: [] };
  }
  return {
    outcome: selected.reduce<PolicyOutcome>(
      (current, rule) =>
        outcomePriority[rule.outcome] > outcomePriority[current]
          ? rule.outcome
          : current,
      'allow',
    ),
    rules: selected,
  };
}
