import { estimateCostUsd, type ModelPricing } from './pricing.js';
import {
  PRECISION_RANK,
  type ComputedUsageRecord,
  type NormalizedUsageEvent,
} from './types.js';

export const MIN_OUTPUT_TOKENS_FOR_SPEED = 5;
export const MIN_DECODE_MS_FOR_SPEED = 50;
export const MIN_DURATION_MS_FOR_INPUT_SPEED = 10;
export const MIN_NEW_INPUT_FOR_PREFILL_SPEED = 50;

function sanitizeCount(val: number | null | undefined): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return 0;
  return Math.round(val);
}

function sanitizeMs(val: number | null | undefined): number | null {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return null;
  return val;
}

export function computeMetrics(
  event: NormalizedUsageEvent,
  pricingTable?: Record<string, ModelPricing>,
): ComputedUsageRecord {
  const inputTokens = sanitizeCount(event.inputTokens);
  const cacheCreationTokens = sanitizeCount(event.cacheCreationTokens);
  const cacheReadTokens = sanitizeCount(event.cacheReadTokens);
  const outputTokens = sanitizeCount(event.outputTokens);

  const newInputTokens = inputTokens + cacheCreationTokens;
  const totalInputTokens = newInputTokens + cacheReadTokens;

  const ttftMs = sanitizeMs(event.ttftMs);
  const firstVisibleMs = sanitizeMs(event.firstVisibleMs);
  const durationMs = sanitizeMs(event.durationMs);
  let decodeMs = sanitizeMs(event.decodeMs);
  if (decodeMs === null && durationMs !== null && ttftMs !== null) {
    decodeMs = Math.max(0, durationMs - ttftMs);
  }

  const tier = event.precisionTier;
  const precisionRank = PRECISION_RANK[tier] ?? 1;

  // Input speed (effective input throughput)
  let inputTps: number | null = null;
  if (tier === 'proxy') {
    if (ttftMs !== null && ttftMs >= MIN_DURATION_MS_FOR_INPUT_SPEED && totalInputTokens > 0) {
      inputTps = totalInputTokens / (ttftMs / 1000);
    }
  } else if (tier !== 'jsonl') {
    if (durationMs !== null && durationMs >= MIN_DURATION_MS_FOR_INPUT_SPEED && totalInputTokens > 0) {
      inputTps = totalInputTokens / (durationMs / 1000);
    }
  }

  // Uncached prefill speed (only exact proxy mode with sufficient uncached input)
  let prefillTps: number | null = null;
  if (
    tier === 'proxy' &&
    ttftMs !== null &&
    ttftMs >= MIN_DURATION_MS_FOR_INPUT_SPEED &&
    newInputTokens >= MIN_NEW_INPUT_FOR_PREFILL_SPEED
  ) {
    prefillTps = newInputTokens / (ttftMs / 1000);
  }

  // Output speed (decode speed in proxy mode, E2E output speed otherwise)
  let outputTps: number | null = null;
  let isSpeedValid = false;
  if (tier === 'proxy') {
    if (
      outputTokens >= MIN_OUTPUT_TOKENS_FOR_SPEED &&
      decodeMs !== null &&
      decodeMs >= MIN_DECODE_MS_FOR_SPEED
    ) {
      outputTps = outputTokens / (decodeMs / 1000);
      isSpeedValid = true;
    }
  } else if (tier !== 'jsonl') {
    if (
      outputTokens >= MIN_OUTPUT_TOKENS_FOR_SPEED &&
      durationMs !== null &&
      durationMs >= MIN_DECODE_MS_FOR_SPEED
    ) {
      outputTps = outputTokens / (durationMs / 1000);
      isSpeedValid = true;
    }
  }

  const providedCost =
    typeof event.costUsd === 'number' && Number.isFinite(event.costUsd) && event.costUsd > 0
      ? event.costUsd
      : null;

  const costUsd =
    providedCost ??
    estimateCostUsd(
      event.model,
      { inputTokens, cacheCreationTokens, cacheReadTokens, outputTokens },
      pricingTable,
    );

  return {
    sourceTool: event.sourceTool || 'claude_cli',
    requestId: event.requestId,
    sessionId: event.sessionId || 'default',
    projectPath: event.projectPath ?? null,
    model: event.model || 'unknown',
    isSubagent: Boolean(event.isSubagent),
    inputTokens,
    cacheCreationTokens,
    cacheReadTokens,
    outputTokens,
    startedAtMs: Number.isFinite(event.startedAtMs) ? event.startedAtMs : Date.now(),
    ttftMs,
    firstVisibleMs,
    durationMs,
    decodeMs,
    totalInputTokens,
    newInputTokens,
    inputTps,
    prefillTps,
    outputTps,
    isSpeedValid,
    precisionTier: tier,
    precisionRank,
    costUsd,
  };
}

export function cacheHitRate(cacheReadTokens: number, totalInputTokens: number): number {
  if (totalInputTokens <= 0 || cacheReadTokens <= 0) return 0;
  return Math.min(1, cacheReadTokens / totalInputTokens);
}

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const clampedP = Math.min(100, Math.max(0, p));
  if (sorted.length === 1) return sorted[0];
  const rank = (clampedP / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  if (low === high) return sorted[low];
  const weight = rank - low;
  return sorted[low] * (1 - weight) + sorted[high] * weight;
}

export function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}
