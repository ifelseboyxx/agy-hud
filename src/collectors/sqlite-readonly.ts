/* @host-contract
 * Zero-mutation SQLite reader for Antigravity CLI databases (docs/host-contracts.md §2):
 * - Opens source files strictly via O_NOFOLLOW + fstat(dev/ino) verification and copies into private `0o600` temp
 *   snapshots under `os.tmpdir()` with pre/post header+tail version verification so host directories never gain
 *   `-wal`/`-shm` mutations and symlinks swapped mid-flight cannot be followed by SQLite.
 */
import { createHash } from 'node:crypto';
import {
  type BigIntStats,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

import { READONLY_DB_TEMP_PREFIX } from '../core/cache-registry.ts';
import { lstatIfPresentSync, readFdRange } from '../core/fs-utils.ts';

const SQLITE_TIMEOUT_MS = 50;
const WAL_COPY_MAX_ATTEMPTS = 4;
const DEFAULT_MAX_COPY_BYTES = 128 * 1024 * 1024;
const TEMP_FILE_MODE = 0o600;
const COPY_CHUNK_BYTES = 256 * 1024;
const SQLITE_HEADER_BYTES = 100;
const WAL_HEADER_BYTES = 32;
const WAL_TAIL_BYTES = 32;

export interface ReadonlyDbOptions {
  maxAttempts?: number;
  onAfterMainCopy?: (attempt: number) => void;
  onBeforeImmutableCopy?: () => void;
  deadlineMs?: number;
  nowMs?: () => number;
  maxCopyBytes?: number;
}

interface FileVersionSnapshot {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  headHex: string;
  tailHex: string;
}

interface WalPairSnapshot {
  db: FileVersionSnapshot | null;
  wal: FileVersionSnapshot | null;
}

type CopyFileResult =
  | { readonly status: 'ok'; readonly bytes: bigint }
  | { readonly status: 'aborted' }
  | { readonly status: 'failed' };

const requireModule = createRequire(import.meta.url);
let cachedSqlite: typeof import('node:sqlite') | null | undefined;

function getSqliteModule(): typeof import('node:sqlite') | null {
  if (cachedSqlite !== undefined) return cachedSqlite;
  try {
    cachedSqlite = requireModule('node:sqlite') as typeof import('node:sqlite');
  } catch {
    cachedSqlite = null;
  }
  return cachedSqlite;
}

function closeDbQuietly(db: DatabaseSync | null): void {
  if (db === null) return;
  try {
    db.close();
  } catch {
    // Ignore close error on failed probe.
  }
}

function closeFdQuietly(fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    closeSync(fd);
  } catch {
    // Ignore close error on cleanup.
  }
}

function openRegularFileNoFollowSync(filePath: string): { fd: number; stat: BigIntStats } | null {
  let lst: BigIntStats;
  try {
    lst = lstatSync(filePath, { bigint: true });
  } catch {
    return null;
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return null;

  let flags = fsConstants.O_RDONLY;
  if (process.platform !== 'win32') {
    if (typeof fsConstants.O_NOFOLLOW === 'number') flags |= fsConstants.O_NOFOLLOW;
    if (typeof fsConstants.O_NONBLOCK === 'number') flags |= fsConstants.O_NONBLOCK;
  }
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.dev !== lst.dev || st.ino !== lst.ino) {
      closeFdQuietly(fd);
      return null;
    }
    return { fd, stat: st };
  } catch {
    closeFdQuietly(fd);
    return null;
  }
}

function writeAllSync(fd: number, buf: Buffer, length: number): void {
  let offset = 0;
  while (offset < length) {
    offset += writeSync(fd, buf, offset, length - offset);
  }
}

function copyRegularFileNoFollowSync(
  srcPath: string,
  destPath: string,
  expected: FileVersionSnapshot,
  maxBytes?: bigint,
  options?: ReadonlyDbOptions,
): CopyFileResult {
  const opened = openRegularFileNoFollowSync(srcPath);
  if (opened === null) return { status: 'failed' };
  let dstFd: number | undefined;
  try {
    if (opened.stat.dev !== expected.dev || opened.stat.ino !== expected.ino) {
      return { status: 'failed' };
    }
    if (maxBytes !== undefined && opened.stat.size > maxBytes) {
      return { status: 'failed' };
    }
    const dstFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
    dstFd = openSync(destPath, dstFlags, TEMP_FILE_MODE);
    const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let total = 0n;
    while (true) {
      if (isDeadlineExceeded(options)) return { status: 'aborted' };
      const bytesRead = readSync(opened.fd, chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      total += BigInt(bytesRead);
      if (maxBytes !== undefined && total > maxBytes) {
        return { status: 'failed' };
      }
      if (isDeadlineExceeded(options)) return { status: 'aborted' };
      writeAllSync(dstFd, chunk, bytesRead);
    }
    return { status: 'ok', bytes: total };
  } catch {
    return { status: 'failed' };
  } finally {
    closeFdQuietly(dstFd);
    closeFdQuietly(opened.fd);
  }
}

function readExactHex(fd: number, offset: number, length: number): string {
  return readFdRange(fd, offset, length).toString('hex');
}

function captureFileVersion(filePath: string, headBytes: number, tailBytes: number): FileVersionSnapshot | null {
  const opened = openRegularFileNoFollowSync(filePath);
  if (opened === null) return null;
  try {
    const st = opened.stat;
    const sizeNum = Number(st.size);
    const headLen = Math.min(sizeNum, headBytes);
    const headHex = readExactHex(opened.fd, 0, headLen);
    let tailHex = '';
    if (tailBytes > 0 && sizeNum > 0) {
      const tailLen = Math.min(sizeNum, tailBytes);
      tailHex = readExactHex(opened.fd, Math.max(0, sizeNum - tailLen), tailLen);
    }
    return {
      dev: st.dev,
      ino: st.ino,
      size: st.size,
      mtimeNs: st.mtimeNs,
      ctimeNs: st.ctimeNs,
      headHex,
      tailHex,
    };
  } catch {
    return null;
  } finally {
    closeFdQuietly(opened.fd);
  }
}

function captureWalPairSnapshot(dbPath: string, walPath: string): WalPairSnapshot {
  return {
    db: captureFileVersion(dbPath, SQLITE_HEADER_BYTES, 0),
    wal: captureFileVersion(walPath, WAL_HEADER_BYTES, WAL_TAIL_BYTES),
  };
}

function isFileVersionEqual(a: FileVersionSnapshot | null, b: FileVersionSnapshot | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.headHex === b.headHex &&
    a.tailHex === b.tailHex
  );
}

function isWalPairSnapshotEqual(a: WalPairSnapshot, b: WalPairSnapshot): boolean {
  return isFileVersionEqual(a.db, b.db) && isFileVersionEqual(a.wal, b.wal);
}

function isRegularNonSymlinkFile(filePath: string): boolean {
  let st: ReturnType<typeof lstatIfPresentSync>;
  try {
    st = lstatIfPresentSync(filePath);
  } catch {
    return false;
  }
  return st !== null && !st.isSymbolicLink() && st.isFile();
}

function hasUnsafeSqliteSidecar(dbPath: string): boolean {
  for (const suffix of ['-wal', '-shm']) {
    let st: ReturnType<typeof lstatIfPresentSync>;
    try {
      st = lstatIfPresentSync(`${dbPath}${suffix}`);
    } catch {
      return true;
    }
    if (st !== null && (st.isSymbolicLink() || !st.isFile())) {
      return true;
    }
  }
  return false;
}

export function isSafeSqlitePath(dbPath: string): boolean {
  return isRegularNonSymlinkFile(dbPath) && !hasUnsafeSqliteSidecar(dbPath);
}

export function readSqliteVersionTag(dbPath: string): string {
  if (!isSafeSqlitePath(dbPath)) return '';
  const walActive = hasActiveWalFile(dbPath);
  const pair = captureWalPairSnapshot(dbPath, `${dbPath}-wal`);
  if (pair.db === null || (walActive && pair.wal === null)) return '';
  const fmt = (snap: FileVersionSnapshot | null): string =>
    snap === null
      ? 'none'
      : `${snap.dev}:${snap.ino}:${snap.size}:${snap.mtimeNs}:${snap.ctimeNs}:${snap.headHex}:${snap.tailHex}`;
  return createHash('sha256')
    .update(`${fmt(pair.db)}|${fmt(pair.wal)}`)
    .digest('hex')
    .slice(0, 24);
}

function openImmutableDb(dbPath: string): DatabaseSync | null {
  const sqlite = getSqliteModule();
  if (sqlite === null) return null;
  const uri = `${pathToFileURL(dbPath).href}?immutable=1`;
  let db: DatabaseSync | null = null;
  try {
    db = new sqlite.DatabaseSync(uri, { readOnly: true, timeout: SQLITE_TIMEOUT_MS });
    db.prepare('PRAGMA schema_version').get();
    return db;
  } catch {
    closeDbQuietly(db);
    return null;
  }
}

function hasActiveWalFile(dbPath: string): boolean {
  try {
    const walStat = lstatIfPresentSync(`${dbPath}-wal`);
    return walStat !== null && !walStat.isSymbolicLink() && walStat.isFile() && walStat.size > 0;
  } catch {
    return false;
  }
}

function isDeadlineExceeded(options?: ReadonlyDbOptions): boolean {
  if (options?.deadlineMs === undefined) return false;
  const now = options.nowMs ?? Date.now;
  return now() >= options.deadlineMs;
}

function removeTempDirQuietly(tmpDir: string): void {
  if (tmpDir.length === 0) return;
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // Ignore temp cleanup errors.
  }
}

function resolveSnapshotLimits(options?: ReadonlyDbOptions): {
  readonly maxAttempts: number;
  readonly maxCopyBytes: bigint;
} {
  return {
    maxAttempts: Math.max(1, options?.maxAttempts ?? WAL_COPY_MAX_ATTEMPTS),
    maxCopyBytes: BigInt(options?.maxCopyBytes ?? DEFAULT_MAX_COPY_BYTES),
  };
}

function withTempSnapshotDir<T>(fn: (tmpDbPath: string) => T): T {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), READONLY_DB_TEMP_PREFIX));
  try {
    return fn(path.join(tmpDir, 'snapshot.db'));
  } finally {
    removeTempDirQuietly(tmpDir);
  }
}

function readViaTempWalSnapshot<T>(
  dbPath: string,
  reader: (db: DatabaseSync) => T,
  options?: ReadonlyDbOptions,
): { status: 'ok'; value: T } | { status: 'no-wal' } | { status: 'aborted' } | { status: 'failed' } {
  const sqlite = getSqliteModule();
  if (sqlite === null) return { status: 'failed' };
  const walPath = `${dbPath}-wal`;
  const { maxAttempts, maxCopyBytes } = resolveSnapshotLimits(options);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (isDeadlineExceeded(options)) return { status: 'aborted' };
    if (!isSafeSqlitePath(dbPath)) return { status: 'failed' };
    const before = captureWalPairSnapshot(dbPath, walPath);
    if (before.db === null) return { status: 'failed' };
    if (before.wal === null) {
      return !isSafeSqlitePath(dbPath) || hasActiveWalFile(dbPath) ? { status: 'failed' } : { status: 'no-wal' };
    }
    if (before.wal.size === 0n) {
      return { status: 'no-wal' };
    }
    if (before.db.size + before.wal.size > maxCopyBytes) {
      return { status: 'failed' };
    }
    if (isDeadlineExceeded(options)) return { status: 'aborted' };

    try {
      const outcome = withTempSnapshotDir<
        { status: 'ok'; value: T } | { status: 'retry' } | { status: 'aborted' } | { status: 'failed' }
      >((tmpDbPath) => {
        let db: DatabaseSync | null = null;
        try {
          const copiedDb = copyRegularFileNoFollowSync(dbPath, tmpDbPath, before.db!, maxCopyBytes, options);
          if (copiedDb.status === 'aborted') return { status: 'aborted' };
          if (copiedDb.status === 'failed') return { status: 'retry' };
          options?.onAfterMainCopy?.(attempt);
          if (isDeadlineExceeded(options)) return { status: 'aborted' };
          const copiedWal = copyRegularFileNoFollowSync(
            walPath,
            `${tmpDbPath}-wal`,
            before.wal!,
            maxCopyBytes - copiedDb.bytes,
            options,
          );
          if (copiedWal.status === 'aborted') return { status: 'aborted' };
          if (copiedWal.status === 'failed') return { status: 'retry' };

          const after = captureWalPairSnapshot(dbPath, walPath);
          if (
            !isWalPairSnapshotEqual(before, after) ||
            copiedDb.bytes !== before.db!.size ||
            copiedWal.bytes !== before.wal!.size
          ) {
            return { status: 'retry' };
          }
          if (isDeadlineExceeded(options)) return { status: 'aborted' };
          if (!isSafeSqlitePath(dbPath)) return { status: 'failed' };

          db = new sqlite.DatabaseSync(tmpDbPath, { readOnly: true, timeout: SQLITE_TIMEOUT_MS });
          db.prepare('PRAGMA schema_version').get();
          return { status: 'ok', value: reader(db) };
        } finally {
          closeDbQuietly(db);
        }
      });
      if (outcome.status !== 'retry') return outcome;
    } catch {
      // Retry if the live writer checkpointed or rotated WAL mid-copy.
    }
  }
  return { status: 'failed' };
}

function readViaTempImmutableSnapshot<T>(
  dbPath: string,
  reader: (db: DatabaseSync) => T,
  options?: ReadonlyDbOptions,
): T | null {
  const { maxAttempts, maxCopyBytes } = resolveSnapshotLimits(options);

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (isDeadlineExceeded(options) || !isSafeSqlitePath(dbPath)) return null;
    const before = captureFileVersion(dbPath, SQLITE_HEADER_BYTES, 0);
    if (before === null || before.size > maxCopyBytes) return null;
    if (attempt === 0) options?.onBeforeImmutableCopy?.();
    if (isDeadlineExceeded(options)) return null;

    try {
      const outcome = withTempSnapshotDir<{ status: 'ok'; value: T } | { status: 'retry' } | { status: 'failed' }>(
        (tmpDbPath) => {
          let db: DatabaseSync | null = null;
          try {
            const copiedDb = copyRegularFileNoFollowSync(dbPath, tmpDbPath, before, maxCopyBytes, options);
            if (copiedDb.status === 'aborted') return { status: 'failed' };
            if (copiedDb.status === 'failed') {
              return isSafeSqlitePath(dbPath) ? { status: 'retry' } : { status: 'failed' };
            }
            const after = captureFileVersion(dbPath, SQLITE_HEADER_BYTES, 0);
            if (!isFileVersionEqual(before, after) || copiedDb.bytes !== before.size) {
              return { status: 'retry' };
            }
            if (isDeadlineExceeded(options) || !isSafeSqlitePath(dbPath)) return { status: 'failed' };

            db = openImmutableDb(tmpDbPath);
            if (db === null) return { status: 'failed' };
            return { status: 'ok', value: reader(db) };
          } finally {
            closeDbQuietly(db);
          }
        },
      );
      if (outcome.status === 'ok') return outcome.value;
      if (outcome.status === 'failed') return null;
    } catch {
      return null;
    }
  }
  return null;
}

export function withReadonlyDb<T>(
  dbPath: string,
  reader: (db: DatabaseSync) => T,
  options?: ReadonlyDbOptions,
): T | null {
  if (isDeadlineExceeded(options)) return null;
  if (!isSafeSqlitePath(dbPath)) return null;
  if (hasActiveWalFile(dbPath)) {
    const snap = readViaTempWalSnapshot(dbPath, reader, options);
    if (snap.status === 'ok') {
      return snap.value;
    }
    if (snap.status === 'aborted') {
      return null;
    }
    if (
      snap.status === 'failed' &&
      (isDeadlineExceeded(options) || !isSafeSqlitePath(dbPath) || hasActiveWalFile(dbPath))
    ) {
      return null;
    }
  }
  return readViaTempImmutableSnapshot(dbPath, reader, options);
}
