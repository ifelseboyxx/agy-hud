import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { evaluateSessionTelemetry } from '../../collectors/telemetry-analysis.ts';
import { buildPresetConfig, DEFAULT_HUD_CONFIG } from '../../core/hud-config.ts';
import type { SessionTelemetry, StatusLineData } from '../../types.ts';
import { stripAnsi } from '../ansi.ts';
import { formatHudLines, normalizeEffectiveStatusData, resolveEffectiveExceeds200k } from '../format-hud.ts';
import { buildUsageLine } from '../modules.ts';
import { buildContextSectionModel } from '../snapshot-presentation.ts';
import { formatContextCapacity, formatTelemetryFields, resolveContextDisplay } from '../telemetry-format.ts';

function makeTelemetry(overrides?: Partial<SessionTelemetry>): SessionTelemetry {
  return {
    genCount: 10,
    tps: 90,
    ttft: 1.2,
    cachePct: 95,
    ctxUsed: 337_348,
    ctxMax: 512_000,
    providerInputTokens: 512_580,
    compacted: false,
    ...overrides,
  };
}

void describe('context pressure with server-reported providerInputTokens', () => {
  void it('uses higher providerInputTokens consistently across HUD, Telemetry summary, and Context Breakdown heading/free', () => {
    const data: StatusLineData = {
      context_window: { used_percentage: 32.2, context_window_size: 1_048_576 },
      terminal_width: 130,
    };
    const tel = makeTelemetry({
      contextBreakdown: {
        system: 3_310,
        rules: 5_000,
        skills: 4_000,
        subagents: 689,
        tools: 11_000,
        mcp: 140,
        workflows: 0,
        plugins: 0,
        flows: 0,
        messages: 313_209,
        free: 174_652,
        budget: 512_000,
        used: 337_348,
        compacted: false,
        estimatedMessages: false,
      },
    });

    const usageLine = stripAnsi(buildUsageLine(data, DEFAULT_HUD_CONFIG, tel));
    assert.ok(usageLine.includes('Context ██████████ 100% (513k/512k)'), usageLine);
    assert.equal(stripAnsi(formatContextCapacity(data.context_window, tel)), '(513k/512k)');
    assert.deepEqual(formatTelemetryFields(tel).ctx, { text: '513k/512k (100%)', pct: 100 });

    const section = buildContextSectionModel(tel, 1_048_576);
    assert.ok(section !== null);
    assert.equal(section.headingSuffix, ' · 513k/512k (100%)');
    assert.equal(section.rows.find((r) => r.key === 'free')?.tokens, 0);
    assert.ok(section.metaNotes.includes('Provider in: 513k'));
    assert.ok(section.metaNotes.includes('Local est.: 337k'));
  });

  void it('promotes exceeds_200k_tokens in resolveEffectiveExceeds200k and normalizeEffectiveStatusData when providerInputTokens exceeds 200k', () => {
    const data: StatusLineData = { exceeds_200k_tokens: false };
    const tel = makeTelemetry({ ctxUsed: 180_000, providerInputTokens: 245_000 });
    assert.equal(resolveEffectiveExceeds200k(data, tel), true);
    assert.equal(normalizeEffectiveStatusData(data, tel).exceeds_200k_tokens, true);
  });

  void it('renders percentage-only without synthesizing 1M capacity when ctxMax is absent', () => {
    const tel = makeTelemetry({ ctxUsed: 180_000, ctxMax: null, providerInputTokens: 245_000 });
    const withoutPct: StatusLineData = {
      context_window: { context_window_size: 1_048_576 },
      terminal_width: 130,
    };
    const withPct: StatusLineData = {
      context_window: { context_window_size: 1_048_576, used_percentage: 17.2 },
      terminal_width: 130,
    };

    assert.equal(stripAnsi(formatContextCapacity(withoutPct.context_window, tel)), '');
    assert.equal(stripAnsi(formatContextCapacity(withPct.context_window, tel)), '');
    assert.equal(stripAnsi(buildUsageLine(withoutPct, DEFAULT_HUD_CONFIG, tel)), '');
    const pctOnlyLine = stripAnsi(buildUsageLine(withPct, DEFAULT_HUD_CONFIG, tel));
    assert.ok(pctOnlyLine.includes('Context ██░░░░░░░░ 17%'), pctOnlyLine);
    assert.equal(pctOnlyLine.includes('/1M'), false, pctOnlyLine);
  });

  void it('uses higher providerInputTokens in zen folded Ctx tail', () => {
    const data: StatusLineData = {
      cwd: '/tmp/ws',
      model: { display_name: 'Gemini 4 Neon (XHigh)' },
      context_window: { used_percentage: 32.2, context_window_size: 1_048_576 },
      terminal_width: 130,
    };
    const lines = formatHudLines({
      data,
      config: buildPresetConfig('zen'),
      cliSettings: {},
      telemetry: makeTelemetry(),
      activity: null,
      agentsSummary: null,
      todos: null,
      termWidth: 130,
      nowSec: 1000,
      modeOptions: { bypass: false, cliMode: '' },
      identityOptions: { branch: 'main', dirty: false, elapsedSeconds: 30, nowSec: 1000 },
    });
    assert.ok(stripAnsi(lines[0] ?? '').includes('Ctx 100%'), stripAnsi(lines[0] ?? ''));
  });

  void it('ignores stale pre-compaction providerInputTokens when compacted is true', () => {
    const data: StatusLineData = {
      context_window: { used_percentage: 48.9, context_window_size: 1_048_576 },
      exceeds_200k_tokens: true,
      terminal_width: 130,
    };
    const tel = makeTelemetry({ ctxUsed: 25_000, providerInputTokens: 512_580, compacted: true });

    const usageLine = stripAnsi(buildUsageLine(data, DEFAULT_HUD_CONFIG, tel));
    assert.ok(usageLine.includes('Context █░░░░░░░░░ 5% (~25k/512k)'), usageLine);
    assert.deepEqual(formatTelemetryFields(tel).ctx, { text: '~25k/512k (5%)', pct: 5 });
    assert.equal(resolveEffectiveExceeds200k(data, tel), false);
  });

  void it('keeps local ctxUsed when providerInputTokens is lower than local estimate', () => {
    const data: StatusLineData = {
      context_window: { used_percentage: 3.1, context_window_size: 1_048_576 },
      terminal_width: 130,
    };
    const tel = makeTelemetry({ ctxUsed: 32_805, providerInputTokens: 25_330, compacted: false });

    const usageLine = stripAnsi(buildUsageLine(data, DEFAULT_HUD_CONFIG, tel));
    assert.ok(usageLine.includes('Context █░░░░░░░░░ 6% (33k/512k)'), usageLine);
    assert.deepEqual(formatTelemetryFields(tel).ctx, { text: '33k/512k (6%)', pct: 6 });
  });

  void it('retains earlier SQLite ctxMax across collector evaluation during active compaction instead of reverting to 1M', () => {
    const data: StatusLineData = {
      context_window: { used_percentage: 48.9, context_window_size: 1_048_576 },
      terminal_width: 130,
    };
    const evaluated = evaluateSessionTelemetry({
      rows: [
        {
          in: 5_000,
          out: 100,
          cw: 0,
          cr: 195_000,
          ttft: 1,
          stream: 1,
          ctxUsed: 200_000,
          ctxMax: 512_000,
          stepIdx: 8,
          modelKey: 'Gemini 4 Hydrogen (High)',
        },
        {
          in: 5_000,
          out: 100,
          cw: 0,
          cr: 215_000,
          ttft: 1,
          stream: 1,
          ctxUsed: 200_000,
          ctxMax: 0,
          stepIdx: 10,
          modelKey: 'Gemini 4 Hydrogen (High)',
        },
      ],
      tail: null,
      ckpt: { idx: 12, compactionCount: 1, msgTokensEstimate: 5_000, hasPostPlanner: false },
      data,
    });
    assert.equal(evaluated.compacted, true);
    assert.equal(evaluated.ctxMax, 512_000);
    assert.equal(evaluated.ctxUsed, 25_000);

    const usageLine = stripAnsi(buildUsageLine(data, DEFAULT_HUD_CONFIG, evaluated));
    assert.ok(usageLine.includes('Context █░░░░░░░░░ 5% (~25k/512k)'), usageLine);
  });

  void it('hides compacted bar instead of synthesizing 1M capacity when no SQLite row recorded ctxMax', () => {
    const data: StatusLineData = {
      context_window: { used_percentage: 48.9, context_window_size: 1_048_576 },
      terminal_width: 130,
    };
    const withMax = evaluateSessionTelemetry({
      rows: [
        { in: 5_000, out: 100, cw: 0, cr: 215_000, ttft: 1, stream: 1, ctxUsed: 200_000, ctxMax: 512_000, stepIdx: 10 },
      ],
      tail: null,
      ckpt: { idx: 12, compactionCount: 1, msgTokensEstimate: 5_000, hasPostPlanner: false },
      data,
    });
    assert.ok(stripAnsi(buildUsageLine(data, DEFAULT_HUD_CONFIG, withMax)).includes('(~25k/512k)'));

    const evaluated = evaluateSessionTelemetry({
      rows: [{ in: 5_000, out: 100, cw: 0, cr: 215_000, ttft: 1, stream: 1, ctxUsed: 200_000, ctxMax: 0, stepIdx: 10 }],
      tail: null,
      ckpt: { idx: 12, compactionCount: 1, msgTokensEstimate: 5_000, hasPostPlanner: false },
      data,
    });
    assert.equal(evaluated.compacted, true);
    assert.equal(evaluated.ctxMax, null);
    assert.equal(evaluated.ctxUsed, 25_000);

    assert.equal(stripAnsi(formatContextCapacity(data.context_window, evaluated)), '');
    assert.equal(stripAnsi(buildUsageLine(data, DEFAULT_HUD_CONFIG, evaluated)), '');
  });

  void it('renders percent-only across HUD and telemetry fields when active compaction degrades on /model switch', () => {
    const data: StatusLineData = {
      model: { display_name: 'Claude Sonnet 4.6 (Thinking)' },
      context_window: { used_percentage: 4.0, context_window_size: 200_000 },
      terminal_width: 130,
    };
    const evaluated = evaluateSessionTelemetry({
      rows: [
        {
          in: 5_000,
          out: 100,
          cw: 0,
          cr: 195_000,
          ttft: 1,
          stream: 1,
          ctxUsed: 200_000,
          ctxMax: 512_000,
          stepIdx: 10,
          modelEnum: 1525,
          modelKey: 'Gemini 4 Hydrogen (High)',
        },
      ],
      tail: null,
      ckpt: { idx: 12, compactionCount: 1, msgTokensEstimate: 5_000, hasPostPlanner: false },
      data,
    });
    assert.equal(evaluated.compacted, true);
    assert.equal(evaluated.ctxMax, null);
    assert.equal(evaluated.ctxPctFallback, 4.0);

    const usageLine = stripAnsi(buildUsageLine(data, DEFAULT_HUD_CONFIG, evaluated));
    assert.ok(usageLine.includes('Context █░░░░░░░░░ 4%'), usageLine);
    assert.equal(usageLine.includes('/512k'), false, usageLine);
    assert.equal(stripAnsi(formatContextCapacity(data.context_window, evaluated)), '');
    assert.deepEqual(formatTelemetryFields(evaluated).ctx, { text: '4%', pct: 4 });
  });

  void it('renders percent-only without fabricating token capacity when ctxUsed is absent despite ctxMax being recorded', () => {
    const data: StatusLineData = {
      context_window: { used_percentage: 12.0, context_window_size: 1_048_576 },
      terminal_width: 130,
    };
    const baseline = evaluateSessionTelemetry({
      rows: [
        { in: 5_000, out: 100, cw: 0, cr: 50_000, ttft: 1, stream: 1, ctxUsed: 120_000, ctxMax: 512_000, stepIdx: 1 },
      ],
      tail: null,
      ckpt: null,
      data,
    });
    assert.equal(stripAnsi(formatContextCapacity(data.context_window, baseline)), '(120k/512k)');

    const evaluated = evaluateSessionTelemetry({
      rows: [{ in: 5_000, out: 100, cw: 0, cr: 50_000, ttft: 1, stream: 1, ctxUsed: 0, ctxMax: 512_000, stepIdx: 1 }],
      tail: null,
      ckpt: null,
      data,
    });
    const usageLine = stripAnsi(buildUsageLine(data, DEFAULT_HUD_CONFIG, evaluated));
    assert.ok(usageLine.includes('Context █░░░░░░░░░ 12%'), usageLine);
    assert.equal(usageLine.includes('/512k'), false, usageLine);
    assert.equal(stripAnsi(formatContextCapacity(data.context_window, evaluated)), '');
    assert.deepEqual(formatTelemetryFields(evaluated).ctx, { text: '12%', pct: 12 });
  });

  void it('prefers reconciled telemetry.ctxPctFallback over raw ctxObj.used_percentage when ctxMax is absent', () => {
    const ctxObj = { used_percentage: 42.0, context_window_size: 1_048_576 };
    const fallbackOnly = resolveContextDisplay(
      ctxObj,
      makeTelemetry({ ctxUsed: null, ctxMax: null, providerInputTokens: null }),
    );
    assert.equal(fallbackOnly?.pct, 42.0);

    const reconciled = resolveContextDisplay(
      ctxObj,
      makeTelemetry({ ctxUsed: null, ctxMax: null, providerInputTokens: null, ctxPctFallback: 17.5 }),
    );
    assert.equal(reconciled?.pct, 17.5);
  });
});
