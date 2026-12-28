import type { UpstreamDefaultRule } from '@approval-mcp/contracts';

export type SetupAction = 'create' | 'update' | 'unchanged';
export type SetupCredentialPlan = 'none' | 'provided' | 'keep' | 'required' | 'remove';
export type SetupField =
  | 'url' | 'allowPrivateNetwork' | 'displayName' | 'description'
  | 'metadata' | 'credentials' | 'stdio' | 'defaultRules';
export type SetupValueField = Exclude<SetupField, 'credentials' | 'defaultRules'>;

export interface SetupUpstreamValues {
  url: string;
  transport?: 'stdio';
  stdio?: { command: string; args: string[]; cwd?: string };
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
  desired: SetupUpstreamValues;
  credentials: SetupCredentialPlan;
  credentialFields?: string[];
  configFiles?: { name: string; status: 'provided' | 'keep' | 'required' | 'remove' }[];
  /** The address an URL change replaces; only the authenticated approval view carries it. */
  previousUrl?: string;
  previousDefaultRules?: UpstreamDefaultRule[];
  inheritingProfiles?: { id: string; name: string }[];
}

export function defaultRuleChanges(before: readonly UpstreamDefaultRule[], after: readonly UpstreamDefaultRule[]) {
  const keys = new Set([...before, ...after].map((rule) => rule.toolName));
  return [...keys].flatMap((toolName) => {
    const previous = before.find((rule) => rule.toolName === toolName);
    const next = after.find((rule) => rule.toolName === toolName);
    return JSON.stringify(previous) === JSON.stringify(next) ? [] : [{ toolName, before: previous, after: next }];
  });
}

export interface SetupRequestView {
  id: string;
  source: string;
  /** Label of the client token the request was submitted with (verified). */
  requestedWith: string;
  createdAt: string;
  expiresAt: string;
  planDigest: string;
  items: SetupPlanItem[];
}

/** A value shown on the approval page; booleans are left for the page to translate. */
export type SetupDisplayValue = string | boolean;

export interface SetupValueRow {
  field: SetupValueField;
  value: SetupDisplayValue;
  changed: boolean;
  /** The replaced address, shown for an URL change of an existing upstream. */
  before?: string;
}

const VALUE_FIELDS: readonly SetupValueField[] = [
  'url', 'allowPrivateNetwork', 'displayName', 'description', 'metadata',
];

function displayValue(values: SetupUpstreamValues, field: SetupValueField): SetupDisplayValue | undefined {
  switch (field) {
    case 'stdio': return values.stdio === undefined ? undefined : JSON.stringify(values.stdio, null, 2);
    case 'url': return values.transport === 'stdio' ? undefined : values.url;
    case 'allowPrivateNetwork': return values.transport === 'stdio' ? undefined : values.allowPrivateNetwork;
    case 'displayName': return values.displayName;
    case 'description': return values.description;
    case 'metadata': {
      const entries = Object.entries(values.metadata ?? {});
      return entries.length === 0
        ? undefined
        : entries.map(([key, value]) => `${key}=${value}`).join(', ');
    }
  }
}

/** Every value the operator approves for one upstream, marking the changed ones. */
export function valueRows(item: SetupPlanItem): SetupValueRow[] {
  const rows: SetupValueRow[] = [];
  for (const field of [...VALUE_FIELDS, 'stdio'] as const) {
    const value = displayValue(item.desired, field);
    if (value === undefined) continue;
    const before = field === 'url' ? item.previousUrl : undefined;
    rows.push({ field, value, changed: item.changes.includes(field), ...(before === undefined ? {} : { before }) });
  }
  return rows;
}

export function requiredCredentialAliases(items: readonly SetupPlanItem[]): string[] {
  return items.filter((item) => item.credentials === 'required').map((item) => item.alias);
}

/** Reads an operator-entered value; aliases such as `constructor` must not hit `Object.prototype`. */
export function enteredValue(entered: Readonly<Record<string, string>>, alias: string): string {
  return Object.hasOwn(entered, alias) ? entered[alias] ?? '' : '';
}

export function approvalCredentials(
  items: readonly SetupPlanItem[],
  entered: Readonly<Record<string, string>>,
): Record<string, SetupCredentials> | undefined {
  const result: Record<string, SetupCredentials> = {};
  for (const item of items) {
    const fields = credentialInputs(item);
    if (fields.length === 0) continue;
    const values = fields.map((field) => {
      const value = enteredValue(entered, credentialInputKey(item.alias, field));
      return item.desired.transport === 'stdio' ? value : value.trim();
    });
    if (item.credentials === 'none' && values.every((value) => value === '')) continue;
    if (values.some((value, index) => value === '' && !(item.desired.transport === 'stdio' &&
      fields[index]!.startsWith('file:') && Object.hasOwn(entered, credentialInputKey(item.alias, fields[index]!))))) return undefined;
    const credentials: SetupCredentials = {};
    fields.forEach((field, index) => {
      if (item.desired.transport === 'stdio') {
        if (field.startsWith('file:')) credentials.files = { ...credentials.files, [field.slice(5)]: values[index]! };
        else credentials.env = { ...credentials.env, [field.slice(4)]: values[index]! };
      } else if (field.toLowerCase() === 'authorization') credentials.authorization = values[index]!;
      else credentials.headers = { ...credentials.headers, [field]: values[index]! };
    });
    Object.defineProperty(result, item.alias, {
      value: credentials,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

export function credentialInputs(item: SetupPlanItem): string[] {
  return item.credentials === 'required' || (item.credentials === 'none' && item.action !== 'unchanged')
    ? item.credentialFields ?? (item.desired.transport === 'stdio' ? [] : ['Authorization']) : [];
}

export function credentialInputKey(alias: string, field: string): string {
  return field.toLowerCase() === 'authorization' ? alias : JSON.stringify([alias, field.startsWith('env:') || field.startsWith('file:') ? field : field.toLowerCase()]);
}

export interface SetupCredentials { authorization?: string; headers?: Record<string, string>; env?: Record<string, string>; files?: Record<string, string> }

export function warnsAboutPrivateNetwork(item: SetupPlanItem): boolean {
  return item.action !== 'unchanged' &&
    item.desired.allowPrivateNetwork &&
    item.changes.includes('allowPrivateNetwork');
}
