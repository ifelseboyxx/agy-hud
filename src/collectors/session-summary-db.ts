/* @host-contract
 * Read-only CLI `conversation_summaries.db` scanner with WAL version-tag in-memory caching (docs/host-contracts.md §2):
 * - Caches parsed summary rows per `(dbPath, readSqliteVersionTag)` to avoid redundant `/tmp` WAL file copies.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { lstatIfPresentSync } from '../core/fs-utils.ts';
import { isFiniteNum, isPlainObject } from '../core/guards.ts';
import { sanitizeSessionId } from '../core/safe-path.ts';
import { sanitizeTerminalLabel } from '../core/terminal-text.ts';
import { readSqliteVersionTag, withReadonlyDb } from './sqlite-readonly.ts';

const SUMMARY_QUERY_LIMIT = 100;
const MAX_SUMMARY_DB_CACHE_ENTRIES = 8;
const MAX_SUMMARY_CHILD_CACHE_ENTRIES = 16;
const MAX_SUMMARY_DB_COPY_BYTES = 32 * 1024 * 1024;
const SUMMARY_DB_DEADLINE_MS = 250;
const MAX_SUBAGENT_DEPTH = 4;
const MAX_SUMMARY_CHILD_NODES = 128;
const SUMMARY_FRONTIER_BATCH_SIZE = 64;

export interface SummaryChildLink {
  readonly convId: string;
  readonly nameKey: string;
  readonly killed: boolean;
  readonly authoritative: boolean;
}

interface CachedSummaryChildLinks {
  readonly versionTag: string;
  readonly links: readonly SummaryChildLink[];
}

export interface CachedSummaryRow {
  readonly safeId: string;
  readonly title: string;
  readonly summaryMs: number;
  readonly isRunning: boolean;
  readonly workspaces: readonly string[];
}

export interface SummaryDbSnapshot {
  readonly versionTag: string;
  readonly excludedIds: readonly string[];
  readonly rows: readonly CachedSummaryRow[];
}

const summaryDbCache = new Map<string, SummaryDbSnapshot>();
const summaryChildLinksCache = new Map<string, CachedSummaryChildLinks>();

function setBoundedCacheEntry<V>(cache: Map<string, V>, key: string, value: V, maxEntries: number): void {
  if (!cache.has(key) && cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, value);
}

function parseWorkspaceUris(raw: unknown): string[] {
  if (typeof raw !== 'string' || raw.trim().length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const results: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string' || item.trim().length === 0) continue;
      if (item.startsWith('file://')) {
        try {
          results.push(fileURLToPath(item));
        } catch {
          // Ignore malformed file:// URI.
        }
      } else {
        results.push(item);
      }
    }
    return results;
  } catch {
    return [];
  }
}

function parseSummaryTimestampMs(raw: unknown): number {
  if (isFiniteNum(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : 0;
  }
  return 0;
}

export function loadSummaryDbSnapshot(rootDir: string): SummaryDbSnapshot | null {
  const dbPath = path.join(rootDir, 'conversation_summaries.db');
  if (!existsSync(dbPath)) return null;

  const versionTag = readSqliteVersionTag(dbPath);
  if (versionTag.length > 0) {
    const hit = summaryDbCache.get(dbPath);
    if (hit?.versionTag === versionTag) return hit;
  }

  const loaded = withReadonlyDb(
    dbPath,
    (db): SummaryDbSnapshot => {
      const excluded: string[] = [];
      const excludedRows = db
        .prepare('SELECT conversation_id FROM conversation_summaries WHERE nesting_depth != 0 OR killed != 0')
        .all();
      for (const row of excludedRows) {
        if (!isPlainObject(row) || typeof row.conversation_id !== 'string') continue;
        const safe = sanitizeSessionId(row.conversation_id);
        if (safe !== null) excluded.push(safe);
      }

      const parsedRows: CachedSummaryRow[] = [];
      const rows = db
        .prepare(
          `SELECT conversation_id, title, last_modified_time, workspace_uris, not_fully_idle, status
           FROM conversation_summaries
           WHERE nesting_depth = 0 AND killed = 0
           ORDER BY last_modified_time DESC
           LIMIT ${SUMMARY_QUERY_LIMIT}`,
        )
        .all();
      for (const row of rows) {
        if (!isPlainObject(row) || typeof row.conversation_id !== 'string') continue;
        const safeId = sanitizeSessionId(row.conversation_id);
        if (safeId === null) continue;
        parsedRows.push({
          safeId,
          title: typeof row.title === 'string' ? sanitizeTerminalLabel(row.title) : '',
          summaryMs: parseSummaryTimestampMs(row.last_modified_time),
          isRunning: row.not_fully_idle === 1 || row.status === 'CASCADE_RUN_STATUS_RUNNING',
          workspaces: parseWorkspaceUris(row.workspace_uris),
        });
      }
      return { versionTag, excludedIds: excluded, rows: parsedRows };
    },
    { maxCopyBytes: MAX_SUMMARY_DB_COPY_BYTES, deadlineMs: Date.now() + SUMMARY_DB_DEADLINE_MS },
  );

  if (loaded !== null && versionTag.length > 0) {
    setBoundedCacheEntry(summaryDbCache, dbPath, loaded, MAX_SUMMARY_DB_CACHE_ENTRIES);
  }
  return loaded;
}

export function loadSummaryDbChildLinks(rootDir: string, parentConvId: string): readonly SummaryChildLink[] {
  const safeParent = sanitizeSessionId(parentConvId);
  if (safeParent === null) return [];
  const dbPath = path.join(rootDir, 'conversation_summaries.db');
  const st = lstatIfPresentSync(dbPath);
  if (st === null || st.isSymbolicLink() || !st.isFile()) return [];

  const versionTag = readSqliteVersionTag(dbPath);
  const cacheKey = `${dbPath}\0${safeParent}`;
  if (versionTag.length > 0) {
    const hit = summaryChildLinksCache.get(cacheKey);
    if (hit?.versionTag === versionTag) return hit.links;
  }

  const loaded = withReadonlyDb<SummaryChildLink[]>(
    dbPath,
    (db) => {
      const visited = new Set<string>([safeParent]);
      let frontier = [safeParent];
      const results: SummaryChildLink[] = [];

      for (
        let depth = 1;
        depth <= MAX_SUBAGENT_DEPTH && frontier.length > 0 && results.length < MAX_SUMMARY_CHILD_NODES;
        depth += 1
      ) {
        const nextFrontier: string[] = [];
        for (
          let offset = 0;
          offset < frontier.length && results.length < MAX_SUMMARY_CHILD_NODES;
          offset += SUMMARY_FRONTIER_BATCH_SIZE
        ) {
          const remaining = MAX_SUMMARY_CHILD_NODES - results.length;
          const batch = frontier.slice(offset, offset + SUMMARY_FRONTIER_BATCH_SIZE);
          const placeholders = batch.map(() => '?').join(',');
          try {
            const stmt = db.prepare(
              `SELECT conversation_id, parent_conversation_id, agent_name, killed
               FROM conversation_summaries
               WHERE parent_conversation_id IN (${placeholders}) AND nesting_depth >= 1
               LIMIT ?`,
            );
            for (const row of stmt.iterate(...batch, remaining)) {
              if (results.length >= MAX_SUMMARY_CHILD_NODES) break;
              if (!isPlainObject(row) || typeof row.conversation_id !== 'string') continue;
              const cid = sanitizeSessionId(row.conversation_id);
              const pid =
                typeof row.parent_conversation_id === 'string' ? sanitizeSessionId(row.parent_conversation_id) : null;
              if (cid === null || pid === null || cid === pid || visited.has(cid) || !visited.has(pid)) continue;
              visited.add(cid);
              nextFrontier.push(cid);
              const agentName =
                typeof row.agent_name === 'string' ? sanitizeTerminalLabel(row.agent_name).toLowerCase() : '';
              results.push({ convId: cid, nameKey: agentName, killed: row.killed === 1, authoritative: true });
            }
          } catch {
            return results;
          }
        }
        frontier = nextFrontier;
      }
      return results;
    },
    { maxCopyBytes: MAX_SUMMARY_DB_COPY_BYTES, deadlineMs: Date.now() + SUMMARY_DB_DEADLINE_MS },
  );

  const links: readonly SummaryChildLink[] = loaded ?? [];
  if (loaded !== null && versionTag.length > 0) {
    setBoundedCacheEntry(summaryChildLinksCache, cacheKey, { versionTag, links }, MAX_SUMMARY_CHILD_CACHE_ENTRIES);
  }
  return links;
}
