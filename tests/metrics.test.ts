import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cacheHitRate, computeMetrics, percentile } from '../src/core/metrics.js';

describe('metrics', () => {
  it('computes exact proxy TTFT, input TPS, prefill TPS, and decode output TPS', () => {
    const rec = computeMetrics({
      sourceTool: 'claude_cli',
      requestId: 'req_1',
      sessionId: 'sess_1',
      model: 'claude-sonnet-4-6',
      inputTokens: 500,
      cacheCreationTokens: 500,
      cacheReadTokens: 9000,
      outputTokens: 200,
      startedAtMs: 1700000000000,
      ttftMs: 500, // 0.5s
      durationMs: 2500, // decode = 2.0s
      decodeMs: 2000,
      precisionTier: 'proxy',
    });

    assert.equal(rec.totalInputTokens, 10000);
    assert.equal(rec.newInputTokens, 1000);
    assert.equal(rec.isSpeedValid, true);
    assert.ok(Math.abs((rec.inputTps ?? 0) - 20000) < 0.01);
    assert.ok(Math.abs((rec.prefillTps ?? 0) - 2000) < 0.01);
    assert.ok(Math.abs((rec.outputTps ?? 0) - 100) < 0.01);
    assert.ok(rec.costUsd > 0);
  });

  it('computes E2E speeds for otel tier without TTFT', () => {
    const rec = computeMetrics({
      sourceTool: 'claude_cli',
      requestId: 'req_2',
      sessionId: 'sess_1',
      model: 'claude-sonnet-4-6',
      inputTokens: 1000,
      cacheCreationTokens: 0,
      cacheReadTokens: 3000,
      outputTokens: 100,
      startedAtMs: 1700000000000,
      durationMs: 2000,
      precisionTier: 'otel',
    });

    assert.equal(rec.isSpeedValid, true);
    assert.equal(rec.prefillTps, null);
    assert.ok(Math.abs((rec.inputTps ?? 0) - 2000) < 0.01);
    assert.ok(Math.abs((rec.outputTps ?? 0) - 50) < 0.01);
  });

  it('filters short-output glitch samples from output speed', () => {
    const rec = computeMetrics({
      sourceTool: 'claude_cli',
      requestId: 'req_short',
      sessionId: 'sess_1',
      model: 'claude-sonnet-4-6',
      inputTokens: 100,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 3, // < 5
      startedAtMs: 1700000000000,
      ttftMs: 200,
      durationMs: 210,
      decodeMs: 10, // < 50ms
      precisionTier: 'proxy',
    });

    assert.equal(rec.isSpeedValid, false);
    assert.equal(rec.outputTps, null);
    assert.ok(rec.inputTps !== null);
  });

  it('computes cacheHitRate and percentiles accurately', () => {
    assert.equal(cacheHitRate(0, 0), 0);
    assert.ok(Math.abs(cacheHitRate(800, 1000) - 0.8) < 1e-9);
    assert.equal(percentile([], 50), null);
    assert.equal(percentile([42], 95), 42);
    assert.equal(percentile([10, 20, 30, 40, 50], 50), 30);
    assert.ok(Math.abs((percentile([10, 20, 30, 40, 50], 95) ?? 0) - 48) < 0.01);
  });
});
