import { createHash } from 'node:crypto';

import { ignitionLockFileName, ignitionStateFileName } from '../core/cache-registry.ts';
import { isIgnitionFrameActive } from '../core/effort-ignition.ts';
import { withFileLocksSync } from '../core/file-lock.ts';
import { lstatIfPresentSync, readRegularJsonObjectSync, writeBoundedPrivateJsonCache } from '../core/fs-utils.ts';
import { isFiniteNum, isPlainObject } from '../core/guards.ts';
import { type EffortPeakTier, getHighestEffortPeakTier, type ModelEffortStyle } from '../core/model-names.ts';
import { resolveCliSubdirFile, sanitizeSessionId } from '../core/safe-path.ts';
import { sanitizeTerminalLabel } from '../core/terminal-text.ts';
import type { HudIgnitionFrame, PeakIgnitionTier } from '../types.ts';
import { MAX_MARKER_FUTURE_SKEW_MS } from './snapshot-pid-marker.ts';

const IGNITION_STATE_VERSION = 2;
const MAX_IGNITION_STATE_BYTES = 4096;
const IGNITION_LOCK_TIMEOUT_MS = 10;
const ROLE_SIGNATURE_RE = /^[a-f0-9]{64}$/;

interface IgnitionRole {
  readonly signature: string;
  readonly tier: EffortPeakTier;
  readonly partIndex: number | null;
}

interface ActiveIgnition {
  readonly tier: PeakIgnitionTier;
  readonly startedAtMs: number;
  readonly roleIndexes: readonly number[];
}

interface IgnitionState {
  readonly v: typeof IGNITION_STATE_VERSION;
  readonly convId: string;
  readonly roleSignatures: readonly string[] | null;
  readonly activeIgnition: ActiveIgnition | null;
  readonly updatedAtMs: number;
}

interface IgnitionObservation {
  // A suppressed display clears the baseline. Missing model fields preserve it.
  readonly modelStyle: ModelEffortStyle | null | undefined;
  readonly activeTurn: boolean;
  readonly nowMs: number;
}

function resolveIgnitionRoles(style: ModelEffortStyle): IgnitionRole[] {
  return style.roles.map(({ name, partIndex }) => {
    const effort = partIndex === null ? '' : (style.parts[partIndex] ?? '');
    const tier = partIndex === null ? 'none' : (style.partTiers[partIndex] ?? 'none');
    const signature = createHash('sha256')
      .update(JSON.stringify([sanitizeTerminalLabel(name), effort, tier]))
      .digest('hex');
    return { signature, tier, partIndex };
  });
}

function readIgnitionState(filePath: string, convId: string, nowMs: number): IgnitionState | null {
  const raw = readRegularJsonObjectSync(filePath, MAX_IGNITION_STATE_BYTES, { requirePrivateMode: true });
  if (
    raw?.v !== IGNITION_STATE_VERSION ||
    raw.convId !== convId ||
    !isFiniteNum(raw.updatedAtMs) ||
    raw.updatedAtMs < 0 ||
    raw.updatedAtMs > nowMs + MAX_MARKER_FUTURE_SKEW_MS
  ) {
    return null;
  }
  const signatures = raw.roleSignatures;
  if (
    signatures !== null &&
    (!Array.isArray(signatures) ||
      !signatures.every((signature: unknown) => typeof signature === 'string' && ROLE_SIGNATURE_RE.test(signature)))
  ) {
    return null;
  }
  let activeIgnition: ActiveIgnition | null = null;
  if (signatures !== null && isPlainObject(raw.activeIgnition)) {
    const { tier, startedAtMs, roleIndexes } = raw.activeIgnition;
    const frame = { tier, elapsedMs: 0, partIndexes: roleIndexes };
    if (
      isFiniteNum(startedAtMs) &&
      startedAtMs >= 0 &&
      startedAtMs <= raw.updatedAtMs &&
      isIgnitionFrameActive(frame) &&
      frame.partIndexes?.every((index) => index < signatures.length)
    ) {
      activeIgnition = { tier: frame.tier, startedAtMs, roleIndexes: frame.partIndexes };
    }
  }
  return {
    v: IGNITION_STATE_VERSION,
    convId,
    roleSignatures: signatures,
    activeIgnition,
    updatedAtMs: raw.updatedAtMs,
  };
}

function isActiveAt(active: ActiveIgnition, nowMs: number): boolean {
  return isIgnitionFrameActive({ tier: active.tier, elapsedMs: nowMs - active.startedAtMs });
}

function resolveActiveIgnition(
  previous: IgnitionState | null,
  roles: readonly IgnitionRole[] | null | undefined,
  activeTurn: boolean,
  nowMs: number,
): ActiveIgnition | null {
  if (!activeTurn || roles === null || !previous?.roleSignatures) return null;

  const active = previous.activeIgnition;
  const inFlight = active !== null && isActiveAt(active, nowMs) ? active : null;
  if (roles === undefined) return inFlight;

  const changed: number[] = [];
  const continuing: number[] = [];
  for (const [index, role] of roles.entries()) {
    if (role.partIndex === null || role.tier === 'none') continue;
    if (role.signature !== previous.roleSignatures[index]) changed.push(index);
    else if (inFlight?.roleIndexes.includes(index)) continuing.push(index);
  }
  const roleIndexes = changed.length > 0 ? changed : continuing;
  const tier = getHighestEffortPeakTier(roleIndexes.map((index) => roles[index]?.tier ?? 'none'));
  if (tier === 'none') return null;
  return { tier, startedAtMs: changed.length > 0 ? nowMs : (inFlight?.startedAtMs ?? nowMs), roleIndexes };
}

function getActiveFrame(
  active: ActiveIgnition | null,
  roles: readonly IgnitionRole[] | null | undefined,
  nowMs: number,
): HudIgnitionFrame | null {
  if (!active || !roles || !isActiveAt(active, nowMs)) return null;
  const frame = { tier: active.tier, elapsedMs: nowMs - active.startedAtMs };
  if (roles.length === 1) return frame;
  const partIndexes = new Set<number>();
  for (const index of active.roleIndexes) {
    const partIndex = roles[index]?.partIndex;
    if (partIndex !== undefined && partIndex !== null) partIndexes.add(partIndex);
  }
  return { ...frame, partIndexes: [...partIndexes] };
}

export function resolveEffortIgnitionFrame(
  cliHome: string,
  convId: string,
  { modelStyle, activeTurn, nowMs }: IgnitionObservation,
): HudIgnitionFrame | null {
  if (!Number.isFinite(nowMs) || nowMs < 0) return null;
  const safeConvId = sanitizeSessionId(convId);
  if (safeConvId === null) return null;

  const filePath = resolveCliSubdirFile(cliHome, 'cache', ignitionStateFileName(safeConvId));
  if (filePath === null) return null;
  try {
    if (modelStyle == null && lstatIfPresentSync(filePath) === null) return null;
    const lockPath = resolveCliSubdirFile(cliHome, 'cache', ignitionLockFileName(safeConvId));
    if (lockPath === null) return null;
    const roles = modelStyle == null ? modelStyle : resolveIgnitionRoles(modelStyle);
    return withFileLocksSync(
      [lockPath],
      () => {
        const target = lstatIfPresentSync(filePath);
        if (target !== null && !target.isFile()) return null;
        const previous = readIgnitionState(filePath, safeConvId, nowMs);
        if (previous !== null && nowMs <= previous.updatedAtMs) return null;
        if (previous === null && roles == null) return null;

        const next: IgnitionState = {
          v: IGNITION_STATE_VERSION,
          convId: safeConvId,
          roleSignatures:
            roles === undefined ? (previous?.roleSignatures ?? null) : (roles?.map((role) => role.signature) ?? null),
          activeIgnition: resolveActiveIgnition(previous, roles, activeTurn, nowMs),
          updatedAtMs: nowMs,
        };
        // Persist the newest observation even when the model is unchanged, so a delayed frame cannot replace it.
        return writeBoundedPrivateJsonCache(filePath, next, MAX_IGNITION_STATE_BYTES)
          ? getActiveFrame(next.activeIgnition, roles, nowMs)
          : null;
      },
      IGNITION_LOCK_TIMEOUT_MS,
    );
  } catch {
    return null;
  }
}
