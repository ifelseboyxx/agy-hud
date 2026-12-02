import type { ContextBreakdownSummary, SessionTelemetry } from '../telemetry-types.ts';
import { isFiniteNum } from './guards.ts';

export type ContextBreakdownFixedKey =
  | 'system'
  | 'rules'
  | 'skills'
  | 'subagents'
  | 'tools'
  | 'mcp'
  | 'workflows'
  | 'plugins'
  | 'flows';

export type ExtendedContextBreakdownKey = 'subagents' | 'workflows' | 'plugins' | 'flows';

export interface ContextBreakdownCategorySpec {
  readonly key: ContextBreakdownFixedKey;
  readonly label: string;
  readonly optional: boolean;
  readonly omitWhenZero: boolean;
}

export const EXTENDED_CONTEXT_BREAKDOWN_KEYS: readonly ExtendedContextBreakdownKey[] = [
  'subagents',
  'workflows',
  'plugins',
  'flows',
];

export const FIXED_CONTEXT_BREAKDOWN_SPECS: readonly ContextBreakdownCategorySpec[] = [
  { key: 'system', label: 'System', optional: false, omitWhenZero: false },
  { key: 'rules', label: 'Rules', optional: true, omitWhenZero: false },
  { key: 'skills', label: 'Skills', optional: true, omitWhenZero: false },
  { key: 'subagents', label: 'Subagents', optional: true, omitWhenZero: true },
  { key: 'tools', label: 'Tools', optional: true, omitWhenZero: false },
  { key: 'mcp', label: 'MCP', optional: true, omitWhenZero: false },
  { key: 'workflows', label: 'Workflows', optional: true, omitWhenZero: true },
  { key: 'plugins', label: 'Plugins', optional: true, omitWhenZero: true },
  { key: 'flows', label: 'Flows', optional: true, omitWhenZero: true },
];

export type ContextBreakdownCountFields = Pick<ContextBreakdownSummary, ContextBreakdownFixedKey | 'messages'>;

export function sumFixedContextOverhead(counts: ContextBreakdownCountFields): number {
  let total = 0;
  for (const spec of FIXED_CONTEXT_BREAKDOWN_SPECS) {
    total += counts[spec.key] ?? 0;
  }
  return total;
}

export function resolveRowEffectiveContextUsed(ctxUsed: number, providerInputTokens: number): number {
  const local = Number.isFinite(ctxUsed) && ctxUsed > 0 ? ctxUsed : 0;
  const prov = Number.isFinite(providerInputTokens) && providerInputTokens > 0 ? providerInputTokens : 0;
  return Math.max(local, prov);
}

export function resolveEffectiveContextUsed(
  telemetry: Pick<SessionTelemetry, 'ctxUsed' | 'providerInputTokens' | 'compacted'> | null | undefined,
): number | null {
  if (!telemetry || !isFiniteNum(telemetry.ctxUsed)) {
    return null;
  }
  if (telemetry.compacted === true) {
    return telemetry.ctxUsed;
  }
  const provIn = telemetry.providerInputTokens;
  if (isFiniteNum(provIn) && provIn > telemetry.ctxUsed) {
    return provIn;
  }
  return telemetry.ctxUsed;
}

export function normalizeFixedBreakdownCounts(
  counts: ContextBreakdownCountFields,
): Record<ContextBreakdownFixedKey, number> {
  return {
    system: counts.system,
    rules: counts.rules,
    skills: counts.skills,
    subagents: counts.subagents ?? 0,
    tools: counts.tools,
    mcp: counts.mcp,
    workflows: counts.workflows ?? 0,
    plugins: counts.plugins ?? 0,
    flows: counts.flows ?? 0,
  };
}
