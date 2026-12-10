import { randomUUID } from 'node:crypto';
import type { ClientTokenId, JsonValue } from '@approval-mcp/contracts';
import type {
  ConfigStateStore,
  StateOperation,
} from '@approval-mcp/state-store';
import type { TaskInputHandler } from '@approval-mcp/upstream';
import { specTypeSchemas } from '@modelcontextprotocol/server';
import { z } from 'zod';

const TTL_MS = 3 * 24 * 60 * 60 * 1_000;
const MAX_TASKS = 1_000;
const MAX_ACTIVE_PER_AGENT = 32;
const MAX_STORED_BYTES = 64 * 1024 * 1024;
const recordSchema = z.object({
  taskId: z.string().uuid(),
  owner: z.string(),
  toolName: z.string(),
  status: z.enum([
    'working',
    'input_required',
    'completed',
    'failed',
    'cancelled',
  ]),
  createdAt: z.string().datetime(),
  lastUpdatedAt: z.string().datetime(),
  ttlMs: z.number().positive(),
  pollIntervalMs: z.number().positive(),
  statusMessage: z.string().optional(),
  result: z.json().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
  inputRequests: z.record(z.string(), z.json()).optional(),
});
type TaskRecord = z.infer<typeof recordSchema>;
type Worker = {
  controller: AbortController;
  promise: Promise<void>;
  respond?: (responses: Record<string, unknown>) => Promise<void>;
};

export class McpTaskError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** Durable task handles, one encrypted state writer, never an automatic execution replay. */
export class McpTaskService {
  readonly #workers = new Map<string, Worker>();
  #closing = false;
  private constructor(
    private readonly state: ConfigStateStore,
    private readonly now: () => Date,
  ) {}

  static async create(
    state: ConfigStateStore,
    now = () => new Date(),
  ): Promise<McpTaskService> {
    const service = new McpTaskService(state, now);
    const operations: StateOperation[] = [];
    for (const value of Object.values(state.read((s) => s.mcpTasks))) {
      const task = recordSchema.parse(value);
      if (service.#expired(task))
        operations.push({
          type: 'record.deleted',
          collection: 'mcpTasks',
          id: task.taskId,
        });
      else if (!service.#terminal(task))
        operations.push(
          service.#upsert({
            ...task,
            status: 'failed',
            lastUpdatedAt: now().toISOString(),
            inputRequests: undefined,
            error: {
              code: -32603,
              message:
                'Server restarted; execution outcome may be unknown. The call was not replayed.',
            },
          }),
        );
    }
    if (operations.length > 0)
      await state.mutate({ type: 'records.batch', operations });
    return service;
  }

  async start(
    owner: ClientTokenId,
    toolName: string,
    execute: (signal: AbortSignal, input: TaskInputHandler) => Promise<unknown>,
    capabilities: Record<string, unknown> = {},
  ) {
    if (this.#closing) throw new McpTaskError(-32603, 'Server is stopping');
    const timestamp = this.now().toISOString();
    const task: TaskRecord = {
      taskId: randomUUID(),
      owner,
      toolName,
      status: 'working',
      createdAt: timestamp,
      lastUpdatedAt: timestamp,
      ttlMs: TTL_MS,
      pollIntervalMs: 1_000,
    };
    await this.state.transact((state) => {
      if (this.#closing) throw new McpTaskError(-32603, 'Server is stopping');
      const tasks = Object.values(state.mcpTasks).map((value) =>
        recordSchema.parse(value),
      );
      const expired = tasks.filter((candidate) => this.#expired(candidate));
      const kept = tasks.filter((candidate) => !this.#expired(candidate));
      if (
        kept.length >= MAX_TASKS ||
        kept.filter((t) => t.owner === owner && !this.#terminal(t)).length >=
          MAX_ACTIVE_PER_AGENT
      ) {
        throw new McpTaskError(
          -32603,
          'Task capacity reached; retry after existing tasks finish or expire',
        );
      }
      return {
        result: undefined,
        event: {
          type: 'records.batch',
          operations: [
            ...expired.map(
              (candidate): StateOperation => ({
                type: 'record.deleted',
                collection: 'mcpTasks',
                id: candidate.taskId,
              }),
            ),
            this.#upsert(task),
          ],
        },
      };
    });
    if (this.#closing) {
      await this.#change(task.taskId, {
        status: 'failed',
        error: {
          code: -32603,
          message: 'Server stopped before execution began.',
        },
      });
      throw new McpTaskError(-32603, 'Server is stopping');
    }
    const worker: Worker = {
      controller: new AbortController(),
      promise: Promise.resolve(),
    };
    this.#workers.set(task.taskId, worker);
    // The durable write above completes before the handle can reach the client.
    worker.promise = this.#run(task, worker, execute, capabilities).catch(
      () => {
        // A storage failure must not become an unhandled rejection. The last
        // durable state remains readable and is failed, never replayed, on restart.
        console.error('MCP task state persistence failed');
      },
    );
    return this.#public(task, 'task');
  }

  get(owner: ClientTokenId, taskId: string) {
    return this.#public(this.#require(owner, taskId), 'complete');
  }
  toolName(owner: ClientTokenId, taskId: string) {
    return this.#require(owner, taskId).toolName;
  }

  async cancel(owner: ClientTokenId, taskId: string) {
    const task = this.#require(owner, taskId);
    if (!this.#terminal(task))
      this.#workers
        .get(taskId)
        ?.controller.abort(new Error('Task cancellation requested'));
    return { resultType: 'complete' };
  }

  async update(
    owner: ClientTokenId,
    taskId: string,
    responses: Record<string, unknown>,
  ) {
    this.#require(owner, taskId);
    await this.#workers.get(taskId)?.respond?.(responses);
    return { resultType: 'complete' };
  }

  async close() {
    this.#closing = true;
    for (const worker of this.#workers.values())
      worker.controller.abort(new Error('Server stopping'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(
          [...this.#workers.values()].map((worker) => worker.promise),
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 3_000);
        }),
      ]);
      for (const taskId of this.#workers.keys())
        await this.#change(taskId, {
          status: 'failed',
          inputRequests: undefined,
          error: {
            code: -32603,
            message:
              'Server stopped; outcome may be unknown. The call will not be replayed.',
          },
        });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async #run(
    task: TaskRecord,
    worker: Worker,
    execute: (signal: AbortSignal, input: TaskInputHandler) => Promise<unknown>,
    capabilities: Record<string, unknown>,
  ) {
    const signal = worker.controller.signal;
    try {
      const result = await execute(signal, {
        capabilities,
        request: async (inputs, upstreamSignal) => {
          const parsed = z.record(z.string(), z.json()).parse(inputs);
          if (
            Object.keys(parsed).length === 0 ||
            Object.keys(parsed).length > 32 ||
            Buffer.byteLength(JSON.stringify(parsed)) > 256 * 1024
          ) {
            throw new Error('Invalid upstream input requests');
          }
          for (const value of Object.values(parsed)) {
            const input = z
              .object({
                method: z.string(),
                params: z.record(z.string(), z.json()),
              })
              .parse(value);
            const capability =
              input.method === 'elicitation/create'
                ? 'elicitation'
                : input.method === 'sampling/createMessage'
                  ? 'sampling'
                  : undefined;
            if (
              capability === undefined ||
              !Object.hasOwn(capabilities, capability)
            )
              throw new Error('Undeclared upstream input capability');
            if (capability === 'elicitation') {
              const mode = input.params['mode'] ?? 'form';
              const modes = z
                .record(z.string(), z.unknown())
                .parse(capabilities['elicitation']);
              if (typeof mode !== 'string' || !Object.hasOwn(modes, mode))
                throw new Error('Undeclared elicitation mode');
            }
          }
          const combined = AbortSignal.any([signal, upstreamSignal]);
          let cleanup = () => {};
          const answers = new Promise<Record<string, unknown>>(
            (resolve, reject) => {
              const remaining = new Set(Object.keys(parsed));
              const collected: Record<string, unknown> = Object.create(
                null,
              ) as Record<string, unknown>;
              worker.respond = async (responses) => {
                const accepted = Object.fromEntries(
                  [...remaining]
                    .filter((key) => Object.hasOwn(responses, key))
                    .map((key) => [key, responses[key]]),
                );
                if (Object.keys(accepted).length === 0) return;
                if (
                  Buffer.byteLength(
                    JSON.stringify({ ...collected, ...accepted }),
                  ) >
                  256 * 1024
                )
                  throw new McpTaskError(
                    -32602,
                    'Task input responses too large',
                  );
                for (const key of remaining)
                  if (Object.hasOwn(responses, key)) {
                    collected[key] = responses[key];
                    remaining.delete(key);
                  }
                await this.#change(
                  task.taskId,
                  remaining.size === 0
                    ? { status: 'working', inputRequests: undefined }
                    : {
                        inputRequests: Object.fromEntries(
                          [...remaining].map((key) => [key, parsed[key]!]),
                        ),
                      },
                );
                if (remaining.size === 0) resolve(collected);
              };
              const abort = () => reject(combined.reason);
              combined.addEventListener('abort', abort, { once: true });
              cleanup = () => {
                combined.removeEventListener('abort', abort);
                delete worker.respond;
              };
              if (combined.aborted) abort();
            },
          );
          // Attach a rejection handler before persistence can yield to cancellation.
          void answers.catch(() => undefined);
          try {
            await this.#change(task.taskId, {
              status: 'input_required',
              inputRequests: parsed,
            });
            const response = await answers;
            await this.#change(task.taskId, {
              status: 'working',
              inputRequests: undefined,
            });
            return response;
          } finally {
            cleanup();
          }
        },
      });
      // A late cancellation does not change successful execution into a rollback claim.
      const validated =
        specTypeSchemas.CallToolResult['~standard'].validate(result);
      if (validated.issues !== undefined)
        throw new Error('Invalid tool result');
      const parsed = z.json().parse(validated.value);
      if (Buffer.byteLength(JSON.stringify(parsed)) > 8 * 1024 * 1024)
        throw new Error('Task result too large');
      await this.#change(task.taskId, {
        status: 'completed',
        result: parsed,
        inputRequests: undefined,
      });
    } catch {
      await this.#change(
        task.taskId,
        signal.aborted && !this.#closing
          ? {
              status: 'cancelled',
              inputRequests: undefined,
              statusMessage:
                'Cancellation requested. An upstream side effect may already have occurred.',
            }
          : {
              status: 'failed',
              inputRequests: undefined,
              error: {
                code: -32603,
                message: this.#closing
                  ? 'Server stopped; outcome may be unknown. The call will not be replayed.'
                  : 'Tool execution failed. See the approval history for details.',
              },
            },
      );
    } finally {
      this.#workers.delete(task.taskId);
    }
  }

  #require(owner: ClientTokenId, taskId: string): TaskRecord {
    const value = this.state.read((state) => state.mcpTasks[taskId]);
    const task = value === undefined ? undefined : recordSchema.parse(value);
    if (task === undefined || task.owner !== owner || this.#expired(task))
      throw new McpTaskError(-32602, 'Task not found');
    return task;
  }
  #terminal(task: TaskRecord) {
    return ['completed', 'failed', 'cancelled'].includes(task.status);
  }
  #expired(task: TaskRecord) {
    return Date.parse(task.createdAt) + task.ttlMs <= this.now().getTime();
  }
  #public(task: TaskRecord, resultType: string) {
    const { owner: _owner, toolName: _toolName, ...result } = task;
    return { ...result, resultType };
  }
  #upsert(task: TaskRecord): StateOperation {
    return {
      type: 'record.upserted',
      collection: 'mcpTasks',
      id: task.taskId,
      value: JSON.parse(JSON.stringify(task)) as JsonValue,
    };
  }
  async #change(taskId: string, change: Partial<TaskRecord>) {
    await this.state.transact((state) => {
      const current = recordSchema.parse(state.mcpTasks[taskId]);
      if (this.#terminal(current)) return { result: undefined };
      if (change.result !== undefined) {
        const total = Object.values(state.mcpTasks).reduce<number>(
          (sum, value) => sum + Buffer.byteLength(JSON.stringify(value)),
          0,
        );
        if (
          total + Buffer.byteLength(JSON.stringify(change.result)) >
          MAX_STORED_BYTES
        )
          throw new Error('Task storage capacity reached');
      }
      return {
        result: undefined,
        event: this.#upsert({
          ...current,
          ...change,
          lastUpdatedAt: this.now().toISOString(),
        }),
      };
    });
  }
}
