import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { UpstreamRegistry } from '@approval-mcp/upstream';
import type { AdminId, ClientTokenId, Policy, PolicyId, Upstream, UpstreamId } from '@approval-mcp/contracts';
import { PolicyCallCoordinator } from './call-coordinator.js';
import { ApprovalOrchestrator, InMemoryApprovalRepository } from './approval-orchestrator.js';

describe('stdio approval boundary', () => {
  it('does not send a tool call to the process before approval, and journals the result once', async () => {
    const now = new Date().toISOString();
    const upstreamId = 'stdio-approval' as UpstreamId;
    const tokenId = 'stdio-client' as ClientTokenId;
    const upstream: Upstream = {
      id: upstreamId, alias: 'local', url: '', transport: 'stdio',
      stdio: { command: process.execPath, args: [fileURLToPath(new URL('../../upstream/test-fixtures/stdio-server.mjs', import.meta.url)), 'modern'] },
      allowPrivateNetwork: false, schemaVersion: 1, version: 1, createdAt: now, updatedAt: now,
    };
    const registry = new UpstreamRegistry({ upstreams: [upstream] });
    const repository = new InMemoryApprovalRepository();
    const approvals = new ApprovalOrchestrator(repository);
    const policy: Policy = { id: 'stdio-policy' as PolicyId, clientTokenId: tokenId, upstreamId,
      toolName: 'echo', outcome: 'require_approval', predicates: [], enabled: true,
      schemaVersion: 1, version: 1, createdAt: now, updatedAt: now };
    const events: string[] = [];
    const call = vi.spyOn(registry, 'call');
    const coordinator = new PolicyCallCoordinator({ policies: () => [policy], grants: () => [], approvals,
      upstream: registry, journal: { append: async (event) => { events.push(event.type); } } });
    try {
      await registry.refresh(upstreamId);
      const result = coordinator.call({ clientTokenId: tokenId, upstreamId, toolName: 'echo', arguments: { message: 'after approval only' } }, new AbortController().signal);
      await vi.waitFor(async () => expect(await repository.list()).toHaveLength(1));
      expect(call).not.toHaveBeenCalled();
      const pending = (await repository.list())[0]!;
      await approvals.decide(pending.approval.id, { action: 'allow_once' }, 'admin' as AdminId, pending.request.requestHash);
      expect(await result).toMatchObject({ content: [{ type: 'text' }] });
      expect(call).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['call.received', 'policy.decided', 'approval.requested', 'approval.decided', 'upstream.started', 'call.completed']);
    } finally { await registry.close(); }
  });
});
