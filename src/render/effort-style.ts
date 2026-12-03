import { nonEmptyStr } from '../core/guards.ts';
import type { EffortPeakTier, ModelEffortStyle } from '../core/model-names.ts';
import { normalizeHostAgentState } from '../core/telemetry-error.ts';
import { isColorDisabledByEnv } from '../core/terminal-text.ts';
import type { StatusLineData } from '../types.ts';
import {
  BG_DEFAULT,
  bgRgbEscape,
  BOLD,
  BRIGHT_CYAN,
  BRIGHT_MAGENTA,
  BRIGHT_WHITE,
  BRIGHT_YELLOW,
  type ColorLevel,
  CYAN,
  fgRgbEscape,
  GRAY,
  lerpRgb,
  MAGENTA,
  RESET,
  type Rgb,
  YELLOW,
} from './ansi.ts';

export type { ColorLevel } from './ansi.ts';

interface PeakTone {
  readonly bracket: Rgb;
  readonly bgBase: Rgb;
  readonly bgShimmer: Rgb;
  readonly glyphBase: Rgb;
  readonly textGradient: readonly [Rgb, Rgb, Rgb];
  readonly sheenPeak: Rgb;
  readonly ansi16Bracket: string;
  readonly ansi16Glyph: string;
  readonly ansi16Text: string;
}

const SHIMMER_FRAME_MS = 300;
const SHEEN_REST_FRAMES = 4;
const SHEEN_SIGMA = 1.25;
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

// Warm amber-gold badge for model-ceiling `high` tiers (Carbon / Argon / Flash / Claude).
const PEAK_AMBER_TONE: PeakTone = {
  bracket: [188, 136, 58],
  bgBase: [54, 34, 14],
  bgShimmer: [88, 56, 20],
  glyphBase: [255, 208, 102],
  textGradient: [
    [255, 178, 66],
    [255, 224, 134],
    [255, 148, 58],
  ],
  sheenPeak: [255, 252, 236],
  ansi16Bracket: YELLOW,
  ansi16Glyph: BRIGHT_YELLOW,
  ansi16Text: BRIGHT_YELLOW,
};

// Electric violet-magenta-ice aurora badge for `xhigh` and `max` tiers (inspired by Codex Ultra).
const ULTRA_AURORA_TONE: PeakTone = {
  bracket: [148, 104, 218],
  bgBase: [42, 22, 68],
  bgShimmer: [74, 38, 118],
  glyphBase: [226, 190, 255],
  textGradient: [
    [186, 130, 255],
    [255, 124, 222],
    [122, 186, 255],
  ],
  sheenPeak: [255, 250, 255],
  ansi16Bracket: MAGENTA,
  ansi16Glyph: BRIGHT_MAGENTA,
  ansi16Text: BRIGHT_MAGENTA,
};

const TIER_RANK: Readonly<Record<string, number>> = {
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
};

const ACTIVE_SHIMMER_STATES: ReadonlySet<string> = new Set(['initializing', 'working', 'tool_use']);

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

export function isActiveShimmerState(agentState: StatusLineData['agent_state']): boolean {
  const normalized = normalizeHostAgentState(agentState);
  return normalized !== null && ACTIVE_SHIMMER_STATES.has(normalized);
}

function sampleTriGradient(gradient: readonly [Rgb, Rgb, Rgb], progress: number): Rgb {
  const clamped = Math.max(0, Math.min(1, progress));
  if (clamped <= 0.5) {
    return lerpRgb(gradient[0], gradient[1], clamped * 2);
  }
  return lerpRgb(gradient[1], gradient[2], (clamped - 0.5) * 2);
}

function resolvePeakTone(peakTier: Exclude<EffortPeakTier, 'none'>): PeakTone {
  return peakTier === 'ultra' ? ULTRA_AURORA_TONE : PEAK_AMBER_TONE;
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

function resolveBeamPosition(frame: number, activeGlyphCount: number, colorLevel: ColorLevel): number | null {
  if (activeGlyphCount <= 0) return null;
  if (colorLevel === 'ansi16') {
    const cycleLen = activeGlyphCount + SHEEN_REST_FRAMES;
    const phase = ((frame % cycleLen) + cycleLen) % cycleLen;
    return phase < activeGlyphCount ? phase : null;
  }
  const sweepFrames = activeGlyphCount + 2;
  const cycleLen = sweepFrames + SHEEN_REST_FRAMES;
  const phase = ((frame % cycleLen) + cycleLen) % cycleLen;
  if (phase >= sweepFrames) {
    return null;
  }
  return -0.5 + phase;
}

const BADGE_BG_SHEEN_WEIGHT = 0.88;
const BADGE_FG_SHEEN_WEIGHT = 0.85;

function sheenIntensity(pos: number, beamPos: number | null): number {
  if (beamPos === null) return 0;
  const dist = pos - beamPos;
  return Math.exp(-(dist * dist) / (2 * SHEEN_SIGMA * SHEEN_SIGMA));
}

interface PillCell {
  readonly ch: string;
  readonly baseFg: Rgb | null;
  readonly pos: number;
}

function renderTrueColorPill(cells: readonly PillCell[], beamPos: number | null, tone: PeakTone): string {
  let out = BOLD;
  let prevFg = '';
  let prevBg = '';
  for (const cell of cells) {
    const intensity = sheenIntensity(cell.pos, beamPos);
    const bgRgb = intensity > 0 ? lerpRgb(tone.bgBase, tone.bgShimmer, intensity * BADGE_BG_SHEEN_WEIGHT) : tone.bgBase;
    const nextBg = bgRgbEscape(bgRgb);
    if (nextBg !== prevBg) {
      out += nextBg;
      prevBg = nextBg;
    }

    if (cell.baseFg !== null) {
      const fgRgb =
        intensity > 0 ? lerpRgb(cell.baseFg, tone.sheenPeak, intensity * BADGE_FG_SHEEN_WEIGHT) : cell.baseFg;
      const nextFg = fgRgbEscape(fgRgb);
      if (nextFg !== prevFg) {
        out += nextFg;
        prevFg = nextFg;
      }
    }
    out += cell.ch;
  }
  return `${out}${BG_DEFAULT}${RESET}`;
}

function buildTextGradientCells(text: string, startPos: number, tone: PeakTone): PillCell[] {
  const chars = Array.from(text);
  const denom = Math.max(1, chars.length - 1);
  return chars.map((ch, idx) => ({
    ch,
    baseFg: sampleTriGradient(tone.textGradient, chars.length === 1 ? 0.5 : idx / denom),
    pos: startPos + idx,
  }));
}

function renderSingleBadgeTrueColor(glyph: string, effortText: string, beamPos: number | null, tone: PeakTone): string {
  const cells: PillCell[] = [
    { ch: glyph, baseFg: tone.glyphBase, pos: 0 },
    { ch: ' ', baseFg: null, pos: 1 },
    ...buildTextGradientCells(effortText, 2, tone),
  ];
  return renderTrueColorPill(cells, beamPos, tone);
}

function renderPeakSpanAnsi16(
  text: string,
  startPos: number,
  beamPos: number | null,
  tone: PeakTone,
  isGlyph: boolean,
): string {
  const ansiBase = isGlyph ? tone.ansi16Glyph : tone.ansi16Text;
  if (beamPos === null) {
    return `${BOLD}${ansiBase}${text}${RESET}`;
  }
  let out = BOLD;
  let pos = startPos;
  let prevColor = '';
  for (const ch of text) {
    const nextColor = Math.abs(pos - beamPos) <= 0.5 ? BRIGHT_WHITE : ansiBase;
    if (nextColor !== prevColor) {
      out += nextColor;
      prevColor = nextColor;
    }
    out += ch;
    pos += 1;
  }
  return `${out}${RESET}`;
}

function renderPeakGlyphTrueColor(glyph: string, beamPos: number | null, tone: PeakTone): string {
  const intensity = sheenIntensity(0, beamPos);
  const fg =
    intensity > 0 ? lerpRgb(tone.glyphBase, tone.sheenPeak, intensity * BADGE_FG_SHEEN_WEIGHT) : tone.glyphBase;
  return `${BOLD}${fgRgbEscape(fg)}${glyph}${RESET}`;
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
  const frame = active && Number.isFinite(nowSec) ? Math.floor((nowSec * 1000) / SHIMMER_FRAME_MS) : 0;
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

  // Single-part peak/ultra renders a unified micro-glow pill badge (`✦ xhigh` / `● high`) in TrueColor.
  if (parts.length === 1) {
    const onlyPart = parts[0] ?? '';
    const tone = resolvePeakTone(overallPeakTier);
    const charLen = Array.from(onlyPart).length;
    if (colorLevel === 'truecolor') {
      const beamPos = active ? resolveBeamPosition(frame, charLen + 2, colorLevel) : null;
      const pill = renderSingleBadgeTrueColor(rawGlyph, onlyPart, beamPos, tone);
      return `${bracketColor}[${nameToken} ${pill}${bracketColor}]${RESET}`;
    }
    const beamPos = active ? resolveBeamPosition(frame, charLen + 1, colorLevel) : null;
    const styledGlyph = renderPeakSpanAnsi16(rawGlyph, 0, beamPos, tone, true);
    const styledPart = renderPeakSpanAnsi16(onlyPart, 1, beamPos, tone, false);
    return `${bracketColor}[${nameToken} ${styledGlyph} ${styledPart}${bracketColor}]${RESET}`;
  }

  // Multi-part Orchestrator effort (e.g. `high/xhigh` or `high/high` with one peak role).
  let peakCharCount = 1;
  const partStartPos: number[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? '';
    if (partTiers[i] !== 'none') {
      partStartPos.push(peakCharCount);
      peakCharCount += Array.from(part).length;
    } else {
      partStartPos.push(-1);
    }
  }

  const beamPos = active ? resolveBeamPosition(frame, peakCharCount, colorLevel) : null;
  const glyphTone = resolvePeakTone(overallPeakTier);
  const styledGlyph =
    colorLevel === 'truecolor'
      ? renderPeakGlyphTrueColor(rawGlyph, beamPos, glyphTone)
      : renderPeakSpanAnsi16(rawGlyph, 0, beamPos, glyphTone, true);

  const styledParts: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? '';
    const pTier = partTiers[i] ?? 'none';
    const startPos = partStartPos[i] ?? -1;
    if (pTier !== 'none' && startPos >= 0) {
      const tone = resolvePeakTone(pTier);
      styledParts.push(
        colorLevel === 'truecolor'
          ? renderTrueColorPill(buildTextGradientCells(part, startPos, tone), beamPos, tone)
          : renderPeakSpanAnsi16(part, startPos, beamPos, tone, false),
      );
    } else {
      styledParts.push(styleRegularTierText(part, part, colorLevel));
    }
  }

  const styledEffort = styledParts.join(`${GRAY}/${RESET}`);
  return `${bracketColor}[${nameToken} ${styledGlyph} ${styledEffort}${bracketColor}]${RESET}`;
}
