import type { UpstreamDefaultRule } from '@approval-mcp/contracts';

import { useI18n } from '../i18n/i18n.js';
import { defaultRuleChanges, type SetupPlanItem } from './setup-approval-model.js';
import { RuleStatePill } from './tool-rule-controls.js';
import type { ToolCatalogView } from './tool-catalog.js';
import { UpstreamRulesEditor } from './upstream-rules-editor.js';

function RuleSummary({ rule }: { rule: UpstreamDefaultRule | undefined }) {
  const { t } = useI18n();
  if (rule === undefined) return <span className="rule-absent">{t('setup.noRule')}</span>;
  return <div className="rule-change-value">
    {rule.enabled ? <RuleStatePill outcome={rule.outcome} conditional={rule.predicates.length > 0} /> : <span className="state-pill unavailable">{t('plugins.disabled')}</span>}
    {rule.predicates.length > 0 && <details><summary>{t('upstreams.rulePredicates')}</summary><pre>{JSON.stringify(rule.predicates, null, 2)}</pre></details>}
  </div>;
}

/** Review is editable through exactly the same draft adapter as Upstreams. */
export function SetupRulesReview({ item, value, onChange, busy, catalog, onDiscover, discovering = false, discoveryError = false, discoveryDisabled = false, discoveryHint }: {
  item: SetupPlanItem; value: readonly UpstreamDefaultRule[]; onChange(value: UpstreamDefaultRule[]): void;
  busy: boolean; catalog?: ToolCatalogView | undefined;
  onDiscover?(): void;
  discovering?: boolean;
  discoveryError?: boolean;
  discoveryDisabled?: boolean;
  discoveryHint?: string | undefined;
}) {
  const { t } = useI18n();
  const changes = defaultRuleChanges(item.previousDefaultRules ?? [], value);
  return <div className="setup-rules-review">
    <UpstreamRulesEditor alias={item.alias} {...(item.desired.displayName ? { displayName: item.desired.displayName } : {})}
      value={value} onChange={onChange} busy={busy} catalog={catalog} refreshing={discovering}
      discoveryError={discoveryError} discoveryDisabled={discoveryDisabled} discoveryHint={discoveryHint}
      {...(onDiscover ? { onDiscover } : {})} />
    <p className="info-line">{t('setup.rulesEditable')}</p>
    {changes.length > 0 && <>
      <details className="setup-rule-changes" open>
        <summary>{t('setup.ruleChanges')} ({changes.length})</summary>
        <div className="rule-change-head"><span>{t('profiles.tools')}</span><span>{t('setup.before')}</span><span>{t('setup.after')}</span></div>
        {changes.map((change) => <div className="rule-change-row" key={change.toolName ?? ''}>
          <strong>{change.toolName === undefined ? t('profiles.allTools') : <code>{change.toolName}</code>}</strong>
          <div><small>{t('setup.before')}</small><RuleSummary rule={change.before} /></div>
          <div><small>{t('setup.after')}</small><RuleSummary rule={change.after} /></div>
        </div>)}
      </details>
      <p className="info-line">{(item.inheritingProfiles?.length ?? 0) > 0
        ? `${t('setup.inheritingProfiles')}: ${item.inheritingProfiles!.map((profile) => profile.name).join(', ')}`
        : t('setup.noInheritingProfiles')}</p>
    </>}
  </div>;
}
