import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { JsonValue, Upstream, UpstreamId } from '@approval-mcp/contracts';
import {
  createConfigStateStore,
  createNodeFileOperations,
  type StateStoreFileOperations,
} from '@approval-mcp/state-store';
import { CredentialVault } from '@approval-mcp/upstream';
import { afterEach, describe, expect, it } from 'vitest';

import { registerUpstreamRoutes } from '../admin/upstream-routes.js';
import { buildServerApp } from '../app.js';
import { InMemoryRecoveryRepository, RecoveryService } from '../recovery-service.js';
import { InMemorySessionRepository, SessionService } from '../session-store.js';
import { registerSetupRoutes } from './setup-routes.js';
import {
  DECIDED_SETUP_RETENTION_MS,
  MAX_PENDING_SETUP_REQUESTS_PER_TOKEN,
  SETUP_REQUEST_LIFETIME_MS,
  SetupService,
} from './setup-service.js';

const SECRET = 'Bearer secret-token-123';
const TOKENS: Record<string, { id: string; label: string }> = {
  'token-a': { id: 'a', label: 'Agent A' },
  'token-b': { id: 'b', label: 'Agent B' },
};
const apps: Awaited<ReturnType<typeof buildServerApp>>[] = [];

it('supports stdio setup with encrypted files, explicit execution consent, redacted preview and idempotent rerun', async () => {
  const calls: any[] = [];
  const f = await fixture({ probe: async (input) => { calls.push(input); return { status: 'ok', toolCount: 1 }; } });
  const declaration = { source: 'k8s-workspace', upstreams: [{ alias: 'kubernetes', transport: 'stdio',
    stdio: { command: '/usr/local/bin/kubernetes-mcp-server', args: ['--config', '{{file:config.toml}}'] },
    credentials: { files: { 'config.toml': 'kubeconfig="{{file:kubeconfig}}"\n', kubeconfig: 'never-show-this-kube-token\n' } },
  }] };
  const submitted = await f.app.inject({ method: 'POST', url: '/api/setup/requests', headers: { authorization: 'Bearer token-a' }, payload: declaration });
  expect(submitted.statusCode).toBe(202);
  expect(calls).toHaveLength(0);
  const id = submitted.json().requestId;
  const preview = await f.app.inject({ method: 'GET', url: `/api/setup/requests/${id}`, headers: f.authHeaders });
  expect(preview.body).not.toContain('never-show-this-kube-token');
  expect(preview.json().items[0]).toMatchObject({ desired: { transport: 'stdio', stdio: declaration.upstreams[0].stdio },
    configFiles: [{ name: 'config.toml', status: 'provided' }, { name: 'kubeconfig', status: 'provided' }] });
  const planDigest = preview.json().planDigest;
  const blocked = await f.app.inject({ method: 'POST', url: `/api/setup/requests/${id}/verify`, headers: f.authHeaders, payload: { planDigest } });
  expect(blocked.statusCode).toBe(400);
  expect(calls).toHaveLength(0);
  const verified = await f.app.inject({ method: 'POST', url: `/api/setup/requests/${id}/verify`, headers: f.authHeaders,
    payload: { planDigest, allowProcessExecution: true } });
  expect(verified.statusCode).toBe(200);
  expect(calls[0]).toMatchObject({ transport: 'stdio', credentials: declaration.upstreams[0].credentials });
  const applied = await f.app.inject({ method: 'POST', url: `/api/setup/requests/${id}/approve`, headers: f.authHeaders,
    payload: { planDigest, verificationId: verified.json().verificationId, passkey: {} } });
  expect(applied.statusCode).toBe(200);
  const stored = f.upstreams()[0]!;
  expect(JSON.stringify(stored)).not.toContain('never-show-this-kube-token');
  expect(f.vault.decrypt(stored.id, stored.credentials!).files).toEqual(declaration.upstreams[0].credentials.files);
  const repeated = await f.app.inject({ method: 'POST', url: '/api/setup/requests', headers: { authorization: 'Bearer token-a' }, payload: declaration });
  expect(repeated.statusCode).toBe(200);
  expect(repeated.json().status).toBe('unchanged');
});

it('collects missing stdio file credentials in the admin browser without exposing them in the plan', async () => {
  const f = await fixture();
  const request = await f.setup.submit({ source: 'k8s', upstreams: [{ alias: 'local', transport: 'stdio',
    stdio: { command: 'node', args: ['{{file:kubeconfig}}'] }, credentialFields: ['file:kubeconfig'], credentialsRequired: true,
  }] }, { id: 'a', label: 'Agent A' });
  if (request.status !== 'pending') throw new Error('Expected pending');
  const preview = f.setup.pending(request.requestId);
  expect(preview.items[0]?.configFiles).toEqual([{ name: 'kubeconfig', status: 'required' }]);
  const credentials = { local: { files: { kubeconfig: 'operator-entered-secret\n' } } };
  const verified = await f.setup.verify(request.requestId, { planDigest: preview.planDigest, credentials, allowProcessExecution: true });
  await f.setup.approve(request.requestId, { planDigest: preview.planDigest, credentials, verificationId: verified.verificationId });
  expect(f.vault.decrypt(f.upstreams()[0]!.id, f.upstreams()[0]!.credentials!).files?.kubeconfig).toBe('operator-entered-secret\n');
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** File operations whose durable append can be held, to keep a write in flight. */
function gatedFiles() {
  const node = createNodeFileOperations();
  let gate: Promise<void> | undefined;
  let release = () => {};
  const files: StateStoreFileOperations = {
    ...node,
    appendDurable: async (path, contents) => {
      if (gate !== undefined) await gate;
      await node.appendDurable(path, contents);
    },
  };
  return {
    files,
    hold: () => { gate = new Promise((resolve) => { release = resolve; }); },
    release: () => { gate = undefined; release(); },
  };
}

async function fixture(options: { passkeyAdminId?: string; probe?: ConstructorParameters<typeof SetupService>[0]['probe']; singleUse?: boolean } = {}) {
  const io = gatedFiles();
  const store = await createConfigStateStore(await mkdtemp(join(tmpdir(), 'approval-setup-')), io.files);
  const sessions = new SessionService(new InMemorySessionRepository());
  const session = await sessions.create('admin');
  const vault = new CredentialVault(Buffer.alloc(32, 7));
  let clock = new Date('2026-11-06T10:00:00.000Z');
  let upstreamChanges = 0;
  const claimed = new Map<string, string>();
  const completed = new Set<string>();
  const passkeys = {
    bootstrapOptions: async () => ({}),
    verifyBootstrap: async () => ({ adminId: 'admin' }),
    loginOptions: async () => ({}),
    verifyLogin: async () => ({ adminId: options.passkeyAdminId ?? 'admin' }),
  };
  const app = await buildServerApp({
    auth: {
      passkeys,
      sessions,
      recovery: new RecoveryService(new InMemoryRecoveryRepository()),
      secureCookies: true,
    },
  });
  const setup = new SetupService({
    state: store,
    credentialVault: vault,
    publicOrigin: 'http://localhost:3000',
    onUpstreamsChanged: async () => { upstreamChanges += 1; },
    now: () => clock,
    probe: options.probe ?? (async () => ({ status: 'ok', toolCount: 2 })),
    claimRequest: async (requester, digest) => {
      const previous = claimed.get(requester.id);
      if (previous !== undefined && previous !== digest) return false;
      claimed.set(requester.id, digest);
      return true;
    },
  });
  await registerSetupRoutes(app, {
    setup,
    passkeys,
    sessions,
    authenticateRequester: async (token) => {
      const record = Object.hasOwn(TOKENS, token) ? TOKENS[token] : undefined;
      return record === undefined || completed.has(record.id) ? undefined : { ...record, ...(options.singleUse ? { singleUse: true } : {}) };
    },
    completeRequester: async (requester) => { completed.add(requester.id); },
  });
  await registerUpstreamRoutes(app, { sessions, state: store, credentialVault: vault });
  apps.push(app);
  const authHeaders = {
    cookie: `amcp_admin=${session.plaintext}`,
    'x-csrf-token': session.csrfToken,
  };
  return {
    app,
    setup,
    store,
    vault,
    io,
    authHeaders,
    advance: (ms: number) => { clock = new Date(clock.getTime() + ms); },
    upstreamChanges: () => upstreamChanges,
    upstreams: () => store.read((state) =>
      Object.values(state.upstreams).map((value) => value as unknown as Upstream)),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

const jira = { alias: 'jira', url: 'https://jira.example.com/mcp', displayName: 'Jira' };

function submit(f: Fixture, upstreams: unknown[], token = 'token-a') {
  return f.app.inject({
    method: 'POST',
    url: '/api/setup/requests',
    headers: { authorization: `Bearer ${token}` },
    payload: { source: 'usy_smarta_agentg01', upstreams },
  });
}

function status(f: Fixture, id: string, token = 'token-a') {
  return f.app.inject({
    method: 'GET',
    url: `/api/setup/requests/${id}/status`,
    headers: { authorization: `Bearer ${token}` },
  });
}

/** The admin's approval view, which carries the plan digest the approval is bound to. */
async function view(f: Fixture, id: string) {
  return f.app.inject({ method: 'GET', url: `/api/setup/requests/${id}`, headers: { cookie: f.authHeaders.cookie } });
}

async function digest(f: Fixture, id: string): Promise<string> {
  return (await view(f, id)).json().planDigest;
}

async function approve(f: Fixture, id: string, body: Record<string, unknown>) {
  const verification = await f.app.inject({ method: 'POST', url: `/api/setup/requests/${id}/verify`,
    headers: f.authHeaders, payload: { planDigest: body.planDigest, credentials: body.credentials } });
  return f.app.inject({
    method: 'POST',
    url: `/api/setup/requests/${id}/approve`,
    headers: f.authHeaders,
    payload: { passkey: { id: 'passkey' }, verificationId: verification.json().verificationId, ...body },
  });
}

/** Submits and approves in one step, returning the approval response. */
async function apply(f: Fixture, upstreams: unknown[], body: Record<string, unknown> = {}) {
  const id: string = (await submit(f, upstreams)).json().requestId;
  return approve(f, id, { planDigest: await digest(f, id), ...body });
}

async function seed(f: Fixture, upstream: Partial<Upstream> & { id: string }) {
  const now = new Date().toISOString();
  const record = {
    alias: 'jira', url: 'https://jira.example.com/mcp', allowPrivateNetwork: false,
    schemaVersion: 1, createdAt: now, updatedAt: now, version: 1, ...upstream,
  };
  await f.store.mutate({ type: 'record.upserted', collection: 'upstreams', id: record.id, value: record as unknown as JsonValue });
  return record as Upstream;
}

describe('declarative upstream setup API', () => {
  it('discovers all selected ready connections, including unchanged ones, without attesting or persisting the plan', async () => {
    const calls: unknown[] = [];
    const f = await fixture({ probe: async (input) => { calls.push(input); return { status: 'ok', toolCount: 2,
      tools: [{ name: 'declared' }, { name: 'catalog_only', description: 'Not present in the declaration' }] }; } });
    await seed(f, { id: 'existing', displayName: 'Jira' });
    const id = (await submit(f, [jira, { alias: 'mail', url: 'https://mail.example/mcp', credentialsRequired: true }])).json().requestId;
    const proposal = (await view(f, id)).json();
    expect(proposal.items[0].action).toBe('unchanged');
    const url = `/api/setup/requests/${id}/discover`;
    const payload = { planDigest: proposal.planDigest, aliases: ['jira'] };
    expect((await f.app.inject({ method: 'POST', url, payload })).statusCode).toBe(401);
    expect((await f.app.inject({ method: 'POST', url, payload, headers: { authorization: 'Bearer token-a' } })).statusCode).toBe(401);
    expect((await f.app.inject({ method: 'POST', url, payload, headers: { cookie: f.authHeaders.cookie } })).statusCode).toBe(403);
    expect(calls).toHaveLength(0);
    const discovered = await f.app.inject({ method: 'POST', url, payload, headers: f.authHeaders });
    expect(discovered.statusCode).toBe(200);
    expect(discovered.headers['cache-control']).toBe('no-store');
    expect(discovered.json().results[0].tools).toHaveLength(2);
    expect(discovered.body).not.toContain('verificationId');
    expect(f.upstreams()).toHaveLength(1);
    expect(f.upstreamChanges()).toBe(0);
    expect((await digest(f, id))).toBe(proposal.planDigest);
    await expect(f.setup.approve(id, { planDigest: proposal.planDigest, credentials: { mail: { authorization: SECRET } } })).rejects.toMatchObject({ code: 'setup.verification_required' });
    expect(calls).toHaveLength(1);
    for (const aliases of [['unknown'], ['jira', 'jira'], []]) {
      expect((await f.app.inject({ method: 'POST', url, payload: { ...payload, aliases }, headers: f.authHeaders })).statusCode).toBe(400);
    }
    expect((await f.app.inject({ method: 'POST', url, payload: { ...payload, planDigest: 'old' }, headers: f.authHeaders })).statusCode).toBe(409);
    expect(calls).toHaveLength(1);
  });

  it('keeps failed discovery non-destructive, requires stdio consent and uses entered credentials without leaking them', async () => {
    const calls: any[] = [];
    const f = await fixture({ probe: async (input) => { calls.push(input); return { status: 'error', code: 'connection_failed' }; } });
    const id = (await submit(f, [{ alias: 'local', transport: 'stdio', stdio: { command: 'node', args: [] },
      credentialFields: ['env:TOKEN'], credentialsRequired: true,
      defaultRules: [{ toolName: 'declared_tool', outcome: 'require_approval' }] }])).json().requestId;
    const planDigest = await digest(f, id);
    const credentials = { local: { env: { TOKEN: SECRET } } };
    const url = `/api/setup/requests/${id}/discover`;
    const payload = { planDigest, aliases: ['local'], credentials };
    expect((await f.app.inject({ method: 'POST', url, payload, headers: f.authHeaders })).json().error.code).toBe('setup.execution_confirmation_required');
    expect(calls).toHaveLength(0);
    const discovered = await f.app.inject({ method: 'POST', url, payload: { ...payload, allowProcessExecution: true }, headers: f.authHeaders });
    expect(discovered.statusCode).toBe(200);
    expect(discovered.json().results).toEqual([{ alias: 'local', status: 'error', code: 'connection_failed' }]);
    expect(discovered.body).not.toContain(SECRET);
    expect(calls[0].credentials).toEqual(credentials.local);
    expect((await view(f, id)).json().items[0].desired.defaultRules[0].toolName).toBe('declared_tool');
    expect(f.upstreams()).toHaveLength(0);
    expect((await status(f, id)).body).not.toContain('tools');
  });
  it('edits only the admin proposal, binds verification to its new digest and retains original submission idempotency', async () => {
    const f = await fixture();
    const submitted = await submit(f, [jira]);
    const id = submitted.json().requestId;
    const original = (await view(f, id)).json();
    const verify = (planDigest: string) => f.app.inject({ method: 'POST', url: `/api/setup/requests/${id}/verify`, headers: f.authHeaders, payload: { planDigest } });
    const verified = (await verify(original.planDigest)).json();
    const edit = (payload: unknown, headers = f.authHeaders) => f.app.inject({ method: 'PUT', url: `/api/setup/requests/${id}/rules`, headers, payload });
    const payload = { planDigest: original.planDigest, changes: [{ alias: 'jira', defaultRules: [{ toolName: 'write', outcome: 'deny' }] }] };
    expect((await edit(payload, { cookie: '', 'x-csrf-token': '' })).statusCode).toBe(401);
    expect((await edit(payload, { cookie: f.authHeaders.cookie, 'x-csrf-token': '' })).statusCode).toBe(403);
    const edited = await edit(payload);
    expect(edited.statusCode).toBe(200);
    const proposal = edited.json();
    expect(proposal.planDigest).not.toBe(original.planDigest);
    expect(proposal.items[0].desired.defaultRules).toEqual([{ toolName: 'write', outcome: 'deny', enabled: true, predicates: [] }]);
    expect(f.upstreams()).toHaveLength(0);
    expect((await submit(f, [jira])).json().requestId).toBe(id);
    expect((await verify(original.planDigest)).statusCode).toBe(409);
    expect((await edit(payload)).statusCode).toBe(409);
    const staleApproval = await f.app.inject({ method: 'POST', url: `/api/setup/requests/${id}/approve`, headers: f.authHeaders,
      payload: { passkey: {}, planDigest: proposal.planDigest, verificationId: verified.verificationId } });
    expect(staleApproval.json().error.code).toBe('setup.verification_required');
    expect((await approve(f, id, { planDigest: proposal.planDigest })).statusCode).toBe(200);
    expect(f.upstreams()[0]?.defaultRules).toEqual(proposal.items[0].desired.defaultRules);
    expect((await edit({ ...payload, planDigest: proposal.planDigest })).statusCode).toBe(404);
  });

  it('reviews the previous defaults and inheriting profiles only in the authenticated admin view', async () => {
    const f = await fixture();
    const baseline = [{ outcome: 'require_approval' as const, predicates: [], enabled: true }];
    await seed(f, { id: 'existing', defaultRules: baseline });
    await f.store.mutate({ type: 'records.batch', operations: [
      { type: 'record.upserted', collection: 'profiles', id: 'inherited', value: { id: 'inherited', name: 'Inherited profile' } },
      { type: 'record.upserted', collection: 'profiles', id: 'custom', value: { id: 'custom', name: 'Own profile' } },
      { type: 'record.upserted', collection: 'profiles', id: 'implicit', value: { id: 'implicit', name: 'Default inheritance' } },
      { type: 'record.upserted', collection: 'profiles', id: 'disabled', value: { id: 'disabled', name: 'Disabled profile' } },
      { type: 'record.upserted', collection: 'profiles', id: 'legacy', value: { id: 'legacy', name: 'Legacy own rules' } },
      { type: 'record.upserted', collection: 'profileUpstreams', id: 'binding-1', value: { profileId: 'inherited', upstreamId: 'existing', mode: 'inherit' } },
      { type: 'record.upserted', collection: 'profileUpstreams', id: 'binding-2', value: { profileId: 'custom', upstreamId: 'existing', mode: 'custom' } },
      { type: 'record.upserted', collection: 'profileUpstreams', id: 'binding-3', value: { profileId: 'disabled', upstreamId: 'existing', mode: 'disabled' } },
      { type: 'record.upserted', collection: 'profileRules', id: 'legacy-rule', value: { profileId: 'legacy', upstreamId: 'existing', outcome: 'deny', enabled: false } },
    ] });
    const submitted = await submit(f, [{ ...jira, defaultRules: [] }]);
    const id = submitted.json().requestId;
    const proposal = (await view(f, id)).json();
    expect(proposal.items[0]).toMatchObject({ previousDefaultRules: baseline, inheritingProfiles: [
      { id: 'inherited', name: 'Inherited profile' }, { id: 'implicit', name: 'Default inheritance' },
    ] });
    const newRequest = await submit(f, [{ ...jira, alias: 'new_jira', url: 'https://new.example.test/mcp' }]);
    const newProposal = (await view(f, newRequest.json().requestId)).json();
    expect(newProposal.items[0].action).toBe('create');
    expect(newProposal.items[0].inheritingProfiles.map((profile: { id: string }) => profile.id))
      .toEqual(['inherited', 'custom', 'implicit', 'disabled', 'legacy']);
    for (const response of [submitted, await status(f, id)]) {
      expect(response.body).not.toContain('previousDefaultRules');
      expect(response.body).not.toContain('Inherited profile');
    }
    const edit = (changes: unknown) => f.app.inject({ method: 'PUT', url: `/api/setup/requests/${id}/rules`, headers: f.authHeaders,
      payload: { planDigest: proposal.planDigest, changes } });
    for (const changes of [
      [{ alias: 'unknown', defaultRules: [] }],
      [{ alias: 'jira', defaultRules: [{ outcome: 'allow' }, { outcome: 'deny' }] }],
      [{ alias: 'jira', defaultRules: [] }, { alias: 'jira', defaultRules: [] }],
      [{ alias: 'jira', defaultRules: [], credentials: {} }],
      [{ alias: 'jira', defaultRules: [{ outcome: 'allow', predicates: [{ path: 'x', operator: 'invalid' }] }] }],
    ]) expect((await edit(changes)).statusCode).toBe(400);
    expect((await view(f, id)).json().planDigest).toBe(proposal.planDigest);
    expect(f.upstreams()[0]?.defaultRules).toEqual(baseline);
  });

  it('does not let an in-flight verification attest a subsequently edited proposal', async () => {
    let begin!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { begin = resolve; });
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const f = await fixture({ probe: async () => { begin(); await gate; return { status: 'ok', toolCount: 1 }; } });
    const id = (await submit(f, [jira])).json().requestId;
    const originalDigest = await digest(f, id);
    const pending = f.setup.verify(id, { planDigest: originalDigest });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'setup.plan_mismatch' });
    await started;
    const edited = await f.setup.editRules(id, { planDigest: originalDigest, changes: [{ alias: 'jira', defaultRules: [] }] });
    finish();
    await rejected;
    await expect(f.setup.approve(id, { planDigest: edited.planDigest, credentials: undefined })).rejects.toMatchObject({ code: 'setup.verification_required' });
    expect(f.upstreams()).toHaveLength(0);
  });

  it('keeps a no-op review verified but rejects stale or expired drafts and requester-token edits', async () => {
    const f = await fixture();
    const originalRules = [{ outcome: 'require_approval' as const, predicates: [], enabled: true }];
    const existing = await seed(f, { id: 'existing', defaultRules: originalRules });
    const id = (await submit(f, [{ ...jira, defaultRules: [] }])).json().requestId;
    const proposal = (await view(f, id)).json();
    const verification = await f.setup.verify(id, { planDigest: proposal.planDigest });
    const payload = { planDigest: proposal.planDigest, changes: [{ alias: 'jira', defaultRules: [] }] };
    const noop = await f.setup.editRules(id, payload);
    expect(noop.planDigest).toBe(proposal.planDigest);
    expect((await f.app.inject({ method: 'PUT', url: `/api/setup/requests/${id}/rules`, headers: { authorization: 'Bearer token-a' }, payload })).statusCode).toBe(401);
    await f.store.mutate({ type: 'record.upserted', collection: 'upstreams', id: 'existing', value: { ...existing, version: 2 } as unknown as JsonValue });
    await expect(f.setup.editRules(id, payload)).rejects.toMatchObject({ code: 'setup.plan_stale' });
    expect(f.upstreams()[0]?.defaultRules).toEqual(originalRules);
    f.advance(SETUP_REQUEST_LIFETIME_MS + 1);
    await expect(f.setup.editRules(id, payload)).rejects.toMatchObject({ code: 'setup.request_not_found' });
    await expect(f.setup.approve(id, { planDigest: noop.planDigest, verificationId: verification.verificationId, credentials: undefined })).rejects.toMatchObject({ code: 'setup.request_not_found' });

    const fresh = await fixture();
    const freshId = (await submit(fresh, [jira])).json().requestId;
    const freshDigest = await digest(fresh, freshId);
    const attested = await fresh.setup.verify(freshId, { planDigest: freshDigest });
    await fresh.setup.editRules(freshId, { planDigest: freshDigest, changes: [{ alias: 'jira', defaultRules: originalRules }] });
    await expect(fresh.setup.approve(freshId, { planDigest: freshDigest, verificationId: attested.verificationId, credentials: undefined })).resolves.toMatchObject({ status: 'applied' });
  });
  it('reviews, approves, persists and idempotently updates upstream default rules without assigning profiles', async () => {
    const f = await fixture();
    const defaultRules = [{ toolName: 'read', outcome: 'allow' }, { toolName: 'write', outcome: 'require_approval' }];
    const response = await submit(f, [{ ...jira, defaultRules }]);
    const id = response.json().requestId;
    expect(f.upstreams()).toHaveLength(0);
    const detail = (await view(f, id)).json();
    expect(detail.items[0].changes).toContain('defaultRules');
    expect(detail.items[0].desired.defaultRules).toEqual(defaultRules.map((rule) => ({ ...rule, predicates: [], enabled: true })));
    expect((await approve(f, id, { planDigest: detail.planDigest })).statusCode).toBe(200);
    expect(f.upstreams()[0]?.defaultRules).toEqual(detail.items[0].desired.defaultRules);
    expect(Object.keys(f.store.read((state) => state.profileRules))).toHaveLength(0);
    expect(Object.keys(f.store.read((state) => state.profileUpstreams))).toHaveLength(0);
    expect((await submit(f, [{ ...jira, defaultRules }])).json().status).toBe('unchanged');
    expect((await submit(f, [jira])).json().status).toBe('unchanged');
    expect((await apply(f, [{ ...jira, defaultRules: [] }])).statusCode).toBe(200);
    expect(f.upstreams()[0]?.defaultRules).toEqual([]);
  });
  it('limits single-use access to one declaration and completes only after the owner acknowledges a decision', async () => {
    const f = await fixture({ singleUse: true });
    const created = await submit(f, [jira]);
    const id = created.json().requestId;
    expect((await submit(f, [jira])).json().requestId).toBe(id);
    expect((await submit(f, [{ ...jira, url: 'https://different.example/mcp' }])).json().error.code).toBe('auth.setup_bound');
    const acknowledge = (token: string) => f.app.inject({ method: 'POST', url: `/api/setup/requests/${id}/acknowledge`, headers: { authorization: `Bearer ${token}` } });
    expect((await acknowledge('token-a')).statusCode).toBe(409);
    expect((await acknowledge('token-b')).statusCode).toBe(404);
    await f.setup.deny(id);
    expect((await status(f, id)).json().status).toBe('denied');
    expect((await acknowledge('token-a')).statusCode).toBe(200);
    expect((await status(f, id)).statusCode).toBe(401);
    expect((await submit(f, [jira])).statusCode).toBe(401);
    expect((await submit(f, [jira], 'token-b')).statusCode).toBe(202);
  });

  it('returns an acknowledgement handle for a single-use no-change setup and reuses it on retries', async () => {
    const f = await fixture({ singleUse: true });
    await seed(f, { id: 'existing', alias: jira.alias, url: jira.url, displayName: jira.displayName });
    const first = await submit(f, [jira]);
    expect(first.json()).toMatchObject({ status: 'unchanged', requestId: expect.any(String) });
    expect((await submit(f, [jira])).json().requestId).toBe(first.json().requestId);
    const ack = await f.app.inject({ method: 'POST', url: `/api/setup/requests/${first.json().requestId}/acknowledge`, headers: { authorization: 'Bearer token-a' } });
    expect(ack.statusCode).toBe(200);
    expect((await submit(f, [jira])).statusCode).toBe(401);
  });

  it('requires successful, fresh verification bound to the exact entered credentials', async () => {
    const calls: unknown[] = [];
    const f = await fixture({ probe: async (input) => { calls.push(input); return { status: 'ok', toolCount: 4 }; } });
    const id: string = (await submit(f, [{ ...jira, credentialFields: ['Authorization', 'X-API-Key'] }])).json().requestId;
    const planDigest = await digest(f, id);
    const credentials = { jira: { authorization: SECRET, headers: { 'X-API-Key': 'private-key' } } };
    const rawApprove = (verificationId?: string, entered = credentials) => f.app.inject({ method: 'POST',
      url: `/api/setup/requests/${id}/approve`, headers: f.authHeaders, payload: { planDigest, credentials: entered, verificationId, passkey: {} } });
    expect((await rawApprove()).json().error.code).toBe('setup.verification_required');
    const verification = await f.app.inject({ method: 'POST', url: `/api/setup/requests/${id}/verify`, headers: f.authHeaders, payload: { planDigest, credentials } });
    expect(verification.json()).toMatchObject({ results: [{ alias: 'jira', status: 'ok', toolCount: 4 }], verificationId: expect.any(String) });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ credentials: credentials.jira });
    expect(verification.body).not.toContain(SECRET);
    expect(verification.body).not.toContain('private-key');
    const ticket = verification.json().verificationId;
    expect((await rawApprove(ticket, { jira: { ...credentials.jira, authorization: 'Bearer changed' } })).json().error.code).toBe('setup.verification_required');
    f.advance(120_001);
    expect((await rawApprove(ticket)).json().error.code).toBe('setup.verification_required');
    const verified = await f.app.inject({ method: 'POST', url: `/api/setup/requests/${id}/verify`, headers: f.authHeaders, payload: { planDigest, credentials } });
    expect((await rawApprove(verified.json().verificationId)).statusCode).toBe(200);
    const stored = f.upstreams()[0]!;
    expect(f.vault.decrypt(stored.id, stored.credentials!)).toEqual(credentials.jira);
  });

  it('does not allow failed probes, unauthenticated probes, or client-token probes to approve a plan', async () => {
    const f = await fixture({ probe: async () => ({ status: 'error', code: 'auth_required' }) });
    const id: string = (await submit(f, [jira])).json().requestId;
    const planDigest = await digest(f, id);
    for (const headers of [{}, { authorization: 'Bearer token-a' }, { cookie: f.authHeaders.cookie }]) {
      expect((await f.app.inject({ method: 'POST', url: `/api/setup/requests/${id}/verify`, headers, payload: { planDigest } })).statusCode).toBeGreaterThanOrEqual(400);
    }
    const verified = await f.app.inject({ method: 'POST', url: `/api/setup/requests/${id}/verify`, headers: f.authHeaders, payload: { planDigest } });
    expect(verified.json()).toMatchObject({ results: [{ status: 'error', code: 'auth_required' }] });
    expect(verified.json().verificationId).toBeUndefined();
    expect((await approve(f, id, { planDigest })).json().error.code).toBe('setup.verification_required');
    expect(f.upstreams()).toHaveLength(0);
  });

  it('keeps the write queue available while a probe waits and discards results after denial', async () => {
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const began = new Promise<void>((resolve) => { started = resolve; });
    const f = await fixture({ probe: async () => { started(); await waiting; return { status: 'ok', toolCount: 0 }; } });
    const id: string = (await submit(f, [jira])).json().requestId;
    const planDigest = await digest(f, id);
    const pending = f.app.inject({ method: 'POST', url: `/api/setup/requests/${id}/verify`, headers: f.authHeaders, payload: { planDigest } });
    const result = pending.then((response) => response);
    await began;
    const busy = await f.app.inject({ method: 'POST', url: `/api/setup/requests/${id}/verify`, headers: f.authHeaders, payload: { planDigest } });
    expect(busy.statusCode).toBe(429);
    expect((await submit(f, [{ alias: 'other', url: 'https://other.example/mcp' }])).statusCode).toBe(202);
    await f.setup.deny(id);
    release();
    expect((await result).statusCode).toBe(404);
    expect(f.upstreams()).toHaveLength(0);
  });

  it('invalidates a verified plan when configuration changes before approval', async () => {
    const f = await fixture();
    const id: string = (await submit(f, [jira])).json().requestId;
    const planDigest = await digest(f, id);
    const verified = await f.app.inject({ method: 'POST', url: `/api/setup/requests/${id}/verify`, headers: f.authHeaders, payload: { planDigest } });
    await seed(f, { id: 'manual', alias: 'jira', url: 'https://manual.example/mcp' });
    const response = await f.app.inject({ method: 'POST', url: `/api/setup/requests/${id}/approve`, headers: f.authHeaders,
      payload: { planDigest, verificationId: verified.json().verificationId, passkey: {} } });
    expect(response.json().error.code).toBe('setup.plan_stale');
    expect(f.upstreams()[0]?.url).toBe('https://manual.example/mcp');
  });

  it('creates an upstream with credentials sent in the call after passkey approval', async () => {
    const f = await fixture();
    const created = await submit(f, [{ ...jira, credentials: { authorization: SECRET } }]);
    expect(created.statusCode).toBe(202);
    expect(created.body).not.toContain(SECRET);
    const { requestId, approvalUrl, items } = created.json();
    expect(approvalUrl).toBe(`http://localhost:3000/setup/requests/${requestId}`);
    expect(items).toEqual([{ alias: 'jira', action: 'create' }]);

    const pending = await view(f, requestId);
    expect(pending.statusCode).toBe(200);
    expect(pending.json()).toMatchObject({
      source: 'usy_smarta_agentg01',
      requestedWith: 'Agent A',
      items: [{ alias: 'jira', action: 'create', credentials: 'provided' }],
    });
    expect(pending.body).not.toContain(SECRET);

    const approved = await approve(f, requestId, { planDigest: pending.json().planDigest });
    expect(approved.statusCode).toBe(200);
    expect(approved.body).not.toContain(SECRET);
    expect(approved.json()).toMatchObject({ status: 'applied', results: [{ alias: 'jira', action: 'create' }] });

    const [stored] = f.upstreams();
    expect(stored).toMatchObject({ alias: 'jira', url: 'https://jira.example.com/mcp', displayName: 'Jira', managedBy: 'usy_smarta_agentg01', version: 1 });
    expect(f.vault.decrypt(stored!.id, stored!.credentials!)).toEqual({ authorization: SECRET });
    expect(f.upstreamChanges()).toBe(1);

    const progress = await status(f, requestId);
    expect(progress.json()).toEqual({
      status: 'applied',
      items: [{ alias: 'jira', action: 'create' }],
      results: [{ alias: 'jira', action: 'create' }],
    });
  });

  it('answers unchanged for a repeated declaration and creates no duplicate', async () => {
    const f = await fixture();
    await apply(f, [{ ...jira, credentials: { authorization: SECRET } }]);
    const again = await submit(f, [{ ...jira, credentials: { authorization: SECRET } }]);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ status: 'unchanged', items: [{ alias: 'jira', action: 'unchanged' }] });
    expect(f.upstreams()).toHaveLength(1);
  });

  it('requires the operator to enter credentials when the call does not carry them', async () => {
    const f = await fixture();
    const requestId: string = (await submit(f, [{ ...jira, credentialsRequired: true }])).json().requestId;
    const pending = (await view(f, requestId)).json();
    expect(pending.items[0]).toMatchObject({ credentials: 'required' });
    const planDigest = pending.planDigest;

    const missing = await approve(f, requestId, { planDigest });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe('setup.credentials_missing');
    expect(f.upstreams()).toHaveLength(0);

    const unexpected = await approve(f, requestId, { planDigest, credentials: { other: { authorization: SECRET } } });
    expect(unexpected.json().error.code).toBe('setup.credentials_unexpected');

    const entered = await approve(f, requestId, { planDigest, credentials: { jira: { authorization: SECRET } } });
    expect(entered.statusCode).toBe(200);
    expect(entered.body).not.toContain(SECRET);
    const [stored] = f.upstreams();
    expect(f.vault.decrypt(stored!.id, stored!.credentials!)).toEqual({ authorization: SECRET });
  });

  it('creates upstreams that need no credentials', async () => {
    const f = await fixture();
    const approved = await apply(f, [{ alias: 'k8s', url: 'http://k8s-mcp:8080/mcp', allowPrivateNetwork: true }]);
    expect(approved.statusCode).toBe(200);
    expect(f.upstreams()[0]).toMatchObject({ alias: 'k8s', allowPrivateNetwork: true });
    expect(f.upstreams()[0]).not.toHaveProperty('credentials');
  });

  it('does not carry stored credentials to a changed URL', async () => {
    const f = await fixture();
    await apply(f, [{ ...jira, credentials: { authorization: SECRET } }]);

    const movedId: string = (await submit(f, [{ ...jira, url: 'https://other.example.com/mcp' }])).json().requestId;
    const pending = (await view(f, movedId)).json();
    expect(pending.items[0]).toMatchObject({ action: 'update', credentials: 'remove', changes: ['url', 'credentials'] });
    await approve(f, movedId, { planDigest: pending.planDigest });
    const [stored] = f.upstreams();
    expect(stored).toMatchObject({ url: 'https://other.example.com/mcp', version: 2 });
    expect(stored).not.toHaveProperty('credentials');
  });

  it('rejects a plan that became stale before approval', async () => {
    const f = await fixture();
    const requestId: string = (await submit(f, [jira])).json().requestId;
    const planDigest = await digest(f, requestId);
    const manual = await seed(f, { id: 'manual', url: 'https://manual.example.com/mcp' });

    const stale = await approve(f, requestId, { planDigest });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('setup.plan_stale');
    expect(f.upstreams()).toEqual([manual]);
    expect((await status(f, requestId)).statusCode).toBe(404);
  });

  it('marks the request stale when the plan can no longer be computed', async () => {
    const f = await fixture();
    const requestId: string = (await submit(f, [jira])).json().requestId;
    const planDigest = await digest(f, requestId);
    await seed(f, { id: 'a' });
    await seed(f, { id: 'b' });
    const stale = await approve(f, requestId, { planDigest });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('setup.plan_stale');
  });

  it('keeps the plugin assigned in the admin UI', async () => {
    const f = await fixture();
    await seed(f, { id: 'u', pluginId: 'jira', pluginVersion: '1.0.0' });
    await apply(f, [{ ...jira, displayName: 'Jira (work)' }]);
    expect(f.upstreams()[0]).toMatchObject({ displayName: 'Jira (work)', pluginId: 'jira', pluginVersion: '1.0.0', version: 2 });
    const rejected = await submit(f, [{ ...jira, pluginId: 'jira' }]);
    expect(rejected.statusCode).toBe(400);
  });

  it('rejects a digest that differs from the presented plan', async () => {
    const f = await fixture();
    const created = await submit(f, [jira]);
    const wrong = await approve(f, created.json().requestId, { planDigest: '0'.repeat(64) });
    expect(wrong.statusCode).toBe(409);
    expect(wrong.json().error.code).toBe('setup.plan_mismatch');
  });

  it('requires an admin session, CSRF, and the same admin passkey', async () => {
    const f = await fixture({ passkeyAdminId: 'someone-else' });
    const requestId: string = (await submit(f, [jira])).json().requestId;
    const planDigest = await digest(f, requestId);
    expect((await f.app.inject({ method: 'GET', url: `/api/setup/requests/${requestId}` })).statusCode).toBe(401);
    const noCsrf = await f.app.inject({
      method: 'POST', url: `/api/setup/requests/${requestId}/approve`,
      headers: { cookie: f.authHeaders.cookie }, payload: { planDigest, passkey: {} },
    });
    expect(noCsrf.statusCode).toBe(403);
    const otherAdmin = await approve(f, requestId, { planDigest });
    expect(otherAdmin.statusCode).toBe(403);
    expect(f.upstreams()).toHaveLength(0);
  });

  it('denies and expires requests', async () => {
    const f = await fixture();
    const denied = await submit(f, [jira]);
    const deny = await f.app.inject({ method: 'POST', url: `/api/setup/requests/${denied.json().requestId}/deny`, headers: f.authHeaders });
    expect(deny.json()).toEqual({ status: 'denied' });
    expect((await status(f, denied.json().requestId)).json().status).toBe('denied');

    const expiring: string = (await submit(f, [{ ...jira, displayName: 'Other' }])).json().requestId;
    const planDigest = await digest(f, expiring);
    f.advance(SETUP_REQUEST_LIFETIME_MS + 1);
    expect((await status(f, expiring)).statusCode).toBe(404);
    expect((await approve(f, expiring, { planDigest })).statusCode).toBe(404);
  });

  it('accepts only JSON and validates the declaration', async () => {
    const f = await fixture();
    const form = await f.app.inject({
      method: 'POST', url: '/api/setup/requests',
      headers: { 'content-type': 'text/plain', authorization: 'Bearer token-a' }, payload: 'source=x',
    });
    expect(form.statusCode).toBe(415);
    const invalid = await submit(f, [{ alias: 'approval_mcp', url: 'https://example.com/mcp' }]);
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error.code).toBe('input.invalid');
  });

  it('keeps a decided request readable for a while, then drops it', async () => {
    const f = await fixture();
    const id: string = (await submit(f, [jira])).json().requestId;
    const planDigest = await digest(f, id);
    f.advance(SETUP_REQUEST_LIFETIME_MS - 1);
    await approve(f, id, { planDigest });
    f.advance(DECIDED_SETUP_RETENTION_MS - 1);
    expect((await status(f, id)).json().status).toBe('applied');
    f.advance(1);
    expect((await status(f, id)).statusCode).toBe(404);
  });
});

describe('requester identity and stored configuration', () => {
  it('requires a client token to submit or read progress', async () => {
    const f = await fixture();
    const anonymous = await f.app.inject({
      method: 'POST', url: '/api/setup/requests', payload: { source: 'x', upstreams: [jira] },
    });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().error.code).toBe('auth.token_required');
    expect((await submit(f, [jira], 'unknown')).statusCode).toBe(401);

    const id: string = (await submit(f, [jira])).json().requestId;
    expect((await f.app.inject({ method: 'GET', url: `/api/setup/requests/${id}/status` })).statusCode).toBe(401);
    expect((await status(f, id, 'token-b')).statusCode).toBe(404);
    expect((await status(f, id, 'token-a')).statusCode).toBe(200);
  });

  it('does not reveal stored values of an existing upstream to the requester', async () => {
    const f = await fixture();
    await seed(f, {
      id: 'internal-id',
      displayName: 'Internal Jira',
      description: 'Finance team only',
      metadata: { owner: 'finance' },
      credentials: f.vault.encrypt('internal-id' as UpstreamId, { authorization: SECRET }),
      version: 7,
    });
    const created = await submit(f, [{ alias: 'jira', url: 'https://probe.example.com/mcp' }]);
    expect(created.statusCode).toBe(202);
    expect(created.json().items).toEqual([{ alias: 'jira', action: 'update' }]);
    const progress = await status(f, created.json().requestId);
    for (const body of [created.body, progress.body]) {
      for (const hidden of ['Internal Jira', 'Finance team only', 'finance', 'internal-id', 'baseVersion', 'credentials', 'planDigest', 'jira.example.com']) {
        expect(body).not.toContain(hidden);
      }
    }
    // The admin still sees everything needed to decide.
    expect((await view(f, created.json().requestId)).json().items[0]).toMatchObject({
      desired: { displayName: 'Internal Jira', metadata: { owner: 'finance' } },
      previousUrl: 'https://jira.example.com/mcp',
      credentials: 'remove',
    });
  });

  it('limits pending requests per token, so one requester cannot block the others', async () => {
    const f = await fixture();
    const ids = new Set<string>();
    for (let index = 0; index < MAX_PENDING_SETUP_REQUESTS_PER_TOKEN; index += 1) {
      const created = await submit(f, [{ ...jira, displayName: `Jira ${index}` }]);
      expect(created.statusCode).toBe(202);
      ids.add(created.json().requestId);
    }
    expect(ids.size).toBe(MAX_PENDING_SETUP_REQUESTS_PER_TOKEN);
    const overflow = await submit(f, [{ ...jira, displayName: 'One more' }]);
    expect(overflow.statusCode).toBe(429);
    expect(overflow.json().error.code).toBe('setup.too_many_pending');

    expect((await submit(f, [{ ...jira, displayName: 'One more' }], 'token-b')).statusCode).toBe(202);
  });

  it('reuses the pending request only for an identical submission', async () => {
    const f = await fixture();
    const first = await submit(f, [{ ...jira, credentials: { authorization: SECRET } }]);
    for (let index = 0; index < MAX_PENDING_SETUP_REQUESTS_PER_TOKEN + 2; index += 1) {
      const again = await submit(f, [{ ...jira, credentials: { authorization: SECRET } }]);
      expect(again.json().requestId).toBe(first.json().requestId);
    }
    expect((await submit(f, [{ ...jira, displayName: 'Other' }])).statusCode).toBe(202);
  });

  it('never lets a reviewed digest approve a request with changed credentials', async () => {
    const f = await fixture();
    const original: string = (await submit(f, [{ ...jira, credentials: { authorization: 'Bearer reviewed' } }])).json().requestId;
    const planDigest: string = await digest(f, original);

    const changed = await submit(f, [{ ...jira, credentials: { authorization: 'Bearer swapped' } }]);
    expect(changed.statusCode).toBe(202);
    const changedId: string = changed.json().requestId;
    expect(changedId).not.toBe(original);
    for (const body of [changed.body, (await view(f, changedId)).body, (await view(f, original)).body]) {
      expect(body).not.toContain('Bearer reviewed');
      expect(body).not.toContain('Bearer swapped');
    }

    const swapped = await approve(f, changedId, { planDigest });
    expect(swapped.statusCode).toBe(409);
    expect(swapped.json().error.code).toBe('setup.plan_mismatch');
    expect(f.upstreams()).toHaveLength(0);

    // The reviewed digest approves exactly the reviewed content.
    expect((await approve(f, original, { planDigest })).statusCode).toBe(200);
    const [stored] = f.upstreams();
    expect(f.vault.decrypt(stored!.id, stored!.credentials!)).toEqual({ authorization: 'Bearer reviewed' });
  });
});

describe('concurrent upstream writes', () => {
  it('rejects the setup plan when an admin edit is still being written', async () => {
    const f = await fixture();
    await seed(f, { id: 'u', url: 'https://v1.example.com/mcp' });
    const id: string = (await submit(f, [{ alias: 'jira', url: 'https://v1.example.com/mcp', displayName: 'Jira' }])).json().requestId;
    const planDigest = await digest(f, id);

    f.io.hold();
    const adminEdit = f.app.inject({
      method: 'PUT', url: '/api/admin/upstreams/u', headers: f.authHeaders,
      payload: { version: 1, url: 'https://v2.example.com/mcp' },
    });
    // Wait until the admin write is queued, but not yet durable.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.upstreams()[0]).toMatchObject({ url: 'https://v1.example.com/mcp', version: 1 });
    const setupApproval = approve(f, id, { planDigest });
    f.io.release();

    expect((await adminEdit).statusCode).toBe(200);
    const approval = await setupApproval;
    expect(approval.statusCode).toBe(409);
    expect(approval.json().error.code).toBe('setup.plan_stale');
    expect(f.upstreams()[0]).toMatchObject({ url: 'https://v2.example.com/mcp', version: 2 });
  });

  it('rejects an admin edit based on the version a setup is replacing', async () => {
    const f = await fixture();
    await seed(f, { id: 'u', url: 'https://v1.example.com/mcp' });
    const id: string = (await submit(f, [{ alias: 'jira', url: 'https://setup.example.com/mcp' }])).json().requestId;
    const planDigest = await digest(f, id);

    f.io.hold();
    const setupApproval = approve(f, id, { planDigest });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const adminEdit = f.app.inject({
      method: 'PUT', url: '/api/admin/upstreams/u', headers: f.authHeaders,
      payload: { version: 1, url: 'https://admin.example.com/mcp' },
    });
    f.io.release();

    expect((await setupApproval).statusCode).toBe(200);
    const edit = await adminEdit;
    expect(edit.statusCode).toBe(409);
    expect(edit.json().error.code).toBe('state.version_conflict');
    expect(f.upstreams()[0]).toMatchObject({ url: 'https://setup.example.com/mcp', version: 2 });
  });

  /** Starts `first`, keeps its durable write in flight, then starts `second`. */
  async function race<A, B>(f: Fixture, first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
    f.io.hold();
    const a = first();
    // Let the first write reach the held durable append.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const b = second();
    f.io.release();
    return [await a, await b];
  }

  const adminCreate = (f: Fixture, alias: string) => f.app.inject({
    method: 'POST', url: '/api/admin/upstreams', headers: f.authHeaders,
    payload: { alias, url: 'https://admin.example.com/mcp', allowPrivateNetwork: false },
  });

  const adminRename = (f: Fixture, id: string, alias: string) => f.app.inject({
    method: 'PUT', url: `/api/admin/upstreams/${id}`, headers: f.authHeaders,
    payload: { version: 1, alias },
  });

  async function pendingCreate(f: Fixture) {
    const id: string = (await submit(f, [jira])).json().requestId;
    return { id, planDigest: await digest(f, id) };
  }

  it('rejects a setup create when an admin create of the same alias is being written', async () => {
    const f = await fixture();
    const request = await pendingCreate(f);
    const [created, approval] = await race(f,
      () => adminCreate(f, 'jira'),
      () => approve(f, request.id, { planDigest: request.planDigest }));
    expect(created.statusCode).toBe(201);
    expect(approval.statusCode).toBe(409);
    expect(approval.json().error.code).toBe('setup.plan_stale');
    expect(f.upstreams().map((upstream) => upstream.url)).toEqual(['https://admin.example.com/mcp']);
  });

  it('rejects an admin create of an alias that a setup approval is writing', async () => {
    const f = await fixture();
    const request = await pendingCreate(f);
    const [approval, created] = await race(f,
      () => approve(f, request.id, { planDigest: request.planDigest }),
      () => adminCreate(f, 'jira'));
    expect(approval.statusCode).toBe(200);
    expect(created.statusCode).toBe(409);
    expect(created.json().error.code).toBe('upstream.alias_conflict');
    expect(f.upstreams().map((upstream) => upstream.url)).toEqual(['https://jira.example.com/mcp']);
  });

  it('rejects a setup create when an admin rename to the same alias is being written', async () => {
    const f = await fixture();
    await seed(f, { id: 'other', alias: 'other', url: 'https://other.example.com/mcp' });
    const request = await pendingCreate(f);
    const [renamed, approval] = await race(f,
      () => adminRename(f, 'other', 'jira'),
      () => approve(f, request.id, { planDigest: request.planDigest }));
    expect(renamed.statusCode).toBe(200);
    expect(approval.statusCode).toBe(409);
    expect(approval.json().error.code).toBe('setup.plan_stale');
    expect(f.upstreams().map((upstream) => `${upstream.alias} ${upstream.url}`)).toEqual(['jira https://other.example.com/mcp']);
  });

  it('rejects an admin rename to an alias that a setup approval is writing', async () => {
    const f = await fixture();
    await seed(f, { id: 'other', alias: 'other', url: 'https://other.example.com/mcp' });
    const request = await pendingCreate(f);
    const [approval, renamed] = await race(f,
      () => approve(f, request.id, { planDigest: request.planDigest }),
      () => adminRename(f, 'other', 'jira'));
    expect(approval.statusCode).toBe(200);
    expect(renamed.statusCode).toBe(409);
    expect(renamed.json().error.code).toBe('upstream.alias_conflict');
    expect(f.upstreams().map((upstream) => upstream.alias).sort()).toEqual(['jira', 'other']);
  });

  it('rejects invalid aliases before storing them, in setup and in admin creates and renames', async () => {
    const f = await fixture();
    await seed(f, { id: 'other', alias: 'other' });
    for (const alias of ['Jira', 'jira__shadow', 'jira-']) {
      const created = await adminCreate(f, alias);
      expect(created.statusCode, alias).toBe(400);
      expect(created.json().error.code).toBe('input.invalid');
      const renamed = await adminRename(f, 'other', alias);
      expect(renamed.statusCode, alias).toBe(400);
      const declared = await submit(f, [{ alias, url: 'https://x.example.com/mcp' }]);
      expect(declared.statusCode, alias).toBe(400);
    }
    expect(f.upstreams().map((upstream) => upstream.alias)).toEqual(['other']);
    for (const alias of ['a', `a${'b'.repeat(62)}c`, 'jira_cloud']) {
      expect((await adminCreate(f, alias)).statusCode, alias).toBe(201);
    }
  });

  it('keeps an upstream stored with an invalid alias editable and renamable', async () => {
    const f = await fixture();
    await seed(f, { id: 'legacy', alias: 'Legacy' });
    const edited = await f.app.inject({
      method: 'PUT', url: '/api/admin/upstreams/legacy', headers: f.authHeaders,
      payload: { version: 1, alias: 'Legacy', displayName: 'Old one' },
    });
    expect(edited.statusCode).toBe(200);
    const renamed = await f.app.inject({
      method: 'PUT', url: '/api/admin/upstreams/legacy', headers: f.authHeaders,
      payload: { version: 2, alias: 'legacy' },
    });
    expect(renamed.statusCode).toBe(200);
    expect(f.upstreams()[0]).toMatchObject({ alias: 'legacy', displayName: 'Old one', version: 3 });
  });

  it('rejects admin creates and renames to an alias already in use', async () => {
    const f = await fixture();
    await seed(f, { id: 'u' });
    await seed(f, { id: 'other', alias: 'other' });
    expect((await adminCreate(f, 'jira')).statusCode).toBe(409);
    expect((await adminRename(f, 'other', 'jira')).json().error.code).toBe('upstream.alias_conflict');
    // Keeping its own alias is not a conflict.
    expect((await adminRename(f, 'u', 'jira')).statusCode).toBe(200);
    expect(f.upstreams().map((upstream) => upstream.alias).sort()).toEqual(['jira', 'other']);
  });

  it('treats aliases and ids named like Object.prototype members as plain keys', async () => {
    const f = await fixture();
    // `constructor` is the only Object.prototype member that is also a valid alias.
    const approved = await apply(f, [
      { alias: 'constructor', url: 'https://a.example.com/mcp' },
      { alias: 'other', url: 'https://b.example.com/mcp', credentials: { authorization: SECRET } },
    ]);
    expect(approved.statusCode).toBe(200);
    expect(f.upstreams().map((upstream) => upstream.alias).sort()).toEqual(['constructor', 'other']);
    expect(f.upstreams().find((upstream) => upstream.alias === 'constructor')).not.toHaveProperty('credentials');

    for (const id of ['constructor', '__proto__', 'toString']) {
      const progress = await status(f, id);
      expect(progress.statusCode).toBe(404);
      expect(progress.json().error.code).toBe('setup.request_not_found');
    }
  });
});

describe('declarative upstream setup hardening', () => {
  it('shows the replaced address to the approval page only', async () => {
    const f = await fixture();
    await apply(f, [{ ...jira, credentials: { authorization: SECRET } }]);
    const moved = await submit(f, [{ ...jira, url: 'https://other.example.com/mcp' }]);
    expect(moved.body).not.toContain('previousUrl');
    const pending = await view(f, moved.json().requestId);
    expect(pending.json().items[0]).toMatchObject({ action: 'update', previousUrl: 'https://jira.example.com/mcp' });
    expect(pending.body).not.toContain(SECRET);
    expect((await status(f, moved.json().requestId)).body).not.toContain('previousUrl');
  });

  it('maps framework errors and always sends no-store', async () => {
    const f = await fixture();
    const json = { 'content-type': 'application/json', authorization: 'Bearer token-a' };
    const malformed = await f.app.inject({ method: 'POST', url: '/api/setup/requests', headers: json, payload: '{"source":' });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().error.code).toBe('input.invalid');
    expect(malformed.headers['cache-control']).toBe('no-store');

    const empty = await f.app.inject({ method: 'POST', url: '/api/setup/requests', headers: json, payload: '' });
    expect(empty.statusCode).toBe(400);
    expect(empty.json().error.code).toBe('input.invalid');

    const large = await f.app.inject({
      method: 'POST', url: '/api/setup/requests', headers: json,
      payload: JSON.stringify({ source: 'x'.repeat(1025 * 1024), upstreams: [] }),
    });
    expect(large.statusCode).toBe(413);
    expect(large.json().error.code).toBe('input.too_large');
    expect(large.headers['cache-control']).toBe('no-store');

    const xml = await f.app.inject({
      method: 'POST', url: '/api/setup/requests',
      headers: { 'content-type': 'application/xml', authorization: 'Bearer token-a' }, payload: '<x/>',
    });
    expect(xml.statusCode).toBe(415);
    expect(xml.json().error.code).toBe('input.unsupported_media_type');
    expect(xml.headers['cache-control']).toBe('no-store');

    const unauthorized = await f.app.inject({ method: 'GET', url: '/api/setup/requests/x' });
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthorized.headers['cache-control']).toBe('no-store');
  });
});
