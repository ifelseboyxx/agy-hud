import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { withReadonlyDb } from '../sqlite-readonly.ts';

function snapshotDirHashes(dirPath: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dirPath, entry.name);
    result[entry.name] = entry.isFile()
      ? `file:${createHash('sha256').update(readFileSync(full)).digest('hex')}`
      : 'other';
  }
  return result;
}

void describe('sqlite-readonly WAL snapshot hardening', () => {
  let tmpRoot = '';
  let dbDir = '';

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'agy-hud-wal-hardening-'));
    dbDir = path.join(tmpRoot, 'conversations');
    mkdirSync(dbDir, { recursive: true });
  });

  afterEach(() => {
    if (tmpRoot.length > 0) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  void it('opens temp WAL snapshot read-only while reading uncheckpointed rows', () => {
    const dbPath = path.join(dbDir, 'readonly-wal.db');
    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec('PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);');
      writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      writer.prepare('INSERT INTO items (id, label) VALUES (?, ?)').run(1, 'wal-only-row');
      assert.ok(statSync(`${dbPath}-wal`).size > 0, 'baseline fixture must have non-empty -wal');

      const before = snapshotDirHashes(dbDir);
      let writeRejected = false;
      const rows = withReadonlyDb(dbPath, (db) => {
        const fetched = db.prepare('SELECT label FROM items ORDER BY id').all() as { label: string }[];
        assert.throws(() => {
          db.exec("INSERT INTO items (id, label) VALUES (2, 'forbidden')");
        }, /readonly/i);
        writeRejected = true;
        return fetched.map((r) => r.label);
      });

      assert.deepEqual(rows, ['wal-only-row']);
      assert.equal(writeRejected, true);
      assert.deepEqual(snapshotDirHashes(dbDir), before);
    } finally {
      writer.close();
    }
  });

  void it('reads wrapped-around WAL rows read-only after RESTART checkpoint', () => {
    const dbPath = path.join(dbDir, 'restart-wal.db');
    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec('PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);');
      writer.prepare('INSERT INTO items (id, label) VALUES (?, ?)').run(1, 'before-restart');
      writer.exec('PRAGMA wal_checkpoint(RESTART);');
      writer.prepare('INSERT INTO items (id, label) VALUES (?, ?)').run(2, 'after-restart-wal');

      const before = snapshotDirHashes(dbDir);
      const rows = withReadonlyDb(dbPath, (db) => {
        assert.throws(() => {
          db.exec("INSERT INTO items (id, label) VALUES (3, 'forbidden')");
        }, /readonly/i);
        return (db.prepare('SELECT label FROM items ORDER BY id').all() as { label: string }[]).map((r) => r.label);
      });

      assert.deepEqual(rows, ['before-restart', 'after-restart-wal']);
      assert.deepEqual(snapshotDirHashes(dbDir), before);
    } finally {
      writer.close();
    }
  });

  void it('aborts WAL copy mid-loop when deadlineMs expires without retrying', () => {
    const dbPath = path.join(dbDir, 'midcopy-wal.db');
    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec('PRAGMA journal_mode = WAL; CREATE TABLE blobs (id INTEGER PRIMARY KEY, payload BLOB);');
      writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      writer.prepare('INSERT INTO blobs (id, payload) VALUES (?, ?)').run(1, Buffer.alloc(1_500_000, 0x61));
      assert.ok(statSync(`${dbPath}-wal`).size > 1_024 * 1_024, 'fixture WAL must span multiple 256 KiB copy chunks');

      const countRows = (db: { prepare: (sql: string) => { get: () => unknown } }): number =>
        (db.prepare('SELECT COUNT(*) AS cnt FROM blobs').get() as { cnt: number }).cnt;
      assert.equal(withReadonlyDb(dbPath, countRows), 1, 'baseline multi-chunk WAL snapshot must succeed');

      const attempts: number[] = [];
      let inWalPhase = false;
      let walClockCalls = 0;
      let readerCalls = 0;
      const result = withReadonlyDb(
        dbPath,
        (db) => {
          readerCalls += 1;
          return countRows(db);
        },
        {
          maxAttempts: 4,
          deadlineMs: 1_000,
          onAfterMainCopy: (attempt) => {
            attempts.push(attempt);
            inWalPhase = true;
          },
          nowMs: () => {
            if (!inWalPhase) return 500;
            walClockCalls += 1;
            return walClockCalls >= 3 ? 1_000 : 500;
          },
        },
      );

      assert.equal(result, null, 'WAL copy crossing deadlineMs mid-loop must abort');
      assert.equal(readerCalls, 0, 'aborted WAL snapshot must not invoke reader');
      assert.deepEqual(attempts, [0], 'deadline abort mid-WAL copy must not retry additional attempts');
      assert.ok(walClockCalls >= 3 && walClockCalls <= 5, `expected immediate abort, saw ${walClockCalls} calls`);
    } finally {
      writer.close();
    }
  });

  void it('aborts main DB copy mid-loop on WAL snapshot without retrying', () => {
    const dbPath = path.join(dbDir, 'midcopy-main-wal.db');
    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec('PRAGMA journal_mode = WAL; CREATE TABLE blobs (id INTEGER PRIMARY KEY, payload BLOB);');
      writer.prepare('INSERT INTO blobs (id, payload) VALUES (?, ?)').run(1, Buffer.alloc(1_500_000, 0x62));
      writer.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      writer.prepare('INSERT INTO blobs (id, payload) VALUES (?, ?)').run(2, Buffer.alloc(4_096, 0x63));
      assert.ok(statSync(dbPath).size > 1_024 * 1_024, 'fixture main DB must span multiple 256 KiB copy chunks');

      const countRows = (db: { prepare: (sql: string) => { get: () => unknown } }): number =>
        (db.prepare('SELECT COUNT(*) AS cnt FROM blobs').get() as { cnt: number }).cnt;
      assert.equal(withReadonlyDb(dbPath, countRows), 2, 'baseline multi-chunk main DB snapshot must succeed');

      let mainCopyHooks = 0;
      let clockCalls = 0;
      let readerCalls = 0;
      const result = withReadonlyDb(
        dbPath,
        (db) => {
          readerCalls += 1;
          return countRows(db);
        },
        {
          maxAttempts: 4,
          deadlineMs: 1_000,
          onAfterMainCopy: () => {
            mainCopyHooks += 1;
          },
          nowMs: () => {
            clockCalls += 1;
            return clockCalls >= 5 ? 1_000 : 500;
          },
        },
      );

      assert.equal(result, null, 'main DB copy crossing deadlineMs mid-loop must abort');
      assert.equal(mainCopyHooks, 0, 'abort during main DB copy must stop before onAfterMainCopy or retries');
      assert.equal(readerCalls, 0);
      assert.ok(clockCalls <= 6, `expected immediate abort without retries, saw ${clockCalls} calls`);
    } finally {
      writer.close();
    }
  });

  void it('aborts WAL-less immutable snapshot copy mid-loop when deadlineMs expires without retrying', () => {
    const dbPath = path.join(dbDir, 'midcopy-immutable.db');
    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec('CREATE TABLE blobs (id INTEGER PRIMARY KEY, payload BLOB);');
      writer.prepare('INSERT INTO blobs (id, payload) VALUES (?, ?)').run(1, Buffer.alloc(1_500_000, 0x64));
    } finally {
      writer.close();
    }
    assert.ok(statSync(dbPath).size > 1_024 * 1_024, 'fixture immutable DB must span multiple 256 KiB copy chunks');

    const countRows = (db: { prepare: (sql: string) => { get: () => unknown } }): number =>
      (db.prepare('SELECT COUNT(*) AS cnt FROM blobs').get() as { cnt: number }).cnt;
    assert.equal(withReadonlyDb(dbPath, countRows), 1, 'baseline multi-chunk immutable snapshot must succeed');

    let inCopyPhase = false;
    let copyClockCalls = 0;
    let readerCalls = 0;
    const result = withReadonlyDb(
      dbPath,
      (db) => {
        readerCalls += 1;
        return countRows(db);
      },
      {
        maxAttempts: 4,
        deadlineMs: 1_000,
        onBeforeImmutableCopy: () => {
          inCopyPhase = true;
        },
        nowMs: () => {
          if (!inCopyPhase) return 500;
          copyClockCalls += 1;
          return copyClockCalls >= 3 ? 1_000 : 500;
        },
      },
    );

    assert.equal(result, null, 'immutable DB copy crossing deadlineMs mid-loop must abort');
    assert.equal(readerCalls, 0);
    assert.ok(copyClockCalls >= 3 && copyClockCalls <= 5, `expected immediate abort, saw ${copyClockCalls} calls`);
  });
});
