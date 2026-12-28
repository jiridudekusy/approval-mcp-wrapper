import { useMemo, useState, type ReactNode } from 'react';
import type { ProfileUpstreamMode, UpstreamDefaultRule } from '@approval-mcp/contracts';
import { resolveProfileUpstreamMode } from '@approval-mcp/contracts';

import { useI18n } from '../i18n/i18n.js';
import { Icon } from './icon.js';
import type { ToolCatalogView } from './tool-catalog.js';
import { RULE_OUTCOMES as outcomes, RuleOutcomeSegments as Segments, RuleStatePill as StatePill, ruleOutcomeLabel as label, type RuleOutcome } from './tool-rule-controls.js';

export type { RuleOutcome } from './tool-rule-controls.js';
export interface ProfileRuleView { id: string; profileId: string; upstreamId: string; toolName?: string; outcome: RuleOutcome; enabled?: boolean; predicates?: UpstreamDefaultRule['predicates'] }
export interface ProfileUpstreamView { id: string; alias: string; displayName?: string; defaultRules?: readonly UpstreamDefaultRule[] }
export function profileUpstreamMode(upstreamId: string, rules: readonly ProfileRuleView[], modes: Readonly<Record<string, ProfileUpstreamMode>>) {
  if (upstreamId === 'approval-mcp-self') return 'custom';
  return resolveProfileUpstreamMode(Object.hasOwn(modes, upstreamId) ? modes[upstreamId] : undefined,
    rules.some((rule) => rule.upstreamId === upstreamId));
}
export function profileToolOutcome(upstream: Pick<ProfileUpstreamView, 'id' | 'defaultRules'>, rules: readonly ProfileRuleView[], mode: ProfileUpstreamMode, toolName: string) {
  if (mode === 'disabled') return undefined;
  const candidates = (mode === 'inherit' ? upstream.defaultRules ?? [] : rules.filter((rule) => rule.upstreamId === upstream.id))
    .filter((rule) => rule.enabled !== false);
  return candidates.find((rule) => rule.toolName === toolName)?.outcome ?? candidates.find((rule) => rule.toolName === undefined)?.outcome;
}

export function updateVisibleSelection(current: ReadonlySet<string>, visible: readonly string[], checked: boolean) {
  const next = new Set(current);
  for (const name of visible) checked ? next.add(name) : next.delete(name);
  return next;
}

/** Shared tool-permission matrix used by profiles, upstreams and setup review. */
export function ToolRulesMatrix({ upstreams, catalogs, rules, modes = {}, busy, refreshingCatalogs, onRefreshCatalogs, onSetMode, onSetRule, onSetRules, onRemoveRule, variant = 'profile', ruleDetails, refreshDisabled = false, refreshLabel }: {
  upstreams: readonly ProfileUpstreamView[];
  catalogs: Readonly<Record<string, ToolCatalogView | undefined>>;
  rules: readonly ProfileRuleView[];
  modes?: Readonly<Record<string, ProfileUpstreamMode>> | undefined;
  onSetMode?(upstreamId: string, mode: ProfileUpstreamMode): Promise<void>;
  busy: boolean;
  refreshingCatalogs: boolean;
  onRefreshCatalogs?(): void;
  refreshDisabled?: boolean;
  refreshLabel?: string;
  onSetRule(upstreamId: string, toolName: string | undefined, outcome: RuleOutcome): void;
  onSetRules(upstreamId: string, toolNames: readonly string[], outcome: RuleOutcome | 'inherit'): Promise<void>;
  onRemoveRule(rule: ProfileRuleView): void;
  variant?: 'profile' | 'defaults';
  ruleDetails?(rule: ProfileRuleView): ReactNode;
}) {
  const { t, formatNumber } = useI18n();
  const [query, setQuery] = useState('');
  const [overriddenOnly, setOverriddenOnly] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<Record<string, Set<string>>>({});
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkError, setBulkError] = useState(false);
  const [modeError, setModeError] = useState(false);
  const selectedCount = Object.values(selected).reduce((count, names) => count + names.size, 0);
  const visible = useMemo(() => Object.fromEntries(upstreams.map((upstream) => {
    const toolRules = new Set(rules.filter((rule) => rule.upstreamId === upstream.id && rule.toolName !== undefined &&
      rule.enabled !== false && profileUpstreamMode(upstream.id, rules, modes) === 'custom').map((rule) => rule.toolName));
    const tools = (catalogs[upstream.id]?.tools ?? []).filter((tool) => tool.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()) && (!overriddenOnly || toolRules.has(tool.name)));
    return [upstream.id, tools];
  })), [catalogs, modes, overriddenOnly, query, rules, upstreams]);

  async function applyBulk(outcome: RuleOutcome | 'inherit') {
    const entry = Object.entries(selected).find(([, names]) => names.size > 0);
    if (entry === undefined) return;
    setBulkBusy(true); setBulkError(false);
    try { await onSetRules(entry[0], [...entry[1]], outcome); setSelected({}); }
    catch { setBulkError(true); }
    finally { setBulkBusy(false); }
  }

  return <div className="profile-matrix">
    {modeError && <p className="error-inline" role="alert">{t('profiles.modeFailed')}</p>}
    <div className="profile-filter-bar">
      <label className="search-field"><Icon name="search" /><input type="search" value={query} placeholder={t('profiles.searchTools')} onChange={(event) => setQuery(event.target.value)} /></label>
      {onRefreshCatalogs && <button type="button" className="text-action" disabled={refreshingCatalogs || refreshDisabled} onClick={onRefreshCatalogs}><Icon name="refresh" />{refreshingCatalogs ? t('upstreams.discovering') : refreshLabel ?? t('upstreams.discover')}</button>}
      <button type="button" className="filter-toggle" aria-pressed={overriddenOnly} onClick={() => setOverriddenOnly((value) => !value)}><Icon name="filter" />{t('profiles.overriddenOnly')}</button>
      {upstreams.length > 1 && <><button type="button" className="text-action" onClick={() => setExpanded(Object.fromEntries(upstreams.map((item) => [item.id, true])))}>{t('profiles.expandAll')}</button>
      <button type="button" className="text-action" onClick={() => setExpanded(Object.fromEntries(upstreams.map((item) => [item.id, false])))}>{t('profiles.collapseAll')}</button></>}
    </div>
    {upstreams.map((upstream) => {
      const mode = upstream.id === 'approval-mcp-self' ? 'custom' : profileUpstreamMode(upstream.id, rules, modes);
      const serverRule = rules.find((rule) => rule.upstreamId === upstream.id && rule.toolName === undefined);
      const tools = visible[upstream.id] ?? [];
      const isOpen = query !== '' ? tools.length > 0 : (expanded[upstream.id] ?? true);
      const selectedNames = selected[upstream.id] ?? new Set<string>();
      const toolRules = mode === 'custom' ? rules.filter((rule) => rule.upstreamId === upstream.id && rule.toolName !== undefined && rule.enabled !== false) : [];
      const counts = { allow: 0, deny: 0, require_approval: 0 };
      for (const tool of catalogs[upstream.id]?.tools ?? []) {
        const effective = profileToolOutcome(upstream, rules, mode, tool.name);
        if (effective !== undefined) counts[effective] += 1;
      }
      return <section className="profile-server" key={upstream.id}>
        <div className="profile-server-header">
          <button type="button" className="server-toggle" aria-expanded={isOpen} onClick={() => setExpanded((current) => ({ ...current, [upstream.id]: !isOpen }))}><Icon name={isOpen ? 'chevron-down' : 'chevron-right'} /><Icon name="database" /><span className="server-name"><strong>{upstream.displayName ?? upstream.alias}</strong>{upstream.displayName !== undefined && <code>{upstream.alias}</code>}</span><span>{formatNumber(catalogs[upstream.id]?.tools.length ?? 0)} {t('profiles.tools')}</span></button>
          <span className="server-summary">{counts.allow} {t('profiles.allowedShort')} · {counts.require_approval} {t('profiles.approvalShort')} · {counts.deny} {t('profiles.deniedShort')} · {toolRules.length} {t('profiles.overridesShort')}</span>
          {onSetMode && upstream.id !== 'approval-mcp-self' && <label className="profile-rule-source"><span>{t('profiles.ruleSource')}</span><select aria-label={`${t('profiles.ruleSource')}: ${upstream.displayName ?? upstream.alias}`} value={mode} disabled={busy} onChange={(event) => {
            setModeError(false); setSelected({});
            void onSetMode(upstream.id, event.target.value as ProfileUpstreamMode).catch(() => setModeError(true));
          }}><option value="disabled">{t('profiles.modeDisabled')}</option>{upstream.id !== 'approval-mcp-self' && <option value="inherit">{t('profiles.modeInherit')}</option>}<option value="custom">{t('profiles.modeCustom')}</option></select></label>}
          {mode === 'custom' && <div className="server-default-control"><span className="all-tools-label">{t('profiles.allTools')}</span>
          <Segments value={serverRule?.enabled === false ? '' : serverRule?.outcome ?? ''} disabled={busy} clearLabel={t('profiles.notSet')} onChange={(value) => value === '' ? serverRule && onRemoveRule(serverRule) : onSetRule(upstream.id, undefined, value)} /></div>}
        </div>
        {isOpen && <div className="profile-server-body">
          {mode === 'custom' && serverRule && ruleDetails?.(serverRule)}
          {mode !== 'custom' && <p className="info-line">{t(mode === 'inherit' ? 'profiles.inheritHint' : 'profiles.disabledHint')}</p>}
          <div className="select-strip"><label><input type="checkbox" disabled={mode !== 'custom' || busy} checked={tools.length > 0 && tools.every((tool) => selectedNames.has(tool.name))} onChange={(event) => setSelected((current) => { const next = updateVisibleSelection(current[upstream.id] ?? new Set(), tools.map((tool) => tool.name), event.target.checked); return next.size === 0 ? {} : { [upstream.id]: next }; })} />{t('profiles.selectVisible')}</label><span>{tools.length} / {catalogs[upstream.id]?.tools.length ?? 0} {t('profiles.shown')}</span></div>
          {tools.length === 0 && <p className="catalog-empty profile-empty">{t('profiles.noTools')}</p>}
          {tools.map((tool) => {
            const configuredRule = mode === 'custom' ? rules.find((candidate) => candidate.upstreamId === upstream.id && candidate.toolName === tool.name) : undefined;
            const rule = toolRules.find((candidate) => candidate.toolName === tool.name);
            const effective = profileToolOutcome(upstream, rules, mode, tool.name);
            const effectiveRule = mode === 'inherit'
              ? (upstream.defaultRules ?? []).find((candidate) => candidate.enabled && candidate.toolName === tool.name) ?? (upstream.defaultRules ?? []).find((candidate) => candidate.enabled && candidate.toolName === undefined)
              : rule ?? (serverRule?.enabled !== false ? serverRule : undefined);
            return <div className={`profile-tool-row${rule ? ' overridden' : ''}`} key={tool.name}>
              <input aria-label={`${t('profiles.select')} ${tool.name}`} type="checkbox" disabled={mode !== 'custom' || busy} checked={selectedNames.has(tool.name)} onChange={(event) => setSelected((current) => { const next = new Set(current[upstream.id] ?? []); event.target.checked ? next.add(tool.name) : next.delete(tool.name); return next.size === 0 ? {} : { [upstream.id]: next }; })} />
              <div className="tool-identity"><div><code>{tool.name}</code>{rule && <small className="override-badge">{t('profiles.override')}</small>}</div>{tool.description && <span title={tool.description}>{tool.description}</span>}</div>
              <StatePill conditional={(effectiveRule?.predicates?.length ?? 0) > 0} upstreamDefault={mode === 'inherit'} outcome={effective} inherited={mode === 'inherit' || (mode === 'custom' && rule === undefined && serverRule?.enabled !== false && serverRule !== undefined)} />
              <Segments value={rule?.outcome ?? ''} disabled={busy || mode !== 'custom'} clearLabel={t('profiles.useSharedRule')} onChange={(value) => value === '' ? configuredRule && onRemoveRule(configuredRule) : onSetRule(upstream.id, tool.name, value)} />
              {configuredRule && ruleDetails?.(configuredRule)}
            </div>;
          })}
        </div>}
      </section>;
    })}
    {selectedCount > 0 && <div className="bulk-action-bar"><strong>{selectedCount} {t('profiles.tools')}</strong>{bulkError && <small role="alert">{t('profiles.bulkFailed')}</small>}<span />{outcomes.map((outcome) => <button className={outcome} type="button" disabled={busy || bulkBusy} key={outcome} onClick={() => void applyBulk(outcome)}>{label(t, outcome)}</button>)}<button type="button" disabled={busy || bulkBusy} onClick={() => void applyBulk('inherit')}>{t(variant === 'defaults' ? 'profiles.inherit' : 'profiles.clearRule')}</button><button className="icon-button" type="button" aria-label={t('profiles.clearSelection')} onClick={() => setSelected({})}><Icon name="close" /></button></div>}
  </div>;
}

export const ProfileMatrix = ToolRulesMatrix;
