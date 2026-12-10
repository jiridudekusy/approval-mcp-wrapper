import { randomUUID } from 'node:crypto';
import type { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { extensionParams, type ExtensionRequest } from './extensions.js';

/** Share one subprocess with the SDK, but decode extension results outside its core-only codec. */
export function stdioExtensionRequest(transport: StdioClientTransport): ExtensionRequest {
  const pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  const prefix = `approval-ext-${randomUUID()}-`;
  const onmessage = transport.onmessage;
  const onclose = transport.onclose;
  let closed = false;
  transport.onmessage = (message) => {
    if ('id' in message && typeof message.id === 'string' && message.id.startsWith(prefix) && !('method' in message)) {
      const request = pending.get(message.id);
      if (request !== undefined) {
        if ('error' in message) request.reject(new Error(`Upstream extension error ${message.error.code}`));
        else if ('result' in message) request.resolve(message.result);
      }
      return; // Late responses after cancellation must not reach the SDK.
    }
    onmessage?.(message);
  };
  transport.onclose = () => {
    closed = true;
    for (const request of pending.values()) request.reject(new Error('Stdio upstream closed'));
    onclose?.();
  };
  return async (method, params, inputSignal, capabilities = {}) => {
    const signal = inputSignal ?? AbortSignal.timeout(30_000);
    signal.throwIfAborted();
    if (closed) throw new Error('Stdio upstream closed');
    const id = `${prefix}${randomUUID()}`;
    let abort: (() => void) | undefined;
    try {
      return await new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        abort = () => {
          reject(new Error('Stdio upstream request cancelled'));
          void transport.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } }).catch(() => undefined);
        };
        signal.addEventListener('abort', abort, { once: true });
        void transport.send({ jsonrpc: '2.0', id, method, params: extensionParams(params, capabilities) }).catch(reject);
      });
    } finally {
      pending.delete(id);
      if (abort !== undefined) signal.removeEventListener('abort', abort);
    }
  };
}
