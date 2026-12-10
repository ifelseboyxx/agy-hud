import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { detectGitStatus } from '../src/collectors/git.ts';

const GIT_TIMEOUT_MS = 10_000;
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: readonly string[], extraEnv?: Readonly<Record<string, string | undefined>>): void {
  const res = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    timeout: GIT_TIMEOUT_MS,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_GLOBAL: NULL_DEVICE,
      GIT_CONFIG_NOSYSTEM: '1',
      ...extraEnv,
    },
  });
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
}

function withEnvOverrides<T>(overrides: Readonly<Record<string, string | undefined>>, fn: () => T): T {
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

function initCleanRepo(root: string): string {
  const repo = path.join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  runGit(repo, ['init', '-b', 'main']);
  writeFileSync(path.join(repo, 'base.txt'), 'base\n', 'utf8');
  runGit(repo, ['add', 'base.txt']);
  runGit(repo, ['commit', '-m', 'init']);
  return repo;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

void describe('collectors/git global and system gitconfig handling', () => {
  void it('honors core.excludesfile from ~/.gitconfig', () => {
    const root = makeTempDir('agy-hud-git-home-');
    const repo = initCleanRepo(root);
    const fakeHome = path.join(root, 'home');
    const globalIgnore = path.join(fakeHome, '.gitignore_global');
    const globalConfig = path.join(fakeHome, '.gitconfig');
    mkdirSync(fakeHome, { recursive: true });

    writeFileSync(globalIgnore, '.npmrc\n', 'utf8');
    runGit(repo, ['config', '--file', globalConfig, 'core.excludesfile', globalIgnore.replace(/\\/g, '/')]);
    writeFileSync(
      path.join(repo, '.npmrc'),
      'registry=https://example.invalid\n//example.invalid/:_authToken=redacted\n',
      'utf8',
    );

    // Positive control: disabled global config reports .npmrc as 1 untracked file (+2 lines).
    const withoutGlobal = withEnvOverrides(
      {
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
        GIT_CONFIG_GLOBAL: NULL_DEVICE,
        GIT_CONFIG_NOSYSTEM: '1',
      },
      () => detectGitStatus(undefined, repo, undefined, { timeoutMs: GIT_TIMEOUT_MS }),
    );
    assert.equal(withoutGlobal.dirty, true);
    assert.equal(withoutGlobal.changedFiles, 1);
    assert.equal(withoutGlobal.untracked, 1);
    assert.equal(withoutGlobal.diffAdded, 2);

    const fromHomeConfig = withEnvOverrides(
      {
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
        GIT_CONFIG_GLOBAL: undefined,
        GIT_CONFIG_NOSYSTEM: '1',
      },
      () => detectGitStatus(undefined, repo, undefined, { timeoutMs: GIT_TIMEOUT_MS }),
    );
    assert.equal(fromHomeConfig.dirty, false);
    assert.equal(fromHomeConfig.changedFiles, 0);
    assert.equal(fromHomeConfig.diffAdded, 0);
  });

  void it('honors core.excludesfile from explicit GIT_CONFIG_GLOBAL', () => {
    const root = makeTempDir('agy-hud-git-explicit-');
    const repo = initCleanRepo(root);
    const emptyHome = path.join(root, 'empty-home');
    const globalIgnore = path.join(root, 'explicit-ignore');
    const globalConfig = path.join(root, 'explicit-gitconfig');
    mkdirSync(emptyHome, { recursive: true });

    writeFileSync(globalIgnore, '.npmrc\n', 'utf8');
    runGit(repo, ['config', '--file', globalConfig, 'core.excludesfile', globalIgnore.replace(/\\/g, '/')]);
    writeFileSync(path.join(repo, '.npmrc'), 'line1\nline2\n', 'utf8');

    // Positive control: disabled global config reports .npmrc as untracked.
    const withoutGlobal = withEnvOverrides(
      {
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        XDG_CONFIG_HOME: path.join(emptyHome, '.config'),
        GIT_CONFIG_GLOBAL: NULL_DEVICE,
        GIT_CONFIG_NOSYSTEM: '1',
      },
      () => detectGitStatus(undefined, repo, undefined, { timeoutMs: GIT_TIMEOUT_MS }),
    );
    assert.equal(withoutGlobal.changedFiles, 1);

    const fromExplicit = withEnvOverrides(
      {
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        XDG_CONFIG_HOME: path.join(emptyHome, '.config'),
        GIT_CONFIG_GLOBAL: globalConfig,
        GIT_CONFIG_NOSYSTEM: '1',
      },
      () => detectGitStatus(undefined, repo, undefined, { timeoutMs: GIT_TIMEOUT_MS }),
    );
    assert.equal(fromExplicit.dirty, false);
    assert.equal(fromExplicit.changedFiles, 0);
  });

  void it('honors $XDG_CONFIG_HOME/git/ignore fallback', () => {
    const root = makeTempDir('agy-hud-git-xdg-ign-');
    const repo = initCleanRepo(root);
    const emptyHome = path.join(root, 'empty-home');
    const xdgDir = path.join(root, 'xdg');
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(path.join(xdgDir, 'git'), { recursive: true });
    writeFileSync(path.join(repo, 'xdg-default.local'), 'line1\nline2\n', 'utf8');

    // Positive control: empty XDG dir reports xdg-default.local as untracked.
    const withoutIgnore = withEnvOverrides(
      {
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        XDG_CONFIG_HOME: path.join(emptyHome, '.config'),
        GIT_CONFIG_GLOBAL: NULL_DEVICE,
        GIT_CONFIG_NOSYSTEM: '1',
      },
      () => detectGitStatus(undefined, repo, undefined, { timeoutMs: GIT_TIMEOUT_MS }),
    );
    assert.equal(withoutIgnore.changedFiles, 1);

    writeFileSync(path.join(xdgDir, 'git', 'ignore'), 'xdg-default.local\n', 'utf8');
    const fromXdgIgnore = withEnvOverrides(
      {
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        XDG_CONFIG_HOME: xdgDir,
        GIT_CONFIG_GLOBAL: NULL_DEVICE,
        GIT_CONFIG_NOSYSTEM: '1',
      },
      () => detectGitStatus(undefined, repo, undefined, { timeoutMs: GIT_TIMEOUT_MS }),
    );
    assert.equal(fromXdgIgnore.dirty, false);
    assert.equal(fromXdgIgnore.changedFiles, 0);
  });

  void it('honors $XDG_CONFIG_HOME/git/config core.excludesfile', () => {
    const root = makeTempDir('agy-hud-git-xdg-cfg-');
    const repo = initCleanRepo(root);
    const emptyHome = path.join(root, 'empty-home');
    const xdgDir = path.join(root, 'xdg');
    const xdgIgnoreFile = path.join(root, 'xdg-excludes');
    mkdirSync(emptyHome, { recursive: true });
    mkdirSync(path.join(xdgDir, 'git'), { recursive: true });

    writeFileSync(xdgIgnoreFile, 'xdg-config.local\n', 'utf8');
    runGit(repo, [
      'config',
      '--file',
      path.join(xdgDir, 'git', 'config'),
      'core.excludesfile',
      xdgIgnoreFile.replace(/\\/g, '/'),
    ]);
    writeFileSync(path.join(repo, 'xdg-config.local'), 'line1\n', 'utf8');

    // Positive control: disabled global config reports xdg-config.local as untracked.
    const withoutConfig = withEnvOverrides(
      {
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        XDG_CONFIG_HOME: xdgDir,
        GIT_CONFIG_GLOBAL: NULL_DEVICE,
        GIT_CONFIG_NOSYSTEM: '1',
      },
      () => detectGitStatus(undefined, repo, undefined, { timeoutMs: GIT_TIMEOUT_MS }),
    );
    assert.equal(withoutConfig.changedFiles, 1);

    const fromXdgConfig = withEnvOverrides(
      {
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        XDG_CONFIG_HOME: xdgDir,
        GIT_CONFIG_GLOBAL: undefined,
        GIT_CONFIG_NOSYSTEM: '1',
      },
      () => detectGitStatus(undefined, repo, undefined, { timeoutMs: GIT_TIMEOUT_MS }),
    );
    assert.equal(fromXdgConfig.dirty, false);
    assert.equal(fromXdgConfig.changedFiles, 0);
  });

  void it('honors core.excludesfile from GIT_CONFIG_SYSTEM', () => {
    const root = makeTempDir('agy-hud-git-system-');
    const repo = initCleanRepo(root);
    const emptyHome = path.join(root, 'empty-home');
    const systemConfig = path.join(root, 'system-gitconfig');
    const systemIgnore = path.join(root, 'system-ignore');
    mkdirSync(emptyHome, { recursive: true });

    writeFileSync(systemIgnore, 'sys.local\n', 'utf8');
    runGit(repo, ['config', '--file', systemConfig, 'core.excludesfile', systemIgnore.replace(/\\/g, '/')]);
    writeFileSync(path.join(repo, 'sys.local'), 'line1\nline2\n', 'utf8');

    // Positive control: GIT_CONFIG_NOSYSTEM=1 disables system excludes.
    const withoutSystem = withEnvOverrides(
      {
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        XDG_CONFIG_HOME: path.join(emptyHome, '.config'),
        GIT_CONFIG_GLOBAL: NULL_DEVICE,
        GIT_CONFIG_SYSTEM: systemConfig,
        GIT_CONFIG_NOSYSTEM: '1',
      },
      () => detectGitStatus(undefined, repo, undefined, { timeoutMs: GIT_TIMEOUT_MS }),
    );
    assert.equal(withoutSystem.changedFiles, 1);
    assert.equal(withoutSystem.diffAdded, 2);

    const withSystem = withEnvOverrides(
      {
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        XDG_CONFIG_HOME: path.join(emptyHome, '.config'),
        GIT_CONFIG_GLOBAL: NULL_DEVICE,
        GIT_CONFIG_SYSTEM: systemConfig,
        GIT_CONFIG_NOSYSTEM: undefined,
      },
      () => detectGitStatus(undefined, repo, undefined, { timeoutMs: GIT_TIMEOUT_MS }),
    );
    assert.equal(withSystem.dirty, false);
    assert.equal(withSystem.changedFiles, 0);
  });

  void it('neutralizes global filter commands with required=true without dropping diff counts', () => {
    const root = makeTempDir('agy-hud-git-filter-');
    const repo = initCleanRepo(root);
    const fakeHome = path.join(root, 'home');
    const globalConfig = path.join(fakeHome, '.gitconfig');
    const liveMarker = path.join(root, 'live-filter-ran');
    const blockedMarker = path.join(root, 'blocked-filter-ran');
    mkdirSync(fakeHome, { recursive: true });

    writeFileSync(path.join(repo, '.gitattributes'), '*.txt filter=reqfilt\n', 'utf8');
    runGit(repo, ['add', '.gitattributes']);
    runGit(repo, ['commit', '-m', 'add gitattributes']);
    writeFileSync(path.join(repo, 'base.txt'), 'base\nnext\n', 'utf8');

    // Positive control: prove the global filter actually executes under un-neutralized git.
    const liveConfig = path.join(root, 'live-gitconfig');
    runGit(repo, [
      'config',
      '--file',
      liveConfig,
      'filter.reqfilt.clean',
      `sh -c "touch '${liveMarker.replace(/\\/g, '/')}' && cat"`,
    ]);
    runGit(repo, ['diff', '--numstat', 'HEAD', '--'], {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      GIT_CONFIG_GLOBAL: liveConfig,
      GIT_CONFIG_NOSYSTEM: '1',
    });
    assert.equal(existsSync(liveMarker), true);

    runGit(repo, [
      'config',
      '--file',
      globalConfig,
      'filter.reqfilt.clean',
      `sh -c "touch '${blockedMarker.replace(/\\/g, '/')}' && cat"`,
    ]);
    runGit(repo, ['config', '--file', globalConfig, 'filter.reqfilt.required', 'true']);

    const info = withEnvOverrides(
      {
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
        GIT_CONFIG_GLOBAL: undefined,
        GIT_CONFIG_NOSYSTEM: '1',
      },
      () => detectGitStatus(undefined, repo, undefined, { timeoutMs: GIT_TIMEOUT_MS }),
    );
    assert.equal(info.changedFiles, 1);
    assert.equal(info.diffAdded, 1);
    assert.equal(existsSync(blockedMarker), false);
  });

  void it('deduplicates driver keys up to the 256-entry cap and fails closed at 257 entries', () => {
    const root = makeTempDir('agy-hud-git-cap-');
    const repo = initCleanRepo(root);
    const fakeHome = path.join(root, 'home');
    mkdirSync(fakeHome, { recursive: true });
    writeFileSync(path.join(repo, 'base.txt'), 'base\nnext\n', 'utf8');
    const env = {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
      GIT_CONFIG_GLOBAL: NULL_DEVICE,
      GIT_CONFIG_NOSYSTEM: '1',
    };

    // 128 distinct filters (= 256 neutralized entries) plus duplicate f0 entries stay within cap.
    const atCap = `${Array.from({ length: 128 }, (_, i) => `[filter "f${String(i)}"]\n\tclean = cat\n`).join('')}[filter "f0"]\n\tclean = cat\n`;
    appendFileSync(path.join(repo, '.git', 'config'), `\n${atCap}`, 'utf8');
    const pass256 = withEnvOverrides(env, () =>
      detectGitStatus(undefined, repo, undefined, { timeoutMs: GIT_TIMEOUT_MS }),
    );
    assert.equal(pass256.changedFiles, 1);
    assert.equal(pass256.diffAdded, 1);

    // Adding 1 more distinct driver key pushes neutralized entries to 257 -> fails closed to fallback.
    appendFileSync(path.join(repo, '.git', 'config'), '[diff "d0"]\n\tcommand = cat\n', 'utf8');
    const degraded = withEnvOverrides(env, () =>
      detectGitStatus(undefined, repo, { branch: 'main', dirty: false }, { timeoutMs: GIT_TIMEOUT_MS }),
    );
    assert.equal(degraded.branch, 'main');
    assert.equal(degraded.changedFiles, undefined);
  });

  void it('ignores global color.diff=always when counting tracked diff lines', () => {
    const root = makeTempDir('agy-hud-git-color-');
    const repo = initCleanRepo(root);
    const fakeHome = path.join(root, 'home');
    mkdirSync(fakeHome, { recursive: true });

    writeFileSync(path.join(repo, 'base.txt'), 'base\nnext\n', 'utf8');
    runGit(repo, ['config', '--file', path.join(fakeHome, '.gitconfig'), 'color.diff', 'always']);

    const info = withEnvOverrides(
      {
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
        GIT_CONFIG_GLOBAL: undefined,
        GIT_CONFIG_NOSYSTEM: '1',
      },
      () => detectGitStatus(undefined, repo, undefined, { timeoutMs: GIT_TIMEOUT_MS }),
    );
    assert.equal(info.changedFiles, 1);
    assert.equal(info.diffAdded, 1);
  });
});
