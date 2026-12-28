import type { Upstream, UpstreamDefaultRule, JsonValue } from '@approval-mcp/contracts';
import { stdioConfigSchema, stdioCredentialPatchSchema } from '@approval-mcp/upstream';
import { z } from 'zod';

/** Validation shared by the admin upstream routes and declarative setup. */
export const MAX_DISPLAY_NAME_LENGTH = 120;
export const MAX_DESCRIPTION_LENGTH = 1_000;
const MAX_METADATA_ENTRIES = 20;
const MAX_METADATA_KEY_LENGTH = 64;
const MAX_METADATA_VALUE_LENGTH = 500;
const METADATA_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const FORBIDDEN_METADATA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const invalidInput = Symbol('invalidInput');

export const upstreamDefaultRulesSchema = z.array(z.object({
  toolName: z.string().min(1).max(256).optional(),
  outcome: z.enum(['allow', 'deny', 'require_approval']),
  predicates: z.array(z.object({
    path: z.string().min(1).max(512),
    operator: z.enum(['equals', 'exists', 'in', 'startsWith']),
    value: z.json().optional(),
  }).strict()).max(20).default([]),
  enabled: z.boolean().default(true),
}).strict()).max(500).refine((rules) =>
  new Set(rules.map((rule) => rule.toolName ?? null)).size === rules.length,
).refine((rules) => JSON.stringify(rules).length <= 128 * 1024)
  .transform((rules): UpstreamDefaultRule[] => rules.map((rule) => ({
    ...(rule.toolName === undefined ? {} : { toolName: rule.toolName }),
    outcome: rule.outcome, enabled: rule.enabled,
    predicates: rule.predicates.map((predicate) => ({ path: predicate.path, operator: predicate.operator,
      ...(predicate.value === undefined ? {} : { value: predicate.value as JsonValue }) })),
  })));

export function optionalText(value: unknown, maxLength: number) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') return invalidInput;
  const normalized = value.trim();
  if (normalized.length > maxLength) return invalidInput;
  return normalized === '' ? undefined : normalized;
}

export function upstreamMetadata(value: unknown) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) return invalidInput;
  const entries = Object.entries(value);
  if (entries.length > MAX_METADATA_ENTRIES) return invalidInput;
  const metadata: Record<string, string> = {};
  for (const [rawKey, rawValue] of entries) {
    const key = rawKey.trim();
    if (
      typeof rawValue !== 'string' ||
      key.length === 0 ||
      key.length > MAX_METADATA_KEY_LENGTH ||
      !METADATA_KEY_PATTERN.test(key) ||
      FORBIDDEN_METADATA_KEYS.has(key) ||
      rawValue.length > MAX_METADATA_VALUE_LENGTH ||
      Object.hasOwn(metadata, key)
    ) {
      return invalidInput;
    }
    metadata[key] = rawValue.trim();
  }
  return entries.length === 0 ? undefined : metadata;
}
const httpCredentials = z.object({
  authorization: z.string().max(16384).optional(),
  headers: z.record(z.string().max(256), z.string().max(16384))
    .refine((headers) => Object.keys(headers).length <= 64).optional(),
}).strict();

/** Local process configuration is admin-only. Existing transport cannot change in-place. */
export function upstreamConnection(body: {
  transport?: unknown; url?: unknown; stdio?: unknown;
  allowPrivateNetwork?: unknown; credentials?: unknown;
}, existing?: Upstream): Pick<Upstream, 'transport' | 'url' | 'stdio' | 'allowPrivateNetwork'> | typeof invalidInput {
  const transport = body.transport === undefined ? existing?.transport ?? 'http' : body.transport;
  if (existing === undefined && body.credentials === null) return invalidInput;
  if (existing !== undefined && transport !== (existing.transport ?? 'http')) return invalidInput;
  if (transport === 'stdio') {
    const config = stdioConfigSchema.safeParse(body.stdio === undefined ? existing?.stdio : body.stdio);
    if (!config.success || (body.url !== undefined && body.url !== '') ||
      (body.allowPrivateNetwork !== undefined && body.allowPrivateNetwork !== false)) return invalidInput;
    if (body.credentials != null && !stdioCredentialPatchSchema.safeParse(body.credentials).success) return invalidInput;
    return { transport, url: '', stdio: config.data, allowPrivateNetwork: false };
  }
  if (transport !== 'http' || body.stdio !== undefined) return invalidInput;
  if (body.credentials != null && !httpCredentials.safeParse(body.credentials).success) return invalidInput;
  const url = body.url === undefined ? existing?.url : body.url;
  const allowPrivateNetwork = body.allowPrivateNetwork === undefined ? existing?.allowPrivateNetwork : body.allowPrivateNetwork;
  if (typeof url !== 'string' || typeof allowPrivateNetwork !== 'boolean') return invalidInput;
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username !== '' || parsed.password !== '') return invalidInput;
    return { transport, url: parsed.href, allowPrivateNetwork };
  } catch { return invalidInput; }
}
