/** Experimental local launcher. Uses an isolated instance of the Approval MCP storage vault. */
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { open, lstat, mkdir, mkdtemp, readFile, rm, statfs } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseDocument } from 'yaml';

import { createConfigStateStore, createNodeFileOperations } from '@approval-mcp/state-store';
import { StorageVault } from './storage-vault.js';

const MARKER = '.approval-mcp-kubernetes-poc';
const SETTING = 'kubernetes-local-poc-kubeconfig';
const MAX_KUBECONFIG_BYTES = 256 * 1024;
const TMPFS_MAGIC = 0x01021994;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}
function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}
function keysOnly(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unexpected = Object.keys(value).find((key) => !allowed.includes(key));
  if (unexpected !== undefined) throw new Error(`${label} contains unsupported field ${unexpected}`);
}
function entries(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length !== 1) {
    throw new Error(`${label} must contain exactly one entry`);
  }
  return value.map((item) => {
    const entry = record(item);
    if (entry === undefined) throw new Error(`${label} has an invalid entry`);
    return entry;
  });
}
function validBase64(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200_000 &&
    /^[A-Za-z0-9+/]+={0,2}$/.test(value) && Buffer.from(value, 'base64').toString('base64') === value;
}

/** Keep only static bearer-token credentials and embedded CA data. No exec plugins or file references. */
export function normalizeKubeconfig(raw: string): string {
  if (Buffer.byteLength(raw) > MAX_KUBECONFIG_BYTES) throw new Error('Kubeconfig is too large');
  const document = parseDocument(raw, { uniqueKeys: true });
  if (document.errors.length > 0) throw new Error('Kubeconfig YAML is invalid');
  const config = record(document.toJS({ maxAliasCount: 0 }));
  if (config === undefined) throw new Error('Kubeconfig must be an object');
  keysOnly(config, ['apiVersion', 'kind', 'clusters', 'users', 'contexts', 'current-context', 'preferences'], 'Kubeconfig');
  if (config['apiVersion'] !== 'v1' || config['kind'] !== 'Config') throw new Error('Expected a v1 Kubernetes Config');
  const preferences = config['preferences'];
  const preferenceRecord = record(preferences);
  if (preferences !== undefined && (preferenceRecord === undefined || Object.keys(preferenceRecord).length !== 0)) {
    throw new Error('Kubeconfig preferences must be empty');
  }
  const clusters = entries(config['clusters'], 'clusters');
  const users = entries(config['users'], 'users');
  const contexts = entries(config['contexts'], 'contexts');
  const clusterNames = new Set<string>();
  for (const entry of clusters) {
    keysOnly(entry, ['name', 'cluster'], 'Cluster entry');
    const cluster = record(entry['cluster']);
    if (!nonempty(entry['name']) || cluster === undefined || clusterNames.has(entry['name'])) throw new Error('Invalid cluster entry');
    keysOnly(cluster, ['server', 'certificate-authority-data', 'tls-server-name'], 'Cluster');
    if (!nonempty(cluster['server'])) throw new Error('Cluster server is required');
    let server: URL;
    try { server = new URL(cluster['server']); }
    catch { throw new Error('Cluster server URL is invalid'); }
    if (server.protocol !== 'https:' || server.username !== '' || server.password !== '' || server.hash !== '') {
      throw new Error('Cluster server must be a credential-free HTTPS URL');
    }
    if (cluster['certificate-authority-data'] !== undefined && !validBase64(cluster['certificate-authority-data'])) {
      throw new Error('Invalid embedded certificate authority data');
    }
    if (cluster['tls-server-name'] !== undefined && !nonempty(cluster['tls-server-name'])) throw new Error('Invalid TLS server name');
    clusterNames.add(entry['name']);
  }
  const userNames = new Set<string>();
  for (const entry of users) {
    keysOnly(entry, ['name', 'user'], 'User entry');
    const user = record(entry['user']);
    if (!nonempty(entry['name']) || user === undefined || userNames.has(entry['name'])) throw new Error('Invalid user entry');
    keysOnly(user, ['token'], 'User credentials');
    if (!nonempty(user['token']) || user['token'].length > 100_000) throw new Error('Static bearer token is required');
    userNames.add(entry['name']);
  }
  const contextNames = new Set<string>();
  for (const entry of contexts) {
    keysOnly(entry, ['name', 'context'], 'Context entry');
    const context = record(entry['context']);
    if (!nonempty(entry['name']) || context === undefined || contextNames.has(entry['name'])) throw new Error('Invalid context entry');
    keysOnly(context, ['cluster', 'user', 'namespace'], 'Context');
    if (!clusterNames.has(String(context['cluster'])) || !userNames.has(String(context['user']))) {
      throw new Error('Context references an unknown cluster or user');
    }
    if (context['namespace'] !== undefined && !nonempty(context['namespace'])) throw new Error('Invalid context namespace');
    contextNames.add(entry['name']);
  }
  if (!contextNames.has(String(config['current-context']))) throw new Error('Current context is missing');
  // JSON is valid kubeconfig YAML. Re-serialization removes comments and YAML syntax from the runtime file.
  return JSON.stringify(config);
}

function decodeMasterKey(value: string | undefined): Buffer {
  if (value === undefined) throw new Error('KUBERNETES_POC_MASTER_KEY is required for this PoC');
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32 || key.toString('base64') !== value) {
    throw new Error('KUBERNETES_POC_MASTER_KEY must be canonical base64 for 32 bytes');
  }
  return key;
}

async function pocDirectory(path: string, create: boolean): Promise<string> {
  const directory = resolve(path);
  let info: Awaited<ReturnType<typeof lstat>> | undefined;
  try { info = await lstat(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (info === undefined) {
    if (!create) throw new Error('PoC vault does not exist');
    await mkdir(directory, { mode: 0o700, recursive: true });
  } else if (!info.isDirectory() || info.isSymbolicLink() || (Number(info.mode) & 0o077) !== 0) {
    throw new Error('PoC vault directory must be a private real directory (mode 0700)');
  }
  const markerPath = join(directory, MARKER);
  try {
    const marker = await lstat(markerPath);
    if (!marker.isFile() || marker.isSymbolicLink() || (Number(marker.mode) & 0o077) !== 0 ||
        (await readFile(markerPath, 'utf8')) !== 'isolated-kubernetes-poc-v1\n') {
      throw new Error('Invalid PoC vault marker');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !create) throw error;
    const names = await import('node:fs/promises').then((fs) => fs.readdir(directory));
    if (names.length !== 0) throw new Error('Refusing to use an existing Approval MCP vault as a standalone PoC');
    const marker = await open(markerPath, 'wx', 0o600);
    try { await marker.writeFile('isolated-kubernetes-poc-v1\n'); }
    finally { await marker.close(); }
  }
  return directory;
}

async function withVault<T>(path: string, key: Buffer, create: boolean, action: (vault: StorageVault) => Promise<T>): Promise<T> {
  const directory = await pocDirectory(path, create);
  const vault = await StorageVault.open(directory, 'http://localhost:43127');
  try {
    if (vault.manifest === undefined) {
      if (!create) throw new Error('PoC vault is not initialized');
      await vault.initialize(key, undefined, undefined, randomUUID());
    }
    await vault.unlock(key);
    return await action(vault);
  } finally { vault.destroy(); }
}

export async function importKubeconfig(path: string, masterKey: string | undefined, raw: string): Promise<void> {
  const normalized = normalizeKubeconfig(raw);
  const key = decodeMasterKey(masterKey);
  try {
    await withVault(path, key, true, async (vault) => {
      const store = await createConfigStateStore(vault.runtimeDir, createNodeFileOperations(vault.codec!));
      try {
        await store.mutate({ type: 'record.upserted', collection: 'settings', id: SETTING,
          value: { version: 1, kubeconfig: normalized } });
      } finally { await store.close(); }
    });
  } finally { key.fill(0); }
}

export async function loadKubeconfig(path: string, masterKey: string | undefined): Promise<string> {
  const key = decodeMasterKey(masterKey);
  try {
    return await withVault(path, key, false, async (vault) => {
      const store = await createConfigStateStore(vault.runtimeDir, createNodeFileOperations(vault.codec!));
      try {
        const value = store.read((state) => state.settings[SETTING]);
        const entry = record(value);
        if (entry?.['version'] !== 1 || typeof entry['kubeconfig'] !== 'string') {
          throw new Error('Kubeconfig is not imported');
        }
        return normalizeKubeconfig(entry['kubeconfig']);
      } finally { await store.close(); }
    });
  } finally { key.fill(0); }
}

function tcpReady(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); done(true); });
    socket.once('error', () => { socket.destroy(); done(false); });
    socket.setTimeout(500, () => { socket.destroy(); done(false); });
  });
}

async function healthReady(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(500) });
    await response.body?.cancel();
    return response.status === 200;
  } catch { return false; }
}

export interface LocalKubernetesProcess {
  url: string;
  child: ChildProcess;
  kubeconfigPath: string;
  stop(): Promise<void>;
}

/** Launches the native server with a RAM-backed kubeconfig. Does not print or pass token data in argv/env. */
export async function launchKubernetes(binary: string, port: number, kubeconfig: string): Promise<LocalKubernetesProcess> {
  kubeconfig = normalizeKubeconfig(kubeconfig);
  if (!isAbsolute(binary)) throw new Error('Binary must be an absolute path');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Port must be 1024–65535');
  if (process.platform !== 'linux' || (await statfs('/dev/shm')).type !== TMPFS_MAGIC) {
    throw new Error('This PoC requires Linux /dev/shm backed by tmpfs');
  }
  if (await tcpReady(port)) throw new Error('Port is already in use');
  const directory = await mkdtemp('/dev/shm/approval-mcp-kubernetes-');
  const kubeconfigPath = join(directory, 'kubeconfig');
  let child: ChildProcess | undefined;
  try {
    const file = await open(kubeconfigPath, 'wx', 0o600);
    try { await file.writeFile(kubeconfig, 'utf8'); }
    finally { await file.close(); }
    child = spawn(binary, ['--config', '-'], {
      stdio: ['pipe', 'ignore', 'ignore'],
      shell: false,
      env: { HOME: directory, TMPDIR: directory, KUBECONFIG: kubeconfigPath },
    });
    const processHandle = child;
    let spawnError: Error | undefined;
    processHandle.on('error', (error) => { spawnError = error; });
    processHandle.stdin?.on('error', () => undefined);
    let stopPromise: Promise<void> | undefined;
    const stop = () => {
      stopPromise ??= (async () => {
        if (processHandle.exitCode === null && processHandle.signalCode === null) {
          await new Promise<void>((done) => {
            let completed = false;
            const finish = () => {
              if (completed) return;
              completed = true;
              clearTimeout(termTimer);
              clearTimeout(killTimer);
              done();
            };
            processHandle.once('exit', finish);
            const termTimer = setTimeout(() => processHandle.kill('SIGKILL'), 2_000);
            const killTimer = setTimeout(finish, 4_000);
            if (!processHandle.kill('SIGTERM')) finish();
          });
        }
        await rm(directory, { recursive: true, force: true });
      })();
      return stopPromise;
    };
    const config = `port = "${port}"\nbind_address = "127.0.0.1"\nkubeconfig = ${JSON.stringify(kubeconfigPath)}\ncluster_auth_mode = "kubeconfig"\nread_only = true\ntoolsets = ["core"]\nenabled_tools = ["pods_list_in_namespace", "pods_get", "pods_log"]\n`;
    processHandle.stdin?.end(config);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (spawnError !== undefined) throw new Error(`Could not start Kubernetes MCP server: ${spawnError.message}`);
      if (processHandle.exitCode !== null || processHandle.signalCode !== null) {
        throw new Error('Kubernetes MCP server exited before listening');
      }
      if (await healthReady(port)) {
        return { url: `http://127.0.0.1:${port}/mcp`, child: processHandle, kubeconfigPath, stop };
      }
      await delay(100);
    }
    throw new Error('Kubernetes MCP server did not listen within 10 seconds');
  } catch (error) {
    if (child !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
