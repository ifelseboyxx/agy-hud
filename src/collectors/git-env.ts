import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { getErrCode } from '../core/guards.ts';

const GIT_CMD_MAX_BUFFER: number = 4 * 1024 * 1024;
const NULL_DEVICE: string = os.platform() === 'win32' ? 'NUL' : '/dev/null';
const REPO_COMMAND_CONFIG_PATTERN = '^(filter|diff)\\..*\\.(clean|process|smudge|textconv|command)$';

export const SAFE_GIT_CONFIG_ARGS: readonly string[] = [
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
  '--numstat',
  '--no-ext-diff',
  '--no-textconv',
  '--no-relative',
  '--ignore-submodules=all',
];

const SAFE_GIT_ENV_KEYS: readonly string[] = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'ComSpec',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
];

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
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_EXTERNAL_DIFF: '',
    GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(repoRoot)),
  };
  for (const key of SAFE_GIT_ENV_KEYS) {
    const val = baseEnv[key];
    if (val !== undefined) {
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

  const keys = new Set<string>();
  for (const entry of (res.stdout ?? '').split('\0')) {
    const key = entry.split('\n')[0]?.trim() ?? '';
    if (key.length > 0) keys.add(key);
  }
  if (keys.size === 0) return baseEnv;

  const nextEnv: NodeJS.ProcessEnv = { ...baseEnv };
  let idx = 0;
  for (const key of keys) {
    nextEnv[`GIT_CONFIG_KEY_${String(idx)}`] = key;
    nextEnv[`GIT_CONFIG_VALUE_${String(idx)}`] = '';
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
