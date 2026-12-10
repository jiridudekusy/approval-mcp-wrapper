import { mkdtemp, readFile, rm, stat, readdir, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { prepareRuntimeConfigFiles, cleanupRuntimeConfigFiles } from './runtime-config-files.js';
import { mergeStdioCredentials } from './stdio-config.js';

const config = { command: 'node', args: ['--config', '{{file:config.toml}}'] };
describe('runtime configuration files', () => {
  it('creates private tmpfs files, substitutes only file paths and removes everything on dispose', async () => {
    const base = await mkdtemp('/dev/shm/approval-config-test-');
    try {
      const prepared = await prepareRuntimeConfigFiles(config, {
        files: { 'config.toml': 'kubeconfig="{{file:kubeconfig}}"\n', kubeconfig: 'sensitive-config\n' },
        env: { KUBECONFIG: '{{file:kubeconfig}}' },
      }, base);
      try {
        expect(await readFile(prepared.env.KUBECONFIG!, 'utf8')).toBe('sensitive-config\n');
        expect(await readFile(prepared.config.args[1]!, 'utf8')).toBe(`kubeconfig="${prepared.env.KUBECONFIG}"\n`);
        expect((await stat(prepared.env.KUBECONFIG!)).mode & 0o777).toBe(0o600);
        expect((await stat(dirname(prepared.env.KUBECONFIG!))).mode & 0o777).toBe(0o700);
        expect(JSON.stringify(prepared.config)).not.toContain('sensitive-config');
      } finally { await prepared.dispose(); }
      await expect(stat(prepared.env.KUBECONFIG!)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await rm(base, { recursive: true, force: true }); }
  });

  it('rejects disk fallback, path traversal, missing files and malformed references without leftovers', async () => {
    const disk = await mkdtemp(join(tmpdir(), 'approval-config-test-'));
    await expect(prepareRuntimeConfigFiles(config, { files: { 'config.toml': 'secret' } }, disk)).rejects.toThrow('tmpfs');
    await rm(disk, { recursive: true, force: true });
    const base = await mkdtemp('/dev/shm/approval-config-test-');
    try {
      await expect(prepareRuntimeConfigFiles(config, { files: { '../escape': 'secret' } }, base)).rejects.toThrow();
      await expect(prepareRuntimeConfigFiles(config, { files: { 'config.toml': '{{file:absent}}' } }, base)).rejects.toThrow('missing');
      await expect(prepareRuntimeConfigFiles({ command: 'node', args: ['{{file:constructor}}'] }, undefined, base)).rejects.toThrow('missing');
      await expect(prepareRuntimeConfigFiles({ command: 'node', args: ['{{file:../escape}}'] }, undefined, base)).rejects.toThrow('Invalid');
      const root = join(base, `approval-mcp-configs-${process.getuid!()}`);
      expect(await readdir(root)).toEqual([]);
    } finally { await rm(base, { recursive: true, force: true }); }
  });

  it('cleans abandoned sessions but leaves a live wrapper session alone', async () => {
    const base = await mkdtemp('/dev/shm/approval-config-test-');
    const prepared = await prepareRuntimeConfigFiles(config, { files: { 'config.toml': 'live' } }, base);
    const root = dirname(dirname(prepared.config.args[1]!));
    const stale = join(root, 'session-abandoned');
    try {
      await mkdir(stale, { mode: 0o700 });
      await writeFile(join(stale, '.owner'), '2147483647');
      await writeFile(join(stale, 'old-config'), 'stale-secret');
      await cleanupRuntimeConfigFiles(base);
      await expect(stat(stale)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(prepared.config.args[1]!, 'utf8')).toBe('live');
    } finally { await prepared.dispose(); await rm(base, { recursive: true, force: true }); }
  });

  it('updates files independently of env, preserving timestamps and allowing explicit file deletion', () => {
    const first = mergeStdioCredentials(undefined, { env: { TOKEN: 'env-secret' }, files: { kubeconfig: 'file-secret', other: 'other' } }, '2026-12-01T00:00:00.000Z');
    const second = mergeStdioCredentials(first, { env: { TOKEN: 'new-env' } });
    expect(second?.files).toEqual(first?.files);
    expect(second?.fileUpdatedAt).toEqual(first?.fileUpdatedAt);
    expect(mergeStdioCredentials(second, null)?.files).toEqual(first?.files);
    expect(mergeStdioCredentials(second, { files: { kubeconfig: null } })?.files).toEqual({ other: 'other' });
    expect(() => mergeStdioCredentials(second, { files: { '../../escape': 'x' } })).toThrow();
  });
});
