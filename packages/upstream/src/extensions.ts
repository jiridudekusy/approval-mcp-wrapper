import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
export const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';
export const MODERN_MCP_VERSION = '2026-07-28';
export const objectSchema = z.record(z.string(), z.json());

export const skillSchema = z.object({
  uri: z.string().max(8192),
  frontmatter: z
    .object({ name: z.string().min(1), description: z.string() })
    .catchall(z.json()),
  resources: z.union([
    z.literal('dynamic'),
    z
      .array(
        z.object({
          uri: z.string().max(8192),
          digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
          size: z
            .number()
            .int()
            .nonnegative()
            .max(16 * 1024 * 1024),
        }),
      )
      .max(512),
  ]),
  _meta: objectSchema.optional(),
});
export type McpSkill = z.infer<typeof skillSchema>;
export const skillListSchema = z.object({
  skills: z.array(skillSchema),
  nextCursor: z.string().max(8192).optional(),
});
export const skillGetSchema = z.object({ skill: skillSchema });

export interface TaskInputHandler {
  /** Only the sampling/elicitation capabilities actually declared by the host. */
  capabilities: Record<string, unknown>;
  request(
    inputs: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
}

const taskSchema = z.object({
  taskId: z.string().min(1).max(8192),
  status: z.enum([
    'working',
    'input_required',
    'completed',
    'failed',
    'cancelled',
  ]),
  pollIntervalMs: z.number().nonnegative().max(2_147_483_647),
  createdAt: z.string().datetime(),
  lastUpdatedAt: z.string().datetime(),
  ttlMs: z.number().nonnegative().finite().nullable(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
  inputRequests: objectSchema.optional(),
});

export type ExtensionRequest = (
  method: string, params: Record<string, unknown>, signal?: AbortSignal,
  capabilities?: Record<string, unknown>,
) => Promise<unknown>;

export function extensionParams(params: Record<string, unknown>, capabilities: Record<string, unknown> = {}) {
  return {
    ...params,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': MODERN_MCP_VERSION,
      'io.modelcontextprotocol/clientInfo': { name: 'approval-mcp-wrapper', version: '0.0.0' },
      'io.modelcontextprotocol/clientCapabilities': capabilities,
    },
  };
}

export function httpExtensionRequest(url: URL, fetch: typeof globalThis.fetch, requestHeaders: Headers): ExtensionRequest {
  return async (method, params, signal, capabilities = {}) => {
    const id = randomUUID();
    const headers = new Headers(requestHeaders);
    headers.set('content-type', 'application/json');
    headers.set('accept', 'application/json, text/event-stream');
    headers.set('mcp-protocol-version', MODERN_MCP_VERSION);
    headers.set('mcp-method', method);
    const name = params['taskId'] ?? params['name'] ?? params['uri'];
    if (typeof name === 'string') headers.set('mcp-name', name);
    const response = await fetch(url, {
      method: 'POST',
      headers,
      redirect: 'error',
      ...(signal === undefined ? {} : { signal }),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params: extensionParams(params, capabilities),
      }),
    });
    if (!response.ok)
      throw new Error(`Upstream extension HTTP ${response.status}`);
    const body = await response.text();
    // Pinned fetch has a byte limit. Support both permitted response encodings.
    const frames: unknown[] = response.headers
      .get('content-type')
      ?.includes('text/event-stream')
      ? body.split(/\r?\n\r?\n/).flatMap((frame) => {
          const data = frame
            .split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
          return data === '' ? [] : [JSON.parse(data) as unknown];
        })
      : [JSON.parse(body) as unknown];
    const envelope = frames
      .map((frame) =>
        z
          .object({
            jsonrpc: z.literal('2.0'),
            id: z.string(),
            result: z.unknown().optional(),
            error: z
              .object({ code: z.number(), message: z.string() })
              .optional(),
          })
          .safeParse(frame),
      )
      .find((frame) => frame.success && frame.data.id === id);
    if (envelope === undefined || !envelope.success)
      throw new Error('Invalid upstream extension response');
    if (envelope.data.error !== undefined)
      throw new Error(`Upstream extension error ${envelope.data.error.code}`);
    return envelope.data.result;
  };
}

/** Extension calls use the V2 wire path: the base SDK deliberately only decodes core results. */
export class UpstreamExtensions {
  constructor(
    private readonly extensions: Record<string, unknown>,
    readonly request: ExtensionRequest,
  ) {}

  supports(name: string): boolean {
    return Object.hasOwn(this.extensions, name);
  }

  async callTool(
    input: { name: string; arguments?: Record<string, unknown> },
    options?: {
      signal?: AbortSignal;
      timeoutMs?: number;
      taskInput?: TaskInputHandler;
    },
  ): Promise<unknown> {
    const signals = [AbortSignal.timeout(options?.timeoutMs ?? 60_000)];
    if (options?.signal !== undefined) signals.push(options.signal);
    const signal = AbortSignal.any(signals);
    const capabilities = {
      ...options?.taskInput?.capabilities,
      extensions: { [TASKS_EXTENSION]: {} },
    };
    const first = await this.request('tools/call', input, signal, capabilities);
    if (
      typeof first !== 'object' ||
      first === null ||
      !('resultType' in first) ||
      first.resultType !== 'task'
    )
      return first;
    let task = taskSchema.parse(first);
    const taskId = task.taskId;
    const answered = new Map<string, string>();
    try {
      for (;;) {
        signal.throwIfAborted();
        if (task.taskId !== taskId)
          throw new Error('Upstream changed task identity');
        if (task.status === 'completed') {
          if (task.result === undefined)
            throw new Error('Upstream task has no result');
          return task.result;
        }
        if (task.status === 'failed' || task.status === 'cancelled')
          throw new Error(`Upstream task ${task.status}`);
        if (task.status === 'input_required') {
          if (
            options?.taskInput === undefined ||
            task.inputRequests === undefined
          )
            throw new Error('Upstream task requires unsupported client input');
          const outstanding = Object.fromEntries(
            Object.entries(task.inputRequests).filter(([key, value]) => {
              const previous = answered.get(key);
              if (previous !== undefined && previous !== JSON.stringify(value))
                throw new Error('Upstream reused an input request key');
              return previous === undefined;
            }),
          );
          if (Object.keys(outstanding).length > 0) {
            if (answered.size + Object.keys(outstanding).length > 4096)
              throw new Error('Too many upstream input requests');
            const inputResponses = await options.taskInput.request(
              outstanding,
              signal,
            );
            await this.request(
              'tasks/update',
              { taskId, inputResponses },
              signal,
              capabilities,
            );
            for (const [key, value] of Object.entries(outstanding))
              answered.set(key, JSON.stringify(value));
          }
        }
        await delay(Math.max(100, task.pollIntervalMs), undefined, { signal });
        task = taskSchema.parse(
          await this.request('tasks/get', { taskId }, signal, capabilities),
        );
      }
    } catch (error) {
      // Best effort, bounded, and never retry tools/call after an uncertain result.
      await this.request(
        'tasks/cancel',
        { taskId },
        AbortSignal.timeout(2_000),
        capabilities,
      ).catch(() => undefined);
      throw error;
    }
  }
}
