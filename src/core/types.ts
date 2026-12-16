export type PrecisionTier =
  | 'jsonl'
  | 'statusline'
  | 'otel'
  | 'proxy_non_stream'
  | 'proxy';

export const PRECISION_RANK: Record<PrecisionTier, number> = {
  jsonl: 1,
  statusline: 2,
  otel: 3,
  proxy_non_stream: 4,
  proxy: 5,
};

export interface NormalizedUsageEvent {
  sourceTool: string;
  requestId: string;
  sessionId: string;
  projectPath?: string | null;
  model: string;
  isSubagent?: boolean;

  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;

  startedAtMs: number;
  ttftMs?: number | null;
  firstVisibleMs?: number | null;
  durationMs?: number | null;
  decodeMs?: number | null;

  precisionTier: PrecisionTier;
  costUsd?: number | null;
}

export interface ComputedUsageRecord extends NormalizedUsageEvent {
  projectPath: string | null;
  isSubagent: boolean;
  ttftMs: number | null;
  firstVisibleMs: number | null;
  durationMs: number | null;
  decodeMs: number | null;
  totalInputTokens: number;
  newInputTokens: number;
  inputTps: number | null;
  prefillTps: number | null;
  outputTps: number | null;
  isSpeedValid: boolean;
  precisionRank: number;
  costUsd: number;
}

export interface LiveLastRequest {
  requestId: string;
  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  ttftMs: number | null;
  durationMs: number | null;
  decodeMs: number | null;
  inputTps: number | null;
  prefillTps: number | null;
  outputTps: number | null;
  costUsd: number;
}

export interface LiveSessionTotals {
  requests: number;
  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  costUsd: number;
  avgInputTps: number | null;
  avgOutputTps: number | null;
  avgTtftMs: number | null;
}

export interface LiveTodayTotals {
  requests: number;
  totalTokens: number;
  costUsd: number;
}

export interface LiveSnapshot {
  updatedAtMs: number;
  sessionId: string;
  model: string;
  precisionTier: PrecisionTier;
  lastRequest: LiveLastRequest;
  sessionTotals: LiveSessionTotals;
  todayTotals: LiveTodayTotals;
}

export interface ActiveSessionHint {
  sessionId: string;
  cwd: string | null;
  updatedAtMs: number;
}

export interface KusageConfig {
  port: number;
  upstreamBaseUrl: string | null;
  enableProxy: boolean;
  enableOtel: boolean;
  otlpForwardEndpoint: string | null;
  previousStatusLine: string | null;
  previousAnthropicBaseUrl: string | null;
}

export interface QueryFilter {
  sinceMs?: number;
  untilMs?: number;
  sessionId?: string;
  model?: string;
  sourceTool?: string;
}

export interface StatsSummary {
  requests: number;
  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalInputTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  costUsd: number;

  speedValidCount: number;
  avgInputTps: number | null;
  p50InputTps: number | null;
  p95InputTps: number | null;

  avgPrefillTps: number | null;
  p50PrefillTps: number | null;
  p95PrefillTps: number | null;

  avgOutputTps: number | null;
  p50OutputTps: number | null;
  p95OutputTps: number | null;

  avgTtftMs: number | null;
  p50TtftMs: number | null;
  p95TtftMs: number | null;

  avgDurationMs: number | null;
  precisionCounts: Record<string, number>;
}

export interface BreakdownRow {
  key: string;
  requests: number;
  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  avgInputTps: number | null;
  avgOutputTps: number | null;
  avgTtftMs: number | null;
  costUsd: number;
}

export interface StoredRequestRow {
  id: number;
  source_tool: string;
  request_id: string;
  session_id: string;
  project_path: string | null;
  model: string;
  is_subagent: number;
  input_tokens: number;
  cache_creation_tokens: number;
  cache_read_tokens: number;
  output_tokens: number;
  started_at_ms: number;
  ttft_ms: number | null;
  first_visible_ms: number | null;
  duration_ms: number | null;
  decode_ms: number | null;
  input_tps: number | null;
  prefill_tps: number | null;
  output_tps: number | null;
  is_speed_valid: number;
  precision_tier: PrecisionTier;
  precision_rank: number;
  cost_usd: number;
  created_at: number;
}

export interface ToolAdapter {
  readonly name: string;
  readonly sourceTool: string;
}
