// Mechanically export the existing application theme, without inventing a palette.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const stylesheet = 'apps/web/src/styles.css';
const css = await readFile(join(root, stylesheet), 'utf8');
const extract = (pattern) => {
  const block = pattern.exec(css)?.[1];
  assert(block, 'Missing source theme');
  return Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()]));
};
const themes = {
  light: extract(/:root\s*\{([^}]+)\}/),
  dark: extract(/:root\[data-theme='dark'\]\s*\{([^}]+)\}/),
};
assert(Object.keys(themes.light).length > 20);
assert.deepEqual(Object.keys(themes.light).sort(), Object.keys(themes.dark).sort());
const source = {
  repository: 'jiridudekusy/approval-mcp-wrapper',
  file: stylesheet,
  // Use the last commit touching the stylesheet, so unrelated doc commits
  // do not cause an otherwise identical token export to go stale.
  revision: execFileSync('git', ['-C', root, 'log', '-1', '--format=%H', '--', stylesheet], { encoding: 'utf8' }).trim(),
  sha256: createHash('sha256').update(css).digest('hex'),
};
const json = JSON.stringify({ schemaVersion: 1, source, themes }, null, 2) + '\n';
const themeCss = `/* Generated from ${stylesheet}; do not edit palette by hand. */\n` + Object.entries(themes)
  .map(([theme, tokens]) => `${theme === 'light' ? ':root' : ":root[data-theme='dark']"} {\n  color-scheme: ${theme};\n${Object.entries(tokens).map(([name, value]) => `  ${name}: ${value};`).join('\n')}\n}`)
  .join('\n\n') + '\n';
const directory = join(root, 'docs/design');
for (const [name, expected] of [['design-tokens.json', json], ['design-tokens.css', themeCss]]) {
  const path = join(directory, name);
  if (process.argv.includes('--check')) assert.equal(await readFile(path, 'utf8'), expected, `${name} is stale; run node scripts/export-design-tokens.mjs`);
  else { await mkdir(directory, { recursive: true }); await writeFile(path, expected); }
}
console.log(`Design tokens ${process.argv.includes('--check') ? 'verified against' : 'exported from'} the application stylesheet (${Object.keys(themes.light).length} tokens per theme).`);
