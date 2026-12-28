import { useState } from 'react';
import type { UpstreamDefaultRule } from '@approval-mcp/contracts';

import { useI18n } from '../i18n/i18n.js';
import { ToolRulesMatrix, type RuleOutcome } from './profile-matrix.js';
import type { ToolCatalogView, ToolView } from './tool-catalog.js';

/** Editing an outcome preserves argument conditions; clearing explicitly removes the rule. */
export function setDefaultRule(rules: readonly UpstreamDefaultRule[], toolName: string | undefined, outcome: RuleOutcome | ''): UpstreamDefaultRule[] {
  const found = rules.some((rule) => rule.toolName === toolName);
  if (outcome === '') return rules.filter((rule) => rule.toolName !== toolName);
  if (found) return rules.map((rule) => rule.toolName === toolName ? { ...rule, outcome, enabled: true } : rule);
  return [...rules, { ...(toolName === undefined ? {} : { toolName }), outcome, predicates: [], enabled: true }];
}

/** Never hide stored rules when discovery fails or a tool disappears from the upstream. */
export function defaultRuleTools(rules: readonly UpstreamDefaultRule[], tools: readonly ToolView[] = []): ToolView[] {
  const known = new Set(tools.map((tool) => tool.name));
  return [...tools, ...rules.flatMap((rule) => rule.toolName === undefined || known.has(rule.toolName)
    ? [] : [{ name: rule.toolName, inputSchema: {} }])];
}

/** A draft adapter, not another editor: all controls come from the profile matrix. */
export function UpstreamRulesEditor({ value, onChange, alias, displayName, catalog, busy = false, refreshing = false, onDiscover, discoveryError = false, discoveryDisabled = false, discoveryHint }: {
  value: readonly UpstreamDefaultRule[];
  onChange(value: UpstreamDefaultRule[]): void;
  alias?: string;
  displayName?: string;
  catalog?: ToolCatalogView | undefined;
  busy?: boolean;
  refreshing?: boolean;
  onDiscover?(): void;
  discoveryError?: boolean;
  discoveryDisabled?: boolean;
  discoveryHint?: string | undefined;
}) {
  const { t } = useI18n();
  const [limitError, setLimitError] = useState(false);
  const id = 'upstream-rule-draft';
  function change(rules: UpstreamDefaultRule[]) {
    setLimitError(rules.length > 500);
    if (rules.length <= 500) onChange(rules);
  }
  const rules = value.map((rule, index) => ({ ...rule, id: String(index), profileId: id, upstreamId: id }));
  return <section className="field-wide upstream-default-rules" aria-label={t('upstreams.defaultRules')}>
    <h3>{t('upstreams.defaultRules')}</h3>
    <p>{t('upstreams.defaultRulesHint')}</p>
    {value.length === 0 && <p className="info-line">{t('upstreams.emptyDefaultRules')}</p>}
    {catalog === undefined && !discoveryError && <p className="info-line">{discoveryHint ?? t(onDiscover ? 'upstreams.loadRulesCatalog' : 'upstreams.rulesAfterDiscovery')}</p>}
    {discoveryError && <p className="catalog-error" role="alert">{t('upstreams.rulesCatalogFailed')}</p>}
    {limitError && <p className="catalog-error" role="alert">{t('upstreams.ruleLimit')}</p>}
    <ToolRulesMatrix variant="defaults"
      upstreams={[{ id, alias: alias || t('upstreams.newConnection'), ...(displayName ? { displayName } : {}) }]}
      modes={{ [id]: 'custom' }} catalogs={{ [id]: { upstreamId: id, refreshedAt: catalog?.refreshedAt ?? '', tools: defaultRuleTools(value, catalog?.tools) } }}
      rules={rules} busy={busy} refreshingCatalogs={refreshing} refreshDisabled={discoveryDisabled}
      refreshLabel={t('upstreams.testAndDiscover')} {...(onDiscover ? { onRefreshCatalogs: onDiscover } : {})}
      onSetRule={(_id, tool, outcome) => change(setDefaultRule(value, tool, outcome))}
      onRemoveRule={(rule) => change(setDefaultRule(value, rule.toolName, ''))}
      onSetRules={async (_id, tools, outcome) => change(tools.reduce((current, tool) => setDefaultRule(current, tool, outcome === 'inherit' ? '' : outcome), [...value]))}
      ruleDetails={(rule) => (rule.predicates?.length ?? 0) === 0 ? null : <details className="matrix-rule-details">
        <summary>{t('upstreams.rulePredicates')}{rule.enabled === false ? ` · ${t('upstreams.conditionsNotApplied')}` : ''}</summary>
        <p>{t('upstreams.preserveConditions')}</p><pre>{JSON.stringify(rule.predicates, null, 2)}</pre>
      </details>}
    />
  </section>;
}
