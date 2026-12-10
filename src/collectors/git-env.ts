import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { getErrCode } from '../core/guards.ts';

const GIT_CMD_MAX_BUFFER: number = 4 * 1024 * 1024;
const MAX_NEUTRALIZED_CONFIG_ENTRIES = 256;
const NULL_DEVICE: string = os.platform() === 'win32' ? 'NUL' : '/dev/null';
// Cross-repo sync: driver neutralization pattern and cap stay aligned with claude-hud src/collectors/git.ts.
const REPO_COMMAND_CONFIG_PATTERN = '^(filter|diff)\\..*\\.(clean|process|smudge|textconv|command)$';
const FILTER_DRIVER_RE = /^filter\.(.+)\.(?:clean|process|smudge)$/;

export const SAFE_GIT_CONFIG_ARGS: readonly string[] = [
  '--no-pager',
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.untrackedCache=false',
  '-c',
  'core.quotePath=false',
  '-c',
  'status.relativePaths=false',
  '-c',
  `core.hooksPath=${NULL_DEVICE}`,
  '-c',
  'diff.external=',
  '-c',
  'core.pager=cat',
];

export const SAFE_GIT_DIFF_FLAGS: readonly string[] = [
  '--no-color',
  '--numstat',
  '--no-ext-diff',
  '--no-textconv',
  '--no-relative',
  '--ignore-submodules=all',
];

const SAFE_GIT_ENV_UPPER_KEYS = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'XDG_CONFIG_HOME',
  'SYSTEMROOT',
  'COMSPEC',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
]);

export interface GitCmdResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly errorCode?: string;
}

export function buildSafeGitEnv(repoRoot: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_EXTERNAL_DIFF: '',
    GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(repoRoot)),
  };
  for (const [key, val] of Object.entries(baseEnv)) {
    if (val !== undefined && SAFE_GIT_ENV_UPPER_KEYS.has(key.toUpperCase())) {
      env[key] = val;
    }
  }
  return env;
}

export function buildNeutralizedGitEnv(
  repoRoot: string,
  baseEnv: NodeJS.ProcessEnv,
  timeoutMs: number,
): NodeJS.ProcessEnv | null {
  const res = spawnSync(
    'git',
    [
      ...SAFE_GIT_CONFIG_ARGS,
      'config',
      '--includes',
      '--null',
      '--name-only',
      '--get-regexp',
      REPO_COMMAND_CONFIG_PATTERN,
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: GIT_CMD_MAX_BUFFER,
      windowsHide: true,
      env: baseEnv,
    },
  );
  if (res.error) return null;
  if (res.status === 1) return baseEnv;
  if (res.status !== 0) return null;

  const overrides = new Map<string, string>();
  for (const entry of (res.stdout ?? '').split('\0')) {
    const key = entry.split('\n')[0]?.trim() ?? '';
    if (key.length === 0) continue;
    overrides.set(key, '');
    const filterMatch = FILTER_DRIVER_RE.exec(key);
    if (filterMatch?.[1] !== undefined) {
      overrides.set(`filter.${filterMatch[1]}.required`, 'false');
    }
    if (overrides.size > MAX_NEUTRALIZED_CONFIG_ENTRIES) return null;
  }
  if (overrides.size === 0) return baseEnv;

  const nextEnv: NodeJS.ProcessEnv = { ...baseEnv };
  let idx = 0;
  for (const [key, value] of overrides) {
    nextEnv[`GIT_CONFIG_KEY_${String(idx)}`] = key;
    nextEnv[`GIT_CONFIG_VALUE_${String(idx)}`] = value;
    idx += 1;
  }
  nextEnv.GIT_CONFIG_COUNT = String(idx);
  return nextEnv;
}

export function runGitCmd(
  repoRoot: string,
  args: readonly string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  options?: { readonly input?: string; readonly maxBuffer?: number },
): GitCmdResult {
  const res = spawnSync('git', [...SAFE_GIT_CONFIG_ARGS, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: options?.maxBuffer ?? GIT_CMD_MAX_BUFFER,
    input: options?.input ?? '',
    windowsHide: true,
    env,
  });
  const errorCode = res.error ? getErrCode(res.error) : undefined;
  return {
    ok: !res.error && res.status === 0,
    stdout: res.stdout ?? '',
    ...(errorCode !== undefined ? { errorCode } : {}),
  };
}
