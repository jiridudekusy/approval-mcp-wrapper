import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ClientTokenId } from '@approval-mcp/contracts';
import {
  createConfigStateStore,
  createNodeFileOperations,
  createEmptyConfigState,
  StorageCipher,
} from '@approval-mcp/state-store';
import { McpTaskService } from './mcp-tasks.js';
import {
  ApprovalOrchestrator,
  InMemoryApprovalRepository,
} from './approval-orchestrator.js';
import { PolicyCallCoordinator } from './call-coordinator.js';
import type {
  AdminId,
  UpstreamId,
  Policy,
  PolicyId,
} from '@approval-mcp/contracts';

const alice = 'alice' as ClientTokenId;
const bob = 'bob' as ClientTokenId;
const approvalPolicy: Policy = {
  id: 'approval-policy' as PolicyId,
  clientTokenId: alice,
  upstreamId: 'mail' as UpstreamId,
  toolName: 'send',
  outcome: 'require_approval',
  predicates: [],
  enabled: true,
  schemaVersion: 1,
  version: 1,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};
async function fixture(
  run: (
    tasks: McpTaskService,
    state: Awaited<ReturnType<typeof createConfigStateStore>>,
    directory: string,
  ) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), 'approval-mcp-tasks-'));
  const state = await createConfigStateStore(directory);
  const tasks = await McpTaskService.create(state);
  try {
    await run(tasks, state, directory);
  } finally {
    await tasks.close();
    await state.close();
    await rm(directory, { recursive: true, force: true });
  }
}
async function until(test: () => boolean) {
  await expect.poll(test, { timeout: 3_000, interval: 5 }).toBe(true);
}

describe('durable MCP tasks', () => {
  it('stores before returning, isolates owners, and persists the completed result', async () =>
    fixture(async (tasks, state, directory) => {
      let finish!: (value: unknown) => void;
      const created = await tasks.start(
        alice,
        'mail__send',
        async () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      expect(created).toMatchObject({ resultType: 'task', status: 'working' });
      expect(state.read((s) => s.mcpTasks[created.taskId])).toBeDefined();
      expect(() => tasks.get(bob, created.taskId)).toThrow('Task not found');
      await expect(tasks.cancel(bob, created.taskId)).rejects.toThrow(
        'Task not found',
      );
      await expect(tasks.update(bob, created.taskId, {})).rejects.toThrow(
        'Task not found',
      );
      finish({ content: [{ type: 'text', text: 'sent' }] });
      await until(
        () => tasks.get(alice, created.taskId).status === 'completed',
      );
      await tasks.close();
      await state.close();
      const restored = await createConfigStateStore(directory);
      const resumed = await McpTaskService.create(restored);
      expect(resumed.get(alice, created.taskId)).toMatchObject({
        result: { content: [{ text: 'sent' }] },
      });
      await resumed.close();
      await restored.close();
    }));

  it('interrupts active tasks on restart without repeating execution', async () =>
    fixture(async (_tasks, state) => {
      const timestamp = new Date().toISOString();
      const taskId = 'c5f8bb48-1754-4a14-9fc9-d6f282eb5372';
      await state.mutate({
        type: 'record.upserted',
        collection: 'mcpTasks',
        id: taskId,
        value: {
          taskId,
          owner: alice,
          toolName: 'send',
          status: 'working',
          createdAt: timestamp,
          lastUpdatedAt: timestamp,
          ttlMs: 60_000,
          pollIntervalMs: 1_000,
        },
      });
      const restored = await McpTaskService.create(state);
      expect(restored.get(alice, taskId)).toMatchObject({
        status: 'failed',
        error: { message: expect.stringContaining('not replayed') },
      });
      await restored.close();
    }));

  it('supports partial input responses, ignores unknown keys and rejects undeclared input', async () =>
    fixture(async (tasks) => {
      const created = await tasks.start(
        alice,
        'form',
        async (signal, input) => ({
          content: [],
          structuredContent: await input.request(
            {
              first: { method: 'elicitation/create', params: { mode: 'form' } },
              second: {
                method: 'elicitation/create',
                params: { mode: 'form' },
              },
            },
            signal,
          ),
        }),
        { elicitation: { form: {} } },
      );
      await until(
        () => tasks.get(alice, created.taskId).status === 'input_required',
      );
      await tasks.update(alice, created.taskId, {
        forged: 'ignore',
        first: { action: 'accept' },
      });
      expect(tasks.get(alice, created.taskId).inputRequests).toEqual({
        second: expect.anything(),
      });
      await tasks.update(alice, created.taskId, {
        first: 'duplicate',
        second: { action: 'decline' },
      });
      await until(
        () => tasks.get(alice, created.taskId).status === 'completed',
      );
      expect(tasks.get(alice, created.taskId).result).toMatchObject({
        structuredContent: {
          first: { action: 'accept' },
          second: { action: 'decline' },
        },
      });
      const invalid = await tasks.start(alice, 'form', async (signal, input) =>
        input.request(
          {
            injected: { method: 'sampling/createMessage', params: {} },
          },
          signal,
        ),
      );
      await until(() => tasks.get(alice, invalid.taskId).status === 'failed');
    }));

  it('cancels waiting work but does not mislabel a completed side effect', async () =>
    fixture(async (tasks) => {
      const created = await tasks.start(
        alice,
        'wait',
        async (signal) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            });
          }),
      );
      await tasks.cancel(alice, created.taskId);
      await until(
        () => tasks.get(alice, created.taskId).status === 'cancelled',
      );
      const fast = await tasks.start(alice, 'fast', async () => ({
        content: [],
      }));
      await until(() => tasks.get(alice, fast.taskId).status === 'completed');
      await tasks.cancel(alice, fast.taskId);
      expect(tasks.get(alice, fast.taskId).status).toBe('completed');
    }));

  it('enforces expiry and bounded active tasks', async () =>
    fixture(async (_tasks, state) => {
      let now = new Date();
      const tasks = await McpTaskService.create(state, () => now);
      const created = await tasks.start(alice, 'fast', async () => ({
        content: [],
      }));
      await until(
        () => tasks.get(alice, created.taskId).status === 'completed',
      );
      now = new Date(now.getTime() + created.ttlMs);
      expect(() => tasks.get(alice, created.taskId)).toThrow('Task not found');
      for (let i = 0; i < 32; i += 1)
        await tasks.start(
          alice,
          'wait',
          async (signal) =>
            new Promise((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), {
                once: true,
              });
            }),
        );
      await expect(
        tasks.start(alice, 'overflow', async () => 'no'),
      ).rejects.toThrow('capacity');
      await tasks.close();
    }));

  it('encrypts task results using the existing storage codec', async () => {
    const directory = await mkdtemp(
      join(tmpdir(), 'approval-mcp-encrypted-tasks-'),
    );
    const cipher = new StorageCipher(Buffer.alloc(32, 7), 'test-vault');
    const files = createNodeFileOperations(cipher);
    const state = await createConfigStateStore(directory, files);
    const tasks = await McpTaskService.create(state);
    try {
      const task = await tasks.start(alice, 'mail', async () => ({
        content: [{ type: 'text', text: 'private-mail-content' }],
      }));
      await until(() => tasks.get(alice, task.taskId).status === 'completed');
      await state.snapshot();
      const disk = await readFile(
        join(directory, 'state.snapshot.json'),
        'utf8',
      );
      expect(disk).toContain('amcp-sealed-v1:');
      expect(disk).not.toContain('private-mail-content');
      const restored = await createConfigStateStore(directory, files);
      const resumed = await McpTaskService.create(restored);
      expect(resumed.get(alice, task.taskId)).toMatchObject({
        result: { content: [{ text: 'private-mail-content' }] },
      });
      await resumed.close();
      await restored.close();
    } finally {
      await tasks.close();
      await state.close();
      cipher.destroy();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('loads a legacy snapshot without a task collection', async () => {
    const directory = await mkdtemp(
      join(tmpdir(), 'approval-mcp-task-migration-'),
    );
    const { mcpTasks: _unused, ...oldState } = createEmptyConfigState();
    const payload = { schemaVersion: 1, sequence: 0, state: oldState };
    const files = createNodeFileOperations();
    await files.writeAtomic(
      join(directory, 'state.snapshot.json'),
      JSON.stringify({
        ...payload,
        checksum: createHash('sha256')
          .update(JSON.stringify(payload))
          .digest('hex'),
      }) + '\n',
    );
    const state = await createConfigStateStore(directory);
    const tasks = await McpTaskService.create(state);
    try {
      expect(state.read((s) => s.mcpTasks)).toEqual({});
      const task = await tasks.start(alice, 'test', async () => ({
        content: [],
      }));
      await until(() => tasks.get(alice, task.taskId).status === 'completed');
    } finally {
      await tasks.close();
      await state.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('still requires a real human decision; task input cannot approve a tool call', async () =>
    fixture(async (tasks) => {
      const repository = new InMemoryApprovalRepository();
      const approvals = new ApprovalOrchestrator(repository);
      let executions = 0;
      const coordinator = new PolicyCallCoordinator({
        policies: () => [approvalPolicy],
        grants: () => [],
        approvals,
        upstream: {
          call: async () => {
            executions += 1;
            return { content: [{ type: 'text', text: 'sent' }] };
          },
        },
        journal: { append: async () => {} },
      });
      const task = await tasks.start(alice, 'mail__send', (signal, taskInput) =>
        coordinator.call(
          {
            clientTokenId: alice,
            upstreamId: 'mail' as UpstreamId,
            toolName: 'send',
            arguments: {},
            taskInput,
          },
          signal,
        ),
      );
      await expect.poll(async () => (await repository.list()).length).toBe(1);
      const pending = (await repository.list())[0]!;
      await tasks.update(alice, task.taskId, { approval: { approved: true } });
      expect(executions).toBe(0);
      expect(tasks.get(alice, task.taskId).status).toBe('working');
      await approvals.decide(
        pending.approval.id,
        { action: 'allow_once' },
        'human' as AdminId,
        pending.request.requestHash,
      );
      await until(() => tasks.get(alice, task.taskId).status === 'completed');
      expect(executions).toBe(1);
      expect(tasks.get(alice, task.taskId).result).toMatchObject({
        content: [{ text: 'sent' }],
      });
    }));

  it('does not execute after task cancellation races a human approval', async () =>
    fixture(async (tasks) => {
      const repository = new InMemoryApprovalRepository();
      const approvals = new ApprovalOrchestrator(repository);
      let executions = 0;
      const coordinator = new PolicyCallCoordinator({
        policies: () => [approvalPolicy],
        grants: () => [],
        approvals,
        upstream: {
          call: async () => {
            executions += 1;
            return { content: [] };
          },
        },
        journal: { append: async () => {} },
      });
      const task = await tasks.start(alice, 'mail__send', (signal) =>
        coordinator.call(
          {
            clientTokenId: alice,
            upstreamId: 'mail' as UpstreamId,
            toolName: 'send',
            arguments: {},
          },
          signal,
        ),
      );
      await expect.poll(async () => (await repository.list()).length).toBe(1);
      await tasks.cancel(alice, task.taskId);
      await until(() => tasks.get(alice, task.taskId).status === 'cancelled');
      expect(executions).toBe(0);
      const pending = (await repository.list())[0]!;
      await expect(
        approvals.decide(
          pending.approval.id,
          { action: 'allow_once' },
          'human' as AdminId,
          pending.request.requestHash,
        ),
      ).rejects.toThrow('terminal');
    }));
});
