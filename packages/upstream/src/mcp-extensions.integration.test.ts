import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { z } from 'zod';
import { OfficialMcpConnectionFactory } from './mcp-client.js';
import { TASKS_EXTENSION, SKILLS_EXTENSION } from './extensions.js';

describe('official upstream client with extensions', () => {
  it('discovers upstream extensions and forwards authenticated Tasks and Skills over pinned HTTP', async () => {
    const skill = {
      uri: 'skill://echo/SKILL.md',
      frontmatter: { name: 'echo', description: 'Echo' },
      resources: 'dynamic',
    };
    const mcp = createMcpHandler(() => {
      const server = new Server(
        { name: 'extension-fixture', version: '1' },
        {
          capabilities: {
            tools: {},
            resources: {},
            extensions: { [TASKS_EXTENSION]: {}, [SKILLS_EXTENSION]: {} },
          },
        },
      );
      server.setRequestHandler('tools/list', async () => ({
        tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
      }));
      server.setRequestHandler(
        'skills/list',
        { params: z.object({}) },
        async () => ({
          skills: [skill],
          resultType: 'complete',
          ttlMs: 0,
          cacheScope: 'private',
        }),
      );
      server.setRequestHandler(
        'skills/get',
        { params: z.object({ uri: z.string() }) },
        async () => ({
          skill,
          resultType: 'complete',
          ttlMs: 0,
          cacheScope: 'private',
        }),
      );
      server.setRequestHandler('resources/read', async (request) => ({
        contents: [{ uri: request.params.uri, text: 'Original bytes' }],
      }));
      return server;
    });
    const handle = toNodeHandler(mcp);
    const taskId = randomUUID();
    let toolCalls = 0;
    let polls = 0;
    const server = createServer((request, response) => {
      void (async () => {
        expect(request.headers.authorization).toBe('Bearer fixture-secret');
        const chunks = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (body.method === 'tools/call' || body.method === 'tasks/get') {
          const timestamp = new Date().toISOString();
          if (body.method === 'tools/call') {
            toolCalls += 1;
            expect(
              body.params._meta['io.modelcontextprotocol/clientCapabilities']
                .extensions,
            ).toHaveProperty(TASKS_EXTENSION);
          } else {
            polls += 1;
            expect(body.params.taskId).toBe(taskId);
          }
          response
            .writeHead(200, { 'content-type': 'application/json' })
            .end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: body.id,
                result: {
                  taskId,
                  status:
                    body.method === 'tools/call' ? 'working' : 'completed',
                  resultType:
                    body.method === 'tools/call' ? 'task' : 'complete',
                  createdAt: timestamp,
                  lastUpdatedAt: timestamp,
                  ttlMs: 60_000,
                  pollIntervalMs: 1,
                  ...(body.method === 'tasks/get'
                    ? {
                        result: {
                          content: [
                            { type: 'text', text: 'Finished remotely' },
                          ],
                        },
                      }
                    : {}),
                },
              }),
            );
        } else await handle(request, response, body);
      })().catch((error: unknown) => {
        response.writeHead(500).end();
        console.error(error);
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (address === null || typeof address === 'string')
      throw new Error('Missing port');
    const client = await new OfficialMcpConnectionFactory({
      resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
    }).connect({
      url: new URL(`http://extension.internal:${address.port}/mcp`),
      allowPrivateNetwork: true,
      credentials: { authorization: 'Bearer fixture-secret' },
    });
    try {
      expect(await client.listTools()).toMatchObject({
        tools: [{ name: 'echo' }],
      });
      expect(await client.listSkills?.()).toMatchObject({ skills: [skill] });
      expect(await client.getSkill?.(skill.uri)).toMatchObject({ skill });
      expect(await client.readResource({ uri: skill.uri })).toMatchObject({
        contents: [{ text: 'Original bytes' }],
      });
      expect(await client.callTool({ name: 'echo' })).toMatchObject({
        content: [{ text: 'Finished remotely' }],
      });
      expect(toolCalls).toBe(1);
      expect(polls).toBe(1);
    } finally {
      await client.close();
      await mcp.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
