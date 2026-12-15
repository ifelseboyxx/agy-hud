import {
  type ContextBreakdownFixedKey,
  FIXED_CONTEXT_BREAKDOWN_SPECS,
  resolveEffectiveContextUsed,
} from '../core/context-breakdown.ts';
import { sanitizeAutoCompactOverrideRaw } from '../core/context-budget.ts';
import { isFiniteNum, normalizePositiveSafeInt } from '../core/guards.ts';
import type { SnapshotAgent, SubagentAggregateRollup, SubagentTelemetryRollup } from '../snapshot-types.ts';
import type { AgentsKind, ContextBreakdownSummary, SessionTelemetry } from '../types.ts';
import { fmtTokens } from './telemetry-format.ts';

export type ContextCategoryKey = ContextBreakdownFixedKey | 'messages' | 'free';

export interface ContextBreakdownRowModel {
  readonly key: ContextCategoryKey;
  readonly label: string;
  readonly tokens: number;
  readonly tokenText: string;
  readonly shareText: string;
  readonly optional: boolean;
  readonly estimated: boolean;
}

export interface ContextRoleRowModel {
  readonly model: string;
  readonly role: string | null;
  readonly genCount: number;
  readonly ctxText: string;
}

export interface ContextSectionModel {
  readonly used: number | null;
  readonly budget: number | null;
  readonly headingSuffix: string;
  readonly metaNotes: readonly string[];
  readonly breakdown: ContextBreakdownSummary | null;
  readonly rows: readonly ContextBreakdownRowModel[];
  readonly roles: readonly ContextRoleRowModel[];
}

export interface AgentsHeadingSummary {
  readonly heading: string;
  readonly aliveCount: number;
  readonly doneCount: number;
}

function formatSharePct(tokens: number, budget: number): string {
  if (budget <= 0 || tokens <= 0) return '0%';
  const pct = (tokens / budget) * 100;
  return pct < 1 ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
}

export function hasContextSectionData(telemetry: SessionTelemetry | null | undefined): boolean {
  if (!telemetry) return false;
  if (telemetry.contextBreakdown !== undefined && telemetry.contextBreakdown !== null) return true;
  if (telemetry.compaction !== undefined && telemetry.compaction !== null) return true;
  if (
    sanitizeAutoCompactOverrideRaw(telemetry.autoCompactOverride) !== null &&
    normalizePositiveSafeInt(telemetry.ctxMax) !== null
  ) {
    return true;
  }
  return telemetry.modelRoles !== undefined && telemetry.modelRoles !== null && telemetry.modelRoles.length >= 2;
}

export function buildContextSectionModel(
  telemetry: SessionTelemetry | null | undefined,
  nominalWindowSize?: number | null,
): ContextSectionModel | null {
  if (!telemetry || !hasContextSectionData(telemetry)) {
    return null;
  }
  const bd = telemetry.contextBreakdown ?? null;
  const budget = normalizePositiveSafeInt(bd?.budget ?? telemetry.ctxMax);
  const nominal = normalizePositiveSafeInt(nominalWindowSize);
  const used = resolveEffectiveContextUsed(telemetry) ?? bd?.used ?? telemetry.ctxUsed ?? null;
  const tilde = telemetry.compacted === true ? '~' : '';
  const headingSuffix =
    isFiniteNum(used) && budget !== null
      ? ` · ${tilde}${fmtTokens(used)}/${fmtTokens(budget)} (${Math.min(100, Math.round((used / budget) * 100))}%)`
      : '';

  const metaNotes: string[] = [];
  if (nominal !== null && budget !== null && nominal !== budget) {
    metaNotes.push(`Nominal ${fmtTokens(nominal)}`);
  }
  const overrideLabel = sanitizeAutoCompactOverrideRaw(telemetry.autoCompactOverride);
  if (overrideLabel !== null && budget !== null) {
    metaNotes.push(`Override ${overrideLabel}`);
  }
  if (isFiniteNum(telemetry.providerInputTokens) && telemetry.providerInputTokens > 0) {
    metaNotes.push(`Provider in: ${fmtTokens(telemetry.providerInputTokens)}`);
    if (
      telemetry.compacted !== true &&
      bd !== null &&
      isFiniteNum(telemetry.ctxUsed) &&
      isFiniteNum(used) &&
      used > telemetry.ctxUsed &&
      fmtTokens(used) !== fmtTokens(telemetry.ctxUsed)
    ) {
      metaNotes.push(`Local est.: ${fmtTokens(telemetry.ctxUsed)}`);
    }
  }
  if (telemetry.truncationReason) {
    metaNotes.push(`Truncation: ${telemetry.truncationReason}`);
  }
  if (telemetry.compaction && telemetry.compaction.count >= 1) {
    const pre = isFiniteNum(telemetry.compaction.preUsed) ? fmtTokens(telemetry.compaction.preUsed) : '?';
    const post = isFiniteNum(telemetry.compaction.postUsed)
      ? `${telemetry.compaction.active ? '~' : ''}${fmtTokens(telemetry.compaction.postUsed)}`
      : '?';
    metaNotes.push(`Compacted ×${telemetry.compaction.count} (${pre} -> ${post})`);
  }

  const rows: ContextBreakdownRowModel[] = [];
  if (bd !== null && bd.budget > 0) {
    const pushRow = (
      key: ContextCategoryKey,
      label: string,
      tokens: number,
      optional: boolean,
      estimated: boolean,
    ): void => {
      rows.push({
        key,
        label,
        tokens,
        tokenText: `${estimated ? '~' : ''}${fmtTokens(tokens)}`,
        shareText: formatSharePct(tokens, bd.budget),
        optional,
        estimated,
      });
    };
    for (const spec of FIXED_CONTEXT_BREAKDOWN_SPECS) {
      const tokens = bd[spec.key] ?? 0;
      if (spec.omitWhenZero && tokens <= 0) continue;
      pushRow(spec.key, spec.label, tokens, spec.optional, false);
    }
    pushRow('messages', 'Messages', bd.messages, false, bd.estimatedMessages);
    const freeTokens =
      telemetry.compacted !== true && isFiniteNum(used) ? Math.min(bd.free, Math.max(0, bd.budget - used)) : bd.free;
    pushRow('free', 'Free', freeTokens, false, false);
  }

  const roles: ContextRoleRowModel[] = [];
  if (telemetry.modelRoles && telemetry.modelRoles.length >= 2) {
    for (const entry of telemetry.modelRoles) {
      const roleCtxMax = normalizePositiveSafeInt(entry.lastCtxMax);
      const ctxText =
        roleCtxMax !== null ? `${fmtTokens(entry.lastCtxUsed)}/${fmtTokens(roleCtxMax)}` : fmtTokens(entry.lastCtxUsed);
      roles.push({
        model: entry.model,
        role: entry.role ?? null,
        genCount: entry.genCount,
        ctxText,
      });
    }
  }

  return { used, budget, headingSuffix, metaNotes, breakdown: bd, rows, roles };
}

export function formatSubagentTelemetryParts(tel: SubagentTelemetryRollup | null | undefined): string[] {
  if (!tel) return [];
  const parts: string[] = [];
  if (tel.ctxUsed !== null) {
    parts.push(
      tel.ctxMax !== null && tel.ctxMax > 0
        ? `Ctx ${fmtTokens(tel.ctxUsed)}/${fmtTokens(tel.ctxMax)}`
        : `Ctx ${fmtTokens(tel.ctxUsed)}`,
    );
  }
  if (tel.totalInputTokens > 0 || tel.totalOutputTokens > 0) {
    parts.push(`${fmtTokens(tel.totalInputTokens)}/${fmtTokens(tel.totalOutputTokens)}`);
  }
  if (tel.cachePct !== null) parts.push(`Cache ${tel.cachePct}%`);
  if (tel.tps !== null && tel.tps > 0) parts.push(`${Math.round(tel.tps)} tok/s`);
  if (tel.retryCount > 0) parts.push(`retry ×${tel.retryCount}`);
  if (tel.errorCount > 0) parts.push(`err ×${tel.errorCount}`);
  return parts;
}

export function formatSubagentRollupParts(rollup: SubagentAggregateRollup | null | undefined): string[] {
  if (!rollup || rollup.measuredCount <= 0) return [];
  const parts = [
    `${rollup.measuredCount}/${rollup.childCount} measured`,
    `${rollup.totalGenCount} gens`,
    `In ${fmtTokens(rollup.totalInputTokens)}`,
    rollup.totalThinkingTokens > 0
      ? `Out ${fmtTokens(rollup.totalOutputTokens)} (think ${fmtTokens(rollup.totalThinkingTokens)})`
      : `Out ${fmtTokens(rollup.totalOutputTokens)}`,
  ];
  if (rollup.cachePct !== null) parts.push(`Cache ${rollup.cachePct}%`);
  if (rollup.retryCount > 0) parts.push(`Retries ×${rollup.retryCount}`);
  if (rollup.errorCount > 0) parts.push(`Errors ×${rollup.errorCount}`);
  return parts;
}

export function formatToolsSectionHeading(runningCount: number, completedTypes: number, totalCalls: number): string {
  return `Tools (${runningCount} running · ${completedTypes} types · ${totalCalls} calls)`;
}

export function formatAgentsSectionHeading(
  kind: AgentsKind,
  agents: readonly Pick<SnapshotAgent, 'state'>[],
): AgentsHeadingSummary {
  const aliveCount = agents.filter((a) => a.state !== 'done').length;
  const doneCount = agents.length - aliveCount;
  const heading =
    kind === 'swarm'
      ? `Swarm (${aliveCount} alive · ${doneCount} stopped)`
      : `Agents (${aliveCount} alive · ${doneCount} done)`;
  return { heading, aliveCount, doneCount };
}
