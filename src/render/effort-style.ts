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
import { type EffortIgnitionPulse, formatIgnitedModelName } from './effort-ignition.ts';

export type { ColorLevel } from './ansi.ts';

interface PeakTone {
  readonly bracket: Rgb;
  readonly bracketIgnition: Rgb;
  readonly bgBase: Rgb;
  readonly bgShimmer: Rgb;
  readonly bgIgnition: Rgb;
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
  bracketIgnition: [255, 236, 174],
  bgBase: [54, 34, 14],
  bgShimmer: [88, 56, 20],
  bgIgnition: [134, 82, 24],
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
  bracketIgnition: [244, 224, 255],
  bgBase: [42, 22, 68],
  bgShimmer: [74, 38, 118],
  bgIgnition: [108, 52, 168],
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
  readonly ignitionPulse?: EffortIgnitionPulse | null;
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

const PILL_EDGE_CORE_FACTOR = 0.84;
const BADGE_BG_SHEEN_WEIGHT = 0.88;
const BADGE_FG_SHEEN_WEIGHT = 0.85;
const GLYPH_FLASH_WEIGHT = 0.92;
const GLYPH_GLOW_WEIGHT = 0.14;
const TEXT_FLASH_WEIGHT = 0.72;
const TEXT_GLOW_WEIGHT = 0.1;
const LEFT_BRACKET_GLOW_WEIGHT = 0.58;
const LEFT_BRACKET_FLASH_WEIGHT = 0.22;
const RIGHT_BRACKET_GLOW_WEIGHT = 0.82;
const RIGHT_BRACKET_FLASH_WEIGHT = 0.48;

function clampUnit(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return 0;
  }
  return Math.max(0, Math.min(1, raw));
}

function sheenIntensity(pos: number, beamPos: number | null): number {
  if (beamPos === null) return 0;
  const dist = pos - beamPos;
  return Math.exp(-(dist * dist) / (2 * SHEEN_SIGMA * SHEEN_SIGMA));
}

interface PillCell {
  readonly ch: string;
  readonly baseFg: Rgb | null;
  readonly pos: number;
  readonly isEdgePad?: boolean;
  readonly isGlyph?: boolean;
}

function renderTrueColorPill(
  cells: readonly PillCell[],
  beamPos: number | null,
  tone: PeakTone,
  pulse: EffortIgnitionPulse | null,
): string {
  const glow = clampUnit(pulse?.glow);
  const flash = clampUnit(pulse?.flash);

  let out = BOLD;
  let prevFg = '';
  let prevBg = '';
  for (const cell of cells) {
    const coreFactor = cell.isEdgePad === true ? PILL_EDGE_CORE_FACTOR : 1;
    const bgGlow = glow * coreFactor;
    const effectiveBgBase = bgGlow > 0 ? lerpRgb(tone.bgBase, tone.bgIgnition, bgGlow) : tone.bgBase;
    const effectiveBgShimmer = bgGlow > 0 ? lerpRgb(tone.bgShimmer, tone.bgIgnition, bgGlow) : tone.bgShimmer;
    const intensity = sheenIntensity(cell.pos, beamPos);
    const bgRgb =
      intensity > 0 ? lerpRgb(effectiveBgBase, effectiveBgShimmer, intensity * BADGE_BG_SHEEN_WEIGHT) : effectiveBgBase;
    const nextBg = bgRgbEscape(bgRgb);
    if (nextBg !== prevBg) {
      out += nextBg;
      prevBg = nextBg;
    }

    if (cell.baseFg !== null) {
      const flashWeight =
        cell.isGlyph === true
          ? Math.min(1, flash * GLYPH_FLASH_WEIGHT + glow * GLYPH_GLOW_WEIGHT)
          : Math.min(1, flash * TEXT_FLASH_WEIGHT + glow * TEXT_GLOW_WEIGHT);
      const liftedBase = flashWeight > 0 ? lerpRgb(cell.baseFg, tone.sheenPeak, flashWeight) : cell.baseFg;
      const fgRgb = intensity > 0 ? lerpRgb(liftedBase, tone.sheenPeak, intensity * BADGE_FG_SHEEN_WEIGHT) : liftedBase;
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

function renderSingleBadgeTrueColor(
  glyph: string,
  effortText: string,
  beamPos: number | null,
  tone: PeakTone,
  pulse: EffortIgnitionPulse | null,
): string {
  const textCells = buildTextGradientCells(effortText, 2, tone);
  const lastIdx = textCells.length - 1;
  const cells: PillCell[] = [
    { ch: glyph, baseFg: tone.glyphBase, pos: 0, isEdgePad: true, isGlyph: true },
    { ch: ' ', baseFg: null, pos: 1 },
    ...textCells.map((cell, idx) => (idx === lastIdx ? { ...cell, isEdgePad: true } : cell)),
  ];
  return renderTrueColorPill(cells, beamPos, tone, pulse);
}

function renderPartPillTrueColor(
  part: string,
  startPos: number,
  beamPos: number | null,
  tone: PeakTone,
  pulse: EffortIgnitionPulse | null,
): string {
  const textCells = buildTextGradientCells(part, startPos, tone);
  const lastIdx = textCells.length - 1;
  const cells: PillCell[] = textCells.map((cell, idx) =>
    idx === 0 || idx === lastIdx ? { ...cell, isEdgePad: true } : cell,
  );
  return renderTrueColorPill(cells, beamPos, tone, pulse);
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

function renderPeakGlyphTrueColor(
  glyph: string,
  beamPos: number | null,
  tone: PeakTone,
  pulse: EffortIgnitionPulse | null,
): string {
  const intensity = sheenIntensity(0, beamPos);
  const flashWeight = Math.min(
    1,
    clampUnit(pulse?.flash) * GLYPH_FLASH_WEIGHT + clampUnit(pulse?.glow) * GLYPH_GLOW_WEIGHT,
  );
  const lifted = flashWeight > 0 ? lerpRgb(tone.glyphBase, tone.sheenPeak, flashWeight) : tone.glyphBase;
  const fg = intensity > 0 ? lerpRgb(lifted, tone.sheenPeak, intensity * BADGE_FG_SHEEN_WEIGHT) : lifted;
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

function resolveBracketEscape(
  peakTier: EffortPeakTier,
  colorLevel: ColorLevel,
  pulse: EffortIgnitionPulse | null,
  side: 'left' | 'right',
): string {
  if (peakTier === 'none') {
    return GRAY;
  }
  const tone = resolvePeakTone(peakTier);
  if (colorLevel === 'truecolor') {
    const glow = clampUnit(pulse?.glow);
    const flash = clampUnit(pulse?.flash);
    const lift =
      side === 'right'
        ? Math.min(1, glow * RIGHT_BRACKET_GLOW_WEIGHT + flash * RIGHT_BRACKET_FLASH_WEIGHT)
        : Math.min(1, glow * LEFT_BRACKET_GLOW_WEIGHT + flash * LEFT_BRACKET_FLASH_WEIGHT);
    const rgb = lift > 0 ? lerpRgb(tone.bracket, tone.bracketIgnition, lift) : tone.bracket;
    return fgRgbEscape(rgb);
  }
  return tone.ansi16Bracket;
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
  const pulse = hasPeak && colorLevel === 'truecolor' ? (options.ignitionPulse ?? null) : null;
  const topTier = resolveTopEffortTier(parts);
  const frame = active && Number.isFinite(nowSec) ? Math.floor((nowSec * 1000) / SHIMMER_FRAME_MS) : 0;
  const glyphIdx = ((frame % WORK_GLYPHS.length) + WORK_GLYPHS.length) % WORK_GLYPHS.length;
  const rawGlyph = active && !hasPeak ? (WORK_GLYPHS[glyphIdx] ?? '◑') : resolveTierGlyph(topTier, overallPeakTier);

  if (colorLevel === 'none') {
    return `[${cleanName} ${rawGlyph} ${cleanEffort}]`;
  }

  const leftBracketColor = resolveBracketEscape(overallPeakTier, colorLevel, pulse, 'left');
  const rightBracketColor = resolveBracketEscape(overallPeakTier, colorLevel, pulse, 'right');
  const nameToken = formatIgnitedModelName(cleanName, pulse, colorLevel);

  if (!hasPeak) {
    const styledGlyph = styleRegularTierText(rawGlyph, topTier, colorLevel);
    const styledEffort = parts.map((part) => styleRegularTierText(part, part, colorLevel)).join(`${GRAY}/${RESET}`);
    return `${leftBracketColor}[${nameToken} ${styledGlyph} ${styledEffort}${rightBracketColor}]${RESET}`;
  }

  // Single-part peak/ultra renders a unified micro-glow pill badge (` ✦ xhigh ` / ` ● high `) in TrueColor.
  if (parts.length === 1) {
    const onlyPart = parts[0] ?? '';
    const tone = resolvePeakTone(overallPeakTier);
    const charLen = Array.from(onlyPart).length;
    if (colorLevel === 'truecolor') {
      const beamPos = active ? resolveBeamPosition(frame, charLen + 2, colorLevel) : null;
      const pill = renderSingleBadgeTrueColor(rawGlyph, onlyPart, beamPos, tone, pulse);
      return `${leftBracketColor}[${nameToken} ${pill}${rightBracketColor}]${RESET}`;
    }
    const beamPos = active ? resolveBeamPosition(frame, charLen + 1, colorLevel) : null;
    const styledGlyph = renderPeakSpanAnsi16(rawGlyph, 0, beamPos, tone, true);
    const styledPart = renderPeakSpanAnsi16(onlyPart, 1, beamPos, tone, false);
    return `${leftBracketColor}[${nameToken} ${styledGlyph} ${styledPart}${rightBracketColor}]${RESET}`;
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
      ? renderPeakGlyphTrueColor(rawGlyph, beamPos, glyphTone, pulse?.tier === overallPeakTier ? pulse : null)
      : renderPeakSpanAnsi16(rawGlyph, 0, beamPos, glyphTone, true);

  const styledParts: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? '';
    const pTier = partTiers[i] ?? 'none';
    const startPos = partStartPos[i] ?? -1;
    if (pTier !== 'none' && startPos >= 0) {
      const tone = resolvePeakTone(pTier);
      const partPulse = pulse?.partIndexes === undefined || pulse.partIndexes.includes(i) ? pulse : null;
      styledParts.push(
        colorLevel === 'truecolor'
          ? renderPartPillTrueColor(part, startPos, beamPos, tone, partPulse)
          : renderPeakSpanAnsi16(part, startPos, beamPos, tone, false),
      );
    } else {
      styledParts.push(styleRegularTierText(part, part, colorLevel));
    }
  }

  const styledEffort = styledParts.join(`${GRAY}/${RESET}`);
  return `${leftBracketColor}[${nameToken} ${styledGlyph} ${styledEffort}${rightBracketColor}]${RESET}`;
}
