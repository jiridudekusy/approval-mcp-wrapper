// Isolated browser verification; never uses production state or credentials.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import fastifyStatic from '@fastify/static';
import { chromium } from '@playwright/test';
import { createConfigStateStore } from '@approval-mcp/state-store';
import { CredentialVault, UpstreamRegistry } from '@approval-mcp/upstream';
import { StateStoreTokenRepository, TokenService } from '@approval-mcp/gateway';
import { buildServerApp } from '../apps/server/dist/app.js';
import { registerAdminRoutes } from '../apps/server/dist/admin/index.js';
import { InMemoryRecoveryRepository, RecoveryService } from '../apps/server/dist/recovery-service.js';
import { InMemorySessionRepository, SessionService } from '../apps/server/dist/session-store.js';

const directory = await mkdtemp(join(tmpdir(), 'approval-stdio-ui-'));
const output = join(directory, 'screenshots');
await mkdir(output);
const state = await createConfigStateStore(join(directory, 'data'));
const vault = new CredentialVault(Buffer.alloc(32, 7));
const registry = new UpstreamRegistry({ upstreams: [], credentialVault: vault });
const sessions = new SessionService(new InMemorySessionRepository());
const session = await sessions.create('test-admin');
let app;
let browser;
try {
  const unavailable = async () => { throw new Error('Not available in UI fixture'); };
  app = await buildServerApp({ auth: {
    sessions, secureCookies: false, recovery: new RecoveryService(new InMemoryRecoveryRepository()),
    passkeys: { bootstrapOptions: unavailable, verifyBootstrap: unavailable, loginOptions: unavailable, verifyLogin: unavailable },
  } });
  await registerAdminRoutes(app, {
    sessions, state, credentialVault: vault, tokens: new TokenService(new StateStoreTokenRepository(state)),
    discoverTools: (id) => registry.refresh(id),
    onUpstreamsChanged: () => registry.replaceUpstreams(state.read((snapshot) => Object.values(snapshot.upstreams))),
  });
  app.get('/api/storage/status', async (request) => ({ locked: false, initialized: true, environmentUnlock: true,
    primaryOrigin: `http://${request.headers.host}`, csrf: 'ui-fixture', legacyKeyRequired: false,
    recoveryAvailable: false, bootstrapNotifications: true, slots: [] }));
  await app.register(fastifyStatic, { root: resolve('apps/web/dist'), wildcard: false });
  app.setNotFoundHandler((request, reply) => request.url.startsWith('/api/') ? reply.code(404).send({}) : reply.sendFile('index.html'));
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  browser = await chromium.launch({ headless: true,
    ...(process.env.DEMO_CHROMIUM_EXECUTABLE ? { executablePath: process.env.DEMO_CHROMIUM_EXECUTABLE } : {}) });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, locale: 'en-US' });
  await context.addCookies([{ name: 'amcp_admin', value: session.plaintext, url: origin, httpOnly: true },
    { name: 'amcp_csrf', value: session.csrfToken, url: origin }]);
  await context.addInitScript(() => { localStorage.setItem('approval-mcp.locale', 'en'); localStorage.setItem('approval-mcp.theme', 'light'); });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${origin}/upstreams`);
  await page.getByRole('button', { name: 'Add upstream', exact: true }).first().click();
  await page.getByLabel(/^Display name/).fill('Local stdio example');
  await page.getByLabel('Stable alias', { exact: true }).fill('stdio_example');
  await page.getByLabel(/^Connection type/).selectOption('stdio');
  assert.equal(await page.locator('input[type=url]').count(), 0);
  await page.getByLabel('Executable', { exact: true }).fill(process.execPath);
  const script = resolve('packages/upstream/test-fixtures/stdio-server.mjs');
  await page.getByLabel(/^Arguments \(JSON array\)/).fill(JSON.stringify([script, 'modern']));
  await page.getByLabel(/^Environment variables \(JSON object\)/).fill('{"FIXTURE_SECRET":"ui-example-secret","FIXTURE_FILE":"{{file:kubeconfig}}"}');
  await page.getByRole('button', { name: 'Add configuration file', exact: true }).click();
  await page.getByLabel('File name', { exact: true }).fill('kubeconfig');
  await page.getByLabel('File content', { exact: true }).fill('fixture-only-kubeconfig\n');
  await page.screenshot({ path: join(output, 'stdio-create-desktop.png'), fullPage: true });
  const saved = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/api/admin/upstreams'));
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  const response = await saved;
  assert.equal(response.status(), 201);
  assert.equal((await response.text()).includes('ui-example-secret'), false);
  const { id } = await response.json();
  await page.locator('.tool-row').first().waitFor();
  const readResult = async () => {
    const result = await registry.call({ upstreamId: id, toolName: 'echo' });
    return JSON.parse(result.content[0].text);
  };
  assert.equal((await readResult()).secret, 'ui-example-secret');
  assert.equal((await readResult()).fileContent, 'fixture-only-kubeconfig\n');
  const record = page.locator('.upstream-record').filter({ has: page.getByRole('heading', { name: 'Local stdio example', exact: true }) });
  await record.getByRole('button', { name: 'Edit', exact: true }).click();
  const edit = record.locator('form');
  assert.equal(await edit.getByLabel(/^Replace environment variables/).inputValue(), '');
  assert.equal(await edit.getByLabel('Replace file content', { exact: true }).inputValue(), '');
  await edit.getByLabel(/^Display name/).fill('Renamed local server');
  const edited = page.waitForResponse((response) => response.request().method() === 'PUT' && response.url().endsWith(`/api/admin/upstreams/${id}`));
  await edit.getByRole('button', { name: 'Save', exact: true }).click();
  assert.equal((await edited).status(), 200);
  assert.equal((await readResult()).secret, 'ui-example-secret', 'Metadata edits must keep credentials');
  assert.equal((await readResult()).fileContent, 'fixture-only-kubeconfig\n', 'Metadata edits must keep files');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel(/^Replace environment variables/).fill('{"FIXTURE_SECRET":"replaced-secret","FIXTURE_FILE":"{{file:kubeconfig}}"}');
  const replaced = page.waitForResponse((response) => response.request().method() === 'PUT' && response.url().endsWith(`/api/admin/upstreams/${id}`));
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  assert.equal((await replaced).status(), 200);
  assert.equal((await readResult()).secret, 'replaced-secret');
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('button', { name: 'Dark theme', exact: true }).first().click();
  await page.screenshot({ path: join(output, 'stdio-edit-dark.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'CZ', exact: true }).last().click();
  await page.screenshot({ path: join(output, 'stdio-edit-czech-mobile.png'), fullPage: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'Mobile layout overflow');
  await page.getByRole('button', { name: 'EN', exact: true }).last().click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  const { pid, filePath } = await readResult();
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  const deleted = page.waitForResponse((response) => response.request().method() === 'DELETE');
  await page.getByRole('button', { name: 'Remove upstream', exact: true }).click();
  assert.equal((await deleted).status(), 204);
  assert.throws(() => process.kill(pid, 0), 'Deleting must stop the subprocess');
  const { stat } = await import('node:fs/promises');
  await assert.rejects(stat(filePath), { code: 'ENOENT' });
  assert.deepEqual(errors, []);
  console.log(`stdio UI verified: create, real discovery/call, edit, encrypted credentials, delete, desktop/dark/Czech/mobile. Screenshots: ${output}`);
} finally {
  await browser?.close();
  await registry.close();
  await app?.close();
  await state.close();
}
