import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';

import { runSnapshotCommand } from '../src/cli/snapshot.ts';
import { encodeFieldBytes, encodeFieldVarint } from '../src/collectors/__tests__/proto-wire-test-helpers.ts';
import { writeSnapshotEnvelope } from '../src/collectors/snapshot-envelope.ts';
import { AUTO_COMPACT_OVERRIDE_ENV } from '../src/core/context-budget.ts';
import { runHudRender } from '../src/hud-runner.ts';
import { stripAnsi } from '../src/render/ansi.ts';
import type { ActivitySnapshot } from '../src/snapshot-types.ts';
import type { StatusLineData } from '../src/types.ts';
import { createTempDirTracker } from './helpers.ts';

const tracker = createTempDirTracker();

afterEach(() => {
  tracker.cleanup();
});

interface ContextParitySeedOptions {
  readonly convId: string;
  readonly modelName: string;
  readonly ctxUsed: number;
  readonly ctxMax: number;
  readonly usageIn: number;
  readonly usageOut: number;
  readonly usageCacheRead: number;
  readonly breakdownGroups: ReadonlyArray<readonly [string, number, number]>;
}

function seedContextParityFixture(opts: ContextParitySeedOptions): {
  readonly cliHome: string;
  readonly wsDir: string;
} {
  const root = tracker.makeTempDir('agy-hud-ctx-parity-');
  const cliHome = path.join(root, '.gemini', 'antigravity-cli');
  const wsDir = path.join(root, 'workspace');
  const logsDir = path.join(cliHome, 'brain', opts.convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(
    path.join(logsDir, 'transcript.jsonl'),
    `${JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', model: opts.modelName, tool_calls: [{ name: 'read_file', args: { Path: path.join(wsDir, 'a.ts') } }] })}\n`,
    'utf8',
  );

  const enc = new TextEncoder();
  const breakdownWire: number[] = [];
  for (const [name, tokenType, tokens] of opts.breakdownGroups) {
    breakdownWire.push(
      ...encodeFieldBytes(1, [
        ...encodeFieldBytes(1, [...enc.encode(name)]),
        ...encodeFieldVarint(2, tokenType),
        ...encodeFieldVarint(4, tokens),
      ]),
    );
  }
  const usage = [
    ...encodeFieldVarint(2, opts.usageIn),
    ...encodeFieldVarint(3, opts.usageOut),
    ...encodeFieldVarint(5, opts.usageCacheRead),
  ];
  const ctxWin = [
    ...encodeFieldVarint(1, opts.ctxUsed),
    ...encodeFieldBytes(3, breakdownWire),
    ...encodeFieldVarint(4, opts.ctxMax),
  ];
  const blob = new Uint8Array(
    encodeFieldBytes(1, [...encodeFieldBytes(4, usage), ...encodeFieldBytes(9, encodeFieldBytes(10, ctxWin))]),
  );

  const convDir = path.join(cliHome, 'conversations');
  mkdirSync(convDir, { recursive: true });
  const db = new DatabaseSync(path.join(convDir, `${opts.convId}.db`));
  try {
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, blob);
  } finally {
    db.close();
  }

  return { cliHome, wsDir };
}

void describe('3-surface context pressure parity', () => {
  void it('reports identical effective context pressure across HUD, OSC 8 Markdown, and CLI snapshot when providerInputTokens exceeds ctxUsed', () => {
    const convId = 'parity-provin-7777';
    const { cliHome, wsDir } = seedContextParityFixture({
      convId,
      modelName: 'Gemini 4 Neon',
      ctxUsed: 337_348,
      ctxMax: 512_000,
      usageIn: 12_580,
      usageOut: 400,
      usageCacheRead: 500_000,
      breakdownGroups: [
        ['System Prompt', 1, 3_310],
        ['Subagents', 6, 689],
        ['Chat Messages', 7, 333_349],
      ],
    });

    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    const liveData: StatusLineData = {
      conversation_id: convId,
      conversation_title: 'Context Pressure Parity',
      cwd: wsDir,
      workspace: { current_dir: wsDir, project_dir: wsDir },
      model: { display_name: 'Gemini 4 Neon' },
      context_window: { used_percentage: 32.2, context_window_size: 1_048_576 },
      terminal_width: 140,
    };
    writeSnapshotEnvelope(cliHome, liveData, 4242, { nowMs });

    const hudJoined = runHudRender(cliHome, liveData, {
      nowSec: nowMs / 1000,
      agyPid: 4242,
      bypass: false,
      cliMode: '',
      branch: 'main',
      todos: null,
      hudConfig: { preset: 'compact', osc8Links: true, lines: ['identity', 'usage', 'activity'] },
      env: { TERM: 'xterm-256color' },
    })
      .map(stripAnsi)
      .join('\n');
    const mdPath = path.join(cliHome, 'cache', `agy_hud_snapshot_${convId}.md`);
    assert.equal(existsSync(mdPath), true);
    const markdown = readFileSync(mdPath, 'utf8');
    const cliText = stripAnsi(
      runSnapshotCommand(['--session', convId, '--no-color'], {
        cliHome,
        cwd: wsDir,
        nowMs,
        isAlive: (p) => p === 4242,
      }).output,
    );

    assert.ok(hudJoined.includes('100% (513k/512k)'), hudJoined);
    assert.ok(markdown.includes('Ctx 513k/512k (100%)'), markdown);
    assert.ok(markdown.includes('| Free | 0 | 0% |'), markdown);
    assert.ok(cliText.includes('Ctx 513k/512k (100%)'), cliText);
    assert.ok(cliText.includes('Context · 513k/512k (100%)'), cliText);
    assert.ok(cliText.includes('Free       0        0%'), cliText);
  });

  void it('keeps HUD compact while showing envelope Override 300K on Markdown and CLI snapshot regardless of external shell env', () => {
    const convId = 'parity-ov-300k-1111';
    const { cliHome, wsDir } = seedContextParityFixture({
      convId,
      modelName: 'Gemini 4 Hydrogen',
      ctxUsed: 150_000,
      ctxMax: 300_000,
      usageIn: 10_000,
      usageOut: 400,
      usageCacheRead: 130_000,
      breakdownGroups: [
        ['System Prompt', 1, 5_000],
        ['Chat Messages', 7, 145_000],
      ],
    });

    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    const liveData: StatusLineData = {
      conversation_id: convId,
      conversation_title: 'Active Override Provenance',
      cwd: wsDir,
      workspace: { current_dir: wsDir, project_dir: wsDir },
      model: { display_name: 'Gemini 4 Hydrogen' },
      context_window: { used_percentage: 50, context_window_size: 1_048_576 },
      terminal_width: 140,
    };

    const hudJoined = runHudRender(cliHome, liveData, {
      nowSec: nowMs / 1000,
      agyPid: 4243,
      bypass: false,
      cliMode: '',
      branch: 'main',
      todos: null,
      hudConfig: { preset: 'compact', osc8Links: true, lines: ['identity', 'usage', 'activity'] },
      env: { TERM: 'xterm-256color', [AUTO_COMPACT_OVERRIDE_ENV]: '300K' },
    })
      .map(stripAnsi)
      .join('\n');
    const mdPath = path.join(cliHome, 'cache', `agy_hud_snapshot_${convId}.md`);
    assert.equal(existsSync(mdPath), true);
    const markdown = readFileSync(mdPath, 'utf8');

    const prevEnv = process.env[AUTO_COMPACT_OVERRIDE_ENV];
    process.env[AUTO_COMPACT_OVERRIDE_ENV] = '900K';
    let cliText = '';
    try {
      cliText = stripAnsi(
        runSnapshotCommand(['--session', convId, '--no-color'], {
          cliHome,
          cwd: wsDir,
          nowMs,
          isAlive: (p) => p === 4243,
        }).output,
      );
    } finally {
      if (prevEnv === undefined) {
        delete process.env[AUTO_COMPACT_OVERRIDE_ENV];
      } else {
        process.env[AUTO_COMPACT_OVERRIDE_ENV] = prevEnv;
      }
    }

    assert.ok(hudJoined.includes('50% (150k/300k)'), hudJoined);
    assert.equal(hudJoined.includes('Override'), false, hudJoined);
    assert.ok(markdown.includes('Nominal 1M · Override 300K'), markdown);
    assert.ok(cliText.includes('Nominal 1M · Override 300K'), cliText);
    assert.equal(cliText.includes('Override 900K'), false, cliText);
  });

  void it('reconciles /resume override change (200K -> 300K) across all 3 surfaces while preserving higher providerInputTokens', () => {
    const convId = 'parity-resume-up-1111';
    const { cliHome, wsDir } = seedContextParityFixture({
      convId,
      modelName: 'Gemini 4 Hydrogen',
      ctxUsed: 120_000,
      ctxMax: 200_000,
      usageIn: 30_000,
      usageOut: 400,
      usageCacheRead: 150_000,
      breakdownGroups: [
        ['System Prompt', 1, 5_000],
        ['Chat Messages', 7, 115_000],
      ],
    });

    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    const liveData: StatusLineData = {
      conversation_id: convId,
      conversation_title: 'Resume Override Increase',
      cwd: wsDir,
      workspace: { current_dir: wsDir, project_dir: wsDir },
      model: { display_name: 'Gemini 4 Hydrogen' },
      context_window: { used_percentage: 40, context_window_size: 1_048_576 },
      terminal_width: 140,
    };

    const hudJoined = runHudRender(cliHome, liveData, {
      nowSec: nowMs / 1000,
      agyPid: 4244,
      bypass: false,
      cliMode: '',
      branch: 'main',
      todos: null,
      hudConfig: { preset: 'compact', osc8Links: true, lines: ['identity', 'usage', 'activity'] },
      env: { TERM: 'xterm-256color', [AUTO_COMPACT_OVERRIDE_ENV]: '300K' },
    })
      .map(stripAnsi)
      .join('\n');
    const mdPath = path.join(cliHome, 'cache', `agy_hud_snapshot_${convId}.md`);
    assert.equal(existsSync(mdPath), true);
    const markdown = readFileSync(mdPath, 'utf8');
    const cliText = stripAnsi(
      runSnapshotCommand(['--session', convId, '--no-color'], {
        cliHome,
        cwd: wsDir,
        nowMs,
        isAlive: (p) => p === 4244,
      }).output,
    );

    assert.ok(hudJoined.includes('60% (180k/300k)'), hudJoined);
    assert.equal(hudJoined.includes('Override'), false, hudJoined);
    assert.ok(markdown.includes('Ctx 180k/300k (60%)'), markdown);
    assert.ok(markdown.includes('Nominal 1M · Override 300K'), markdown);
    assert.ok(markdown.includes('| Free | 120k | 40% |'), markdown);
    assert.ok(cliText.includes('Ctx 180k/300k (60%)'), cliText);
    assert.ok(cliText.includes('Context · 180k/300k (60%)'), cliText);
    assert.ok(cliText.includes('Nominal 1M · Override 300K'), cliText);
    assert.ok(cliText.includes('Free       120k     40%'), cliText);
  });

  void it('degrades cleanly to percent-only across all 3 surfaces when a prior override is unset on /resume', () => {
    const convId = 'parity-resume-unset-1111';
    const { cliHome, wsDir } = seedContextParityFixture({
      convId,
      modelName: 'Gemini 4 Hydrogen',
      ctxUsed: 120_000,
      ctxMax: 200_000,
      usageIn: 20_000,
      usageOut: 400,
      usageCacheRead: 100_000,
      breakdownGroups: [
        ['System Prompt', 1, 5_000],
        ['Chat Messages', 7, 115_000],
      ],
    });

    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    const liveData: StatusLineData = {
      conversation_id: convId,
      conversation_title: 'Resume Unset Session',
      cwd: wsDir,
      workspace: { current_dir: wsDir, project_dir: wsDir },
      model: { display_name: 'Gemini 4 Hydrogen' },
      context_window: { used_percentage: 23.4, context_window_size: 1_048_576 },
      terminal_width: 140,
    };

    const hudJoined = runHudRender(cliHome, liveData, {
      nowSec: nowMs / 1000,
      agyPid: 4245,
      bypass: false,
      cliMode: '',
      branch: 'main',
      todos: null,
      hudConfig: { preset: 'compact', osc8Links: true, lines: ['identity', 'usage', 'activity'] },
      env: { TERM: 'xterm-256color' },
    })
      .map(stripAnsi)
      .join('\n');
    const mdPath = path.join(cliHome, 'cache', `agy_hud_snapshot_${convId}.md`);
    assert.equal(existsSync(mdPath), true);
    const markdown = readFileSync(mdPath, 'utf8');
    const cliText = stripAnsi(
      runSnapshotCommand(['--session', convId, '--no-color'], {
        cliHome,
        cwd: wsDir,
        nowMs,
        isAlive: (p) => p === 4245,
      }).output,
    );
    const cliJson = JSON.parse(
      runSnapshotCommand(['--session', convId, '--json'], {
        cliHome,
        cwd: wsDir,
        nowMs,
        isAlive: (p) => p === 4245,
      }).output,
    ) as ActivitySnapshot;

    assert.ok(hudJoined.includes('23%'), hudJoined);
    assert.equal(hudJoined.includes('/200k'), false, hudJoined);
    assert.equal(hudJoined.includes('Override'), false, hudJoined);
    assert.ok(markdown.includes('Ctx 23%'), markdown);
    assert.equal(markdown.includes('/200k'), false, markdown);
    assert.equal(markdown.includes('Override'), false, markdown);
    assert.ok(cliText.includes('Ctx 23%'), cliText);
    assert.equal(cliText.includes('/200k'), false, cliText);
    assert.equal(cliText.includes('Override'), false, cliText);
    assert.equal(cliJson.telemetry.ctxMax, null);
    assert.equal(cliJson.telemetry.ctxUsed, null);
    assert.equal(cliJson.telemetry.ctxPctFallback, 23.4);
    assert.equal(cliJson.telemetry.autoCompactOverride, undefined);
  });

  void it('matches live HUD /model switch degradation on CLI snapshot when display_name is an unresolved placeholder with a known model.id', () => {
    const convId = 'parity-model-id-fallback-1111';
    const { cliHome, wsDir } = seedContextParityFixture({
      convId,
      modelName: 'Gemini 4 Hydrogen (High)',
      ctxUsed: 120_000,
      ctxMax: 512_000,
      usageIn: 20_000,
      usageOut: 400,
      usageCacheRead: 100_000,
      breakdownGroups: [
        ['System Prompt', 1, 5_000],
        ['Chat Messages', 7, 115_000],
      ],
    });
    // Rewrite gen_metadata with explicit Hydrogen modelKey so SQLite knows the prior model family.
    const enc = new TextEncoder();
    const usage = [...encodeFieldVarint(2, 20_000), ...encodeFieldVarint(3, 400), ...encodeFieldVarint(5, 100_000)];
    const ctxWin = [...encodeFieldVarint(1, 120_000), ...encodeFieldVarint(4, 512_000)];
    const blob = new Uint8Array(
      encodeFieldBytes(1, [
        ...encodeFieldBytes(4, usage),
        ...encodeFieldBytes(9, encodeFieldBytes(10, ctxWin)),
        ...encodeFieldBytes(21, [...enc.encode('Gemini 4 Hydrogen (High)')]),
      ]),
    );
    const db = new DatabaseSync(path.join(cliHome, 'conversations', `${convId}.db`));
    try {
      db.prepare('UPDATE gen_metadata SET data = ? WHERE idx = 0').run(blob);
    } finally {
      db.close();
    }

    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    const liveData: StatusLineData = {
      conversation_id: convId,
      conversation_title: 'Placeholder Model ID Switch',
      cwd: wsDir,
      workspace: { current_dir: wsDir, project_dir: wsDir },
      model: { display_name: 'MODEL_PLACEHOLDER_M999', id: '1035' },
      context_window: { used_percentage: 60, context_window_size: 1_048_576 },
      terminal_width: 140,
    };

    const hudJoined = runHudRender(cliHome, liveData, {
      nowSec: nowMs / 1000,
      agyPid: 4246,
      bypass: false,
      cliMode: '',
      branch: 'main',
      todos: null,
      hudConfig: { preset: 'compact', osc8Links: true, lines: ['identity', 'usage', 'activity'] },
      env: { TERM: 'xterm-256color' },
    })
      .map(stripAnsi)
      .join('\n');
    const cliText = stripAnsi(
      runSnapshotCommand(['--session', convId, '--no-color'], {
        cliHome,
        cwd: wsDir,
        nowMs,
        isAlive: (p) => p === 4246,
      }).output,
    );

    assert.ok(hudJoined.includes('60%'), hudJoined);
    assert.equal(hudJoined.includes('/512k'), false, hudJoined);
    assert.ok(cliText.includes('Ctx 60%'), cliText);
    assert.equal(cliText.includes('/512k'), false, cliText);
  });

  void it('preserves subagent Ctx <used> when child gen_metadata omits ctxMax', () => {
    const convId = 'parity-subagent-nomax-parent';
    const childId = 'parity-subagent-nomax-child';
    const { cliHome, wsDir } = seedContextParityFixture({
      convId,
      modelName: 'Gemini 4 Hydrogen',
      ctxUsed: 100_000,
      ctxMax: 512_000,
      usageIn: 10_000,
      usageOut: 200,
      usageCacheRead: 90_000,
      breakdownGroups: [],
    });
    const childUsage = [
      ...encodeFieldVarint(2, 10_000),
      ...encodeFieldVarint(3, 200),
      ...encodeFieldVarint(5, 235_000),
    ];
    const childCtxWin = [...encodeFieldVarint(1, 180_000)];
    const childBlob = new Uint8Array(
      encodeFieldBytes(1, [
        ...encodeFieldBytes(4, childUsage),
        ...encodeFieldBytes(9, encodeFieldBytes(10, childCtxWin)),
      ]),
    );
    const childDb = new DatabaseSync(path.join(cliHome, 'conversations', `${childId}.db`));
    try {
      childDb.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
      childDb.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, childBlob);
    } finally {
      childDb.close();
    }
    const swarmDir = path.join(cliHome, 'brain', convId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        members: {
          coordinator: { role: 'coordinator', conversation_id: convId },
          Scout: { role: 'worker', conversation_id: childId, killed: false },
        },
      }),
      'utf8',
    );
    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    writeSnapshotEnvelope(
      cliHome,
      {
        conversation_id: convId,
        conversation_title: 'Subagent No Max',
        cwd: wsDir,
        subagents: [{ name: 'Scout', role: 'worker', model: 'Gemini 4 Flash', status: 'running' }],
      },
      4247,
      { nowMs },
    );

    const cliText = stripAnsi(
      runSnapshotCommand(['--session', convId, '--no-color'], {
        cliHome,
        cwd: wsDir,
        nowMs,
        isAlive: (p) => p === 4247,
      }).output,
    );
    assert.ok(cliText.includes('Ctx 245k'), cliText);
  });
});
