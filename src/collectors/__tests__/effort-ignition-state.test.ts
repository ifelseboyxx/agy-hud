import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  ignitionLockFileName,
  ignitionStateFileName,
  SNAPSHOT_CACHE_FILE_RE,
  TRANSIENT_HUD_CACHE_RE,
} from '../../core/cache-registry.ts';
import { withFileLocksSync } from '../../core/file-lock.ts';
import { parseModelAndEffort, resolveModelEffortStyle } from '../../core/model-names.ts';
import type { CliSettings, StatusLineData } from '../../types.ts';
import { resolveEffortIgnitionFrame } from '../effort-ignition-state.ts';

function observeModel(cliHome: string, convId: string, data: StatusLineData, cliSettings: CliSettings, nowMs: number) {
  const modelStyle =
    data.model === undefined ? undefined : resolveModelEffortStyle(parseModelAndEffort(data, cliSettings));
  return resolveEffortIgnitionFrame(cliHome, convId, { modelStyle, nowMs, activeTurn: true });
}

function withTmpCliHome(fn: (cliHome: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-hud-ignition-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void describe('per-session effort ignition transition tracking', () => {
  void it('registers ignition cache files in cache-registry sweep patterns', () => {
    const file = ignitionStateFileName('conv-abc');
    assert.equal(file, 'agy_hud_ignition_conv-abc.json');
    assert.equal(SNAPSHOT_CACHE_FILE_RE.test(file), true);
    assert.equal(TRANSIENT_HUD_CACHE_RE.test(file), true);
  });

  void it('keeps the first observation of an already-peak model steady', () => {
    withTmpCliHome((cliHome) => {
      const model = { display_name: 'Gemini 4 Neon', effort: 'xhigh' };
      assert.equal(observeModel(cliHome, 'cold', { model }, {}, 1000), null);
      assert.ok(existsSync(path.join(cliHome, 'cache', ignitionStateFileName('cold'))));
    });
  });

  void it('does not record a baseline when model data is absent', () => {
    withTmpCliHome((cliHome) => {
      const model = { display_name: 'Gemini 4 Neon', effort: 'high' };
      observeModel(cliHome, 'valid', { model }, {}, 1000);
      assert.ok(existsSync(path.join(cliHome, 'cache', ignitionStateFileName('valid'))));

      assert.equal(observeModel(cliHome, 'missing', {}, {}, 1000), null);
      assert.equal(existsSync(path.join(cliHome, 'cache', ignitionStateFileName('missing'))), false);
    });
  });

  void it('rejects a delayed mutation even after the newest model frame kept the same selection', () => {
    withTmpCliHome((cliHome) => {
      const sample = (effort: string, nowMs: number) =>
        observeModel(cliHome, 'in-flight', { model: { display_name: 'Gemini 4 Neon', effort } }, {}, nowMs);
      sample('high', 1000);
      assert.deepEqual(sample('xhigh', 1300), { tier: 'ultra', elapsedMs: 0 });

      assert.deepEqual(sample('xhigh', 1900), { tier: 'ultra', elapsedMs: 600 });
      sample('high', 1600);
      assert.deepEqual(sample('xhigh', 2200), { tier: 'ultra', elapsedMs: 900 });
    });
  });

  void it('ignites a new peak model even when the effort label stays the same', () => {
    withTmpCliHome((cliHome) => {
      const sample = (displayName: string, nowMs: number) =>
        observeModel(cliHome, 'switch-model', { model: { display_name: displayName, effort: 'high' } }, {}, nowMs);
      sample('Gemini 4 Carbon', 1000);
      assert.deepEqual(sample('Gemini 4 Argon', 1300), { tier: 'peak', elapsedMs: 0 });
    });
  });

  void it('ignores a delayed frame from before the latest model switch', () => {
    withTmpCliHome((cliHome) => {
      const sample = (effort: string, nowMs: number) =>
        observeModel(cliHome, 'delayed', { model: { display_name: 'Gemini 4 Neon', effort } }, {}, nowMs);

      sample('high', 1000);
      assert.deepEqual(sample('xhigh', 1600), { tier: 'ultra', elapsedMs: 0 });
      sample('high', 1300);
      assert.deepEqual(sample('xhigh', 1900), { tier: 'ultra', elapsedMs: 300 });
    });
  });

  void it('retains a baseline for a long model label within the cache size limit', () => {
    withTmpCliHome((cliHome) => {
      const displayName = `Gemini 4 Neon ${'x'.repeat(4096)}`;
      const sample = (effort: string, nowMs: number) =>
        observeModel(cliHome, 'long-label', { model: { display_name: displayName, effort } }, {}, nowMs);

      sample('high', 1000);
      assert.deepEqual(sample('xhigh', 1300), { tier: 'ultra', elapsedMs: 0 });
    });
  });

  void it('ignites only an Orchestrator part that switched to its ceiling', () => {
    withTmpCliHome((cliHome) => {
      const data = { model: { display_name: 'Orchestrator (Neon)' } };
      const sample = (effort: string, nowMs: number) =>
        observeModel(
          cliHome,
          'orchestrator',
          data,
          {
            orchestrator: { planner: `Gemini 4 Neon (${effort})`, executor: 'Gemini 4 Carbon (High)' },
          },
          nowMs,
        );

      sample('Medium', 1000);
      assert.equal(sample('High', 1300), null);
      assert.deepEqual(sample('XHigh', 1600), { tier: 'ultra', elapsedMs: 0, partIndexes: [0] });
    });
  });

  void it('preserves the original pulse when only a non-ceiling role changes', () => {
    withTmpCliHome((cliHome) => {
      const data = { model: { display_name: 'Orchestrator (Neon)' } };
      const sample = (planner: string, executor: string, nowMs: number) =>
        observeModel(
          cliHome,
          'decay',
          data,
          {
            orchestrator: { planner: `Gemini 4 Neon (${planner})`, executor: `Gemini 4 Carbon (${executor})` },
          },
          nowMs,
        );

      sample('High', 'Low', 1000);
      assert.deepEqual(sample('XHigh', 'Low', 1300), { tier: 'ultra', elapsedMs: 0, partIndexes: [0] });
      assert.deepEqual(sample('XHigh', 'Medium', 1600), { tier: 'ultra', elapsedMs: 300, partIndexes: [0] });
    });
  });

  void it('identifies the changed role from the Orchestrator model label without settings', () => {
    withTmpCliHome((cliHome) => {
      const sample = (planner: string, nowMs: number) =>
        observeModel(
          cliHome,
          'model-label',
          { model: { display_name: `Orchestrator (${planner}/Hydrogen)`, effort: 'high/xhigh' } },
          {},
          nowMs,
        );

      sample('Carbon', 1000);
      assert.deepEqual(sample('Argon', 1300), { tier: 'peak', elapsedMs: 0, partIndexes: [0] });
    });
  });

  void it('maps explicit effort parts to the visible roles when settings supply only the executor', () => {
    withTmpCliHome((cliHome) => {
      const settings = { orchestrator: { executor: 'Gemini 4 Carbon (High)' } };
      const sample = (effort: string, nowMs: number) =>
        observeModel(cliHome, 'partial-settings', { model: { display_name: 'Orchestrator', effort } }, settings, nowMs);

      sample('medium/medium', 1000);
      assert.deepEqual(sample('high/medium', 1300), { tier: 'peak', elapsedMs: 0, partIndexes: [0] });
    });
  });

  void it('starts a fresh baseline when a marker timestamp is implausibly far ahead', () => {
    withTmpCliHome((cliHome) => {
      const sample = (effort: string, nowMs: number) =>
        observeModel(cliHome, 'future', { model: { display_name: 'Gemini 4 Neon', effort } }, {}, nowMs);

      sample('high', 1000);
      const marker = path.join(cliHome, 'cache', ignitionStateFileName('future'));
      const content = readFileSync(marker, 'utf8');
      assert.ok(content.includes('"updatedAtMs":1000'));
      writeFileSync(marker, content.replace('"updatedAtMs":1000', `"updatedAtMs":${Number.MAX_SAFE_INTEGER}`));

      assert.equal(sample('high', 1300), null);
      assert.deepEqual(sample('xhigh', 1600), { tier: 'ultra', elapsedMs: 0 });
    });
  });

  void it('leaves the transition pending when another writer holds the session lock', () => {
    withTmpCliHome((cliHome) => {
      const sample = (effort: string, nowMs: number) =>
        observeModel(cliHome, 'locked', { model: { display_name: 'Gemini 4 Neon', effort } }, {}, nowMs);

      sample('high', 1000);
      const lock = path.join(cliHome, 'cache', ignitionLockFileName('locked'));
      withFileLocksSync([lock], () => assert.equal(sample('xhigh', 1300), null));
      assert.deepEqual(sample('xhigh', 1600), { tier: 'ultra', elapsedMs: 0 });
    });
  });

  void it('keeps separate sessions isolated so /resume onto an existing xhigh session does not misfire', () => {
    withTmpCliHome((cliHome) => {
      assert.equal(
        observeModel(cliHome, 'conv-a', { model: { display_name: 'Gemini 4 Neon', effort: 'high' } }, {}, 1000),
        null,
      );
      // Resuming conv-b which is already on xhigh records baseline silently without ignition
      assert.equal(
        observeModel(cliHome, 'conv-b', { model: { display_name: 'Gemini 4 Neon', effort: 'xhigh' } }, {}, 1300),
        null,
      );
      assert.equal(
        observeModel(cliHome, 'conv-b', { model: { display_name: 'Gemini 4 Neon', effort: 'xhigh' } }, {}, 1600),
        null,
      );
    });
  });
});
