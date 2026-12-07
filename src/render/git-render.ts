import path from 'node:path';

import { isFiniteNum, nonEmptyStr } from '../core/guards.ts';
import { NARROW_PANE_WIDTH_THRESHOLD } from '../core/hud-config.ts';
import { sanitizeTerminalLabel } from '../core/terminal-text.ts';
import type { GitStatusInfo, StatusLineData } from '../types.ts';
import {
  BOLD,
  BRIGHT_BLUE,
  BRIGHT_CYAN,
  BRIGHT_MAGENTA,
  BRIGHT_RED,
  BRIGHT_YELLOW,
  CYAN,
  GREEN,
  RESET,
} from './ansi.ts';

function posInt(val: number | undefined): number {
  return isFiniteNum(val) && val > 0 ? Math.trunc(val) : 0;
}

function resolveChangedFiles(info: GitStatusInfo | undefined): number {
  if (info === undefined) return 0;
  if (isFiniteNum(info.changedFiles) && info.changedFiles >= 0) {
    return Math.trunc(info.changedFiles);
  }
  const tracked = Math.max(posInt(info.staged), posInt(info.modified), posInt(info.deleted), posInt(info.renamed));
  return tracked + posInt(info.untracked) + posInt(info.conflicted);
}

function formatGitInnerSuffix(info: GitStatusInfo | undefined, isNarrow: boolean): string {
  const parts: string[] = [];
  const conflicted = posInt(info?.conflicted);
  if (conflicted > 0) parts.push(`${BRIGHT_RED}=${conflicted}${RESET}`);
  if (!isNarrow) {
    const ahead = posInt(info?.ahead);
    const behind = posInt(info?.behind);
    const ab: string[] = [];
    if (ahead > 0) ab.push(`${BRIGHT_CYAN}↑${ahead}${RESET}`);
    if (behind > 0) ab.push(`${BRIGHT_MAGENTA}↓${behind}${RESET}`);
    if (ab.length > 0) parts.push(ab.join(''));
  }
  return parts.length > 0 ? ` ${parts.join(' ')}` : '';
}

function formatWideDiffStats(info: GitStatusInfo | undefined): string {
  const added = posInt(info?.diffAdded);
  const deleted = posInt(info?.diffDeleted);
  if (added === 0 && deleted === 0) return '';
  const parts: string[] = [];
  if (added > 0) parts.push(`${GREEN}+${added}${RESET}`);
  if (deleted > 0) parts.push(`${BRIGHT_RED}-${deleted}${RESET}`);
  return parts.join(' ');
}

export function formatGitSegment(data: StatusLineData, info: GitStatusInfo | undefined, termWidth: number): string {
  const curDir =
    nonEmptyStr(data.workspace?.current_dir) ?? nonEmptyStr(data.workspace?.project_dir) ?? nonEmptyStr(data.cwd) ?? '';
  const dirName = curDir.length > 0 ? sanitizeTerminalLabel(path.basename(curDir.replace(/[\\/]+$/, ''))) : '';
  const branch = sanitizeTerminalLabel(info?.branch ?? nonEmptyStr(data.vcs?.branch) ?? '');
  const changedFiles = resolveChangedFiles(info);
  const dirty = Boolean(info?.dirty ?? data.vcs?.dirty) || changedFiles > 0;

  const locItems: string[] = [];
  if (dirName.length > 0) {
    locItems.push(`${BRIGHT_BLUE}${BOLD}${dirName}${RESET}`);
  }
  if (branch.length > 0) {
    const isNarrow = termWidth < NARROW_PANE_WIDTH_THRESHOLD;
    const dirtyMark = changedFiles === 0 && dirty ? `${BRIGHT_YELLOW}*${RESET}` : '';
    const innerSuffix = formatGitInnerSuffix(info, isNarrow);
    locItems.push(`${CYAN}git:(${GREEN}${branch}${dirtyMark}${innerSuffix}${CYAN})${RESET}`);
    if (changedFiles > 0) {
      locItems.push(`${BRIGHT_YELLOW}${changedFiles}f${RESET}`);
    }
    if (!isNarrow) {
      const diffPart = formatWideDiffStats(info);
      if (diffPart.length > 0) {
        locItems.push(diffPart);
      }
    }
  }
  return locItems.join(' ');
}
