import { describe, expect, it, vi } from 'vitest';
import { UpstreamExtensions, TASKS_EXTENSION, httpExtensionRequest } from './extensions.js';

function fixture(
  replies: Array<unknown | ((body: any) => unknown)>,
  eventStream = false,
) {
  const methods: string[] = [];
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    methods.push(body.method);
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer fixture-secret');
    expect(headers.get('mcp-protocol-version')).toBe('2026-07-28');
    expect(headers.get('mcp-method')).toBe(body.method);
    if (body.params.taskId !== undefined)
      expect(headers.get('mcp-name')).toBe(body.params.taskId);
    const reply = replies.shift();
    if (reply === undefined) throw new Error('Unexpected request');
    const result = typeof reply === 'function' ? reply(body) : reply;
    const envelope = JSON.stringify({ jsonrpc: '2.0', id: body.id, result });
    return new Response(
      eventStream ? `event: message\ndata: ${envelope}\n\n` : envelope,
      {
        headers: {
          'content-type': eventStream
            ? 'text/event-stream'
            : 'application/json',
        },
      },
    );
  });
  const extension = new UpstreamExtensions(
    { [TASKS_EXTENSION]: {} },
    httpExtensionRequest(
    new URL('https://upstream.test/mcp'),
    fetch as typeof globalThis.fetch,
    new Headers({ authorization: 'Bearer fixture-secret' }),
    ),
  );
  return { extension, methods, fetch };
}
const task = (status: string, extra = {}) => ({
  taskId: 'remote-task',
  status,
  pollIntervalMs: 1,
  createdAt: new Date().toISOString(),
  lastUpdatedAt: new Date().toISOString(),
  ttlMs: 60_000,
  ...extra,
});

describe('upstream Tasks extension', () => {
  it('settles an asynchronous upstream without retrying tools/call', async () => {
    const { extension, methods } = fixture([
      { resultType: 'task', ...task('working') },
      {
        resultType: 'complete',
        ...task('completed', {
          result: { content: [{ type: 'text', text: 'done' }] },
        }),
      },
    ]);
    expect(await extension.callTool({ name: 'slow' })).toMatchObject({
      content: [{ text: 'done' }],
    });
    expect(methods).toEqual(['tools/call', 'tasks/get']);
  });

  it('supports ordinary immediate results and SSE JSON-RPC responses', async () => {
    const { extension } = fixture(
      [
        {
          resultType: 'complete',
          content: [{ type: 'text', text: 'instant' }],
        },
      ],
      true,
    );
    expect(await extension.callTool({ name: 'fast' })).toMatchObject({
      content: [{ text: 'instant' }],
    });
  });

  it('bridges input_required through tasks/update and preserves declared capabilities', async () => {
    const inputs = {
      confirmation: { method: 'elicitation/create', params: { mode: 'form' } },
    };
    const request = vi.fn(async () => ({
      confirmation: { result: { action: 'accept', content: {} } },
    }));
    const { extension, methods } = fixture([
      (body) => {
        expect(
          body.params._meta['io.modelcontextprotocol/clientCapabilities'],
        ).toMatchObject({
          elicitation: { form: {} },
          extensions: { [TASKS_EXTENSION]: {} },
        });
        return {
          resultType: 'task',
          ...task('input_required', { inputRequests: inputs }),
        };
      },
      (body) => {
        expect(body.params.inputResponses.confirmation.result.action).toBe(
          'accept',
        );
        return { resultType: 'complete' };
      },
      {
        resultType: 'complete',
        ...task('input_required', { inputRequests: inputs }),
      },
      {
        resultType: 'complete',
        ...task('completed', { result: { content: [] } }),
      },
    ]);
    await extension.callTool(
      { name: 'interactive' },
      { taskInput: { capabilities: { elicitation: { form: {} } }, request } },
    );
    expect(request).toHaveBeenCalledWith(inputs, expect.any(AbortSignal));
    expect(methods).toEqual([
      'tools/call',
      'tasks/update',
      'tasks/get',
      'tasks/get',
    ]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('cancels remote work on timeout and never repeats an uncertain operation', async () => {
    const { extension, methods } = fixture([
      { resultType: 'task', ...task('working') },
      { resultType: 'complete' },
    ]);
    await expect(
      extension.callTool({ name: 'slow' }, { timeoutMs: 10 }),
    ).rejects.toThrow();
    expect(methods).toEqual(['tools/call', 'tasks/cancel']);
  });

  it('fails unsupported input and mismatched task identity without leaking upstream errors', async () => {
    const { extension, methods } = fixture([
      {
        resultType: 'task',
        ...task('input_required', { inputRequests: { x: {} } }),
      },
      { resultType: 'complete' },
    ]);
    await expect(extension.callTool({ name: 'form' })).rejects.toThrow(
      'unsupported client input',
    );
    expect(methods).toEqual(['tools/call', 'tasks/cancel']);
    const mismatch = fixture([
      { resultType: 'task', ...task('working') },
      {
        resultType: 'complete',
        ...task('completed', { taskId: 'other-task', result: {} }),
      },
      { resultType: 'complete' },
    ]);
    await expect(mismatch.extension.callTool({ name: 'slow' })).rejects.toThrow(
      'identity',
    );
  });
});
