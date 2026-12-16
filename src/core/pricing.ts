import { getPricingPath, readJsonSafe } from './paths.js';

export interface ModelPricing {
  /** USD per 1M input tokens */
  input: number;
  /** USD per 1M output tokens */
  output: number;
  /** USD per 1M cache creation input tokens */
  cacheWrite: number;
  /** USD per 1M cache read input tokens */
  cacheRead: number;
}

export const BUILTIN_PRICING: Record<string, ModelPricing> = {
  // Anthropic Claude 4.x / 3.x family
  'claude-opus-4-6': { input: 15.0, output: 75.0, cacheWrite: 18.75, cacheRead: 1.5 },
  'claude-opus-4-5': { input: 15.0, output: 75.0, cacheWrite: 18.75, cacheRead: 1.5 },
  'claude-opus-4-1': { input: 15.0, output: 75.0, cacheWrite: 18.75, cacheRead: 1.5 },
  'claude-opus-4': { input: 15.0, output: 75.0, cacheWrite: 18.75, cacheRead: 1.5 },
  'claude-sonnet-4-6': { input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-sonnet-4-5': { input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-sonnet-4': { input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-3-7-sonnet': { input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-3-5-sonnet': { input: 3.0, output: 15.0, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-haiku-4-5': { input: 1.0, output: 5.0, cacheWrite: 1.25, cacheRead: 0.1 },
  'claude-3-5-haiku': { input: 0.8, output: 4.0, cacheWrite: 1.0, cacheRead: 0.08 },

  // Third-party Anthropic-compatible models (approximate public USD/1M token rates)
  'kimi-k2.5': { input: 0.6, output: 2.5, cacheWrite: 0.6, cacheRead: 0.15 },
  'kimi-k2': { input: 0.6, output: 2.5, cacheWrite: 0.6, cacheRead: 0.15 },
  'deepseek-reasoner': { input: 0.55, output: 2.19, cacheWrite: 0.55, cacheRead: 0.14 },
  'deepseek-r1': { input: 0.55, output: 2.19, cacheWrite: 0.55, cacheRead: 0.14 },
  'deepseek-chat': { input: 0.27, output: 1.1, cacheWrite: 0.27, cacheRead: 0.07 },
  'deepseek-v3': { input: 0.27, output: 1.1, cacheWrite: 0.27, cacheRead: 0.07 },
  'glm-5': { input: 0.8, output: 2.5, cacheWrite: 0.8, cacheRead: 0.2 },
  'glm-4.7': { input: 0.6, output: 2.2, cacheWrite: 0.6, cacheRead: 0.15 },
  'glm-4.5': { input: 0.6, output: 2.2, cacheWrite: 0.6, cacheRead: 0.15 },
  'minimax-m2': { input: 0.4, output: 1.6, cacheWrite: 0.4, cacheRead: 0.1 },
  'minimax-m1': { input: 0.4, output: 1.6, cacheWrite: 0.4, cacheRead: 0.1 },
  'qwen3-coder': { input: 0.5, output: 2.0, cacheWrite: 0.5, cacheRead: 0.12 },
};

export function normalizeModelName(rawModel: string): string {
  let m = (rawModel || '').trim().toLowerCase();
  // Strip provider prefix like "anthropic/", "moonshotai/", "deepseek/", "openrouter/anthropic/"
  if (m.includes('/')) {
    const parts = m.split('/');
    m = parts[parts.length - 1] ?? m;
  }
  // Strip Bedrock/Vertex region & version suffixes like "@20250514" or "-v1:0"
  m = m.replace(/@\d{8}$/, '').replace(/-v\d+:\d+$/, '');
  // Strip trailing 8-digit date suffix like "-20250514"
  m = m.replace(/-\d{8}$/, '');
  // Normalize dot-to-dash variants for claude models e.g. claude-sonnet-4.6 -> claude-sonnet-4-6
  if (m.startsWith('claude-')) {
    m = m.replace(/(\d)\.(\d)/g, '$1-$2');
  }
  return m;
}

export function loadPricingTable(customOverrides?: Record<string, ModelPricing>): Record<string, ModelPricing> {
  const diskOverrides = readJsonSafe<Record<string, ModelPricing>>(getPricingPath());
  const merged: Record<string, ModelPricing> = { ...BUILTIN_PRICING };
  if (diskOverrides) {
    for (const [k, v] of Object.entries(diskOverrides)) {
      if (v && typeof v.input === 'number' && typeof v.output === 'number') {
        merged[normalizeModelName(k)] = {
          input: v.input,
          output: v.output,
          cacheWrite: typeof v.cacheWrite === 'number' ? v.cacheWrite : v.input * 1.25,
          cacheRead: typeof v.cacheRead === 'number' ? v.cacheRead : v.input * 0.1,
        };
      }
    }
  }
  if (customOverrides) {
    for (const [k, v] of Object.entries(customOverrides)) {
      merged[normalizeModelName(k)] = v;
    }
  }
  return merged;
}

export function lookupPricing(
  model: string,
  table?: Record<string, ModelPricing>,
): ModelPricing | null {
  const pricingTable = table ?? loadPricingTable();
  const normalized = normalizeModelName(model);
  if (!normalized) return null;

  if (pricingTable[normalized]) {
    return pricingTable[normalized];
  }

  // Longest prefix match
  let bestKey: string | null = null;
  for (const key of Object.keys(pricingTable)) {
    if (normalized.startsWith(key) && (!bestKey || key.length > bestKey.length)) {
      bestKey = key;
    }
  }
  return bestKey ? pricingTable[bestKey] : null;
}

export function estimateCostUsd(
  model: string,
  tokens: {
    inputTokens: number;
    cacheCreationTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
  },
  table?: Record<string, ModelPricing>,
): number {
  const pricing = lookupPricing(model, table);
  if (!pricing) return 0;

  const cost =
    (Math.max(0, tokens.inputTokens) * pricing.input +
      Math.max(0, tokens.cacheCreationTokens) * pricing.cacheWrite +
      Math.max(0, tokens.cacheReadTokens) * pricing.cacheRead +
      Math.max(0, tokens.outputTokens) * pricing.output) /
    1_000_000;

  return Number.isFinite(cost) ? cost : 0;
}
