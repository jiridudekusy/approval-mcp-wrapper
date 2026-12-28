import { useEffect, useMemo, useRef, useState } from 'react';

import { api } from '../api/client.js';
import { approvalCredentials, type SetupRequestView } from './setup-approval-model.js';
import type { ToolCatalogView } from './tool-catalog.js';

export interface SetupDiscovery {
  checkedAt: string;
  results: { alias: string; status: 'ok' | 'error'; tools?: { name: string; description?: string }[] }[];
}

/** Keys contain transient credential values only in memory. Never log or persist them. */
export function readySetupConnections(request: SetupRequestView | undefined, entered: Readonly<Record<string, string>>, trustProcesses: boolean) {
  return request?.items.flatMap((item) => {
    if (item.desired.transport === 'stdio' && !trustProcesses) return [];
    const credentials = approvalCredentials([item], entered);
    if (credentials === undefined) return [];
    const key = JSON.stringify([request.id, item.alias, item.desired.url, item.desired.stdio, item.credentials, item.credentialFields, credentials]);
    return [{ alias: item.alias, key, credentials }];
  }) ?? [];
}

/** Best-effort catalog discovery is independent of final, passkey-bound verification. */
export function useSetupCatalogs({ request, entered, trustProcesses, csrfToken, suspended }: {
  request: SetupRequestView | undefined; entered: Readonly<Record<string, string>>; trustProcesses: boolean;
  csrfToken: string; suspended: boolean;
}) {
  const ready = useMemo(() => readySetupConnections(request, entered, trustProcesses), [request, entered, trustProcesses]);
  const attempted = useRef(new Set<string>());
  const queue = useRef<Promise<void>>(Promise.resolve());
  const [entries, setEntries] = useState<Record<string, { key: string; catalog?: ToolCatalogView; failed: boolean }>>({});
  const [loadingAliases, setLoadingAliases] = useState<string[]>([]);
  const [retry, setRetry] = useState(0);

  function receive(result: SetupDiscovery) {
    const updates = result.results.flatMap((item) => {
      const source = ready.find((candidate) => candidate.alias === item.alias);
      if (source === undefined) return [];
      attempted.current.add(source.key);
      return [[item.alias, { key: source.key, failed: item.status !== 'ok' || item.tools === undefined,
        ...(item.status === 'ok' && item.tools !== undefined ? { catalog: {
          upstreamId: item.alias, refreshedAt: result.checkedAt, tools: item.tools.map((tool) => ({ ...tool, inputSchema: {} })),
        } } : {}),
      }]] as const;
    });
    setEntries((current) => ({ ...current, ...Object.fromEntries(updates) }));
  }

  useEffect(() => {
    if (request === undefined || suspended) return;
    let active = true;
    const timer = globalThis.setTimeout(() => {
      // Serialize within this page, so typing new credentials cannot race the
      // previous bounded probe or cause a retry loop against a failing server.
      queue.current = queue.current.catch(() => undefined).then(async () => {
        if (!active) return;
        const candidates = ready.filter((item) => !attempted.current.has(item.key));
        if (candidates.length === 0) return;
        candidates.forEach((item) => attempted.current.add(item.key));
        setLoadingAliases(candidates.map((item) => item.alias));
        try {
          const result = await api<SetupDiscovery>(`/api/setup/requests/${encodeURIComponent(request.id)}/discover`, {
            method: 'POST', body: JSON.stringify({ planDigest: request.planDigest,
              aliases: candidates.map((item) => item.alias), credentials: Object.fromEntries(candidates.flatMap((item) => Object.entries(item.credentials))),
              ...(trustProcesses ? { allowProcessExecution: true } : {}),
            }),
          }, csrfToken);
          if (active) receive(result);
        } catch {
          if (active) setEntries((current) => ({ ...current, ...Object.fromEntries(candidates.map((item) => [item.alias, { key: item.key, failed: true }])) }));
        } finally {
          if (!active) candidates.forEach((item) => attempted.current.delete(item.key));
          setLoadingAliases([]);
        }
      });
    }, 500);
    return () => { active = false; globalThis.clearTimeout(timer); };
  }, [request, ready, trustProcesses, csrfToken, suspended, retry]);

  const catalogs: Record<string, ToolCatalogView> = {};
  const errors: Record<string, boolean> = {};
  for (const item of ready) {
    const entry = Object.hasOwn(entries, item.alias) ? entries[item.alias] : undefined;
    if (entry?.key !== item.key) continue;
    if (entry.catalog !== undefined) Object.defineProperty(catalogs, item.alias, { value: entry.catalog, enumerable: true });
    if (entry.failed) Object.defineProperty(errors, item.alias, { value: true, enumerable: true });
  }
  return { catalogs, errors, loadingAliases, readyAliases: ready.map((item) => item.alias), receive,
    retry(alias: string) {
      const item = ready.find((candidate) => candidate.alias === alias);
      if (item === undefined) return;
      attempted.current.delete(item.key);
      setRetry((current) => current + 1);
    },
  };
}
