import { sanitizeTerminalText } from '../core/terminal-text.ts';
import {
  BRIGHT_BLUE,
  BRIGHT_CYAN,
  BRIGHT_GREEN,
  BRIGHT_MAGENTA,
  BRIGHT_RED,
  BRIGHT_WHITE,
  BRIGHT_YELLOW,
  GRAY,
  padEndVisible,
  RESET,
  truncateToWidth,
  visibleLen,
} from '../render/ansi.ts';
import {
  buildContextSectionModel,
  type ContextBreakdownRowModel,
  type ContextCategoryKey,
  hasContextSectionData,
} from '../render/snapshot-presentation.ts';
import type { ActivitySnapshot } from '../snapshot-types.ts';

export interface ContextSectionPalette {
  readonly reset: string;
  readonly bold: string;
  readonly dim: string;
  readonly green: string;
  readonly yellow: string;
  readonly cyan: string;
  readonly magenta: string;
  readonly white: string;
}

const CATEGORY_COLORS: Readonly<Record<ContextCategoryKey, string>> = {
  system: BRIGHT_CYAN,
  rules: BRIGHT_BLUE,
  skills: BRIGHT_MAGENTA,
  subagents: BRIGHT_WHITE,
  tools: BRIGHT_YELLOW,
  mcp: BRIGHT_GREEN,
  workflows: BRIGHT_BLUE,
  plugins: BRIGHT_MAGENTA,
  flows: BRIGHT_YELLOW,
  messages: BRIGHT_CYAN,
  free: GRAY,
};

const FALLBACK_BAR_COLORS: readonly string[] = [
  BRIGHT_CYAN,
  BRIGHT_BLUE,
  BRIGHT_MAGENTA,
  BRIGHT_WHITE,
  BRIGHT_YELLOW,
  BRIGHT_GREEN,
];

function pickDistinctSegmentColor(preferred: string, prevColor: string | null, nextColor: string | null): string {
  if (preferred !== prevColor) return preferred;
  return FALLBACK_BAR_COLORS.find((c) => c !== prevColor && c !== nextColor) ?? preferred;
}

interface BarSegment {
  readonly color: string;
  readonly tokens: number;
}

function allocateBarCells(segments: readonly BarSegment[], targetCells: number): number[] {
  if (segments.length === 0 || targetCells <= 0) {
    return segments.map(() => 0);
  }
  const totalTokens = segments.reduce((acc, seg) => acc + seg.tokens, 0);
  if (totalTokens <= 0) {
    return segments.map(() => 0);
  }
  const alloc = segments.map((seg, idx) => {
    const exact = (seg.tokens / totalTokens) * targetCells;
    const base = Math.floor(exact);
    return { idx, tokens: seg.tokens, cells: base, rem: exact - base };
  });
  const remaining = targetCells - alloc.reduce((acc, item) => acc + item.cells, 0);
  const byRemainder = [...alloc].sort((a, b) =>
    b.rem !== a.rem ? b.rem - a.rem : b.tokens !== a.tokens ? b.tokens - a.tokens : a.idx - b.idx,
  );
  for (let i = 0; i < remaining && i < byRemainder.length; i += 1) {
    byRemainder[i]!.cells += 1;
  }
  return alloc.map((item) => item.cells);
}

function buildStackedContextBar(
  rows: readonly ContextBreakdownRowModel[],
  freeTokens: number,
  budget: number,
  barWidth: number,
  useColor: boolean,
): string {
  if (budget <= 0 || barWidth <= 0) return '';
  const segments: BarSegment[] = [];
  let localUsed = 0;
  for (const row of rows) {
    if (row.key === 'free' || row.tokens <= 0) continue;
    segments.push({ color: CATEGORY_COLORS[row.key], tokens: row.tokens });
    localUsed += row.tokens;
  }

  const boundedFree = Math.max(0, Math.min(budget, freeTokens));
  const effectiveUsed = Math.min(budget, Math.max(localUsed, budget - boundedFree));
  if (effectiveUsed > localUsed) {
    segments.push({ color: BRIGHT_RED, tokens: effectiveUsed - localUsed });
  }

  const targetUsedCells =
    effectiveUsed <= 0 ? 0 : Math.min(barWidth, Math.max(1, Math.round((effectiveUsed / budget) * barWidth)));
  const cellCounts = allocateBarCells(segments, targetUsedCells);

  const visibleRuns: Array<{ readonly color: string; readonly cells: number }> = [];
  for (let i = 0; i < segments.length; i += 1) {
    const cells = cellCounts[i] ?? 0;
    if (cells > 0) {
      visibleRuns.push({ color: segments[i]!.color, cells });
    }
  }

  const parts: string[] = [];
  let usedCells = 0;
  let prevColor: string | null = null;
  for (let i = 0; i < visibleRuns.length; i += 1) {
    const run = visibleRuns[i]!;
    const nextColor = visibleRuns[i + 1]?.color ?? null;
    const col = pickDistinctSegmentColor(run.color, prevColor, nextColor);
    prevColor = col;
    usedCells += run.cells;
    parts.push(useColor ? `${col}${'█'.repeat(run.cells)}${RESET}` : '█'.repeat(run.cells));
  }

  const freeCells = Math.max(0, barWidth - usedCells);
  if (freeCells > 0) {
    parts.push(useColor ? `${GRAY}${'░'.repeat(freeCells)}${RESET}` : '░'.repeat(freeCells));
  }
  return parts.join('');
}

export function hasContextSectionContent(snapshot: ActivitySnapshot): boolean {
  return hasContextSectionData(snapshot.telemetry);
}

export function appendContextSection(
  lines: string[],
  snapshot: ActivitySnapshot,
  maxCols: number,
  palette: ContextSectionPalette,
  useColor: boolean,
  buildRule: (heading: string, width: number) => string,
  wrapChips: (chips: readonly string[], sep: string, width: number, indent: string) => string[],
): void {
  const model = buildContextSectionModel(snapshot.telemetry, snapshot.nominalContextWindowSize);
  lines.push('');
  lines.push(buildRule(`Context${model?.headingSuffix ?? ''}`, maxCols));

  if (model === null) {
    lines.push(`  ${palette.dim}(no context breakdown recorded)${palette.reset}`);
    return;
  }

  if (model.metaNotes.length > 0) {
    const chips = model.metaNotes.map((note) => `${palette.dim}${note}${palette.reset}`);
    lines.push(...wrapChips(chips, `${palette.dim} · ${palette.reset}`, maxCols, '  '));
  }

  if (model.breakdown !== null && model.breakdown.budget > 0 && model.rows.length > 0) {
    const barWidth = Math.max(16, Math.min(40, maxCols - 10));
    const freeTokens = model.rows.find((row) => row.key === 'free')?.tokens ?? model.breakdown.free;
    const bar = buildStackedContextBar(model.rows, freeTokens, model.breakdown.budget, barWidth, useColor);
    lines.push(`  ${bar}`);

    for (const row of model.rows) {
      if (row.optional && row.tokens <= 0) continue;
      const labelPart = padEndVisible(row.label, 10);
      const tokPart = padEndVisible(row.tokenText, 8);
      const line = `  ${palette.cyan}${labelPart}${palette.reset} ${palette.white}${tokPart}${palette.reset} ${palette.dim}${row.shareText}${palette.reset}`;
      lines.push(visibleLen(line) <= maxCols ? line : truncateToWidth(line, maxCols));
    }
  }

  if (model.roles.length >= 2) {
    lines.push(`  ${palette.dim}Roles / Models:${palette.reset}`);
    for (const entry of model.roles) {
      const roleTag = entry.role !== null ? ` [${entry.role}]` : '';
      const row = `    ${palette.cyan}${sanitizeTerminalText(entry.model)}${palette.reset}${palette.yellow}${roleTag}${palette.reset}  ${palette.dim}×${entry.genCount} · ${entry.ctxText}${palette.reset}`;
      lines.push(visibleLen(row) <= maxCols ? row : truncateToWidth(row, maxCols));
    }
  }
}
