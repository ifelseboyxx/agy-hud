import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { EXTENDED_CONTEXT_BREAKDOWN_KEYS, FIXED_CONTEXT_BREAKDOWN_SPECS } from '../../core/context-breakdown.ts';
import { computeCompactedUsed } from '../compaction.ts';
import { parseTokenBreakdownProto } from '../proto-steps.ts';
import { readSqliteVersionTag } from '../sqlite-readonly.ts';
import { evaluateContextAndRoles } from '../telemetry-context.ts';
import { loadSessionTelemetryFromRoot } from '../telemetry.ts';
import { encodeFieldBytes, encodeFieldVarint } from './proto-wire-test-helpers.ts';

function encodeTokenGroup(name: string, tokens: number, tokenType?: number): number[] {
  const enc = new TextEncoder();
  const group: number[] = [...encodeFieldBytes(1, [...enc.encode(name)])];
  if (tokenType !== undefined) {
    group.push(...encodeFieldVarint(2, tokenType));
  }
  group.push(...encodeFieldVarint(4, tokens));
  return encodeFieldBytes(1, group);
}

void describe('extended TokenBreakdown groups (Subagents, Workflows, Plugins, Flows)', () => {
  void it('decodes Subagents, Workflows, Plugins, and Flows by TokenType enum without merging into System', () => {
    const wire = new Uint8Array([
      ...encodeTokenGroup('System Prompt', 3_310, 1),
      ...encodeTokenGroup('Tools', 11_136, 2),
      ...encodeTokenGroup('Rules', 5_424, 3),
      ...encodeTokenGroup('Mcp Tools', 140, 4),
      ...encodeTokenGroup('Skills', 4_918, 5),
      ...encodeTokenGroup('Subagents', 689, 6),
      ...encodeTokenGroup('Chat Messages', 384_688, 7),
      ...encodeTokenGroup('Workflows', 420, 8),
      ...encodeTokenGroup('Plugins', 310, 9),
      ...encodeTokenGroup('Flows', 205, 10),
    ]);

    const parsed = parseTokenBreakdownProto(wire);
    assert.deepEqual(parsed, {
      system: 3_310,
      rules: 5_424,
      skills: 4_918,
      subagents: 689,
      tools: 11_136,
      mcp: 140,
      workflows: 420,
      plugins: 310,
      flows: 205,
      messages: 384_688,
    });
  });

  void it('decodes Subagents by group name when TokenType enum field is omitted', () => {
    const wire = new Uint8Array([
      ...encodeTokenGroup('System Prompt', 3_000),
      ...encodeTokenGroup('Subagents', 689),
      ...encodeTokenGroup('Legacy workflows', 250),
      ...encodeTokenGroup('Chat Messages', 10_000),
    ]);

    const parsed = parseTokenBreakdownProto(wire);
    assert.equal(parsed?.system, 3_000);
    assert.equal(parsed?.subagents, 689);
    assert.equal(parsed?.workflows, 250);
    assert.equal(parsed?.messages, 10_000);
  });

  void it('includes Subagents, Workflows, Plugins, and Flows in post-compaction fixed overhead', () => {
    const used = computeCompactedUsed(
      [],
      { idx: 20, compactionCount: 1, msgTokensEstimate: 3_000, hasPostPlanner: false },
      {
        system: 3_310,
        rules: 5_424,
        skills: 4_918,
        subagents: 689,
        tools: 11_136,
        mcp: 140,
        workflows: 420,
        plugins: 310,
        flows: 205,
        messages: 384_688,
      },
    );
    assert.equal(used, 3_310 + 5_424 + 4_918 + 689 + 11_136 + 140 + 420 + 310 + 205 + 3_000);
  });

  void it('propagates Subagents and zero-defaulted extended groups through evaluateContextAndRoles', () => {
    const evalRes = evaluateContextAndRoles(
      [{ in: 2_729, out: 2_481, cw: 0, cr: 417_901, ttft: 1.5, stream: 4, ctxUsed: 410_305, ctxMax: 512_000 }],
      {
        breakdown: {
          system: 3_310,
          rules: 5_424,
          skills: 4_918,
          subagents: 689,
          tools: 11_136,
          mcp: 140,
          workflows: 0,
          plugins: 0,
          flows: 0,
          messages: 384_688,
        },
        truncationReason: 0,
        planModelEnum: 0,
        execModelEnum: 0,
      },
      null,
      false,
      undefined,
      {},
    );

    assert.equal(evalRes.contextBreakdown?.system, 3_310);
    assert.equal(evalRes.contextBreakdown?.subagents, 689);
    assert.equal(evalRes.contextBreakdown?.workflows, 0);
    assert.equal(evalRes.contextBreakdown?.plugins, 0);
    assert.equal(evalRes.contextBreakdown?.flows, 0);
    assert.equal(evalRes.contextBreakdown?.used, 420_630);
    assert.equal(evalRes.contextBreakdown?.free, 512_000 - 420_630);
  });

  void it('accepts legacy v3 telemetry caches omitting optional extended TokenBreakdown keys', () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'agy-hud-bd-v3-'));
    try {
      const cliHome = path.join(tmpRoot, '.gemini', 'antigravity-cli');
      const convId = 'legacy-v3-bd';
      mkdirSync(path.join(cliHome, 'cache'), { recursive: true });
      writeFileSync(
        path.join(cliHome, 'cache', `agy_hud_telemetry_${convId}.json`),
        JSON.stringify({
          v: 3,
          versionTag: 'deadbeef0123456789abcdef',
          rows: {
            '0': { in: 1_000, out: 100, cw: 0, cr: 10_000, ttft: 1, stream: 1, ctxUsed: 12_000, ctxMax: 512_000 },
          },
          tail: {
            breakdown: { system: 2_000, rules: 500, skills: 500, tools: 1_000, mcp: 0, messages: 8_000 },
            truncationReason: 0,
            planModelEnum: 0,
            execModelEnum: 0,
          },
          ckpt: null,
          stepTiming: null,
          tailStepPhase: null,
        }),
        { mode: 0o600 },
      );

      const tel = loadSessionTelemetryFromRoot(cliHome, cliHome, convId, { conversation_id: convId }, undefined, {
        cacheOnly: true,
      });
      assert.equal(tel.contextBreakdown?.system, 2_000);
      for (const key of EXTENDED_CONTEXT_BREAKDOWN_KEYS) {
        assert.equal(tel.contextBreakdown?.[key], 0);
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  void it('does not serve legacy v3 caches as fresh or settled hits when DB is readable and upgrades them to v4', () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'agy-hud-bd-v3-upgrade-'));
    try {
      const cliHome = path.join(tmpRoot, '.gemini', 'antigravity-cli');
      const convId = 'legacy-v3-upgrade';
      mkdirSync(path.join(cliHome, 'conversations'), { recursive: true });
      mkdirSync(path.join(cliHome, 'cache'), { recursive: true });

      const dbPath = path.join(cliHome, 'conversations', `${convId}.db`);
      const breakdownWire = [
        ...encodeTokenGroup('System Prompt', 3_310, 1),
        ...encodeTokenGroup('Subagents', 689, 6),
        ...encodeTokenGroup('Chat Messages', 8_000, 7),
      ];
      const usage = [...encodeFieldVarint(2, 1_000), ...encodeFieldVarint(3, 100), ...encodeFieldVarint(5, 10_000)];
      const ctxWin = [
        ...encodeFieldVarint(1, 11_999),
        ...encodeFieldBytes(3, breakdownWire),
        ...encodeFieldVarint(4, 512_000),
      ];
      const blob = new Uint8Array(
        encodeFieldBytes(1, [...encodeFieldBytes(4, usage), ...encodeFieldBytes(9, encodeFieldBytes(10, ctxWin))]),
      );
      const db = new DatabaseSync(dbPath);
      try {
        db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
        db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, blob);
      } finally {
        db.close();
      }

      const versionTag = readSqliteVersionTag(dbPath);
      assert.ok(versionTag.length > 0);
      const cachePath = path.join(cliHome, 'cache', `agy_hud_telemetry_${convId}.json`);
      writeFileSync(
        cachePath,
        JSON.stringify({
          v: 3,
          versionTag,
          settled: true,
          rows: {
            '0': { in: 1_000, out: 100, cw: 0, cr: 10_000, ttft: 1, stream: 1, ctxUsed: 11_999, ctxMax: 512_000 },
          },
          tail: {
            breakdown: { system: 3_999, rules: 0, skills: 0, tools: 0, mcp: 0, messages: 8_000 },
            truncationReason: 0,
            planModelEnum: 0,
            execModelEnum: 0,
          },
          ckpt: null,
          stepTiming: null,
          tailStepPhase: null,
        }),
        { mode: 0o600 },
      );

      // Even with settledHint and matching versionTag, legacy v3 must refresh from SQLite and upgrade to v4.
      const tel = loadSessionTelemetryFromRoot(cliHome, cliHome, convId, { conversation_id: convId }, undefined, {
        settledHint: true,
      });
      assert.equal(tel.contextBreakdown?.system, 3_310);
      assert.equal(tel.contextBreakdown?.subagents, 689);

      const upgraded = JSON.parse(readFileSync(cachePath, 'utf8')) as {
        v?: number;
        settled?: boolean;
        tail?: { breakdown?: { system?: number; subagents?: number } };
      };
      assert.equal(upgraded.v, 4);
      assert.equal(upgraded.settled, true);
      assert.equal(upgraded.tail?.breakdown?.system, 3_310);
      assert.equal(upgraded.tail?.breakdown?.subagents, 689);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  void it('uses higher providerInputTokens for multi-model role lastCtxUsed entries', () => {
    const evalRes = evaluateContextAndRoles(
      [
        {
          in: 12_580,
          out: 400,
          cw: 0,
          cr: 500_000,
          ttft: 1,
          stream: 2,
          ctxUsed: 337_348,
          ctxMax: 512_000,
          modelEnum: 1427,
          modelKey: 'Gemini 4 Carbon',
        },
        {
          in: 5_000,
          out: 200,
          cw: 0,
          cr: 100_000,
          ttft: 1,
          stream: 1,
          ctxUsed: 120_000,
          ctxMax: 512_000,
          modelEnum: 1528,
          modelKey: 'Gemini 4 Hydrogen',
        },
      ],
      { breakdown: null, truncationReason: 0, planModelEnum: 1427, execModelEnum: 1528 },
      null,
      false,
      undefined,
      {},
    );
    assert.equal(evalRes.modelRoles?.find((r) => r.model === 'Gemini 4 Carbon')?.lastCtxUsed, 512_580);
    assert.equal(evalRes.modelRoles?.find((r) => r.model === 'Gemini 4 Hydrogen')?.lastCtxUsed, 120_000);
  });

  function seedLegacyV3FallbackFixture(cliHome: string, convId: string): string {
    mkdirSync(path.join(cliHome, 'conversations'), { recursive: true });
    mkdirSync(path.join(cliHome, 'cache'), { recursive: true });
    const dbPath = path.join(cliHome, 'conversations', `${convId}.db`);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
    } finally {
      db.close();
    }
    const cachePath = path.join(cliHome, 'cache', `agy_hud_telemetry_${convId}.json`);
    writeFileSync(
      cachePath,
      JSON.stringify({
        v: 3,
        versionTag: 'deadbeef0123456789abcdef',
        rows: {
          '0': { in: 1_000, out: 100, cw: 0, cr: 10_000, ttft: 1, stream: 1, ctxUsed: 12_000, ctxMax: 512_000 },
        },
        tail: {
          breakdown: { system: 2_000, rules: 500, skills: 500, tools: 1_000, mcp: 0, messages: 8_000 },
          truncationReason: 0,
          planModelEnum: 0,
          execModelEnum: 0,
        },
        ckpt: null,
        stepTiming: null,
        tailStepPhase: null,
      }),
      { mode: 0o600 },
    );
    return dbPath;
  }

  void it('still falls back to legacy v3 cache when DB opens are throttled', () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'agy-hud-bd-v3-throttle-'));
    try {
      const cliHome = path.join(tmpRoot, '.gemini', 'antigravity-cli');
      const convId = 'legacy-v3-throttle';
      seedLegacyV3FallbackFixture(cliHome, convId);
      const throttled = loadSessionTelemetryFromRoot(cliHome, cliHome, convId, { conversation_id: convId }, undefined, {
        tryConsumeDbOpen: () => false,
      });
      assert.equal(throttled.ctxMax, 512_000);
      assert.equal(throttled.contextBreakdown?.system, 2_000);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  void it('still falls back to legacy v3 cache when DB is transiently unreadable', () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'agy-hud-bd-v3-unreadable-'));
    try {
      const cliHome = path.join(tmpRoot, '.gemini', 'antigravity-cli');
      const convId = 'legacy-v3-unreadable';
      const dbPath = seedLegacyV3FallbackFixture(cliHome, convId);
      chmodSync(dbPath, 0o000);
      try {
        const unreadable = loadSessionTelemetryFromRoot(cliHome, cliHome, convId, { conversation_id: convId });
        assert.equal(unreadable.ctxMax, 512_000);
        assert.equal(unreadable.contextBreakdown?.system, 2_000);
      } finally {
        chmodSync(dbPath, 0o644);
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  void it('keeps fixed overhead summation aligned with every registered FIXED_CONTEXT_BREAKDOWN_SPECS key', () => {
    const counts = {
      system: 0,
      rules: 0,
      skills: 0,
      subagents: 0,
      tools: 0,
      mcp: 0,
      workflows: 0,
      plugins: 0,
      flows: 0,
      messages: 5_000,
    };
    let expectedOverhead = 0;
    for (let i = 0; i < FIXED_CONTEXT_BREAKDOWN_SPECS.length; i += 1) {
      const spec = FIXED_CONTEXT_BREAKDOWN_SPECS[i]!;
      const value = (i + 1) * 100;
      counts[spec.key] = value;
      expectedOverhead += value;
    }
    const used = computeCompactedUsed(
      [],
      { idx: 10, compactionCount: 1, msgTokensEstimate: 500, hasPostPlanner: false },
      counts,
    );
    assert.equal(used, expectedOverhead + 500);
  });
});
