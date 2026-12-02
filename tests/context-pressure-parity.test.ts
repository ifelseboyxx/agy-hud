import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';

import { runSnapshotCommand } from '../src/cli/snapshot.ts';
import { encodeFieldBytes, encodeFieldVarint } from '../src/collectors/__tests__/proto-wire-test-helpers.ts';
import { writeSnapshotEnvelope } from '../src/collectors/snapshot-envelope.ts';
import { runHudRender } from '../src/hud-runner.ts';
import { stripAnsi } from '../src/render/ansi.ts';
import type { StatusLineData } from '../src/types.ts';
import { createTempDirTracker } from './helpers.ts';

const tracker = createTempDirTracker();

afterEach(() => {
  tracker.cleanup();
});

void describe('3-surface context pressure parity', () => {
  void it('reports identical effective context pressure across HUD, OSC 8 Markdown, and CLI snapshot when providerInputTokens exceeds ctxUsed', () => {
    const root = tracker.makeTempDir('agy-hud-ctx-parity-');
    const cliHome = path.join(root, '.gemini', 'antigravity-cli');
    const wsDir = path.join(root, 'workspace');
    const convId = 'parity-provin-7777';
    const logsDir = path.join(cliHome, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      `${JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', model: 'Gemini 4 Neon', tool_calls: [{ name: 'read_file', args: { Path: path.join(wsDir, 'a.ts') } }] })}\n`,
      'utf8',
    );

    const enc = new TextEncoder();
    const encodeGroup = (name: string, tokenType: number, tokens: number): number[] =>
      encodeFieldBytes(1, [
        ...encodeFieldBytes(1, [...enc.encode(name)]),
        ...encodeFieldVarint(2, tokenType),
        ...encodeFieldVarint(4, tokens),
      ]);
    const breakdownWire = [
      ...encodeGroup('System Prompt', 1, 3_310),
      ...encodeGroup('Subagents', 6, 689),
      ...encodeGroup('Chat Messages', 7, 333_349),
    ];
    const usage = [...encodeFieldVarint(2, 12_580), ...encodeFieldVarint(3, 400), ...encodeFieldVarint(5, 500_000)];
    const ctxWin = [
      ...encodeFieldVarint(1, 337_348),
      ...encodeFieldBytes(3, breakdownWire),
      ...encodeFieldVarint(4, 512_000),
    ];
    const blob = new Uint8Array(
      encodeFieldBytes(1, [...encodeFieldBytes(4, usage), ...encodeFieldBytes(9, encodeFieldBytes(10, ctxWin))]),
    );

    const convDir = path.join(cliHome, 'conversations');
    mkdirSync(convDir, { recursive: true });
    const db = new DatabaseSync(path.join(convDir, `${convId}.db`));
    try {
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
      db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, blob);
    } finally {
      db.close();
    }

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
});
