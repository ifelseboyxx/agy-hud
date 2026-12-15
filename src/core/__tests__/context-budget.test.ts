import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  AUTO_COMPACT_OVERRIDE_ENV,
  type ContextBudgetReconciliationInput,
  didNonOrchestratorModelSwitch,
  parseAutoCompactOverride,
  reconcileContextBudget,
  type ReconciledContextBudget,
  sanitizeAutoCompactOverrideRaw,
} from '../context-budget.ts';

function assertStdinPctOnly(res: ReconciledContextBudget, pct: number): void {
  assert.deepEqual(res, {
    source: 'stdin-pct-only',
    ctxUsed: null,
    ctxMax: null,
    ctxPctFallback: pct,
    activeOverrideLabel: null,
  });
}

function makeReconcileInput(
  overrides: Partial<ContextBudgetReconciliationInput> = {},
): ContextBudgetReconciliationInput {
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

void describe('parseAutoCompactOverride & sanitizeAutoCompactOverrideRaw', () => {
  void it('exports the canonical host environment variable name', () => {
    assert.equal(AUTO_COMPACT_OVERRIDE_ENV, 'AGY_CLI_AUTO_COMPACT_OVERRIDE');
  });

  void it('parses raw positive integers and rejects values exceeding nominalWindowSize', () => {
    const withinWindow = parseAutoCompactOverride(' 0250000 ', 1_000_000);
    assert.deepEqual(withinWindow, {
      raw: '0250000',
      displayLabel: '250000',
      kind: 'tokens',
      resolvedTokens: 250_000,
      percent: null,
    });

    assert.equal(parseAutoCompactOverride('2000000', 1_048_576), null);
    assert.equal(parseAutoCompactOverride('2000000', null)?.resolvedTokens, 2_000_000);
  });

  void it('parses case-insensitive decimal K and M shorthands with exact decimal floor and rejects over-window values', () => {
    const kVal = parseAutoCompactOverride(' 200k ', 1_048_576);
    assert.deepEqual(kVal, {
      raw: '200k',
      displayLabel: '200K',
      kind: 'tokens',
      resolvedTokens: 200_000,
      percent: null,
    });

    assert.equal(parseAutoCompactOverride('300.0009K', 1_048_576)?.resolvedTokens, 300_000);
    assert.equal(parseAutoCompactOverride('1.5m', 1_000_000), null);
    assert.equal(parseAutoCompactOverride('1.5m', null)?.resolvedTokens, 1_500_000);
  });

  void it('parses percentage overrides using exact decimal floor and rejects sub-1-token percentages', () => {
    const withNominal = parseAutoCompactOverride('80%', 1_048_576);
    assert.deepEqual(withNominal, {
      raw: '80%',
      displayLabel: '80%',
      kind: 'percent',
      resolvedTokens: 838_860,
      percent: 80,
    });

    const withoutNominal = parseAutoCompactOverride('0.5%', null);
    assert.deepEqual(withoutNominal, {
      raw: '0.5%',
      displayLabel: '0.5%',
      kind: 'percent',
      resolvedTokens: null,
      percent: 0.5,
    });

    assert.equal(parseAutoCompactOverride('0.000001%', 1_048_576), null);
  });

  void it('rejects malformed, out-of-range, and control-char inputs while accepting a valid positive control', () => {
    assert.equal(parseAutoCompactOverride('200K', 1_000_000)?.resolvedTokens, 200_000);

    const invalidInputs = [
      null,
      undefined,
      '',
      '   ',
      '0',
      '0K',
      '0%',
      '-200K',
      '101%',
      'NaN',
      'Infinity',
      '200 K',
      '1e5',
      '200K\n',
      '\x1b[31m200K',
      '1'.repeat(33),
      '9007199254740992',
    ];
    for (const raw of invalidInputs) {
      assert.equal(parseAutoCompactOverride(raw, 1_000_000), null, `expected null for ${String(raw)}`);
    }
  });

  void it('sanitizes valid boundary strings and rejects non-strings or invalid labels', () => {
    assert.equal(sanitizeAutoCompactOverrideRaw(' 300k '), '300K');
    assert.equal(sanitizeAutoCompactOverrideRaw(300_000), null);
    assert.equal(sanitizeAutoCompactOverrideRaw('bad\x1b'), null);
    assert.equal(sanitizeAutoCompactOverrideRaw('0%'), null);
  });
});

void describe('didNonOrchestratorModelSwitch', () => {
  void it('returns true when canonical model families differ across names, placeholders, or numeric enums', () => {
    assert.equal(
      didNonOrchestratorModelSwitch('Gemini 4 Hydrogen (High)', 'Claude Sonnet 4.6 (Thinking)', null, false),
      true,
    );
    assert.equal(didNonOrchestratorModelSwitch('MODEL_PLACEHOLDER_M525', null, '1026', false), true);
  });

  void it('returns false for effort-only, thinking-suffix, or prefix-alias differences in the same model family', () => {
    assert.equal(didNonOrchestratorModelSwitch('Gemini 4 Hydrogen (High)', 'G4 Hydrogen (XHigh)', null, false), false);
    assert.equal(didNonOrchestratorModelSwitch('Claude Opus 4.6 (Thinking)', 'Opus 4.6', null, false), false);
    assert.equal(
      didNonOrchestratorModelSwitch('gemini-4-neon-tiered-high', 'Gemini 4 Neon (XHigh)', null, false),
      false,
    );
  });

  void it('returns false for Orchestrator sessions while detecting the same family switch on non-Orchestrator', () => {
    assert.equal(
      didNonOrchestratorModelSwitch('Gemini 4 Hydrogen (High)', 'Claude Opus 4.6 (Thinking)', null, false),
      true,
    );
    assert.equal(
      didNonOrchestratorModelSwitch('Gemini 4 Hydrogen (High)', 'Claude Opus 4.6 (Thinking)', null, true),
      false,
    );
  });

  void it('returns false for unresolved future placeholders or unknown numeric enums while accepting known placeholders', () => {
    assert.equal(didNonOrchestratorModelSwitch('MODEL_PLACEHOLDER_M35', 'Gemini 4 Hydrogen (High)', null, false), true);
    assert.equal(
      didNonOrchestratorModelSwitch('MODEL_PLACEHOLDER_M999', 'Gemini 4 Hydrogen (High)', null, false),
      false,
    );
    assert.equal(didNonOrchestratorModelSwitch('Gemini 4 Hydrogen (High)', null, '9999', false), false);
  });
});

void describe('reconcileContextBudget', () => {
  void it('returns stdin-pct-only without synthesizing nominalWindowSize on cold sessions (genCount === 0)', () => {
    const res = reconcileContextBudget(
      makeReconcileInput({
        genCount: 0,
        sqliteCtxUsed: null,
        sqliteCtxMax: null,
        stdinUsedPct: 13.4,
        nominalWindowSize: 1_048_576,
        autoCompactOverrideRaw: '200K',
      }),
    );
    assertStdinPctOnly(res, 13.4);
  });

  void it('returns degraded when dbReadFailed is true on a cold session while showing pct when readable', () => {
    const readable = reconcileContextBudget(
      makeReconcileInput({
        genCount: 0,
        sqliteCtxUsed: null,
        sqliteCtxMax: null,
        stdinUsedPct: 13.4,
        dbReadFailed: false,
      }),
    );
    assert.equal(readable.source, 'stdin-pct-only');
    assert.equal(readable.ctxPctFallback, 13.4);

    const res = reconcileContextBudget(
      makeReconcileInput({
        genCount: 0,
        sqliteCtxUsed: null,
        sqliteCtxMax: null,
        stdinUsedPct: 13.4,
        dbReadFailed: true,
      }),
    );
    assert.deepEqual(res, {
      source: 'degraded',
      ctxUsed: null,
      ctxMax: null,
      ctxPctFallback: null,
      activeOverrideLabel: null,
    });
  });

  void it('returns compacted-no-max preserving sqliteCtxUsed when compacted without sqliteCtxMax', () => {
    const res = reconcileContextBudget(
      makeReconcileInput({
        genCount: 2,
        sqliteCtxUsed: 25_000,
        sqliteCtxMax: null,
        compacted: true,
        stdinUsedPct: 2.5,
      }),
    );
    assert.deepEqual(res, {
      source: 'compacted-no-max',
      ctxUsed: 25_000,
      ctxMax: null,
      ctxPctFallback: null,
      activeOverrideLabel: null,
    });
  });

  void it('adopts a corroborated /resume override increase (200K -> 300K)', () => {
    const res = reconcileContextBudget(
      makeReconcileInput({
        sqliteCtxUsed: 120_000,
        sqliteCtxMax: 200_000,
        stdinUsedPct: 40.0,
        autoCompactOverrideRaw: '300K',
      }),
    );
    assert.deepEqual(res, {
      source: 'override',
      ctxUsed: 120_000,
      ctxMax: 300_000,
      ctxPctFallback: null,
      activeOverrideLabel: '300K',
    });
  });

  void it('adopts a corroborated /resume override decrease (512K -> 200K)', () => {
    const res = reconcileContextBudget(
      makeReconcileInput({
        sqliteCtxUsed: 120_000,
        sqliteCtxMax: 512_000,
        stdinUsedPct: 60.0,
        autoCompactOverrideRaw: '200K',
      }),
    );
    assert.deepEqual(res, {
      source: 'override',
      ctxUsed: 120_000,
      ctxMax: 200_000,
      ctxPctFallback: null,
      activeOverrideLabel: '200K',
    });
  });

  void it('rejects an uncorroborated override on an ineligible model while adopting when corroborated', () => {
    const corroborated = reconcileContextBudget(
      makeReconcileInput({
        sqliteCtxUsed: 120_000,
        sqliteCtxMax: 512_000,
        stdinUsedPct: 60.0,
        autoCompactOverrideRaw: '200K',
      }),
    );
    assert.equal(corroborated.source, 'override');

    const ineligible = reconcileContextBudget(
      makeReconcileInput({
        sqliteCtxUsed: 120_000,
        sqliteCtxMax: 512_000,
        stdinUsedPct: 23.4,
        autoCompactOverrideRaw: '200K',
      }),
    );
    assert.deepEqual(ineligible, {
      source: 'sqlite',
      ctxUsed: 120_000,
      ctxMax: 512_000,
      ctxPctFallback: null,
      activeOverrideLabel: null,
    });
  });

  void it('blocks false override adoption when stdinUsedPct matches an older host nominal 1M signature', () => {
    const corroborated = reconcileContextBudget(
      makeReconcileInput({
        sqliteCtxUsed: 100_000,
        sqliteCtxMax: 512_000,
        nominalWindowSize: 1_000_000,
        stdinUsedPct: 12.5,
        autoCompactOverrideRaw: '800K',
      }),
    );
    assert.equal(corroborated.source, 'override');

    const oldHostNominal = reconcileContextBudget(
      makeReconcileInput({
        sqliteCtxUsed: 100_000,
        sqliteCtxMax: 512_000,
        nominalWindowSize: 1_000_000,
        stdinUsedPct: 10.0,
        autoCompactOverrideRaw: '900K',
      }),
    );
    assert.deepEqual(oldHostNominal, {
      source: 'sqlite',
      ctxUsed: 100_000,
      ctxMax: 512_000,
      ctxPctFallback: null,
      activeOverrideLabel: null,
    });
  });

  void it('degrades to stdin-pct-only when an override is unset and ceiling rises, while keeping 512K under old-host 1M', () => {
    const oldHost512k = reconcileContextBudget(
      makeReconcileInput({
        sqliteCtxUsed: 120_000,
        sqliteCtxMax: 512_000,
        nominalWindowSize: 1_000_000,
        stdinUsedPct: 12.0,
        autoCompactOverrideRaw: null,
      }),
    );
    assert.equal(oldHost512k.source, 'sqlite');
    assert.equal(oldHost512k.ctxMax, 512_000);

    const unsetOverride = reconcileContextBudget(
      makeReconcileInput({
        sqliteCtxUsed: 120_000,
        sqliteCtxMax: 200_000,
        nominalWindowSize: 1_048_576,
        stdinUsedPct: 23.4,
        autoCompactOverrideRaw: null,
      }),
    );
    assertStdinPctOnly(unsetOverride, 23.4);
  });

  void it('degrades to stdin-pct-only when sqliteCtxMax exceeds the current model nominalWindowSize', () => {
    const validCeiling = reconcileContextBudget(
      makeReconcileInput({
        sqliteCtxUsed: 100_000,
        sqliteCtxMax: 200_000,
        nominalWindowSize: 200_000,
        stdinUsedPct: 50,
      }),
    );
    assert.equal(validCeiling.source, 'sqlite');

    const impossible = reconcileContextBudget(
      makeReconcileInput({
        sqliteCtxUsed: 100_000,
        sqliteCtxMax: 512_000,
        nominalWindowSize: 200_000,
        stdinUsedPct: 50,
      }),
    );
    assertStdinPctOnly(impossible, 50.0);
  });

  void it('degrades to stdin-pct-only on a non-Orchestrator /model switch while preserving effort-only changes', () => {
    const effortOnly = reconcileContextBudget(
      makeReconcileInput({
        lastModelName: 'Gemini 4 Hydrogen (High)',
        activeModelName: 'Gemini 4 Hydrogen (XHigh)',
        stdinUsedPct: 23.4,
      }),
    );
    assert.equal(effortOnly.source, 'sqlite');

    const switched = reconcileContextBudget(
      makeReconcileInput({
        lastModelName: 'Gemini 4 Hydrogen (High)',
        activeModelName: 'Claude Sonnet 4.6 (Thinking)',
        stdinUsedPct: 23.4,
      }),
    );
    assertStdinPctOnly(switched, 23.4);
  });

  void it('preserves SQLite budget for Orchestrator sessions even when last and active model names differ', () => {
    const res = reconcileContextBudget(
      makeReconcileInput({
        isOrchestrator: true,
        lastModelName: 'Gemini 4 Carbon (High)',
        activeModelName: 'Orchestrator (Carbon/Hydrogen)',
        stdinUsedPct: 23.4,
      }),
    );
    assert.deepEqual([res.source, res.ctxMax], ['sqlite', 512_000]);
  });

  void it('attaches activeOverrideLabel only when authoritative SQLite ctxMax matches the parsed override within tolerance', () => {
    const matching = reconcileContextBudget(
      makeReconcileInput({
        sqliteCtxUsed: 150_000,
        sqliteCtxMax: 300_000,
        stdinUsedPct: 50,
        autoCompactOverrideRaw: '300k',
      }),
    );
    assert.deepEqual([matching.source, matching.activeOverrideLabel], ['sqlite', '300K']);

    const mismatched = reconcileContextBudget(
      makeReconcileInput({
        sqliteCtxUsed: 150_000,
        sqliteCtxMax: 512_000,
        stdinUsedPct: 29.3,
        autoCompactOverrideRaw: '300k',
      }),
    );
    assert.deepEqual([mismatched.source, mismatched.activeOverrideLabel], ['sqlite', null]);
  });

  void it('suppresses activeOverrideLabel when a larger override exceeds a smaller model nominalWindowSize', () => {
    const valid = reconcileContextBudget(
      makeReconcileInput({
        sqliteCtxUsed: 80_000,
        sqliteCtxMax: 200_000,
        nominalWindowSize: 200_000,
        stdinUsedPct: 40,
        autoCompactOverrideRaw: '200K',
      }),
    );
    assert.equal(valid.activeOverrideLabel, '200K');

    const overWindow = reconcileContextBudget(
      makeReconcileInput({
        sqliteCtxUsed: 80_000,
        sqliteCtxMax: 200_000,
        nominalWindowSize: 200_000,
        stdinUsedPct: 40,
        autoCompactOverrideRaw: '300K',
      }),
    );
    assert.deepEqual([overWindow.source, overWindow.ctxMax, overWindow.activeOverrideLabel], ['sqlite', 200_000, null]);
  });

  void it('degrades to stdin-pct-only on a /model switch even when an override env is set, while keeping same-model override', () => {
    const sameModel = reconcileContextBudget(
      makeReconcileInput({
        lastModelName: 'Gemini 4 Hydrogen (High)',
        activeModelName: 'Gemini 4 Hydrogen (High)',
        sqliteCtxUsed: 120_000,
        sqliteCtxMax: 512_000,
        nominalWindowSize: 1_048_576,
        stdinUsedPct: 40,
        autoCompactOverrideRaw: '300K',
      }),
    );
    assert.deepEqual([sameModel.source, sameModel.ctxMax], ['override', 300_000]);

    const switched = reconcileContextBudget(
      makeReconcileInput({
        lastModelName: 'Gemini 4 Hydrogen (High)',
        activeModelName: 'Claude Sonnet 4.6 (Thinking)',
        sqliteCtxUsed: 120_000,
        sqliteCtxMax: 512_000,
        nominalWindowSize: 200_000,
        stdinUsedPct: 60,
        autoCompactOverrideRaw: '300K',
      }),
    );
    assertStdinPctOnly(switched, 60.0);
  });
});
