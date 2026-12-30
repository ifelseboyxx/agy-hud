import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { PRESET_TEMPLATES } from '../src/core/hud-config.ts';
import { hasTerminalControlChars } from '../src/core/terminal-text.ts';
import { runHudRender } from '../src/hud-runner.ts';
import { stripAnsi, visibleLen } from '../src/render/ansi.ts';
import type { StatusLineData } from '../src/types.ts';
import { createTempDirTracker, DIST_HUD, makeIsolatedEnv, runNodeScript, writeJson } from './helpers.ts';

const NOW = 1_800_000_000;
const tracker = createTempDirTracker();

let root = '';
let progressDir = '';
let projectDir = '';
let nextFileId = 0;

function makeJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'intro',
    agent: 'agy',
    name: 'Gemini',
    title: 'Rewrite intro',
    state: 'running',
    started_at: NOW - 222,
    last_at: NOW - 4,
    ended_at: null,
    action: { kind: 'run', target: 'pnpm test' },
    steps: 17,
    reason: '',
    ...overrides,
  };
}

function makeRun(jobs: readonly unknown[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    source: 'example-runner',
    pid: process.pid,
    caller: 'agy',
    cwd: projectDir,
    started_at: NOW - 600,
    closed_at: null,
    jobs,
    ...overrides,
  };
}

function writeRun(jobs: readonly unknown[], overrides: Record<string, unknown> = {}): string {
  nextFileId += 1;
  const filePath = path.join(progressDir, `${NOW * 1000 + nextFileId}-4242.json`);
  writeJson(filePath, makeRun(jobs, overrides));
  return filePath;
}

function writeTranscript(convId: string, type: string, content: string): void {
  const logs = path.join(root, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const step = { step_index: 0, source: 'SYSTEM', type, status: 'DONE', content };
  writeFileSync(path.join(logs, 'transcript.jsonl'), `${JSON.stringify(step)}\n`);
}

/** The step that Antigravity CLI opens a subagent's transcript with. */
function taskMessageFrom(parentId: string): string {
  return `<SYSTEM_MESSAGE>\n[Message] timestamp=2027-01-15T08:00:00Z sender=${parentId} priority=MESSAGE_PRIORITY_HIGH content=Check facts\n</SYSTEM_MESSAGE>`;
}

function renderFrame(data: Partial<StatusLineData> = {}, preset: keyof typeof PRESET_TEMPLATES = 'zen'): string[] {
  return runHudRender(
    path.join(root, '.gemini', 'antigravity-cli'),
    { cwd: projectDir, terminal_width: 120, ...data },
    {
      nowSec: NOW,
      env: { HOME: root, USERPROFILE: root, AGENT_PROGRESS_DIR: progressDir },
      cliSettings: {},
      hudConfig: { preset },
      gitInfo: { branch: 'main', dirty: false },
      activity: null,
      todos: null,
    },
  );
}

/** Rows this feature adds: everything after the frame the same input renders with an empty progress directory. */
function renderProgressRows(data: Partial<StatusLineData> = {}): string[] {
  const saved = progressDir;
  progressDir = path.join(root, 'empty');
  const baseline = renderFrame(data);
  progressDir = saved;
  const frame = renderFrame(data);
  assert.deepEqual(frame.slice(0, baseline.length), baseline);
  return frame.slice(baseline.length).map(stripAnsi);
}

function getDeadPid(): number {
  return spawnSync(process.execPath, ['-e', ''], { timeout: 10_000, windowsHide: true }).pid;
}

beforeEach(() => {
  root = tracker.makeTempDir('agy-hud-progress-');
  progressDir = path.join(root, 'progress');
  projectDir = path.join(root, 'project');
  mkdirSync(progressDir);
  mkdirSync(projectDir);
});

afterEach(() => {
  tracker.cleanup();
});

void describe('agent progress rows', async () => {
  await it('shows what a running job is doing', () => {
    writeRun([makeJob()]);
    assert.deepEqual(renderProgressRows(), ['  ◐ Gemini Rewrite intro 03:42 · run pnpm test · 17 steps · 4s ago']);
  });

  await it('words silence by how long it has lasted', () => {
    const silences = [2, 3, 89, 90, 299, 300, 302];
    const statuses = silences.map((silence) => {
      const filePath = writeRun([makeJob({ last_at: NOW - silence })]);
      const [row = ''] = renderProgressRows();
      writeFileSync(filePath, '');
      return `${row.trim().slice(0, 1)} ${row.split(' · ').at(-1)}`;
    });
    assert.deepEqual(statuses, [
      '◐ active',
      '◐ 3s ago',
      '◐ 1m29s ago',
      '◌ quiet 1m30s',
      '◌ quiet 4m59s',
      '! no activity 5m00s',
      '! no activity 5m02s',
    ]);
  });

  await it('gives every other state its own words', () => {
    const rows = [
      { state: 'queued', action: null, steps: 0 },
      { state: 'success', ended_at: NOW - 100 },
      { state: 'failed', ended_at: NOW - 100, reason: 'quota exhausted' },
      { state: 'timeout', ended_at: NOW - 100 },
      { state: 'timeout_partial', ended_at: NOW - 100 },
      { state: 'cancelled', ended_at: NOW - 100, reason: 'stale' },
    ].map((overrides) => {
      const filePath = writeRun([makeJob(overrides)]);
      const [row] = renderProgressRows();
      writeFileSync(filePath, '');
      return row;
    });
    assert.deepEqual(rows, [
      '  ○ Gemini Rewrite intro 03:42 · queued',
      '  ✓ Gemini Rewrite intro 02:02 · done',
      '  ✗ Gemini Rewrite intro 02:02 · failed: quota exhausted',
      '  ✗ Gemini Rewrite intro 02:02 · timed out',
      '  ✗ Gemini Rewrite intro 02:02 · timed out, partial result',
      '  – Gemini Rewrite intro 02:02 · cancelled',
    ]);
  });

  await it('keeps a closed run for 30 seconds', () => {
    const done = makeJob({ state: 'success', ended_at: NOW - 40 });
    const filePath = writeRun([done], { closed_at: NOW - 29 });
    assert.equal(renderProgressRows().length, 1);
    writeJson(filePath, makeRun([done], { closed_at: NOW - 30 }));
    assert.deepEqual(renderProgressRows(), []);
  });

  await it('marks unfinished jobs interrupted for 10 minutes after the dispatcher dies', () => {
    const pid = getDeadPid();
    const filePath = writeRun([makeJob({ last_at: NOW - 599 })], { pid });
    assert.match(renderProgressRows()[0] ?? '', /^ {2}✗ Gemini Rewrite intro .* · interrupted$/);
    writeJson(filePath, makeRun([makeJob({ last_at: NOW - 600 })], { pid }));
    assert.deepEqual(renderProgressRows(), []);
  });

  await it('hides runs that another client or another conversation dispatched', () => {
    const brain = path.join(root, '.gemini', 'antigravity-cli', 'brain', 'c-mine', '.system_generated', 'swarm');
    mkdirSync(brain, { recursive: true });
    writeJson(path.join(brain, 'members.json'), { members: { docs: { role: 'worker', conversation_id: 'c-child' } } });
    writeRun([makeJob({ title: 'mine' })], { session_id: 'c-mine' });
    writeRun([makeJob({ title: 'child' })], { session_id: 'c-child' });
    writeRun([makeJob({ title: 'unnamed' })], { caller: '', session_id: '' });
    writeRun([makeJob({ title: 'codex' })], { caller: 'codex' });
    writeRun([makeJob({ title: 'window' })], { session_id: 'c-other' });
    const shown = renderProgressRows({ conversation_id: 'c-mine' }).join('\n');
    for (const title of ['mine', 'child', 'unnamed']) assert.match(shown, new RegExp(title));
    assert.doesNotMatch(shown, /codex|window|more/);
  });

  await it('shows the runs of subagents up to four levels down, and not those of another conversation', () => {
    writeTranscript('c-mine', 'USER_INPUT', 'Rewrite the intro');
    writeTranscript('c-child', 'SYSTEM_MESSAGE', taskMessageFrom('c-mine'));
    for (const [parent, child] of [
      ['c-child', 'c-level2'],
      ['c-level2', 'c-level3'],
      ['c-level3', 'c-level4'],
      ['c-level4', 'c-level5'],
    ] as const) {
      writeTranscript(child, 'SYSTEM_MESSAGE', taskMessageFrom(parent));
    }
    writeTranscript('c-other', 'USER_INPUT', `Why does this appear? ${taskMessageFrom('c-mine')}`);
    writeTranscript('c-stranger', 'SYSTEM_MESSAGE', taskMessageFrom('c-other'));
    writeTranscript('c-loop', 'SYSTEM_MESSAGE', taskMessageFrom('c-loop'));
    writeRun([makeJob({ title: 'child' })], { session_id: 'c-child' });
    writeRun([makeJob({ title: 'grandkid' })], { session_id: 'c-level4' });
    for (const other of ['c-other', 'c-stranger', 'c-loop', 'c-level5', '../c-child']) {
      writeRun([makeJob({ title: 'foreign' })], { session_id: other });
    }
    const shown = renderProgressRows({ conversation_id: 'c-mine' }).join('\n');
    assert.match(shown, /child/);
    assert.match(shown, /grandkid/);
    assert.doesNotMatch(shown, /foreign|more/);
  });

  await it('shows every Antigravity run of the project while the conversation is unknown', () => {
    writeRun([makeJob({ title: 'first' })], { session_id: 'c-1' });
    writeRun([makeJob({ title: 'second' })], { session_id: 'c-2' });
    writeRun([makeJob({ title: 'codex' })], { caller: 'codex' });
    const shown = renderProgressRows().join('\n');
    assert.match(shown, /first/);
    assert.match(shown, /second/);
    assert.doesNotMatch(shown, /codex/);
  });

  await it('shows runs from the same, a parent, or a nested directory and hides other projects', () => {
    const nested = path.join(projectDir, 'packages', 'app');
    const sibling = `${projectDir}-other`;
    mkdirSync(nested, { recursive: true });
    mkdirSync(sibling);
    const filePath = writeRun([makeJob()]);
    assert.equal(renderProgressRows({ cwd: projectDir }).length, 1);
    assert.equal(renderProgressRows({ cwd: nested }).length, 1);
    assert.equal(renderProgressRows({ cwd: sibling }).length, 0);
    writeJson(filePath, makeRun([makeJob()], { cwd: nested }));
    assert.equal(renderProgressRows({ cwd: projectDir }).length, 1);
  });

  await it('lists three jobs, running first and most recent first, and states the overflow', () => {
    writeRun([
      makeJob({ name: 'OldDone', state: 'success', ended_at: NOW - 60 }),
      makeJob({ name: 'NewDone', state: 'success', ended_at: NOW - 5 }),
      makeJob({ name: 'SlowRun', last_at: NOW - 50 }),
    ]);
    writeRun([makeJob({ name: 'FastRun', last_at: NOW - 1 }), makeJob({ name: 'Waiting', state: 'queued' })]);
    const rows = renderProgressRows();
    assert.deepEqual(
      rows.slice(0, 3).map((row) => row.trim().split(' ')[1]),
      ['FastRun', 'SlowRun', 'Waiting'],
    );
    assert.deepEqual(rows.slice(3), ['  … +2 more']);
  });

  await it('skips malformed, unknown-version, oversized and symlinked files without hiding valid ones', () => {
    writeRun([makeJob({ name: 'Valid' })]);
    writeRun([makeJob()], { version: 2 });
    writeRun([makeJob(), makeJob({ steps: 'many' })]);
    writeRun([makeJob({ last_at: undefined })]);
    writeRun([makeJob()], { padding: 'x'.repeat(64 * 1024) });
    writeFileSync(path.join(progressDir, `${NOW * 1000 + 900}-1.json`), '{"version": 1, "jobs"');
    const outside = path.join(root, 'outside.json');
    writeJson(outside, makeRun([makeJob()]));
    if (process.platform !== 'win32') symlinkSync(outside, path.join(progressDir, `${NOW * 1000 + 901}-1.json`));
    const rows = renderProgressRows();
    assert.equal(rows.length, 1);
    assert.match(rows[0] ?? '', /Valid/);
  });

  await it('rejects a file whole when a field is missing, mistyped or out of range', () => {
    writeRun([makeJob({ name: 'Valid' })]);
    const badRuns = [
      { source: undefined },
      { cwd: `${projectDir}/x\0y` },
      { caller: null },
      { session_id: 7 },
      { started_at: 'soon' },
      { closed_at: 1e300 },
      { pid: 0 },
      { pid: 2 ** 31 },
    ];
    for (const bad of badRuns) writeRun([makeJob()], bad);
    for (const bad of [{ started_at: -1 }, { last_at: 1e300 }]) writeRun([makeJob(bad)]);
    const rows = renderProgressRows();
    assert.equal(rows.length, 1, rows.join('\n'));
    assert.match(rows[0] ?? '', /Valid/);
  });

  await it('still shows a run that newer dispatches of other projects outnumber', () => {
    writeRun([makeJob()]);
    for (let i = 0; i < 100; i += 1) writeRun([makeJob({ name: 'Elsewhere' })], { cwd: path.join(root, 'other') });
    assert.deepEqual(renderProgressRows(), ['  ◐ Gemini Rewrite intro 03:42 · run pnpm test · 17 steps · 4s ago']);
  });

  await it('is not slowed down by a very long cwd', () => {
    writeRun([makeJob()]);
    writeRun([makeJob({ name: 'Deep' })], { cwd: `/${'a/'.repeat(30_000)}` });
    const startedMs = performance.now();
    assert.equal(renderProgressRows().length, 1);
    assert.ok(performance.now() - startedMs < 2000);
  });

  await it('strips terminal escapes and line breaks from every displayed text', () => {
    writeRun([
      makeJob({
        name: '\u001b[31mGemini',
        title: 'Rewrite\u001b]0;owned\u0007\nintro\u202e',
        action: { kind: 'run', target: '\u001b[2Jpnpm\r\ntest\u009b1A' },
      }),
      makeJob({ name: 'Grok', state: 'failed', ended_at: NOW - 1, reason: '\u001b]8;;http://x\u0007quota\u001b[0m' }),
    ]);
    assert.deepEqual(renderProgressRows(), [
      '  ◐ Gemini Rewrite intro 03:42 · run pnpm test · 17 steps · 4s ago',
      '  ✗ Grok Rewrite intro 03:41 · failed: quota',
    ]);
    // Only the HUD's own color codes may survive, so remove exactly those and look for leftovers.
    const colorCodes = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*m`, 'g');
    const raw = renderFrame().slice(-2).join('').replace(colorCodes, '');
    assert.equal(hasTerminalControlChars(raw), false);
  });

  await it('drops steps, then the target, and never the glyph, name or time', () => {
    writeRun([makeJob({ title: '重写开头' })]);
    const rowAt = (width: number): string => {
      const [row = ''] = renderProgressRows({ terminal_width: width });
      assert.ok(visibleLen(row) < width, `${width} cols: ${row}`);
      return row;
    };
    assert.equal(rowAt(60), '  ◐ Gemini 重写开头 03:42 · run pnpm test · 4s ago');
    assert.equal(rowAt(40), '  ◐ Gemini 重写开头 03:42 · 4s ago');
    assert.equal(rowAt(20), '  ◐ Gemini 03:42');
  });

  await it('shows progress under every preset', () => {
    writeRun([makeJob()]);
    for (const preset of Object.keys(PRESET_TEMPLATES) as (keyof typeof PRESET_TEMPLATES)[]) {
      assert.match(stripAnsi(renderFrame({}, preset).at(-1) ?? ''), /◐ Gemini Rewrite intro/, preset);
    }
  });

  await it('reads XDG_STATE_HOME via built dist/hud.mjs, writes nothing there, and adds no bytes for other projects', () => {
    const stateHome = path.join(root, 'state');
    const now = Date.now() / 1000;
    const job = makeJob({ started_at: now - 222, last_at: now });
    const filePath = path.join(stateHome, 'agent-progress', `${Math.floor(now * 1000)}-1.json`);
    writeJson(filePath, makeRun([job]));
    const before = readFileSync(filePath, 'utf8');
    const run = (cwd: string, xdgStateHome: string): string => {
      const res = runNodeScript(
        DIST_HUD,
        [],
        makeIsolatedEnv(root, { AGENT_PROGRESS_DIR: '', XDG_STATE_HOME: xdgStateHome }),
        JSON.stringify({ cwd, terminal_width: 120 }),
      );
      assert.equal(res.status, 0, res.stderr);
      return res.stdout;
    };

    assert.match(stripAnsi(run(projectDir, stateHome)), /◐ Gemini Rewrite intro 03:4\d · run pnpm test/);
    const elsewhere = path.join(root, 'elsewhere');
    mkdirSync(elsewhere);
    assert.equal(run(elsewhere, stateHome), run(elsewhere, path.join(root, 'no-state')));
    assert.deepEqual(readdirSync(path.dirname(filePath)), [path.basename(filePath)]);
    assert.equal(readFileSync(filePath, 'utf8'), before);
  });
});
