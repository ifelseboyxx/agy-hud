import { isFiniteNum, isNonNegativeSafeInt, normalizePositiveSafeInt } from './guards.ts';
import { canonicalizeModelFamily } from './model-names.ts';
import { hasAsciiControlChars } from './terminal-text.ts';

export const AUTO_COMPACT_OVERRIDE_ENV = 'AGY_CLI_AUTO_COMPACT_OVERRIDE';

const MAX_OVERRIDE_RAW_LEN = 32;
const MAX_OVERRIDE_TOKENS = 0xffff_ffffn;
const THOUSAND_TOKENS = 1_000n;
const MILLION_TOKENS = 1_000_000n;
const PERCENT_DENOMINATOR = 100n;
const OVERRIDE_PCT_RE = /^(\d+)(?:\.(\d+))?%$/;
const OVERRIDE_UNIT_RE = /^(\d+)(?:\.(\d+))?([kKmM])$/;
const OVERRIDE_INT_RE = /^(\d+)$/;

const VERIFY_TOLERANCE_RATIO = 0.01;
const OLD_HOST_ADOPT_MIN_DIFF_PCT = 1.5;
const OLD_HOST_ADOPT_ERR_RATIO = 2;
const ADOPT_MIN_SEPARATION_PCT = 2.0;
const ADOPT_MIN_ERR_PCT = 2.0;
const ADOPT_ERR_RATIO = 0.12;
const ADOPT_SQLITE_ERR_FACTOR = 2.5;
const OLD_HOST_UNSET_MIN_DIFF_PCT = 1.0;
const OLD_HOST_UNSET_DIFF_RATIO = 0.25;
const UNSET_MIN_DROP_PCT = 4.0;
const UNSET_MAX_PCT_RATIO = 0.85;

export type AutoCompactOverrideKind = 'tokens' | 'percent';

export interface ParsedAutoCompactOverride {
  readonly raw: string;
  readonly displayLabel: string;
  readonly kind: AutoCompactOverrideKind;
  readonly resolvedTokens: number | null;
  readonly percent: number | null;
}

export type ContextBudgetResolutionSource = 'sqlite' | 'override' | 'stdin-pct-only' | 'compacted-no-max' | 'degraded';

export interface ContextBudgetReconciliationInput {
  readonly genCount: number;
  readonly sqliteCtxUsed: number | null;
  readonly sqliteCtxMax: number | null;
  readonly compacted: boolean;
  readonly isOrchestrator: boolean;
  readonly lastModelName: string | null;
  readonly activeModelName: string | null;
  readonly activeModelId: string | null;
  readonly stdinUsedPct: number | null;
  readonly nominalWindowSize: number | null;
  readonly autoCompactOverrideRaw: string | null;
  readonly dbReadFailed: boolean;
}

export interface ReconciledContextBudget {
  readonly source: ContextBudgetResolutionSource;
  readonly ctxUsed: number | null;
  readonly ctxMax: number | null;
  readonly ctxPctFallback: number | null;
  readonly activeOverrideLabel: string | null;
}

function normalizeNonNegativeSafeInt(value: number | null | undefined): number | null {
  return isNonNegativeSafeInt(value) ? value : null;
}

function clampBudgetPct(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function floorScaledDecimalTokens(
  intDigits: string,
  fracDigits: string | undefined,
  numerator: bigint,
  denominator: bigint,
  nominal: number | null,
): number | null {
  const frac = fracDigits ?? '';
  const scaled = BigInt(`${intDigits}${frac}`);
  const scale = 10n ** BigInt(frac.length);
  const tokens = (scaled * numerator) / (denominator * scale);
  if (tokens < 1n || tokens > MAX_OVERRIDE_TOKENS) return null;
  if (nominal !== null && tokens > BigInt(nominal)) return null;
  return Number(tokens);
}

export function parseAutoCompactOverride(
  raw: string | null | undefined,
  nominalWindowSize?: number | null,
): ParsedAutoCompactOverride | null {
  if (typeof raw !== 'string' || hasAsciiControlChars(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_OVERRIDE_RAW_LEN) return null;

  const nominal = normalizePositiveSafeInt(nominalWindowSize);

  const pctMatch = OVERRIDE_PCT_RE.exec(trimmed);
  if (pctMatch?.[1] !== undefined) {
    const intDigits = pctMatch[1].replace(/^0+/, '');
    const fracDigits = pctMatch[2];
    if (intDigits.length > 3) return null;
    const intVal = intDigits.length > 0 ? Number(intDigits) : 0;
    if (intVal > 100 || (intVal === 100 && fracDigits !== undefined && /[1-9]/.test(fracDigits))) {
      return null;
    }
    const pctText = fracDigits !== undefined ? `${intVal}.${fracDigits}` : String(intVal);
    const pct = Number(pctText);
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return null;
    const resolvedTokens =
      nominal !== null
        ? floorScaledDecimalTokens(String(intVal), fracDigits, BigInt(nominal), PERCENT_DENOMINATOR, nominal)
        : null;
    if (nominal !== null && resolvedTokens === null) return null;
    return {
      raw: trimmed,
      displayLabel: `${pctText}%`,
      kind: 'percent',
      resolvedTokens,
      percent: pct,
    };
  }

  const unitMatch = OVERRIDE_UNIT_RE.exec(trimmed);
  if (unitMatch?.[1] !== undefined && unitMatch[3] !== undefined) {
    const unit = unitMatch[3].toUpperCase();
    const multiplier = unit === 'M' ? MILLION_TOKENS : THOUSAND_TOKENS;
    const resolvedTokens = floorScaledDecimalTokens(unitMatch[1], unitMatch[2], multiplier, 1n, nominal);
    if (resolvedTokens === null) return null;
    const numText = unitMatch[2] !== undefined ? `${unitMatch[1]}.${unitMatch[2]}` : unitMatch[1];
    return {
      raw: trimmed,
      displayLabel: `${numText}${unit}`,
      kind: 'tokens',
      resolvedTokens,
      percent: null,
    };
  }

  const intMatch = OVERRIDE_INT_RE.exec(trimmed);
  if (intMatch?.[1] !== undefined) {
    const resolvedTokens = floorScaledDecimalTokens(intMatch[1], undefined, 1n, 1n, nominal);
    if (resolvedTokens === null) return null;
    return {
      raw: trimmed,
      displayLabel: String(resolvedTokens),
      kind: 'tokens',
      resolvedTokens,
      percent: null,
    };
  }

  return null;
}

export function sanitizeAutoCompactOverrideRaw(raw: unknown): string | null {
  return parseAutoCompactOverride(typeof raw === 'string' ? raw : null, null)?.displayLabel ?? null;
}

export function didNonOrchestratorModelSwitch(
  lastModelName: string | null | undefined,
  activeModelName: string | null | undefined,
  activeModelId: string | null | undefined,
  isOrchestrator: boolean,
): boolean {
  if (isOrchestrator) return false;
  const lastKey = canonicalizeModelFamily(lastModelName);
  if (lastKey === null) return false;
  const activeNameKey = canonicalizeModelFamily(activeModelName);
  const activeIdKey = canonicalizeModelFamily(activeModelId);
  if (activeNameKey === null && activeIdKey === null) return false;
  return activeNameKey !== lastKey && activeIdKey !== lastKey;
}

function resolveVerifiedOverrideLabel(parsed: ParsedAutoCompactOverride | null, activeBudget: number): string | null {
  if (parsed === null || parsed.resolvedTokens === null) return null;
  if (parsed.kind === 'tokens') {
    return activeBudget === parsed.resolvedTokens ? parsed.displayLabel : null;
  }
  return Math.abs(activeBudget - parsed.resolvedTokens) <= parsed.resolvedTokens * VERIFY_TOLERANCE_RATIO
    ? parsed.displayLabel
    : null;
}

function resolveCorroboratedOverrideTokens(params: {
  readonly isOrchestrator: boolean;
  readonly compacted: boolean;
  readonly parsedOverride: ParsedAutoCompactOverride | null;
  readonly sqliteCtxUsed: number | null;
  readonly sqliteCtxMax: number;
  readonly sqlitePct: number | null;
  readonly stdinUsedPct: number | null;
  readonly nominalPct: number | null;
}): number | null {
  const {
    isOrchestrator,
    compacted,
    parsedOverride,
    sqliteCtxUsed,
    sqliteCtxMax,
    sqlitePct,
    stdinUsedPct,
    nominalPct,
  } = params;
  if (
    isOrchestrator ||
    compacted ||
    parsedOverride === null ||
    parsedOverride.resolvedTokens === null ||
    parsedOverride.resolvedTokens <= 0 ||
    parsedOverride.resolvedTokens === sqliteCtxMax ||
    sqliteCtxUsed === null ||
    sqliteCtxUsed <= 0 ||
    stdinUsedPct === null ||
    sqlitePct === null
  ) {
    return null;
  }

  const overrideTokens = parsedOverride.resolvedTokens;
  const overridePct = Math.min(100, (sqliteCtxUsed / overrideTokens) * 100);
  const overrideErr = Math.abs(stdinUsedPct - overridePct);
  const sqliteErr = Math.abs(stdinUsedPct - sqlitePct);

  // Older hosts report used_percentage against the nominal window; never adopt an override indistinguishable from nominal.
  if (
    nominalPct !== null &&
    Math.abs(stdinUsedPct - nominalPct) <= Math.max(OLD_HOST_ADOPT_MIN_DIFF_PCT, overrideErr * OLD_HOST_ADOPT_ERR_RATIO)
  ) {
    return null;
  }

  return Math.abs(overridePct - sqlitePct) >= ADOPT_MIN_SEPARATION_PCT &&
    overrideErr <= Math.max(ADOPT_MIN_ERR_PCT, overridePct * ADOPT_ERR_RATIO) &&
    overrideErr * ADOPT_SQLITE_ERR_FACTOR < sqliteErr
    ? overrideTokens
    : null;
}

function isStaleSqliteModelOrWindow(
  input: ContextBudgetReconciliationInput,
  sqliteCtxMax: number,
  nominalWindowSize: number | null,
): boolean {
  if (nominalWindowSize !== null && sqliteCtxMax > nominalWindowSize) {
    return true;
  }
  return didNonOrchestratorModelSwitch(
    input.lastModelName,
    input.activeModelName,
    input.activeModelId,
    input.isOrchestrator,
  );
}

function shouldDegradeStaleCeilingIncrease(params: {
  readonly isOrchestrator: boolean;
  readonly compacted: boolean;
  readonly sqliteCtxUsed: number | null;
  readonly sqlitePct: number | null;
  readonly stdinUsedPct: number | null;
  readonly nominalPct: number | null;
}): boolean {
  const { isOrchestrator, compacted, sqliteCtxUsed, sqlitePct, stdinUsedPct, nominalPct } = params;
  if (
    isOrchestrator ||
    compacted ||
    sqliteCtxUsed === null ||
    sqliteCtxUsed <= 0 ||
    stdinUsedPct === null ||
    stdinUsedPct <= 0 ||
    sqlitePct === null ||
    sqlitePct <= 0
  ) {
    return false;
  }

  const matchesOldHostNominal =
    nominalPct !== null &&
    Math.abs(stdinUsedPct - nominalPct) <=
      Math.max(OLD_HOST_UNSET_MIN_DIFF_PCT, nominalPct * OLD_HOST_UNSET_DIFF_RATIO);
  return (
    !matchesOldHostNominal &&
    sqlitePct - stdinUsedPct >= UNSET_MIN_DROP_PCT &&
    stdinUsedPct / sqlitePct <= UNSET_MAX_PCT_RATIO
  );
}

export function reconcileContextBudget(input: ContextBudgetReconciliationInput): ReconciledContextBudget {
  const stdinUsedPct = isFiniteNum(input.stdinUsedPct) ? clampBudgetPct(input.stdinUsedPct) : null;
  const nominalWindowSize = normalizePositiveSafeInt(input.nominalWindowSize);
  const sqliteCtxMax = normalizePositiveSafeInt(input.sqliteCtxMax);
  const sqliteCtxUsed = normalizeNonNegativeSafeInt(input.sqliteCtxUsed);

  if (input.dbReadFailed && input.genCount === 0) {
    return {
      source: 'degraded',
      ctxUsed: null,
      ctxMax: null,
      ctxPctFallback: null,
      activeOverrideLabel: null,
    };
  }

  if (input.genCount === 0 || sqliteCtxMax === null || sqliteCtxUsed === null) {
    const switched =
      input.genCount > 0 &&
      didNonOrchestratorModelSwitch(
        input.lastModelName,
        input.activeModelName,
        input.activeModelId,
        input.isOrchestrator,
      );
    if (input.compacted && !switched) {
      return {
        source: 'compacted-no-max',
        ctxUsed: sqliteCtxUsed,
        ctxMax: null,
        ctxPctFallback: null,
        activeOverrideLabel: null,
      };
    }
    return {
      source: 'stdin-pct-only',
      ctxUsed: input.genCount > 0 && !switched ? sqliteCtxUsed : null,
      ctxMax: null,
      ctxPctFallback: stdinUsedPct,
      activeOverrideLabel: null,
    };
  }

  if (isStaleSqliteModelOrWindow(input, sqliteCtxMax, nominalWindowSize)) {
    return {
      source: 'stdin-pct-only',
      ctxUsed: null,
      ctxMax: null,
      ctxPctFallback: stdinUsedPct,
      activeOverrideLabel: null,
    };
  }

  const parsedOverride = parseAutoCompactOverride(input.autoCompactOverrideRaw, nominalWindowSize);
  const sqlitePct = Math.min(100, (sqliteCtxUsed / sqliteCtxMax) * 100);
  const nominalPct = nominalWindowSize !== null ? Math.min(100, (sqliteCtxUsed / nominalWindowSize) * 100) : null;

  const adoptedOverrideTokens = resolveCorroboratedOverrideTokens({
    isOrchestrator: input.isOrchestrator,
    compacted: input.compacted,
    parsedOverride,
    sqliteCtxUsed,
    sqliteCtxMax,
    sqlitePct,
    stdinUsedPct,
    nominalPct,
  });
  if (adoptedOverrideTokens !== null) {
    return {
      source: 'override',
      ctxUsed: sqliteCtxUsed,
      ctxMax: adoptedOverrideTokens,
      ctxPctFallback: null,
      activeOverrideLabel: resolveVerifiedOverrideLabel(parsedOverride, adoptedOverrideTokens),
    };
  }

  if (
    shouldDegradeStaleCeilingIncrease({
      isOrchestrator: input.isOrchestrator,
      compacted: input.compacted,
      sqliteCtxUsed,
      sqlitePct,
      stdinUsedPct,
      nominalPct,
    })
  ) {
    return {
      source: 'stdin-pct-only',
      ctxUsed: null,
      ctxMax: null,
      ctxPctFallback: stdinUsedPct,
      activeOverrideLabel: null,
    };
  }

  return {
    source: 'sqlite',
    ctxUsed: sqliteCtxUsed,
    ctxMax: sqliteCtxMax,
    ctxPctFallback: null,
    activeOverrideLabel: input.isOrchestrator ? null : resolveVerifiedOverrideLabel(parsedOverride, sqliteCtxMax),
  };
}
