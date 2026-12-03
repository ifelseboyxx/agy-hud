import { nonEmptyStr } from '../core/guards.ts';
import type { EffortPeakTier, ModelEffortStyle } from '../core/model-names.ts';
import { normalizeHostAgentState } from '../core/telemetry-error.ts';
import { isColorDisabledByEnv } from '../core/terminal-text.ts';
import type { StatusLineData } from '../types.ts';
import {
  BOLD,
  BRIGHT_CYAN,
  BRIGHT_MAGENTA,
  BRIGHT_YELLOW,
  type ColorLevel,
  CYAN,
  fgRgbEscape,
  GRAY,
  MAGENTA,
  RESET,
  type Rgb,
  YELLOW,
} from './ansi.ts';

export type { ColorLevel } from './ansi.ts';

interface PeakTone {
  readonly bracket: Rgb;
  readonly fg: Rgb;
  readonly ansi16Bracket: string;
  readonly ansi16Fg: string;
}

const WORK_GLYPH_FRAME_MS = 300;
const WORK_GLYPHS = ['◔', '◑', '◕', '●'] as const;

const TRUECOLOR_TERM_PROGRAMS: ReadonlySet<string> = new Set([
  'iTerm.app',
  'WezTerm',
  'ghostty',
  'vscode',
  'Hyper',
  'Alacritty',
  'kitty',
]);

// Solid warm amber-gold tone for model-ceiling `high` tiers (Carbon / Argon / Flash / Claude).
const PEAK_AMBER_TONE: PeakTone = {
  bracket: [188, 136, 58],
  fg: [255, 208, 102],
  ansi16Bracket: YELLOW,
  ansi16Fg: BRIGHT_YELLOW,
};

// Solid electric violet tone for `xhigh` and `max` tiers.
const ULTRA_VIOLET_TONE: PeakTone = {
  bracket: [148, 104, 218],
  fg: [186, 130, 255],
  ansi16Bracket: MAGENTA,
  ansi16Fg: BRIGHT_MAGENTA,
};

const TIER_RANK: Readonly<Record<string, number>> = {
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
};

const ACTIVE_TURN_PHASES: ReadonlySet<string> = new Set(['initializing', 'working', 'tool_use']);

export interface ModelSegmentStyleOptions {
  readonly colorLevel: ColorLevel;
  readonly active: boolean;
  readonly nowSec: number;
}

export function detectColorLevel(env: NodeJS.ProcessEnv = process.env): ColorLevel {
  if (isColorDisabledByEnv(env)) {
    return 'none';
  }
  const term = nonEmptyStr(env.TERM)?.toLowerCase() ?? '';
  const colorTerm = nonEmptyStr(env.COLORTERM)?.toLowerCase() ?? '';
  if (colorTerm === 'truecolor' || colorTerm === '24bit') {
    return 'truecolor';
  }
  if (term.includes('direct')) {
    return 'truecolor';
  }
  if (nonEmptyStr(env.WT_SESSION) !== undefined) {
    return 'truecolor';
  }
  const termProgram = nonEmptyStr(env.TERM_PROGRAM) ?? '';
  if (TRUECOLOR_TERM_PROGRAMS.has(termProgram)) {
    return 'truecolor';
  }
  return 'ansi16';
}

export function isActiveTurnPhase(agentState: StatusLineData['agent_state']): boolean {
  const normalized = normalizeHostAgentState(agentState);
  return normalized !== null && ACTIVE_TURN_PHASES.has(normalized);
}

function resolvePeakTone(peakTier: Exclude<EffortPeakTier, 'none'>): PeakTone {
  return peakTier === 'ultra' ? ULTRA_VIOLET_TONE : PEAK_AMBER_TONE;
}

function resolveTierGlyph(tier: string, peakTier: EffortPeakTier): string {
  if (peakTier === 'ultra' || tier === 'xhigh' || tier === 'max') return '✦';
  if (peakTier === 'peak') return '●';
  if (tier === 'low') return '◔';
  if (tier === 'medium') return '◑';
  if (tier === 'high') return '◕';
  return '◑';
}

function resolveTopEffortTier(parts: readonly string[]): string {
  let best = parts[0] ?? '';
  let bestRank = TIER_RANK[best] ?? 2;
  for (let i = 1; i < parts.length; i += 1) {
    const candidate = parts[i] ?? '';
    const rank = TIER_RANK[candidate] ?? 2;
    if (rank > bestRank) {
      best = candidate;
      bestRank = rank;
    }
  }
  return best;
}

function renderPeakSpan(text: string, tone: PeakTone, colorLevel: Exclude<ColorLevel, 'none'>): string {
  const fgEscape = colorLevel === 'truecolor' ? fgRgbEscape(tone.fg) : tone.ansi16Fg;
  return `${BOLD}${fgEscape}${text}${RESET}`;
}

function styleRegularTierText(text: string, tier: string, colorLevel: ColorLevel): string {
  if (colorLevel === 'none') {
    return text;
  }
  if (tier === 'high') return `${YELLOW}${text}${RESET}`;
  if (tier === 'medium') return `${CYAN}${text}${RESET}`;
  return `${GRAY}${text}${RESET}`;
}

function resolveBracketEscape(peakTier: EffortPeakTier, colorLevel: ColorLevel): string {
  if (peakTier === 'none') {
    return GRAY;
  }
  const tone = resolvePeakTone(peakTier);
  return colorLevel === 'truecolor' ? fgRgbEscape(tone.bracket) : tone.ansi16Bracket;
}

export function formatModelSegment(style: ModelEffortStyle, options: ModelSegmentStyleOptions): string {
  const { colorLevel, active, nowSec } = options;
  const { name: cleanName, effort: cleanEffort, parts, partTiers, peakTier: overallPeakTier } = style;
  if (cleanEffort.length === 0) {
    return colorLevel === 'none'
      ? `[${cleanName}]`
      : `${GRAY}[${BRIGHT_CYAN}${BOLD}${cleanName}${RESET}${GRAY}]${RESET}`;
  }

  const hasPeak = overallPeakTier !== 'none';
  const topTier = resolveTopEffortTier(parts);
  const frame = active && Number.isFinite(nowSec) ? Math.floor((nowSec * 1000) / WORK_GLYPH_FRAME_MS) : 0;
  const glyphIdx = ((frame % WORK_GLYPHS.length) + WORK_GLYPHS.length) % WORK_GLYPHS.length;
  const rawGlyph = active && !hasPeak ? (WORK_GLYPHS[glyphIdx] ?? '◑') : resolveTierGlyph(topTier, overallPeakTier);

  if (colorLevel === 'none') {
    return `[${cleanName} ${rawGlyph} ${cleanEffort}]`;
  }

  const bracketColor = resolveBracketEscape(overallPeakTier, colorLevel);
  const nameToken = `${BRIGHT_CYAN}${BOLD}${cleanName}${RESET}`;

  if (!hasPeak) {
    const styledGlyph = styleRegularTierText(rawGlyph, topTier, colorLevel);
    const styledEffort = parts.map((part) => styleRegularTierText(part, part, colorLevel)).join(`${GRAY}/${RESET}`);
    return `${bracketColor}[${nameToken} ${styledGlyph} ${styledEffort}${bracketColor}]${RESET}`;
  }

  // Single-part peak/ultra renders a static solid foreground highlight (`✦ xhigh` / `● high`).
  if (parts.length === 1) {
    const onlyPart = parts[0] ?? '';
    const tone = resolvePeakTone(overallPeakTier);
    const styledEffort = renderPeakSpan(`${rawGlyph} ${onlyPart}`, tone, colorLevel);
    return `${bracketColor}[${nameToken} ${styledEffort}${bracketColor}]${RESET}`;
  }

  // Multi-part Orchestrator effort (e.g. `high/xhigh` or `high/high` with one peak role).
  const styledGlyph = renderPeakSpan(rawGlyph, resolvePeakTone(overallPeakTier), colorLevel);
  const styledParts = parts.map((part, i) => {
    const pTier = partTiers[i] ?? 'none';
    return pTier !== 'none'
      ? renderPeakSpan(part, resolvePeakTone(pTier), colorLevel)
      : styleRegularTierText(part, part, colorLevel);
  });

  const styledEffort = styledParts.join(`${GRAY}/${RESET}`);
  return `${bracketColor}[${nameToken} ${styledGlyph} ${styledEffort}${bracketColor}]${RESET}`;
}
