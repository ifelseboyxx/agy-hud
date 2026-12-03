import type { HudIgnitionFrame, PeakIgnitionTier } from '../types.ts';
import { isFiniteNum, isPlainObject } from './guards.ts';

const PEAK_IGNITION_DURATION_MS = 1050;
const ULTRA_IGNITION_DURATION_MS = 1200;

function isPeakIgnitionTier(value: unknown): value is PeakIgnitionTier {
  return value === 'peak' || value === 'ultra';
}

export function getIgnitionDurationMs(tier: PeakIgnitionTier): number {
  return tier === 'ultra' ? ULTRA_IGNITION_DURATION_MS : PEAK_IGNITION_DURATION_MS;
}

export function isIgnitionFrameActive(ignition: unknown): ignition is HudIgnitionFrame {
  if (!isPlainObject(ignition) || !isPeakIgnitionTier(ignition.tier) || !isFiniteNum(ignition.elapsedMs)) {
    return false;
  }
  const indexes = ignition.partIndexes;
  return (
    ignition.elapsedMs >= 0 &&
    ignition.elapsedMs < getIgnitionDurationMs(ignition.tier) &&
    (indexes === undefined ||
      (Array.isArray(indexes) &&
        indexes.length > 0 &&
        indexes.every((index: unknown) => isFiniteNum(index) && Number.isSafeInteger(index) && index >= 0)))
  );
}
