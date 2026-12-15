import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';

import { runSnapshotCommand } from '../src/cli/snapshot.ts';
import { encodeFieldBytes, encodeFieldVarint } from '../src/collectors/__tests__/proto-wire-test-helpers.ts';
import { readSqliteVersionTag } from '../src/collectors/sqlite-readonly.ts';
import { evaluateSessionTelemetry } from '../src/collectors/telemetry-analysis.ts';
import { loadSessionTelemetryFromRoot } from '../src/collectors/telemetry.ts';
import { runHudRender } from '../src/hud-runner.ts';
import { stripAnsi } from '../src/render/ansi.ts';
import { buildContextSectionModel } from '../src/render/snapshot-presentation.ts';
import type { ActivitySnapshot } from '../src/snapshot-types.ts';
import type { StatusLineData } from '../src/types.ts';
import { createTempDirTracker } from './helpers.ts';

const tracker = createTempDirTracker();

afterEach(() => {
  tracker.cleanup();
});

interface RowSeed {
  readonly displayName: string;
  readonly modelEnum?: number;
  readonly responseModel?: string;
  readonly ctxUsed: number;
  readonly ctxMax: number;
  readonly usageIn?: number;
  readonly usageOut?: number;
  readonly usageCacheRead?: number;
}

function encodeGenMetadataBlob(row: RowSeed): Uint8Array {
  const enc = new TextEncoder();
  const usage = [
    ...encodeFieldVarint(2, row.usageIn ?? 20_000),
    ...encodeFieldVarint(3, row.usageOut ?? 400),
    ...encodeFieldVarint(5, row.usageCacheRead ?? 100_000),
  ];
  const ctxWin = [...encodeFieldVarint(1, row.ctxUsed), ...encodeFieldVarint(4, row.ctxMax)];
  const inner: number[] = [
    ...encodeFieldBytes(4, usage),
    ...encodeFieldBytes(9, encodeFieldBytes(10, ctxWin)),
    ...encodeFieldBytes(21, [...enc.encode(row.displayName)]),
  ];
  if (row.modelEnum !== undefined) {
    inner.push(...encodeFieldVarint(3, row.modelEnum));
  }
  if (row.responseModel !== undefined) {
    inner.push(...encodeFieldBytes(19, [...enc.encode(row.responseModel)]));
  }
  return new Uint8Array(encodeFieldBytes(1, inner));
}

function seedConversationFixture(
  convId: string,
  rows: readonly RowSeed[],
  cliSettings?: Record<string, unknown>,
): { readonly cliHome: string; readonly wsDir: string; readonly dbPath: string } {
  const root = tracker.makeTempDir('agy-hud-budget-harden-');
  const cliHome = path.join(root, '.gemini', 'antigravity-cli');
  const wsDir = path.join(root, 'workspace');
  const logsDir = path.join(cliHome, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(path.join(cliHome, 'conversations'), { recursive: true });
  mkdirSync(path.join(cliHome, 'cache'), { recursive: true });
  writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    `${JSON.stringify({
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      model: rows[rows.length - 1]?.displayName ?? 'Model',
      tool_calls: [{ name: 'read_file', args: { Path: path.join(wsDir, 'a.ts') } }],
    })}\n`,
    'utf8',
  );
  if (cliSettings !== undefined) {
    writeFileSync(path.join(cliHome, 'settings.json'), JSON.stringify(cliSettings), 'utf8');
  }
  const dbPath = path.join(cliHome, 'conversations', `${convId}.db`);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
    const stmt = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
    for (let i = 0; i < rows.length; i += 1) {
      stmt.run(i, encodeGenMetadataBlob(rows[i]!));
    }
  } finally {
    db.close();
  }
  return { cliHome, wsDir, dbPath };
}

function renderCompactHud(cliHome: string, data: StatusLineData, nowMs: number, agyPid: number): string {
  return runHudRender(cliHome, data, {
    nowSec: nowMs / 1000,
    agyPid,
    bypass: false,
    cliMode: '',
    branch: 'main',
    todos: null,
    hudConfig: { preset: 'compact', osc8Links: true, lines: ['identity', 'usage', 'activity'] },
    env: { TERM: 'xterm-256color' },
  })
    .map(stripAnsi)
    .join('\n');
}

void describe('context budget hardening: v4->v5 cache upgrade, fractional boundaries, and 3-surface model sanitization', () => {
  void it('re-decodes SQLite rows and upgrades v4 placeholder caches to v5 even when settledHint is true', () => {
    const convId = 'upgrade-v4-placeholder-1111';
    const { cliHome, dbPath } = seedConversationFixture(convId, [
      {
        displayName: 'MODEL_PLACEHOLDER_M999',
        modelEnum: 1999,
        responseModel: 'gemini-4-carbon-tiered-high',
        ctxUsed: 100_000,
        ctxMax: 512_000,
      },
      {
        displayName: 'MODEL_PLACEHOLDER_M999',
        modelEnum: 1999,
        responseModel: 'gemini-4-carbon-tiered-high',
        ctxUsed: 120_000,
        ctxMax: 512_000,
      },
    ]);
    const versionTag = readSqliteVersionTag(dbPath);
    assert.ok(versionTag.length > 0);
    const cachePath = path.join(cliHome, 'cache', `agy_hud_telemetry_${convId}.json`);
    writeFileSync(
      cachePath,
      JSON.stringify({
        v: 4,
        versionTag,
        settled: true,
        rows: {
          '0': {
            in: 20_000,
            out: 400,
            cw: 0,
            cr: 100_000,
            ttft: 1,
            stream: 2,
            ctxUsed: 100_000,
            ctxMax: 512_000,
            modelEnum: 1999,
            modelKey: 'MODEL_PLACEHOLDER_M999',
          },
          '1': {
            in: 20_000,
            out: 400,
            cw: 0,
            cr: 100_000,
            ttft: 1,
            stream: 2,
            ctxUsed: 120_000,
            ctxMax: 512_000,
            modelEnum: 1999,
            modelKey: 'MODEL_PLACEHOLDER_M999',
          },
        },
        tail: { breakdown: null, truncationReason: 0, planModelEnum: 0, execModelEnum: 0 },
        ckpt: null,
        stepTiming: null,
        tailStepPhase: null,
      }),
      { mode: 0o600 },
    );

    const switched = loadSessionTelemetryFromRoot(
      cliHome,
      cliHome,
      convId,
      {
        conversation_id: convId,
        model: { display_name: 'Claude Sonnet 4.6 (Thinking)' },
        context_window: { used_percentage: 60, context_window_size: 1_000_000 },
      },
      undefined,
      { settledHint: true },
    );
    assert.equal(switched.ctxMax, null);
    assert.equal(switched.ctxPctFallback, 60);

    const upgraded = JSON.parse(readFileSync(cachePath, 'utf8')) as {
      v?: number;
      settled?: boolean;
      rows?: Record<string, { modelKey?: string }>;
    };
    assert.equal(upgraded.v, 5);
    assert.equal(upgraded.settled, true);
    assert.equal(upgraded.rows?.['0']?.modelKey, 'Gemini 4 Carbon (High)');
    assert.equal(upgraded.rows?.['1']?.modelKey, 'Gemini 4 Carbon (High)');

    const sameFamily = loadSessionTelemetryFromRoot(
      cliHome,
      cliHome,
      convId,
      {
        conversation_id: convId,
        model: { display_name: 'Gemini 4 Carbon (High)' },
        context_window: { used_percentage: 23.4, context_window_size: 1_048_576 },
      },
      undefined,
      { cacheOnly: true },
    );
    assert.equal(sameFamily.ctxMax, 512_000);
  });

  void it('rejects fractional ctxMax/ctxUsed across cache validation, telemetry evaluation, and presentation', () => {
    const convId = 'fractional-boundary-1111';
    const root = tracker.makeTempDir('agy-hud-frac-cache-');
    const cliHome = path.join(root, '.gemini', 'antigravity-cli');
    mkdirSync(path.join(cliHome, 'cache'), { recursive: true });
    const cachePath = path.join(cliHome, 'cache', `agy_hud_telemetry_${convId}.json`);
    const makeCache = (ctxUsed: number, ctxMax: number): string =>
      JSON.stringify({
        v: 5,
        versionTag: 'deadbeef0123456789abcdef',
        rows: {
          '0': { in: 1_000, out: 100, cw: 0, cr: 10_000, ttft: 1, stream: 1, ctxUsed, ctxMax },
        },
        tail: { breakdown: null, truncationReason: 0, planModelEnum: 0, execModelEnum: 0 },
        ckpt: null,
        stepTiming: null,
        tailStepPhase: null,
      });

    writeFileSync(cachePath, makeCache(120_000, 512_000), { mode: 0o600 });
    const validCache = loadSessionTelemetryFromRoot(cliHome, cliHome, convId, { conversation_id: convId }, undefined, {
      cacheOnly: true,
    });
    assert.equal(validCache.ctxMax, 512_000);

    writeFileSync(cachePath, makeCache(120_000, 512_000.4), { mode: 0o600 });
    const badMaxCache = loadSessionTelemetryFromRoot(cliHome, cliHome, convId, { conversation_id: convId }, undefined, {
      cacheOnly: true,
    });
    assert.equal(badMaxCache.genCount, 0);
    assert.equal(badMaxCache.ctxMax, null);

    writeFileSync(cachePath, makeCache(120_000.5, 512_000), { mode: 0o600 });
    const badUsedCache = loadSessionTelemetryFromRoot(
      cliHome,
      cliHome,
      convId,
      { conversation_id: convId },
      undefined,
      { cacheOnly: true },
    );
    assert.equal(badUsedCache.genCount, 0);

    const directEval = evaluateSessionTelemetry({
      rows: [
        {
          in: 20_000,
          out: 400,
          cw: 0,
          cr: 100_000,
          ttft: 1,
          stream: 2,
          ctxUsed: 120_000,
          ctxMax: 512_000.4,
          modelEnum: 1427,
          modelKey: 'Gemini 4 Carbon (High)',
        },
        {
          in: 20_000,
          out: 400,
          cw: 0,
          cr: 100_000,
          ttft: 1,
          stream: 2,
          ctxUsed: 130_000,
          ctxMax: 256_000,
          modelEnum: 1528,
          modelKey: 'Gemini 4 Hydrogen (XHigh)',
        },
      ],
      tail: { breakdown: null, truncationReason: 0, planModelEnum: 1427, execModelEnum: 1528 },
      ckpt: null,
      data: {
        model: { display_name: 'Orchestrator (Carbon/Hydrogen)' },
        context_window: { used_percentage: 50, context_window_size: 1_048_576 },
      },
      cliSettings: {},
    });
    assert.equal(directEval.ctxMax, null);
    assert.equal(directEval.modelRoles?.find((r) => r.role === 'planner')?.lastCtxMax, 0);

    const presentation = buildContextSectionModel({
      genCount: 2,
      tps: null,
      ttft: null,
      cachePct: null,
      totalInputTokens: 20_000,
      totalOutputTokens: 800,
      totalCacheReadTokens: 100_000,
      ctxUsed: 120_000,
      ctxMax: 512_000,
      modelRoles: [
        { model: 'Gemini 4 Carbon (High)', role: 'planner', genCount: 1, lastCtxUsed: 120_000, lastCtxMax: 512_000.4 },
        {
          model: 'Gemini 4 Hydrogen (XHigh)',
          role: 'executor',
          genCount: 1,
          lastCtxUsed: 130_000,
          lastCtxMax: 256_000,
        },
      ],
    });
    assert.equal(presentation?.roles[0]?.ctxText, '120k');
    assert.equal(presentation?.roles[1]?.ctxText, '130k/256k');
  });

  void it('keeps settings-based Orchestrator parity across HUD, Markdown, and CLI when model.display_name has ANSI escapes', () => {
    const convId = 'parity-ansi-orch-1111';
    const { cliHome, wsDir } = seedConversationFixture(
      convId,
      [
        { displayName: 'Gemini 4 Carbon (High)', modelEnum: 1427, ctxUsed: 120_000, ctxMax: 512_000 },
        { displayName: 'Gemini 4 Hydrogen (XHigh)', modelEnum: 1528, ctxUsed: 120_000, ctxMax: 256_000 },
        { displayName: 'Gemini 4 Carbon (High)', modelEnum: 1427, ctxUsed: 120_000, ctxMax: 512_000 },
      ],
      { orchestrator: { planner: 'Gemini 4 Carbon (High)', executor: 'Gemini 4 Hydrogen (XHigh)' } },
    );
    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    const liveData: StatusLineData = {
      conversation_id: convId,
      conversation_title: 'ANSI Orchestrator',
      cwd: wsDir,
      workspace: { current_dir: wsDir, project_dir: wsDir },
      model: { display_name: '\x1b[2JOrchestrator (Carbon/Hydrogen)' },
      context_window: { used_percentage: 23.4, context_window_size: 1_048_576 },
      terminal_width: 140,
    };

    const hudJoined = renderCompactHud(cliHome, liveData, nowMs, 4301);
    const mdPath = path.join(cliHome, 'cache', `agy_hud_snapshot_${convId}.md`);
    assert.equal(existsSync(mdPath), true);
    const markdown = readFileSync(mdPath, 'utf8');
    const cliText = stripAnsi(
      runSnapshotCommand(['--session', convId, '--no-color'], {
        cliHome,
        cwd: wsDir,
        nowMs,
        isAlive: (p) => p === 4301,
      }).output,
    );
    const cliJson = JSON.parse(
      runSnapshotCommand(['--session', convId, '--json'], {
        cliHome,
        cwd: wsDir,
        nowMs,
        isAlive: (p) => p === 4301,
      }).output,
    ) as ActivitySnapshot;

    assert.ok(hudJoined.includes('47% (120k/256k)'), hudJoined);
    assert.ok(markdown.includes('Ctx 120k/256k (47%)'), markdown);
    assert.ok(cliText.includes('Ctx 120k/256k (47%)'), cliText);
    assert.equal(cliJson.telemetry.ctxMax, 256_000);
  });

  void it('keeps >512-char whitespace-padded model.display_name bounded uniformly across HUD, Markdown, and CLI', () => {
    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    const normalId = 'parity-normal-switch-1111';
    const normalFix = seedConversationFixture(normalId, [
      { displayName: 'Gemini 4 Hydrogen (High)', modelEnum: 1525, ctxUsed: 120_000, ctxMax: 512_000 },
    ]);
    const normalHud = renderCompactHud(
      normalFix.cliHome,
      {
        conversation_id: normalId,
        conversation_title: 'Normal Switch',
        cwd: normalFix.wsDir,
        workspace: { current_dir: normalFix.wsDir, project_dir: normalFix.wsDir },
        model: { display_name: 'Claude Sonnet 4.6 (Thinking)' },
        context_window: { used_percentage: 23.4, context_window_size: 1_048_576 },
        terminal_width: 140,
      },
      nowMs,
      4302,
    );
    assert.ok(normalHud.includes('23%'), normalHud);
    assert.equal(normalHud.includes('/512k'), false, normalHud);

    const paddedId = 'parity-padded-model-1111';
    const paddedFix = seedConversationFixture(paddedId, [
      { displayName: 'Gemini 4 Hydrogen (High)', modelEnum: 1525, ctxUsed: 120_000, ctxMax: 512_000 },
    ]);
    const paddedData: StatusLineData = {
      conversation_id: paddedId,
      conversation_title: 'Padded Model',
      cwd: paddedFix.wsDir,
      workspace: { current_dir: paddedFix.wsDir, project_dir: paddedFix.wsDir },
      model: { display_name: `${' '.repeat(600)}Claude Sonnet 4.6 (Thinking)` },
      context_window: { used_percentage: 23.4, context_window_size: 1_048_576 },
      terminal_width: 140,
    };
    const paddedHud = renderCompactHud(paddedFix.cliHome, paddedData, nowMs, 4303);
    const mdPath = path.join(paddedFix.cliHome, 'cache', `agy_hud_snapshot_${paddedId}.md`);
    const markdown = readFileSync(mdPath, 'utf8');
    const cliText = stripAnsi(
      runSnapshotCommand(['--session', paddedId, '--no-color'], {
        cliHome: paddedFix.cliHome,
        cwd: paddedFix.wsDir,
        nowMs,
        isAlive: (p) => p === 4303,
      }).output,
    );
    const cliJson = JSON.parse(
      runSnapshotCommand(['--session', paddedId, '--json'], {
        cliHome: paddedFix.cliHome,
        cwd: paddedFix.wsDir,
        nowMs,
        isAlive: (p) => p === 4303,
      }).output,
    ) as ActivitySnapshot;

    assert.ok(paddedHud.includes('23% (120k/512k)'), paddedHud);
    assert.equal(paddedHud.includes('cmp:'), false, paddedHud);
    assert.ok(markdown.includes('Ctx 120k/512k (23%)'), markdown);
    assert.ok(cliText.includes('Ctx 120k/512k (23%)'), cliText);
    assert.equal(cliJson.telemetry.ctxMax, 512_000);
  });

  void it('renders cmp:N on live HUD from SQLite compaction checkpoints while keeping Markdown and CLI Compacted ×N aligned', () => {
    const convId = 'parity-cmp-count-1111';
    const { cliHome, wsDir, dbPath } = seedConversationFixture(convId, [
      { displayName: 'Gemini 4 Hydrogen (High)', modelEnum: 1525, ctxUsed: 120_000, ctxMax: 512_000 },
    ]);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)');
      const stmt = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)');
      stmt.run(1, 23, 3, new Uint8Array([1, 2, 3]));
      stmt.run(3, 23, 3, new Uint8Array([1, 2, 3]));
      stmt.run(4, 15, 3, null);
    } finally {
      db.close();
    }
    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    const hudJoined = renderCompactHud(
      cliHome,
      {
        conversation_id: convId,
        conversation_title: 'Compacted Session',
        cwd: wsDir,
        workspace: { current_dir: wsDir, project_dir: wsDir },
        model: { display_name: 'Gemini 4 Hydrogen (High)' },
        context_window: { used_percentage: 23.4, context_window_size: 1_048_576 },
        terminal_width: 140,
      },
      nowMs,
      4304,
    );
    const markdown = readFileSync(path.join(cliHome, 'cache', `agy_hud_snapshot_${convId}.md`), 'utf8');
    const cliText = stripAnsi(
      runSnapshotCommand(['--session', convId, '--no-color'], {
        cliHome,
        cwd: wsDir,
        nowMs,
        isAlive: (p) => p === 4304,
      }).output,
    );
    assert.ok(hudJoined.includes('23% (120k/512k) cmp:2'), hudJoined);
    assert.ok(markdown.includes('Compacted ×2'), markdown);
    assert.ok(cliText.includes('Compacted ×2'), cliText);
  });
});
