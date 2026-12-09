import { opendirSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  getExcludedConvCacheNames,
  READONLY_DB_TEMP_PREFIX,
  RODB_SWEEP_CACHE_FILE,
  SNAPSHOT_CACHE_FILE_RE,
  SNAPSHOT_TEMP_FILE_RE,
} from '../core/cache-registry.ts';
import {
  lstatIfPresentSync,
  statIfPresentSync,
  touchRegularFileTimesSync,
  writeBoundedPrivateJsonCache,
} from '../core/fs-utils.ts';
import { resolveCliSubdirFile, resolveTrustedCliDir, sanitizeSessionId } from '../core/safe-path.ts';

export const SNAPSHOT_TTL_MS: number = 7 * 24 * 60 * 60 * 1000;
const SNAPSHOT_TEMP_GRACE_MS: number = 60 * 60 * 1000;
export const RODB_ORPHAN_GRACE_MS: number = 10 * 60 * 1000;
export const RODB_SWEEP_INTERVAL_MS: number = 5 * 60 * 1000;
const RODB_SWEEP_MAX_ENTRIES = 16_384;
const RODB_SWEEP_MAX_WALL_MS = 25;
const RODB_SWEEP_MAX_REMOVALS = 16;
const RODB_SWEEP_BUDGET_STRIDE = 128;
const RODB_OPENDIR_BUFFER_SIZE = 256;
const RODB_SWEEP_STAMP_VERSION = 1;
const RODB_SWEEP_STAMP_MAX_BYTES = 1_024;

export interface SweepOrphanedReadonlyDbOptions {
  readonly tempDir?: string;
  readonly nowMs?: () => number;
  readonly graceMs?: number;
  readonly maxEntries?: number;
  readonly maxWallMs?: number;
  readonly maxRemovals?: number;
  readonly deadlineMs?: number;
  readonly expectedUid?: number | null;
}

export interface ThrottledReadonlyDbSweepOptions extends SweepOrphanedReadonlyDbOptions {
  readonly intervalMs?: number;
}

export function sweepStaleSnapshotFiles(cliHome: string, nowMs: number = Date.now(), excludeConvId?: string): number {
  const cacheDir = resolveTrustedCliDir(cliHome, 'cache');
  if (cacheDir === null) return 0;
  let removed = 0;
  let entries: string[];
  try {
    entries = readdirSync(cacheDir);
  } catch {
    return 0;
  }
  const safeId = excludeConvId !== undefined ? sanitizeSessionId(excludeConvId) : null;
  const excluded = safeId !== null ? getExcludedConvCacheNames(safeId) : null;
  const cutoff = nowMs - SNAPSHOT_TTL_MS;
  const tempCutoff = nowMs - SNAPSHOT_TEMP_GRACE_MS;
  for (const name of entries) {
    const isTemp = SNAPSHOT_TEMP_FILE_RE.test(name);
    if (!isTemp && (!SNAPSHOT_CACHE_FILE_RE.test(name) || excluded?.has(name) === true)) continue;
    const fullPath = path.join(cacheDir, name);
    let st: ReturnType<typeof lstatIfPresentSync>;
    try {
      st = lstatIfPresentSync(fullPath);
    } catch {
      continue;
    }
    if (st === null || st.isSymbolicLink() || !st.isFile()) continue;
    if (st.mtimeMs < (isTemp ? tempCutoff : cutoff)) {
      try {
        rmSync(fullPath, { force: true });
        removed += 1;
      } catch {
        // Ignore best-effort TTL sweep errors.
      }
    }
  }
  return removed;
}

function resolveDefaultPosixUid(): number | null {
  return process.platform !== 'win32' && typeof process.getuid === 'function' ? process.getuid() : null;
}

function writeSweepStampSync(stampPath: string, nowMs: number): boolean {
  const wrote = writeBoundedPrivateJsonCache(
    stampPath,
    { v: RODB_SWEEP_STAMP_VERSION, lastSweepMs: nowMs },
    RODB_SWEEP_STAMP_MAX_BYTES,
  );
  if (wrote) {
    touchRegularFileTimesSync(stampPath, nowMs);
  }
  return wrote;
}

export function sweepOrphanedReadonlyDbDirs(options: SweepOrphanedReadonlyDbOptions = {}): number {
  const nowFn = options.nowMs ?? Date.now;
  const startedAt = nowFn();
  const maxWallMs = options.maxWallMs ?? RODB_SWEEP_MAX_WALL_MS;
  const maxEntries = options.maxEntries ?? RODB_SWEEP_MAX_ENTRIES;
  const maxRemovals = options.maxRemovals ?? RODB_SWEEP_MAX_REMOVALS;
  const effectiveDeadline =
    options.deadlineMs !== undefined ? Math.min(startedAt + maxWallMs, options.deadlineMs) : startedAt + maxWallMs;
  if (maxWallMs <= 0 || maxEntries <= 0 || maxRemovals <= 0 || startedAt >= effectiveDeadline) {
    return 0;
  }

  const tempDir = options.tempDir ?? os.tmpdir();
  try {
    const dirStat = statIfPresentSync(tempDir);
    if (dirStat === null || !dirStat.isDirectory()) return 0;
  } catch {
    return 0;
  }

  let dirHandle: ReturnType<typeof opendirSync>;
  try {
    dirHandle = opendirSync(tempDir, { bufferSize: RODB_OPENDIR_BUFFER_SIZE });
  } catch {
    return 0;
  }

  const expectedUid = options.expectedUid !== undefined ? options.expectedUid : resolveDefaultPosixUid();
  const cutoff = startedAt - (options.graceMs ?? RODB_ORPHAN_GRACE_MS);
  let scanned = 0;
  let removed = 0;
  try {
    while (scanned < maxEntries && removed < maxRemovals) {
      if (scanned > 0 && scanned % RODB_SWEEP_BUDGET_STRIDE === 0 && nowFn() >= effectiveDeadline) {
        break;
      }
      const dirent = dirHandle.readSync();
      if (dirent === null) break;
      scanned += 1;
      const name = dirent.name;
      if (!name.startsWith(READONLY_DB_TEMP_PREFIX) || name.length <= READONLY_DB_TEMP_PREFIX.length) {
        continue;
      }
      const fullPath = path.join(tempDir, name);
      let st: ReturnType<typeof lstatIfPresentSync>;
      try {
        st = lstatIfPresentSync(fullPath);
      } catch {
        continue;
      }
      if (st === null || st.isSymbolicLink() || !st.isDirectory()) continue;
      if (expectedUid !== null && st.uid !== expectedUid) continue;
      if (st.mtimeMs >= cutoff) continue;
      if (nowFn() >= effectiveDeadline) break;
      try {
        rmSync(fullPath, { recursive: true, force: true });
        removed += 1;
      } catch {
        // Ignore transient cleanup failures on contended temp directories.
      }
    }
  } catch {
    // Ignore transient directory iteration failures.
  } finally {
    try {
      dirHandle.closeSync();
    } catch {
      // Ignore close failure.
    }
  }
  return removed;
}

export function sweepOrphanedReadonlyDbDirsIfDue(
  cliHome: string,
  options: ThrottledReadonlyDbSweepOptions = {},
): number {
  const nowFn = options.nowMs ?? Date.now;
  const startedAt = nowFn();
  if (options.deadlineMs !== undefined && startedAt >= options.deadlineMs) {
    return 0;
  }
  const stampPath = resolveCliSubdirFile(cliHome, 'cache', RODB_SWEEP_CACHE_FILE);
  if (stampPath === null) return 0;

  let st: ReturnType<typeof lstatIfPresentSync>;
  try {
    st = lstatIfPresentSync(stampPath);
  } catch {
    return 0;
  }
  const intervalMs = options.intervalMs ?? RODB_SWEEP_INTERVAL_MS;
  if (st === null) {
    // Seed throttle window on first run so cold startup avoids scanning large temp directories.
    writeSweepStampSync(stampPath, startedAt);
    return 0;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return 0;
  }
  const ageMs = startedAt - st.mtimeMs;
  if (ageMs >= 0 && ageMs < intervalMs) {
    return 0;
  }
  if (ageMs < 0) {
    if (-ageMs > intervalMs) {
      writeSweepStampSync(stampPath, startedAt);
    }
    return 0;
  }
  if (!writeSweepStampSync(stampPath, startedAt)) {
    return 0;
  }
  return sweepOrphanedReadonlyDbDirs(options);
}
