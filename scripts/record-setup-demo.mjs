// Record the actual declarative-setup UI and CLI. This is an isolated demo,
// not a production entry point. Requires the implementation from PR #29.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fastifyStatic from '@fastify/static';
import { chromium } from '@playwright/test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourceRoot = resolve(process.env.SETUP_DEMO_SOURCE_DIR ?? root);
const revision = process.env.SETUP_DEMO_REVISION ?? execFileSync('git', ['-C', sourceRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const output = resolve(process.env.DEMO_OUTPUT_DIR ?? join(root, 'docs/media'));
const speed = Number(process.env.DEMO_SPEED ?? 1);
assert(Number.isFinite(speed) && speed > 0, 'DEMO_SPEED must be positive');
const pause = (ms) => delay(Math.max(30, ms * speed));
const fromSource = (relative) => import(pathToFileURL(join(sourceRoot, relative)).href);
const [stateModule, gateway, upstream, server, auth, sessionsModule, recoveryModule, admin, setupModule, routes] = await Promise.all([
  fromSource('packages/state-store/dist/index.js'),
  fromSource('packages/gateway/dist/index.js'),
  fromSource('packages/upstream/dist/index.js'),
  fromSource('apps/server/dist/app.js'),
  fromSource('apps/server/dist/passkey-service.js'),
  fromSource('apps/server/dist/session-store.js'),
  fromSource('apps/server/dist/recovery-service.js'),
  fromSource('apps/server/dist/admin/index.js'),
  fromSource('apps/server/dist/setup/setup-service.js'),
  fromSource('apps/server/dist/setup/setup-routes.js'),
]);
await mkdir(output, { recursive: true });
const temporary = await mkdtemp(join(tmpdir(), 'approval-setup-recording-'));
const state = await stateModule.createConfigStateStore(join(temporary, 'state'));
const vault = new upstream.CredentialVault(randomBytes(32));
const tokens = new gateway.TokenService(new gateway.StateStoreTokenRepository(state));
const sessions = new sessionsModule.SessionService(new sessionsModule.InMemorySessionRepository());
let passkeys;
let verifiedApprovals = 0;
const passkeyApi = {
  bootstrapOptions: () => passkeys.bootstrapOptions(),
  verifyBootstrap: (response) => passkeys.verifyBootstrap(response),
  loginOptions: () => passkeys.loginOptions(),
  verifyLogin: async (response) => { const result = await passkeys.verifyLogin(response); verifiedApprovals++; return result; },
};
const app = await server.buildServerApp({ auth: {
  passkeys: passkeyApi, sessions, secureCookies: false,
  recovery: new recoveryModule.RecoveryService(new recoveryModule.InMemoryRecoveryRepository()),
} });
let origin;
const setup = new setupModule.SetupService({
  state, credentialVault: vault,
  get publicOrigin() { return origin; },
});
const storedUpstreams = () => state.read((current) => Object.values(current.upstreams));
const sampleTools = {
  jira: [
    { name: 'jira_search', description: 'Search project issues (sample tool catalog).' },
    { name: 'jira_create_issue', description: 'Create an issue (sample tool catalog).' },
  ],
  work_mail: [
    { name: 'search', description: 'Search the work mailbox (sample tool catalog).' },
    { name: 'send_email', description: 'Send a work email (sample tool catalog).' },
  ],
};
await admin.registerAdminRoutes(app, {
  sessions, state, tokens, credentialVault: vault, plugins: [],
  discoverTools: async (id) => ({ upstreamId: id, refreshedAt: new Date().toISOString(), tools:
    (sampleTools[storedUpstreams().find((item) => item.id === id)?.alias] ?? []).map((tool) => ({ ...tool, inputSchema: { type: 'object' } })),
  }),
});
await routes.registerSetupRoutes(app, { setup, sessions, passkeys: passkeyApi,
  authenticateRequester: async (token) => {
    const record = await tokens.authenticate(token);
    return record === undefined ? undefined : { id: record.id, label: record.label };
  },
});
// Only this local fixture reports its storage as ready. Credential encryption,
// setup transactions, token verification, CSRF and WebAuthn are real.
app.get('/api/storage/status', async () => ({ locked: false, initialized: true, environmentUnlock: true, primaryOrigin: origin, slots: [] }));
await app.register(fastifyStatic, { root: join(sourceRoot, 'apps/web/dist'), wildcard: false });
app.setNotFoundHandler((request, reply) => request.method === 'GET' && !request.url.startsWith('/api/')
  ? reply.sendFile('index.html') : reply.code(404).send({ error: { code: 'route.not_found' } }));

const declaration = {
  source: 'project-atlas-workspace',
  upstreams: [
    { alias: 'jira', url: 'https://jira-mcp.example.invalid/mcp', displayName: 'Jira (work)',
      description: 'Project Atlas issue tracking', metadata: { account: 'work', project: 'Atlas' },
      credentials: { authorization: { env: 'JIRA_MCP_TOKEN', prefix: 'Bearer ' } } },
    { alias: 'work_mail', url: 'https://mail-mcp.example.invalid/mcp', displayName: 'Work email',
      credentials: { authorization: { env: 'MAIL_MCP_TOKEN', prefix: 'Bearer ' } } },
  ],
};
const declarationFile = join(temporary, '.approval-mcp.json');
await writeFile(declarationFile, JSON.stringify(declaration, null, 2));
let browser;
let context;
let page;
let token;
let activeCli;
const errors = [];
const transcripts = [];
const chapters = [];
let startedAt;
let terminalText = '';
let terminalUpdates = Promise.resolve();
const stamp = () => Math.round((Date.now() - startedAt) / 1000);

async function caption(text) {
  await page.evaluate((text) => { document.getElementById('setup-demo-caption').textContent = text; }, text);
}
async function overlay(title, subtitle, code, hold = 4500, kind = 'guide') {
  await page.evaluate(({ title, subtitle, code, kind }) => {
    document.getElementById('setup-demo-card')?.remove();
    const card = document.createElement('section'); card.id = 'setup-demo-card';
    card.className = `setup-demo-card ${kind}`;
    const eyebrow = document.createElement('p'); eyebrow.className = 'demo-eyebrow'; eyebrow.textContent = 'APPROVAL MCP / WORKSPACE SETUP';
    const heading = document.createElement('h1'); heading.textContent = title;
    const description = document.createElement('p'); description.className = 'demo-description'; description.textContent = subtitle;
    card.append(eyebrow, heading, description);
    if (code) { const pre = document.createElement('pre'); pre.id = 'setup-demo-code'; pre.textContent = code; card.append(pre); }
    document.body.append(card);
  }, { title, subtitle, code, kind });
  await pause(hold);
}
async function clearOverlay() { await page.evaluate(() => document.getElementById('setup-demo-card')?.remove()); }
async function chapter(title, subtitle, hold = 3000) {
  chapters.push({ seconds: stamp(), title }); console.log(title);
  await caption(''); await overlay(title, subtitle, '', hold); await clearOverlay();
}
async function click(locator) {
  await locator.scrollIntoViewIfNeeded(); await locator.hover(); await pause(420); await locator.click(); await pause(350);
}
async function cli(file = declarationFile, credentialEnvironment = { JIRA_MCP_TOKEN: 'demo-jira-token-not-valid-anywhere' }) {
  const command = 'node scripts/approval-mcp-setup.mjs --file .approval-mcp.json --server "$APPROVAL_MCP_URL"';
  terminalText = `$ ${command}\n\n`;
  await overlay('Run setup from your workspace', 'Actual CLI output. Tokens come from environment variables and are never printed.', terminalText, 500, 'terminal');
  const child = spawn(process.execPath, [join(sourceRoot, 'scripts/approval-mcp-setup.mjs'), '--file', file, '--server', origin], {
    cwd: sourceRoot, env: { PATH: process.env.PATH, APPROVAL_MCP_TOKEN: token, ...credentialEnvironment }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  activeCli = child;
  let raw = '';
  const append = (chunk) => {
    const text = chunk.toString();
    assert(!text.includes(token), 'CLI must not print the client token');
    raw += text; terminalText += text;
    terminalUpdates = terminalUpdates.then(() => page.evaluate((value) => {
      const pre = document.getElementById('setup-demo-code'); if (pre) pre.textContent = value;
    }, terminalText));
  };
  child.stdout.on('data', append); child.stderr.on('data', append);
  const done = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code) => resolve(code)); });
  const pendingUrl = async () => {
    for (let i = 0; i < 150; i++) {
      const url = raw.match(/approve the changes at (\S+)/)?.[1];
      if (url) return url;
      if (child.exitCode !== null) throw new Error(`CLI exited before approval: ${raw}`);
      await delay(100);
    }
    throw new Error('CLI did not print an approval URL');
  };
  return { done, pendingUrl, text: () => raw, child };
}
async function showResult(run, expected) {
  assert.equal(await run.done, expected);
  await terminalUpdates;
  transcripts.push(run.text());
  activeCli = undefined;
  await overlay(expected === 0 ? 'CLI finished successfully' : 'Request denied — nothing applied',
    expected === 0 ? 'Exit code 0. The CLI waited for your decision.' : 'Exit code 1. The existing configuration was not changed.',
    terminalText, 4500, 'terminal');
  await clearOverlay();
}

try {
  origin = (await app.listen({ host: '127.0.0.1', port: 0 })).replace('127.0.0.1', 'localhost');
  passkeys = new auth.PasskeyService({ rpName: 'Approval MCP demo', rpId: 'localhost', expectedOrigin: origin, repository: new auth.InMemoryPasskeyRepository() });
  browser = await chromium.launch({ headless: true, ...(process.env.DEMO_CHROMIUM_EXECUTABLE ? { executablePath: process.env.DEMO_CHROMIUM_EXECUTABLE } : {}) });
  context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, locale: 'en-US', timezoneId: 'Europe/Prague',
    recordVideo: { dir: join(temporary, 'video'), size: { width: 1600, height: 1000 } },
  });
  // Refuse remote networking even if a future UI change tries to use it.
  await context.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort('blockedbyclient'));
  await context.addInitScript(({ revision }) => {
    localStorage.setItem('approval-mcp.locale', 'en'); localStorage.setItem('approval-mcp.theme', 'light');
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style'); style.textContent = `
        .secret-once code { filter: blur(9px); user-select:none; }
        #setup-demo-caption { position:fixed; bottom:0; left:0; right:0; z-index:2147483647; padding:17px 80px 20px; min-height:62px; box-sizing:border-box; background:#0b1224f5; color:#eff6ff; font:500 22px/1.5 system-ui,sans-serif; text-align:center; pointer-events:none; }
        #setup-demo-badge { position:fixed; top:8px; right:16px; z-index:2147483646; padding:6px 13px; border-radius:30px; background:#0b1224e8; color:#cbd5e1; font:600 11px system-ui,sans-serif; letter-spacing:.8px; pointer-events:none; }
        .setup-demo-card { position:fixed; inset:0; z-index:2147483645; padding:65px 100px 115px; box-sizing:border-box; background:radial-gradient(ellipse at 10% 5%,#213c77,#0b1224 70%); color:#f8fafc; display:flex; flex-direction:column; justify-content:center; font-family:system-ui,sans-serif; }
        .setup-demo-card h1 { color:#f8fafc; font-size:53px; letter-spacing:-1.5px; line-height:1.12; margin:0 0 18px; }
        .setup-demo-card .demo-eyebrow { font-size:16px; font-weight:700; color:#93c5fd; letter-spacing:3px; margin:0 0 22px; }
        .setup-demo-card .demo-description { color:#cbd5e1; font-size:24px; line-height:1.5; margin:0 0 24px; max-width:1200px; }
        .setup-demo-card pre { margin:0; padding:24px 30px; border:1px solid #355075; border-radius:16px; background:#030916b8; color:#dbeafe; white-space:pre-wrap; overflow-wrap:anywhere; font:19px/1.45 ui-monospace,monospace; }
        .setup-demo-card.declaration pre { font-size:17px; line-height:1.22; }
        .setup-demo-card.terminal pre { font-size:20px; line-height:1.8; min-height:270px; }
        html { scroll-padding-bottom:110px; }
      `; document.head.append(style);
      const badge = document.createElement('div'); badge.id = 'setup-demo-badge'; badge.textContent = `PR #29 · ${revision.slice(0, 7)} · ISOLATED DEMO`;
      const caption = document.createElement('div'); caption.id = 'setup-demo-caption';
      document.body.append(badge, caption);
      document.addEventListener('mousemove', (event) => {
        let cursor = document.getElementById('setup-demo-cursor');
        if (!cursor) { cursor = document.createElement('div'); cursor.id = 'setup-demo-cursor'; Object.assign(cursor.style, { position:'fixed', width:'20px', height:'20px', border:'3px solid #2563eb', background:'#93c5fd55', borderRadius:'50%', zIndex:'2147483647', pointerEvents:'none', transform:'translate(-50%,-50%)' }); document.body.append(cursor); }
        cursor.style.left = `${event.clientX}px`; cursor.style.top = `${event.clientY}px`;
      });
    });
  }, { revision });
  page = await context.newPage(); page.setDefaultTimeout(15000);
  startedAt = Date.now();
  page.on('pageerror', (error) => errors.push(error.message));
  const video = page.video();
  const cdp = await context.newCDPSession(page); await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol:'ctap2', transport:'internal', hasResidentKey:true, hasUserVerification:true, isUserVerified:true, automaticPresenceSimulation:true } });
  await page.goto(origin + '/access');
  await page.getByRole('button', { name:'Continue with passkey', exact:true }).waitFor();
  // Provision a real throwaway credential before the instructional chapters.
  // No OS Touch ID/iCloud dialog is fabricated or recorded.
  await click(page.getByRole('button', { name:'Continue with passkey', exact:true }));
  await page.getByRole('heading', { name:'Access', exact:true }).waitFor();
  await chapter('Workspace setup. Reviewed by you.', 'PR #29 preview: declare MCP upstreams, submit a plan, approve it with a passkey. English walkthrough; fictional data only.', 5000);
  await caption('A throwaway admin is already signed in. Passkey checks use a real WebAuthn test authenticator, not an Apple system dialog.');
  await pause(3500);
  await chapter('01 / Create a setup client token', 'Access → Generate token. This identifies the requester; it does not let the CLI approve its own changes.');
  await click(page.getByRole('button', { name:'Generate token', exact:true }));
  await page.getByLabel('Token label', { exact:true }).fill('Atlas workspace setup');
  assert.equal(await page.getByRole('checkbox').isChecked(), false);
  await caption('Leave “Allow management MCP tools” OFF. The default profile in this demo starts with no tool rules.');
  await pause(4500);
  const created = page.waitForResponse((response) => response.url().endsWith('/api/admin/tokens') && response.request().method() === 'POST');
  await click(page.getByRole('button', { name:'Create token', exact:true }));
  token = (await (await created).json()).plaintext;
  assert.equal(typeof token, 'string');
  await caption('The secret is shown only once. Store it outside Git and export it as APPROVAL_MCP_TOKEN. It is blurred in this recording.');
  await pause(4500);
  await click(page.locator('.secret-once').getByRole('button', { name:'Close', exact:true }));

  await chapter('02 / Declare what the workspace needs', 'Commit .approval-mcp.json, not tokens. Each alias identifies one upstream. Credentials reference environment variables.');
  await overlay('.approval-mcp.json', 'Jira reads JIRA_MCP_TOKEN from the environment. MAIL_MCP_TOKEN is deliberately missing, so the human will enter it in the approval page.', JSON.stringify(declaration, null, 2), 12000, 'declaration');
  await clearOverlay();
  await overlay('Choose the server outside the JSON', 'Preparation in your own terminal. The MCP client token is required; OAuth access tokens are not accepted by this CLI.',
    `export APPROVAL_MCP_URL="${origin}"\nread -rs APPROVAL_MCP_TOKEN\nexport APPROVAL_MCP_TOKEN\n\n# Docker alternative (once PR #29 is in your image):\ndocker exec -i -e APPROVAL_MCP_TOKEN -e JIRA_MCP_TOKEN \\\n  approval-mcp approval-mcp-setup < .approval-mcp.json`, 8500);
  await clearOverlay();
  await chapter('03 / Submit — nothing changes yet', 'The CLI authenticates, computes a create/update/no-change plan, prints a review link, and waits. Default approval deadline: 15 minutes.');
  let run = await cli();
  let reviewUrl = await run.pendingUrl();
  assert.equal(storedUpstreams().length, 0);
  await caption('These are real CLI responses. Before approval, there are still zero upstreams in the configuration.');
  await pause(6500); await clearOverlay();
  await page.goto(reviewUrl);
  await page.getByRole('heading', { name:'Review upstream changes', exact:true }).waitFor();
  await chapter('04 / Review and confirm with a passkey', 'Check the workspace name, authenticated client-token label, every address, metadata, network permission, and credential action.');
  await caption('The workspace name is self-reported. “Client token” identifies which token actually submitted the request.');
  await page.screenshot({ path:join(output, 'approval-mcp-setup-demo.png') });
  await pause(5500);
  const jiraItem = page.locator('.setup-item').filter({ has:page.locator('strong', { hasText:'Jira (work)' }) });
  await jiraItem.scrollIntoViewIfNeeded(); await pause(4500);
  const mailItem = page.locator('.setup-item').filter({ has:page.locator('strong', { hasText:'Work email' }) });
  await mailItem.scrollIntoViewIfNeeded();
  await caption('No MAIL_MCP_TOKEN was passed to the CLI. Enter the Authorization value directly here instead; no real token is used in this demo.');
  const authorization = page.getByLabel(/^Authorization header value/);
  await authorization.fill('Bearer demo-mail-token-not-valid-anywhere'); await pause(4500);
  await caption('Confirm with passkey. This recording performs actual signature verification using Chromium’s virtual authenticator.');
  await click(page.getByRole('button', { name:'Confirm with passkey', exact:true }));
  await page.getByText('Changes applied. You can close this page.', { exact:true }).waitFor();
  assert.equal(storedUpstreams().length, 2);
  assert.equal(state.read((current) => Object.keys(current.profileRules).length), 0);
  for (const item of storedUpstreams()) {
    assert(item.credentials); assert(vault.decrypt(item.id, item.credentials).authorization.startsWith('Bearer demo-'));
    assert(!JSON.stringify(item.credentials).includes('not-valid-anywhere'));
  }
  await pause(2500); await showResult(run, 0);
  await click(page.getByRole('link', { name:'Open upstreams', exact:true }));
  await page.getByRole('heading', { name:'Jira (work)', exact:true }).waitFor();
  await caption('Both upstreams now exist with encrypted credentials. No external MCP server has been contacted.');
  await pause(5000);

  await chapter('05 / Safe to run at every workspace start', 'Run the same declaration again: existing aliases are matched, identical upstreams are unchanged, and no extra approval is needed.');
  run = await cli(); await showResult(run, 0);
  assert(run.text().includes('upstreams are up to date'));
  assert.equal(storedUpstreams().length, 2);

  await chapter('06 / Updates get another review', 'Changing an upstream address needs a new approval. The review shows the old address and marks changed fields.');
  const updated = { source:declaration.source, upstreams:[{ ...declaration.upstreams[0], url:'https://jira-mcp-v2.example.invalid/mcp' }] };
  await writeFile(declarationFile, JSON.stringify(updated, null, 2));
  run = await cli(declarationFile, {}); reviewUrl = await run.pendingUrl();
  await pause(2500); await clearOverlay(); await page.goto(reviewUrl);
  await page.getByText('Currently', { exact:true }).waitFor();
  await caption('The previous URL stays visible. Stored credentials are not silently forwarded to the new server address.');
  await page.locator('.setup-item').scrollIntoViewIfNeeded(); await pause(6500);
  await page.getByLabel(/^Authorization header value/).fill('Bearer demo-jira-v2-token-not-valid-anywhere');
  await click(page.getByRole('button', { name:'Confirm with passkey', exact:true }));
  await page.getByText('Changes applied. You can close this page.', { exact:true }).waitFor();
  await showResult(run, 0);
  assert.equal(storedUpstreams().length, 2);
  assert.equal(storedUpstreams().find((item) => item.alias === 'jira').url, updated.upstreams[0].url);
  await caption('The update listed only Jira. Work email remains: omitting an upstream from the declaration does not delete it.');
  await click(page.getByRole('link', { name:'Open upstreams', exact:true })); await pause(4000);

  await chapter('07 / You can say no', 'A request is only a proposal. Denying it leaves your current configuration untouched and makes the CLI exit with an error.');
  const denied = { source:declaration.source, upstreams:[{ ...updated.upstreams[0], url:'https://unwanted.example.invalid/mcp' }] };
  await writeFile(declarationFile, JSON.stringify(denied, null, 2));
  run = await cli(declarationFile, {}); reviewUrl = await run.pendingUrl();
  await pause(2200); await clearOverlay(); await page.goto(reviewUrl);
  await page.getByRole('heading', { name:'Review upstream changes', exact:true }).waitFor();
  await caption('For a request you did not intend, select Deny. No credential entry or passkey confirmation is needed to reject it.');
  await click(page.getByRole('button', { name:'Deny', exact:true }));
  await page.getByText('Request denied. You can close this page.', { exact:true }).waitFor();
  await showResult(run, 1);
  assert.equal(storedUpstreams().find((item) => item.alias === 'jira').url, updated.upstreams[0].url);

  await chapter('08 / Connection is not tool permission', 'New upstreams expose no tools until you configure Access → Profiles. Setup does not create profile rules or install presentation plugins.');
  await page.goto(origin + '/access');
  await page.getByRole('tab', { name:/^Profiles/ }).click();
  const group = page.locator('.profile-server').filter({ hasText:'Jira (work)' });
  await group.getByText('jira_search', { exact:true }).waitFor(); await group.scrollIntoViewIfNeeded();
  await caption('The tool catalog here is sample data. Initially both Jira tools are “Not available”; choose a policy explicitly.');
  await pause(5000);
  const search = group.locator('.profile-tool-row').filter({ hasText:'jira_search' });
  await click(search.locator('button.allow'));
  await search.locator('.state-pill.allow').waitFor();
  const create = group.locator('.profile-tool-row').filter({ hasText:'jira_create_issue' });
  await caption('Example policy: allow reading issues; require a separate human approval before creating an issue.');
  await click(create.locator('button.require_approval'));
  await create.locator('.state-pill.require_approval').waitFor();
  assert.equal(state.read((current) => Object.keys(current.profileRules).length), 2);
  await pause(5000);
  assert.equal(verifiedApprovals, 2, 'Both setup approvals must pass real WebAuthn verification');
  assert.deepEqual(errors, []);
  await chapter('Ready for your workspace init hook', 'Commit the declaration. Keep tokens outside Git. Run the CLI at startup. Review changes in the browser. Control tool permissions separately.', 6500);
  await overlay('Current PR boundaries', 'Preview recorded from PR #29, not a claim that the feature is already released.',
    '✓ Create and update upstreams; repeat runs are idempotent\n✓ Environment references or browser-entered Authorization\n✓ Review, passkey approval, and denial\n\n• No automatic deletion of omitted upstreams\n• Profile rules and presentation plugins are configured separately\n• Pending requests expire after 15 minutes and are not kept across restart\n• Real Apple system dialogs and live upstreams are not shown', 8500);
  await context.close(); context = undefined;
  await video.saveAs(join(output, 'approval-mcp-setup-demo.webm'));
  await writeFile(join(output, 'approval-mcp-setup-demo.chapters.json'), JSON.stringify({ revision, chapters, note:'Approximate chapter offsets include initial throwaway passkey enrollment. Silent English captions; no external MCP calls.' }, null, 2));
  await writeFile(join(output, 'approval-mcp-setup-demo.cli.txt'), transcripts.join('\n---\n\n'));
  console.log(`Saved video, poster, chapters, and redacted-by-design CLI transcript to ${output}`);
} catch (error) {
  if (page && !page.isClosed()) {
    await page.screenshot({ path:join(output, 'approval-mcp-setup-demo-failure.png') }).catch(() => {});
    console.error((await page.locator('body').innerText().catch(() => '')).slice(0, 5000));
  }
  throw error;
} finally {
  activeCli?.kill('SIGTERM');
  await terminalUpdates.catch(() => {});
  await context?.close(); await browser?.close(); await app.close(); await state.close();
  await rm(temporary, { recursive:true, force:true });
}
