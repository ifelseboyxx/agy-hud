import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { PROC_CACHE_FILE, PROC_LOCK_FILE } from '../core/cache-registry.ts';
import { isPidAlive, withFileLocksSync } from '../core/file-lock.ts';
import { PRIVATE_FILE_MODE, readRegularJsonObjectSync, writeJsonAtomicSync } from '../core/fs-utils.ts';
import { isFiniteNum, isPlainObject, resolveRemainingBudgetMs } from '../core/guards.ts';
import { resolveCliSubdirFile } from '../core/safe-path.ts';

const MAX_ANCESTOR_HOPS = 8;
const PROC_CACHE_VERSION = 2;
const MAX_CACHE_ENTRIES = 64;
const POSIX_PS_TIMEOUT_MS = 300;
const WIN32_PS_TIMEOUT_MS = 800;
const PROC_CACHE_LOCK_TIMEOUT_MS = 25;

const SHELL_AND_NODE_WRAPPERS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ksh',
  'csh',
  'tcsh',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'node',
  'node.exe',
]);

export interface AgyProcFlags {
  bypass: boolean;
  cliMode: string;
}

export interface AgyProcessInfo extends AgyProcFlags {
  agyPid: number | null;
}

export interface AncestorProcSample {
  pid: number;
  ppid: number;
  comm: string;
  args: string;
  tokens?: readonly string[];
}

export interface DetectAgyProcessOptions {
  platform?: NodeJS.Platform;
  startPid?: number;
  knownLiveAgyPid?: number | null;
  readProc?: (pid: number) => AncestorProcSample | null;
  readWin32Ancestors?: (startPid: number) => AncestorProcSample[] | null;
  isAlive?: (pid: number) => boolean;
  nowMs?: number;
  deadlineMs?: number;
}

interface CachedPpidEntry {
  agyPid: number | null;
  bypass: boolean;
  cliMode: string;
  updatedAtMs: number;
}

interface CachedAgyEntry {
  bypass: boolean;
  cliMode: string;
  updatedAtMs: number;
}

interface ProcCacheStore {
  v: 2;
  byPpid: Record<string, CachedPpidEntry>;
  byAgyPid: Record<string, CachedAgyEntry>;
}

function emptyProcCache(): ProcCacheStore {
  return { v: PROC_CACHE_VERSION, byPpid: {}, byAgyPid: {} };
}

function normalizeExeName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  const base = path.win32.basename(trimmed).toLowerCase();
  return base.startsWith('-') ? base.slice(1) : base;
}

function isAgyBinaryName(exe: string): boolean {
  return exe === 'agy' || exe === 'agy.exe';
}

function splitShellTokens(cmdline: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | '' = '';
  let escaped = false;

  for (let i = 0; i < cmdline.length; i += 1) {
    const ch = cmdline[i];
    if (ch === undefined) continue;
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      const next = cmdline[i + 1];
      if (next === ' ' || next === '\t' || next === '"' || next === "'" || next === '\\') {
        escaped = true;
        continue;
      }
    }
    if ((ch === '"' || ch === "'") && (quote === '' || quote === ch)) {
      quote = quote === '' ? ch : '';
      continue;
    }
    if (/\s/.test(ch) && quote === '') {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function extractAgyTokens(tokens: readonly string[], comm = ''): AgyProcFlags | null {
  const commExe = normalizeExeName(comm);
  const argvExe = normalizeExeName(tokens[0] ?? '');
  if (SHELL_AND_NODE_WRAPPERS.has(commExe) || SHELL_AND_NODE_WRAPPERS.has(argvExe)) {
    return null;
  }
  if (!isAgyBinaryName(commExe) && !isAgyBinaryName(argvExe)) {
    return null;
  }
  const hasBypass = tokens.includes('--dangerously-skip-permissions');
  let cliMode = '';
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    if (tok.startsWith('--mode=')) {
      cliMode = tok.slice('--mode='.length);
    } else if (tok === '--mode') {
      const next = tokens[i + 1];
      if (next !== undefined) cliMode = next;
    }
  }
  return { bypass: hasBypass, cliMode };
}

export function parseLinuxProcStat(raw: string): { comm: string; ppid: number } | null {
  const openIdx = raw.indexOf('(');
  const closeIdx = raw.lastIndexOf(')');
  if (openIdx === -1 || closeIdx <= openIdx) return null;
  const comm = raw.slice(openIdx + 1, closeIdx);
  const rest = raw.slice(closeIdx + 1).trim();
  const fields = rest.split(/\s+/);
  const ppidRaw = fields[1];
  if (ppidRaw === undefined || !/^\d+$/.test(ppidRaw)) return null;
  return { comm, ppid: Number.parseInt(ppidRaw, 10) };
}

function readPosixPsSample(pid: number, timeoutMs: number = POSIX_PS_TIMEOUT_MS): AncestorProcSample | null {
  let output = '';
  try {
    output = execFileSync('ps', ['-o', 'ppid=,args=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
  if (output.length === 0) return null;
  const match = /^\s*(\d+)\s*(.*)$/s.exec(output);
  const ppid = match?.[1] !== undefined ? Number.parseInt(match[1], 10) : 0;
  const args = match?.[2] ?? '';
  return { pid, ppid, comm: '', args };
}

function readLinuxProcSample(pid: number, timeoutMs: number = POSIX_PS_TIMEOUT_MS): AncestorProcSample | null {
  try {
    const statRaw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const parsed = parseLinuxProcStat(statRaw);
    if (parsed !== null) {
      let tokens: string[] = [];
      let args = '';
      try {
        const cmdBuf = readFileSync(`/proc/${pid}/cmdline`);
        const rawParts = cmdBuf.toString('utf8').split('\0');
        while (rawParts.length > 0 && rawParts[rawParts.length - 1] === '') {
          rawParts.pop();
        }
        tokens = rawParts;
        args = tokens.join(' ');
      } catch {
        // Fallback to comm-only sample when cmdline is unreadable.
      }
      return { pid, ppid: parsed.ppid, comm: parsed.comm, args, tokens };
    }
  } catch {
    // Fall back to ps when /proc is unavailable.
  }
  return readPosixPsSample(pid, timeoutMs);
}

function readWin32AncestorsViaPowerShell(
  startPid: number,
  timeoutMs: number = WIN32_PS_TIMEOUT_MS,
): AncestorProcSample[] | null {
  if (!Number.isInteger(startPid) || startPid <= 1) return null;
  const script =
    `$p=${startPid};$r=@();for($i=0;$i -lt ${MAX_ANCESTOR_HOPS} -and $p -gt 1;$i++){` +
    `$x=Get-CimInstance Win32_Process -Filter "ProcessId=$p" -ErrorAction SilentlyContinue;` +
    `if(-not $x){break};` +
    `$r+=[pscustomobject]@{pid=[int]$x.ProcessId;ppid=[int]$x.ParentProcessId;comm=[string]$x.Name;args=[string]$x.CommandLine};` +
    `$p=[int]$x.ParentProcessId};$r|ConvertTo-Json -Compress`;
  let stdout = '';
  try {
    stdout = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
  if (stdout.length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const list = Array.isArray(parsed) ? parsed : isPlainObject(parsed) ? [parsed] : [];
  const samples: AncestorProcSample[] = [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const pid = isFiniteNum(item.pid) ? Math.trunc(item.pid) : 0;
    const ppid = isFiniteNum(item.ppid) ? Math.trunc(item.ppid) : 0;
    if (pid <= 0) continue;
    samples.push({
      pid,
      ppid,
      comm: typeof item.comm === 'string' ? item.comm : '',
      args: typeof item.args === 'string' ? item.args : '',
    });
  }
  return samples;
}

function readProcCache(cacheFile: string): ProcCacheStore {
  const parsed = readRegularJsonObjectSync(cacheFile);
  if (parsed === null || parsed.v !== PROC_CACHE_VERSION) {
    return emptyProcCache();
  }
  const byPpid: Record<string, CachedPpidEntry> = {};
  if (isPlainObject(parsed.byPpid)) {
    for (const [k, v] of Object.entries(parsed.byPpid)) {
      if (!/^\d+$/.test(k) || !isPlainObject(v)) continue;
      const agyPid = v.agyPid === null ? null : isFiniteNum(v.agyPid) ? Math.trunc(v.agyPid) : undefined;
      if (agyPid === undefined || typeof v.bypass !== 'boolean' || typeof v.cliMode !== 'string') continue;
      byPpid[k] = {
        agyPid,
        bypass: v.bypass,
        cliMode: v.cliMode,
        updatedAtMs: isFiniteNum(v.updatedAtMs) ? v.updatedAtMs : 0,
      };
    }
  }
  const byAgyPid: Record<string, CachedAgyEntry> = {};
  if (isPlainObject(parsed.byAgyPid)) {
    for (const [k, v] of Object.entries(parsed.byAgyPid)) {
      if (!/^\d+$/.test(k) || !isPlainObject(v)) continue;
      if (typeof v.bypass !== 'boolean' || typeof v.cliMode !== 'string') continue;
      byAgyPid[k] = {
        bypass: v.bypass,
        cliMode: v.cliMode,
        updatedAtMs: isFiniteNum(v.updatedAtMs) ? v.updatedAtMs : 0,
      };
    }
  }
  return { v: PROC_CACHE_VERSION, byPpid, byAgyPid };
}

function prunePidMap<T extends { updatedAtMs: number }>(
  map: Record<string, T>,
  isAlive: (pid: number) => boolean,
  extraCheck?: (entry: T) => boolean,
): Record<string, T> {
  const liveEntries: Array<[string, T]> = [];
  for (const [key, entry] of Object.entries(map)) {
    const pid = Number.parseInt(key, 10);
    if (!Number.isInteger(pid) || pid <= 1 || !isAlive(pid)) continue;
    if (extraCheck && !extraCheck(entry)) continue;
    liveEntries.push([key, entry]);
  }
  liveEntries.sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs);
  const bounded = liveEntries.slice(0, MAX_CACHE_ENTRIES);
  const next: Record<string, T> = {};
  for (const [key, entry] of bounded) {
    next[key] = entry;
  }
  return next;
}

function matchSample(sample: AncestorProcSample): AgyProcessInfo | null {
  const tokens = sample.tokens ?? splitShellTokens(sample.args);
  const extracted = extractAgyTokens(tokens, sample.comm);
  if (extracted === null) return null;
  return { agyPid: sample.pid, bypass: extracted.bypass, cliMode: extracted.cliMode };
}

function walkAncestors(options: DetectAgyProcessOptions): AgyProcessInfo | null {
  const platform = options.platform ?? process.platform;
  const startPid = options.startPid ?? process.ppid;
  const deadlineMs = options.deadlineMs;
  const empty: AgyProcessInfo = { agyPid: null, bypass: false, cliMode: '' };
  if (!Number.isInteger(startPid) || startPid <= 1) return empty;
  const expired = (): boolean => deadlineMs !== undefined && Date.now() >= deadlineMs;

  if (platform === 'win32') {
    const psTimeout = resolveRemainingBudgetMs(WIN32_PS_TIMEOUT_MS, deadlineMs);
    if (psTimeout <= 0) return null;
    const samples = options.readWin32Ancestors
      ? options.readWin32Ancestors(startPid)
      : readWin32AncestorsViaPowerShell(startPid, psTimeout);
    if (!samples) return expired() ? null : empty;
    for (let i = 0; i < Math.min(samples.length, MAX_ANCESTOR_HOPS); i += 1) {
      const matched = samples[i] ? matchSample(samples[i]!) : null;
      if (matched !== null) return matched;
    }
    return empty;
  }

  let pid = startPid;
  const visited = new Set<number>();
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && pid > 1 && !visited.has(pid); hop += 1) {
    const hopTimeout = resolveRemainingBudgetMs(POSIX_PS_TIMEOUT_MS, deadlineMs);
    if (hopTimeout <= 0) return null;
    visited.add(pid);
    const sample = options.readProc
      ? options.readProc(pid)
      : platform === 'linux'
        ? readLinuxProcSample(pid, hopTimeout)
        : readPosixPsSample(pid, hopTimeout);
    if (sample === null) return expired() ? null : empty;
    const matched = matchSample(sample);
    if (matched !== null) return matched;
    pid = sample.ppid;
  }
  return empty;
}

export function findAncestorAgyPid(options: DetectAgyProcessOptions = {}): number | null {
  const checkAlive = options.isAlive ?? isPidAlive;
  const found = walkAncestors(options);
  return found !== null && found.agyPid !== null && checkAlive(found.agyPid) ? found.agyPid : null;
}

function lookupProcCache(
  store: ProcCacheStore,
  startPid: number,
  knownLiveAgyPid: number | null,
  checkAlive: (pid: number) => boolean,
): AgyProcessInfo | null {
  if (knownLiveAgyPid !== null) {
    const knownEntry = store.byAgyPid[String(knownLiveAgyPid)];
    if (knownEntry !== undefined) {
      return { agyPid: knownLiveAgyPid, bypass: knownEntry.bypass, cliMode: knownEntry.cliMode };
    }
  }
  const cachedByPpid = store.byPpid[String(startPid)];
  if (
    cachedByPpid !== undefined &&
    checkAlive(startPid) &&
    (cachedByPpid.agyPid === null ? knownLiveAgyPid === null : checkAlive(cachedByPpid.agyPid))
  ) {
    return { agyPid: cachedByPpid.agyPid, bypass: cachedByPpid.bypass, cliMode: cachedByPpid.cliMode };
  }
  return null;
}

function persistProcCache(
  cacheFile: string,
  startPid: number,
  detected: AgyProcessInfo,
  checkAlive: (pid: number) => boolean,
  nowMs: number,
): void {
  const latestStore = readProcCache(cacheFile);
  const nextByPpid: Record<string, CachedPpidEntry> = { ...latestStore.byPpid };
  if (Number.isInteger(startPid) && startPid > 1 && checkAlive(startPid)) {
    nextByPpid[String(startPid)] = {
      agyPid: detected.agyPid,
      bypass: detected.bypass,
      cliMode: detected.cliMode,
      updatedAtMs: nowMs,
    };
  }
  const nextByAgyPid: Record<string, CachedAgyEntry> = { ...latestStore.byAgyPid };
  if (detected.agyPid !== null && checkAlive(detected.agyPid)) {
    nextByAgyPid[String(detected.agyPid)] = {
      bypass: detected.bypass,
      cliMode: detected.cliMode,
      updatedAtMs: nowMs,
    };
  }
  const pruned: ProcCacheStore = {
    v: PROC_CACHE_VERSION,
    byPpid: prunePidMap(nextByPpid, checkAlive, (e) => e.agyPid === null || checkAlive(e.agyPid)),
    byAgyPid: prunePidMap(nextByAgyPid, checkAlive),
  };
  writeJsonAtomicSync(cacheFile, pruned, PRIVATE_FILE_MODE);
}

export function detectAgyProcess(cliHome: string, options: DetectAgyProcessOptions = {}): AgyProcessInfo {
  const platform = options.platform ?? process.platform;
  const startPid = options.startPid ?? process.ppid;
  const checkAlive = options.isAlive ?? isPidAlive;
  const nowMs = options.nowMs ?? Date.now();
  const cacheFile = resolveCliSubdirFile(cliHome, 'cache', PROC_CACHE_FILE);
  const store = cacheFile !== null ? readProcCache(cacheFile) : emptyProcCache();

  const knownLiveAgyPid =
    platform === 'win32' &&
    options.knownLiveAgyPid !== undefined &&
    options.knownLiveAgyPid !== null &&
    checkAlive(options.knownLiveAgyPid)
      ? options.knownLiveAgyPid
      : null;
  const cached = lookupProcCache(store, startPid, knownLiveAgyPid, checkAlive);
  if (cached !== null) return cached;

  const lockFile = cacheFile !== null ? resolveCliSubdirFile(cliHome, 'cache', PROC_LOCK_FILE) : null;
  const fallbackInfo = (): AgyProcessInfo => ({ agyPid: knownLiveAgyPid, bypass: false, cliMode: '' });
  if (platform === 'win32') {
    const winLockMs = resolveRemainingBudgetMs(PROC_CACHE_LOCK_TIMEOUT_MS, options.deadlineMs);
    if (cacheFile === null || lockFile === null || winLockMs <= 0) return fallbackInfo();
    try {
      return withFileLocksSync(
        [lockFile],
        () => {
          const lockedCached = lookupProcCache(readProcCache(cacheFile), startPid, knownLiveAgyPid, checkAlive);
          if (lockedCached !== null) return lockedCached;
          const walked = walkAncestors(options);
          if (walked === null) return fallbackInfo();
          const detected = walked.agyPid === null && knownLiveAgyPid !== null ? fallbackInfo() : walked;
          try {
            persistProcCache(cacheFile, startPid, detected, checkAlive, nowMs);
          } catch {
            // Best-effort process cache write.
          }
          return detected;
        },
        winLockMs,
      );
    } catch {
      return fallbackInfo();
    }
  }

  const walked = walkAncestors(options);
  if (walked === null) return fallbackInfo();
  const lockMs = resolveRemainingBudgetMs(PROC_CACHE_LOCK_TIMEOUT_MS, options.deadlineMs);
  if (cacheFile !== null && lockFile !== null && lockMs > 0) {
    try {
      withFileLocksSync([lockFile], () => persistProcCache(cacheFile, startPid, walked, checkAlive, nowMs), lockMs);
    } catch {
      // Best-effort process cache write.
    }
  }
  return walked;
}

export function detectAgyFlags(cliHome: string, options?: Pick<DetectAgyProcessOptions, 'deadlineMs'>): AgyProcFlags {
  const info = detectAgyProcess(cliHome, options);
  return { bypass: info.bypass, cliMode: info.cliMode };
}
