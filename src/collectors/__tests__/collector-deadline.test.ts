import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { PROC_CACHE_FILE } from '../../core/cache-registry.ts';
import { detectGitStatus } from '../git.ts';
import { detectAgyProcess, type AncestorProcSample } from '../proc.ts';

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
  run(['init', '-b', 'main']);
  writeFileSync(path.join(repoDir, 'tracked.txt'), 'line1\n', 'utf8');
  run(['add', 'tracked.txt']);
  run(['commit', '-m', 'init']);
  writeFileSync(path.join(repoDir, 'tracked.txt'), 'line1\nline2\n', 'utf8');
}

void describe('collector shared deadlineMs enforcement', () => {
  let root = '';
  let cliHome = '';

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'agy-hud-deadline-unit-'));
    cliHome = path.join(root, '.gemini', 'antigravity-cli');
    mkdirSync(path.join(cliHome, 'cache'), { recursive: true });
  });

  afterEach(() => {
    if (root.length > 0) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it('skips git subprocesses on expired deadlineMs without poisoning degraded cache', () => {
    const repoDir = path.join(root, 'repo');
    initDirtyRepo(repoDir);
    const cacheDir = path.join(cliHome, 'cache');
    const t0 = 1_800_000_000_000;

    // Positive control on separate cliHome confirms live repo detects modified=1 and diffAdded=1.
    const controlHome = path.join(root, 'control-home');
    mkdirSync(path.join(controlHome, 'cache'), { recursive: true });
    const baseline = detectGitStatus(controlHome, repoDir, undefined, {
      nowMs: t0,
      timeoutMs: 5_000,
      deadlineMs: Date.now() + 5_000,
    });
    assert.equal(baseline.branch, 'main');
    assert.equal(baseline.modified, 1);

    const skipped = detectGitStatus(cliHome, repoDir, undefined, {
      nowMs: t0,
      timeoutMs: 5_000,
      deadlineMs: Date.now() - 1,
    });
    assert.equal(skipped.branch, 'main', 'must fall back to HEAD branch when budget is exhausted');
    assert.equal(skipped.modified, undefined, 'must not spawn git status when deadlineMs is expired');
    assert.deepEqual(
      readdirSync(cacheDir).filter((name) => name.startsWith('agy_hud_git_')),
      [],
      'expired shared deadline must not persist a degraded git cache entry',
    );

    const recovered = detectGitStatus(cliHome, repoDir, undefined, {
      nowMs: t0 + 100,
      timeoutMs: 5_000,
      deadlineMs: Date.now() + 5_000,
    });
    assert.equal(recovered.modified, 1, 'next tick with budget must immediately collect fresh git status');
  });

  void it('serves warm cached git status even when deadlineMs is already expired', () => {
    const repoDir = path.join(root, 'repo-warm');
    initDirtyRepo(repoDir);
    const t0 = 1_800_000_000_000;

    const primed = detectGitStatus(cliHome, repoDir, undefined, {
      nowMs: t0,
      timeoutMs: 5_000,
      deadlineMs: Date.now() + 5_000,
    });
    assert.equal(primed.modified, 1);

    const warmHit = detectGitStatus(cliHome, repoDir, undefined, {
      nowMs: t0 + 200,
      timeoutMs: 5_000,
      deadlineMs: Date.now() - 1,
    });
    assert.equal(warmHit.modified, 1);
    assert.equal(warmHit.diffAdded, primed.diffAdded);
  });

  void it('skips cold ancestor walk and proc cache persistence when deadlineMs is expired', () => {
    const samples = new Map<number, AncestorProcSample>([
      [200, { pid: 200, ppid: 100, comm: 'sh', args: 'sh -c hud.mjs' }],
      [100, { pid: 100, ppid: 1, comm: 'agy', args: 'agy --dangerously-skip-permissions' }],
    ]);
    let probes = 0;
    const readProc = (pid: number): AncestorProcSample | null => {
      probes += 1;
      return samples.get(pid) ?? null;
    };

    const controlHome = path.join(root, 'proc-control-home');
    mkdirSync(path.join(controlHome, 'cache'), { recursive: true });
    const baseline = detectAgyProcess(controlHome, {
      platform: 'darwin',
      startPid: 200,
      isAlive: () => true,
      readProc,
      deadlineMs: Date.now() + 5_000,
    });
    assert.equal(baseline.agyPid, 100, 'baseline unexpired probe must discover ancestor agy PID');
    assert.equal(baseline.bypass, true);

    probes = 0;
    const expired = detectAgyProcess(cliHome, {
      platform: 'darwin',
      startPid: 200,
      isAlive: () => true,
      readProc,
      deadlineMs: Date.now() - 1,
    });
    assert.equal(expired.agyPid, null);
    assert.equal(probes, 0, 'expired deadline must avoid cold ancestor probe calls');
    assert.equal(
      existsSync(path.join(cliHome, 'cache', PROC_CACHE_FILE)),
      false,
      'expired cold probe must not poison agy_hud_proc.json with agyPid=null',
    );

    const recovered = detectAgyProcess(cliHome, {
      platform: 'darwin',
      startPid: 200,
      isAlive: () => true,
      readProc,
      deadlineMs: Date.now() + 5_000,
    });
    assert.equal(recovered.agyPid, 100);
    assert.equal(recovered.bypass, true);
  });

  void it('serves warm cached agy process info even when deadlineMs is already expired', () => {
    const samples = new Map<number, AncestorProcSample>([
      [200, { pid: 200, ppid: 100, comm: 'sh', args: 'sh -c hud.mjs' }],
      [100, { pid: 100, ppid: 1, comm: 'agy', args: 'agy --dangerously-skip-permissions' }],
    ]);
    let probes = 0;
    const readProc = (pid: number): AncestorProcSample | null => {
      probes += 1;
      return samples.get(pid) ?? null;
    };

    const primed = detectAgyProcess(cliHome, {
      platform: 'darwin',
      startPid: 200,
      isAlive: () => true,
      readProc,
      deadlineMs: Date.now() + 5_000,
    });
    assert.equal(primed.agyPid, 100);

    probes = 0;
    const warmHit = detectAgyProcess(cliHome, {
      platform: 'darwin',
      startPid: 200,
      isAlive: () => true,
      readProc,
      deadlineMs: Date.now() - 1,
    });
    assert.equal(warmHit.agyPid, 100);
    assert.equal(warmHit.bypass, true);
    assert.equal(probes, 0);
  });
});
