import { readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';

import type {
  AgentProgressAction,
  AgentProgressActionKind,
  AgentProgressFileState,
  AgentProgressJob,
} from '../agent-progress-types.ts';
import { isPidAlive } from '../core/file-lock.ts';
import { readRegularJsonObjectSync } from '../core/fs-utils.ts';
import { isFiniteNum, isNonNegativeSafeInt, isPlainObject, nonEmptyStr } from '../core/guards.ts';
import { expandHome, getHomeDir, isSameOrDescendantPath, toComparePath } from '../core/paths.ts';
import { sanitizeTerminalLabel } from '../core/terminal-text.ts';

const FORMAT_VERSION = 1;
// Above a busy day of dispatches: files of other projects count too, and must not push this project's out.
const MAX_FILES_PER_FRAME = 256;
const MAX_FILE_BYTES = 64 * 1024;
const FINISHED_LINGER_SECONDS = 30;
const INTERRUPTED_LINGER_SECONDS = 600;
const MAX_PID = 2 ** 31 - 1;
// The last second a `Date` can hold.
const MAX_UNIX_SEC = 8.64e12;
const HOST_CALLER = 'agy';
const PROGRESS_FILE_RE = /^(\d+)-\d+\.json$/;

const FILE_STATES: readonly AgentProgressFileState[] = [
  'queued',
  'running',
  'success',
  'failed',
  'timeout',
  'timeout_partial',
  'cancelled',
];
const ACTION_KINDS: readonly AgentProgressActionKind[] = ['read', 'search', 'edit', 'run', 'tool', 'think', 'reply'];

interface AgentProgressRun {
  readonly pid: number;
  /** Dispatching client, or an empty string when the writer could not tell. */
  readonly caller: string;
  readonly sessionId: string | undefined;
  readonly cwd: string;
  readonly closedAt: number | null;
  readonly jobs: readonly AgentProgressJob[];
}

type SessionMatcher = (sessionId: string) => boolean;

function resolveAgentProgressDir(env: NodeJS.ProcessEnv): string {
  const explicit = nonEmptyStr(env.AGENT_PROGRESS_DIR);
  if (explicit !== undefined) return expandHome(explicit, env);
  const stateHome = nonEmptyStr(env.XDG_STATE_HOME);
  const base = stateHome !== undefined ? expandHome(stateHome, env) : path.join(getHomeDir(env), '.local', 'state');
  return path.join(base, 'agent-progress');
}

function listNewestProgressFiles(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .flatMap((name) => {
      const match = PROGRESS_FILE_RE.exec(name);
      return match ? [{ name, createdMs: Number(match[1]) }] : [];
    })
    .sort((a, b) => b.createdMs - a.createdMs)
    .slice(0, MAX_FILES_PER_FRAME)
    .map(({ name }) => path.join(dir, name));
}

function isUnixSec(raw: unknown): raw is number {
  return isFiniteNum(raw) && raw >= 0 && raw <= MAX_UNIX_SEC;
}

function parseAction(raw: unknown): AgentProgressAction | null | undefined {
  if (raw === null) return null;
  if (!isPlainObject(raw) || typeof raw.target !== 'string') return undefined;
  const kind = ACTION_KINDS.find((candidate) => candidate === raw.kind);
  return kind !== undefined ? { kind, target: sanitizeTerminalLabel(raw.target) } : undefined;
}

function parseJob(raw: unknown): AgentProgressJob | null {
  if (!isPlainObject(raw)) return null;
  const { id, agent, name, title, reason, steps, started_at: startedAt, last_at: lastAt, ended_at: endedAt } = raw;
  const state = FILE_STATES.find((candidate) => candidate === raw.state);
  const action = parseAction(raw.action);
  if (typeof id !== 'string' || typeof agent !== 'string' || typeof name !== 'string') return null;
  if (typeof title !== 'string' || typeof reason !== 'string' || !isNonNegativeSafeInt(steps)) return null;
  if (state === undefined || action === undefined || !isUnixSec(startedAt) || !isUnixSec(lastAt)) return null;
  const isUnfinished = state === 'queued' || state === 'running';
  if (isUnfinished ? endedAt !== null : !isUnixSec(endedAt)) return null;
  return {
    name: sanitizeTerminalLabel(name),
    title: sanitizeTerminalLabel(title),
    state,
    startedAt,
    lastAt,
    endedAt: isUnixSec(endedAt) ? endedAt : null,
    action,
    steps,
    reason: sanitizeTerminalLabel(reason),
  };
}

function parseRun(raw: Record<string, unknown> | null): AgentProgressRun | null {
  if (raw === null || raw.version !== FORMAT_VERSION || !Array.isArray(raw.jobs)) return null;
  const { pid, source, caller, session_id: sessionId, cwd, started_at: startedAt, closed_at: closedAt } = raw;
  if (typeof source !== 'string' || typeof caller !== 'string' || !isUnixSec(startedAt)) return null;
  if (sessionId !== undefined && typeof sessionId !== 'string') return null;
  if (!isNonNegativeSafeInt(pid) || pid < 1 || pid > MAX_PID) return null;
  if (typeof cwd !== 'string' || cwd.includes('\0') || !path.isAbsolute(cwd)) return null;
  if (closedAt !== null && !isUnixSec(closedAt)) return null;
  const jobs: AgentProgressJob[] = [];
  for (const rawJob of raw.jobs) {
    const job = parseJob(rawJob);
    if (job === null) return null;
    jobs.push(job);
  }
  return { pid, caller, sessionId: nonEmptyStr(sessionId), cwd, closedAt, jobs };
}

/** Resolves once and never walks up the path: `cwd` is untrusted, and each level of a long one costs a syscall. */
function toCanonicalCompare(dir: string): string {
  try {
    return toComparePath(realpathSync(dir));
  } catch {
    return toComparePath(path.resolve(dir));
  }
}

function isSameProject(sessionCompare: string, runCwd: string): boolean {
  const runCompare = toCanonicalCompare(runCwd);
  return isSameOrDescendantPath(sessionCompare, runCompare) || isSameOrDescendantPath(runCompare, sessionCompare);
}

/** Several clients and windows can share one project. A run that does not say who dispatched it stays visible. */
function isOwnRun(run: AgentProgressRun, isOwnSession: SessionMatcher | null): boolean {
  if (run.caller !== '' && run.caller !== HOST_CALLER) return false;
  return isOwnSession === null || run.sessionId === undefined || isOwnSession(run.sessionId);
}

function selectVisibleJobs(run: AgentProgressRun, nowSec: number): readonly AgentProgressJob[] {
  if (run.closedAt === null && isPidAlive(run.pid)) return run.jobs;
  const hiddenAt =
    run.closedAt !== null
      ? run.closedAt + FINISHED_LINGER_SECONDS
      : Math.max(...run.jobs.map((job) => job.lastAt)) + INTERRUPTED_LINGER_SECONDS;
  if (nowSec >= hiddenAt) return [];
  return run.jobs.map((job) =>
    job.endedAt === null ? { ...job, state: 'interrupted' as const, endedAt: job.lastAt } : job,
  );
}

/** `isOwnSession` is `null` when the conversation is unknown. It may read files, so it is asked last. */
export function loadAgentProgress(
  sessionDir: string | undefined,
  isOwnSession: SessionMatcher | null,
  nowSec: number,
  env: NodeJS.ProcessEnv = process.env,
): AgentProgressJob[] {
  if (sessionDir === undefined) return [];
  const files = listNewestProgressFiles(resolveAgentProgressDir(env));
  if (files.length === 0) return [];
  const sessionCompare = toCanonicalCompare(sessionDir);
  return files.flatMap((filePath) => {
    const run = parseRun(readRegularJsonObjectSync(filePath, MAX_FILE_BYTES));
    if (run === null) return [];
    const jobs = selectVisibleJobs(run, nowSec);
    const isShown = jobs.length > 0 && isSameProject(sessionCompare, run.cwd) && isOwnRun(run, isOwnSession);
    return isShown ? jobs : [];
  });
}
