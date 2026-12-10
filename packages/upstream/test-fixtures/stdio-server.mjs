// Test-only subprocess: real newline-delimited MCP with modern and legacy modes.
import { createInterface } from 'node:readline';
import { appendFileSync, readFileSync } from 'node:fs';

if (process.env.FIXTURE_PID_FILE) appendFileSync(process.env.FIXTURE_PID_FILE, `${process.pid}\n`);
const legacy = process.argv[2] === 'legacy';
const hanging = process.argv[2] === 'hang';
const calls = [];
const cancelled = [];
const now = new Date().toISOString();
const skill = { uri: 'skill://echo/SKILL.md', frontmatter: { name: 'echo', description: 'Echo fixture' }, resources: 'dynamic' };
const task = (status) => ({ taskId: 'fixture-task', status, createdAt: now, lastUpdatedAt: now, pollIntervalMs: 1, ttlMs: 60000 });
const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const message = JSON.parse(line);
  if (hanging) return;
  const { method, params = {}, id } = message;
  if (method === 'notifications/cancelled') { cancelled.push(params.requestId); return; }
  if (id === undefined) return;
  let result;
  if (method === 'initialize') result = { protocolVersion: '2025-11-25', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'stdio-fixture', version: '1' } };
  else if (method === 'server/discover' && !legacy) result = {
    supportedVersions: ['2026-07-28'],
    capabilities: { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/tasks': {}, 'io.modelcontextprotocol/skills': {} } },
  };
  else if (method === 'tools/list') result = { tools: ['echo', 'slow', 'long', 'exit'].map((name) => ({ name, inputSchema: { type: 'object' } })) };
  else if (method === 'tools/call') {
    calls.push(params.name);
    if (params.name === 'slow') return;
    if (params.name === 'exit') { process.exit(0); }
    result = params.name === 'long' ? { resultType: 'task', ...task('working') } : { content: [{ type: 'text', text: JSON.stringify({
      pid: process.pid, args: params.arguments, argv: process.argv.slice(3), cwd: process.cwd(),
      secret: process.env.FIXTURE_SECRET, masterKey: process.env.APPROVAL_MCP_MASTER_KEY,
      filePath: process.env.FIXTURE_FILE, fileContent: process.env.FIXTURE_FILE ? readFileSync(process.env.FIXTURE_FILE, 'utf8') : undefined,
      unrelated: process.env.FIXTURE_PARENT_SECRET, calls, cancelled,
    }) }] };
  } else if (method === 'tasks/get') result = { ...task('completed'), result: { content: [{ type: 'text', text: 'Task finished' }] } };
  else if (method === 'tasks/cancel') result = task('cancelled');
  else if (method === 'skills/list') result = { skills: [skill] };
  else if (method === 'skills/get') result = { skill };
  else if (method === 'resources/read') result = { contents: [{ uri: params.uri, text: '# Echo\n' }] };
  else if (method === 'ping') result = {};
  else { process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })}\n`); return; }
  if (!legacy && result.resultType !== 'task') result = { resultType: 'complete', ttlMs: 0, cacheScope: 'private', ...result };
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
});
