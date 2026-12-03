import { resolveEffectiveContextUsed } from '../core/context-breakdown.ts';
import { isFiniteNum } from '../core/guards.ts';
import { resolveEffectiveHudConfig } from '../core/hud-config.ts';
import type { ModelEffortStyle } from '../core/model-names.ts';
import type {
  AgentsSummary,
  CliSettings,
  HudConfig,
  HudIgnitionFrame,
  HudLineId,
  SessionTelemetry,
  StatusLineData,
  TodoSummary,
  TranscriptActivity,
} from '../types.ts';
import { formatTodosLine } from './activity-lines.ts';
import { DEFAULT_TERM_WIDTH } from './ansi.ts';
import { resolveEffortIgnitionPulse } from './effort-ignition.ts';
import { type ColorLevel, detectColorLevel } from './effort-style.ts';
import {
  type HudModuleRenderContext,
  type IdentityLineOptions,
  LINE_MODULE_REGISTRY,
  type ModeLineOptions,
} from './modules.ts';
import type { ActivityLineFormatOptions } from './pack-line.ts';

export interface FormatHudLinesInput {
  readonly data: StatusLineData;
  readonly config: HudConfig;
  readonly cliSettings: CliSettings;
  readonly telemetry: SessionTelemetry | null;
  readonly activity: TranscriptActivity | null;
  readonly agentsSummary: AgentsSummary | null;
  readonly todos: TodoSummary | null;
  readonly termWidth?: number;
  readonly nowSec: number;
  readonly colorLevel?: ColorLevel;
  readonly env?: NodeJS.ProcessEnv;
  readonly ignition?: HudIgnitionFrame | null;
  readonly modelStyle?: ModelEffortStyle;
  readonly modeOptions: ModeLineOptions;
  readonly identityOptions: IdentityLineOptions;
  readonly activityLineOptions?: ActivityLineFormatOptions;
  readonly formatActivitySummaryTail?: (remainingCols: number) => string;
}

export function resolveEffectiveExceeds200k(
  data: StatusLineData,
  telemetry: SessionTelemetry | null | undefined,
): boolean {
  const effectiveUsed = resolveEffectiveContextUsed(telemetry);
  if (telemetry !== null && telemetry !== undefined && telemetry.genCount > 0 && effectiveUsed !== null) {
    return effectiveUsed > 200_000;
  }
  if (telemetry?.compacted === true && isFiniteNum(telemetry.ctxUsed) && telemetry.ctxUsed <= 200_000) {
    return false;
  }
  return data.exceeds_200k_tokens === true;
}

export function normalizeEffectiveStatusData(
  data: StatusLineData,
  telemetry: SessionTelemetry | null | undefined,
): StatusLineData {
  const effectiveExceeds = resolveEffectiveExceeds200k(data, telemetry);
  const currentExceeds = data.exceeds_200k_tokens === true;
  return effectiveExceeds !== currentExceeds ? { ...data, exceeds_200k_tokens: effectiveExceeds } : data;
}

export function formatHudLines(input: FormatHudLinesInput): string[] {
  const { telemetry } = input;
  const effectiveData = normalizeEffectiveStatusData(input.data, telemetry);
  const termWidth =
    isFiniteNum(input.termWidth) && input.termWidth > 0
      ? input.termWidth
      : isFiniteNum(effectiveData.terminal_width) && effectiveData.terminal_width > 0
        ? effectiveData.terminal_width
        : DEFAULT_TERM_WIDTH;

  const config = resolveEffectiveHudConfig(input.config, termWidth);
  const enabledLines = new Set<HudLineId>(config.lines);
  const hasTodosLine = enabledLines.has('todos') && formatTodosLine(input.todos).length > 0;

  const colorLevel = input.colorLevel ?? detectColorLevel(input.env ?? process.env);
  const ignitionPulse = colorLevel === 'truecolor' ? resolveEffortIgnitionPulse(input.ignition) : null;

  const ctx: HudModuleRenderContext = {
    data: effectiveData,
    config,
    enabledLines,
    cliSettings: input.cliSettings,
    telemetry,
    activity: input.activity,
    agentsSummary: input.agentsSummary,
    todos: input.todos,
    hasTodosLine,
    termWidth,
    nowSec: input.nowSec,
    colorLevel,
    ignitionPulse,
    modelStyle: input.modelStyle,
    modeOptions: input.modeOptions,
    identityOptions: input.identityOptions,
    activityLineOptions: input.activityLineOptions,
    formatActivitySummaryTail: input.formatActivitySummaryTail,
  };

  const rendered: string[] = [];
  for (const lineId of config.lines) {
    const renderer = LINE_MODULE_REGISTRY[lineId];
    const line = renderer(ctx);
    if (line.length > 0) {
      rendered.push(line);
    }
  }
  return rendered;
}
