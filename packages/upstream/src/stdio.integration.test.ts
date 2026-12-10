import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OfficialMcpConnectionFactory, type McpConnection } from './mcp-client.js';
import { UpstreamRegistry } from './upstream-registry.js';
import { CredentialVault } from './credential-envelope.js';
import type { Upstream, UpstreamId } from '@approval-mcp/contracts';

const script = fileURLToPath(new URL('../test-fixtures/stdio-server.mjs', import.meta.url));
const clients: McpConnection[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(clients.splice(0).map((client) => client.close())); });
async function connect(mode = 'modern', env?: Record<string, string>) {
  const client = await new OfficialMcpConnectionFactory().connect({
    transport: 'stdio', stdio: { command: process.execPath, args: [script, mode, '$(echo not-expanded)'], cwd: tmpdir() },
    ...(env === undefined ? {} : { credentials: { env } }),
  });
  clients.push(client);
  return client;
}
async function echo(client: McpConnection, args = {}) {
  const result = await client.callTool({ name: 'echo', arguments: args }) as { content: [{ text: string }] };
  return JSON.parse(result.content[0].text);
}
function alive(pid: number) { try { process.kill(pid, 0); return true; } catch { return false; } }

describe('stdio upstream integration', () => {
  it('supplies a decrypted configuration file to a real subprocess and removes it on close', async () => {
    const client = await new OfficialMcpConnectionFactory().connect({ transport: 'stdio',
      stdio: { command: process.execPath, args: [script, 'modern'] },
      credentials: { env: { FIXTURE_FILE: '{{file:kubeconfig}}' }, files: { kubeconfig: 'private-cluster-token\n' } },
    });
    clients.push(client);
    const result = await echo(client);
    expect(result.fileContent).toBe('private-cluster-token\n');
    expect(result.filePath).toMatch(/^\/dev\/shm\//);
    await client.close();
    await expect(stat(result.filePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it.each(['modern', 'legacy'])('discovers and calls %s MCP without a shell or inherited wrapper secrets', async (mode) => {
    vi.stubEnv('APPROVAL_MCP_MASTER_KEY', 'do-not-inherit');
    vi.stubEnv('FIXTURE_PARENT_SECRET', 'also-do-not-inherit');
    const client = await connect(mode, { FIXTURE_SECRET: 'explicit-secret' });
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('echo');
    const result = await echo(client, { value: 'sample' });
    expect(result).toMatchObject({ secret: 'explicit-secret', cwd: tmpdir(), argv: ['$(echo not-expanded)'], args: { value: 'sample' } });
    expect(result).not.toHaveProperty('masterKey');
    expect(result).not.toHaveProperty('unrelated');
    expect((await echo(client)).pid).toBe(result.pid);
    await client.close();
    await vi.waitFor(() => expect(alive(result.pid)).toBe(false));
  });

  it('passes Tasks, Skills and resources over the same stdio connection', async () => {
    const client = await connect();
    const first = await echo(client);
    expect(await client.listSkills?.()).toMatchObject({ skills: [{ frontmatter: { name: 'echo' } }] });
    expect(await client.getSkill?.('skill://echo/SKILL.md')).toMatchObject({ skill: { uri: 'skill://echo/SKILL.md' } });
    expect(await client.readResource({ uri: 'skill://echo/SKILL.md' })).toMatchObject({ contents: [{ text: '# Echo\n' }] });
    expect(await client.callTool({ name: 'long' })).toMatchObject({ content: [{ text: 'Task finished' }] });
    const second = await echo(client);
    expect(second.pid).toBe(first.pid);
    expect(second.calls.filter((name: string) => name === 'long')).toHaveLength(1);
  });

  it.each(['modern', 'legacy'])('cancels a timed-out %s call without replaying it', async (mode) => {
    const client = await connect(mode);
    await expect(client.callTool({ name: 'slow' }, { timeoutMs: 30 })).rejects.toThrow();
    const result = await echo(client);
    expect(result.calls.filter((name: string) => name === 'slow')).toHaveLength(1);
    expect(result.cancelled).toHaveLength(1);
  });

  it('fails pending extension calls when the process exits', async () => {
    const client = await connect();
    await expect(client.callTool({ name: 'exit' })).rejects.toThrow('closed');
  });

  it('fails cleanly for a missing executable', async () => {
    await expect(new OfficialMcpConnectionFactory().connect({ transport: 'stdio', stdio: { command: '/missing/approval-mcp-test-executable', args: [] } })).rejects.toThrow();
  });

  it('aborts discovery and reaps a subprocess that never responds', async () => {
    const pidFile = join(await mkdtemp(join(tmpdir(), 'approval-stdio-')), 'pids');
    const connection = new OfficialMcpConnectionFactory().connect({
      transport: 'stdio', stdio: { command: process.execPath, args: [script, 'hang'] },
      credentials: { env: { FIXTURE_PID_FILE: pidFile } }, signal: AbortSignal.timeout(300),
    });
    await expect(connection).rejects.toThrow();
    const pids = (await readFile(pidFile, 'utf8')).trim().split('\n').map(Number);
    expect(pids.length).toBeGreaterThan(0);
    await vi.waitFor(() => { for (const pid of pids) expect(alive(pid)).toBe(false); }, { timeout: 5000 });
  });

  it('deduplicates discovery and stops the process when the upstream is removed', async () => {
    const id = 'stdio-1' as UpstreamId;
    const vault = new CredentialVault(Buffer.alloc(32, 7));
    const upstream: Upstream = {
      id, alias: 'echo', transport: 'stdio', url: '', allowPrivateNetwork: false,
      stdio: { command: process.execPath, args: [script, 'modern'] },
      credentials: vault.encrypt(id, { env: { FIXTURE_SECRET: 'encrypted-env' } }),
      version: 1, schemaVersion: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const registry = new UpstreamRegistry({ upstreams: [upstream], credentialVault: vault });
    try {
      const results = await Promise.all([registry.refresh(id), registry.refresh(id), registry.refresh(id)]);
      expect(results[0]).toBe(results[1]);
      const call = await registry.call({ upstreamId: id, toolName: 'echo' }) as { content: [{ text: string }] };
      const result = JSON.parse(call.content[0].text);
      expect(result.secret).toBe('encrypted-env');
      await registry.replaceUpstreams([]);
      await vi.waitFor(() => expect(alive(result.pid)).toBe(false));
    } finally { await registry.close(); }
  });
});
