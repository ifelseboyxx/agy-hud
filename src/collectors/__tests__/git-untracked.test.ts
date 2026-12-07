import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { countBufferLines, countUntrackedLines, extractUntrackedPaths, unquoteGitPath } from '../git-untracked.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

void describe('git untracked helpers', () => {
  void it('unquotes C-escaped git paths including UTF-8 octal bytes and non-BMP characters', () => {
    assert.equal(unquoteGitPath('plain.ts'), 'plain.ts');
    assert.equal(unquoteGitPath('"dir/a b.ts"'), 'dir/a b.ts');
    assert.equal(unquoteGitPath('"\\344\\270\\255\\346\\226\\207.txt"'), '中文.txt');
    const nonBmp = String.fromCodePoint(0x20000);
    assert.equal(unquoteGitPath(`"tab\\t${nonBmp}.txt"`), `tab\t${nonBmp}.txt`);
  });

  void it('extracts file paths from porcelain v2 output while skipping directories and tracked rows', () => {
    const sample = ['1 .M N... 100644 100644 100644 a b tracked.ts', '? a.ts', '? "b c.ts"', '? dir/'].join('\n');
    assert.deepEqual(extractUntrackedPaths(sample), ['a.ts', 'b c.ts']);
  });

  void it('matches git diff newline semantics and ignores empty or binary buffers', () => {
    assert.equal(countBufferLines(Buffer.from('')), 0);
    assert.equal(countBufferLines(Buffer.from('one')), 1);
    assert.equal(countBufferLines(Buffer.from('one\n')), 1);
    assert.equal(countBufferLines(Buffer.from('one\ntwo')), 2);
    assert.equal(countBufferLines(Buffer.from('one\ntwo\n')), 2);
    assert.equal(countBufferLines(Buffer.from([0x61, 0x00, 0x0a, 0x62])), 0);
  });

  void it('counts regular untracked text files including ..-prefixed names', () => {
    const root = makeTempDir('agy-hud-untracked-ok-');
    writeFileSync(path.join(root, 'ok.ts'), 'a\nb\nc\n');
    writeFileSync(path.join(root, '..env'), 'KEY=1\n');
    assert.equal(countUntrackedLines(root, ['ok.ts', '..env']), 4);
  });

  void it('skips binary untracked files containing NUL bytes', () => {
    const root = makeTempDir('agy-hud-untracked-bin-');
    writeFileSync(path.join(root, 'ok.ts'), 'a\nb\n');
    writeFileSync(path.join(root, 'bin.dat'), Buffer.from([1, 0, 2, 10]));

    assert.equal(countUntrackedLines(root, ['ok.ts']), 2);
    assert.equal(countUntrackedLines(root, ['ok.ts', 'bin.dat']), 2);
  });

  void it('skips oversized untracked files above 256 KiB', () => {
    const root = makeTempDir('agy-hud-untracked-big-');
    writeFileSync(path.join(root, 'ok.ts'), 'a\nb\n');
    writeFileSync(path.join(root, 'big.txt'), 'x\n'.repeat(200_000));

    assert.equal(countUntrackedLines(root, ['ok.ts']), 2);
    assert.equal(countUntrackedLines(root, ['ok.ts', 'big.txt']), 2);
  });

  void it('refuses relative path traversal outside the repository', () => {
    const sandbox = makeTempDir('agy-hud-untracked-rel-');
    const root = path.join(sandbox, 'repo');
    const outsideDir = path.join(sandbox, 'outside');
    mkdirSync(root);
    mkdirSync(outsideDir);
    const outside = path.join(outsideDir, 'secret.txt');
    writeFileSync(path.join(root, 'ok.ts'), 'a\nb\n');
    writeFileSync(outside, 'secret1\nsecret2\n');

    assert.equal(countUntrackedLines(root, ['ok.ts']), 2);
    assert.equal(countUntrackedLines(root, ['ok.ts', path.relative(root, outside)]), 2);
  });

  void it('refuses absolute paths outside the repository', () => {
    const sandbox = makeTempDir('agy-hud-untracked-abs-');
    const root = path.join(sandbox, 'repo');
    const outsideDir = path.join(sandbox, 'outside');
    mkdirSync(root);
    mkdirSync(outsideDir);
    const outside = path.join(outsideDir, 'secret.txt');
    writeFileSync(path.join(root, 'ok.ts'), 'a\nb\n');
    writeFileSync(outside, 'secret1\nsecret2\n');

    assert.equal(countUntrackedLines(root, ['ok.ts']), 2);
    assert.equal(countUntrackedLines(root, ['ok.ts', path.resolve(outside)]), 2);
  });

  void it('refuses file symlinks escaping the repository', (t) => {
    if (process.platform === 'win32') {
      t.skip('symlinks require elevated privileges on win32');
      return;
    }
    const sandbox = makeTempDir('agy-hud-untracked-filelink-');
    const root = path.join(sandbox, 'repo');
    const outsideDir = path.join(sandbox, 'outside');
    mkdirSync(root);
    mkdirSync(outsideDir);
    const outside = path.join(outsideDir, 'secret.txt');
    writeFileSync(path.join(root, 'ok.ts'), 'a\nb\n');
    writeFileSync(outside, 'secret1\nsecret2\n');
    symlinkSync(outside, path.join(root, 'link.txt'));

    assert.equal(countUntrackedLines(root, ['ok.ts']), 2);
    assert.equal(countUntrackedLines(root, ['ok.ts', 'link.txt']), 2);
  });

  void it('refuses directory symlinks escaping the repository', (t) => {
    if (process.platform === 'win32') {
      t.skip('symlinks require elevated privileges on win32');
      return;
    }
    const sandbox = makeTempDir('agy-hud-untracked-dirlink-');
    const root = path.join(sandbox, 'repo');
    const outsideDir = path.join(sandbox, 'outside');
    mkdirSync(root);
    mkdirSync(outsideDir);
    const outside = path.join(outsideDir, 'secret.txt');
    writeFileSync(path.join(root, 'ok.ts'), 'a\nb\n');
    writeFileSync(outside, 'secret1\nsecret2\n');
    symlinkSync(outsideDir, path.join(root, 'dirlink'));

    assert.equal(countUntrackedLines(root, ['ok.ts']), 2);
    assert.equal(countUntrackedLines(root, ['ok.ts', 'dirlink/secret.txt']), 2);
  });

  void it('caps untracked line counting at 50 files', () => {
    const root = makeTempDir('agy-hud-untracked-file-cap-');
    const paths: string[] = [];
    for (let i = 0; i < 60; i += 1) {
      const name = `file-${String(i)}.txt`;
      writeFileSync(path.join(root, name), 'line\n');
      paths.push(name);
    }
    assert.equal(countUntrackedLines(root, paths), 50);
  });

  void it('caps untracked line counting at 2 MiB total bytes', () => {
    const root = makeTempDir('agy-hud-untracked-byte-cap-');
    const chunk = `${'a'.repeat(249)}\n`.repeat(1000);
    const paths: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const name = `chunk-${String(i)}.txt`;
      writeFileSync(path.join(root, name), chunk);
      paths.push(name);
    }
    assert.equal(countUntrackedLines(root, paths), 8_000);
  });

  void it('caps inspected entries at 200 even when leading entries are missing', () => {
    const root = makeTempDir('agy-hud-untracked-entry-cap-');
    writeFileSync(path.join(root, 'tail.txt'), 'one\ntwo\n');

    const underCap = [...Array.from({ length: 199 }, (_, i) => `missing-${String(i)}.txt`), 'tail.txt'];
    assert.equal(countUntrackedLines(root, underCap), 2);

    const overCap = [...Array.from({ length: 200 }, (_, i) => `missing-${String(i)}.txt`), 'tail.txt'];
    assert.equal(countUntrackedLines(root, overCap), 0);
  });

  void it('stops scanning immediately when deadlineMs is already expired', () => {
    const root = makeTempDir('agy-hud-untracked-deadline-');
    writeFileSync(path.join(root, 'ok.ts'), 'a\nb\n');

    assert.equal(countUntrackedLines(root, ['ok.ts'], Date.now() + 5_000), 2);
    assert.equal(countUntrackedLines(root, ['ok.ts'], 0), 0);
  });
});
