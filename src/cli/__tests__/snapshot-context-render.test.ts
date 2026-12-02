import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ActivitySnapshot } from '../../snapshot-types.ts';
import { renderStructuredInspectorLines } from '../snapshot-render.ts';

function makeContextSnapshot(telemetry: ActivitySnapshot['telemetry']): ActivitySnapshot {
  return {
    convId: 'ctx-bar-test',
    shortId: 'ctx-bar',
    title: 'Context Bar Test',
    model: 'Gemini 4 Neon',
    workspace: '/repo/ws',
    dataRoot: '/tmp/cli',
    resolutionTier: 'explicit',
    running: true,
    updatedAtMs: 1_780_000_000_000,
    ageLabel: '1s ago',
    livePid: null,
    turnPhase: 'working',
    siblingCandidates: [],
    siblingHint: '',
    telemetry,
    nominalContextWindowSize: 1_048_576,
    cost: null,
    quota: null,
    runningTools: [],
    completedTools: [],
    totalToolCalls: 0,
    skills: [],
    mcps: [],
    agentsKind: 'agents',
    agents: [],
    subagentRollup: null,
    todos: null,
  };
}

void describe('stacked context breakdown bar rendering', () => {
  void it('preserves free capacity proportion on narrow stacked context bars with many small categories', () => {
    const snap = makeContextSnapshot({
      genCount: 3,
      tps: null,
      ttft: null,
      cachePct: null,
      ctxUsed: 205_000,
      ctxMax: 512_000,
      contextBreakdown: {
        system: 1_000,
        rules: 1_000,
        skills: 1_000,
        subagents: 500,
        tools: 1_000,
        mcp: 200,
        workflows: 200,
        plugins: 200,
        flows: 200,
        messages: 199_700,
        free: 307_000,
        budget: 512_000,
        used: 205_000,
        compacted: false,
        estimatedMessages: false,
      },
    });
    const lines = renderStructuredInspectorLines(snap, { sections: ['context'], color: false, width: 26 });
    const barLine = lines.find((line) => /[█░]/.test(line))?.trim() ?? '';
    assert.equal(barLine.length, 16, `expected 16-cell bar, got ${barLine}`);
    assert.equal((barLine.match(/█/g) ?? []).length, 6, `expected 6 filled cells (40% of 16), got ${barLine}`);
    assert.equal((barLine.match(/░/g) ?? []).length, 10, `expected 10 free cells (60% of 16), got ${barLine}`);
  });

  void it('uses distinct colors for adjacent stacked context bar categories across all 10 groups', () => {
    const snap = makeContextSnapshot({
      genCount: 3,
      tps: null,
      ttft: null,
      cachePct: null,
      ctxUsed: 400_000,
      ctxMax: 500_000,
      contextBreakdown: {
        system: 40_000,
        rules: 40_000,
        skills: 40_000,
        subagents: 40_000,
        tools: 40_000,
        mcp: 40_000,
        workflows: 40_000,
        plugins: 40_000,
        flows: 40_000,
        messages: 40_000,
        free: 100_000,
        budget: 500_000,
        used: 400_000,
        compacted: false,
        estimatedMessages: false,
      },
    });
    const lines = renderStructuredInspectorLines(snap, { sections: ['context'], color: true, width: 60 });
    const barLine = lines.find((line) => line.includes('█')) ?? '';
    const colorRunRe = new RegExp(`(${String.fromCharCode(0x1b)}\\[[0-9;]*m)([█░]+)`, 'g');
    const colorRuns = [...barLine.matchAll(colorRunRe)].map((m) => m[1] ?? '');
    assert.equal(colorRuns.length, 11, `expected 10 used + 1 free color runs, got ${colorRuns.length}`);
    for (let i = 1; i < colorRuns.length; i += 1) {
      assert.notEqual(colorRuns[i], colorRuns[i - 1], `adjacent bar segments ${i - 1} and ${i} collided in color`);
    }
  });

  void it('fills the full stacked context bar when providerInputTokens saturates budget beyond local breakdown sum', () => {
    const snap = makeContextSnapshot({
      genCount: 5,
      tps: null,
      ttft: null,
      cachePct: null,
      ctxUsed: 337_348,
      ctxMax: 512_000,
      providerInputTokens: 512_580,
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
        free: 0,
        budget: 512_000,
        used: 512_580,
        compacted: false,
        estimatedMessages: false,
      },
    });
    const lines = renderStructuredInspectorLines(snap, { sections: ['context'], color: false, width: 51 });
    const barLine = lines.find((line) => /[█░]/.test(line))?.trim() ?? '';
    assert.equal(barLine.length, 40, `expected 40-cell bar, got ${barLine}`);
    assert.equal(barLine.includes('░'), false, `saturated bar must not show free cells: ${barLine}`);
  });

  void it('avoids adjacent color collisions on sparse stacked bars when middle categories are absent', () => {
    const snap = makeContextSnapshot({
      genCount: 2,
      tps: null,
      ttft: null,
      cachePct: null,
      ctxUsed: 300_000,
      ctxMax: 500_000,
      contextBreakdown: {
        system: 100_000,
        rules: 0,
        skills: 0,
        subagents: 0,
        tools: 0,
        mcp: 0,
        workflows: 0,
        plugins: 0,
        flows: 0,
        messages: 200_000,
        free: 200_000,
        budget: 500_000,
        used: 300_000,
        compacted: false,
        estimatedMessages: false,
      },
    });
    const lines = renderStructuredInspectorLines(snap, { sections: ['context'], color: true, width: 60 });
    const barLine = lines.find((line) => line.includes('█')) ?? '';
    const colorRunRe = new RegExp(`(${String.fromCharCode(0x1b)}\\[[0-9;]*m)([█░]+)`, 'g');
    const colorRuns = [...barLine.matchAll(colorRunRe)].map((m) => m[1] ?? '');
    assert.equal(colorRuns.length, 3, `expected system + messages + free runs, got ${colorRuns.length}`);
    assert.notEqual(colorRuns[0], colorRuns[1], 'sparse system and messages segments must not collide in color');
  });
});
