import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { encodeFieldBytes, encodeFieldVarint } from '../src/collectors/__tests__/proto-wire-test-helpers.ts';
import { loadSessionTelemetry } from '../src/collectors/telemetry.ts';
import { PROC_CACHE_FILE, RODB_SWEEP_CACHE_FILE } from '../src/core/cache-registry.ts';
import { runHudRender } from '../src/hud-runner.ts';
import { materializeSnapshotMarkdownIfNeeded } from '../src/hud-snapshot-publish.ts';
import { stripAnsi } from '../src/render/ansi.ts';
import type { StatusLineData } from '../src/types.ts';

function buildGenBlob(ctxUsed: number, ctxMax: number): Uint8Array {
  const usage = [...encodeFieldVarint(2, 500), ...encodeFieldVarint(3, 150), ...encodeFieldVarint(5, 1_000)];
  const ctxWin = [...encodeFieldVarint(1, ctxUsed), ...encodeFieldVarint(4, ctxMax)];
  const chatStart = encodeFieldBytes(10, ctxWin);
  const chatModel = [...encodeFieldBytes(4, usage), ...encodeFieldBytes(9, chatStart)];
  return new Uint8Array(encodeFieldBytes(1, chatModel));
}

function initDirtyRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const run = (args: readonly string[]): void => {
    const res = spawnSync('git', [...args], { cwd: repoDir, encoding: 'utf8', timeout: 5_000, env });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  };
  run(['init', '-b', 'feat/budget']);
  writeFileSync(path.join(repoDir, 'file.txt'), 'v1\n', 'utf8');
  run(['add', 'file.txt']);
  run(['commit', '-m', 'init']);
  writeFileSync(path.join(repoDir, 'file.txt'), 'v1\nv2\n', 'utf8');
}

void describe('shared global render deadline in runHudRender', () => {
  let root = '';
  let cliHome = '';
  let repoDir = '';

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'agy-hud-render-deadline-'));
    cliHome = path.join(root, '.gemini', 'antigravity-cli');
    repoDir = path.join(root, 'repo');
    mkdirSync(path.join(cliHome, 'conversations'), { recursive: true });
    mkdirSync(path.join(cliHome, 'cache'), { recursive: true });
    initDirtyRepo(repoDir);
  });

  afterEach(() => {
    if (root.length > 0) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it('degrades telemetry, git, proc, and orphan sweep cleanly when runHudRender deadlineMs is expired', () => {
    const convId = 'conv-shared-budget';
    const dbPath = path.join(cliHome, 'conversations', `${convId}.db`);
    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec('PRAGMA journal_mode = WAL; CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
      writer.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, buildGenBlob(100_000, 500_000));
    } finally {
      writer.close();
    }

    const configPath = path.join(cliHome, 'hud-config.json');
    const configRaw = '{"preset":"full"}\n';
    writeFileSync(configPath, configRaw, 'utf8');

    const data: StatusLineData = {
      conversation_id: convId,
      cwd: repoDir,
      model: { id: 'gemini-4-carbon', display_name: 'Gemini 4 Carbon' },
      context_window: { used_percentage: 20, context_window_size: 1_000_000 },
      terminal_width: 120,
    };

    // Prime warm telemetry cache (100k / 500k = 20%), then append an updated row (400k / 500k = 80%).
    const warm = loadSessionTelemetry(cliHome, data, {}, { deadlineMs: Date.now() + 5_000 });
    assert.equal(warm.ctxUsed, 100_000);
    assert.equal(warm.ctxMax, 500_000);

    const writer2 = new DatabaseSync(dbPath);
    try {
      writer2.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, buildGenBlob(400_000, 500_000));
      const updatedData: StatusLineData = {
        ...data,
        context_window: { used_percentage: 80, context_window_size: 1_000_000 },
      };
      const lines = runHudRender(cliHome, updatedData, {
        cliSettings: {},
        deadlineMs: Date.now() - 1,
      });
      const plain = lines.map(stripAnsi).join('\n');
      assert.ok(plain.includes('feat/budget'), 'must fall back to HEAD branch when expired');
      assert.ok(
        plain.includes('20%'),
        'must retain warm cached 20% telemetry instead of reading updated WAL past deadline',
      );
      assert.equal(plain.includes('80%'), false);
      assert.equal(
        readdirSync(path.join(cliHome, 'cache')).filter((n) => n.startsWith('agy_hud_git_')).length,
        0,
        'expired render must not write degraded git cache',
      );
      assert.equal(existsSync(path.join(cliHome, 'cache', PROC_CACHE_FILE)), false);
      assert.equal(existsSync(path.join(cliHome, 'cache', RODB_SWEEP_CACHE_FILE)), false);
      assert.equal(
        readFileSync(configPath, 'utf8'),
        configRaw,
        'read-only HUD hot path must never mutate hud-config.json',
      );

      // Positive control: unexpired render reads updated WAL row (80%) and seeds sweep stamp.
      const freshLines = runHudRender(cliHome, updatedData, {
        cliSettings: {},
        deadlineMs: Date.now() + 5_000,
      });
      const freshPlain = freshLines.map(stripAnsi).join('\n');
      assert.ok(freshPlain.includes('80%'), 'baseline unexpired render must refresh telemetry from WAL');
      assert.equal(existsSync(path.join(cliHome, 'cache', RODB_SWEEP_CACHE_FILE)), true);
    } finally {
      writer2.close();
    }
  });

  void it('skips orphan sweep stamp seeding in materializeSnapshotMarkdownIfNeeded when deadlineMs is expired', () => {
    const convId = 'conv-mat-deadline';
    const data: StatusLineData = {
      conversation_id: convId,
      cwd: repoDir,
      model: { id: 'gemini-4-carbon', display_name: 'Gemini 4 Carbon' },
    };
    const stampPath = path.join(cliHome, 'cache', RODB_SWEEP_CACHE_FILE);

    materializeSnapshotMarkdownIfNeeded({
      cliHome,
      convId,
      target: null,
      emittedOsc8Count: 0,
      data,
      agyPid: null,
      existingEnvelope: null,
      transcriptStat: null,
      activity: null,
      agentsSummary: null,
      deadlineMs: Date.now() - 1,
    });
    assert.equal(existsSync(stampPath), false);

    materializeSnapshotMarkdownIfNeeded({
      cliHome,
      convId,
      target: null,
      emittedOsc8Count: 0,
      data,
      agyPid: null,
      existingEnvelope: null,
      transcriptStat: null,
      activity: null,
      agentsSummary: null,
      deadlineMs: Date.now() + 5_000,
    });
    assert.equal(existsSync(stampPath), true);
  });
});
