import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

import {
  LEGACY_TELEMETRY_CACHE_VERSIONS,
  TELEMETRY_CACHE_VERSION,
  telemetryCacheFileName,
} from '../core/cache-registry.ts';
import { EXTENDED_CONTEXT_BREAKDOWN_KEYS } from '../core/context-breakdown.ts';
import { readRegularJsonObjectSync, writeBoundedPrivateJsonCache } from '../core/fs-utils.ts';
import { isFiniteNum, isNonNegativeSafeInt, isPlainObject } from '../core/guards.ts';
import { resolveCliSubdirFile, resolveConversationId, sanitizeSessionId } from '../core/safe-path.ts';
import type { CliSettings, SessionTelemetry, StatusLineData, TailStepPhase } from '../types.ts';
import { MAX_ACTIVITY_CACHE_BYTES } from './activity-cache.ts';
import { fetchLatestCheckpoint, isCompactionCheckpoint, type CompactionCheckpoint } from './compaction.ts';
import { parseStepTimestampsProto } from './proto-steps.ts';
import {
  type ContextBreakdownCounts,
  type GenMetadataRow,
  MAX_PROTO_BLOB_BYTES,
  type TailGenExtras,
} from './proto-wire.ts';
import { parseGenMetadataBlob, parseGenMetadataBlobWithTail } from './proto.ts';
import { isSafeSqlitePath, readSqliteVersionTag, withReadonlyDb } from './sqlite-readonly.ts';
import {
  createEmptyStepTiming,
  isStepTimingCache,
  type StepTimingCache,
  updateStepTimingIncremental,
} from './step-timing.ts';
import { evaluateSessionTelemetry } from './telemetry-analysis.ts';

// Prefix guarantees a fallback-only cache entry never matches a 24-hex SHA-256 readSqliteVersionTag() value.
const STALE_VERSION_TAG_PREFIX = 'stale:';
const STEP_IN_BATCH_SIZE = 200;
const STEP_STATUS_CANCELED = 6;
const MAX_STEP_METADATA_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_TELEMETRY_DB_COPY_BYTES = 128 * 1024 * 1024;
export const TELEMETRY_DB_DEADLINE_MS: number = 250;

export interface LoadSessionTelemetryOptions {
  readonly settledHint?: boolean;
  readonly cacheOnly?: boolean;
  readonly tryConsumeDbOpen?: () => boolean;
  readonly onBeforePostTagCheck?: () => void;
  readonly deadlineMs?: number;
  readonly maxCopyBytes?: number;
  readonly autoCompactOverride?: string | null;
}

interface DbLoadResult {
  rows: Record<string, GenMetadataRow>;
  tail: TailGenExtras | null;
  ckpt: CompactionCheckpoint | null;
  stepTiming: StepTimingCache;
  tailStepPhase: TailStepPhase | null;
  dbReadFailed?: boolean;
}

function toNumber(val: unknown): number {
  if (typeof val === 'number') return val;
  if (typeof val === 'bigint') return Number(val);
  return 0;
}

function hydrateRowStepTimestamps(
  db: DatabaseSync,
  rows: Record<string, GenMetadataRow>,
  dirtyKeys: readonly string[],
): void {
  const stepToRowKeys = new Map<number, string[]>();
  for (const key of dirtyKeys) {
    const row = rows[key];
    if (!row || row.atSec !== undefined) continue;
    const stepTarget = row.minStepIdx ?? (row.stepIdx !== undefined && row.stepIdx >= 0 ? row.stepIdx + 1 : -1);
    if (stepTarget < 0) continue;
    const list = stepToRowKeys.get(stepTarget);
    if (list) list.push(key);
    else stepToRowKeys.set(stepTarget, [key]);
  }
  if (stepToRowKeys.size === 0) return;

  const stepIndices = [...stepToRowKeys.keys()];
  let totalMetaBytes = 0;
  try {
    for (let offset = 0; offset < stepIndices.length; offset += STEP_IN_BATCH_SIZE) {
      const batch = stepIndices.slice(offset, offset + STEP_IN_BATCH_SIZE);
      const placeholders = batch.map(() => '?').join(',');
      const stmt = db.prepare(
        `SELECT idx, status, CASE WHEN typeof(metadata) = 'blob' AND length(metadata) <= ? THEN metadata ELSE NULL END AS metadata FROM steps WHERE idx IN (${placeholders})`,
      );
      const iter = stmt.iterate(MAX_PROTO_BLOB_BYTES, ...batch);
      for (const item of iter) {
        if (!isPlainObject(item)) continue;
        const idx = toNumber(item.idx);
        const status = toNumber(item.status);
        const targets = stepToRowKeys.get(idx) ?? [];
        if (status === STEP_STATUS_CANCELED) {
          for (const rowKey of targets) {
            const target = rows[rowKey];
            if (target) {
              target.canceled = true;
              delete target.errorCode;
            }
          }
        }
        const meta = item.metadata instanceof Uint8Array ? item.metadata : null;
        if (meta === null) continue;
        if (totalMetaBytes + meta.byteLength > MAX_STEP_METADATA_TOTAL_BYTES) continue;
        totalMetaBytes += meta.byteLength;
        const created = parseStepTimestampsProto(meta).createdAtSec;
        if (created === null) continue;
        const atSec = Math.round(created);
        for (const rowKey of targets) {
          const target = rows[rowKey];
          if (target) target.atSec = atSec;
        }
      }
    }
  } catch {
    // Steps table may be absent in minimal unit fixtures; leave atSec undefined cleanly.
  }
}

function fetchUpdatedRows(
  dbPath: string,
  cachedRows: Record<string, GenMetadataRow>,
  cachedTail: TailGenExtras | null,
  cachedStepTiming: StepTimingCache | null,
  dbOptions?: { readonly deadlineMs?: number; readonly maxCopyBytes?: number },
): DbLoadResult | null {
  const readonlyOpts = {
    maxCopyBytes: dbOptions?.maxCopyBytes ?? MAX_TELEMETRY_DB_COPY_BYTES,
    deadlineMs: dbOptions?.deadlineMs ?? Date.now() + TELEMETRY_DB_DEADLINE_MS,
  };
  return withReadonlyDb<DbLoadResult>(
    dbPath,
    (db) => {
      const ckpt = fetchLatestCheckpoint(db);
      const { stepTiming, tailStepPhase } = updateStepTimingIncremental(db, cachedStepTiming);
      const statsRow = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(idx), -1) AS max_idx FROM gen_metadata').get();
      const count = isPlainObject(statsRow) ? toNumber(statsRow.cnt) : 0;
      const maxIdx = isPlainObject(statsRow) ? toNumber(statsRow.max_idx) : -1;
      if (count === 0) {
        return { rows: {}, tail: null, ckpt, stepTiming, tailStepPhase };
      }

      let seed = cachedRows;
      if (count < Object.keys(cachedRows).length) {
        seed = {};
      }
      const keys = Object.keys(seed)
        .map((k) => Number.parseInt(k, 10))
        .filter((n) => Number.isFinite(n));
      const startIdx = keys.length > 0 ? Math.max(...keys) : 0;

      const updated: Record<string, GenMetadataRow> = { ...seed };
      let tail: TailGenExtras | null = cachedTail;
      const dirtyKeys: string[] = [];

      const rows = db
        .prepare(
          "SELECT idx, CASE WHEN typeof(data) = 'blob' AND length(data) <= ? THEN data ELSE NULL END AS data FROM gen_metadata WHERE idx >= ? ORDER BY idx",
        )
        .iterate(MAX_PROTO_BLOB_BYTES, startIdx);

      for (const row of rows) {
        if (!isPlainObject(row)) continue;
        const idx = toNumber(row.idx);
        const key = String(idx);
        const blob = row.data instanceof Uint8Array ? row.data : null;
        if (idx === maxIdx) {
          const parsed = parseGenMetadataBlobWithTail(blob, true);
          if (parsed !== null) {
            updated[key] = parsed.row;
            tail = parsed.tail;
            dirtyKeys.push(key);
          } else {
            delete updated[key];
            tail = null;
          }
        } else {
          const parsed = parseGenMetadataBlob(blob);
          if (parsed !== null) {
            updated[key] = parsed;
            dirtyKeys.push(key);
          } else {
            delete updated[key];
          }
        }
      }

      hydrateRowStepTimestamps(db, updated, dirtyKeys);
      return { rows: updated, tail, ckpt, stepTiming, tailStepPhase };
    },
    readonlyOpts,
  );
}

interface CachedTelemetryLookup {
  valid: boolean;
  legacy: boolean;
  hit: boolean;
  settled: boolean;
  rows: Record<string, GenMetadataRow>;
  tail: TailGenExtras | null;
  ckpt: CompactionCheckpoint | null;
  stepTiming: StepTimingCache | null;
  tailStepPhase: TailStepPhase | null;
}

function isOptionalFiniteNum(val: unknown): boolean {
  return val === undefined || isFiniteNum(val);
}

// Back-compat (v0.1.2): allow optional extended TokenBreakdown keys only for legacy v3 fallback caches;
// remove allowLegacyOptional when v3 is retired from LEGACY_TELEMETRY_CACHE_VERSIONS in v0.3.0.
function isBreakdownCounts(val: unknown, allowLegacyOptional: boolean): val is ContextBreakdownCounts {
  return (
    isPlainObject(val) &&
    isFiniteNum(val.system) &&
    isFiniteNum(val.rules) &&
    isFiniteNum(val.skills) &&
    isFiniteNum(val.tools) &&
    isFiniteNum(val.mcp) &&
    isFiniteNum(val.messages) &&
    EXTENDED_CONTEXT_BREAKDOWN_KEYS.every((key) =>
      allowLegacyOptional ? isOptionalFiniteNum(val[key]) : isFiniteNum(val[key]),
    )
  );
}

function isTailGenExtras(val: unknown, allowLegacyOptional: boolean): val is TailGenExtras {
  return (
    isPlainObject(val) &&
    (val.breakdown === null || isBreakdownCounts(val.breakdown, allowLegacyOptional)) &&
    isFiniteNum(val.truncationReason) &&
    isFiniteNum(val.planModelEnum) &&
    isFiniteNum(val.execModelEnum)
  );
}

function isGenMetadataRow(value: unknown): value is GenMetadataRow {
  return (
    isPlainObject(value) &&
    isNonNegativeSafeInt(value.in) &&
    isNonNegativeSafeInt(value.out) &&
    isNonNegativeSafeInt(value.cw) &&
    isNonNegativeSafeInt(value.cr) &&
    isFiniteNum(value.ttft) &&
    isFiniteNum(value.stream) &&
    isNonNegativeSafeInt(value.ctxUsed) &&
    isNonNegativeSafeInt(value.ctxMax) &&
    (value.stepIdx === undefined || isFiniteNum(value.stepIdx)) &&
    (value.minStepIdx === undefined || isFiniteNum(value.minStepIdx)) &&
    (value.think === undefined || isNonNegativeSafeInt(value.think)) &&
    (value.resp === undefined || isNonNegativeSafeInt(value.resp)) &&
    (value.modelKey === undefined || typeof value.modelKey === 'string') &&
    (value.modelEnum === undefined || (isFiniteNum(value.modelEnum) && Number.isSafeInteger(value.modelEnum))) &&
    (value.canceled === undefined || typeof value.canceled === 'boolean')
  );
}

function parseCachedRows(value: unknown): Record<string, GenMetadataRow> | null {
  if (!isPlainObject(value)) return null;
  const rows: Record<string, GenMetadataRow> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isGenMetadataRow(entry)) return null;
    rows[key] = entry;
  }
  return rows;
}

function parseTailStepPhase(val: unknown): TailStepPhase | null {
  return val === 'working' || val === 'tool_use' || val === 'error' ? val : null;
}

function readTelemetryCache(
  cacheFile: string,
  expectedVersionTag: string | null,
  acceptAnyValid: boolean = false,
): CachedTelemetryLookup {
  const empty: CachedTelemetryLookup = {
    valid: false,
    legacy: false,
    hit: false,
    settled: false,
    rows: {},
    tail: null,
    ckpt: null,
    stepTiming: null,
    tailStepPhase: null,
  };
  const parsed = readRegularJsonObjectSync(cacheFile, MAX_ACTIVITY_CACHE_BYTES, { requirePrivateMode: true });
  if (parsed === null) return empty;
  const isLegacy = typeof parsed.v === 'number' && LEGACY_TELEMETRY_CACHE_VERSIONS.has(parsed.v);
  if (parsed.v !== TELEMETRY_CACHE_VERSION && !isLegacy) return empty;
  const versionTag = typeof parsed.versionTag === 'string' && parsed.versionTag.length > 0 ? parsed.versionTag : null;
  const rows = parseCachedRows(parsed.rows);
  if (versionTag === null || rows === null) return empty;
  const tail = isTailGenExtras(parsed.tail, parsed.v === 3) ? parsed.tail : null;
  const ckpt = isCompactionCheckpoint(parsed.ckpt) ? parsed.ckpt : null;
  const stepTiming = isStepTimingCache(parsed.stepTiming) ? parsed.stepTiming : null;
  const tailStepPhase = parseTailStepPhase(parsed.tailStepPhase);
  // Legacy v3/v4 entries only satisfy fallback reads (cacheOnly / transient DB failure); fresh & settled hits require v5.
  const settled = !isLegacy && parsed.settled === true;
  const hit = acceptAnyValid
    ? true
    : isLegacy
      ? false
      : expectedVersionTag !== null
        ? versionTag === expectedVersionTag
        : settled;
  return { valid: true, legacy: isLegacy, hit, settled, rows, tail, ckpt, stepTiming, tailStepPhase };
}

function cachedLookupToResult(cached: CachedTelemetryLookup): DbLoadResult {
  return {
    rows: cached.rows,
    tail: cached.tail,
    ckpt: cached.ckpt,
    stepTiming: cached.stepTiming ?? createEmptyStepTiming(),
    tailStepPhase: cached.tailStepPhase,
  };
}

function writeTelemetryCache(
  cacheFile: string,
  versionTag: string,
  result: DbLoadResult,
  settled: boolean = false,
): void {
  writeBoundedPrivateJsonCache(
    cacheFile,
    {
      v: TELEMETRY_CACHE_VERSION,
      versionTag,
      rows: result.rows,
      tail: result.tail,
      ckpt: result.ckpt,
      stepTiming: result.stepTiming,
      tailStepPhase: result.tailStepPhase,
      ...(settled ? { settled: true } : {}),
    },
    MAX_ACTIVITY_CACHE_BYTES,
  );
}

function loadDbRows(
  dataRoot: string,
  cacheCliHome: string,
  convId: string,
  options?: LoadSessionTelemetryOptions,
): DbLoadResult {
  const settledHint = options?.settledHint === true;
  const cacheOnly = options?.cacheOnly === true;
  const tryConsumeDbOpen = options?.tryConsumeDbOpen;
  const onBeforePostTagCheck = options?.onBeforePostTagCheck;
  const empty: DbLoadResult = {
    rows: {},
    tail: null,
    ckpt: null,
    stepTiming: createEmptyStepTiming(),
    tailStepPhase: null,
  };
  const safeId = sanitizeSessionId(convId);
  if (safeId === null) return empty;
  const cacheFile = resolveCliSubdirFile(cacheCliHome, 'cache', telemetryCacheFileName(safeId));
  if (cacheFile === null) return empty;

  if (cacheOnly) {
    const cachedOnly = readTelemetryCache(cacheFile, null, true);
    return cachedOnly.hit ? cachedLookupToResult(cachedOnly) : empty;
  }

  if (settledHint) {
    const settledCached = readTelemetryCache(cacheFile, null);
    if (settledCached.settled) {
      return cachedLookupToResult(settledCached);
    }
  }

  const dbPath = resolveCliSubdirFile(dataRoot, 'conversations', `${safeId}.db`);
  if (dbPath === null || !existsSync(dbPath)) return empty;
  const versionTag = readSqliteVersionTag(dbPath);
  if (versionTag.length === 0) {
    if (!isSafeSqlitePath(dbPath)) return empty;
    const lastKnown = readTelemetryCache(cacheFile, null, true);
    return lastKnown.hit ? cachedLookupToResult(lastKnown) : { ...empty, dbReadFailed: true };
  }

  const cached = readTelemetryCache(cacheFile, versionTag);
  if (cached.hit) {
    const cachedResult = cachedLookupToResult(cached);
    if (settledHint && !cached.settled) {
      writeTelemetryCache(cacheFile, versionTag, cachedResult, true);
    }
    return cachedResult;
  }

  if (tryConsumeDbOpen !== undefined && !tryConsumeDbOpen()) {
    return cached.valid ? cachedLookupToResult(cached) : { ...empty, dbReadFailed: true };
  }

  let loaded: DbLoadResult | null;
  try {
    loaded = fetchUpdatedRows(
      dbPath,
      cached.legacy ? {} : cached.rows,
      cached.legacy ? null : cached.tail,
      cached.stepTiming,
      {
        deadlineMs: options?.deadlineMs,
        maxCopyBytes: options?.maxCopyBytes,
      },
    );
  } catch {
    return cached.valid ? cachedLookupToResult(cached) : { ...empty, dbReadFailed: true };
  }
  if (loaded === null) {
    return cached.valid ? cachedLookupToResult(cached) : { ...empty, dbReadFailed: true };
  }

  onBeforePostTagCheck?.();
  const postTag = readSqliteVersionTag(dbPath);
  if (postTag === versionTag) {
    writeTelemetryCache(cacheFile, versionTag, loaded, settledHint);
  } else if (postTag.length > 0 || isSafeSqlitePath(dbPath)) {
    writeTelemetryCache(cacheFile, `${STALE_VERSION_TAG_PREFIX}${versionTag}`, loaded, false);
  }
  return loaded;
}

export function loadSessionTelemetryFromRoot(
  dataRoot: string,
  cacheCliHome: string,
  convId: string | null,
  data: StatusLineData = {},
  cliSettings?: CliSettings,
  options?: LoadSessionTelemetryOptions,
): SessionTelemetry {
  const loaded =
    convId !== null
      ? loadDbRows(dataRoot, cacheCliHome, convId, options)
      : { rows: {}, tail: null, ckpt: null, stepTiming: createEmptyStepTiming(), tailStepPhase: null };

  const ordered = Object.keys(loaded.rows)
    .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
    .map((k) => loaded.rows[k])
    .filter((r): r is GenMetadataRow => r !== undefined);

  return evaluateSessionTelemetry({
    rows: ordered,
    tail: loaded.tail,
    ckpt: loaded.ckpt,
    data,
    cliSettings,
    stepTiming: loaded.stepTiming,
    tailStepPhase: loaded.tailStepPhase,
    dbReadFailed: loaded.dbReadFailed,
    autoCompactOverride: options?.autoCompactOverride ?? null,
  });
}

export function loadSessionTelemetry(
  cliHome: string,
  data: StatusLineData,
  cliSettings?: CliSettings,
  options?: LoadSessionTelemetryOptions,
): SessionTelemetry {
  return loadSessionTelemetryFromRoot(cliHome, cliHome, resolveConversationId(data), data, cliSettings, options);
}
