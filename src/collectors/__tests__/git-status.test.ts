import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  buildSafeGitEnv,
  detectGitStatus,
  findGitRepoRoot,
  GIT_CACHE_TTL_MS,
  parseDiffNumstat,
  parsePorcelainV2Status,
  SAFE_GIT_CONFIG_ARGS,
} from '../git.ts';

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function withIsolatedGitEnv<T>(root: string, fn: () => T): T {
  const fakeHome = path.join(root, 'home');
  const fakeXdg = path.join(root, 'xdg');
  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(fakeXdg, { recursive: true });
  const overrides: Readonly<Record<string, string | undefined>> = {
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    XDG_CONFIG_HOME: fakeXdg,
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_CONFIG_NOSYSTEM: '1',
  };
  const saved = new Map<string, string | undefined>();
  for (const [key, val] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  try {
    return fn();
  } finally {
    for (const [key, prev] of saved) {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  }
}

function runGit(cwd: string, args: readonly string[]): void {
  const res = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_GLOBAL: NULL_DEVICE,
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

void describe('enhanced cached git status collector', () => {
  void it('parses porcelain v2 branch, ahead/behind, stash, and working-tree counters', () => {
    const sample = [
      '# branch.oid abc1234567890',
      '# branch.head feat/ux',
      '# branch.ab +3 -1',
      '# stash 2',
      '1 MM N... 100644 100644 100644 a b both.ts',
      '1 M. N... 100644 100644 100644 a b staged.ts',
      '1 .M N... 100644 100644 100644 a b mod.ts',
      '1 .D N... 100644 100644 000000 a b del.ts',
      '2 R. N... 100644 100644 100644 a b R100 new.ts\told.ts',
      'u UU N... 100644 100644 100644 100644 a b c conflict.ts',
      '? untracked.ts',
    ].join('\n');
    const parsed = parsePorcelainV2Status(sample, 'fallback');
    assert.equal(parsed.branch, 'feat/ux');
    assert.equal(parsed.dirty, true);
    assert.equal(parsed.changedFiles, 7);
    assert.equal(parsed.ahead, 3);
    assert.equal(parsed.behind, 1);
    assert.equal(parsed.stash, 2);
    assert.equal(parsed.staged, 2);
    assert.equal(parsed.modified, 2);
    assert.equal(parsed.deleted, 1);
    assert.equal(parsed.renamed, 1);
    assert.equal(parsed.conflicted, 1);
    assert.equal(parsed.untracked, 1);
  });

  void it('sums tracked diff numstat additions and deletions while skipping binary rows', () => {
    const parsed = parseDiffNumstat('12\t4\tsrc/a.ts\n-\t-\tassets/logo.png\n5\t0\tsrc/b.ts\n');
    assert.deepEqual(parsed, { diffAdded: 17, diffDeleted: 4 });
  });

  void it('collects live status and diff counts, hits cache within TTL, and invalidates on index change', () => {
    const root = makeTempDir('agy-hud-git-live-');
    withIsolatedGitEnv(root, () => {
      const cliHome = path.join(root, 'cli-home');
      const repo = path.join(root, 'repo');
      mkdirSync(repo, { recursive: true });
      runGit(repo, ['init', '-b', 'main']);
      writeFileSync(path.join(repo, 'app.ts'), 'line1\nline2\n', 'utf8');
      runGit(repo, ['add', 'app.ts']);
      runGit(repo, ['commit', '-m', 'init']);

      writeFileSync(path.join(repo, 'app.ts'), 'line1\nline2-edited\nline3\n', 'utf8');
      writeFileSync(path.join(repo, 'extra.ts'), 'untracked\n', 'utf8');

      const t0 = 1_780_000_000_000;
      const first = detectGitStatus(cliHome, repo, undefined, { nowMs: t0, timeoutMs: 5_000 });
      assert.equal(first.branch, 'main');
      assert.equal(first.dirty, true);
      assert.equal(first.changedFiles, 2);
      assert.equal(first.modified, 1);
      assert.equal(first.untracked, 1);
      assert.equal(first.diffAdded, 3);
      assert.equal(first.diffDeleted, 1);

      const cacheDir = path.join(cliHome, 'cache');
      const gitCaches = readdirSync(cacheDir).filter((f) => f.startsWith('agy_hud_git_'));
      assert.equal(gitCaches.length, 1);

      // Within TTL and unchanged HEAD/index -> cache hit returns prior snapshot even if a new untracked file appears.
      writeFileSync(path.join(repo, 'extra2.ts'), 'cached\n', 'utf8');
      const warmHit = detectGitStatus(cliHome, repo, undefined, { nowMs: t0 + 500, timeoutMs: 5_000 });
      assert.equal(warmHit.untracked, 1);

      // Staging mutates .git/index -> invalidates immediately even within TTL.
      runGit(repo, ['add', 'extra.ts']);
      const afterStage = detectGitStatus(cliHome, repo, undefined, { nowMs: t0 + 600, timeoutMs: 5_000 });
      assert.equal(afterStage.staged, 1);
      assert.equal(afterStage.untracked, 1);

      // Advancing past TTL refreshes again.
      writeFileSync(path.join(repo, 'extra3.ts'), 'after-ttl\n', 'utf8');
      const afterTtl = detectGitStatus(cliHome, repo, undefined, {
        nowMs: t0 + 600 + GIT_CACHE_TTL_MS + 100,
        timeoutMs: 5_000,
      });
      assert.equal(afterTtl.untracked, 2);
    });
  });

  void it('returns stdin fallback without writing cache outside git repositories', () => {
    const root = makeTempDir('agy-hud-nogit-');
    const cliHome = path.join(root, 'cli-home');
    const plainDir = path.join(root, 'plain');
    mkdirSync(plainDir, { recursive: true });

    assert.equal(findGitRepoRoot(plainDir), null);
    const info = detectGitStatus(cliHome, plainDir, { branch: 'virtual', dirty: true });
    assert.equal(info.branch, 'virtual');
    assert.equal(info.dirty, true);
    assert.equal(existsSync(path.join(cliHome, 'cache')), false);
  });

  void it('hardens git config/env, counts staged deletions, handles unborn edits & HEAD file disambiguation, and degrades on huge HEAD', () => {
    assert.ok(SAFE_GIT_CONFIG_ARGS.includes('core.fsmonitor=false'));
    assert.ok(SAFE_GIT_CONFIG_ARGS.includes('core.quotePath=false'));
    assert.ok(SAFE_GIT_CONFIG_ARGS.includes('status.relativePaths=false'));
    assert.ok(SAFE_GIT_CONFIG_ARGS.some((arg) => arg.startsWith('core.hooksPath=')));
    assert.ok(SAFE_GIT_CONFIG_ARGS.includes('diff.external='));
    assert.ok(SAFE_GIT_CONFIG_ARGS.includes('core.pager=cat'));

    const safeEnv = buildSafeGitEnv('/tmp/work/repo', {
      PATH: '/usr/bin',
      XDG_CONFIG_HOME: '/tmp/xdg',
      GIT_EXTERNAL_DIFF: '/evil/diff.sh',
      GIT_SSH_COMMAND: '/evil/ssh',
      GIT_CONFIG_PARAMETERS: "'core.fsmonitor=evil'",
    });
    assert.equal(safeEnv.GIT_EXTERNAL_DIFF, '');
    assert.equal(safeEnv.GIT_SSH_COMMAND, undefined);
    assert.equal(safeEnv.GIT_CONFIG_PARAMETERS, undefined);
    assert.equal(safeEnv.GIT_CONFIG_NOSYSTEM, undefined);
    assert.equal(safeEnv.GIT_CONFIG_GLOBAL, undefined);
    assert.equal(safeEnv.XDG_CONFIG_HOME, '/tmp/xdg');
    assert.equal(safeEnv.GIT_NO_LAZY_FETCH, '1');
    assert.equal(safeEnv.GIT_ALLOW_PROTOCOL, '');
    assert.equal(safeEnv.GIT_ATTR_NOSYSTEM, '1');
    assert.equal(safeEnv.GIT_CEILING_DIRECTORIES, path.dirname(path.resolve('/tmp/work/repo')));

    // Staged deletion (D.) increments both staged and deleted.
    const stagedDel = parsePorcelainV2Status(
      ['# branch.oid abc1234', '# branch.head main', '1 D. N... 100644 000000 000000 a b gone.ts'].join('\n'),
      'main',
    );
    assert.equal(stagedDel.staged, 1);
    assert.equal(stagedDel.deleted, 1);

    // Unborn HEAD counts both staged additions and subsequent working-tree edits.
    const root = makeTempDir('agy-hud-git-unborn-');
    withIsolatedGitEnv(root, () => {
      const cliHome = path.join(root, 'cli-home');
      const repo = path.join(root, 'repo');
      mkdirSync(repo, { recursive: true });
      runGit(repo, ['init', '-b', 'main']);
      writeFileSync(path.join(repo, 'init.ts'), 'a\nb\nc\n', 'utf8');
      runGit(repo, ['add', 'init.ts']);
      writeFileSync(path.join(repo, 'init.ts'), 'a\nb\nc\nd\n', 'utf8');
      const unbornInfo = detectGitStatus(cliHome, repo, undefined, { nowMs: 1_780_000_000_000, timeoutMs: 5_000 });
      assert.equal(unbornInfo.changedFiles, 1);
      assert.equal(unbornInfo.staged, 1);
      assert.equal(unbornInfo.modified, 1);
      assert.equal(unbornInfo.diffAdded, 4);

      // Existing file named HEAD in repo root must not break `git diff --numstat HEAD --`.
      runGit(repo, ['add', 'init.ts']);
      runGit(repo, ['commit', '-m', 'init']);
      writeFileSync(path.join(repo, 'HEAD'), 'not-a-ref\n', 'utf8');
      writeFileSync(path.join(repo, 'init.ts'), 'a\nb\nc\nd\ne\n', 'utf8');
      const headFileInfo = detectGitStatus(cliHome, repo, undefined, { nowMs: 1_780_000_010_000, timeoutMs: 5_000 });
      assert.equal(headFileInfo.changedFiles, 2);
      assert.equal(headFileInfo.diffAdded, 2);

      // Oversized HEAD metadata degrades gracefully without throwing.
      const bigRepo = path.join(root, 'big-head');
      mkdirSync(path.join(bigRepo, '.git'), { recursive: true });
      writeFileSync(path.join(bigRepo, '.git', 'HEAD'), 'x'.repeat(80_000), 'utf8');
      const degraded = detectGitStatus(cliHome, bigRepo, { branch: 'safe-fallback', dirty: false });
      assert.equal(degraded.branch, 'safe-fallback');
    });
  });

  void it('counts nested untracked files and text lines via --untracked-files=all', () => {
    const root = makeTempDir('agy-hud-git-nested-');
    withIsolatedGitEnv(root, () => {
      const cliHome = path.join(root, 'cli-home');
      const repo = path.join(root, 'repo');
      mkdirSync(repo, { recursive: true });
      runGit(repo, ['init', '-b', 'main']);
      writeFileSync(path.join(repo, 'base.ts'), 'base\n', 'utf8');
      runGit(repo, ['add', 'base.ts']);
      runGit(repo, ['commit', '-m', 'init']);

      const nested = path.join(repo, 'newdir');
      mkdirSync(nested, { recursive: true });
      writeFileSync(path.join(nested, 'a.ts'), 'one\ntwo\n', 'utf8');
      writeFileSync(path.join(nested, 'b.ts'), 'three\n', 'utf8');
      writeFileSync(path.join(nested, 'bin.dat'), Buffer.from([1, 0, 2, 10]));

      const info = detectGitStatus(cliHome, repo, undefined, { nowMs: 1_780_000_000_000, timeoutMs: 5_000 });
      assert.equal(info.dirty, true);
      assert.equal(info.changedFiles, 3);
      assert.equal(info.untracked, 3);
      assert.equal(info.diffAdded, 3);
      assert.equal(info.diffDeleted, 0);
    });
  });

  void it('treats pre-changedFiles cache records as a miss and refreshes them', () => {
    const root = makeTempDir('agy-hud-git-legacy-cache-');
    withIsolatedGitEnv(root, () => {
      const cliHome = path.join(root, 'cli-home');
      const repo = path.join(root, 'repo');
      mkdirSync(repo, { recursive: true });
      runGit(repo, ['init', '-b', 'main']);
      writeFileSync(path.join(repo, 'a.ts'), 'line1\n', 'utf8');
      runGit(repo, ['add', 'a.ts']);
      runGit(repo, ['commit', '-m', 'init']);
      writeFileSync(path.join(repo, 'new.ts'), 'hello\nworld\n', 'utf8');

      const t0 = 1_780_000_000_000;
      const primed = detectGitStatus(cliHome, repo, undefined, { nowMs: t0, timeoutMs: 5_000 });
      assert.equal(primed.changedFiles, 1);

      const cacheDir = path.join(cliHome, 'cache');
      const cacheFile = readdirSync(cacheDir).find((f) => f.startsWith('agy_hud_git_'));
      assert.ok(cacheFile);
      const cachePath = path.join(cacheDir, cacheFile);
      const cachedRecord = JSON.parse(readFileSync(cachePath, 'utf8')) as {
        ts: number;
        head: string;
        indexMtimeMs: number;
        indexSize: number;
        info: Record<string, unknown>;
      };

      // Positive control: a complete cache record with matching HEAD/index/TTL serves a warm hit.
      writeFileSync(path.join(repo, 'new.ts'), 'hello\nworld\nthird\n', 'utf8');
      const warmHit = detectGitStatus(cliHome, repo, undefined, { nowMs: t0 + 50, timeoutMs: 5_000 });
      assert.equal(warmHit.diffAdded, 2);

      // Removing `changedFiles` simulates a pre-v0.1.6 cache record with identical HEAD/index/TTL -> must miss and refresh.
      const { changedFiles: _omit, ...legacyInfo } = cachedRecord.info;
      writeFileSync(cachePath, JSON.stringify({ ...cachedRecord, info: { ...legacyInfo, diffAdded: 0 } }), 'utf8');
      if (process.platform !== 'win32') chmodSync(cachePath, 0o600);

      const refreshed = detectGitStatus(cliHome, repo, undefined, { nowMs: t0 + 100, timeoutMs: 5_000 });
      assert.equal(refreshed.changedFiles, 1);
      assert.equal(refreshed.diffAdded, 3);
    });
  });

  void it('diffs against the empty tree on unborn HEAD without double-counting modified staged files', () => {
    const root = makeTempDir('agy-hud-git-unborn-am-');
    withIsolatedGitEnv(root, () => {
      const cliHome = path.join(root, 'cli-home');
      const repo = path.join(root, 'repo');
      mkdirSync(repo, { recursive: true });
      runGit(repo, ['init', '-b', 'main']);
      writeFileSync(path.join(repo, 'app.ts'), 'one\ntwo\n', 'utf8');
      runGit(repo, ['add', 'app.ts']);
      writeFileSync(path.join(repo, 'app.ts'), 'one\n2\nthree\n', 'utf8');

      const info = detectGitStatus(cliHome, repo, undefined, { nowMs: 1_780_000_000_000, timeoutMs: 5_000 });
      assert.equal(info.changedFiles, 1);
      assert.equal(info.diffAdded, 3);
      assert.equal(info.diffDeleted, 0);
    });
  });

  void it('neutralizes repo-local filter.clean commands during status and diff collection', () => {
    const root = makeTempDir('agy-hud-git-filter-');
    withIsolatedGitEnv(root, () => {
      const cliHome = path.join(root, 'cli-home');
      const repo = path.join(root, 'repo');
      const sentinel = path.join(root, 'filter-ran.txt');
      mkdirSync(repo, { recursive: true });
      runGit(repo, ['init', '-b', 'main']);
      writeFileSync(path.join(repo, '.gitattributes'), '*.txt filter=evil\n', 'utf8');
      writeFileSync(path.join(repo, 'doc.txt'), 'line1\n', 'utf8');
      runGit(repo, ['add', '.gitattributes', 'doc.txt']);
      runGit(repo, ['commit', '-m', 'init']);

      const sentinelCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, 'ran'); process.stdin.pipe(process.stdout);`,
      )}`;
      runGit(repo, ['config', '--local', 'filter.evil.clean', sentinelCmd]);
      writeFileSync(path.join(repo, 'doc.txt'), 'line1\nline2\n', 'utf8');

      // Positive control: raw `git diff` triggers the repo-local clean filter and writes the sentinel.
      runGit(repo, ['diff', '--numstat', 'HEAD', '--']);
      assert.equal(existsSync(sentinel), true);
      rmSync(sentinel);

      const info = detectGitStatus(cliHome, repo, undefined, { nowMs: 1_780_000_000_000, timeoutMs: 5_000 });
      assert.equal(info.changedFiles, 1);
      assert.equal(info.diffAdded, 1);
      assert.equal(existsSync(sentinel), false);
    });
  });

  void it('falls back to --untracked-files=normal on ENOBUFS so tracked changes stay intact', () => {
    const root = makeTempDir('agy-hud-git-enobufs-');
    withIsolatedGitEnv(root, () => {
      const cliHome = path.join(root, 'cli-home');
      const repo = path.join(root, 'repo');
      mkdirSync(repo, { recursive: true });
      runGit(repo, ['init', '-b', 'main']);
      writeFileSync(path.join(repo, 'tracked.ts'), 'a\nb\n', 'utf8');
      runGit(repo, ['add', 'tracked.ts']);
      runGit(repo, ['commit', '-m', 'init']);

      writeFileSync(path.join(repo, 'tracked.ts'), 'a\nb\nc\n', 'utf8');
      const bigDir = path.join(repo, 'many-untracked');
      mkdirSync(bigDir, { recursive: true });
      for (let i = 0; i < 40; i += 1) {
        writeFileSync(path.join(bigDir, `item-${String(i).padStart(3, '0')}.txt`), 'x\n', 'utf8');
      }

      // With generous maxBuffer, --untracked-files=all enumerates all 40 files + tracked.ts.
      const full = detectGitStatus(cliHome, repo, undefined, { nowMs: 1_780_000_000_000, timeoutMs: 5_000 });
      assert.equal(full.changedFiles, 41);

      // Tight maxBuffer overflows --untracked-files=all (~1.2 KiB) but fits --untracked-files=normal (~220 B).
      const degraded = detectGitStatus(cliHome, repo, undefined, {
        nowMs: 1_780_000_010_000,
        timeoutMs: 5_000,
        maxBuffer: 512,
      });
      assert.equal(degraded.dirty, true);
      assert.equal(degraded.changedFiles, 2);
      assert.equal(degraded.modified, 1);
      assert.equal(degraded.diffAdded, 1);
    });
  });

  void it('caches degraded fallback within TTL when git status fails so ticks do not storm', () => {
    const root = makeTempDir('agy-hud-git-degraded-cache-');
    const cliHome = path.join(root, 'cli-home');
    const brokenRepo = path.join(root, 'broken');
    mkdirSync(path.join(brokenRepo, '.git'), { recursive: true });
    writeFileSync(path.join(brokenRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

    const t0 = 1_780_000_000_000;
    const first = detectGitStatus(
      cliHome,
      brokenRepo,
      { branch: 'main', dirty: true },
      { nowMs: t0, timeoutMs: 5_000 },
    );
    assert.equal(first.branch, 'main');
    assert.equal(first.dirty, true);

    const cacheDir = path.join(cliHome, 'cache');
    const cacheFile = readdirSync(cacheDir).find((f) => f.startsWith('agy_hud_git_'));
    assert.ok(cacheFile);
    const stored = JSON.parse(readFileSync(path.join(cacheDir, cacheFile), 'utf8')) as { degraded?: boolean };
    assert.equal(stored.degraded, true);

    // Subsequent tick within TTL serves fallback directly from degraded cache without requiring valid git status.
    const second = detectGitStatus(
      cliHome,
      brokenRepo,
      { branch: 'main', dirty: false },
      { nowMs: t0 + 100, timeoutMs: 5_000 },
    );
    assert.equal(second.branch, 'main');
    assert.equal(second.dirty, false);
  });
});
