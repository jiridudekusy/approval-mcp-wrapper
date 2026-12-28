import { useI18n } from '../i18n/i18n.js';
import { Icon } from './icon.js';

export type RuleOutcome = 'allow' | 'deny' | 'require_approval';
export const RULE_OUTCOMES: readonly RuleOutcome[] = ['deny', 'require_approval', 'allow'];

export function ruleOutcomeLabel(t: ReturnType<typeof useI18n>['t'], outcome: RuleOutcome) {
  return t(outcome === 'allow' ? 'profiles.outcomeAllow' : outcome === 'deny' ? 'profiles.outcomeDeny' : 'profiles.outcomeApproval');
}

export function RuleOutcomeSegments({ value, compact = false, disabled, clearLabel, onChange }: {
  value: RuleOutcome | ''; compact?: boolean; disabled: boolean; clearLabel: string;
  onChange(value: RuleOutcome | ''): void;
}) {
  const { t } = useI18n();
  return <div className={`outcome-segments${compact ? ' compact-segments' : ''}`}>
    <button type="button" title={clearLabel} aria-label={clearLabel} aria-pressed={value === ''} disabled={disabled} onClick={() => onChange('')}>{compact ? '–' : t('profiles.notSet')}</button>
    {RULE_OUTCOMES.map((outcome) => <button type="button" title={ruleOutcomeLabel(t, outcome)} aria-label={ruleOutcomeLabel(t, outcome)} aria-pressed={value === outcome} className={outcome} disabled={disabled} key={outcome} onClick={() => onChange(outcome)}>{compact ? (outcome === 'deny' ? '×' : outcome === 'allow' ? '✓' : '!') : outcome === 'require_approval' ? t('profiles.outcomeApprovalCompact') : ruleOutcomeLabel(t, outcome)}</button>)}
  </div>;
}

export function RuleStatePill({ outcome, inherited = false, upstreamDefault = false, conditional = false }: {
  outcome: RuleOutcome | undefined; inherited?: boolean; upstreamDefault?: boolean; conditional?: boolean;
}) {
  const { t } = useI18n();
  if (outcome === undefined) return <span className="state-pill unavailable"><Icon name="eye" />{t('profiles.unconfigured')}</span>;
  const icon = outcome === 'allow' ? 'check-circle' : outcome === 'deny' ? 'close-circle' : 'pending';
  return <span className={`state-pill ${outcome}`}><Icon name={icon} />{ruleOutcomeLabel(t, outcome)}{conditional && <small> · {t('upstreams.conditionalRule')}</small>}{inherited && <small> · {t(upstreamDefault ? 'profiles.viaUpstreamDefaults' : 'profiles.viaServer')}</small>}</span>;
}
