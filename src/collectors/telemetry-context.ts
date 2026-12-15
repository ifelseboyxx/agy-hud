import { normalizeFixedBreakdownCounts, resolveRowEffectiveContextUsed } from '../core/context-breakdown.ts';
import { reconcileContextBudget } from '../core/context-budget.ts';
import { isFiniteNum, isPlainObject, nonEmptyStr, normalizePositiveSafeInt } from '../core/guards.ts';
import {
  canonicalizeModelFamily,
  LEGACY_ORCHESTRATOR_ENUMS,
  MAX_CANONICAL_MODEL_RAW_LEN,
  resolveKnownModelPlaceholder,
  sanitizeBoundedModelInput,
} from '../core/model-names.ts';
import type {
  CliSettings,
  CompactionSummary,
  ContextBreakdownSummary,
  ModelRoleContextEntry,
  StatusLineData,
} from '../types.ts';
import { computeCompactedUsed, type CompactionCheckpoint } from './compaction.ts';
import type { GenMetadataRow, TailGenExtras } from './proto-wire.ts';

interface ModelGroupAcc {
  model: string;
  role?: 'planner' | 'executor';
  genCount: number;
  lastCtxUsed: number;
  lastCtxMax: number;
}

export interface ContextAndRoleEvaluation {
  readonly ctxUsed: number | null;
  readonly ctxMax: number | null;
  readonly ctxPctFallback: number | null;
  readonly autoCompactOverride: string | null;
  readonly contextBreakdown: ContextBreakdownSummary | null;
  readonly compaction: CompactionSummary | null;
  readonly modelRoles: ModelRoleContextEntry[] | null;
  readonly truncationReason: 'cache-ttl-expired' | 'max-token-limit' | null;
}

export interface HostBudgetReconciliationFields {
  readonly activeModelName: string | null;
  readonly activeModelId: string | null;
  readonly stdinUsedPct: number | null;
  readonly nominalWindowSize: number | null;
  readonly autoCompactOverrideRaw: string | null;
}

export function buildHostBudgetReconciliationFields(
  data: StatusLineData,
  autoCompactOverride?: string | null,
): HostBudgetReconciliationFields {
  const ctxObj = data.context_window;
  return {
    activeModelName: sanitizeBoundedModelInput(data.model?.display_name),
    activeModelId: sanitizeBoundedModelInput(data.model?.id),
    stdinUsedPct: isFiniteNum(ctxObj?.used_percentage) ? ctxObj.used_percentage : null,
    nominalWindowSize: normalizePositiveSafeInt(ctxObj?.context_window_size),
    autoCompactOverrideRaw: autoCompactOverride ?? null,
  };
}

function resolveRowModelName(row: GenMetadataRow | undefined): string | null {
  if (!row) return null;
  const modelKey = nonEmptyStr(row.modelKey);
  if (modelKey !== undefined) {
    if (canonicalizeModelFamily(modelKey) !== null) return modelKey;
    const knownFromEnum = resolveKnownModelPlaceholder(undefined, row.modelEnum);
    if (knownFromEnum !== null) return knownFromEnum;
    return modelKey;
  }
  return row.modelEnum !== undefined ? String(row.modelEnum) : null;
}

function canReuseRowCtxMaxForModel(
  lastRowModel: string | null,
  lastRowFamily: string | null,
  lastRowFallbackKey: string | null,
  candidateModel: string | null,
): boolean {
  if (lastRowModel === null || candidateModel === null) return false;
  const candidateFamily = canonicalizeModelFamily(candidateModel);
  if (lastRowFamily !== null || candidateFamily !== null) {
    return lastRowFamily !== null && lastRowFamily === candidateFamily;
  }
  if (lastRowFallbackKey === null || candidateModel.length > MAX_CANONICAL_MODEL_RAW_LEN) {
    return false;
  }
  return lastRowFallbackKey === candidateModel.trim().toLowerCase();
}

function isOrchestratorSession(
  valid: readonly GenMetadataRow[],
  tail: TailGenExtras | null,
  cliSettings: CliSettings | undefined,
  data: StatusLineData,
): boolean {
  if (tail !== null && tail.execModelEnum > 0) return true;
  const last = valid[valid.length - 1];
  if (last?.modelEnum !== undefined && LEGACY_ORCHESTRATOR_ENUMS.has(last.modelEnum)) return true;
  const displayName =
    sanitizeBoundedModelInput(data.model?.display_name) ?? sanitizeBoundedModelInput(data.model?.id) ?? '';
  return isPlainObject(cliSettings?.orchestrator) && displayName.startsWith('Orchestrator');
}

function resolveRowRoleTag(
  modelKey: string,
  modelEnum: number | undefined,
  tail: TailGenExtras | null,
  cliSettings: CliSettings | undefined,
): 'planner' | 'executor' | undefined {
  if (tail !== null && tail.execModelEnum > 0) {
    if (modelEnum === tail.execModelEnum) return 'executor';
    if (tail.planModelEnum > 0 && modelEnum === tail.planModelEnum) return 'planner';
    return undefined;
  }
  if (modelEnum === 1667) return 'planner';
  if (modelEnum === 1669) return 'executor';
  const orch = cliSettings?.orchestrator;
  if (isPlainObject(orch)) {
    const planner = nonEmptyStr(orch.planner)?.toLowerCase() ?? '';
    const executor = nonEmptyStr(orch.executor)?.toLowerCase() ?? '';
    const lower = modelKey.toLowerCase();
    if (planner.length > 0 && lower === planner) return 'planner';
    if (executor.length > 0 && lower === executor) return 'executor';
    const plannerBase = planner.split('(')[0]?.trim() ?? '';
    const executorBase = executor.split('(')[0]?.trim() ?? '';
    const sameBase = plannerBase.length > 0 && plannerBase === executorBase;
    if (!sameBase) {
      if (plannerBase.length > 0 && lower.includes(plannerBase)) return 'planner';
      if (executorBase.length > 0 && lower.includes(executorBase)) return 'executor';
    }
  }
  return undefined;
}

function computeCompactionSummary(
  valid: readonly GenMetadataRow[],
  ckpt: CompactionCheckpoint | null,
  compacted: boolean,
  effectiveCtxUsed: number | null,
): CompactionSummary | null {
  if (ckpt === null || ckpt.compactionCount < 1) return null;
  let preUsed: number | null = null;
  let postUsed: number | null = compacted ? effectiveCtxUsed : null;

  for (const row of valid) {
    const stepPos = row.stepIdx ?? -1;
    const producedPos = row.minStepIdx ?? (stepPos >= 0 ? stepPos + 1 : -1);
    const rowUsed = resolveRowEffectiveContextUsed(row.ctxUsed, row.in + row.cw + row.cr);
    if (stepPos >= 0 && stepPos < ckpt.idx && rowUsed > 0) {
      preUsed = rowUsed;
    } else if (!compacted && postUsed === null && producedPos > ckpt.idx && rowUsed > 0) {
      postUsed = rowUsed;
    }
  }
  if (preUsed === null && valid.length > 0) {
    const last = valid[valid.length - 1];
    const lastUsed = last ? resolveRowEffectiveContextUsed(last.ctxUsed, last.in + last.cw + last.cr) : 0;
    if (lastUsed > 0) preUsed = lastUsed;
  }
  return { count: ckpt.compactionCount, active: compacted, preUsed, postUsed };
}

export function evaluateContextAndRoles(
  valid: readonly GenMetadataRow[],
  tail: TailGenExtras | null,
  ckpt: CompactionCheckpoint | null,
  compacted: boolean,
  cliSettings: CliSettings | undefined,
  data: StatusLineData,
  autoCompactOverride?: string | null,
): ContextAndRoleEvaluation {
  const orchestrator = isOrchestratorSession(valid, tail, cliSettings, data);
  const modelMap = new Map<string, ModelGroupAcc>();
  const seenRoles = new Set<'planner' | 'executor'>();
  const latestRoleCtxMax: Partial<Record<'planner' | 'executor', number>> = {};
  for (const row of valid) {
    const key = nonEmptyStr(row.modelKey) ?? (row.modelEnum !== undefined ? String(row.modelEnum) : '');
    if (key.length === 0) continue;
    const role = orchestrator ? resolveRowRoleTag(key, row.modelEnum, tail, cliSettings) : undefined;
    const groupKey =
      role !== undefined ? (row.modelEnum !== undefined ? `${role}\0enum:${row.modelEnum}` : `${role}\0${key}`) : key;
    let group = modelMap.get(groupKey);
    if (!group) {
      group = {
        model: key,
        ...(role !== undefined ? { role } : {}),
        genCount: 0,
        lastCtxUsed: 0,
        lastCtxMax: 0,
      };
      modelMap.set(groupKey, group);
    } else if (role !== undefined && row.modelEnum !== undefined) {
      group.model = key;
    }
    group.genCount += 1;
    const rowUsed = resolveRowEffectiveContextUsed(row.ctxUsed, row.in + row.cw + row.cr);
    if (rowUsed > 0) group.lastCtxUsed = rowUsed;
    const validRowMax = normalizePositiveSafeInt(row.ctxMax);
    if (validRowMax !== null) group.lastCtxMax = validRowMax;
    if (role !== undefined) {
      seenRoles.add(role);
      if (validRowMax !== null) latestRoleCtxMax[role] = validRowMax;
    }
  }

  const modelRoleEntries: ModelRoleContextEntry[] = [...modelMap.values()].map((g) => ({
    model: g.model,
    ...(g.role !== undefined ? { role: g.role } : {}),
    genCount: g.genCount,
    lastCtxUsed: g.lastCtxUsed,
    lastCtxMax: g.lastCtxMax,
  }));

  let ctxMax: number | null = null;
  if (orchestrator) {
    if (latestRoleCtxMax.planner !== undefined && latestRoleCtxMax.executor !== undefined) {
      ctxMax = Math.min(latestRoleCtxMax.planner, latestRoleCtxMax.executor);
    } else if (latestRoleCtxMax.planner !== undefined && !seenRoles.has('executor')) {
      ctxMax = latestRoleCtxMax.planner;
    } else if (latestRoleCtxMax.executor !== undefined && !seenRoles.has('planner')) {
      ctxMax = latestRoleCtxMax.executor;
    }
  }
  const last = valid[valid.length - 1];
  const lastRowModel = resolveRowModelName(last);
  const lastRowFamily = canonicalizeModelFamily(lastRowModel);
  const lastRowFallbackKey =
    lastRowFamily === null && lastRowModel !== null && lastRowModel.length <= MAX_CANONICAL_MODEL_RAW_LEN
      ? lastRowModel.trim().toLowerCase()
      : null;
  let ctxMaxOwnerModel: string | null = null;
  if (!orchestrator && ctxMax === null) {
    for (let i = valid.length - 1; i >= 0; i -= 1) {
      const candidate = valid[i];
      const validMax = candidate ? normalizePositiveSafeInt(candidate.ctxMax) : null;
      if (validMax === null) continue;
      const candidateModel = resolveRowModelName(candidate);
      if (
        i < valid.length - 1 &&
        !canReuseRowCtxMaxForModel(lastRowModel, lastRowFamily, lastRowFallbackKey, candidateModel)
      ) {
        continue;
      }
      ctxMax = validMax;
      ctxMaxOwnerModel = candidateModel;
      break;
    }
  }

  const tailBreakdown = tail?.breakdown ?? null;
  const rawCtxUsed =
    compacted && ckpt !== null
      ? computeCompactedUsed(valid, ckpt, tailBreakdown)
      : last && last.ctxUsed > 0
        ? last.ctxUsed
        : null;
  const lastStepIn = last ? last.in + last.cw + last.cr : 0;
  const reconciled = reconcileContextBudget({
    genCount: valid.length,
    sqliteCtxUsed: rawCtxUsed,
    sqliteCtxMax: ctxMax,
    compacted,
    isOrchestrator: orchestrator,
    lastModelName: ctxMaxOwnerModel ?? lastRowModel,
    ...buildHostBudgetReconciliationFields(data, autoCompactOverride),
    dbReadFailed: false,
  });

  const finalCtxUsed = reconciled.ctxUsed;
  const finalCtxMax = reconciled.ctxMax;
  const effectiveUsed =
    !compacted && finalCtxUsed !== null ? resolveRowEffectiveContextUsed(finalCtxUsed, lastStepIn) : finalCtxUsed;

  let contextBreakdown: ContextBreakdownSummary | null = null;
  if (
    reconciled.source !== 'stdin-pct-only' &&
    tailBreakdown !== null &&
    finalCtxMax !== null &&
    effectiveUsed !== null
  ) {
    const messages = compacted && ckpt !== null ? ckpt.msgTokensEstimate : tailBreakdown.messages;
    contextBreakdown = {
      ...normalizeFixedBreakdownCounts(tailBreakdown),
      messages,
      free: Math.max(0, finalCtxMax - effectiveUsed),
      budget: finalCtxMax,
      used: effectiveUsed,
      compacted,
      estimatedMessages: compacted,
    };
  }

  const modelRoles: ModelRoleContextEntry[] | null = modelRoleEntries.length >= 2 ? modelRoleEntries : null;

  const truncationCode = tail?.truncationReason ?? 0;
  const truncationReason = truncationCode === 1 ? 'cache-ttl-expired' : truncationCode === 2 ? 'max-token-limit' : null;
  const compaction = computeCompactionSummary(valid, ckpt, compacted, effectiveUsed);

  return {
    ctxUsed: finalCtxUsed,
    ctxMax: finalCtxMax,
    ctxPctFallback: reconciled.ctxPctFallback,
    autoCompactOverride: reconciled.activeOverrideLabel,
    contextBreakdown,
    compaction,
    modelRoles,
    truncationReason,
  };
}
