import { getIgnitionDurationMs, isIgnitionFrameActive } from '../core/effort-ignition.ts';
import type { PeakIgnitionTier } from '../types.ts';
import { BOLD, BRIGHT_CYAN, type ColorLevel, fgRgbEscape, GRAY, lerpRgb, RESET, type Rgb } from './ansi.ts';

export interface EffortIgnitionPulse {
  readonly tier: PeakIgnitionTier;
  readonly flash: number;
  readonly glow: number;
  readonly partIndexes?: readonly number[];
}

const FLASH_EXPONENT = 2.8;
const GLOW_EXPONENT = 1.55;
const MIN_SPILL_GLOW = 0.03;
const NAME_FALLOFF_CHARS = 4.2;
const NAME_GLOW_WEIGHT = 0.42;
const NAME_FLASH_WEIGHT = 0.34;
const MAX_NAME_SPILL = 0.68;
const SEPARATOR_GLOW_WEIGHT = 0.65;
const SEPARATOR_FLASH_WEIGHT = 0.35;
const MAX_SEPARATOR_SPILL = 0.92;

const MODEL_BASE_CYAN: Rgb = [86, 224, 245];
const SEP_BASE_GRAY: Rgb = [124, 126, 136];

const NAME_SPILL_TARGET: Readonly<Record<PeakIgnitionTier, Rgb>> = {
  peak: [255, 238, 196],
  ultra: [232, 212, 255],
};

const SEP_SPILL_TARGET: Readonly<Record<PeakIgnitionTier, Rgb>> = {
  peak: [246, 202, 114],
  ultra: [214, 178, 255],
};

export function resolveEffortIgnitionPulse(ignition: unknown): EffortIgnitionPulse | null {
  if (!isIgnitionFrameActive(ignition)) {
    return null;
  }
  const durationMs = getIgnitionDurationMs(ignition.tier);
  const progress = Math.max(0, Math.min(1, ignition.elapsedMs / durationMs));
  const remaining = 1 - progress;
  return {
    tier: ignition.tier,
    flash: remaining ** FLASH_EXPONENT,
    glow: remaining ** GLOW_EXPONENT,
    partIndexes: ignition.partIndexes,
  };
}

export function formatIgnitedModelName(
  cleanName: string,
  pulse: EffortIgnitionPulse | null | undefined,
  colorLevel: ColorLevel,
): string {
  if (colorLevel !== 'truecolor' || !pulse || pulse.glow <= MIN_SPILL_GLOW || cleanName.length === 0) {
    return `${BRIGHT_CYAN}${BOLD}${cleanName}${RESET}`;
  }
  const chars = Array.from(cleanName);
  const target = NAME_SPILL_TARGET[pulse.tier];
  const baseStrength = pulse.glow * NAME_GLOW_WEIGHT + pulse.flash * NAME_FLASH_WEIGHT;

  let out = BOLD;
  let prevFg = '';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i] ?? '';
    const distFromRight = chars.length - 1 - i;
    const proximity = Math.exp(-distFromRight / NAME_FALLOFF_CHARS);
    const mix = Math.min(MAX_NAME_SPILL, baseStrength * proximity);
    const nextFg = fgRgbEscape(lerpRgb(MODEL_BASE_CYAN, target, mix));
    if (nextFg !== prevFg) {
      out += nextFg;
      prevFg = nextFg;
    }
    out += ch;
  }
  return `${out}${RESET}`;
}

export function formatIgnitedIdentitySeparator(
  pulse: EffortIgnitionPulse | null | undefined,
  colorLevel: ColorLevel,
): string {
  if (colorLevel !== 'truecolor' || !pulse || pulse.glow <= MIN_SPILL_GLOW) {
    return ` ${GRAY}│${RESET} `;
  }
  const mix = Math.min(MAX_SEPARATOR_SPILL, pulse.glow * SEPARATOR_GLOW_WEIGHT + pulse.flash * SEPARATOR_FLASH_WEIGHT);
  const fg = fgRgbEscape(lerpRgb(SEP_BASE_GRAY, SEP_SPILL_TARGET[pulse.tier], mix));
  return ` ${fg}│${RESET} `;
}
