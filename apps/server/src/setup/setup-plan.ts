import { createHash } from 'node:crypto';

import type { Upstream, StdioUpstreamConfig, UpstreamDefaultRule } from '@approval-mcp/contracts';
import { DEFAULT_UPSTREAM_RULES } from '@approval-mcp/contracts';
import type { UpstreamCredentials } from '@approval-mcp/upstream';

import type { SetupDeclaration, SetupUpstreamDeclaration } from './setup-declaration.js';
import { SetupError } from './setup-error.js';

export type SetupAction = 'create' | 'update' | 'unchanged';
export type SetupField =
  | 'url' | 'allowPrivateNetwork' | 'displayName' | 'description'
  | 'metadata' | 'credentials' | 'stdio' | 'defaultRules';
export type CredentialPlan = 'none' | 'provided' | 'keep' | 'required' | 'remove';

export interface DesiredUpstream {
  url: string;
  transport?: 'stdio';
  stdio?: StdioUpstreamConfig;
  allowPrivateNetwork: boolean;
  displayName?: string;
  description?: string;
  metadata?: Record<string, string>;
  defaultRules?: UpstreamDefaultRule[];
}

export interface SetupPlanItem {
  alias: string;
  action: SetupAction;
  upstreamId?: string;
  baseVersion?: number;
  changes: SetupField[];
  desired: DesiredUpstream;
  credentials: CredentialPlan;
  credentialFields?: string[];
  configFiles?: { name: string; status: 'provided' | 'keep' | 'required' | 'remove' }[];
  /** Baseline bound to the reviewed plan, not a later read of mutable state. */
  previousDefaultRules?: UpstreamDefaultRule[];
}

export interface SetupPlan {
  items: SetupPlanItem[];
  digest: string;
}

export interface SetupPlanContext {
  upstreams: readonly Upstream[];
  readCredentials(upstream: Upstream): UpstreamCredentials | undefined;
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function desiredFor(
  item: SetupUpstreamDeclaration,
  existing: Upstream | undefined,
): DesiredUpstream {
  const displayName = item.displayName ?? existing?.displayName;
  const description = item.description ?? existing?.description;
  const metadata = item.metadata ?? existing?.metadata;
  const defaultRules = item.defaultRules ?? existing?.defaultRules ?? (existing === undefined ? structuredClone([...DEFAULT_UPSTREAM_RULES]) : []);
  return {
    url: item.url,
    ...(item.transport === 'stdio' ? { transport: 'stdio', stdio: item.stdio! } : {}),
    allowPrivateNetwork: item.allowPrivateNetwork ?? existing?.allowPrivateNetwork ?? false,
    ...(displayName === undefined ? {} : { displayName }),
    ...(description === undefined ? {} : { description }),
    ...(metadata === undefined ? {} : { metadata }),
    defaultRules,
  };
}

function credentialPlan(
  item: SetupUpstreamDeclaration,
  stored: UpstreamCredentials | undefined,
  urlChanged: boolean,
): CredentialPlan {
  if (item.credentials !== undefined) {
    return !urlChanged && stored !== undefined &&
      canonicalJson(item.transport === 'stdio' ? normalizedStdioCredentials(stored) : stored) ===
        canonicalJson(item.transport === 'stdio' ? normalizedStdioCredentials(item.credentials) : item.credentials)
      ? 'keep'
      : 'provided';
  }
  if (stored !== undefined) {
    if (!urlChanged) return 'keep';
    return item.credentialsRequired ? 'required' : 'remove';
  }
  return item.credentialsRequired ? 'required' : 'none';
}

function planItem(item: SetupUpstreamDeclaration, context: SetupPlanContext): SetupPlanItem {
  const matches = context.upstreams.filter((upstream) => upstream.alias === item.alias);
  if (matches.length > 1) throw new SetupError('setup.alias_ambiguous', 409);
  const existing = matches[0];
  if (existing !== undefined && (existing.transport ?? 'http') !== (item.transport ?? 'http')) throw new SetupError('setup.transport_conflict', 409);
  const desired = desiredFor(item, existing);

  if (existing === undefined) {
    const credentials = credentialPlan(item, undefined, false);
    const changes: SetupField[] = item.transport === 'stdio' ? ['stdio'] : ['url', 'allowPrivateNetwork'];
    if (desired.displayName !== undefined) changes.push('displayName');
    if (desired.description !== undefined) changes.push('description');
    if (desired.metadata !== undefined) changes.push('metadata');
    if ((desired.defaultRules?.length ?? 0) > 0) changes.push('defaultRules');
    if (credentials !== 'none') changes.push('credentials');
    return { alias: item.alias, action: 'create', changes, desired, credentials,
      ...(item.transport === 'stdio' ? { configFiles: filePlan(item, undefined, credentials) } : {}),
      ...(item.credentialFields === undefined ? {} : { credentialFields: item.credentialFields }) };
  }

  const changes: SetupField[] = [];
  if (canonicalJson(existing.defaultRules ?? []) !== canonicalJson(desired.defaultRules ?? [])) changes.push('defaultRules');
  const stdioChanged = item.transport === 'stdio' && canonicalJson(existing.stdio) !== canonicalJson(desired.stdio);
  const urlChanged = existing.url !== desired.url || stdioChanged;
  if (stdioChanged) changes.push('stdio');
  else if (urlChanged) changes.push('url');
  if (existing.allowPrivateNetwork !== desired.allowPrivateNetwork) changes.push('allowPrivateNetwork');
  if (existing.displayName !== desired.displayName) changes.push('displayName');
  if (existing.description !== desired.description) changes.push('description');
  if (canonicalJson(existing.metadata ?? null) !== canonicalJson(desired.metadata ?? null)) {
    changes.push('metadata');
  }
  const stored = existing.credentials === undefined ? undefined : context.readCredentials(existing);
  let credentials = credentialPlan(item, stored === undefined ? undefined : withoutFileDates(stored), urlChanged);
  if (stdioChanged && stored !== undefined && item.credentials === undefined) credentials = 'required';
  if (item.transport === 'stdio' && item.credentials === undefined && (item.credentialFields ?? []).some((field) => !stdioCredentialFields(stored).includes(field))) credentials = 'required';
  const credentialFields = item.credentialFields ?? (item.transport === 'stdio' && credentials === 'required' ? stdioCredentialFields(stored) : undefined);
  if (credentials === 'provided' || credentials === 'required' || credentials === 'remove') {
    changes.push('credentials');
  }
  return {
    alias: item.alias,
    action: changes.length === 0 ? 'unchanged' : 'update',
    upstreamId: existing.id,
    baseVersion: existing.version,
    previousDefaultRules: existing.defaultRules ?? [],
    changes,
    desired,
    credentials,
    ...(item.transport === 'stdio' ? { configFiles: filePlan({ ...item, ...(credentialFields === undefined ? {} : { credentialFields }) }, stored, credentials) } : {}),
    ...(credentialFields === undefined ? {} : { credentialFields }),
  };
}

export function stdioCredentialFields(value?: UpstreamCredentials): string[] {
  return [...Object.keys(value?.env ?? {}).map((key) => `env:${key}`), ...Object.keys(value?.files ?? {}).map((key) => `file:${key}`)];
}
function withoutFileDates({ fileUpdatedAt: _dates, ...value }: UpstreamCredentials): UpstreamCredentials { return value; }
function normalizedStdioCredentials(value: UpstreamCredentials): UpstreamCredentials {
  return { ...(Object.keys(value.env ?? {}).length === 0 ? {} : { env: value.env }),
    ...(Object.keys(value.files ?? {}).length === 0 ? {} : { files: value.files }) };
}
function filePlan(item: SetupUpstreamDeclaration, stored: UpstreamCredentials | undefined, credential: CredentialPlan): NonNullable<SetupPlanItem['configFiles']> {
  const requested = new Set([...Object.keys(item.credentials?.files ?? {}), ...(item.credentialFields ?? []).filter((field) => field.startsWith('file:')).map((field) => field.slice(5))]);
  const names = new Set([...requested, ...Object.keys(stored?.files ?? {})]);
  return [...names].sort().map((name) => ({ name, status: credential === 'keep' ? 'keep' :
    credential === 'remove' ? 'remove' : requested.has(name) ? (item.credentials?.files?.[name] === undefined ? 'required' : 'provided') : 'remove' }));
}

export function computeSetupPlan(
  declaration: SetupDeclaration,
  context: SetupPlanContext,
): SetupPlan {
  const items = declaration.upstreams.map((item) => planItem(item, context));
  const digest = createHash('sha256')
    .update(canonicalJson({ source: declaration.source, items }))
    .digest('hex');
  return { items, digest };
}
