#!/usr/bin/env node
import { resolve } from 'node:path';
import { stdin } from 'node:process';
import {
  importKubeconfig,
  launchKubernetes,
  loadKubeconfig,
} from '../../apps/server/dist/kubernetes-local-vault-poc.js';

function options(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    const value = argv[i + 1];
    if (!['--vault-dir', '--binary', '--port'].includes(name) || !value || result[name] !== undefined) {
      throw new Error(`Invalid option: ${name ?? '<missing>'}`);
    }
    result[name] = value;
  }
  if (!result['--vault-dir']) throw new Error('--vault-dir is required');
  return result;
}

async function readStdin(maxBytes) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stdin) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += value.length;
    if (bytes > maxBytes) throw new Error('Input is too large');
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  const command = process.argv[2];
  if (command === '--help' || command === undefined) {
    console.log('Usage: node cli.mjs import --vault-dir DIR < kubeconfig\n       node cli.mjs run --vault-dir DIR --binary /ABS/PATH/kubernetes-mcp-server --port 8765');
    return;
  }
  const selected = options(process.argv.slice(3));
  const vaultDir = resolve(selected['--vault-dir']);
  const key = process.env['KUBERNETES_POC_MASTER_KEY'];
  delete process.env['KUBERNETES_POC_MASTER_KEY'];
  if (command === 'import') {
    if (selected['--binary'] || selected['--port']) throw new Error('import accepts only --vault-dir');
    await importKubeconfig(vaultDir, key, await readStdin(256 * 1024));
    console.log('Kubeconfig imported into an isolated encrypted Approval MCP vault.');
    return;
  }
  if (command !== 'run') throw new Error(`Unknown command: ${command}`);
  const binary = selected['--binary'];
  const port = Number(selected['--port']);
  if (!binary || !selected['--port']) throw new Error('run requires --binary and --port');
  const kubeconfig = await loadKubeconfig(vaultDir, key);
  const server = await launchKubernetes(binary, port, kubeconfig);
  console.log(`Kubernetes MCP listening at ${server.url}`);
  let requestedStop = false;
  const signal = () => { requestedStop = true; void server.stop(); };
  process.once('SIGINT', signal);
  process.once('SIGTERM', signal);
  try {
    if (server.child.exitCode === null && server.child.signalCode === null) {
      await new Promise((done) => server.child.once('exit', done));
    }
    if (!requestedStop) throw new Error('Kubernetes MCP server exited unexpectedly');
  } finally {
    process.removeListener('SIGINT', signal);
    process.removeListener('SIGTERM', signal);
    await server.stop();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'PoC failed');
  process.exitCode = 1;
});
