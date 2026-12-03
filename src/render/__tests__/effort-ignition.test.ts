import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { getIgnitionDurationMs, isIgnitionFrameActive } from '../../core/effort-ignition.ts';
import { buildPresetConfig } from '../../core/hud-config.ts';
import { stripAnsi, visibleLen } from '../ansi.ts';
import {
  formatIgnitedIdentitySeparator,
  formatIgnitedModelName,
  resolveEffortIgnitionPulse,
} from '../effort-ignition.ts';
import { formatHudLines } from '../format-hud.ts';

void describe('in-place effort ignition pulse and foreground ambient spill', () => {
  void it('decays flash faster than glow across the 300ms host tick cadence and expires cleanly', () => {
    for (const tier of ['peak', 'ultra'] as const) {
      const durationMs = getIgnitionDurationMs(tier);
      const p0 = resolveEffortIgnitionPulse({ tier, elapsedMs: 0 });
      const p300 = resolveEffortIgnitionPulse({ tier, elapsedMs: 300 });
      const p600 = resolveEffortIgnitionPulse({ tier, elapsedMs: 600 });
      const expired = resolveEffortIgnitionPulse({ tier, elapsedMs: durationMs });

      assert.ok(p0 !== null && p300 !== null && p600 !== null);
      assert.equal(p0.flash, 1);
      assert.equal(p0.glow, 1);
      assert.ok(p300.flash < p300.glow, `${tier} white-hot flash must decay faster than gemstone glow`);
      assert.ok(p600.glow > 0.1 && p600.glow < p300.glow, `${tier} afterglow tapers smoothly`);
      assert.equal(expired, null);
      assert.equal(isIgnitionFrameActive({ tier, elapsedMs: -1 }), false);
      assert.equal(isIgnitionFrameActive({ tier, elapsedMs: durationMs }), false);
    }
  });

  void it('rejects unknown tiers passed by JavaScript callers', () => {
    assert.ok(resolveEffortIgnitionPulse({ tier: 'ultra', elapsedMs: 0 }));
    assert.equal(resolveEffortIgnitionPulse({ tier: 'unknown', elapsedMs: 0 }), null);
  });

  void it('applies foreground-only specular spill to model name and adjacent separator without touching background or width', () => {
    const pulse = resolveEffortIgnitionPulse({ tier: 'ultra', elapsedMs: 0 });
    assert.ok(pulse !== null);

    const calmName = formatIgnitedModelName('G4 Neon', null, 'truecolor');
    const ignitedName = formatIgnitedModelName('G4 Neon', pulse, 'truecolor');
    assert.equal(stripAnsi(ignitedName), 'G4 Neon');
    assert.equal(visibleLen(ignitedName), visibleLen(calmName));
    assert.notEqual(ignitedName, calmName);
    assert.equal(ignitedName.includes('\x1b[48;2;'), false, 'model name spill must stay foreground-only');

    const calmSep = formatIgnitedIdentitySeparator(null, 'truecolor');
    const ignitedSep = formatIgnitedIdentitySeparator(pulse, 'truecolor');
    assert.equal(stripAnsi(ignitedSep), ' │ ');
    assert.notEqual(ignitedSep, calmSep);
    assert.equal(ignitedSep.includes('\x1b[48;2;'), false, 'separator spill must stay foreground-only');

    // ANSI-16 and NO_COLOR stay completely untouched
    assert.equal(formatIgnitedModelName('G4 Neon', pulse, 'ansi16'), calmName);
    assert.equal(formatIgnitedIdentitySeparator(pulse, 'ansi16'), calmSep);
    assert.equal(formatIgnitedIdentitySeparator(pulse, 'none'), calmSep);
  });

  void it('keeps ignition strictly in-place on the identity row with zero background bleed on other HUD rows', () => {
    const config = buildPresetConfig('minimal');
    const baseInput = {
      data: {
        model: { id: 'gemini-4-neon-tiered-xhigh', display_name: 'Gemini 4 Neon', effort: 'xhigh' },
        workspace: { current_dir: '/workspace/agy-hud' },
        context_window: { used_percentage: 35, context_window_size: 1_048_576 },
        agent_state: 'idle',
        terminal_width: 110,
      },
      config,
      cliSettings: {},
      telemetry: null,
      activity: null,
      agentsSummary: null,
      todos: null,
      termWidth: 110,
      nowSec: 1000,
      colorLevel: 'truecolor' as const,
      modeOptions: {},
      identityOptions: { branch: 'main', dirty: false },
    };

    const steady = formatHudLines({ ...baseInput, ignition: null });
    const frame0 = formatHudLines({ ...baseInput, ignition: { tier: 'ultra', elapsedMs: 0 } });
    const frame300 = formatHudLines({ ...baseInput, ignition: { tier: 'ultra', elapsedMs: 300 } });
    const expired = formatHudLines({ ...baseInput, ignition: { tier: 'ultra', elapsedMs: 1200 } });

    assert.equal(frame0.length, steady.length);
    assert.notEqual(frame0[0], steady[0], 'identity row illuminates in-place on frame 0');
    assert.notEqual(frame300[0], frame0[0], 'identity row steps smoothly across 300ms ticks');
    assert.equal(frame0[1], steady[1], 'usage row must remain completely untouched with zero background bleed');
    assert.equal(frame300[1], steady[1], 'usage row must remain completely untouched throughout pulse');
    assert.deepEqual(expired, steady, 'expired ignition matches steady frame byte-for-byte');
    assert.ok(frame0[0]?.includes('\x1b[48;2;108;52;168m'), 'pill core charges up on frame 0');
    assert.equal(stripAnsi(frame0[0] ?? ''), stripAnsi(steady[0] ?? ''), 'visible text and width stay invariant');
    assert.equal(visibleLen(frame0[0] ?? ''), visibleLen(steady[0] ?? ''));
  });

  void it('never lights up separator or model name when the active model is non-peak', () => {
    const config = buildPresetConfig('minimal');
    const input = {
      data: {
        model: { id: 'gemini-4-neon-tiered-high', display_name: 'Gemini 4 Neon', effort: 'high' },
        workspace: { current_dir: '/workspace/agy-hud' },
        context_window: { used_percentage: 20, context_window_size: 1_048_576 },
        agent_state: 'idle',
        terminal_width: 110,
      },
      config,
      cliSettings: {},
      telemetry: null,
      activity: null,
      agentsSummary: null,
      todos: null,
      termWidth: 110,
      nowSec: 1000,
      colorLevel: 'truecolor' as const,
      modeOptions: {},
      identityOptions: { branch: 'main', dirty: false },
    };

    const calm = formatHudLines({ ...input, ignition: null });
    const withStalePulse = formatHudLines({ ...input, ignition: { tier: 'ultra', elapsedMs: 0 } });
    assert.deepEqual(withStalePulse, calm);
  });
});
