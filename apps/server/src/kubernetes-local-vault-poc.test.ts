import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readFile, readdir, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { importKubeconfig, launchKubernetes, loadKubeconfig, normalizeKubeconfig } from './kubernetes-local-vault-poc.js';

const TOKEN = 'synthetic-test-token-never-real';
const CONFIG = `apiVersion: v1
kind: Config
clusters:
  - name: cluster-a
    cluster:
      server: https://cluster.example.test
users:
  - name: service-account
    user:
      token: ${TOKEN}
contexts:
  - name: ctx-a
    context:
      cluster: cluster-a
      user: service-account
      namespace: test
current-context: ctx-a
`;
const dirs: string[] = [];
async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'approval-k8s-poc-test-'));
  await chmod(path, 0o700);
  dirs.push(path);
  return path;
}
afterEach(async () => { await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

describe('local Kubernetes vault PoC', () => {
  it('accepts a self-contained static-token kubeconfig', () => {
    const normalized = JSON.parse(normalizeKubeconfig(CONFIG)) as { users: { user: { token: string } }[] };
    expect(normalized.users[0]?.user.token).toBe(TOKEN);
  });

  it('rejects extra contexts or credentials that could reach a different cluster', () => {
    const config = JSON.parse(normalizeKubeconfig(CONFIG)) as Record<string, unknown>;
    (config['contexts'] as unknown[]).push({ name: 'other', context: { cluster: 'cluster-a', user: 'service-account' } });
    expect(() => normalizeKubeconfig(JSON.stringify(config))).toThrow('exactly one');
  });

  it.each([
    CONFIG.replace(`token: ${TOKEN}`, 'exec: {command: sh}'),
    CONFIG.replace(`token: ${TOKEN}`, 'tokenFile: /tmp/token'),
    CONFIG.replace('server: https://cluster.example.test', 'server: http://cluster.example.test'),
    CONFIG.replace('server: https://cluster.example.test', 'server: https://user:password@cluster.example.test'),
    CONFIG.replace('server: https://cluster.example.test', 'server: https://cluster.example.test\n      insecure-skip-tls-verify: true'),
    CONFIG.replace('server: https://cluster.example.test', 'server: https://cluster.example.test\n      certificate-authority: /etc/ca.crt'),
    `${CONFIG}\n---\n${CONFIG}`,
    CONFIG.replace('kind: Config', 'kind: Config\nkind: Config'),
  ])('rejects external execution, file references, or ambiguous input', (kubeconfig) => {
    expect(() => normalizeKubeconfig(kubeconfig)).toThrow();
  });

  it('encrypts the imported kubeconfig using the actual Approval MCP storage code', async () => {
    const dir = await directory();
    const key = randomBytes(32).toString('base64');
    await importKubeconfig(dir, key, CONFIG);
    expect(JSON.parse(await loadKubeconfig(dir, key))).toMatchObject({ 'current-context': 'ctx-a' });
    await expect(loadKubeconfig(dir, randomBytes(32).toString('base64'))).rejects.toThrow();
    const storage = join(dir, 'storage-v1');
    const names = await readdir(storage);
    const bytes = await Promise.all(names.filter((name) => name.endsWith('.jsonl') || name.endsWith('.json')).map((name) => readFile(join(storage, name), 'utf8')));
    expect(bytes.join('')).not.toContain(TOKEN);
    expect((await stat(dir)).mode & 0o077).toBe(0);
  });

  it('refuses to reuse another vault directory', async () => {
    const dir = await directory();
    await writeFile(join(dir, 'storage-vault.json'), '{}');
    await expect(importKubeconfig(dir, randomBytes(32).toString('base64'), CONFIG)).rejects.toThrow('Refusing');
  });

  it.skipIf(process.platform !== 'linux')('runs with a private tmpfs file and removes it on stop', async () => {
    if ((await statfs('/dev/shm')).type !== 0x01021994) return;
    const dir = await directory();
    const fake = join(dir, 'fake-kubernetes-mcp-server');
    await writeFile(fake, `#!${process.execPath}\nconst http = require('node:http');\nconst fs = require('node:fs');\nlet config = '';\nprocess.stdin.on('data', x => config += x);\nprocess.stdin.on('end', () => {\n const port = Number(config.match(/port = "(\\d+)"/)[1]);\n const content = fs.readFileSync(process.env.KUBECONFIG, 'utf8');\n if (!content.includes('${TOKEN}') || process.env.KUBERNETES_POC_MASTER_KEY || !config.includes('enabled_tools = ["pods_list_in_namespace", "pods_get", "pods_log"]')) process.exit(7);\n http.createServer((req, res) => { res.writeHead(200); res.end('ok'); }).listen(port, '127.0.0.1');\n});\n`);
    await chmod(fake, 0o700);
    const port = 20000 + Math.floor(Math.random() * 30000);
    const server = await launchKubernetes(fake, port, normalizeKubeconfig(CONFIG));
    try {
      expect(await readFile(server.kubeconfigPath, 'utf8')).toContain(TOKEN);
      expect((await stat(server.kubeconfigPath)).mode & 0o077).toBe(0);
      expect(await (await fetch(server.url)).text()).toBe('ok');
    } finally { await server.stop(); }
    await expect(stat(server.kubeconfigPath)).rejects.toThrow();
  });
});
