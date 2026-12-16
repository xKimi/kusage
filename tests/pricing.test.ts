import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  estimateCostUsd,
  loadPricingTable,
  lookupPricing,
  normalizeModelName,
} from '../src/core/pricing.js';

describe('pricing', () => {
  it('normalizes provider prefixes, date suffixes, and dot versions', () => {
    assert.equal(normalizeModelName('anthropic/claude-sonnet-4-6-20260101'), 'claude-sonnet-4-6');
    assert.equal(normalizeModelName('claude-sonnet-4.5'), 'claude-sonnet-4-5');
    assert.equal(normalizeModelName('moonshotai/kimi-k2.5'), 'kimi-k2.5');
    assert.equal(normalizeModelName('deepseek/deepseek-reasoner'), 'deepseek-reasoner');
  });

  it('matches built-in Claude and third-party models and estimates cost', () => {
    const sonnetCost = estimateCostUsd('claude-sonnet-4-6-20260101', {
      inputTokens: 1_000_000,
      cacheCreationTokens: 0,
      cacheReadTokens: 1_000_000,
      outputTokens: 1_000_000,
    });
    // 3.0 + 0.3 + 15.0 = 18.3
    assert.ok(Math.abs(sonnetCost - 18.3) < 1e-6);

    const kimi = lookupPricing('moonshotai/kimi-k2.5');
    assert.ok(kimi !== null);
    assert.equal(kimi.input, 0.6);

    const unknownCost = estimateCostUsd('some-private-unknown-model', {
      inputTokens: 1000,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 1000,
    });
    assert.equal(unknownCost, 0);
  });

  it('supports custom pricing overrides', () => {
    const table = loadPricingTable({
      'my-custom-model': { input: 2, output: 8, cacheWrite: 2.5, cacheRead: 0.2 },
    });
    const cost = estimateCostUsd(
      'org/my-custom-model',
      {
        inputTokens: 500_000,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 500_000,
      },
      table,
    );
    assert.ok(Math.abs(cost - 5.0) < 1e-6);
  });
});
