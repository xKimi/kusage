import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from 'node:sqlite';
import { cacheHitRate, computeMetrics, mean, percentile } from './metrics.js';
import {
  ensureDir,
  getDbPath,
  getLatestSnapshotPath,
  getSessionSnapshotPath,
  writeJsonAtomic,
} from './paths.js';
import { loadPricingTable, type ModelPricing } from './pricing.js';
import type {
  BreakdownRow,
  ComputedUsageRecord,
  LiveSnapshot,
  NormalizedUsageEvent,
  QueryFilter,
  StatsSummary,
  StoredRequestRow,
} from './types.js';

let warningSuppressed = false;
export function suppressSqliteWarning(): void {
  if (warningSuppressed) return;
  warningSuppressed = true;
  const orig = process.emitWarning.bind(process);
  process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
    const msg = typeof warning === 'string' ? warning : warning?.message ?? '';
    const type =
      typeof args[0] === 'string'
        ? args[0]
        : typeof warning === 'object' && warning !== null
          ? warning.name
          : '';
    if (type === 'ExperimentalWarning' && msg.includes('SQLite')) {
      return;
    }
    return (orig as (...a: unknown[]) => void)(warning, ...args);
  }) as typeof process.emitWarning;
}

const require = createRequire(import.meta.url);

function loadDatabaseSync(): typeof import('node:sqlite').DatabaseSync {
  suppressSqliteWarning();
  const mod = require('node:sqlite') as typeof import('node:sqlite');
  return mod.DatabaseSync;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS api_requests (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  source_tool           TEXT NOT NULL DEFAULT 'claude_cli',
  request_id            TEXT UNIQUE NOT NULL,
  session_id            TEXT NOT NULL DEFAULT 'default',
  project_path          TEXT,
  model                 TEXT NOT NULL,
  is_subagent           INTEGER NOT NULL DEFAULT 0,

  input_tokens          INTEGER NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens     INTEGER NOT NULL DEFAULT 0,
  output_tokens         INTEGER NOT NULL DEFAULT 0,

  started_at_ms         INTEGER NOT NULL,
  ttft_ms               REAL,
  first_visible_ms      REAL,
  duration_ms           REAL,
  decode_ms             REAL,
  input_tps             REAL,
  prefill_tps           REAL,
  output_tps            REAL,
  is_speed_valid        INTEGER NOT NULL DEFAULT 0,

  precision_tier        TEXT NOT NULL,
  precision_rank        INTEGER NOT NULL DEFAULT 1,
  cost_usd              REAL NOT NULL DEFAULT 0,
  created_at            INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_req_time ON api_requests(started_at_ms);
CREATE INDEX IF NOT EXISTS idx_req_session ON api_requests(session_id, started_at_ms);
CREATE INDEX IF NOT EXISTS idx_req_model ON api_requests(model, started_at_ms);
`;

export interface UpsertResult {
  action: 'inserted' | 'upgraded' | 'merged' | 'skipped';
  record: ComputedUsageRecord;
}

export class UsageStorage {
  private readonly db: DatabaseSyncType;
  private readonly pricingTable: Record<string, ModelPricing>;

  constructor(dbPath?: string, pricingTable?: Record<string, ModelPricing>) {
    const resolvedPath = dbPath ?? getDbPath();
    if (resolvedPath !== ':memory:') {
      ensureDir(path.dirname(resolvedPath));
    }
    const DatabaseSync = loadDatabaseSync();
    this.db = new DatabaseSync(resolvedPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 3000;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec(SCHEMA_SQL);
    this.pricingTable = pricingTable ?? loadPricingTable();
  }

  close(): void {
    this.db.close();
  }

  upsertRequest(event: NormalizedUsageEvent): UpsertResult {
    const incoming = computeMetrics(event, this.pricingTable);
    const existing = this.db
      .prepare('SELECT * FROM api_requests WHERE request_id = ?')
      .get(incoming.requestId) as StoredRequestRow | undefined;

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO api_requests (
            source_tool, request_id, session_id, project_path, model, is_subagent,
            input_tokens, cache_creation_tokens, cache_read_tokens, output_tokens,
            started_at_ms, ttft_ms, first_visible_ms, duration_ms, decode_ms,
            input_tps, prefill_tps, output_tps, is_speed_valid,
            precision_tier, precision_rank, cost_usd, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          incoming.sourceTool,
          incoming.requestId,
          incoming.sessionId,
          incoming.projectPath,
          incoming.model,
          incoming.isSubagent ? 1 : 0,
          incoming.inputTokens,
          incoming.cacheCreationTokens,
          incoming.cacheReadTokens,
          incoming.outputTokens,
          incoming.startedAtMs,
          incoming.ttftMs,
          incoming.firstVisibleMs,
          incoming.durationMs,
          incoming.decodeMs,
          incoming.inputTps,
          incoming.prefillTps,
          incoming.outputTps,
          incoming.isSpeedValid ? 1 : 0,
          incoming.precisionTier,
          incoming.precisionRank,
          incoming.costUsd,
          Date.now(),
        );
      return { action: 'inserted', record: incoming };
    }

    // Merge while preserving the higher-precision timing fields and enriching metadata
    const incomingHigher = incoming.precisionRank > existing.precision_rank;
    const sameRank = incoming.precisionRank === existing.precision_rank;

    const mergedSessionId =
      existing.session_id && existing.session_id !== 'default'
        ? existing.session_id
        : incoming.sessionId && incoming.sessionId !== 'default'
          ? incoming.sessionId
          : existing.session_id || 'default';

    const mergedProjectPath = existing.project_path ?? incoming.projectPath;
    const mergedModel =
      existing.model && existing.model !== 'unknown'
        ? existing.model
        : incoming.model;
    const mergedIsSubagent = existing.is_subagent === 1 || incoming.isSubagent ? 1 : 0;

    // Prefer higher-precision token counts, or fill zeros from the other source
    const inputTokens = incomingHigher
      ? incoming.inputTokens || existing.input_tokens
      : existing.input_tokens || incoming.inputTokens;
    const cacheCreationTokens = incomingHigher
      ? incoming.cacheCreationTokens || existing.cache_creation_tokens
      : existing.cache_creation_tokens || incoming.cacheCreationTokens;
    const cacheReadTokens = incomingHigher
      ? incoming.cacheReadTokens || existing.cache_read_tokens
      : existing.cache_read_tokens || incoming.cacheReadTokens;
    const outputTokens = incomingHigher
      ? incoming.outputTokens || existing.output_tokens
      : Math.max(existing.output_tokens, incoming.outputTokens);

    // Timing & precision strictly follow the higher precision rank
    const useIncomingTiming = incomingHigher;
    const ttftMs = useIncomingTiming ? incoming.ttftMs : existing.ttft_ms;
    const firstVisibleMs = useIncomingTiming
      ? incoming.firstVisibleMs
      : existing.first_visible_ms;
    const durationMs = useIncomingTiming ? incoming.durationMs : existing.duration_ms;
    const decodeMs = useIncomingTiming ? incoming.decodeMs : existing.decode_ms;
    const precisionTier = useIncomingTiming
      ? incoming.precisionTier
      : existing.precision_tier;

    // Prefer official OTEL cost if provided, otherwise keep non-zero cost
    const incomingHasOfficialCost =
      incoming.precisionTier === 'otel' &&
      typeof event.costUsd === 'number' &&
      event.costUsd > 0;
    const costUsd = incomingHasOfficialCost
      ? incoming.costUsd
      : existing.cost_usd > 0
        ? existing.cost_usd
        : incoming.costUsd;

    // Recompute speed metrics cleanly with merged tokens & winning timing
    const recomputed = computeMetrics(
      {
        sourceTool: existing.source_tool,
        requestId: existing.request_id,
        sessionId: mergedSessionId,
        projectPath: mergedProjectPath,
        model: mergedModel,
        isSubagent: mergedIsSubagent === 1,
        inputTokens,
        cacheCreationTokens,
        cacheReadTokens,
        outputTokens,
        startedAtMs: Math.min(existing.started_at_ms, incoming.startedAtMs),
        ttftMs,
        firstVisibleMs,
        durationMs,
        decodeMs,
        precisionTier,
        costUsd,
      },
      this.pricingTable,
    );

    if (
      !incomingHigher &&
      sameRank &&
      mergedSessionId === existing.session_id &&
      mergedProjectPath === existing.project_path &&
      outputTokens === existing.output_tokens &&
      inputTokens === existing.input_tokens &&
      costUsd === existing.cost_usd
    ) {
      return { action: 'skipped', record: recomputed };
    }

    this.db
      .prepare(
        `UPDATE api_requests SET
          session_id = ?, project_path = ?, model = ?, is_subagent = ?,
          input_tokens = ?, cache_creation_tokens = ?, cache_read_tokens = ?, output_tokens = ?,
          started_at_ms = ?, ttft_ms = ?, first_visible_ms = ?, duration_ms = ?, decode_ms = ?,
          input_tps = ?, prefill_tps = ?, output_tps = ?, is_speed_valid = ?,
          precision_tier = ?, precision_rank = ?, cost_usd = ?
        WHERE request_id = ?`,
      )
      .run(
        recomputed.sessionId,
        recomputed.projectPath,
        recomputed.model,
        recomputed.isSubagent ? 1 : 0,
        recomputed.inputTokens,
        recomputed.cacheCreationTokens,
        recomputed.cacheReadTokens,
        recomputed.outputTokens,
        recomputed.startedAtMs,
        recomputed.ttftMs,
        recomputed.firstVisibleMs,
        recomputed.durationMs,
        recomputed.decodeMs,
        recomputed.inputTps,
        recomputed.prefillTps,
        recomputed.outputTps,
        recomputed.isSpeedValid ? 1 : 0,
        recomputed.precisionTier,
        recomputed.precisionRank,
        recomputed.costUsd,
        existing.request_id,
      );

    return {
      action: incomingHigher ? 'upgraded' : 'merged',
      record: recomputed,
    };
  }

  private buildWhere(filter: QueryFilter): { clause: string; params: SQLInputValue[] } {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];

    if (typeof filter.sinceMs === 'number') {
      conditions.push('started_at_ms >= ?');
      params.push(filter.sinceMs);
    }
    if (typeof filter.untilMs === 'number') {
      conditions.push('started_at_ms <= ?');
      params.push(filter.untilMs);
    }
    if (filter.sessionId) {
      conditions.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.model) {
      conditions.push('model LIKE ?');
      params.push(`%${filter.model}%`);
    }
    if (filter.sourceTool) {
      conditions.push('source_tool = ?');
      params.push(filter.sourceTool);
    }

    const clause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    return { clause, params };
  }

  getRequests(filter: QueryFilter = {}, limit?: number): StoredRequestRow[] {
    const { clause, params } = this.buildWhere(filter);
    const limitSql = typeof limit === 'number' && limit > 0 ? `LIMIT ${Math.floor(limit)}` : '';
    const sql = `SELECT * FROM api_requests ${clause} ORDER BY started_at_ms DESC ${limitSql}`;
    return this.db.prepare(sql).all(...params) as unknown as StoredRequestRow[];
  }

  getSummary(filter: QueryFilter = {}): StatsSummary {
    const rows = this.getRequests(filter);

    let inputTokens = 0;
    let cacheCreationTokens = 0;
    let cacheReadTokens = 0;
    let outputTokens = 0;
    let costUsd = 0;
    let speedValidCount = 0;

    const inputTpsValues: number[] = [];
    const prefillTpsValues: number[] = [];
    const outputTpsValues: number[] = [];
    const ttftValues: number[] = [];
    const durationValues: number[] = [];
    const precisionCounts: Record<string, number> = {};

    for (const r of rows) {
      inputTokens += r.input_tokens;
      cacheCreationTokens += r.cache_creation_tokens;
      cacheReadTokens += r.cache_read_tokens;
      outputTokens += r.output_tokens;
      costUsd += r.cost_usd;
      precisionCounts[r.precision_tier] = (precisionCounts[r.precision_tier] ?? 0) + 1;

      if (r.input_tps !== null) inputTpsValues.push(r.input_tps);
      if (r.prefill_tps !== null) prefillTpsValues.push(r.prefill_tps);
      if (r.is_speed_valid === 1 && r.output_tps !== null) {
        speedValidCount += 1;
        outputTpsValues.push(r.output_tps);
      }
      if (r.ttft_ms !== null) ttftValues.push(r.ttft_ms);
      if (r.duration_ms !== null) durationValues.push(r.duration_ms);
    }

    const totalInputTokens = inputTokens + cacheCreationTokens + cacheReadTokens;
    const totalTokens = totalInputTokens + outputTokens;

    return {
      requests: rows.length,
      inputTokens,
      cacheCreationTokens,
      cacheReadTokens,
      outputTokens,
      totalInputTokens,
      totalTokens,
      cacheHitRate: cacheHitRate(cacheReadTokens, totalInputTokens),
      costUsd,
      speedValidCount,
      avgInputTps: mean(inputTpsValues),
      p50InputTps: percentile(inputTpsValues, 50),
      p95InputTps: percentile(inputTpsValues, 95),
      avgPrefillTps: mean(prefillTpsValues),
      p50PrefillTps: percentile(prefillTpsValues, 50),
      p95PrefillTps: percentile(prefillTpsValues, 95),
      avgOutputTps: mean(outputTpsValues),
      p50OutputTps: percentile(outputTpsValues, 50),
      p95OutputTps: percentile(outputTpsValues, 95),
      avgTtftMs: mean(ttftValues),
      p50TtftMs: percentile(ttftValues, 50),
      p95TtftMs: percentile(ttftValues, 95),
      avgDurationMs: mean(durationValues),
      precisionCounts,
    };
  }

  private aggregateBy(
    rows: StoredRequestRow[],
    keyFn: (row: StoredRequestRow) => string,
  ): BreakdownRow[] {
    const groups = new Map<
      string,
      {
        requests: number;
        inputTokens: number;
        cacheCreationTokens: number;
        cacheReadTokens: number;
        outputTokens: number;
        costUsd: number;
        inputTps: number[];
        outputTps: number[];
        ttftMs: number[];
      }
    >();

    for (const r of rows) {
      const k = keyFn(r);
      let g = groups.get(k);
      if (!g) {
        g = {
          requests: 0,
          inputTokens: 0,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          inputTps: [],
          outputTps: [],
          ttftMs: [],
        };
        groups.set(k, g);
      }
      g.requests += 1;
      g.inputTokens += r.input_tokens;
      g.cacheCreationTokens += r.cache_creation_tokens;
      g.cacheReadTokens += r.cache_read_tokens;
      g.outputTokens += r.output_tokens;
      g.costUsd += r.cost_usd;
      if (r.input_tps !== null) g.inputTps.push(r.input_tps);
      if (r.is_speed_valid === 1 && r.output_tps !== null) g.outputTps.push(r.output_tps);
      if (r.ttft_ms !== null) g.ttftMs.push(r.ttft_ms);
    }

    const result: BreakdownRow[] = [];
    for (const [key, g] of groups.entries()) {
      const totalInput = g.inputTokens + g.cacheCreationTokens + g.cacheReadTokens;
      result.push({
        key,
        requests: g.requests,
        inputTokens: g.inputTokens,
        cacheCreationTokens: g.cacheCreationTokens,
        cacheReadTokens: g.cacheReadTokens,
        outputTokens: g.outputTokens,
        totalTokens: totalInput + g.outputTokens,
        cacheHitRate: cacheHitRate(g.cacheReadTokens, totalInput),
        avgInputTps: mean(g.inputTps),
        avgOutputTps: mean(g.outputTps),
        avgTtftMs: mean(g.ttftMs),
        costUsd: g.costUsd,
      });
    }

    return result;
  }

  getBreakdownByModel(filter: QueryFilter = {}): BreakdownRow[] {
    const rows = this.getRequests(filter);
    return this.aggregateBy(rows, (r) => r.model).sort(
      (a, b) => b.totalTokens - a.totalTokens,
    );
  }

  getBreakdownByDay(filter: QueryFilter = {}): BreakdownRow[] {
    const rows = this.getRequests(filter);
    return this.aggregateBy(rows, (r) => {
      const d = new Date(r.started_at_ms);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    }).sort((a, b) => b.key.localeCompare(a.key));
  }

  getBreakdownBySession(filter: QueryFilter = {}): BreakdownRow[] {
    const rows = this.getRequests(filter);
    return this.aggregateBy(rows, (r) => r.session_id).sort(
      (a, b) => b.totalTokens - a.totalTokens,
    );
  }

  getRecentRequests(filter: QueryFilter = {}, limit = 20): StoredRequestRow[] {
    return this.getRequests(filter, limit);
  }

  writeLiveSnapshots(record: ComputedUsageRecord): LiveSnapshot {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const sessionSummary = this.getSummary({ sessionId: record.sessionId });
    const todaySummary = this.getSummary({ sinceMs: startOfToday.getTime() });

    const snapshot: LiveSnapshot = {
      updatedAtMs: Date.now(),
      sessionId: record.sessionId,
      model: record.model,
      precisionTier: record.precisionTier,
      lastRequest: {
        requestId: record.requestId,
        inputTokens: record.inputTokens,
        cacheCreationTokens: record.cacheCreationTokens,
        cacheReadTokens: record.cacheReadTokens,
        outputTokens: record.outputTokens,
        ttftMs: record.ttftMs,
        durationMs: record.durationMs,
        decodeMs: record.decodeMs,
        inputTps: record.inputTps,
        prefillTps: record.prefillTps,
        outputTps: record.outputTps,
        costUsd: record.costUsd,
      },
      sessionTotals: {
        requests: sessionSummary.requests,
        inputTokens: sessionSummary.inputTokens,
        cacheCreationTokens: sessionSummary.cacheCreationTokens,
        cacheReadTokens: sessionSummary.cacheReadTokens,
        outputTokens: sessionSummary.outputTokens,
        costUsd: sessionSummary.costUsd,
        avgInputTps: sessionSummary.avgInputTps,
        avgOutputTps: sessionSummary.avgOutputTps,
        avgTtftMs: sessionSummary.avgTtftMs,
      },
      todayTotals: {
        requests: todaySummary.requests,
        totalTokens: todaySummary.totalTokens,
        costUsd: todaySummary.costUsd,
      },
    };

    writeJsonAtomic(getSessionSnapshotPath(record.sessionId), snapshot);
    writeJsonAtomic(getLatestSnapshotPath(), snapshot);
    return snapshot;
  }
}
