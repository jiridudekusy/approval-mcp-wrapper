// Isolated full-runtime check: no production state, credentials or upstreams.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StorageCipher } from '@approval-mcp/state-store';
import { buildRuntime } from '../apps/server/dist/runtime.js';
import { loadConfig } from '../apps/server/dist/config.js';

const directory = await mkdtemp(join(tmpdir(), 'approval-defaults-state-'));
const output = await mkdtemp(join(tmpdir(), 'approval-defaults-screenshots-'));
const socket = createServer();
await new Promise((done) => socket.listen(0, '127.0.0.1', done));
const port = socket.address().port;
await new Promise((done) => socket.close(done));
const origin = `http://localhost:${port}`;
const key = randomBytes(32);
const codec = new StorageCipher(key, 'defaults-ui-fixture');
let runtime, browser, client, page;
try {
  runtime = await buildRuntime({ ...loadConfig({ APPROVAL_MCP_PUBLIC_URL: origin, APPROVAL_MCP_DATA_DIR: directory }), masterKey: key }, codec);
  await runtime.app.listen({ host: '127.0.0.1', port });
  const session = await runtime.sessions.create('admin');
  const headers = { host: `localhost:${port}`, cookie: `amcp_admin=${session.plaintext}`, 'x-csrf-token': session.csrfToken };
  const api = async (method, url, payload) => {
    const response = await runtime.app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload }) });
    assert.ok(response.statusCode < 300, `${method} ${url}: ${response.statusCode}`);
    return response.statusCode === 204 ? undefined : response.json();
  };
  let upstream = await api('POST', '/api/admin/upstreams', {
    alias: 'fixture', displayName: 'Shared rules fixture', transport: 'stdio',
    stdio: { command: process.execPath, args: [resolve('packages/upstream/test-fixtures/stdio-server.mjs'), 'modern'] },
  });
  await api('GET', `/api/admin/upstreams/${upstream.id}/tools`);
  const token = await api('POST', '/api/admin/tokens', { label: 'Defaults test client' });
  client = new Client({ name: 'defaults-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token.plaintext}` } } }));
  const visible = async () => (await client.listTools()).tools.some((tool) => tool.name === 'fixture__echo');
  assert.equal(await visible(), true, 'Profiles must inherit a new upstream by default');
  console.log('Default rules: real runtime and MCP client connected; new upstream inherited automatically');
  browser = await chromium.launch({ headless: true, ...(process.env.DEMO_CHROMIUM_EXECUTABLE ? { executablePath: process.env.DEMO_CHROMIUM_EXECUTABLE } : {}) });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 } });
  // buildRuntime is normally behind the storage HTTP boundary; its state here
  // is already encrypted/unlocked with the disposable fixture codec above.
  await context.route(`${origin}/api/storage/status`, (route) => route.fulfill({ contentType: 'application/json',
    body: JSON.stringify({ locked: false, initialized: true, environmentUnlock: true, primaryOrigin: origin, slots: [] }) }));
  await context.addCookies([{ name: 'amcp_admin', value: session.plaintext, url: origin, httpOnly: true }, { name: 'amcp_csrf', value: session.csrfToken, url: origin }]);
  await context.addInitScript(() => { localStorage.setItem('approval-mcp.locale', 'en'); localStorage.setItem('approval-mcp.theme', 'light'); });
  page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const openProfiles = async () => {
    await page.goto(`${origin}/access`);
    await page.getByRole('tab', { name: /^Profiles/ }).click();
  };
  await openProfiles();
  const source = () => page.getByRole('combobox', { name: 'Rules for upstream: Shared rules fixture', exact: true });
  await expect(source()).toHaveValue('inherit');
  await expect(page.getByText('This profile has no effective rules.', { exact: false })).toHaveCount(0);
  const choose = async (mode) => {
    const saved = page.waitForResponse((response) => response.url().endsWith(`/upstreams/${upstream.id}`) && response.request().method() === 'PUT');
    await source().selectOption(mode);
    assert.equal((await saved).status(), 200);
    await expect(source()).toHaveValue(mode);
    await expect(source()).toBeEnabled();
  };
  await choose('disabled');
  assert.equal(await visible(), false, 'An explicit disabled mode overrides automatic inheritance');
  await choose('inherit');
  console.log('Default rules: explicit disabling and returning to inheritance verified');
  assert.equal(await visible(), true);
  const inspected = await client.callTool({ name: 'approval_mcp__inspect_tool', arguments: { toolName: 'fixture__echo', arguments: {} } });
  assert.equal(inspected.structuredContent.approvalRequired, true);
  console.log('Default rules: inherited approval requirement confirmed');
  await page.screenshot({ path: join(output, 'inherited-desktop.png'), fullPage: true });
  upstream = await api('PUT', `/api/admin/upstreams/${upstream.id}`, { version: upstream.version, defaultRules: [{ toolName: 'echo', outcome: 'allow' }] });
  const echoed = await client.callTool({ name: 'fixture__echo', arguments: { value: 'live-default' } });
  assert.equal(echoed.isError, undefined);
  assert.equal(JSON.parse(echoed.content[0].text).args.value, 'live-default');
  console.log('Default rules: inherited allow executed a real MCP call');
  await openProfiles();
  await choose('custom');
  upstream = await api('PUT', `/api/admin/upstreams/${upstream.id}`, { version: upstream.version, defaultRules: [{ toolName: 'echo', outcome: 'deny' }] });
  assert.equal(await visible(), true, 'Custom rules must not track default changes');
  assert.equal((await client.callTool({ name: 'fixture__echo', arguments: {} })).isError, undefined);
  await choose('inherit');
  assert.equal(await visible(), false, 'Inherited deny must hide the tool immediately');
  let blocked = false;
  try { blocked = (await client.callTool({ name: 'fixture__echo', arguments: { value: 'must-not-run' } })).isError === true; }
  catch { blocked = true; }
  assert.equal(blocked, true, 'An already connected client must not bypass the new inherited deny');
  await choose('disabled');
  assert.equal(await visible(), false);
  await choose('custom');
  assert.equal(await visible(), true, 'Switching back must preserve custom rules');
  const afterDeny = await client.callTool({ name: 'fixture__echo', arguments: {} });
  assert.equal(JSON.parse(afterDeny.content[0].text).pid, JSON.parse(echoed.content[0].text).pid,
    'Shared policy changes must not restart the upstream subprocess');
  assert.equal(JSON.parse(afterDeny.content[0].text).calls.filter((name) => name === 'echo').length, 3,
    'The hidden call must not have reached the upstream');
  await page.getByRole('button', { name: 'Dark theme', exact: true }).first().click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(output, 'custom-mobile-dark.png'), fullPage: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  // Verify the ordinary editor can safely change shared defaults too.
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.getByRole('button', { name: 'Light theme', exact: true }).first().click();
  upstream = await api('PUT', `/api/admin/upstreams/${upstream.id}`, { version: upstream.version, defaultRules: [
    { outcome: 'require_approval' },
    { toolName: 'echo', outcome: 'deny' },
    { toolName: 'slow', outcome: 'allow', enabled: false, predicates: [{ path: 'target', operator: 'equals', value: 'trusted' }] },
    { toolName: 'retired_tool', outcome: 'deny' },
  ] });
  await page.goto(`${origin}/upstreams`);
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const editor = page.getByRole('region', { name: 'Upstream default rules', exact: true });
  await expect(editor).toBeVisible();
  const row = (name) => editor.locator('.profile-tool-row').filter({ has: page.locator('.tool-identity code').filter({ hasText: new RegExp(`^${name}$`) }) });
  await expect(row('long')).toBeVisible();
  await expect(row('retired_tool')).toBeVisible();
  await editor.getByRole('searchbox').fill('echo');
  await editor.getByRole('checkbox', { name: 'Select all visible tools', exact: true }).check();
  await editor.locator('.bulk-action-bar').getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(row('echo').locator('.state-pill')).toHaveText('Allow');
  await editor.getByRole('searchbox').fill('');
  await row('echo').getByRole('button', { name: 'Require approval', exact: true }).click();
  await page.getByRole('button', { name: 'CZ', exact: true }).first().click();
  await page.locator('.upstream-default-rules').screenshot({ path: join(output, 'upstream-matrix-cs.png') });
  await page.getByRole('button', { name: 'EN', exact: true }).first().click();
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `Upstream editor overflow at ${width}px`);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Dark theme', exact: true }).first().click();
  await expect(editor.getByRole('searchbox')).toHaveCSS('background-color', 'rgb(18, 26, 40)');
  await page.evaluate(() => scrollTo(0, 0));
  await page.screenshot({ path: join(output, 'upstream-matrix-mobile-dark.png'), fullPage: true });
  const edited = page.waitForResponse((response) => response.url().endsWith(`/api/admin/upstreams/${upstream.id}`) && response.request().method() === 'PUT');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const saved = await edited;
  assert.equal(saved.status(), 200);
  const savedRules = (await saved.json()).defaultRules;
  assert.equal(savedRules.find((rule) => rule.toolName === 'echo').outcome, 'require_approval');
  assert.deepEqual(savedRules.find((rule) => rule.toolName === 'slow'), { toolName: 'slow', outcome: 'allow', enabled: false, predicates: [{ path: 'target', operator: 'equals', value: 'trusted' }] });
  assert.equal(savedRules.find((rule) => rule.toolName === 'retired_tool').outcome, 'deny');
  assert.equal(savedRules.find((rule) => rule.toolName === undefined).outcome, 'require_approval');
  assert.equal(await visible(), true, 'Editing shared defaults must not change custom profile access');
  assert.deepEqual(errors, []);
  console.log(`Upstream defaults verified: real runtime/MCP calls, default inheritance, live updates, independent customization, disabling, shared-rule editor and mobile/dark layout. Screenshots: ${output}`);
} catch (error) {
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(output, 'failure.png'), fullPage: true }).catch(() => {});
    console.error('Defaults fixture UI:', await page.locator('body').innerText().catch(() => 'unavailable'));
  }
  throw error;
} finally {
  await browser?.close();
  await client?.close();
  await runtime?.app.close();
  codec.destroy(); key.fill(0);
  await rm(directory, { recursive: true, force: true });
}
