import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  type ContextBudgetReconciliationInput,
  didNonOrchestratorModelSwitch,
  parseAutoCompactOverride,
  reconcileContextBudget,
} from '../context-budget.ts';
import { parseModelAndEffort } from '../model-names.ts';

function makeInput(overrides: Partial<ContextBudgetReconciliationInput> = {}): ContextBudgetReconciliationInput {
  return {
    genCount: 3,
    sqliteCtxUsed: 120_000,
    sqliteCtxMax: 512_000,
    compacted: false,
    isOrchestrator: false,
    lastModelName: 'Gemini 4 Hydrogen (High)',
    activeModelName: 'Gemini 4 Hydrogen (High)',
    activeModelId: null,
    stdinUsedPct: 23.4,
    nominalWindowSize: 1_048_576,
    autoCompactOverrideRaw: null,
    dbReadFailed: false,
    ...overrides,
  };
}

void describe('context-budget edge cases and invariants', () => {
  void it('rejects fractional, sub-1, and non-safe integer nominalWindowSize while accepting valid positive safe integers', () => {
    assert.equal(parseAutoCompactOverride('100%', 1_000_000)?.resolvedTokens, 1_000_000);
    assert.equal(parseAutoCompactOverride('50%', 1_000_000)?.resolvedTokens, 500_000);

    assert.equal(parseAutoCompactOverride('300K', 0.5)?.resolvedTokens, 300_000);
    assert.equal(parseAutoCompactOverride('50%', 0.5)?.resolvedTokens, null);
    assert.equal(parseAutoCompactOverride('50%', 1_000_000.5)?.resolvedTokens, null);
    assert.equal(parseAutoCompactOverride('50%', 1e22)?.resolvedTokens, null);
  });

  void it('rejects >100% float-rounded percent overrides while accepting 100%', () => {
    assert.equal(parseAutoCompactOverride('100%', 1_000_000)?.resolvedTokens, 1_000_000);
    assert.equal(parseAutoCompactOverride('100.00000000000000001%', 1_000_000), null);
  });

  void it('normalizes leading zeros on percent override displayLabel consistently with integer overrides', () => {
    assert.equal(parseAutoCompactOverride('05%', 1_000_000)?.displayLabel, '5%');
    assert.equal(parseAutoCompactOverride('00.5%', 1_000_000)?.displayLabel, '0.5%');
  });

  void it('rejects fractional sqliteCtxMax and sqliteCtxUsed in reconcileContextBudget while accepting integer bounds', () => {
    const valid = reconcileContextBudget(
      makeInput({ sqliteCtxUsed: 120_000, sqliteCtxMax: 512_000, stdinUsedPct: 23.4 }),
    );
    assert.equal(valid.source, 'sqlite');
    assert.equal(valid.ctxMax, 512_000);

    const subOneMax = reconcileContextBudget(
      makeInput({ sqliteCtxUsed: 120_000, sqliteCtxMax: 0.5, stdinUsedPct: 12.0 }),
    );
    assert.equal(subOneMax.source, 'stdin-pct-only');
    assert.equal(subOneMax.ctxMax, null);

    const fractionalMax = reconcileContextBudget(
      makeInput({ sqliteCtxUsed: 120_000, sqliteCtxMax: 512_000.8, stdinUsedPct: 23.4 }),
    );
    assert.equal(fractionalMax.source, 'stdin-pct-only');
    assert.equal(fractionalMax.ctxMax, null);

    const fractionalUsed = reconcileContextBudget(
      makeInput({ sqliteCtxUsed: 120_000.4, sqliteCtxMax: 512_000, stdinUsedPct: 23.4 }),
    );
    assert.equal(fractionalUsed.source, 'stdin-pct-only');
    assert.equal(fractionalUsed.ctxUsed, null);
    assert.equal(fractionalUsed.ctxMax, null);
  });

  void it('normalizes adversarial long whitespace model names in linear time without ReDoS stalling', () => {
    assert.equal(
      didNonOrchestratorModelSwitch('Gemini 4 Hydrogen (High)', 'Claude Sonnet 4.6 (Thinking)', null, false),
      true,
    );
    const hostile = `a${' '.repeat(100_000)}b`;
    const startedMs = performance.now();
    const switched = didNonOrchestratorModelSwitch(hostile, 'Gemini 4 Hydrogen (High)', null, false);
    const elapsedMs = performance.now() - startedMs;
    assert.equal(switched, false);
    assert.ok(elapsedMs < 100, `expected linear normalization < 100ms, took ${elapsedMs.toFixed(1)}ms`);

    const normalDisplay = parseModelAndEffort({ model: { display_name: 'Gemini 4 Hydrogen (XHigh)' } });
    assert.equal(normalDisplay.name, 'G4 Hydrogen');
    assert.equal(normalDisplay.effort, 'xhigh');
    const displayStartMs = performance.now();
    const hostileDisplay = parseModelAndEffort({ model: { display_name: hostile } });
    const displayElapsedMs = performance.now() - displayStartMs;
    assert.equal(hostileDisplay.effort, '');
    assert.ok(
      displayElapsedMs < 100,
      `expected linear parseModelAndEffort < 100ms, took ${displayElapsedMs.toFixed(1)}ms`,
    );
  });

  void it('blocks old-host nominal override adoption within 5% of nominal or when clamped while adopting distinct corroborated overrides', () => {
    const distinctCorroborated = reconcileContextBudget(
      makeInput({
        sqliteCtxUsed: 100_000,
        sqliteCtxMax: 512_000,
        nominalWindowSize: 1_000_000,
        stdinUsedPct: 12.5,
        autoCompactOverrideRaw: '800K',
      }),
    );
    assert.equal(distinctCorroborated.source, 'override');
    assert.equal(distinctCorroborated.ctxMax, 800_000);

    const nearNominalCases: ReadonlyArray<{ override: string; nominal: number; stdinPct: number }> = [
      { override: '950K', nominal: 1_000_000, stdinPct: 10.0 },
      { override: '1M', nominal: 1_048_576, stdinPct: 9.537 },
      { override: '100%', nominal: 1_000_000, stdinPct: 10.0 },
      { override: '2M', nominal: 1_000_000, stdinPct: 10.0 },
    ];
    for (const tc of nearNominalCases) {
      const res = reconcileContextBudget(
        makeInput({
          sqliteCtxUsed: 100_000,
          sqliteCtxMax: 512_000,
          nominalWindowSize: tc.nominal,
          stdinUsedPct: tc.stdinPct,
          autoCompactOverrideRaw: tc.override,
        }),
      );
      assert.equal(res.source, 'sqlite', `expected sqlite for old-host override ${tc.override}`);
      assert.equal(res.ctxMax, 512_000, `expected 512k kept for old-host override ${tc.override}`);
    }
  });

  void it('degrades non-Orchestrator /model switch even when stdinUsedPct is absent while preserving effort-only switches', () => {
    const effortOnly = reconcileContextBudget(
      makeInput({
        lastModelName: 'Gemini 4 Hydrogen (High)',
        activeModelName: 'Gemini 4 Hydrogen (XHigh)',
        stdinUsedPct: null,
      }),
    );
    assert.equal(effortOnly.source, 'sqlite');
    assert.equal(effortOnly.ctxMax, 512_000);

    const switched = reconcileContextBudget(
      makeInput({
        lastModelName: 'Gemini 4 Hydrogen (High)',
        activeModelName: 'Claude Sonnet 4.6 (Thinking)',
        stdinUsedPct: null,
      }),
    );
    assert.deepEqual(switched, {
      source: 'stdin-pct-only',
      ctxUsed: null,
      ctxMax: null,
      ctxPctFallback: null,
      activeOverrideLabel: null,
    });
  });

  void it('degrades moderate /resume override unset increases such as 400K -> 512K while preserving old-host 512K under 1M', () => {
    const oldHost = reconcileContextBudget(
      makeInput({
        sqliteCtxUsed: 180_000,
        sqliteCtxMax: 512_000,
        nominalWindowSize: 1_048_576,
        stdinUsedPct: 17.2,
        autoCompactOverrideRaw: null,
      }),
    );
    assert.equal(oldHost.source, 'sqlite');
    assert.equal(oldHost.ctxMax, 512_000);

    const moderateUnset = reconcileContextBudget(
      makeInput({
        sqliteCtxUsed: 180_000,
        sqliteCtxMax: 400_000,
        nominalWindowSize: 1_048_576,
        stdinUsedPct: 35.16,
        autoCompactOverrideRaw: null,
      }),
    );
    assert.deepEqual(moderateUnset, {
      source: 'stdin-pct-only',
      ctxUsed: null,
      ctxMax: null,
      ctxPctFallback: 35.16,
      activeOverrideLabel: null,
    });
  });

  void it('keeps Orchestrator min(planner, executor) ceiling locked against override adoption while allowing non-Orchestrator adoption', () => {
    const singleModel = reconcileContextBudget(
      makeInput({
        isOrchestrator: false,
        sqliteCtxUsed: 120_000,
        sqliteCtxMax: 256_000,
        stdinUsedPct: 23.4,
        autoCompactOverrideRaw: '512K',
      }),
    );
    assert.equal(singleModel.source, 'override');
    assert.equal(singleModel.ctxMax, 512_000);

    const orchestrator = reconcileContextBudget(
      makeInput({
        isOrchestrator: true,
        sqliteCtxUsed: 120_000,
        sqliteCtxMax: 256_000,
        stdinUsedPct: 23.4,
        autoCompactOverrideRaw: '512K',
      }),
    );
    assert.equal(orchestrator.source, 'sqlite');
    assert.equal(orchestrator.ctxMax, 256_000);
    assert.equal(orchestrator.activeOverrideLabel, null);
  });

  void it('preserves sqliteCtxUsed on warm non-compacted sessions missing sqliteCtxMax while keeping ctxMax null', () => {
    const res = reconcileContextBudget(
      makeInput({
        genCount: 2,
        sqliteCtxUsed: 180_000,
        sqliteCtxMax: null,
        stdinUsedPct: 17.2,
      }),
    );
    assert.deepEqual(res, {
      source: 'stdin-pct-only',
      ctxUsed: 180_000,
      ctxMax: null,
      ctxPctFallback: 17.2,
      activeOverrideLabel: null,
    });
  });

  void it('degrades to stdin-pct-only when sqliteCtxUsed is absent despite sqliteCtxMax being recorded', () => {
    const baseline = reconcileContextBudget(
      makeInput({
        genCount: 1,
        sqliteCtxUsed: 120_000,
        sqliteCtxMax: 512_000,
        stdinUsedPct: 23.4,
      }),
    );
    assert.equal(baseline.source, 'sqlite');
    assert.equal(baseline.ctxMax, 512_000);

    const res = reconcileContextBudget(
      makeInput({
        genCount: 1,
        sqliteCtxUsed: null,
        sqliteCtxMax: 512_000,
        stdinUsedPct: 12.0,
      }),
    );
    assert.deepEqual(res, {
      source: 'stdin-pct-only',
      ctxUsed: null,
      ctxMax: null,
      ctxPctFallback: 12.0,
      activeOverrideLabel: null,
    });
  });

  void it('degrades to stdin-pct-only on compacted /model switch even when sqliteCtxMax is absent', () => {
    const sameModel = reconcileContextBudget(
      makeInput({
        genCount: 2,
        compacted: true,
        sqliteCtxUsed: 25_000,
        sqliteCtxMax: null,
        lastModelName: 'Gemini 4 Hydrogen (High)',
        activeModelName: 'Gemini 4 Hydrogen (High)',
        stdinUsedPct: 4.0,
      }),
    );
    assert.equal(sameModel.source, 'compacted-no-max');
    assert.equal(sameModel.ctxPctFallback, null);

    const switched = reconcileContextBudget(
      makeInput({
        genCount: 2,
        compacted: true,
        sqliteCtxUsed: 25_000,
        sqliteCtxMax: null,
        lastModelName: 'Gemini 4 Hydrogen (High)',
        activeModelName: 'Claude Sonnet 4.6 (Thinking)',
        stdinUsedPct: 4.0,
      }),
    );
    assert.deepEqual(switched, {
      source: 'stdin-pct-only',
      ctxUsed: null,
      ctxMax: null,
      ctxPctFallback: 4.0,
      activeOverrideLabel: null,
    });
  });

  void it('suppresses activeOverrideLabel on Orchestrator sessions even when sqliteCtxMax equals the parsed override', () => {
    const singleModel = reconcileContextBudget(
      makeInput({
        isOrchestrator: false,
        sqliteCtxUsed: 120_000,
        sqliteCtxMax: 512_000,
        stdinUsedPct: 23.4,
        autoCompactOverrideRaw: '512K',
      }),
    );
    assert.equal(singleModel.activeOverrideLabel, '512K');

    const orchestrator = reconcileContextBudget(
      makeInput({
        isOrchestrator: true,
        sqliteCtxUsed: 120_000,
        sqliteCtxMax: 512_000,
        stdinUsedPct: 23.4,
        autoCompactOverrideRaw: '512K',
      }),
    );
    assert.equal(orchestrator.source, 'sqlite');
    assert.equal(orchestrator.activeOverrideLabel, null);
  });

  void it('uses activeModelId to avoid false /model switch when display_name is a shorthand label', () => {
    assert.equal(
      didNonOrchestratorModelSwitch('Claude Sonnet 4.6 (Thinking)', 'Claude 4.6', 'claude-opus-4-6-thinking', false),
      true,
    );
    assert.equal(
      didNonOrchestratorModelSwitch('Claude Opus 4.6 (Thinking)', 'Claude 4.6', 'claude-opus-4-6-thinking', false),
      false,
    );
  });

  void it('ignores ANSI terminal escapes when comparing model families for /model switch detection', () => {
    assert.equal(
      didNonOrchestratorModelSwitch('Gemini 4 Hydrogen (High)', '\x1b[2JClaude Sonnet 4.6 (Thinking)', null, false),
      true,
    );
    assert.equal(
      didNonOrchestratorModelSwitch('Gemini 4 Hydrogen (High)', '\x1b[2JGemini 4 Hydrogen (High)', null, false),
      false,
    );
  });

  void it('requires exact token match for token-kind activeOverrideLabel', () => {
    const exactToken = reconcileContextBudget(
      makeInput({
        sqliteCtxUsed: 150_000,
        sqliteCtxMax: 512_000,
        stdinUsedPct: 29.3,
        autoCompactOverrideRaw: '512K',
      }),
    );
    assert.equal(exactToken.activeOverrideLabel, '512K');

    const nearTokenMismatch = reconcileContextBudget(
      makeInput({
        sqliteCtxUsed: 150_000,
        sqliteCtxMax: 512_000,
        stdinUsedPct: 29.3,
        autoCompactOverrideRaw: '510K',
      }),
    );
    assert.equal(nearTokenMismatch.activeOverrideLabel, null);
  });

  void it('uses relative 1% rounding tolerance for percent-kind activeOverrideLabel without a 1000-token floor', () => {
    const percentRounded = reconcileContextBudget(
      makeInput({
        sqliteCtxUsed: 150_000,
        sqliteCtxMax: 524_000,
        nominalWindowSize: 1_048_576,
        stdinUsedPct: 28.6,
        autoCompactOverrideRaw: '50%',
      }),
    );
    assert.equal(percentRounded.activeOverrideLabel, '50%');

    const smallBudgetMismatch = reconcileContextBudget(
      makeInput({
        sqliteCtxUsed: 4_000,
        sqliteCtxMax: 9_000,
        nominalWindowSize: 1_000_000,
        stdinUsedPct: 44.4,
        autoCompactOverrideRaw: '1%',
      }),
    );
    assert.equal(smallBudgetMismatch.activeOverrideLabel, null);

    const tinyOver1Pct = reconcileContextBudget(
      makeInput({
        sqliteCtxUsed: 10,
        sqliteCtxMax: 21,
        nominalWindowSize: 1_000_000,
        stdinUsedPct: 47.6,
        autoCompactOverrideRaw: '0.002%',
      }),
    );
    assert.equal(tinyOver1Pct.activeOverrideLabel, null);

    const exact1PctBoundary = reconcileContextBudget(
      makeInput({
        sqliteCtxUsed: 50,
        sqliteCtxMax: 101,
        nominalWindowSize: 1_000_000,
        stdinUsedPct: 49.5,
        autoCompactOverrideRaw: '0.01%',
      }),
    );
    assert.equal(exact1PctBoundary.activeOverrideLabel, '0.01%');
  });

  void it('degrades low-utilization /resume override unset (24k: 200K -> 512K under 1M) while keeping old-host nominal', () => {
    const oldHostLow = reconcileContextBudget(
      makeInput({
        sqliteCtxUsed: 24_000,
        sqliteCtxMax: 200_000,
        nominalWindowSize: 1_048_576,
        stdinUsedPct: 2.2888,
        autoCompactOverrideRaw: null,
      }),
    );
    assert.equal(oldHostLow.source, 'sqlite');
    assert.equal(oldHostLow.ctxMax, 200_000);

    const unsetLow = reconcileContextBudget(
      makeInput({
        sqliteCtxUsed: 24_000,
        sqliteCtxMax: 200_000,
        nominalWindowSize: 1_048_576,
        stdinUsedPct: 4.6875,
        autoCompactOverrideRaw: null,
      }),
    );
    assert.deepEqual(unsetLow, {
      source: 'stdin-pct-only',
      ctxUsed: null,
      ctxMax: null,
      ctxPctFallback: 4.6875,
      activeOverrideLabel: null,
    });
  });
});
