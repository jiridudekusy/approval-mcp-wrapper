// Browser checks for the documentation gallery only. Never starts the app runtime.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const allowed = new Set([
  '/docs/design/approval-ui-reference.html', '/docs/design/design-tokens.json',
  '/docs/design/design-tokens.css', '/docs/design/look-and-feel.md',
  '/apps/web/src/styles.css',
]);
const types = { '.html':'text/html', '.css':'text/css', '.json':'application/json', '.svg':'image/svg+xml', '.woff2':'font/woff2', '.md':'text/plain' };
const server = createServer(async (request, response) => {
  try {
    let path = new URL(request.url, 'http://localhost').pathname;
    if (path === '/favicon.ico') { response.writeHead(204).end(); return; }
    if (path.startsWith('/assets/')) path = '/apps/web/public' + path;
    const asset = /^\/apps\/web\/public\/assets\/(?:icons\/[a-z-]+\.svg|fonts\/[a-z0-9-]+\.woff2)$/.test(path);
    if (!allowed.has(path) && !asset) { response.writeHead(404).end(); return; }
    response.writeHead(200, { 'content-type':types[extname(path)] ?? 'application/octet-stream', 'cache-control':'no-store' });
    response.end(await readFile(join(root, path)));
  } catch { response.writeHead(404).end(); }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
const problems = [];
const results = [];
try {
  browser = await chromium.launch({ headless:true, ...(process.env.DEMO_CHROMIUM_EXECUTABLE ? { executablePath:process.env.DEMO_CHROMIUM_EXECUTABLE } : {}) });
  for (const width of [320, 390, 768, 1440]) {
    const context = await browser.newContext({ viewport:{ width, height:1000 }, reducedMotion:'reduce', colorScheme:'light' });
    const page = await context.newPage();
    page.on('pageerror', (error) => problems.push(error.message));
    page.on('response', (response) => { if (response.status() >= 400) problems.push(`HTTP ${response.status()}: ${new URL(response.url()).pathname}`); });
    await page.goto(origin + '/docs/design/approval-ui-reference.html', { waitUntil:'networkidle' });
    await page.evaluate(() => document.fonts.ready);
    assert.equal(await page.locator('.reference-swatch').count(), 12);
    for (const theme of ['light','dark']) {
      if (await page.locator('html').getAttribute('data-theme') !== theme) {
        await page.locator('[data-theme-toggle]:visible').click();
      }
      const values = await page.evaluate(() => {
        const style = getComputedStyle(document.documentElement);
        const primary = getComputedStyle(document.querySelector('.primary'));
        return { primary:style.getPropertyValue('--primary').trim(), background:primary.backgroundColor, foreground:primary.color,
          overflow:document.documentElement.scrollWidth > innerWidth, loaded:document.fonts.status };
      });
      assert.equal(values.primary, theme === 'light' ? '#2563eb' : '#60a5fa');
      assert.equal(values.loaded, 'loaded');
      assert.equal(values.overflow, false, `Horizontal overflow at ${width}px/${theme}`);
      // Validate the primary action's actual rendered pair, not the entire UI.
      const luminance = (rgb) => rgb.match(/[\d.]+/g).slice(0,3).map(Number).map((v) => {
        const s=v/255; return s<=0.04045 ? s/12.92 : ((s+0.055)/1.055)**2.4;
      }).reduce((sum,v,i) => sum+v*[0.2126,0.7152,0.0722][i],0);
      const a=luminance(values.background), b=luminance(values.foreground);
      const contrast=(Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
      assert(contrast >= 4.5, `Primary button contrast is only ${contrast}`);
      results.push({ width, theme, primaryContrast:Number(contrast.toFixed(2)), horizontalOverflow:false });
      if (width === 1440) {
        await page.evaluate(() => scrollTo(0,0));
        await page.screenshot({ path:join(root, `docs/design/reference-${theme}.png`) });
      }
    }
    await page.reload({ waitUntil:'networkidle' });
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark', 'Explicit theme must survive reload');
    await page.getByLabel('Default tool policy', { exact:true }).selectOption('Allow');
    assert.equal(await page.getByLabel('Default tool policy', { exact:true }).inputValue(), 'Allow');
    await page.getByLabel('Display name', { exact:true }).fill('Personal email');
    assert.equal(await page.getByLabel('Display name', { exact:true }).inputValue(), 'Personal email');
    await page.getByRole('button', { name:'Confirm with passkey', exact:true }).click();
    assert.equal(await page.locator('[data-demo-status]').first().textContent(), 'Confirmed locally — reference only.');
    await page.locator('details summary').click();
    assert.equal(await page.locator('details').getAttribute('open'), '');
    await context.close();
  }
  assert.deepEqual(problems, []);
  console.log(JSON.stringify({ source:'actual application CSS', checks:results, interactions:'theme persistence, form fields, local demo action, technical disclosure', backendStarted:false }, null, 2));
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
