import type { ClientTokenId } from '@approval-mcp/contracts';
import {
  TASKS_EXTENSION,
  SKILLS_EXTENSION,
  MODERN_MCP_VERSION,
  type McpTool,
  type TaskInputHandler,
} from '@approval-mcp/upstream';
import { z } from 'zod';
import { McpTaskError, type McpTaskService } from './mcp-tasks.js';
import type { McpSkillGateway } from './mcp-skills.js';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import type {
  AuthInfo,
  CallToolResult,
  ListToolsResult,
  Tool,
} from '@modelcontextprotocol/server';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { PublicTool } from './catalog.js';
import { PolicyDeniedError, type CallCoordinator } from './call-coordinator.js';
import {
  parseToolInspectionInput,
  TOOL_INSPECTION_TOOL,
  TOOL_INSPECTION_TOOL_NAME,
  toolInspectionResult,
  type ToolInspection,
} from './tool-inspection.js';

export class GatewayError extends Error {
  constructor(
    readonly code: 'invalid_origin' | 'tool_not_found',
    message: string,
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

export function validateOrigin(
  origin: string | undefined,
  allowedOrigins: readonly string[],
): void {
  if (origin !== undefined && !allowedOrigins.includes(origin)) {
    throw new GatewayError('invalid_origin', 'Origin is not allowed');
  }
}

interface TokenScopedGatewayOptions {
  coordinator: CallCoordinator;
  catalogFor(
    tokenId: ClientTokenId,
    refresh?: boolean,
  ): readonly PublicTool[] | Promise<readonly PublicTool[]>;
  inspectTool?(
    tokenId: ClientTokenId,
    toolName: string,
    argumentsValue: Record<string, unknown>,
  ): ToolInspection | undefined | Promise<ToolInspection | undefined>;
}

export class TokenScopedGateway {
  readonly #coordinator: CallCoordinator;
  readonly #catalogFor: (
    tokenId: ClientTokenId,
    refresh?: boolean,
  ) => readonly PublicTool[] | Promise<readonly PublicTool[]>;
  readonly #inspectTool: TokenScopedGatewayOptions['inspectTool'];

  constructor(options: TokenScopedGatewayOptions) {
    this.#coordinator = options.coordinator;
    this.#catalogFor = options.catalogFor;
    this.#inspectTool = options.inspectTool;
  }

  async listTools(tokenId: ClientTokenId): Promise<readonly McpTool[]> {
    const catalog = await this.#catalogFor(tokenId);
    if (this.#inspectTool === undefined) return catalog;
    if (catalog.some((tool) => tool.name === TOOL_INSPECTION_TOOL_NAME)) {
      throw new Error(
        `Public tool name is reserved: ${TOOL_INSPECTION_TOOL_NAME}`,
      );
    }
    return [TOOL_INSPECTION_TOOL, ...catalog];
  }

  async isToolVisible(tokenId: ClientTokenId, name: string): Promise<boolean> {
    return (
      (name === TOOL_INSPECTION_TOOL_NAME && this.#inspectTool !== undefined) ||
      (await this.#catalogFor(tokenId, false)).some(
        (tool) => tool.name === name,
      )
    );
  }

  async call(
    tokenId: ClientTokenId,
    publicName: string,
    argumentsValue: Record<string, unknown>,
    signal: AbortSignal,
    taskInput?: TaskInputHandler,
  ): Promise<CallToolResult> {
    if (
      publicName === TOOL_INSPECTION_TOOL_NAME &&
      this.#inspectTool !== undefined
    ) {
      const input = parseToolInspectionInput(argumentsValue);
      if (input === undefined) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'Invalid tool inspection input' }],
        };
      }
      const inspection = await this.#inspectTool(
        tokenId,
        input.toolName,
        input.arguments,
      );
      if (inspection === undefined) {
        throw new GatewayError('tool_not_found', 'Tool not found');
      }
      return toolInspectionResult(inspection);
    }
    const tool = (await this.#catalogFor(tokenId, false)).find(
      (candidate) => candidate.name === publicName,
    );
    if (tool === undefined) {
      throw new GatewayError('tool_not_found', 'Tool not found');
    }
    return this.#coordinator.call(
      {
        clientTokenId: tokenId,
        upstreamId: tool.upstreamId,
        toolName: tool.upstreamToolName,
        arguments: argumentsValue,
        ...(taskInput === undefined ? {} : { taskInput }),
      },
      signal,
    );
  }
}

export interface McpHttpHandlerOptions {
  allowedOrigins: readonly string[];
  resourceMetadataUrl?:
    | string
    | ((resourceOrigin: string | undefined) => string | undefined);
  originForHost?(host: string | undefined): string | undefined;
  authenticate(
    bearerToken: string,
    resourceOrigin?: string,
  ): Promise<ClientTokenId | undefined>;
  gateway: TokenScopedGateway;
  tasks?: McpTaskService;
  skills?: McpSkillGateway;
}

export interface McpHttpNodeHandler {
  (
    request: IncomingMessage,
    response: ServerResponse,
    parsedBody?: unknown,
  ): Promise<void>;
  close(): Promise<void>;
  notifyToolsChanged(): void;
}

function singleHeader(
  value: string | readonly string[] | undefined,
): string | undefined {
  return typeof value === 'string' ? value : value?.[0];
}

function bearerToken(
  value: string | readonly string[] | undefined,
): string | undefined {
  const header = singleHeader(value);
  const match = /^Bearer ([^\s]+)$/.exec(header ?? '');
  return match?.[1];
}

export function createMcpHttpHandler(
  options: McpHttpHandlerOptions,
): McpHttpNodeHandler {
  const mcpHandler = createMcpHandler((context) => {
    const clientTokenId = context.authInfo?.extra?.['clientTokenId'];
    if (typeof clientTokenId !== 'string') {
      throw new Error('Authenticated client token context is missing');
    }
    const tokenId = clientTokenId as ClientTokenId;
    const server = new Server(
      { name: 'approval-mcp-wrapper', version: '0.0.0' },
      {
        capabilities: {
          tools: { listChanged: true },
          ...(options.skills === undefined ? {} : { resources: {} }),
          extensions: {
            ...(options.tasks === undefined || context.era !== 'modern'
              ? {}
              : { [TASKS_EXTENSION]: {} }),
            ...(options.skills === undefined || context.era !== 'modern'
              ? {}
              : { [SKILLS_EXTENSION]: {} }),
          },
        },
        instructions:
          'Upstream skills retain their original bytes and tool names. Resolve tool names using each skill entry\'s _meta["approval-mcp/toolNames"] mapping and call the public gateway names. Loading a skill never grants permission to bypass tool policies or human approval.',
      },
    );
    if (options.skills !== undefined) {
      const skills = options.skills;
      // Extension methods need explicit schemas; they are not core SDK methods.
      server.setRequestHandler(
        'skills/list',
        { params: z.object({ cursor: z.string().max(8192).optional() }) },
        (params) => skills.list(tokenId, params.cursor),
      );
      server.setRequestHandler(
        'skills/get',
        { params: z.object({ uri: z.string().max(8192) }) },
        (params) => skills.get(tokenId, params.uri),
      );
      server.setRequestHandler('resources/list', async () => ({
        resources: [],
        ttlMs: 0,
        cacheScope: 'private',
      }));
      server.setRequestHandler('resources/read', (request) =>
        skills.read(tokenId, request.params.uri),
      );
    }
    server.setRequestHandler(
      'tools/list',
      async (): Promise<ListToolsResult> => ({
        tools: (await options.gateway.listTools(tokenId)).map((tool) => ({
          name: tool.name,
          ...(tool.description === undefined
            ? {}
            : { description: tool.description }),
          inputSchema: tool.inputSchema,
          ...(tool.outputSchema === undefined
            ? {}
            : { outputSchema: tool.outputSchema }),
          ...(tool.annotations === undefined
            ? {}
            : { annotations: tool.annotations }),
        })) as Tool[],
      }),
    );
    server.setRequestHandler('tools/call', async (mcpRequest, context) => {
      try {
        return await options.gateway.call(
          tokenId,
          mcpRequest.params.name,
          mcpRequest.params.arguments ?? {},
          context.mcpReq.signal,
        );
      } catch (error) {
        if (error instanceof PolicyDeniedError) {
          return {
            isError: true,
            content: [{ type: 'text', text: error.message }],
          };
        }
        if (error instanceof GatewayError && error.code === 'tool_not_found') {
          return {
            isError: true,
            content: [{ type: 'text', text: 'Tool not found' }],
          };
        }
        throw error;
      }
    });
    return server;
  });
  const nodeHandler = toNodeHandler(mcpHandler);
  const handle = async (
    request: IncomingMessage,
    response: ServerResponse,
    parsedBody?: unknown,
  ): Promise<void> => {
    try {
      validateOrigin(
        singleHeader(request.headers.origin),
        options.allowedOrigins,
      );
      const resourceOrigin = options.originForHost?.(
        singleHeader(request.headers.host),
      );
      if (options.originForHost !== undefined && resourceOrigin === undefined) {
        response.writeHead(421).end();
        return;
      }
      const plaintext = bearerToken(request.headers.authorization);
      const unauthorized = () => {
        const metadataUrl =
          typeof options.resourceMetadataUrl === 'function'
            ? options.resourceMetadataUrl(resourceOrigin)
            : options.resourceMetadataUrl;
        if (metadataUrl !== undefined) {
          response.setHeader(
            'WWW-Authenticate',
            `Bearer resource_metadata="${metadataUrl}", scope="mcp:access"`,
          );
        }
        response.writeHead(401).end();
      };
      if (plaintext === undefined) {
        unauthorized();
        return;
      }
      const tokenId = await options.authenticate(plaintext, resourceOrigin);
      if (tokenId === undefined) {
        unauthorized();
        return;
      }
      let body = parsedBody;
      if (
        options.tasks !== undefined &&
        request.method === 'POST' &&
        body === undefined
      ) {
        const chunks: Buffer[] = [];
        let length = 0;
        for await (const chunk of request) {
          const bytes = Buffer.isBuffer(chunk)
            ? chunk
            : Buffer.from(chunk as string);
          length += bytes.length;
          if (length > 8 * 1024 * 1024) {
            response.writeHead(413).end();
            return;
          }
          chunks.push(bytes);
        }
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
        } catch {
          response.writeHead(400, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: 'Parse error' },
            }),
          );
          return;
        }
      }
      if (
        options.tasks !== undefined &&
        (await handleTaskRequest(options, tokenId, request, response, body))
      )
        return;
      const authenticatedRequest = request as IncomingMessage & {
        method: string;
        url: string;
        auth?: AuthInfo;
      };
      authenticatedRequest.method ??= 'POST';
      authenticatedRequest.url ??= '/mcp';
      authenticatedRequest.auth = {
        token: plaintext,
        clientId: tokenId,
        scopes: [],
        extra: { clientTokenId: tokenId },
      };
      try {
        await nodeHandler(authenticatedRequest, response, body);
      } finally {
        delete authenticatedRequest.auth;
      }
    } catch (error) {
      if (error instanceof GatewayError && error.code === 'invalid_origin') {
        response.writeHead(403).end();
        return;
      }
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  };
  return Object.assign(handle, {
    close: async () => {
      await options.tasks?.close();
      await mcpHandler.close();
    },
    notifyToolsChanged: () => mcpHandler.notify.toolsChanged(),
  });
}

/**
 * V2 Tasks uses extension result frames which the base SDK's tools/call result
 * validator deliberately rejects. Keep this small, authenticated wire adapter
 * separate; all actual calls still go through the same token-scoped coordinator.
 */
async function handleTaskRequest(
  options: McpHttpHandlerOptions,
  owner: ClientTokenId,
  request: IncomingMessage,
  response: ServerResponse,
  body: unknown,
): Promise<boolean> {
  if (request.method !== 'POST' || options.tasks === undefined) return false;
  const parsed = z
    .object({
      jsonrpc: z.literal('2.0'),
      id: z.union([z.string(), z.number().finite()]),
      method: z.string(),
      params: z.record(z.string(), z.unknown()).default({}),
    })
    .safeParse(body);
  if (!parsed.success) return false;
  const rpc = parsed.data;
  const meta = z.record(z.string(), z.unknown()).safeParse(rpc.params['_meta']);
  const capabilities = meta.success
    ? meta.data['io.modelcontextprotocol/clientCapabilities']
    : undefined;
  const caps = z.record(z.string(), z.unknown()).safeParse(capabilities);
  const extensions = caps.success
    ? z
        .record(z.string(), z.record(z.string(), z.unknown()))
        .safeParse(caps.data['extensions'])
    : undefined;
  const optedIn =
    extensions?.success === true &&
    Object.hasOwn(extensions.data, TASKS_EXTENSION);
  const taskMethod = ['tasks/get', 'tasks/update', 'tasks/cancel'].includes(
    rpc.method,
  );
  if (!taskMethod && !(rpc.method === 'tools/call' && optedIn)) return false;
  if (
    singleHeader(request.headers['mcp-protocol-version']) !== MODERN_MCP_VERSION
  )
    return false;
  const send = (payload: Record<string, unknown>) => {
    response.writeHead(200, {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'mcp-protocol-version': MODERN_MCP_VERSION,
    });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, ...payload }));
  };
  try {
    const client = meta.success
      ? z
          .object({ name: z.string(), version: z.string() })
          .optional()
          .safeParse(meta.data['io.modelcontextprotocol/clientInfo'])
      : undefined;
    if (
      !meta.success ||
      meta.data['io.modelcontextprotocol/protocolVersion'] !==
        MODERN_MCP_VERSION ||
      !caps.success ||
      !client?.success
    ) {
      throw new McpTaskError(-32602, 'Invalid MCP request metadata');
    }
    const name =
      rpc.method === 'tools/call' ? rpc.params['name'] : rpc.params['taskId'];
    if (
      singleHeader(request.headers['mcp-method']) !== rpc.method ||
      singleHeader(request.headers['mcp-name']) !== name
    ) {
      throw new McpTaskError(
        -32602,
        'MCP routing headers do not match request',
      );
    }
    if (!optedIn) {
      send({
        error: {
          code: -32021,
          message: 'Missing required client capability',
          data: {
            requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } },
          },
        },
      });
      return true;
    }
    if (rpc.method === 'tools/call') {
      const params = z
        .object({
          name: z.string().min(1),
          arguments: z.record(z.string(), z.json()).default({}),
        })
        .parse(rpc.params);
      // Check visibility before allocating any durable task state.
      if (!(await options.gateway.isToolVisible(owner, params.name)))
        throw new McpTaskError(-32602, 'Tool not found');
      const inputCapabilities: Record<string, unknown> = {};
      for (const key of ['elicitation', 'sampling'])
        if (Object.hasOwn(caps.data, key))
          inputCapabilities[key] = caps.data[key];
      send({
        result: await options.tasks.start(
          owner,
          params.name,
          async (signal, taskInput) => {
            try {
              return await options.gateway.call(
                owner,
                params.name,
                params.arguments,
                signal,
                taskInput,
              );
            } catch (error) {
              if (error instanceof PolicyDeniedError && !signal.aborted)
                return {
                  content: [{ type: 'text', text: error.message }],
                  isError: true,
                };
              throw error;
            }
          },
          inputCapabilities,
        ),
      });
    } else {
      const params = z
        .object({
          taskId: z.string().uuid(),
          inputResponses: z.record(z.string(), z.json()).optional(),
        })
        .parse(rpc.params);
      if (
        rpc.method !== 'tasks/cancel' &&
        !(await options.gateway.isToolVisible(
          owner,
          options.tasks.toolName(owner, params.taskId),
        ))
      )
        throw new McpTaskError(-32602, 'Task not found');
      if (rpc.method === 'tasks/update' && params.inputResponses === undefined)
        throw new McpTaskError(-32602, 'Missing inputResponses');
      const result =
        rpc.method === 'tasks/get'
          ? options.tasks.get(owner, params.taskId)
          : rpc.method === 'tasks/cancel'
            ? await options.tasks.cancel(owner, params.taskId)
            : await options.tasks.update(
                owner,
                params.taskId,
                params.inputResponses ?? {},
              );
      send({ result });
    }
  } catch (error) {
    send({
      error: {
        code:
          error instanceof McpTaskError
            ? error.code
            : error instanceof z.ZodError
              ? -32602
              : -32603,
        message:
          error instanceof McpTaskError
            ? error.message
            : error instanceof z.ZodError
              ? 'Invalid task parameters'
              : 'Task request failed',
      },
    });
  }
  return true;
}
