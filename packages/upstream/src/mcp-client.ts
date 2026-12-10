import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import type { LookupAddress } from 'node:dns';

import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { StdioUpstreamConfig } from '@approval-mcp/contracts';
import { stdioConfigSchema, stdioCredentialsSchema } from './stdio-config.js';
import { stdioExtensionRequest } from './stdio-extensions.js';
import { prepareRuntimeConfigFiles } from './runtime-config-files.js';

import {
  DefaultAddressPolicy,
  type AddressPolicy,
  type NetworkRules,
  type ResolvedAddress,
} from './address-policy.js';
import type { UpstreamCredentials } from './credential-envelope.js';
import {
  UpstreamExtensions,
  httpExtensionRequest,
  type ExtensionRequest,
  TASKS_EXTENSION,
  SKILLS_EXTENSION,
  skillListSchema,
  skillGetSchema,
  type TaskInputHandler,
} from './extensions.js';

export interface McpConnection {
  listTools(): Promise<{ tools: readonly McpTool[] }>;
  callTool(
    input: {
      name: string;
      arguments?: Record<string, unknown>;
    },
    options?: {
      signal?: AbortSignal;
      timeoutMs?: number;
      taskInput?: TaskInputHandler;
    },
  ): Promise<unknown>;
  listSkills?(
    cursor?: string,
  ): Promise<ReturnType<typeof skillListSchema.parse>>;
  getSkill?(uri: string): Promise<ReturnType<typeof skillGetSchema.parse>>;
  readResource(
    input: { uri: string },
    options?: { timeoutMs?: number },
  ): Promise<unknown>;
  close(): Promise<void>;
}

export interface McpTool {
  name: string;
  description?: string | undefined;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown> | undefined;
  annotations?: Record<string, unknown> | undefined;
}

export type McpConnectInput = {
  credentials?: UpstreamCredentials;
  signal?: AbortSignal;
} & ({ transport?: 'http'; url: URL; allowPrivateNetwork: boolean }
  | { transport: 'stdio'; stdio: StdioUpstreamConfig });

export interface McpConnectionFactory {
  connect(input: McpConnectInput): Promise<McpConnection>;
}

export type ResolveHost = (
  hostname: string,
) => Promise<readonly ResolvedAddress[]>;

function bodyBuffer(body: BodyInit | null | undefined): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body);
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  throw new Error('Unsupported MCP request body type');
}

function responseHeaders(headers: http.IncomingHttpHeaders): Headers {
  const result = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (Array.isArray(value)) {
      for (const item of value) result.append(name, item);
    } else if (value !== undefined) {
      result.set(name, value);
    }
  }
  return result;
}

interface PinnedFetchOptions {
  addressPolicy: AddressPolicy;
  resolveHost: ResolveHost;
  rules: NetworkRules;
  maxRedirects?: number;
  maxResponseBytes?: number;
}

export function createPinnedFetch(options: PinnedFetchOptions): typeof fetch {
  const request = async (
    input: URL | RequestInfo,
    init?: RequestInit,
    redirectCount = 0,
  ): Promise<Response> => {
    const sourceRequest = input instanceof Request ? input : undefined;
    const url = new URL(
      input instanceof URL
        ? input.href
        : typeof input === 'string'
          ? input
          : input.url,
    );
    const resolved = await options.resolveHost(url.hostname);
    options.addressPolicy.assertAllowed(url, resolved, options.rules);
    const pinned = resolved[0];
    if (pinned === undefined) throw new Error('Hostname did not resolve');

    const headers = new Headers(sourceRequest?.headers);
    new Headers(init?.headers).forEach((value, name) =>
      headers.set(name, value),
    );
    const method = init?.method ?? sourceRequest?.method ?? 'GET';
    const body = bodyBuffer(init?.body);

    const response = await new Promise<Response>((resolve, reject) => {
      const transport = url.protocol === 'https:' ? https : http;
      const nodeRequest = transport.request(
        url,
        {
          method,
          headers: Object.fromEntries(headers.entries()),
          signal: init?.signal ?? undefined,
          servername: url.hostname,
          lookup(_hostname, lookupOptions, callback) {
            const family =
              typeof lookupOptions === 'object' && lookupOptions.all === true
                ? undefined
                : pinned.family;
            if (
              typeof lookupOptions === 'object' &&
              lookupOptions.all === true
            ) {
              callback(null, [
                { address: pinned.address, family: pinned.family },
              ] as LookupAddress[]);
            } else {
              callback(null, pinned.address, family ?? pinned.family);
            }
          },
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          const maxResponseBytes = options.maxResponseBytes ?? 8 * 1024 * 1024;
          let receivedBytes = 0;
          let rejected = false;
          incoming.on('data', (chunk: Buffer | string) => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            receivedBytes += buffer.byteLength;
            if (receivedBytes > maxResponseBytes) {
              rejected = true;
              incoming.destroy();
              reject(
                new Error(
                  `Upstream response exceeds ${maxResponseBytes} bytes`,
                ),
              );
              return;
            }
            chunks.push(buffer);
          });
          incoming.on('end', () => {
            if (rejected) return;
            resolve(
              new Response(Buffer.concat(chunks), {
                status: incoming.statusCode ?? 500,
                headers: responseHeaders(incoming.headers),
                ...(incoming.statusMessage === undefined
                  ? {}
                  : { statusText: incoming.statusMessage }),
              }),
            );
          });
        },
      );
      nodeRequest.on('error', reject);
      if (body !== undefined) nodeRequest.write(body);
      nodeRequest.end();
    });

    if (
      response.status >= 300 &&
      response.status < 400 &&
      response.headers.has('location')
    ) {
      if (init?.redirect === 'error') throw new Error('Redirect not allowed');
      if (init?.redirect === 'manual') return response;
      const limit = options.maxRedirects ?? 5;
      if (redirectCount >= limit)
        throw new Error('Too many upstream redirects');
      const target = new URL(response.headers.get('location') ?? '', url);
      const targetAddresses = await options.resolveHost(target.hostname);
      options.addressPolicy.assertAllowed(
        target,
        targetAddresses,
        options.rules,
      );
      if (target.origin !== url.origin) {
        throw new Error('Cross-origin upstream redirect is not allowed');
      }
      return request(target, init, redirectCount + 1);
    }
    return response;
  };
  return request as typeof fetch;
}

export class OfficialMcpConnectionFactory implements McpConnectionFactory {
  readonly #addressPolicy: AddressPolicy;
  readonly #resolveHost: ResolveHost;

  constructor(options?: {
    addressPolicy?: AddressPolicy;
    resolveHost?: ResolveHost;
  }) {
    this.#addressPolicy = options?.addressPolicy ?? new DefaultAddressPolicy();
    this.#resolveHost =
      options?.resolveHost ??
      (async (hostname) => {
        const results = await dnsLookup(hostname, {
          all: true,
          verbatim: true,
        });
        return results.map((entry) => ({
          address: entry.address,
          family: entry.family === 6 ? 6 : 4,
        }));
      });
  }

  async connect(input: McpConnectInput): Promise<McpConnection> {
    input.signal?.throwIfAborted();
    let disposeFiles = async () => {};
    let transport: StreamableHTTPClientTransport | StdioClientTransport;
    let extensionRequest: ExtensionRequest;
    if (input.transport === 'stdio') {
      const config = stdioConfigSchema.parse(input.stdio);
      const credentials = input.credentials === undefined ? undefined : stdioCredentialsSchema.parse(input.credentials);
      const prepared = await prepareRuntimeConfigFiles(config, credentials);
      disposeFiles = prepared.dispose;
      transport = new StdioClientTransport({
        ...prepared.config,
        env: prepared.env,
        // Never dump subprocess stderr (which may contain secrets) into wrapper logs.
        stderr: 'ignore',
        maxBufferSize: 24 * 1024 * 1024,
      });
      // Installed after SDK negotiation below; its probes may temporarily replace handlers.
      extensionRequest = async () => { throw new Error('Stdio upstream is not connected'); };
    } else {
      const requestHeaders = new Headers(input.credentials?.headers);
      if (input.credentials?.authorization !== undefined) {
        requestHeaders.set('authorization', input.credentials.authorization);
      }
      const safeFetch = createPinnedFetch({
        addressPolicy: this.#addressPolicy,
        resolveHost: this.#resolveHost,
        rules: { allowPrivateNetwork: input.allowPrivateNetwork },
        maxResponseBytes: 24 * 1024 * 1024,
      });
      transport = new StreamableHTTPClientTransport(input.url, {
        fetch:
          input.signal === undefined
            ? safeFetch
            : (url, init) =>
                safeFetch(url, {
                  ...init,
                  signal:
                    init?.signal === undefined || init.signal === null
                      ? input.signal!
                      : AbortSignal.any([init.signal, input.signal!]),
                }),
        requestInit: { headers: requestHeaders },
      });
      extensionRequest = httpExtensionRequest(input.url, safeFetch, requestHeaders);
    }
    const client = new Client(
      { name: 'approval-mcp-wrapper', version: '0.0.0' },
      {
        capabilities: {},
        versionNegotiation: { mode: 'auto', probe: { timeoutMs: 10_000 } },
      },
    );
    const connectSignal = AbortSignal.any([
      AbortSignal.timeout(30_000),
      ...(input.signal === undefined ? [] : [input.signal]),
    ]);
    const abortConnect = () => { void transport.close().catch(() => undefined); };
    connectSignal.addEventListener('abort', abortConnect, { once: true });
    try {
      connectSignal.throwIfAborted();
      await client.connect(transport, { signal: connectSignal });
      connectSignal.throwIfAborted();
    } catch (error) {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      await disposeFiles();
      throw error;
    } finally {
      connectSignal.removeEventListener('abort', abortConnect);
    }
    if (transport instanceof StdioClientTransport) extensionRequest = stdioExtensionRequest(transport);
    const onclose = transport.onclose;
    transport.onclose = () => { void disposeFiles().catch(() => undefined); onclose?.(); };
    const extension = new UpstreamExtensions(
      client.getProtocolEra() === 'modern'
        ? (client.getServerCapabilities()?.extensions ?? {})
        : {},
      extensionRequest,
    );
    return {
      listTools: () => client.listTools(),
      callTool: (call, options) =>
        extension.supports(TASKS_EXTENSION)
          ? extension.callTool(call, options)
          : client.callTool(call, {
              ...(options?.signal === undefined
                ? {}
                : { signal: options.signal }),
              ...(options?.timeoutMs === undefined
                ? {}
                : { timeout: options.timeoutMs }),
            }),
      ...(extension.supports(SKILLS_EXTENSION)
        ? {
            listSkills: async (cursor?: string) =>
              skillListSchema.parse(
                await extension.request(
                  'skills/list',
                  cursor === undefined ? {} : { cursor },
                  AbortSignal.timeout(30_000),
                ),
              ),
            getSkill: async (uri: string) =>
              skillGetSchema.parse(
                await extension.request(
                  'skills/get',
                  { uri },
                  AbortSignal.timeout(30_000),
                ),
              ),
          }
        : {}),
      readResource: (input, options) =>
        client.readResource(input, {
          ...(options?.timeoutMs === undefined
            ? {}
            : { timeout: options.timeoutMs }),
        }),
      close: async () => { try { await client.close(); } finally { await disposeFiles(); } },
    };
  }
}
