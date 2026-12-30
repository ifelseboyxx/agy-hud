import type {
  AgentProgressAction,
  AgentProgressActionKind,
  AgentProgressFinishedState,
  AgentProgressJob,
} from '../agent-progress-types.ts';
import {
  BRIGHT_RED,
  BRIGHT_WHITE,
  BRIGHT_YELLOW,
  CYAN,
  GRAY,
  GREEN,
  MAGENTA,
  RESET,
  truncateToWidth,
  visibleLen,
  YELLOW,
} from './ansi.ts';
import { resolveLineBudget } from './pack-line.ts';

const MAX_JOB_ROWS = 3;
const ACTIVE_NOW_SECONDS = 3;
const QUIET_SECONDS = 90;
const STUCK_SECONDS = 300;
const MAX_NAME_COLS = 24;
const MAX_TITLE_COLS = 40;
const MAX_ACTION_COLS = 48;
const MIN_TITLE_COLS = 6;
const MIN_ACTION_COLS = 8;
const MIN_STATUS_COLS = 4;
const RESERVED_STATUS_COLS = 24;
const INDENT = '  ';
const SEPARATOR = ` ${GRAY}·${RESET} `;
const SEPARATOR_COLS = 3;

const ACTION_LABELS: Readonly<Record<AgentProgressActionKind, string>> = {
  read: 'read',
  search: 'search',
  edit: 'edit',
  run: 'run',
  tool: 'use',
  think: 'thinking',
  reply: 'replying',
};

const FINISHED_LOOKS: Readonly<Record<AgentProgressFinishedState | 'interrupted', JobLook>> = {
  success: { glyph: '✓', color: GREEN, status: 'done' },
  failed: { glyph: '✗', color: BRIGHT_RED, status: 'failed' },
  timeout: { glyph: '✗', color: BRIGHT_RED, status: 'timed out' },
  timeout_partial: { glyph: '✗', color: BRIGHT_YELLOW, status: 'timed out, partial result' },
  cancelled: { glyph: '–', color: GRAY, status: 'cancelled' },
  interrupted: { glyph: '✗', color: BRIGHT_YELLOW, status: 'interrupted' },
};

interface JobLook {
  readonly glyph: string;
  readonly color: string;
  readonly status: string;
}

function fmtClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function fmtSilence(seconds: number): string {
  const total = Math.floor(seconds);
  return total < 60 ? `${total}s` : `${Math.floor(total / 60)}m${String(total % 60).padStart(2, '0')}s`;
}

function resolveJobLook(job: AgentProgressJob, silence: number): JobLook {
  if (job.state === 'queued') return { glyph: '○', color: GRAY, status: 'queued' };
  if (job.state !== 'running') {
    const look = FINISHED_LOOKS[job.state];
    const canHaveReason = job.state === 'failed' || job.state === 'timeout' || job.state === 'timeout_partial';
    const hasReason = canHaveReason && job.reason.length > 0;
    return hasReason ? { ...look, status: `${look.status}: ${job.reason}` } : look;
  }
  if (silence >= STUCK_SECONDS) {
    return { glyph: '!', color: BRIGHT_YELLOW, status: `no activity ${fmtSilence(silence)}` };
  }
  if (silence >= QUIET_SECONDS) return { glyph: '◌', color: CYAN, status: `quiet ${fmtSilence(silence)}` };
  return {
    glyph: '◐',
    color: YELLOW,
    status: silence < ACTIVE_NOW_SECONDS ? 'active' : `${fmtSilence(silence)} ago`,
  };
}

function formatAction(action: AgentProgressAction | null): string {
  if (action === null) return '';
  const label = ACTION_LABELS[action.kind];
  return action.target.length > 0 ? `${label} ${action.target}` : label;
}

function formatJobLine(job: AgentProgressJob, nowSec: number, budget: number): string {
  const silence = Math.max(0, nowSec - job.lastAt);
  const look = resolveJobLook(job, silence);
  const clock = fmtClock((job.endedAt ?? nowSec) - job.startedAt);
  const fixedCols = INDENT.length + visibleLen(look.glyph) + 1 + 1 + clock.length;
  const name = truncateToWidth(job.name, Math.min(MAX_NAME_COLS, Math.max(1, budget - fixedCols)));

  // Claimed in order of importance, so a narrow pane loses steps first, then the target.
  let room = budget - fixedCols - visibleLen(name);
  const claim = (text: string, gapCols: number, minCols: number, reservedCols = 0): string => {
    const fullCols = visibleLen(text);
    const available = room - gapCols - reservedCols;
    if (fullCols === 0 || available < Math.min(minCols, fullCols)) return '';
    const fitted = truncateToWidth(text, available);
    room -= gapCols + visibleLen(fitted);
    return fitted;
  };

  const statusCols = SEPARATOR_COLS + Math.min(RESERVED_STATUS_COLS, visibleLen(look.status));
  const title = claim(truncateToWidth(job.title, MAX_TITLE_COLS), 1, MIN_TITLE_COLS, statusCols);
  const status = claim(look.status, SEPARATOR_COLS, MIN_STATUS_COLS);
  const fullAction = job.state === 'running' ? truncateToWidth(formatAction(job.action), MAX_ACTION_COLS) : '';
  const action = claim(fullAction, SEPARATOR_COLS, MIN_ACTION_COLS);
  const stepsText = `${job.steps} ${job.steps === 1 ? 'step' : 'steps'}`;
  const canShowSteps = job.state === 'running' && silence < QUIET_SECONDS && job.steps > 0 && action === fullAction;
  const steps = canShowSteps ? claim(stepsText, SEPARATOR_COLS, stepsText.length) : '';

  const head = [
    `${look.color}${look.glyph}${RESET}`,
    `${MAGENTA}${name}${RESET}`,
    title,
    `${BRIGHT_WHITE}${clock}${RESET}`,
  ];
  const details = [
    action,
    steps.length > 0 ? `${GRAY}${steps}${RESET}` : '',
    status.length > 0 ? `${look.color}${status}${RESET}` : '',
  ];
  const line = [head.filter((part) => part.length > 0).join(' '), ...details.filter((part) => part.length > 0)];
  return truncateToWidth(`${INDENT}${line.join(SEPARATOR)}`, budget);
}

function getSortGroup(job: AgentProgressJob): number {
  if (job.state === 'running') return 0;
  return job.state === 'queued' ? 1 : 2;
}

function compareJobs(a: AgentProgressJob, b: AgentProgressJob): number {
  return getSortGroup(a) - getSortGroup(b) || (b.endedAt ?? b.lastAt) - (a.endedAt ?? a.lastAt);
}

export function formatAgentProgressLines(
  jobs: readonly AgentProgressJob[],
  nowSec: number,
  termWidth: number,
): string[] {
  const budget = resolveLineBudget(termWidth);
  const lines = [...jobs]
    .sort(compareJobs)
    .slice(0, MAX_JOB_ROWS)
    .map((job) => formatJobLine(job, nowSec, budget));
  const hiddenCount = jobs.length - lines.length;
  if (hiddenCount > 0) lines.push(truncateToWidth(`${INDENT}${GRAY}… +${hiddenCount} more${RESET}`, budget));
  return lines;
}
