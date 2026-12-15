import type { CliSettings, StatusLineData } from '../types.ts';
import { isPlainObject, nonEmptyStr } from './guards.ts';
import { sanitizeTerminalLabel } from './terminal-text.ts';

const VERIFIED_MODEL_BY_ENUM: Readonly<Record<number, string>> = {
  1026: 'Claude Opus 4.6 (Thinking)',
  1035: 'Claude Sonnet 4.6 (Thinking)',
  1318: 'Gemini 3.8 Flash (High)',
  1319: 'Gemini 3.8 Flash (Medium)',
  1320: 'Gemini 3.8 Flash (Low)',
  1417: 'Gemini 4 Argon (High)',
  1418: 'Gemini 4 Argon (Medium)',
  1427: 'Gemini 4 Carbon (High)',
  1437: 'Gemini 4 Carbon (Medium)',
  1525: 'Gemini 4 Hydrogen (High)',
  1526: 'Gemini 4 Hydrogen (Medium)',
  1528: 'Gemini 4 Hydrogen (XHigh)',
  1530: 'Gemini 4 Hydrogen (High)',
  1531: 'Gemini 4 Hydrogen (XHigh)',
  1532: 'Gemini 4 Neon (High)',
  1535: 'Gemini 4 Neon (XHigh)',
  1667: 'Orchestrator (Carbon)',
  1669: 'Gemini 4 Hydrogen (Orchestrator)',
};

const VERIFIED_MODEL_BY_PLACEHOLDER: Readonly<Record<string, string>> = {
  MODEL_PLACEHOLDER_M26: 'Claude Opus 4.6 (Thinking)',
  MODEL_PLACEHOLDER_M35: 'Claude Sonnet 4.6 (Thinking)',
  MODEL_PLACEHOLDER_M318: 'Gemini 3.8 Flash (High)',
  MODEL_PLACEHOLDER_M319: 'Gemini 3.8 Flash (Medium)',
  MODEL_PLACEHOLDER_M320: 'Gemini 3.8 Flash (Low)',
  MODEL_PLACEHOLDER_M417: 'Gemini 4 Argon (High)',
  MODEL_PLACEHOLDER_M418: 'Gemini 4 Argon (Medium)',
  MODEL_PLACEHOLDER_M427: 'Gemini 4 Carbon (High)',
  MODEL_PLACEHOLDER_M437: 'Gemini 4 Carbon (Medium)',
  MODEL_PLACEHOLDER_M525: 'Gemini 4 Hydrogen (High)',
  MODEL_PLACEHOLDER_M526: 'Gemini 4 Hydrogen (Medium)',
  MODEL_PLACEHOLDER_M528: 'Gemini 4 Hydrogen (XHigh)',
  MODEL_PLACEHOLDER_M530: 'Gemini 4 Hydrogen (High)',
  MODEL_PLACEHOLDER_M531: 'Gemini 4 Hydrogen (XHigh)',
  MODEL_PLACEHOLDER_M532: 'Gemini 4 Neon (High)',
  MODEL_PLACEHOLDER_M535: 'Gemini 4 Neon (XHigh)',
  MODEL_PLACEHOLDER_M667: 'Orchestrator (Carbon)',
  MODEL_PLACEHOLDER_M669: 'Gemini 4 Hydrogen (Orchestrator)',
};

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

const GEMINI4_SLUG_RE = /^gemini-4-([a-z]+)(?:-tiered-(low|medium|high|xhigh|max))?$/i;
const GEMINI38_FLASH_RE = /^gemini-3[.-]8-flash(?:-.+)?$/i;
const CLAUDE_SLUG_RE = /^claude-(opus|sonnet|haiku)-(\d+)[.-](\d+)(?:-(thinking))?$/i;
const GPT_OSS_RE = /^gpt-oss-120b(?:-(low|medium|high|xhigh|max))?$/i;

export const LEGACY_ORCHESTRATOR_ENUMS: ReadonlySet<number> = new Set([1667, 1669]);

function capitalizeWord(word: string): string {
  return word.length > 0 ? `${word[0]?.toUpperCase() ?? ''}${word.slice(1).toLowerCase()}` : '';
}

export function resolveKnownModelPlaceholder(modelEnumStr?: string, modelEnumNum?: number): string | null {
  const key = nonEmptyStr(modelEnumStr)?.toUpperCase();
  if (key !== undefined && Object.hasOwn(VERIFIED_MODEL_BY_PLACEHOLDER, key)) {
    return VERIFIED_MODEL_BY_PLACEHOLDER[key] ?? null;
  }
  if (
    typeof modelEnumNum === 'number' &&
    Number.isInteger(modelEnumNum) &&
    Object.hasOwn(VERIFIED_MODEL_BY_ENUM, modelEnumNum)
  ) {
    return VERIFIED_MODEL_BY_ENUM[modelEnumNum] ?? null;
  }
  return null;
}

export function normalizeResponseModelSlug(rawSlug: string | undefined): string | null {
  const slug = nonEmptyStr(rawSlug);
  if (slug === undefined) return null;

  const g4 = GEMINI4_SLUG_RE.exec(slug);
  if (g4?.[1]) {
    const element = capitalizeWord(g4[1]);
    const effort = g4[2] ? EFFORT_LABELS[g4[2].toLowerCase()] : undefined;
    return effort !== undefined ? `Gemini 4 ${element} (${effort})` : `Gemini 4 ${element}`;
  }

  if (GEMINI38_FLASH_RE.test(slug)) {
    return 'Gemini 3.8 Flash';
  }

  const claude = CLAUDE_SLUG_RE.exec(slug);
  if (claude?.[1] && claude[2] && claude[3]) {
    const family = capitalizeWord(claude[1]);
    const suffix = claude[4] ? ' (Thinking)' : '';
    return `Claude ${family} ${claude[2]}.${claude[3]}${suffix}`;
  }

  const gptOss = GPT_OSS_RE.exec(slug);
  if (gptOss) {
    const effort = gptOss[1] ? EFFORT_LABELS[gptOss[1].toLowerCase()] : undefined;
    return effort !== undefined ? `GPT-OSS 120B (${effort})` : 'GPT-OSS 120B';
  }

  return null;
}

export interface GenModelNameFields {
  readonly displayName?: string;
  readonly modelEnumStr?: string;
  readonly modelEnum?: number;
  readonly responseModel?: string;
}

export const MAX_CANONICAL_MODEL_RAW_LEN = 512;
const UNRESOLVED_PLACEHOLDER_RE = /^MODEL_PLACEHOLDER_/i;
const NUMERIC_ENUM_RE = /^\d+$/;

export function resolveGenModelDisplayName(fields: GenModelNameFields): string {
  const direct = nonEmptyStr(fields.displayName);
  if (direct !== undefined) {
    if (!UNRESOLVED_PLACEHOLDER_RE.test(direct) && !NUMERIC_ENUM_RE.test(direct)) {
      return direct;
    }
    const resolvedDirect = resolveKnownModelPlaceholder(
      direct,
      NUMERIC_ENUM_RE.test(direct) ? Number(direct) : undefined,
    );
    if (resolvedDirect !== null) return resolvedDirect;
  }
  const known = resolveKnownModelPlaceholder(fields.modelEnumStr, fields.modelEnum);
  if (known !== null) return known;
  const slug = normalizeResponseModelSlug(fields.responseModel);
  if (slug !== null) return slug;
  if (direct !== undefined) return direct;
  const rawEnum = nonEmptyStr(fields.modelEnumStr);
  if (rawEnum !== undefined) return rawEnum;
  if (typeof fields.modelEnum === 'number' && Number.isInteger(fields.modelEnum) && fields.modelEnum > 0) {
    return String(fields.modelEnum);
  }
  return '';
}

const TRAILING_EFFORT_PAREN_RE = /\((low|medium|high|xhigh|max)\)$/i;
const ID_EFFORT_SUFFIX_RE = /(?:^|[-_])(low|medium|high|xhigh|max)$/i;
const ORCHESTRATOR_PREFIX = 'Orchestrator';
const ORCHESTRATOR_PAREN_RE = /^Orchestrator\s*\((.+)\)\s*$/i;

function stripTrailingEffort(raw: string): { readonly name: string; readonly effort: string } {
  const trimmed = raw.trimEnd();
  if (!trimmed.endsWith(')')) return { name: trimmed, effort: '' };
  const match = TRAILING_EFFORT_PAREN_RE.exec(trimmed);
  if (match?.[1] === undefined) return { name: trimmed, effort: '' };
  return {
    name: trimmed.slice(0, match.index).trimEnd(),
    effort: match[1].toLowerCase(),
  };
}

const MODEL_PEAK_EFFORT_RULES: ReadonlyArray<readonly [RegExp, 'high' | 'xhigh']> = [
  [/(?:^|[^a-z0-9])(?:neon|hydrogen)(?:$|[^a-z0-9])/i, 'xhigh'],
  [/(?:^|[^a-z0-9])(?:carbon|argon|flash|opus|sonnet|haiku)(?:$|[^a-z0-9])/i, 'high'],
];

const EFFORT_TIER_RANK: Readonly<Record<string, number>> = {
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
};

export function resolveModelPeakEffort(modelNameOrId: string): 'high' | 'xhigh' | null {
  const text = modelNameOrId.trim();
  if (text.length === 0) return null;
  const resolved = resolveKnownModelPlaceholder(text) ?? normalizeResponseModelSlug(text) ?? text;
  for (const [pattern, peak] of MODEL_PEAK_EFFORT_RULES) {
    if (pattern.test(resolved) || (resolved !== text && pattern.test(text))) return peak;
  }
  return null;
}

export function isPeakEffortForModel(modelNameOrId: string, effort: string): boolean {
  const tier = effort.trim().toLowerCase();
  if (tier === 'max' || tier === 'xhigh') return true;
  const rank = EFFORT_TIER_RANK[tier];
  if (rank === undefined) return false;
  const peak = resolveModelPeakEffort(modelNameOrId);
  if (peak === null) return false;
  return rank >= (EFFORT_TIER_RANK[peak] ?? 4);
}

export type EffortPeakTier = 'none' | 'peak' | 'ultra';

export function resolveEffortPartPeakTier(effortPart: string, isPeak: boolean): EffortPeakTier {
  const tier = effortPart.trim().toLowerCase();
  if (tier === 'xhigh' || tier === 'max') {
    return 'ultra';
  }
  return isPeak ? 'peak' : 'none';
}

function getHighestEffortPeakTier(partTiers: readonly EffortPeakTier[]): EffortPeakTier {
  if (partTiers.includes('ultra')) return 'ultra';
  return partTiers.includes('peak') ? 'peak' : 'none';
}

function resolveModelRoleNames(modelName: string): string[] {
  const orchMatch = ORCHESTRATOR_PAREN_RE.exec(modelName.trim());
  return orchMatch?.[1] === undefined
    ? [modelName]
    : orchMatch[1]
        .split('/')
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
}

export function resolveEffortPeakFlags(modelName: string, effortParts: readonly string[]): boolean[] {
  if (effortParts.length === 0) return [];
  const roleNames = resolveModelRoleNames(modelName);

  if (effortParts.length === 1) {
    const tier = effortParts[0] ?? '';
    if (roleNames.length === 0) return [isPeakEffortForModel(modelName, tier)];
    return [roleNames.every((role) => isPeakEffortForModel(role, tier))];
  }
  return effortParts.map((part, idx) => isPeakEffortForModel(roleNames[idx] ?? roleNames[0] ?? modelName, part));
}

const MODEL_PREFIX_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ['Claude Opus ', 'Opus '],
  ['Claude Sonnet ', 'Sonnet '],
  ['Claude Haiku ', 'Haiku '],
  ['Gemini 4 ', 'G4 '],
  ['Gemini 3.8 ', 'G3.8 '],
];

// Whitespace is collapsed to single spaces before matching so optional space matching stays linear.
const MODEL_CANONICAL_SUFFIX_RE = / ?\((?:low|medium|high|xhigh|max|thinking|orchestrator)\)/gi;
const CANONICAL_PREFIX_ALIASES: ReadonlyArray<readonly [string, string]> = MODEL_PREFIX_ALIASES.map(
  ([prefix, short]) => [prefix.toLowerCase(), short.toLowerCase()] as const,
);

export function sanitizeBoundedModelInput(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > MAX_CANONICAL_MODEL_RAW_LEN) return null;
  const clean = sanitizeTerminalLabel(raw);
  return clean.length > 0 ? clean : null;
}

export function canonicalizeModelFamily(raw: string | null | undefined): string | null {
  const trimmed = sanitizeBoundedModelInput(raw);
  if (trimmed === null) return null;
  const resolved =
    resolveKnownModelPlaceholder(trimmed, NUMERIC_ENUM_RE.test(trimmed) ? Number(trimmed) : undefined) ??
    normalizeResponseModelSlug(trimmed) ??
    trimmed;
  // Unresolved placeholders or raw numeric enums cannot be compared safely against future display names.
  if (UNRESOLVED_PLACEHOLDER_RE.test(resolved) || NUMERIC_ENUM_RE.test(resolved)) {
    return null;
  }
  const collapsed = resolved.replace(/\s+/g, ' ').trim();
  let cleaned = collapsed.replace(MODEL_CANONICAL_SUFFIX_RE, '').replace(/\s+/g, ' ').trim().toLowerCase();
  for (const [prefix, short] of CANONICAL_PREFIX_ALIASES) {
    if (cleaned.startsWith(prefix)) {
      cleaned = short + cleaned.slice(prefix.length);
      break;
    }
  }
  cleaned = cleaned.trim();
  return cleaned.length > 0 ? cleaned : null;
}

const ORCH_ROLE_PREFIX_ALIASES: ReadonlyArray<readonly [string, string]> = [
  ['Gemini 4 ', ''],
  ['Gemini 3.8 ', 'G3.8 '],
  ['Claude Opus ', 'Opus '],
  ['Claude Sonnet ', 'Sonnet '],
  ['Claude Haiku ', 'Haiku '],
];

export interface ResolvedModelDisplay {
  name: string;
  effort: string;
  peakFlags?: readonly boolean[];
}

export interface ModelEffortStyle {
  readonly name: string;
  readonly effort: string;
  readonly parts: readonly string[];
  readonly partTiers: readonly EffortPeakTier[];
  readonly peakTier: EffortPeakTier;
}

export function resolveModelEffortStyle(model: ResolvedModelDisplay): ModelEffortStyle {
  const name = sanitizeTerminalLabel(model.name);
  const effort = sanitizeTerminalLabel(model.effort).toLowerCase();
  const parts = effort.length > 0 ? effort.split('/') : [];
  const peakFlags = model.peakFlags?.length === parts.length ? model.peakFlags : resolveEffortPeakFlags(name, parts);
  const partTiers = parts.map((part, index) => resolveEffortPartPeakTier(part, peakFlags[index] === true));
  return { name, effort, parts, partTiers, peakTier: getHighestEffortPeakTier(partTiers) };
}

function shortenOrchRole(rawRole: unknown): readonly [string, string] {
  const trimmed = typeof rawRole === 'string' ? rawRole.trim() : '';
  if (trimmed.length === 0) return ['', ''];
  const stripped = stripTrailingEffort(trimmed);
  let name = stripped.name;
  const effort = stripped.effort;
  for (const [prefix, short] of ORCH_ROLE_PREFIX_ALIASES) {
    if (name.startsWith(prefix)) {
      name = short + name.slice(prefix.length);
      break;
    }
  }
  return [name, effort];
}

export function resolveOrchestratorDisplay(
  rawName: string,
  rawEffort: string,
  cliSettings?: CliSettings,
): ResolvedModelDisplay | null {
  if (rawName !== ORCHESTRATOR_PREFIX && !rawName.startsWith(`${ORCHESTRATOR_PREFIX} (`)) return null;
  const orch = cliSettings?.orchestrator;
  if (!isPlainObject(orch)) return null;

  let [plannerName, plannerEff] = shortenOrchRole(orch.planner);
  const [executorName, executorEff] = shortenOrchRole(orch.executor);
  if (plannerName.length === 0 && executorName.length === 0) return null;
  if (plannerName.length === 0) {
    const parenMatch = ORCHESTRATOR_PAREN_RE.exec(rawName);
    plannerName = parenMatch?.[1] ? parenMatch[1].trim() : '';
  }

  const roles = [plannerName, executorName].filter((r) => r.length > 0);
  const name = roles.length > 0 ? `${ORCHESTRATOR_PREFIX} (${roles.join('/')})` : ORCHESTRATOR_PREFIX;

  const trimmedRawEffort = rawEffort.trim().toLowerCase();
  if (trimmedRawEffort.length > 0) {
    const rawParts = trimmedRawEffort.split('/');
    return {
      name,
      effort: trimmedRawEffort,
      peakFlags: resolveEffortPeakFlags(name, rawParts),
    };
  }

  const plannerPeak = isPeakEffortForModel(nonEmptyStr(plannerName) ?? name, plannerEff);
  const executorPeak = isPeakEffortForModel(nonEmptyStr(executorName) ?? name, executorEff);
  const hasPlanner = plannerEff.length > 0;
  const hasExecutor = executorEff.length > 0;
  const split = hasPlanner && hasExecutor && (plannerEff !== executorEff || plannerPeak !== executorPeak);
  const effort = split ? `${plannerEff}/${executorEff}` : hasPlanner ? plannerEff : executorEff;
  const peakFlags = split
    ? [plannerPeak, executorPeak]
    : effort.length > 0
      ? [hasPlanner ? plannerPeak : executorPeak]
      : undefined;
  return {
    name,
    effort,
    ...(peakFlags === undefined ? {} : { peakFlags }),
  };
}

function extractEffortFromModelId(rawId: string): string {
  if (rawId.length === 0) return '';
  const resolved = resolveKnownModelPlaceholder(rawId) ?? normalizeResponseModelSlug(rawId);
  if (resolved !== null) {
    const stripped = stripTrailingEffort(resolved);
    if (stripped.effort.length > 0) return stripped.effort;
  }
  const suffixMatch = ID_EFFORT_SUFFIX_RE.exec(rawId);
  return suffixMatch?.[1] ? suffixMatch[1].toLowerCase() : '';
}

export function parseModelAndEffort(data: StatusLineData, cliSettings?: CliSettings): ResolvedModelDisplay {
  const modelObj = data.model;
  const rawDisplay = nonEmptyStr(modelObj?.display_name) ?? '';
  const rawId = nonEmptyStr(modelObj?.id) ?? '';
  let rawName =
    rawDisplay.length > 0
      ? rawDisplay
      : rawId.length > 0
        ? (resolveKnownModelPlaceholder(rawId) ?? normalizeResponseModelSlug(rawId) ?? rawId)
        : '';
  let effort = nonEmptyStr(modelObj?.effort) ?? '';

  const orch = resolveOrchestratorDisplay(rawName, effort, cliSettings);
  if (orch !== null) return orch;

  const stripped = stripTrailingEffort(rawName);
  if (stripped.effort.length > 0) {
    if (effort.length === 0) effort = stripped.effort;
    rawName = stripped.name.trim();
  }
  if (effort.length === 0 && rawId.length > 0) {
    effort = extractEffortFromModelId(rawId);
  }

  for (const [prefix, short] of MODEL_PREFIX_ALIASES) {
    if (rawName.startsWith(prefix)) {
      rawName = short + rawName.slice(prefix.length);
      break;
    }
  }

  const finalName = rawName.length > 0 ? rawName : 'agy';
  const finalEffort = effort.toLowerCase();
  if (finalEffort.length === 0) {
    return { name: finalName, effort: '' };
  }
  const effortParts = finalEffort.split('/');
  const baseFlags = resolveEffortPeakFlags(finalName, effortParts);
  const peakFlags =
    rawId.length > 0 && effortParts.length === 1
      ? [baseFlags[0] === true || isPeakEffortForModel(rawId, effortParts[0] ?? '')]
      : baseFlags;
  return {
    name: finalName,
    effort: finalEffort,
    peakFlags,
  };
}
