import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import type { ClientTokenId, UpstreamId } from '@approval-mcp/contracts';
import { createConfigStateStore } from '@approval-mcp/state-store';
import {
  MODERN_MCP_VERSION,
  TASKS_EXTENSION,
  SKILLS_EXTENSION,
} from '@approval-mcp/upstream';
import { createMcpHttpHandler, TokenScopedGateway } from './mcp-server.js';
import { McpTaskService } from './mcp-tasks.js';
import { McpSkillGateway } from './mcp-skills.js';
import type { AuthorizedToolCall } from './call-coordinator.js';

const alice = 'alice' as ClientTokenId;
const bob = 'bob' as ClientTokenId;
async function fixture(
  run: (value: {
    rpc: (
      method: string,
      params?: Record<string, unknown>,
      token?: string,
      tasks?: boolean,
      includeClientInfo?: boolean,
    ) => Promise<any>;
    url: URL;
    call: ReturnType<typeof vi.fn>;
  }) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), 'approval-mcp-extensions-'));
  const state = await createConfigStateStore(directory);
  const tasks = await McpTaskService.create(state);
  const call = vi.fn(async (input: AuthorizedToolCall, signal: AbortSignal) => {
    if (input.arguments['wait'])
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 100);
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    return { content: [{ type: 'text' as const, text: 'executed' }] };
  });
  const catalogFor = () => [
    {
      upstreamId: 'upstream' as UpstreamId,
      upstreamToolName: 'echo',
      name: 'test__echo',
      inputSchema: { type: 'object' },
    },
  ];
  const handler = createMcpHttpHandler({
    allowedOrigins: [],
    tasks,
    skills: new McpSkillGateway(
      {
        listSkills: async () => ({
          skills: [
            {
              uri: 'skill://echo/SKILL.md',
              frontmatter: { name: 'echo', description: 'Echo' },
              resources: 'dynamic',
            },
          ],
        }),
        getSkill: async () => ({
          skill: {
            uri: 'skill://echo/SKILL.md',
            frontmatter: { name: 'echo', description: 'Echo' },
            resources: 'dynamic',
          },
        }),
        readResource: async ({ uri }) => ({
          contents: [{ uri, text: 'Echo instructions' }],
        }),
      },
      catalogFor,
    ),
    authenticate: async (token) =>
      token === 'alice-secret'
        ? alice
        : token === 'bob-secret'
          ? bob
          : undefined,
    gateway: new TokenScopedGateway({ coordinator: { call }, catalogFor }),
  });
  const server = createServer((request, response) => {
    void handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('Missing port');
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
  const rpc = async (
    method: string,
    params: Record<string, unknown> = {},
    token = 'alice-secret',
    taskSupport = true,
    includeClientInfo = true,
  ) => {
    const name = params['name'] ?? params['taskId'] ?? params['uri'];
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MODERN_MCP_VERSION,
        'mcp-method': method,
        ...(typeof name === 'string' ? { 'mcp-name': name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': MODERN_MCP_VERSION,
            ...(includeClientInfo
              ? {
                  'io.modelcontextprotocol/clientInfo': {
                    name: 'test',
                    version: '1',
                  },
                }
              : {}),
            'io.modelcontextprotocol/clientCapabilities': {
              ...(taskSupport ? { extensions: { [TASKS_EXTENSION]: {} } } : {}),
            },
          },
        },
      }),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  try {
    await run({ rpc, url, call });
  } finally {
    await handler.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await state.close();
    await rm(directory, { recursive: true, force: true });
  }
}

describe('MCP extension HTTP transport', () => {
  it('accepts a standard request that omits optional clientInfo', async () =>
    fixture(async ({ rpc }) => {
      const response = await rpc(
        'tools/call',
        { name: 'test__echo' },
        'alice-secret',
        true,
        false,
      );
      expect(response.result.resultType).toBe('task');
      await expect
        .poll(
          async () =>
            (
              await rpc(
                'tasks/get',
                { taskId: response.result.taskId },
                'alice-secret',
                true,
                false,
              )
            ).result.status,
        )
        .toBe('completed');
    }));
  it('advertises extensions and serves skill metadata and resources over the real SDK handler', async () =>
    fixture(async ({ rpc }) => {
      const discovery = await rpc('server/discover');
      expect(discovery.result.capabilities.extensions).toMatchObject({
        [TASKS_EXTENSION]: {},
        [SKILLS_EXTENSION]: {},
      });
      const listing = await rpc('skills/list');
      expect(listing.error).toBeUndefined();
      const uri = listing.result.skills[0].uri;
      expect(listing.result).toMatchObject({
        resultType: 'complete',
        cacheScope: 'private',
      });
      expect((await rpc('skills/get', { uri })).result.skill.uri).toBe(uri);
      expect((await rpc('resources/read', { uri })).result.contents).toEqual([
        { uri, text: 'Echo instructions' },
      ]);
      expect(
        (await rpc('resources/read', { uri: 'file:///etc/passwd' })).error,
      ).toBeDefined();
    }));

  it('returns a durable handle, survives the original request ending and protects owner access', async () =>
    fixture(async ({ rpc, call }) => {
      const response = await rpc('tools/call', {
        name: 'test__echo',
        arguments: { wait: true },
      });
      expect(response.error).toBeUndefined();
      expect(response.result).toMatchObject({
        resultType: 'task',
        status: 'working',
      });
      const taskId = response.result.taskId;
      expect(
        (await rpc('tasks/get', { taskId }, 'bob-secret')).error,
      ).toMatchObject({ code: -32602, message: 'Task not found' });
      expect(
        (
          await rpc(
            'tasks/update',
            { taskId, inputResponses: {} },
            'bob-secret',
          )
        ).error.code,
      ).toBe(-32602);
      expect(
        (await rpc('tasks/get', { taskId }, 'alice-secret', false)).error.code,
      ).toBe(-32021);
      await expect
        .poll(async () => (await rpc('tasks/get', { taskId })).result.status)
        .toBe('completed');
      expect(
        (await rpc('tasks/get', { taskId })).result.result.content[0].text,
      ).toBe('executed');
      expect(call).toHaveBeenCalledTimes(1);
      expect((await rpc('tools/call', { name: 'missing' })).error.code).toBe(
        -32602,
      );
    }));

  it('keeps blocking calls for ordinary modern and legacy clients', async () =>
    fixture(async ({ rpc, url }) => {
      const ordinary = await rpc(
        'tools/call',
        { name: 'test__echo' },
        'alice-secret',
        false,
      );
      expect(ordinary.result).toMatchObject({
        resultType: 'complete',
        content: [{ text: 'executed' }],
      });
      const client = new Client(
        { name: 'legacy-test', version: '1' },
        { capabilities: {} },
      );
      await client.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { authorization: 'Bearer alice-secret' } },
        }),
      );
      try {
        expect(await client.callTool({ name: 'test__echo' })).toMatchObject({
          content: [{ text: 'executed' }],
        });
      } finally {
        await client.close();
      }
    }));
});
