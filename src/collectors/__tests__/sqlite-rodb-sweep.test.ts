import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  READONLY_DB_TEMP_PREFIX,
  RODB_SWEEP_CACHE_FILE,
  SNAPSHOT_TEMP_FILE_RE,
  TRANSIENT_HUD_CACHE_RE,
} from '../../core/cache-registry.ts';
import { POSIX_MODE_MASK, PRIVATE_FILE_MODE } from '../../core/fs-utils.ts';
import {
  RODB_ORPHAN_GRACE_MS,
  RODB_SWEEP_INTERVAL_MS,
  sweepOrphanedReadonlyDbDirs,
  sweepOrphanedReadonlyDbDirsIfDue,
} from '../snapshot-cache-sweep.ts';

function createDirWithMtime(parent: string, name: string, mtimeMs: number, withSnapshotFile = true): string {
  const dirPath = path.join(parent, name);
  mkdirSync(dirPath, { recursive: true });
  if (withSnapshotFile) {
    writeFileSync(path.join(dirPath, 'snapshot.db'), 'stub', 'utf8');
  }
  const stamp = new Date(mtimeMs);
  utimesSync(dirPath, stamp, stamp);
  return dirPath;
}

void describe('bounded orphan sweep for agy-hud-rodb-* temp directories', () => {
  const baseNow = 1_800_000_000_000;
  const expiredMtime = baseNow - RODB_ORPHAN_GRACE_MS - 60_000;
  const freshMtime = baseNow - RODB_ORPHAN_GRACE_MS + 60_000;
  let root = '';
  let fakeTmp = '';
  let cliHome = '';

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'agy-hud-sweep-unit-'));
    fakeTmp = path.join(root, 'tmp');
    cliHome = path.join(root, '.gemini', 'antigravity-cli');
    mkdirSync(fakeTmp, { recursive: true });
    mkdirSync(path.join(cliHome, 'cache'), { recursive: true });
  });

  afterEach(() => {
    if (root.length > 0) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it('removes orphaned agy-hud-rodb-* directories older than graceMs while preserving fresh ones', () => {
    const staleDir = createDirWithMtime(fakeTmp, `${READONLY_DB_TEMP_PREFIX}stale1`, expiredMtime);
    const activeDir = createDirWithMtime(fakeTmp, `${READONLY_DB_TEMP_PREFIX}fresh1`, freshMtime);

    const removed = sweepOrphanedReadonlyDbDirs({ tempDir: fakeTmp, nowMs: () => baseNow });

    assert.equal(removed, 1);
    assert.equal(existsSync(staleDir), false);
    assert.equal(existsSync(activeDir), true);
  });

  void it('skips symlinked agy-hud-rodb-* entries without deleting the symlink or its target', () => {
    const validStale = createDirWithMtime(fakeTmp, `${READONLY_DB_TEMP_PREFIX}real01`, expiredMtime);
    const targetDir = createDirWithMtime(root, 'outside-victim', expiredMtime);
    const linkPath = path.join(fakeTmp, `${READONLY_DB_TEMP_PREFIX}link01`);
    symlinkSync(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

    const removed = sweepOrphanedReadonlyDbDirs({ tempDir: fakeTmp, nowMs: () => baseNow });

    assert.equal(removed, 1, 'baseline real expired orphan must be swept');
    assert.equal(existsSync(validStale), false);
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true, 'symlink entry must remain untouched');
    assert.equal(existsSync(path.join(targetDir, 'snapshot.db')), true, 'symlink target must remain intact');
  });

  void it('skips regular files, bare prefix directories, and non-matching directory names', () => {
    const validStale = createDirWithMtime(fakeTmp, `${READONLY_DB_TEMP_PREFIX}ok0001`, expiredMtime);
    const barePrefix = createDirWithMtime(fakeTmp, READONLY_DB_TEMP_PREFIX, expiredMtime);
    const unrelatedDir = createDirWithMtime(fakeTmp, `other-${READONLY_DB_TEMP_PREFIX}x`, expiredMtime);
    const regularFile = path.join(fakeTmp, `${READONLY_DB_TEMP_PREFIX}file01`);
    writeFileSync(regularFile, 'keep', 'utf8');
    utimesSync(regularFile, new Date(expiredMtime), new Date(expiredMtime));

    const removed = sweepOrphanedReadonlyDbDirs({ tempDir: fakeTmp, nowMs: () => baseNow });

    assert.equal(removed, 1, 'only exact non-empty prefixed directory should be removed');
    assert.equal(existsSync(validStale), false);
    assert.equal(existsSync(barePrefix), true);
    assert.equal(existsSync(unrelatedDir), true);
    assert.equal(existsSync(regularFile), true);
  });

  void it('skips directories whose POSIX uid does not match expectedUid', (t) => {
    if (process.platform === 'win32' || typeof process.getuid !== 'function') {
      t.skip('POSIX uid ownership check applies only on non-Windows hosts');
      return;
    }
    const ownUid = process.getuid();
    const controlDir = createDirWithMtime(fakeTmp, `${READONLY_DB_TEMP_PREFIX}uidok1`, expiredMtime);
    assert.equal(
      sweepOrphanedReadonlyDbDirs({ tempDir: fakeTmp, nowMs: () => baseNow, expectedUid: ownUid }),
      1,
      'baseline orphan matching current uid must be removed',
    );
    assert.equal(existsSync(controlDir), false);

    const foreignDir = createDirWithMtime(fakeTmp, `${READONLY_DB_TEMP_PREFIX}uidno1`, expiredMtime);
    assert.equal(
      sweepOrphanedReadonlyDbDirs({ tempDir: fakeTmp, nowMs: () => baseNow, expectedUid: ownUid + 1 }),
      0,
      'orphan with mismatched uid must be skipped',
    );
    assert.equal(existsSync(foreignDir), true);
  });

  void it('caps deletions per sweep at maxRemovals', () => {
    for (let i = 0; i < 4; i += 1) {
      createDirWithMtime(fakeTmp, `${READONLY_DB_TEMP_PREFIX}cap00${i}`, expiredMtime);
    }

    const removed = sweepOrphanedReadonlyDbDirs({ tempDir: fakeTmp, nowMs: () => baseNow, maxRemovals: 2 });
    assert.equal(removed, 2);

    const secondPass = sweepOrphanedReadonlyDbDirs({ tempDir: fakeTmp, nowMs: () => baseNow, maxRemovals: 2 });
    assert.equal(secondPass, 2);
  });

  void it('caps directory reads at maxEntries', () => {
    for (let i = 0; i < 6; i += 1) {
      createDirWithMtime(fakeTmp, `${READONLY_DB_TEMP_PREFIX}ent00${i}`, expiredMtime);
    }

    const removed = sweepOrphanedReadonlyDbDirs({
      tempDir: fakeTmp,
      nowMs: () => baseNow,
      maxEntries: 2,
      maxRemovals: 10,
    });
    assert.equal(removed, 2);
  });

  void it('stops removing entries once deadlineMs expires mid-sweep', () => {
    for (let i = 0; i < 4; i += 1) {
      createDirWithMtime(fakeTmp, `${READONLY_DB_TEMP_PREFIX}time0${i}`, expiredMtime);
    }

    let calls = 0;
    const removed = sweepOrphanedReadonlyDbDirs({
      tempDir: fakeTmp,
      deadlineMs: baseNow + 10,
      maxWallMs: 50,
      nowMs: () => {
        calls += 1;
        // Call 1: startedAt; Call 2: before first rmSync (allowed); Call 3+: expired.
        return calls <= 2 ? baseNow : baseNow + 10;
      },
    });
    assert.equal(removed, 1);
  });

  void it('seeds throttle stamp on first call and sweeps only after intervalMs elapses', () => {
    const staleDir = createDirWithMtime(fakeTmp, `${READONLY_DB_TEMP_PREFIX}throt1`, expiredMtime);
    const stampPath = path.join(cliHome, 'cache', RODB_SWEEP_CACHE_FILE);

    assert.equal(
      sweepOrphanedReadonlyDbDirsIfDue(cliHome, { tempDir: fakeTmp, nowMs: () => baseNow }),
      0,
      'initial missing stamp should seed throttle window without scanning tempDir',
    );
    assert.equal(existsSync(stampPath), true);
    if (process.platform !== 'win32') {
      assert.equal(lstatSync(stampPath).mode & POSIX_MODE_MASK, PRIVATE_FILE_MODE);
    }
    assert.equal(existsSync(staleDir), true);

    assert.equal(
      sweepOrphanedReadonlyDbDirsIfDue(cliHome, {
        tempDir: fakeTmp,
        nowMs: () => baseNow + RODB_SWEEP_INTERVAL_MS - 1,
      }),
      0,
      'calls within intervalMs must remain throttled',
    );
    assert.equal(existsSync(staleDir), true);

    const dueAt = baseNow + RODB_SWEEP_INTERVAL_MS;
    assert.equal(sweepOrphanedReadonlyDbDirsIfDue(cliHome, { tempDir: fakeTmp, nowMs: () => dueAt }), 1);
    assert.equal(existsSync(staleDir), false);

    const laterStale = createDirWithMtime(fakeTmp, `${READONLY_DB_TEMP_PREFIX}throt2`, expiredMtime);
    assert.equal(
      sweepOrphanedReadonlyDbDirsIfDue(cliHome, { tempDir: fakeTmp, nowMs: () => dueAt + 1_000 }),
      0,
      'subsequent call inside refreshed throttle window must be skipped',
    );
    assert.equal(existsSync(laterStale), true);
  });

  void it('refuses a symlinked throttle stamp file without overwriting its target', () => {
    const validCliHome = path.join(root, 'valid-cli-home');
    mkdirSync(path.join(validCliHome, 'cache'), { recursive: true });
    const controlStale = createDirWithMtime(fakeTmp, `${READONLY_DB_TEMP_PREFIX}ctrl01`, expiredMtime);
    sweepOrphanedReadonlyDbDirsIfDue(validCliHome, { tempDir: fakeTmp, nowMs: () => baseNow });
    assert.equal(
      sweepOrphanedReadonlyDbDirsIfDue(validCliHome, {
        tempDir: fakeTmp,
        nowMs: () => baseNow + RODB_SWEEP_INTERVAL_MS,
      }),
      1,
      'baseline regular throttle stamp must permit sweep once due',
    );
    assert.equal(existsSync(controlStale), false);

    const targetFile = path.join(root, 'outside-stamp.json');
    writeFileSync(targetFile, '{"sentinel":true}', 'utf8');
    const stampPath = path.join(cliHome, 'cache', RODB_SWEEP_CACHE_FILE);
    symlinkSync(targetFile, stampPath);
    const staleDir = createDirWithMtime(fakeTmp, `${READONLY_DB_TEMP_PREFIX}symlk1`, expiredMtime);

    assert.equal(
      sweepOrphanedReadonlyDbDirsIfDue(cliHome, {
        tempDir: fakeTmp,
        nowMs: () => baseNow + RODB_SWEEP_INTERVAL_MS,
      }),
      0,
    );
    assert.equal(readFileSync(targetFile, 'utf8'), '{"sentinel":true}');
    assert.equal(existsSync(staleDir), true);
  });

  void it('skips stamp write and sweep when deadlineMs is already expired', () => {
    const staleDir = createDirWithMtime(fakeTmp, `${READONLY_DB_TEMP_PREFIX}exp001`, expiredMtime);
    const stampPath = path.join(cliHome, 'cache', RODB_SWEEP_CACHE_FILE);

    assert.equal(
      sweepOrphanedReadonlyDbDirsIfDue(cliHome, {
        tempDir: fakeTmp,
        nowMs: () => baseNow,
        deadlineMs: baseNow,
      }),
      0,
    );
    assert.equal(existsSync(stampPath), false);
    assert.equal(existsSync(staleDir), true);

    assert.equal(
      sweepOrphanedReadonlyDbDirsIfDue(cliHome, {
        tempDir: fakeTmp,
        nowMs: () => baseNow,
        deadlineMs: baseNow + 100,
      }),
      0,
    );
    assert.equal(existsSync(stampPath), true, 'baseline unexpired call must write throttle stamp');
  });

  void it('registers agy_hud_rodb_sweep.json in cache-registry cleanup patterns', () => {
    assert.equal(TRANSIENT_HUD_CACHE_RE.test(RODB_SWEEP_CACHE_FILE), true);
    assert.equal(SNAPSHOT_TEMP_FILE_RE.test(`${RODB_SWEEP_CACHE_FILE}.tmp.1234.1700000000000.0123456789abcdef`), true);
  });
});
