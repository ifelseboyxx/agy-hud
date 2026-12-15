import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { DEFAULT_HUD_CONFIG } from '../../core/hud-config.ts';
import { stripAnsi } from '../../render/ansi.ts';
import { buildUsageLine } from '../../render/modules.ts';
import { formatContextCapacity } from '../../render/telemetry-format.ts';
import type { StatusLineData } from '../../types.ts';
import { loadSessionTelemetry, loadSessionTelemetryFromRoot } from '../telemetry.ts';
import { encodeFieldBytes, encodeFieldVarint } from './proto-wire-test-helpers.ts';

function buildMinimalGenBlob(ctxUsed: number, ctxMax: number): Uint8Array {
  const usage = [...encodeFieldVarint(2, 1000), ...encodeFieldVarint(3, 100), ...encodeFieldVarint(5, 4000)];
  const chatStart = encodeFieldBytes(10, [...encodeFieldVarint(1, ctxUsed), ...encodeFieldVarint(4, ctxMax)]);
  const chatModel = [...encodeFieldBytes(4, usage), ...encodeFieldBytes(9, chatStart)];
  return new Uint8Array(encodeFieldBytes(1, chatModel));
}

void describe('transient SQLite failure budget stability', () => {
  let tmpRoot = '';
  let cliHome = '';

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'agy-hud-flicker-'));
    cliHome = path.join(tmpRoot, '.gemini', 'antigravity-cli');
    mkdirSync(path.join(cliHome, 'conversations'), { recursive: true });
    mkdirSync(path.join(cliHome, 'cache'), { recursive: true });
  });

  afterEach(() => {
    if (tmpRoot.length > 0) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  void it('preserves last known cached Context Budget when a regular DB becomes transiently unreadable', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;

    const convId = 'transient-unreadable-1';
    const dbPath = path.join(cliHome, 'conversations', `${convId}.db`);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, buildMinimalGenBlob(200_000, 512_000));
    } finally {
      db.close();
    }

    const stdinData: StatusLineData = {
      conversation_id: convId,
      context_window: { used_percentage: 19.1, context_window_size: 1_048_576 },
      terminal_width: 130,
    };
    const warm = loadSessionTelemetry(cliHome, stdinData);
    assert.equal(warm.genCount, 1);
    assert.equal(warm.ctxMax, 512_000);

    chmodSync(dbPath, 0o000);
    try {
      const duringTransientError = loadSessionTelemetry(cliHome, stdinData);
      assert.equal(duringTransientError.genCount, 1);
      assert.equal(duringTransientError.ctxMax, 512_000);
      assert.equal(stripAnsi(formatContextCapacity(stdinData.context_window, duringTransientError)), '(200k/512k)');
    } finally {
      chmodSync(dbPath, 0o644);
    }
  });

  void it('preserves cached Context Budget when tryConsumeDbOpen refuses a cold reopen after DB updates', () => {
    const convId = 'db-open-budget-1';
    const dbPath = path.join(cliHome, 'conversations', `${convId}.db`);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, buildMinimalGenBlob(180_000, 512_000));
    } finally {
      db.close();
    }

    const stdinData: StatusLineData = {
      conversation_id: convId,
      context_window: { used_percentage: 20, context_window_size: 1_048_576 },
    };
    assert.equal(loadSessionTelemetry(cliHome, stdinData).ctxMax, 512_000);

    const db2 = new DatabaseSync(dbPath);
    try {
      db2.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, buildMinimalGenBlob(220_000, 512_000));
    } finally {
      db2.close();
    }

    const throttled = loadSessionTelemetryFromRoot(cliHome, cliHome, convId, stdinData, undefined, {
      tryConsumeDbOpen: () => false,
    });
    assert.equal(throttled.genCount, 1);
    assert.equal(throttled.ctxMax, 512_000);
    assert.equal(stripAnsi(formatContextCapacity(stdinData.context_window, throttled)), '(180k/512k)');
  });

  void it('treats stale-tagged cache as fallback-only without short-circuiting a fresh DB read', () => {
    const convId = 'stale-tag-fallback-1';
    const dbPath = path.join(cliHome, 'conversations', `${convId}.db`);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, buildMinimalGenBlob(300_000, 512_000));
    } finally {
      db.close();
    }

    const cachePath = path.join(cliHome, 'cache', `agy_hud_telemetry_${convId}.json`);
    writeFileSync(
      cachePath,
      JSON.stringify({
        v: 4,
        versionTag: 'stale:000000000000000000000000',
        rows: {
          '0': { in: 1000, out: 100, cw: 0, cr: 4000, ttft: 1, stream: 1, ctxUsed: 180_000, ctxMax: 512_000 },
        },
        tail: null,
        ckpt: null,
        stepTiming: null,
        tailStepPhase: null,
      }),
      { mode: 0o600 },
    );

    const throttled = loadSessionTelemetryFromRoot(cliHome, cliHome, convId, { conversation_id: convId }, undefined, {
      tryConsumeDbOpen: () => false,
    });
    assert.equal(throttled.ctxUsed, 180_000);
    assert.equal(throttled.ctxMax, 512_000);

    const refreshed = loadSessionTelemetry(cliHome, { conversation_id: convId });
    assert.equal(refreshed.ctxUsed, 300_000);
    assert.equal(refreshed.ctxMax, 512_000);
  });

  function seedConcurrentEmptyReset(convId: string, stdinData: StatusLineData): string {
    const dbPath = path.join(cliHome, 'conversations', `${convId}.db`);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, buildMinimalGenBlob(200_000, 512_000));
    } finally {
      db.close();
    }

    const warmData: StatusLineData = {
      ...stdinData,
      context_window: {
        ...stdinData.context_window,
        used_percentage: 39,
      },
    };
    const warm = loadSessionTelemetry(cliHome, warmData);
    assert.equal(warm.genCount, 1);
    assert.equal(warm.ctxMax, 512_000);

    const resetDb = new DatabaseSync(dbPath);
    try {
      resetDb.exec('DELETE FROM gen_metadata');
    } finally {
      resetDb.close();
    }

    let bumped = false;
    const afterEmptyRead = loadSessionTelemetryFromRoot(cliHome, cliHome, convId, stdinData, undefined, {
      onBeforePostTagCheck: () => {
        if (!bumped) {
          bumped = true;
          const writer = new DatabaseSync(dbPath);
          try {
            writer.exec('CREATE TABLE concurrent_bump (id INTEGER PRIMARY KEY)');
          } finally {
            writer.close();
          }
        }
      },
    });
    assert.equal(bumped, true);
    assert.equal(afterEmptyRead.genCount, 0);

    const cachePath = path.join(cliHome, 'cache', `agy_hud_telemetry_${convId}.json`);
    const cachedJson = JSON.parse(readFileSync(cachePath, 'utf8')) as {
      versionTag: string;
      rows: Record<string, unknown>;
    };
    assert.equal(cachedJson.versionTag.startsWith('stale:'), true);
    assert.equal(Object.keys(cachedJson.rows).length, 0);
    return dbPath;
  }

  void it('does not resurrect deleted rows under tryConsumeDbOpen throttle after a concurrent empty DB reset', () => {
    const convId = 'stale-empty-reset-throttle';
    const stdinData: StatusLineData = {
      conversation_id: convId,
      context_window: { used_percentage: 5, context_window_size: 1_048_576 },
    };
    seedConcurrentEmptyReset(convId, stdinData);

    const throttled = loadSessionTelemetryFromRoot(cliHome, cliHome, convId, stdinData, undefined, {
      tryConsumeDbOpen: () => false,
    });
    assert.equal(throttled.genCount, 0);
    assert.equal(throttled.ctxUsed, null);
    assert.equal(throttled.ctxMax, null);
    assert.equal(throttled.ctxPctFallback, 5);
  });

  void it('does not resurrect deleted rows during transient unreadable DB after a concurrent empty DB reset', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const convId = 'stale-empty-reset-unreadable';
    const stdinData: StatusLineData = {
      conversation_id: convId,
      context_window: { used_percentage: 5, context_window_size: 1_048_576 },
    };
    const dbPath = seedConcurrentEmptyReset(convId, stdinData);

    chmodSync(dbPath, 0o000);
    try {
      const duringUnreadable = loadSessionTelemetry(cliHome, stdinData);
      assert.equal(duringUnreadable.genCount, 0);
      assert.equal(duringUnreadable.ctxUsed, null);
      assert.equal(duringUnreadable.ctxMax, null);
      assert.equal(duringUnreadable.ctxPctFallback, 5);
    } finally {
      chmodSync(dbPath, 0o644);
    }
  });

  void it('persists a stale fallback cache on cold read when postTag transiently returns empty on a regular DB', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const convId = 'cold-posttag-empty-1';
    const dbPath = path.join(cliHome, 'conversations', `${convId}.db`);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, buildMinimalGenBlob(210_000, 512_000));
    } finally {
      db.close();
    }

    const stdinData: StatusLineData = {
      conversation_id: convId,
      context_window: { used_percentage: 20, context_window_size: 1_048_576 },
    };

    let hidDb = false;
    const cold = loadSessionTelemetryFromRoot(cliHome, cliHome, convId, stdinData, undefined, {
      onBeforePostTagCheck: () => {
        if (!hidDb) {
          hidDb = true;
          chmodSync(dbPath, 0o000);
        }
      },
    });
    try {
      assert.equal(hidDb, true);
      assert.equal(cold.genCount, 1);
      assert.equal(cold.ctxMax, 512_000);

      const cachePath = path.join(cliHome, 'cache', `agy_hud_telemetry_${convId}.json`);
      const cachedJson = JSON.parse(readFileSync(cachePath, 'utf8')) as { v?: number; versionTag?: string };
      assert.equal(cachedJson.v, 5);
      assert.equal(cachedJson.versionTag?.startsWith('stale:'), true);

      // Next frame while DB is still unreadable must reuse the seeded stale fallback instead of flashing 1M.
      const nextFrame = loadSessionTelemetry(cliHome, stdinData);
      assert.equal(nextFrame.genCount, 1);
      assert.equal(nextFrame.ctxMax, 512_000);
      assert.equal(stripAnsi(formatContextCapacity(stdinData.context_window, nextFrame)), '(210k/512k)');
    } finally {
      chmodSync(dbPath, 0o644);
    }
  });

  function seedSingleRowDb(convId: string, ctxUsed: number, ctxMax: number): string {
    const dbPath = path.join(cliHome, 'conversations', `${convId}.db`);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, buildMinimalGenBlob(ctxUsed, ctxMax));
    } finally {
      db.close();
    }
    return dbPath;
  }

  void it('suppresses misleading 1M context bar and capacity when a cold uncached DB open is throttled', () => {
    seedSingleRowDb('cold-throttle-baseline', 220_000, 512_000);
    const convId = 'cold-uncached-throttle';
    seedSingleRowDb(convId, 220_000, 512_000);
    const stdinData: StatusLineData = {
      conversation_id: convId,
      context_window: { used_percentage: 21, context_window_size: 1_048_576 },
      terminal_width: 130,
    };

    // Positive control: sibling readable DB loads 512k cleanly without degradation.
    const baseline = loadSessionTelemetry(cliHome, { ...stdinData, conversation_id: 'cold-throttle-baseline' });
    assert.equal(baseline.genCount, 1);
    assert.equal(baseline.ctxMax, 512_000);
    assert.equal(baseline.ctxBudgetDegraded, undefined);

    const throttled = loadSessionTelemetryFromRoot(cliHome, cliHome, convId, stdinData, undefined, {
      tryConsumeDbOpen: () => false,
    });
    assert.equal(throttled.genCount, 0);
    assert.equal(throttled.ctxMax, null);
    assert.equal(throttled.ctxBudgetDegraded, true);
    assert.equal(formatContextCapacity(stdinData.context_window, throttled), '');
    assert.equal(buildUsageLine(stdinData, DEFAULT_HUD_CONFIG, throttled), '');
  });

  void it('suppresses misleading 1M context bar and capacity when a cold uncached DB is transiently unreadable', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    seedSingleRowDb('cold-unreadable-baseline', 220_000, 512_000);
    const convId = 'cold-uncached-unreadable';
    const dbPath = seedSingleRowDb(convId, 220_000, 512_000);
    const stdinData: StatusLineData = {
      conversation_id: convId,
      context_window: { used_percentage: 21, context_window_size: 1_048_576 },
      terminal_width: 130,
    };

    const baseline = loadSessionTelemetry(cliHome, { ...stdinData, conversation_id: 'cold-unreadable-baseline' });
    assert.equal(baseline.ctxMax, 512_000);

    chmodSync(dbPath, 0o000);
    try {
      const unreadable = loadSessionTelemetry(cliHome, stdinData);
      assert.equal(unreadable.genCount, 0);
      assert.equal(unreadable.ctxMax, null);
      assert.equal(unreadable.ctxBudgetDegraded, true);
      assert.equal(formatContextCapacity(stdinData.context_window, unreadable), '');
      assert.equal(buildUsageLine(stdinData, DEFAULT_HUD_CONFIG, unreadable), '');
    } finally {
      chmodSync(dbPath, 0o644);
    }
  });

  void it('degrades cold telemetry reads that exceed maxCopyBytes instead of flashing 1M', () => {
    seedSingleRowDb('bounded-copy-baseline', 180_000, 512_000);
    const convId = 'bounded-tel-copy-cold';
    seedSingleRowDb(convId, 180_000, 512_000);
    const stdinData: StatusLineData = {
      conversation_id: convId,
      context_window: { used_percentage: 20, context_window_size: 1_048_576 },
      terminal_width: 130,
    };

    const baseline = loadSessionTelemetry(cliHome, { ...stdinData, conversation_id: 'bounded-copy-baseline' });
    assert.equal(baseline.genCount, 1);
    assert.equal(baseline.ctxMax, 512_000);

    const coldBlocked = loadSessionTelemetryFromRoot(cliHome, cliHome, convId, stdinData, undefined, {
      maxCopyBytes: 1,
    });
    assert.equal(coldBlocked.genCount, 0);
    assert.equal(coldBlocked.ctxMax, null);
    assert.equal(coldBlocked.ctxBudgetDegraded, true);
    assert.equal(buildUsageLine(stdinData, DEFAULT_HUD_CONFIG, coldBlocked), '');
  });

  void it('preserves warm cached Context Budget when a refresh exceeds deadlineMs', () => {
    const convId = 'bounded-tel-deadline-warm';
    const dbPath = seedSingleRowDb(convId, 180_000, 512_000);
    const stdinData: StatusLineData = {
      conversation_id: convId,
      context_window: { used_percentage: 20, context_window_size: 1_048_576 },
    };

    const warm = loadSessionTelemetry(cliHome, stdinData);
    assert.equal(warm.genCount, 1);
    assert.equal(warm.ctxMax, 512_000);

    const db2 = new DatabaseSync(dbPath);
    try {
      db2.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, buildMinimalGenBlob(220_000, 512_000));
    } finally {
      db2.close();
    }
    const warmExpired = loadSessionTelemetryFromRoot(cliHome, cliHome, convId, stdinData, undefined, {
      deadlineMs: Date.now() - 1,
    });
    assert.equal(warmExpired.genCount, 1);
    assert.equal(warmExpired.ctxUsed, 180_000);
    assert.equal(warmExpired.ctxMax, 512_000);
  });

  void it('rejects telemetry cache rows with non-string modelKey without crashing and falls back to DB read', () => {
    const convId = 'corrupt-modelkey-cache-1';
    seedSingleRowDb(convId, 200_000, 512_000);
    const stdinData: StatusLineData = {
      conversation_id: convId,
      context_window: { used_percentage: 39.0, context_window_size: 1_048_576 },
    };

    const baseline = loadSessionTelemetry(cliHome, stdinData);
    assert.equal(baseline.ctxMax, 512_000);

    const cachePath = path.join(cliHome, 'cache', `agy_hud_telemetry_${convId}.json`);
    const cached = JSON.parse(readFileSync(cachePath, 'utf8')) as {
      v: number;
      versionTag: string;
      rows: Record<string, Record<string, unknown>>;
    };
    cached.rows['0'] = {
      ...cached.rows['0'],
      modelKey: 1525,
      ctxMax: 0,
    };
    cached.rows['1'] = {
      ...cached.rows['0'],
      modelKey: 1525,
      ctxMax: 512_000,
    };
    writeFileSync(cachePath, JSON.stringify(cached), { mode: 0o600 });

    const recovered = loadSessionTelemetry(cliHome, stdinData);
    assert.equal(recovered.genCount, 1);
    assert.equal(recovered.ctxMax, 512_000);
  });
});
