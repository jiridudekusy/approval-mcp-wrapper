import { randomUUID } from 'node:crypto';

import type { JsonValue, ProfileId, UpstreamId, ProfileRule, ProfileUpstream, ProfileUpstreamMode, Upstream } from '@approval-mcp/contracts';
import type { ConfigStateStore, StateOperation } from '@approval-mcp/state-store';
import type { FastifyInstance } from 'fastify';

import type { SessionService } from '../session-store.js';
import { SELF_UPSTREAM_ID } from '../self-mcp-tools.js';
import { authorizeAdmin } from './authorization.js';

export async function registerProfileUpstreamRoutes(app: FastifyInstance, options: {
  sessions: SessionService; state: ConfigStateStore; onVisibilityChanged?(): void;
}): Promise<void> {
  app.put('/api/admin/profiles/:id/upstreams/:upstreamId', async (request, reply) => {
    if (!await authorizeAdmin(request, reply, options.sessions, true)) return;
    const { id, upstreamId } = request.params as { id: string; upstreamId: string };
    const body = (request.body ?? {}) as { mode?: unknown; version?: unknown };
    if (!['inherit', 'custom', 'disabled'].includes(String(body.mode)) ||
      !Number.isInteger(body.version) || Number(body.version) < 0 ||
      upstreamId === SELF_UPSTREAM_ID) {
      return reply.code(400).send({ error: { code: 'input.invalid', message: 'Invalid upstream rule mode', requestId: request.id } });
    }
    const now = new Date().toISOString();
    const result = await options.state.transact<{ kind: 'missing' } | { kind: 'conflict' } | { kind: 'saved'; binding: ProfileUpstream }>((state) => {
      if (!Object.hasOwn(state.profiles, id) || (upstreamId !== SELF_UPSTREAM_ID && !Object.hasOwn(state.upstreams, upstreamId)))
        return { result: { kind: 'missing' } };
      const current = (Object.values(state.profileUpstreams) as unknown as ProfileUpstream[])
        .find((value) => value.profileId === id && value.upstreamId === upstreamId);
      if ((current?.version ?? 0) !== body.version) return { result: { kind: 'conflict' } };
      const binding: ProfileUpstream = {
        id: current?.id ?? randomUUID(), profileId: id as ProfileId, upstreamId: upstreamId as UpstreamId,
        mode: body.mode as ProfileUpstreamMode, schemaVersion: 1,
        createdAt: current?.createdAt ?? now, updatedAt: now, version: (current?.version ?? 0) + 1,
      };
      const operations: StateOperation[] = [];
      // Start customization with a snapshot, but keep any previous custom rules
      // when switching back from inheritance or disabling a connection.
      const hasCustomRules = Object.values(state.profileRules).some((value) => {
        const rule = value as unknown as ProfileRule;
        return rule.profileId === id && rule.upstreamId === upstreamId;
      });
      binding.customRulesInitialized = current?.customRulesInitialized === true || hasCustomRules || binding.mode === 'custom';
      if (binding.mode === 'custom' && !hasCustomRules && current?.customRulesInitialized !== true && current?.mode !== 'custom') {
        const upstream = state.upstreams[upstreamId] as unknown as Upstream | undefined;
        for (const rule of upstream?.defaultRules ?? []) {
          const ruleId = randomUUID();
          operations.push({ type: 'record.upserted', collection: 'profileRules', id: ruleId,
            value: { ...rule, id: ruleId, profileId: id, upstreamId, schemaVersion: 1,
              createdAt: now, updatedAt: now, version: 1 } as unknown as JsonValue });
        }
      }
      operations.push({ type: 'record.upserted', collection: 'profileUpstreams', id: binding.id, value: binding as unknown as JsonValue });
      return { result: { kind: 'saved', binding }, event: { type: 'records.batch', operations } };
    });
    if (result.kind === 'missing') return reply.code(404).send({ error: { code: 'profile.target_not_found', message: 'Profile or upstream not found', requestId: request.id } });
    if (result.kind === 'conflict') return reply.code(409).send({ error: { code: 'state.version_conflict', message: 'The upstream rule mode has changed', requestId: request.id } });
    options.onVisibilityChanged?.();
    return result.binding;
  });
}
