import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildPresetConfig } from '../../core/hud-config.ts';
import {
  isPeakEffortForModel,
  parseModelAndEffort,
  resolveEffortPartPeakTier,
  resolveEffortPeakFlags,
  resolveModelEffortStyle,
  resolveModelPeakEffort,
} from '../../core/model-names.ts';
import { stripAnsi, visibleLen } from '../ansi.ts';
import {
  detectColorLevel,
  formatModelSegment as renderModelSegment,
  isActiveTurnPhase,
  type ModelSegmentStyleOptions,
} from '../effort-style.ts';
import { renderHudPreviewLines } from '../preview-fixture.ts';

function formatModelSegment(
  name: string,
  effort: string,
  { peakFlags, ...options }: ModelSegmentStyleOptions & { peakFlags?: readonly boolean[] },
): string {
  return renderModelSegment(resolveModelEffortStyle({ name, effort, peakFlags }), options);
}

const ANSI_SGR_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[([0-9;]*)m`, 'g');

function hasAnsiBackgroundEscape(text: string): boolean {
  ANSI_SGR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSI_SGR_RE.exec(text)) !== null) {
    const codes = (match[1] ?? '').split(';').map((part) => Number.parseInt(part, 10));
    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i];
      if (code === undefined || Number.isNaN(code)) continue;
      if (code === 38) {
        i += codes[i + 1] === 2 ? 4 : codes[i + 1] === 5 ? 2 : 0;
        continue;
      }
      if ((code >= 40 && code <= 49) || (code >= 100 && code <= 107)) {
        return true;
      }
    }
  }
  return false;
}

void describe('model peak effort solid tier colors', () => {
  void it('detects none, ansi16, and truecolor capabilities from terminal environment', () => {
    assert.equal(detectColorLevel({ NO_COLOR: '' }), 'none');
    assert.equal(detectColorLevel({ NO_COLOR: '1', COLORTERM: 'truecolor' }), 'none');
    assert.equal(detectColorLevel({ TERM: 'dumb', COLORTERM: 'truecolor' }), 'none');
    assert.equal(detectColorLevel({ COLORTERM: 'truecolor' }), 'truecolor');
    assert.equal(detectColorLevel({ COLORTERM: '24bit' }), 'truecolor');
    assert.equal(detectColorLevel({ TERM: 'xterm-direct' }), 'truecolor');
    assert.equal(detectColorLevel({ WT_SESSION: 'guid-123' }), 'truecolor');
    assert.equal(detectColorLevel({ TERM_PROGRAM: 'ghostty' }), 'truecolor');
    assert.equal(detectColorLevel({ TERM: 'xterm-256color' }), 'ansi16');
    assert.equal(detectColorLevel({}), 'ansi16');
  });

  void it('identifies active turn phases strictly for initializing, working, and tool_use states', () => {
    assert.equal(isActiveTurnPhase('initializing'), true);
    assert.equal(isActiveTurnPhase('working'), true);
    assert.equal(isActiveTurnPhase('tool_use'), true);
    assert.equal(isActiveTurnPhase({ state: 'working' }), true);
    assert.equal(isActiveTurnPhase('idle'), false);
    assert.equal(isActiveTurnPhase('error'), false);
    assert.equal(isActiveTurnPhase('reviewing'), false);
    assert.equal(isActiveTurnPhase('authenticating'), false);
    assert.equal(isActiveTurnPhase(undefined), false);
  });

  void it('identifies peak effort tiers across display names, model ids, placeholders, underscores, and Orchestrator roles', () => {
    assert.equal(resolveModelPeakEffort('G4 Hydrogen'), 'xhigh');
    assert.equal(resolveModelPeakEffort('G4 Neon'), 'xhigh');
    assert.equal(resolveModelPeakEffort('G4 Carbon'), 'high');
    assert.equal(resolveModelPeakEffort('G4 Argon'), 'high');
    assert.equal(resolveModelPeakEffort('G3.8 Flash'), 'high');
    assert.equal(resolveModelPeakEffort('Opus 5.5'), 'high');
    assert.equal(resolveModelPeakEffort('Sonnet 5.5'), 'high');
    assert.equal(resolveModelPeakEffort('gemini_4_carbon'), 'high');
    assert.equal(resolveModelPeakEffort('claude_opus_4_6'), 'high');
    assert.equal(resolveModelPeakEffort('MODEL_PLACEHOLDER_M427'), 'high');
    assert.equal(resolveModelPeakEffort('Custom Unknown'), null);

    // Hydrogen / Neon peak at xhigh, NOT high
    assert.equal(isPeakEffortForModel('G4 Hydrogen', 'high'), false);
    assert.equal(isPeakEffortForModel('G4 Hydrogen', 'xhigh'), true);
    assert.equal(isPeakEffortForModel('G4 Neon', 'high'), false);
    assert.equal(isPeakEffortForModel('G4 Neon', 'xhigh'), true);

    // Carbon / Argon / Flash / Claude peak at high
    assert.equal(isPeakEffortForModel('G4 Carbon', 'medium'), false);
    assert.equal(isPeakEffortForModel('G4 Carbon', 'high'), true);
    assert.equal(isPeakEffortForModel('G4 Argon', 'high'), true);
    assert.equal(isPeakEffortForModel('G3.8 Flash', 'high'), true);
    assert.equal(isPeakEffortForModel('Opus 5.5', 'high'), true);

    // Tier classification distinguishes model-ceiling peak (`high`) vs ultra (`xhigh` / `max`)
    assert.equal(resolveEffortPartPeakTier('high', false), 'none');
    assert.equal(resolveEffortPartPeakTier('high', true), 'peak');
    assert.equal(resolveEffortPartPeakTier('xhigh', true), 'ultra');
    assert.equal(resolveEffortPartPeakTier('max', true), 'ultra');
    assert.equal(
      resolveModelEffortStyle({ name: 'Orchestrator', effort: 'high/xhigh', peakFlags: [true, true] }).peakTier,
      'ultra',
    );
    assert.equal(
      resolveModelEffortStyle({ name: 'Orchestrator', effort: 'high/high', peakFlags: [false, true] }).peakTier,
      'peak',
    );
    assert.equal(
      resolveModelEffortStyle({ name: 'Orchestrator', effort: 'medium/high', peakFlags: [false, false] }).peakTier,
      'none',
    );

    // Unknown models still treat xhigh/max as peak
    assert.equal(isPeakEffortForModel('Future Model', 'high'), false);
    assert.equal(isPeakEffortForModel('Future Model', 'xhigh'), true);
    assert.equal(isPeakEffortForModel('Future Model', 'max'), true);

    // Nested parentheses in Orchestrator role names preserve accurate per-role peak detection
    assert.deepEqual(resolveEffortPeakFlags('Orchestrator (Opus 4.6 (Thinking)/Hydrogen)', ['high', 'xhigh']), [
      true,
      true,
    ]);
    assert.deepEqual(resolveEffortPeakFlags('Orchestrator (Opus 4.6 (Thinking)/Hydrogen)', ['high', 'high']), [
      true,
      false,
    ]);

    const byId = parseModelAndEffort({
      model: { id: 'claude-opus-4-6-thinking', display_name: 'Claude 4.6', effort: 'high' },
    });
    assert.deepEqual(byId.peakFlags, [true]);

    const fromSlug = parseModelAndEffort({
      model: { id: 'gemini-4-carbon-tiered-high', display_name: 'Gemini 4 Carbon' },
    });
    assert.equal(fromSlug.effort, 'high');
    assert.deepEqual(fromSlug.peakFlags, [true]);

    const fromPlaceholder = parseModelAndEffort({
      model: { id: 'MODEL_PLACEHOLDER_M427' },
    });
    assert.equal(fromPlaceholder.name, 'G4 Carbon');
    assert.equal(fromPlaceholder.effort, 'high');
    assert.deepEqual(fromPlaceholder.peakFlags, [true]);

    const orchSplitPeak = parseModelAndEffort(
      { model: { display_name: 'Orchestrator (Neon)' } },
      { orchestrator: { planner: 'Gemini 4 Neon (High)', executor: 'Gemini 4 Carbon (High)' } },
    );
    assert.equal(orchSplitPeak.name, 'Orchestrator (Neon/Carbon)');
    assert.equal(orchSplitPeak.effort, 'high/high');
    assert.deepEqual(orchSplitPeak.peakFlags, [false, true]);

    const orchOneSided = parseModelAndEffort(
      { model: { display_name: 'Orchestrator (Neon)' } },
      { orchestrator: { planner: 'Gemini 4 Neon', executor: 'Gemini 4 Carbon (High)' } },
    );
    assert.equal(orchOneSided.effort, 'high');
    assert.deepEqual(orchOneSided.peakFlags, [true]);

    const orchBothPeak = parseModelAndEffort(
      { model: { display_name: 'Orchestrator (Carbon)' } },
      { orchestrator: { planner: 'Gemini 4 Carbon (High)', executor: 'Gemini 4 Argon (High)' } },
    );
    assert.equal(orchBothPeak.effort, 'high');
    assert.deepEqual(orchBothPeak.peakFlags, [true]);
  });

  void it('renders solid single-color amber for ceiling high and solid electric violet for xhigh/max', () => {
    const hydrogenExpected: ReadonlyArray<readonly [string, string, boolean]> = [
      ['low', '◔', false],
      ['medium', '◑', false],
      ['high', '◕', false],
      ['xhigh', '✦', true],
      ['max', '✦', true],
    ];

    for (const [tier, glyph] of hydrogenExpected) {
      const plain = formatModelSegment('G4 Hydrogen', tier, { colorLevel: 'none', active: false, nowSec: 100 });
      const ansi16 = formatModelSegment('G4 Hydrogen', tier, { colorLevel: 'ansi16', active: false, nowSec: 100 });
      const truecolor = formatModelSegment('G4 Hydrogen', tier, {
        colorLevel: 'truecolor',
        active: false,
        nowSec: 100,
      });

      assert.equal(plain, `[G4 Hydrogen ${glyph} ${tier}]`);
      assert.equal(plain.includes('\x1b'), false);
      assert.equal(stripAnsi(ansi16), plain);
      assert.equal(visibleLen(ansi16), visibleLen(plain));
      assert.equal(stripAnsi(truecolor), plain);
      assert.equal(visibleLen(truecolor), visibleLen(plain));
    }

    // Carbon / Argon ceiling `high` gets solid warm amber and amber brackets (no per-character gradient)
    const carbonHighPlain = formatModelSegment('G4 Carbon', 'high', { colorLevel: 'none', active: false, nowSec: 100 });
    const carbonHighTrue = formatModelSegment('G4 Carbon', 'high', {
      colorLevel: 'truecolor',
      active: false,
      nowSec: 100,
    });
    const carbonHigh16 = formatModelSegment('G4 Carbon', 'high', {
      colorLevel: 'ansi16',
      active: false,
      nowSec: 100,
    });
    assert.equal(carbonHighPlain, '[G4 Carbon ● high]');
    assert.equal(stripAnsi(carbonHighTrue), '[G4 Carbon ● high]');
    assert.ok(carbonHighTrue.includes('\x1b[38;2;188;136;58m['), 'warm amber bracket');
    assert.ok(carbonHighTrue.includes('\x1b[1m\x1b[38;2;255;208;102m● high\x1b[0m'), 'solid warm amber effort span');
    assert.ok(carbonHigh16.includes('\x1b[1m\x1b[93m● high\x1b[0m'), 'ansi16 uses bold bright yellow');

    // Hydrogen `high` stays regular yellow; `xhigh` / `max` promote to solid electric violet (no multi-color gradient)
    const hydroHighTrue = formatModelSegment('G4 Hydrogen', 'high', {
      colorLevel: 'truecolor',
      active: false,
      nowSec: 100,
    });
    const hydroXhighTrue = formatModelSegment('G4 Hydrogen', 'xhigh', {
      colorLevel: 'truecolor',
      active: false,
      nowSec: 100,
    });
    const hydroXhigh16 = formatModelSegment('G4 Hydrogen', 'xhigh', {
      colorLevel: 'ansi16',
      active: false,
      nowSec: 100,
    });
    const upperMaxTrue = formatModelSegment('G4 Carbon', 'Max', {
      colorLevel: 'truecolor',
      active: false,
      nowSec: 100,
    });
    assert.ok(hydroHighTrue.includes('\x1b[33mhigh'));
    assert.ok(hydroXhighTrue.includes('\x1b[38;2;148;104;218m['), 'electric violet bracket');
    assert.ok(hydroXhighTrue.includes('\x1b[1m\x1b[38;2;186;130;255m✦ xhigh\x1b[0m'), 'solid electric violet span');
    assert.equal(hydroXhigh16.includes('\x1b[38;2;'), false);
    assert.ok(hydroXhigh16.includes('\x1b[1m\x1b[95m✦ xhigh\x1b[0m'), 'ansi16 uses bold bright magenta for ultra');
    assert.ok(upperMaxTrue.includes('\x1b[1m\x1b[38;2;186;130;255m✦ max\x1b[0m'), 'solid electric violet max span');
  });

  void it('emits no ANSI background fill escapes for peak or ultra effort across idle and active frames', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['G4 Carbon', 'high'],
      ['G4 Neon', 'xhigh'],
      ['G4 Hydrogen', 'max'],
      ['Orchestrator (Neon/Carbon)', 'high/high'],
      ['Orchestrator (Carbon/Hydrogen)', 'high/xhigh'],
    ];

    for (const [model, effort] of cases) {
      for (const colorLevel of ['truecolor', 'ansi16'] as const) {
        for (const active of [false, true]) {
          for (const nowSec of [0, 0.3, 0.9, 1.5, 2.75]) {
            const rendered = formatModelSegment(model, effort, { colorLevel, active, nowSec });
            assert.ok(
              colorLevel === 'truecolor' ? rendered.includes('\x1b[38;2;') : rendered.includes('\x1b[1m'),
              `${model} ${effort} (${colorLevel}) retains foreground styling`,
            );
            assert.equal(
              hasAnsiBackgroundEscape(rendered),
              false,
              `${model} ${effort} (${colorLevel}, active=${String(active)}, nowSec=${String(nowSec)}) must not emit ANSI background escapes`,
            );
          }
        }
      }
    }
  });

  void it('styles Orchestrator dual-role efforts per tier with independent solid amber and violet colors', () => {
    const splitPeak = formatModelSegment('Orchestrator (Neon/Carbon)', 'high/high', {
      colorLevel: 'truecolor',
      active: false,
      nowSec: 100,
    });
    assert.equal(stripAnsi(splitPeak), '[Orchestrator (Neon/Carbon) ● high/high]');
    assert.ok(splitPeak.includes('\x1b[33mhigh'), 'Neon high stays regular yellow');
    assert.ok(splitPeak.includes('\x1b[1m\x1b[38;2;255;208;102mhigh\x1b[0m'), 'Carbon high renders solid amber');

    const dualTier = formatModelSegment('Orchestrator (Carbon/Hydrogen)', 'high/xhigh', {
      colorLevel: 'truecolor',
      active: false,
      nowSec: 100,
    });
    assert.equal(stripAnsi(dualTier), '[Orchestrator (Carbon/Hydrogen) ✦ high/xhigh]');
    assert.ok(dualTier.includes('\x1b[38;2;148;104;218m['), 'overall bracket upgrades to ultra violet');
    assert.ok(dualTier.includes('\x1b[1m\x1b[38;2;255;208;102mhigh\x1b[0m'), 'planner Carbon high keeps solid amber');
    assert.ok(
      dualTier.includes('\x1b[1m\x1b[38;2;186;130;255mxhigh\x1b[0m'),
      'executor Hydrogen xhigh gets solid violet',
    );
  });

  void it('keeps peak and ultra effort static without shimmer across idle and active frames', () => {
    for (const [model, effort, glyph] of [
      ['G4 Hydrogen', 'xhigh', '✦'],
      ['G4 Carbon', 'high', '●'],
      ['G4 Argon', 'high', '●'],
      ['Orchestrator (Neon/Carbon)', 'high/high', '●'],
      ['Orchestrator (Carbon/Hydrogen)', 'high/xhigh', '✦'],
    ] as const) {
      for (const colorLevel of ['truecolor', 'ansi16'] as const) {
        const idle = formatModelSegment(model, effort, { colorLevel, active: false, nowSec: 0 });
        for (const nowSec of [0, 0.3, 0.6, 0.9, 1.5, 2.75]) {
          const activeFrame = formatModelSegment(model, effort, { colorLevel, active: true, nowSec });
          assert.equal(activeFrame, idle, `${model} ${effort} (${colorLevel}) must stay static at nowSec=${nowSec}`);
          assert.equal(stripAnsi(activeFrame), `[${model} ${glyph} ${effort}]`);
        }
      }
    }

    // Non-peak tiers keep quiet quadrant stepping while active
    const lowActive0 = formatModelSegment('G3.8 Flash', 'low', { colorLevel: 'ansi16', active: true, nowSec: 0 });
    const lowActive1 = formatModelSegment('G3.8 Flash', 'low', { colorLevel: 'ansi16', active: true, nowSec: 0.35 });
    assert.equal(stripAnsi(lowActive0), '[G3.8 Flash ◔ low]');
    assert.equal(stripAnsi(lowActive1), '[G3.8 Flash ◑ low]');
  });

  void it('keeps agy-hud preview byte-for-byte deterministic with 512k Context Budget sample', () => {
    const cfg = buildPresetConfig('full');
    const first = renderHudPreviewLines(cfg, { width: 120, color: false });
    const second = renderHudPreviewLines(cfg, { width: 120, color: false });
    assert.deepEqual(first, second);
    const joined = first.join('\n');
    assert.ok(joined.includes('[G4 Carbon ● high]'));
    assert.ok(joined.includes('(195k/512k)'));
  });
});
