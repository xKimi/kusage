import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import type { NormalizedUsageEvent } from '../core/types.js';

interface OtlpKeyValue {
  key?: string;
  value?: {
    stringValue?: string;
    intValue?: string | number;
    doubleValue?: number;
    boolValue?: boolean;
  };
}

interface OtlpLogRecord {
  timeUnixNano?: string | number;
  observedTimeUnixNano?: string | number;
  body?: { stringValue?: string };
  attributes?: OtlpKeyValue[];
}

interface OtlpLogsPayload {
  resourceLogs?: Array<{
    resource?: { attributes?: OtlpKeyValue[] };
    scopeLogs?: Array<{
      logRecords?: OtlpLogRecord[];
    }>;
  }>;
}

function attrsToMap(attrs: OtlpKeyValue[] | undefined): Map<string, string | number | boolean> {
  const map = new Map<string, string | number | boolean>();
  if (!Array.isArray(attrs)) return map;
  for (const item of attrs) {
    if (!item?.key || !item.value) continue;
    if (typeof item.value.stringValue === 'string') {
      map.set(item.key, item.value.stringValue);
    } else if (typeof item.value.doubleValue === 'number') {
      map.set(item.key, item.value.doubleValue);
    } else if (item.value.intValue !== undefined) {
      const n = Number(item.value.intValue);
      if (Number.isFinite(n)) map.set(item.key, n);
    } else if (typeof item.value.boolValue === 'boolean') {
      map.set(item.key, item.value.boolValue);
    }
  }
  return map;
}

function getNum(map: Map<string, string | number | boolean>, ...keys: string[]): number {
  for (const k of keys) {
    const v = map.get(k);
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string') {
      const parsed = Number(v);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 0;
}

function getStr(map: Map<string, string | number | boolean>, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = map.get(k);
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

export function parseOtlpLogsPayload(payload: OtlpLogsPayload): NormalizedUsageEvent[] {
  const events: NormalizedUsageEvent[] = [];
  if (!Array.isArray(payload?.resourceLogs)) return events;

  for (const rl of payload.resourceLogs) {
    const resAttrs = attrsToMap(rl.resource?.attributes);
    const resSession = getStr(resAttrs, 'session.id');

    for (const sl of rl.scopeLogs ?? []) {
      for (const rec of sl.logRecords ?? []) {
        const attrs = attrsToMap(rec.attributes);
        const eventName =
          getStr(attrs, 'event.name') ??
          (typeof rec.body?.stringValue === 'string' ? rec.body.stringValue : '');

        if (!eventName.includes('api_request')) continue;

        const model = getStr(attrs, 'model') ?? 'unknown';
        const inputTokens = getNum(attrs, 'input_tokens');
        const outputTokens = getNum(attrs, 'output_tokens');
        const cacheReadTokens = getNum(attrs, 'cache_read_tokens', 'cache_read_input_tokens');
        const cacheCreationTokens =
          getNum(attrs, 'cache_creation_tokens', 'cache_creation_input_tokens') ||
          getNum(attrs, 'cache_creation_5m_tokens') + getNum(attrs, 'cache_creation_1h_tokens');
        const durationMs = getNum(attrs, 'duration_ms');
        const costUsd = getNum(attrs, 'cost_usd');
        const requestId = getStr(attrs, 'request_id', 'requestId') ?? crypto.randomUUID();
        const sessionId = getStr(attrs, 'session.id', 'session_id') ?? resSession ?? 'default';

        let startedAtMs = Date.now();
        const nanoRaw = rec.timeUnixNano ?? rec.observedTimeUnixNano;
        if (nanoRaw !== undefined) {
          const ms = Math.floor(Number(nanoRaw) / 1_000_000);
          if (Number.isFinite(ms) && ms > 1_000_000_000_000) {
            startedAtMs = durationMs > 0 ? ms - Math.round(durationMs) : ms;
          }
        }

        events.push({
          sourceTool: 'claude_cli',
          requestId,
          sessionId,
          model,
          inputTokens,
          cacheCreationTokens,
          cacheReadTokens,
          outputTokens,
          startedAtMs,
          durationMs: durationMs > 0 ? durationMs : null,
          precisionTier: 'otel',
          costUsd: costUsd > 0 ? costUsd : null,
        });
      }
    }
  }

  return events;
}

function forwardOtlpBestEffort(
  forwardEndpoint: string,
  incomingPath: string,
  headers: http.IncomingHttpHeaders,
  rawBody: Buffer,
): void {
  try {
    const base = new URL(forwardEndpoint);
    const basePath = base.pathname.replace(/\/+$/, '');
    const pathSuffix = incomingPath.startsWith('/') ? incomingPath : `/${incomingPath}`;
    const target = new URL(`${base.origin}${basePath}${pathSuffix}`);
    const transport = target.protocol === 'https:' ? https : http;
    const req = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: 'POST',
      headers: {
        'content-type': headers['content-type'] ?? 'application/json',
        ...(headers['content-encoding'] ? { 'content-encoding': headers['content-encoding'] } : {}),
        'content-length': rawBody.length,
      },
      timeout: 3000,
    });
    req.on('error', () => {
      // Fire-and-forget forwarding
    });
    req.end(rawBody);
  } catch {
    // Ignore invalid forward endpoint
  }
}

export interface OtlpReceiverOptions {
  otlpForwardEndpoint?: string | null;
  onUsageEvent: (event: NormalizedUsageEvent) => void;
}

export function handleOtlpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: OtlpReceiverOptions,
): void {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const maxBytes = 4 * 1024 * 1024;

  req.on('data', (chunk: Buffer) => {
    if (totalBytes < maxBytes) {
      chunks.push(chunk);
      totalBytes += chunk.length;
    }
  });

  req.on('end', () => {
    const rawBody = Buffer.concat(chunks);
    const encoding = String(req.headers['content-encoding'] ?? '').toLowerCase();
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();

    if (options.otlpForwardEndpoint) {
      forwardOtlpBestEffort(options.otlpForwardEndpoint, req.url || '/v1/logs', req.headers, rawBody);
    }

    // Respond immediately so Claude Code never stalls
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');

    if (rawBody.length === 0) return;
    if (contentType.includes('protobuf')) {
      // Only JSON OTLP is decoded directly; protobuf is safely ignored/forwarded
      return;
    }

    try {
      const decoded =
        encoding === 'gzip'
          ? zlib.gunzipSync(rawBody)
          : encoding === 'deflate'
            ? zlib.inflateSync(rawBody)
            : rawBody;
      const parsed = JSON.parse(decoded.toString('utf8')) as OtlpLogsPayload;
      const events = parseOtlpLogsPayload(parsed);
      for (const ev of events) {
        options.onUsageEvent(ev);
      }
    } catch {
      // Ignore malformed payloads
    }
  });
}
