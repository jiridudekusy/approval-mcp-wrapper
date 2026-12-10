import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readFile, readdir, rm, statfs } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import type { StdioUpstreamConfig } from '@approval-mcp/contracts';
import type { UpstreamCredentials } from './credential-envelope.js';
import { configFilesSchema } from './stdio-config.js';

const TMPFS_MAGIC = 0x01021994;
function baseDirectory() { return process.env['APPROVAL_MCP_RUNTIME_FILES_DIR'] ?? '/dev/shm'; }
function rootDirectory(base: string) { return join(base, `approval-mcp-configs-${process.getuid?.() ?? 'user'}`); }
function replaceReferences(value: string, paths: Record<string, string>): string {
  const result = value.replace(/\{\{file:([A-Za-z0-9][A-Za-z0-9_.-]{0,63})\}\}/g, (_match, name: string) => {
    const path = paths[name];
    if (!Object.hasOwn(paths, name) || path === undefined) throw new Error('A referenced configuration file is missing');
    return path;
  });
  if (result.includes('{{file:')) throw new Error('Invalid configuration file reference');
  return result;
}

async function assertRoot(root: string) {
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700)
    throw new Error('Unsafe runtime configuration directory');
}

/** Removes only private sessions whose owning wrapper process no longer exists. */
export async function cleanupRuntimeConfigFiles(base = baseDirectory()): Promise<void> {
  if (process.platform !== 'linux') return;
  const root = rootDirectory(base);
  try { await assertRoot(root); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^session-[A-Za-z0-9]+$/.test(entry.name)) continue;
    const directory = join(root, entry.name);
    let pid: number;
    try { pid = Number(await readFile(join(directory, '.owner'), 'utf8')); } catch { continue; }
    if (!Number.isInteger(pid) || pid <= 0) continue;
    try { process.kill(pid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') await rm(directory, { recursive: true, force: true });
    }
  }
}

export async function prepareRuntimeConfigFiles(config: StdioUpstreamConfig, credentials?: UpstreamCredentials, base = baseDirectory()) {
  const files = credentials?.files ?? {};
  const env = credentials?.env ?? {};
  if (Object.keys(files).length === 0) {
    const noFiles = (value: string) => replaceReferences(value, {});
    return { config: { ...config, command: noFiles(config.command), args: config.args.map(noFiles),
      ...(config.cwd === undefined ? {} : { cwd: noFiles(config.cwd) }) },
      env: Object.fromEntries(Object.entries(env).map(([key, value]) => [key, noFiles(value)])), dispose: async () => {} };
  }
  if (!configFilesSchema.safeParse(files).success) throw new Error('Invalid stdio configuration files');
  if (process.platform !== 'linux' || !isAbsolute(base) || /["'\r\n\0{}]/.test(base))
    throw new Error('Configuration files require a Linux tmpfs runtime directory');
  const realBase = resolve(base);
  if ((await statfs(realBase)).type !== TMPFS_MAGIC) throw new Error('Configuration files require tmpfs; disk fallback is disabled');
  const root = rootDirectory(realBase);
  await mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
  await assertRoot(root);
  await cleanupRuntimeConfigFiles(realBase);
  const directory = await mkdtemp(join(root, 'session-'));
  await chmod(directory, 0o700);
  const dispose = () => rm(directory, { recursive: true, force: true });
  try {
    const owner = await open(join(directory, '.owner'), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await owner.writeFile(String(process.pid)); } finally { await owner.close(); }
    const paths = Object.fromEntries(Object.keys(files).map((name) => [name, join(directory, name)]));
    for (const [name, content] of Object.entries(files)) {
      const handle = await open(paths[name]!, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(replaceReferences(content, paths), 'utf8'); } finally { await handle.close(); }
    }
    const replace = (value: string) => replaceReferences(value, paths);
    return {
      config: { command: replace(config.command), args: config.args.map(replace), ...(config.cwd === undefined ? {} : { cwd: replace(config.cwd) }) },
      env: Object.fromEntries(Object.entries(env).map(([key, value]) => [key, replace(value)])), dispose,
    };
  } catch (error) { await dispose(); throw error; }
}
