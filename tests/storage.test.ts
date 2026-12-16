import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { getLatestSnapshotPath, getSessionSnapshotPath, readJsonSafe } from '../src/core/paths.js';
import { UsageStorage } from '../src/core/storage.js';
import type { LiveSnapshot } from '../src/core/types.js';

describe('storage', () => {
  let tmpDir: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kusage-storage-'));
    prevHome = process.env.KUSAGE_HOME;
    process.env.KUSAGE_HOME = tmpDir;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.KUSAGE_HOME;
    else process.env.KUSAGE_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('upgrades otel -> proxy and never downgrades proxy -> otel on same request_id', () => {
    const storage = new UsageStorage(path.join(tmpDir, 'test.db'));
    try {
      // 1. Proxy arrives first with exact TTFT & decode, but default sessionId
      const r1 = storage.upsertRequest({
        sourceTool: 'claude_cli',
        requestId: 'req_merge_1',
        sessionId: 'default',
        model: 'claude-sonnet-4-6',
        inputTokens: 1000,
        cacheCreationTokens: 0,
        cacheReadTokens: 4000,
        outputTokens: 200,
        startedAtMs: Date.now(),
        ttftMs: 400,
        durationMs: 2400,
        decodeMs: 2000,
        precisionTier: 'proxy',
      });
      assert.equal(r1.action, 'inserted');
      assert.equal(r1.record.precisionTier, 'proxy');
      assert.ok(Math.abs((r1.record.outputTps ?? 0) - 100) < 0.01);

      // 2. OTEL arrives later with real sessionId & official cost, must NOT downgrade timing!
      const r2 = storage.upsertRequest({
        sourceTool: 'claude_cli',
        requestId: 'req_merge_1',
        sessionId: 'sess_real_abc',
        model: 'claude-sonnet-4-6',
        inputTokens: 1000,
        cacheCreationTokens: 0,
        cacheReadTokens: 4000,
        outputTokens: 200,
        startedAtMs: Date.now(),
        durationMs: 2450,
        precisionTier: 'otel',
        costUsd: 0.042,
      });
      assert.equal(r2.action, 'merged');
      assert.equal(r2.record.precisionTier, 'proxy');
      assert.equal(r2.record.ttftMs, 400);
      assert.equal(r2.record.sessionId, 'sess_real_abc');
      assert.equal(r2.record.costUsd, 0.042);

      // 3. Reverse order: jsonl first, then proxy upgrades it
      const r3 = storage.upsertRequest({
        sourceTool: 'claude_cli',
        requestId: 'req_upgrade_2',
        sessionId: 'sess_real_abc',
        model: 'kimi-k2.5',
        inputTokens: 2000,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 150,
        startedAtMs: Date.now(),
        precisionTier: 'jsonl',
      });
      assert.equal(r3.action, 'inserted');
      assert.equal(r3.record.outputTps, null);

      const r4 = storage.upsertRequest({
        sourceTool: 'claude_cli',
        requestId: 'req_upgrade_2',
        sessionId: 'default',
        model: 'kimi-k2.5',
        inputTokens: 2000,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 150,
        startedAtMs: Date.now(),
        ttftMs: 500,
        durationMs: 2000,
        decodeMs: 1500,
        precisionTier: 'proxy',
      });
      assert.equal(r4.action, 'upgraded');
      assert.equal(r4.record.precisionTier, 'proxy');
      assert.equal(r4.record.sessionId, 'sess_real_abc');
      assert.ok(Math.abs((r4.record.outputTps ?? 0) - 100) < 0.01);

      // 4. Write atomic live snapshots and verify
      const snap = storage.writeLiveSnapshots(r4.record);
      const diskSessionSnap = readJsonSafe<LiveSnapshot>(getSessionSnapshotPath('sess_real_abc'));
      const diskLatestSnap = readJsonSafe<LiveSnapshot>(getLatestSnapshotPath());
      assert.ok(diskSessionSnap);
      assert.ok(diskLatestSnap);
      assert.equal(diskSessionSnap.sessionTotals.requests, 2);
      assert.equal(diskLatestSnap.lastRequest.requestId, 'req_upgrade_2');
      assert.equal(snap.todayTotals.requests, 2);
    } finally {
      storage.close();
    }
  });
});
