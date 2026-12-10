import { isAbsolute } from 'node:path';
import { z } from 'zod';
import type { UpstreamCredentials } from './credential-envelope.js';

export const configFileNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/)
  .refine((value) => value !== '.' && value !== '..');
const fileContent = z.string().refine((value) => Buffer.byteLength(value) <= 256 * 1024);
export const configFilesSchema = z.record(configFileNameSchema, fileContent)
  .refine((files) => Object.keys(files).length <= 8 && Object.values(files).reduce((sum, content) => sum + Buffer.byteLength(content), 0) <= 512 * 1024);

const argument = z.string().max(8192).refine((value) => !value.includes('\0'));
export const stdioConfigSchema = z.object({
  command: z.string().trim().min(1).max(4096).refine((value) => !value.includes('\0')),
  args: z.array(argument).max(128).default([]),
  cwd: z.string().min(1).max(4096).refine((value) => isAbsolute(value) && !value.includes('\0')).optional(),
}).strict().refine((value) => JSON.stringify(value).length <= 64 * 1024)
  .transform(({ command, args, cwd }) => ({ command, args, ...(cwd === undefined ? {} : { cwd }) }));

const environmentSchema = z.record(
    z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/).refine((key) =>
      !key.startsWith('APPROVAL_MCP_') && !['__proto__', 'constructor', 'prototype'].includes(key)),
    z.string().max(32768).refine((value) => !value.includes('\0')),
  ).refine((env) => Object.keys(env).length <= 128 && JSON.stringify(env).length <= 128 * 1024);

export const stdioCredentialsSchema = z.object({
  env: environmentSchema.optional(),
  files: configFilesSchema.optional(),
  fileUpdatedAt: z.record(configFileNameSchema, z.iso.datetime()).optional(),
}).strict();

export const stdioCredentialPatchSchema = z.object({
  env: environmentSchema.optional(),
  files: z.record(configFileNameSchema, fileContent.nullable()).refine((files) => Object.keys(files).length <= 8 &&
    Object.values(files).reduce((sum, content) => sum + (content === null ? 0 : Buffer.byteLength(content)), 0) <= 512 * 1024).optional(),
}).strict();

/** Env replaces the env set; files update individually. Neither operation drops the other. */
export function mergeStdioCredentials(stored: UpstreamCredentials | undefined, patch: unknown, now = new Date().toISOString()): UpstreamCredentials | undefined {
  const parsed = patch === null ? { env: {} } : stdioCredentialPatchSchema.parse(patch);
  const files = { ...stored?.files };
  const fileUpdatedAt = { ...stored?.fileUpdatedAt };
  for (const [name, content] of Object.entries(parsed.files ?? {})) {
    if (content === null) { delete files[name]; delete fileUpdatedAt[name]; }
    else {
      if (files[name] !== content) fileUpdatedAt[name] = now;
      files[name] = content;
    }
  }
  const env = parsed.env ?? stored?.env;
  const result = {
    ...(env === undefined || Object.keys(env).length === 0 ? {} : { env }),
    ...(Object.keys(files).length === 0 ? {} : { files, fileUpdatedAt }),
  };
  if (!stdioCredentialsSchema.safeParse(result).success) throw new Error('Invalid stdio configuration files');
  return Object.keys(result).length === 0 ? undefined : result;
}
