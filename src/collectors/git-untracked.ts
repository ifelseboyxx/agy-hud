import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from 'node:fs';
import type { Stats } from 'node:fs';
import path from 'node:path';

import { lstatIfPresentSync } from '../core/fs-utils.ts';
import { isSameOrDescendantPath, isStrictDescendantPath, toComparePath } from '../core/paths.ts';
import { realpathIfExists } from '../core/safe-path.ts';

const MAX_UNTRACKED_ENTRIES = 200;
const MAX_UNTRACKED_FILES = 50;
const MAX_UNTRACKED_FILE_BYTES = 256 * 1024;
const MAX_UNTRACKED_TOTAL_BYTES = 2 * 1024 * 1024;
const READ_CHUNK_BYTES = 65_536;

const ESCAPED_BYTE: Readonly<Record<string, number>> = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  '"': 0x22,
  '\\': 0x5c,
};

function readUntrackedRegularBuffer(
  filePath: string,
  preStat: Stats,
  maxBytes: number,
  deadlineMs?: number,
): Buffer | null {
  let flags = fsConstants.O_RDONLY;
  if (process.platform !== 'win32') {
    if (typeof fsConstants.O_NOFOLLOW === 'number') flags |= fsConstants.O_NOFOLLOW;
    if (typeof fsConstants.O_NONBLOCK === 'number') flags |= fsConstants.O_NONBLOCK;
  }

  let fd: number | undefined;
  try {
    fd = openSync(filePath, flags);
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile() || fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino || fdStat.size > maxBytes) {
      return null;
    }
    if (fdStat.size === 0) return Buffer.alloc(0);

    const chunks: Buffer[] = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(fdStat.size + 1, READ_CHUNK_BYTES));
    while (true) {
      if (deadlineMs !== undefined && Date.now() >= deadlineMs) return null;
      const n = readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors on read-only handles.
      }
    }
  }
}

export function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length;) {
    const ch = inner[i];
    if (ch === '\\' && i + 1 < inner.length) {
      const oct = inner.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(Number.parseInt(oct, 8));
        i += 4;
        continue;
      }
      const mapped = ESCAPED_BYTE[inner[i + 1] ?? ''];
      if (mapped !== undefined) {
        bytes.push(mapped);
        i += 2;
        continue;
      }
    }
    const cp = inner.codePointAt(i);
    if (cp === undefined) break;
    const width = cp > 0xffff ? 2 : 1;
    for (const b of Buffer.from(String.fromCodePoint(cp), 'utf8')) bytes.push(b);
    i += width;
  }
  return Buffer.from(bytes).toString('utf8');
}

export function extractUntrackedPaths(porcelainOutput: string): string[] {
  const paths: string[] = [];
  for (const line of porcelainOutput.split(/\r?\n/)) {
    if (!line.startsWith('? ')) continue;
    const raw = line.slice(2);
    if (raw.length === 0 || raw.endsWith('/')) continue;
    const decoded = unquoteGitPath(raw);
    if (decoded.length > 0 && !decoded.endsWith('/')) paths.push(decoded);
  }
  return paths;
}

export function countBufferLines(buf: Buffer): number {
  if (buf.length === 0 || buf.includes(0)) return 0;
  let lines = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a) lines += 1;
  }
  return buf[buf.length - 1] === 0x0a ? lines : lines + 1;
}

export function countUntrackedLines(repoRoot: string, relPaths: readonly string[], deadlineMs?: number): number {
  if (relPaths.length === 0) return 0;
  if (deadlineMs !== undefined && Date.now() >= deadlineMs) return 0;
  const realRoot = realpathIfExists(path.resolve(repoRoot));
  if (realRoot === null) return 0;
  const compareRoot = toComparePath(realRoot);

  let entriesInspected = 0;
  let filesChecked = 0;
  let totalBytes = 0;
  let addedLines = 0;

  for (const rel of relPaths) {
    if (entriesInspected >= MAX_UNTRACKED_ENTRIES || filesChecked >= MAX_UNTRACKED_FILES) break;
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) break;
    entriesInspected += 1;
    if (rel.length === 0 || rel.includes('\0') || path.isAbsolute(rel)) continue;

    const candidate = path.resolve(realRoot, rel);
    if (!isStrictDescendantPath(compareRoot, toComparePath(candidate))) continue;

    const parentReal = realpathIfExists(path.dirname(candidate));
    if (parentReal === null || !isSameOrDescendantPath(compareRoot, toComparePath(parentReal))) continue;

    const canonicalTarget = path.join(parentReal, path.basename(candidate));
    let stat: Stats | null;
    try {
      stat = lstatIfPresentSync(canonicalTarget);
    } catch {
      continue;
    }
    if (stat === null || stat.isSymbolicLink() || !stat.isFile()) continue;
    if (stat.size > MAX_UNTRACKED_FILE_BYTES) continue;
    if (totalBytes + stat.size > MAX_UNTRACKED_TOTAL_BYTES) break;

    filesChecked += 1;
    if (stat.size === 0) continue;

    const buf = readUntrackedRegularBuffer(canonicalTarget, stat, MAX_UNTRACKED_FILE_BYTES, deadlineMs);
    if (buf === null) continue;
    if (totalBytes + buf.length > MAX_UNTRACKED_TOTAL_BYTES) break;
    totalBytes += buf.length;
    addedLines += countBufferLines(buf);
  }

  return addedLines;
}
