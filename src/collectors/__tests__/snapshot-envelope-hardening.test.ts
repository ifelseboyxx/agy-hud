import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { DEFAULT_MAX_REGULAR_JSON_BYTES } from '../../core/fs-utils.ts';
import { materializeSnapshotMarkdownIfNeeded, resolveSnapshotMarkdownUri } from '../../hud-snapshot-publish.ts';
import { discoverSessions } from '../session-discovery.ts';
import { sweepStaleSnapshotFiles } from '../snapshot-cache-sweep.ts';
import { readSnapshotEnvelope, writeSnapshotEnvelope } from '../snapshot-envelope.ts';
import { readActivePidMarker } from '../snapshot-pid-marker.ts';

void describe('snapshot-envelope temp cleanup, rollback exemption, and size budget', () => {
  let tmpRoot = '';
  let cliHome = '';
  let wsDir = '';

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'agy-hud-env-harden-'));
    cliHome = path.join(tmpRoot, '.gemini', 'antigravity-cli');
    wsDir = path.join(tmpRoot, 'ws');
    mkdirSync(path.join(cliHome, 'cache'), { recursive: true });
    mkdirSync(wsDir, { recursive: true });
  });

  afterEach(() => {
    if (tmpRoot.length > 0) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  void it('removes crashed .tmp cache orphans older than 1 hour during sweepStaleSnapshotFiles', () => {
    const cacheDir = path.join(cliHome, 'cache');
    const nowMs = Date.parse('2026-06-15T12:00:00Z');
    const twoHoursAgoSec = (nowMs - 2 * 60 * 60 * 1000) / 1000;
    const orphans = [
      'agy_hud_snapshot_dead.json.tmp.1234.1700000000000.0123456789abcdef',
      'agy_hud_snapshot_dead.md.tmp.1234.1700000000000.0123456789abcdef',
      'agy_hud_telemetry_dead.json.tmp.1234.1700000000000.fedcba9876543210',
      'agy_hud_ignition_dead.json.tmp.1234.1700000000000.abcdef0123456789',
      'agy_hud_proc.json.tmp.1234.1700000000000.0011223344556677',
      'agy_hud_sessions.json.tmp.1234.1700000000000.8899aabbccddeeff',
      'agy-hud-statusline-backup.json.tmp.1234.1700000000000.1122334455667788',
    ];
    for (const name of orphans) {
      const fullPath = path.join(cacheDir, name);
      writeFileSync(fullPath, '{}', 'utf8');
      utimesSync(fullPath, twoHoursAgoSec, twoHoursAgoSec);
    }

    const removed = sweepStaleSnapshotFiles(cliHome, nowMs, 'dead');
    assert.equal(removed, orphans.length);
    for (const name of orphans) {
      assert.equal(existsSync(path.join(cacheDir, name)), false);
    }
  });

  void it('preserves recent .tmp cache files within the 1-hour grace window during sweepStaleSnapshotFiles', () => {
    const cacheDir = path.join(cliHome, 'cache');
    const nowMs = Date.parse('2026-06-15T12:00:00Z');
    const thirtyMinAgoSec = (nowMs - 30 * 60 * 1000) / 1000;
    const activeTmp = path.join(cacheDir, 'agy_hud_snapshot_live.json.tmp.1234.1700000000000.0123456789abcdef');
    writeFileSync(activeTmp, '{}', 'utf8');
    utimesSync(activeTmp, thirtyMinAgoSec, thirtyMinAgoSec);

    assert.equal(sweepStaleSnapshotFiles(cliHome, nowMs), 0);
    assert.equal(existsSync(activeTmp), true);
  });

  void it('ignores symlinked .tmp entries during sweepStaleSnapshotFiles', () => {
    if (process.platform === 'win32') return;
    const cacheDir = path.join(cliHome, 'cache');
    const outside = path.join(tmpRoot, 'outside-target.txt');
    writeFileSync(outside, 'keep', 'utf8');
    const symTmp = path.join(cacheDir, 'agy_hud_snapshot_sym.json.tmp.1234.1700000000000.0123456789abcdef');
    symlinkSync(outside, symTmp);

    const futureNowMs = Date.now() + 2 * 60 * 60 * 1000;
    assert.equal(sweepStaleSnapshotFiles(cliHome, futureNowMs), 0);
    assert.equal(lstatSync(symTmp).isSymbolicLink(), true);
    assert.equal(readFileSync(outside, 'utf8'), 'keep');
  });

  void it('allows single-writer envelope update after clock rollback when marker still points to self', () => {
    const t0 = Date.parse('2026-06-01T12:00:00Z');
    const sharedPid = 8301;
    const convId = 'cli-single-rollback-1111';
    const data = { conversation_id: convId, conversation_title: 'Before Rollback', cwd: wsDir };

    writeSnapshotEnvelope(cliHome, data, sharedPid, { nowMs: t0 + 60_000 });
    const baselineEnvelope = readSnapshotEnvelope(cliHome, convId);
    const baselinePidMarker = readActivePidMarker(cliHome, sharedPid, t0);
    assert.equal(baselinePidMarker?.convId, convId);

    const updated = writeSnapshotEnvelope(cliHome, { ...data, conversation_title: 'After Rollback' }, sharedPid, {
      nowMs: t0,
      baselineEnvelope,
      baselinePidMarker,
      rejectSuperseded: true,
    });
    assert.equal(updated?.conversationTitle, 'After Rollback');
    assert.equal(updated?.heartbeatAtMs, t0);
    assert.equal(readSnapshotEnvelope(cliHome, convId)?.conversationTitle, 'After Rollback');
  });

  void it('rejects stale concurrent same-session write when disk envelope changed since baseline', () => {
    const t0 = Date.parse('2026-06-01T12:00:00Z');
    const sharedPid = 8302;
    const convId = 'cli-stale-race-1111';
    const data = { conversation_id: convId, conversation_title: 'V0', cwd: wsDir };

    writeSnapshotEnvelope(cliHome, data, sharedPid, { nowMs: t0 });
    const oldBaselineEnv = readSnapshotEnvelope(cliHome, convId);
    const oldBaselineMarker = readActivePidMarker(cliHome, sharedPid, t0 + 1_000);

    // Newer frame commits while older frame is still running.
    writeSnapshotEnvelope(cliHome, { ...data, conversation_title: 'V2 Newer' }, sharedPid, {
      nowMs: t0 + 2_000,
      baselineEnvelope: oldBaselineEnv,
      baselinePidMarker: oldBaselineMarker,
      rejectSuperseded: true,
    });

    const staleRes = writeSnapshotEnvelope(cliHome, { ...data, conversation_title: 'V1 Stale' }, sharedPid, {
      nowMs: t0 + 1_000,
      baselineEnvelope: oldBaselineEnv,
      baselinePidMarker: oldBaselineMarker,
      rejectSuperseded: true,
    });
    assert.equal(staleRes?.conversationTitle, 'V2 Newer');
    assert.equal(readSnapshotEnvelope(cliHome, convId)?.conversationTitle, 'V2 Newer');
  });

  void it('trims oversized subagents payload on write so snapshot envelope stays readable within 512 KiB', () => {
    const convId = 'cli-oversize-subagents-1111';
    const largeSubagents = Array.from({ length: 10 }, (_, idx) => ({
      name: `agent-${idx}`,
      role: 'x'.repeat(80 * 1024),
      status: 'RUNNING',
    }));

    const written = writeSnapshotEnvelope(
      cliHome,
      { conversation_id: convId, conversation_title: 'Big Subagents', cwd: wsDir, subagents: largeSubagents },
      8303,
      { nowMs: Date.parse('2026-06-01T12:00:00Z') },
    );
    assert.ok(written !== null);
    const filePath = path.join(cliHome, 'cache', `agy_hud_snapshot_${convId}.json`);
    assert.ok(statSync(filePath).size <= DEFAULT_MAX_REGULAR_JSON_BYTES);

    const reloaded = readSnapshotEnvelope(cliHome, convId);
    assert.ok(reloaded !== null);
    assert.equal(reloaded.conversationTitle, 'Big Subagents');
    assert.ok(reloaded.subagents.length > 0 && reloaded.subagents.length < largeSubagents.length);
  });

  void it('keeps .md synchronized with committed envelope mdDigest even if auxiliary PID marker write fails', () => {
    const convId = 'cli-pid-marker-fail-1111';
    const pid = 8304;
    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    // Pre-create a directory at the PID marker path so marker persistence fails after the envelope is committed
    mkdirSync(path.join(cliHome, 'cache', `agy_hud_pid_${pid}.json`), { recursive: true });

    const data = { conversation_id: convId, conversation_title: 'Marker Failure Sync', cwd: wsDir };
    const result = materializeSnapshotMarkdownIfNeeded({
      cliHome,
      convId,
      target: resolveSnapshotMarkdownUri(cliHome, convId),
      emittedOsc8Count: 1,
      data,
      activity: null,
      agentsSummary: null,
      agyPid: pid,
      transcriptStat: null,
      existingEnvelope: null,
      baselinePidMarker: null,
      nowMs,
    });
    assert.equal(result.written, true);
    assert.ok(result.envelope !== null);
    assert.equal(result.envelope?.mdDigest, result.mdDigest);
    const mdPath = path.join(cliHome, 'cache', `agy_hud_snapshot_${convId}.md`);
    assert.equal(existsSync(mdPath), true);
    assert.ok(readFileSync(mdPath, 'utf8').includes('Marker Failure Sync'));
  });

  void it('persists sanitized autoCompactOverride on v2 snapshot envelopes', () => {
    const convId = 'cli-override-persist-1111';
    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    const written = writeSnapshotEnvelope(
      cliHome,
      { conversation_id: convId, conversation_title: 'Override Session', cwd: wsDir },
      8305,
      { nowMs, autoCompactOverride: ' 300k ' },
    );
    assert.equal(written?.autoCompactOverride, '300K');
    assert.equal(readSnapshotEnvelope(cliHome, convId)?.autoCompactOverride, '300K');
  });

  void it('ignores invalid autoCompactOverride strings on write while persisting a valid positive control', () => {
    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    const valid = writeSnapshotEnvelope(
      cliHome,
      { conversation_id: 'cli-override-valid-1111', conversation_title: 'Valid', cwd: wsDir },
      8306,
      { nowMs, autoCompactOverride: '300K' },
    );
    assert.equal(valid?.autoCompactOverride, '300K');

    const invalid = writeSnapshotEnvelope(
      cliHome,
      { conversation_id: 'cli-override-bad-1111', conversation_title: 'Invalid', cwd: wsDir },
      8306,
      { nowMs: nowMs + 1_000, autoCompactOverride: 'bad\x1b' },
    );
    assert.equal(invalid?.autoCompactOverride, undefined);
    assert.equal(readSnapshotEnvelope(cliHome, 'cli-override-bad-1111')?.autoCompactOverride, undefined);
  });

  void it('bypasses the 30s throttle and rewrites immediately when autoCompactOverride changes or clears', () => {
    const convId = 'cli-override-change-1111';
    const pid = 8307;
    const t0 = Date.parse('2026-06-01T12:00:00Z');
    const data = { conversation_id: convId, conversation_title: 'Override Change', cwd: wsDir };

    writeSnapshotEnvelope(cliHome, data, pid, { nowMs: t0, autoCompactOverride: '200K' });
    assert.equal(readSnapshotEnvelope(cliHome, convId)?.autoCompactOverride, '200K');

    const changed = writeSnapshotEnvelope(cliHome, data, pid, { nowMs: t0 + 5_000, autoCompactOverride: '300K' });
    assert.equal(changed?.autoCompactOverride, '300K');
    assert.equal(changed?.updatedAtMs, t0 + 5_000);
    assert.equal(readSnapshotEnvelope(cliHome, convId)?.autoCompactOverride, '300K');

    const cleared = writeSnapshotEnvelope(cliHome, data, pid, { nowMs: t0 + 10_000, autoCompactOverride: null });
    assert.equal(cleared?.autoCompactOverride, undefined);
    assert.equal(cleared?.updatedAtMs, t0 + 10_000);
    assert.equal(readSnapshotEnvelope(cliHome, convId)?.autoCompactOverride, undefined);
  });

  void it('parses legacy v2 snapshot envelopes lacking the autoCompactOverride field', () => {
    const convId = 'cli-legacy-v2-1111';
    const legacyPath = path.join(cliHome, 'cache', `agy_hud_snapshot_${convId}.json`);
    writeFileSync(
      legacyPath,
      JSON.stringify({
        v: 2,
        convId,
        conversationTitle: 'Legacy V2',
        agyPid: 8308,
        cwd: wsDir,
        workspaceCurrentDir: wsDir,
        workspaceProjectDir: wsDir,
        subagents: [],
        taskCount: null,
        agentState: null,
        toolConfirmationPending: false,
        nominalContextWindowSize: 1_048_576,
        mdDigest: null,
        updatedAtMs: 1_700_000_000_000,
        heartbeatAtMs: 1_700_000_000_000,
      }),
      'utf8',
    );

    const parsed = readSnapshotEnvelope(cliHome, convId);
    assert.ok(parsed !== null);
    assert.equal(parsed.conversationTitle, 'Legacy V2');
    assert.equal(parsed.autoCompactOverride, undefined);
  });

  void it('persists modelId alongside placeholder modelDisplayName on v2 snapshot envelopes', () => {
    const convId = 'cli-model-id-persist-1111';
    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    const written = writeSnapshotEnvelope(
      cliHome,
      {
        conversation_id: convId,
        conversation_title: 'Placeholder Model',
        cwd: wsDir,
        model: { display_name: 'MODEL_PLACEHOLDER_M999', id: '1035' },
        context_window: { context_window_size: 1_048_576, used_percentage: 25 },
      },
      8309,
      { nowMs },
    );
    assert.equal(written?.modelDisplayName, 'MODEL_PLACEHOLDER_M999');
    assert.equal(written?.modelId, '1035');
    assert.equal(readSnapshotEnvelope(cliHome, convId)?.modelId, '1035');
  });

  void it('drops fractional nominalContextWindowSize while persisting valid safe integer window sizes', () => {
    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    const valid = writeSnapshotEnvelope(
      cliHome,
      {
        conversation_id: 'cli-win-valid-1111',
        conversation_title: 'Valid Window',
        cwd: wsDir,
        context_window: { context_window_size: 1_048_576, used_percentage: 25 },
      },
      8310,
      { nowMs },
    );
    assert.equal(valid?.nominalContextWindowSize, 1_048_576);

    const subOne = writeSnapshotEnvelope(
      cliHome,
      {
        conversation_id: 'cli-win-sub1-1111',
        conversation_title: 'Sub-1 Window',
        cwd: wsDir,
        context_window: { context_window_size: 0.5, used_percentage: 25 },
      },
      8310,
      { nowMs: nowMs + 1_000 },
    );
    assert.equal(subOne?.nominalContextWindowSize, null);

    const fractionalLarge = writeSnapshotEnvelope(
      cliHome,
      {
        conversation_id: 'cli-win-frac-1111',
        conversation_title: 'Fractional Window',
        cwd: wsDir,
        context_window: { context_window_size: 1_048_576.5, used_percentage: 25 },
      },
      8310,
      { nowMs: nowMs + 2_000 },
    );
    assert.equal(fractionalLarge?.nominalContextWindowSize, null);
  });

  void it('persists non-Markdown-visible envelope updates inside lock even when mdDigest matches disk', () => {
    const convId = 'cli-locked-env-update-1111';
    const pid = 8311;
    const t0 = Date.parse('2026-06-01T12:00:00Z');
    const target = resolveSnapshotMarkdownUri(cliHome, convId);
    assert.ok(target !== null);

    const baseData = {
      conversation_id: convId,
      conversation_title: 'Same MD',
      cwd: wsDir,
      model: { display_name: 'Gemini 4 Hydrogen (High)' },
    };
    const first = materializeSnapshotMarkdownIfNeeded({
      cliHome,
      convId,
      target,
      emittedOsc8Count: 1,
      data: baseData,
      activity: null,
      agentsSummary: null,
      agyPid: pid,
      transcriptStat: null,
      existingEnvelope: null,
      baselinePidMarker: null,
      nowMs: t0,
    });
    assert.equal(first.written, true);
    assert.equal(first.envelope?.autoCompactOverride, undefined);
    assert.equal(first.envelope?.modelId, undefined);

    const second = materializeSnapshotMarkdownIfNeeded({
      cliHome,
      convId,
      target,
      emittedOsc8Count: 1,
      data: { ...baseData, model: { display_name: 'Gemini 4 Hydrogen (High)', id: '1525' } },
      activity: null,
      agentsSummary: null,
      agyPid: pid,
      transcriptStat: null,
      existingEnvelope: null,
      baselinePidMarker: null,
      autoCompactOverride: '300K',
      nowMs: t0 + 5_000,
    });
    assert.equal(second.written, false);
    assert.equal(second.mdDigest, first.mdDigest);
    assert.equal(second.envelope?.autoCompactOverride, '300K');
    assert.equal(second.envelope?.modelId, '1525');
    assert.equal(readSnapshotEnvelope(cliHome, convId)?.autoCompactOverride, '300K');
    assert.equal(readSnapshotEnvelope(cliHome, convId)?.modelId, '1525');

    const stale = materializeSnapshotMarkdownIfNeeded({
      cliHome,
      convId,
      target,
      emittedOsc8Count: 1,
      data: baseData,
      activity: null,
      agentsSummary: null,
      agyPid: pid,
      transcriptStat: null,
      existingEnvelope: null,
      baselinePidMarker: null,
      autoCompactOverride: '200K',
      nowMs: t0 + 1_000,
    });
    assert.equal(stale.written, false);
    assert.equal(readSnapshotEnvelope(cliHome, convId)?.autoCompactOverride, '300K');
  });

  void it('drops oversized model.id fields so envelope persistence stays within the 512 KiB byte budget', () => {
    const convId = 'cli-oversized-model-id-1111';
    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    const baseline = writeSnapshotEnvelope(
      cliHome,
      {
        conversation_id: 'cli-normal-model-id-1111',
        conversation_title: 'Normal Model',
        cwd: wsDir,
        model: { id: '1525' },
      },
      8312,
      { nowMs },
    );
    assert.equal(baseline?.modelId, '1525');
    assert.equal(baseline?.modelDisplayName, '1525');

    const written = writeSnapshotEnvelope(
      cliHome,
      {
        conversation_id: convId,
        conversation_title: 'Oversized Model ID',
        cwd: wsDir,
        model: { id: 'x'.repeat(270_000) },
      },
      8312,
      { nowMs: nowMs + 1_000 },
    );
    assert.ok(written !== null);
    assert.equal(written.modelId, undefined);
    assert.equal(written.modelDisplayName, undefined);
    const reloaded = readSnapshotEnvelope(cliHome, convId);
    assert.equal(reloaded?.conversationTitle, 'Oversized Model ID');
  });

  void it('rejects snapshot envelopes whose embedded convId mismatches the cache filename', () => {
    const nowMs = Date.parse('2026-06-01T12:00:00Z');
    const matchedId = 'cli-convid-match-1111';
    writeSnapshotEnvelope(cliHome, { conversation_id: matchedId, conversation_title: 'Matched', cwd: wsDir }, 8313, {
      nowMs,
    });
    assert.equal(readSnapshotEnvelope(cliHome, matchedId)?.convId, matchedId);

    const fileId = 'cli-convid-file-2222';
    const embeddedId = 'cli-convid-other-3333';
    writeFileSync(
      path.join(cliHome, 'cache', `agy_hud_snapshot_${fileId}.json`),
      JSON.stringify({
        v: 2,
        convId: embeddedId,
        conversationTitle: 'Spoofed',
        agyPid: 8313,
        cwd: wsDir,
        workspaceCurrentDir: wsDir,
        workspaceProjectDir: wsDir,
        subagents: [],
        taskCount: null,
        agentState: null,
        toolConfirmationPending: false,
        nominalContextWindowSize: 1_048_576,
        mdDigest: null,
        updatedAtMs: nowMs,
        heartbeatAtMs: nowMs,
      }),
      'utf8',
    );

    assert.equal(readSnapshotEnvelope(cliHome, fileId), null);
    const sessions = discoverSessions({ cliHome, nowMs, isAlive: (pid) => pid === 8313 });
    assert.equal(
      sessions.some((s) => s.convId === matchedId),
      true,
    );
    assert.equal(
      sessions.some((s) => s.convId === fileId || s.convId === embeddedId),
      false,
    );
  });
});
