import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { renderStatusLine } from '../src/adapters/claude-cli/statusline.js';
import { getSessionSnapshotPath, writeJsonAtomic } from '../src/core/paths.js';
import type { LiveSnapshot } from '../src/core/types.js';

describe('statusline', () => {
  let tmpDir: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kusage-sl-'));
    prevHome = process.env.KUSAGE_HOME;
    process.env.KUSAGE_HOME = tmpDir;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.KUSAGE_HOME;
    else process.env.KUSAGE_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('renders exact proxy live snapshot with TTFT and cache hit %', () => {
    const snap: LiveSnapshot = {
      updatedAtMs: Date.now(),
      sessionId: 'sess_sl_1',
      model: 'kimi-k2.5',
      precisionTier: 'proxy',
      lastRequest: {
        requestId: 'req_1',
        inputTokens: 500,
        cacheCreationTokens: 0,
        cacheReadTokens: 4500,
        outputTokens: 200,
        ttftMs: 820,
        durationMs: 3820,
        decodeMs: 3000,
        inputTps: 6097.5,
        prefillTps: 609.7,
        outputTps: 66.7,
        costUsd: 0.012,
      },
      sessionTotals: {
        requests: 3,
        inputTokens: 1500,
        cacheCreationTokens: 500,
        cacheReadTokens: 16000,
        outputTokens: 1200,
        costUsd: 0.14,
        avgInputTps: 5000,
        avgOutputTps: 65,
        avgTtftMs: 800,
      },
      todayTotals: { requests: 10, totalTokens: 50000, costUsd: 0.5 },
    };

    writeJsonAtomic(getSessionSnapshotPath('sess_sl_1'), snap);

    const out = renderStatusLine(
      {
        session_id: 'sess_sl_1',
        model: { display_name: 'Kimi K2.5' },
        context_window: { used_percentage: 34, total_input_tokens: 18000, total_output_tokens: 1200 },
        cost: { total_cost_usd: 0.14, total_api_duration_ms: 9000 },
      },
      { useColor: false },
    );

    assert.ok(out.includes('Kimi K2.5'));
    assert.ok(out.includes('Ctx 34%'));
    assert.ok(out.includes('89%⚡'));
    assert.ok(out.includes('↓6.1k/s ↑66.7/s'));
    assert.ok(out.includes('TTFT 820ms'));
    assert.ok(out.includes('$0.14'));
    assert.equal(out.includes('E2E'), false);
  });

  it('falls back to stdin delta E2E speed when no daemon snapshot exists', () => {
    const out1 = renderStatusLine(
      {
        session_id: 'sess_fallback',
        model: { display_name: 'Sonnet 4.6' },
        context_window: {
          used_percentage: 12,
          total_input_tokens: 4000,
          total_output_tokens: 200,
        },
        cost: { total_cost_usd: 0.02, total_api_duration_ms: 2000 },
      },
      { useColor: false },
    );

    assert.ok(out1.includes('Sonnet 4.6'));
    assert.ok(out1.includes('E2E ↓2.0k/s ↑100.0/s'));

    const out2 = renderStatusLine(
      {
        session_id: 'sess_fallback',
        model: { display_name: 'Sonnet 4.6' },
        context_window: {
          used_percentage: 18,
          total_input_tokens: 10000, // +6000
          total_output_tokens: 500, // +300
        },
        cost: { total_cost_usd: 0.05, total_api_duration_ms: 5000 }, // +3000ms
      },
      { useColor: false },
    );

    assert.ok(out2.includes('E2E ↓2.0k/s ↑100.0/s'));
  });
});
