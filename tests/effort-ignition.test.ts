import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { renderHudFromData } from '../src/hud-entry.ts';
import type { RenderHudOptions, StatusLineData } from '../src/types.ts';

const ULTRA_PULSE_BG = '\x1b[48;2;108;52;168m';
const AMBER_PULSE_BG = '\x1b[48;2;134;82;24m';

function withHud(render: (sample: (data: Partial<StatusLineData>, options: RenderHudOptions) => string) => void): void {
  const cliHome = mkdtempSync(path.join(os.tmpdir(), 'agy-hud-ignition-e2e-'));
  try {
    render((data, options) =>
      renderHudFromData(
        { conversation_id: 'conv', agent_state: 'working', terminal_width: 110, ...data },
        {
          cliHome,
          hudConfig: { preset: 'minimal' },
          cliSettings: {},
          telemetry: { genCount: 0, tps: null, ttft: null, cachePct: null, ctxUsed: null, ctxMax: null },
          gitInfo: { branch: 'main', dirty: false },
          elapsedSeconds: 12,
          agyPid: null,
          env: { COLORTERM: 'truecolor' },
          ...options,
        },
      ),
    );
  } finally {
    rmSync(cliHome, { recursive: true, force: true });
  }
}

function neon(effort: string): Partial<StatusLineData> {
  return { model: { display_name: 'Gemini 4 Neon', effort } };
}

void describe('live effort ignition', () => {
  void it('expires a pulse on subsequent host frames during an active turn', () => {
    withHud((sample) => {
      sample(neon('high'), { nowSec: 100 });
      assert.ok(sample(neon('xhigh'), { nowSec: 100.3 }).includes(ULTRA_PULSE_BG));
      assert.equal(sample(neon('xhigh'), { nowSec: 101.8 }), sample(neon('xhigh'), { nowSec: 101.8, ignition: null }));
    });
  });

  void it('keeps an idle switch steady when the host will not schedule follow-up frames', () => {
    withHud((sample) => {
      sample(neon('high'), { nowSec: 100 });
      assert.ok(sample(neon('xhigh'), { nowSec: 100.3 }).includes(ULTRA_PULSE_BG));
      sample(neon('high'), { nowSec: 100.6 });
      assert.ok(!sample({ ...neon('xhigh'), agent_state: 'idle' }, { nowSec: 100.9 }).includes(ULTRA_PULSE_BG));
    });
  });

  void it('clears an in-flight pulse on an idle frame that omits model fields', () => {
    withHud((sample) => {
      sample(neon('high'), { nowSec: 100 });
      assert.ok(sample(neon('xhigh'), { nowSec: 100.3 }).includes(ULTRA_PULSE_BG));
      sample({ agent_state: 'idle' }, { nowSec: 100.6 });
      const resumed = sample(neon('xhigh'), { nowSec: 100.7 });
      const steady = sample(neon('xhigh'), { nowSec: 100.7, ignition: null });
      assert.equal(resumed, steady);
    });
  });

  void it('restores TrueColor without replaying a switch made in ANSI16', () => {
    withHud((sample) => {
      sample(neon('high'), { nowSec: 100 });
      assert.ok(sample(neon('xhigh'), { nowSec: 100.3 }).includes(ULTRA_PULSE_BG));
      sample(neon('high'), { nowSec: 100.6 });
      sample(neon('xhigh'), { nowSec: 100.9, env: { TERM: 'xterm' } });
      assert.ok(!sample(neon('xhigh'), { nowSec: 118.9 }).includes(ULTRA_PULSE_BG));
    });
  });

  void it('reopens a model segment without replaying a switch made while it was hidden', () => {
    withHud((sample) => {
      const hudConfig = { preset: 'minimal' as const, narrow: { segments: { model: false } } };
      sample(neon('high'), { nowSec: 100, hudConfig });
      assert.ok(sample(neon('xhigh'), { nowSec: 100.3, hudConfig }).includes(ULTRA_PULSE_BG));
      sample(neon('high'), { nowSec: 100.6, hudConfig });
      sample({ ...neon('xhigh'), terminal_width: 80 }, { nowSec: 100.9, hudConfig });
      assert.ok(!sample(neon('xhigh'), { nowSec: 101.2, hudConfig }).includes(ULTRA_PULSE_BG));
    });
  });

  void it('keeps the unchanged Orchestrator badge steady when the other role ignites', () => {
    withHud((sample) => {
      const data = { model: { display_name: 'Orchestrator (Neon)' } };
      const settings = (effort: string) => ({
        orchestrator: { planner: `Gemini 4 Neon (${effort})`, executor: 'Gemini 4 Carbon (High)' },
      });
      sample(data, { nowSec: 100, cliSettings: settings('High') });
      const switched = sample(data, { nowSec: 100.3, cliSettings: settings('XHigh') });
      assert.ok(switched.includes(ULTRA_PULSE_BG));
      assert.ok(!switched.includes(AMBER_PULSE_BG));
    });
  });
});
