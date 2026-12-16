import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';
import zlib from 'node:zlib';
import { getActiveSessionPath, readJsonSafe } from '../core/paths.js';
import type { ActiveSessionHint, NormalizedUsageEvent } from '../core/types.js';
import { AnthropicSseParser } from './sse-parser.js';

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
]);

const MAX_REQUEST_META_PARSE_BYTES = 256 * 1024;
const MAX_NON_STREAM_JSON_BYTES = 2 * 1024 * 1024;
const ACTIVE_SESSION_TTL_MS = 30 * 60 * 1000;

export interface ProxyRequestHints {
  model: string | null;
  sessionId: string | null;
}

export function buildUpstreamUrl(upstreamBaseUrl: string, incomingUrl: string): URL {
  const base = new URL(upstreamBaseUrl);
  const incoming = incomingUrl.startsWith('/') ? incomingUrl : `/${incomingUrl}`;
  const qIdx = incoming.indexOf('?');
  const incomingPath = qIdx === -1 ? incoming : incoming.slice(0, qIdx);
  const incomingQuery = qIdx === -1 ? '' : incoming.slice(qIdx);

  const basePath = base.pathname.replace(/\/+$/, '');
  const joinedPath = `${basePath}${incomingPath}` || '/';
  return new URL(`${base.origin}${joinedPath}${incomingQuery}`);
}

export function isMessagesEndpoint(method: string | undefined, incomingUrl: string): boolean {
  if ((method || '').toUpperCase() !== 'POST') return false;
  const pathname = incomingUrl.split('?')[0] ?? '';
  if (pathname.endsWith('/count_tokens')) return false;
  return /\/messages\/?$/.test(pathname);
}

function extractSessionFromUserId(userId: string): string | null {
  const match = userId.match(/session_([a-zA-Z0-9-]+)/);
  return match ? match[1] : null;
}

function extractHintsFromBody(chunks: Buffer[], totalBytes: number): ProxyRequestHints {
  if (totalBytes === 0) return { model: null, sessionId: null };
  try {
    if (totalBytes <= MAX_REQUEST_META_PARSE_BYTES) {
      const text = Buffer.concat(chunks).toString('utf8');
      const parsed = JSON.parse(text) as {
        model?: unknown;
        metadata?: { user_id?: unknown };
      };
      const model = typeof parsed.model === 'string' ? parsed.model : null;
      const userId =
        typeof parsed.metadata?.user_id === 'string' ? parsed.metadata.user_id : null;
      const sessionId = userId ? extractSessionFromUserId(userId) : null;
      return { model, sessionId };
    }

    // For large prompts, only scan small head + tail slices without retaining full prompt
    const head = chunks[0]?.subarray(0, 8192).toString('utf8') ?? '';
    const tail = chunks[chunks.length - 1]?.subarray(-8192).toString('utf8') ?? '';
    const modelMatch = head.match(/"model"\s*:\s*"([^"]+)"/);
    const sessionMatch =
      tail.match(/session_([a-zA-Z0-9-]+)/) ?? head.match(/session_([a-zA-Z0-9-]+)/);
    return {
      model: modelMatch ? modelMatch[1] : null,
      sessionId: sessionMatch ? sessionMatch[1] : null,
    };
  } catch {
    return { model: null, sessionId: null };
  }
}

function readActiveSessionHint(): ActiveSessionHint | null {
  const hint = readJsonSafe<ActiveSessionHint>(getActiveSessionPath());
  if (!hint || !hint.sessionId) return null;
  if (Date.now() - hint.updatedAtMs > ACTIVE_SESSION_TTL_MS) return null;
  return hint;
}

function filterRequestHeaders(
  headers: http.IncomingHttpHeaders,
  upstreamHost: string,
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'host') continue;
    out[key] = value;
  }
  out.host = upstreamHost;
  return out;
}

function filterResponseHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    out[key] = value;
  }
  return out;
}

function getHeaderString(
  headers: http.IncomingHttpHeaders,
  name: string,
): string | null {
  const v = headers[name.toLowerCase()];
  if (Array.isArray(v)) return v[0] ?? null;
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

export interface SseProxyOptions {
  upstreamBaseUrl: string;
  onUsageEvent: (event: NormalizedUsageEvent) => void;
}

export function handleProxyRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: SseProxyOptions,
): void {
  const incomingUrl = req.url || '/';
  let targetUrl: URL;
  try {
    targetUrl = buildUpstreamUrl(options.upstreamBaseUrl, incomingUrl);
  } catch {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid kusage upstreamBaseUrl configuration' }));
    return;
  }

  const trackMessages = isMessagesEndpoint(req.method, incomingUrl);
  const headerSessionId =
    getHeaderString(req.headers, 'x-claude-session-id') ??
    getHeaderString(req.headers, 'x-kusage-session');

  const isHttps = targetUrl.protocol === 'https:';
  const transport = isHttps ? https : http;

  let t0Perf = performance.now();
  let startedAtWallMs = Date.now();
  const reqBodyTapChunks: Buffer[] = [];
  let reqBodyTotalBytes = 0;
  let reqHints: ProxyRequestHints = { model: null, sessionId: null };

  const upstreamReq = transport.request(
    {
      protocol: targetUrl.protocol,
      hostname: targetUrl.hostname,
      port: targetUrl.port || (isHttps ? 443 : 80),
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method: req.method,
      headers: filterRequestHeaders(req.headers, targetUrl.host),
    },
    (upstreamRes) => {
      const statusCode = upstreamRes.statusCode ?? 502;
      const responseHeaders = filterResponseHeaders(upstreamRes.headers);
      res.writeHead(statusCode, responseHeaders);

      if (!trackMessages || statusCode < 200 || statusCode >= 300) {
        upstreamRes.pipe(res);
        return;
      }

      const contentType = (getHeaderString(upstreamRes.headers, 'content-type') ?? '').toLowerCase();
      const contentEncoding = (
        getHeaderString(upstreamRes.headers, 'content-encoding') ?? ''
      ).toLowerCase();
      const responseRequestId =
        getHeaderString(upstreamRes.headers, 'request-id') ??
        getHeaderString(upstreamRes.headers, 'x-request-id');

      const isSse = contentType.includes('text/event-stream');
      const isJson = contentType.includes('application/json');

      if (!isSse && !isJson) {
        upstreamRes.pipe(res);
        return;
      }

      let finalized = false;
      const sseParser = isSse ? new AnthropicSseParser() : null;
      const utf8Decoder = isSse ? new StringDecoder('utf8') : null;
      const jsonChunks: Buffer[] = [];
      let jsonBytes = 0;

      // Optional passive decompression stream ONLY for the observer tap branch
      let tapDecoder: zlib.Gunzip | zlib.BrotliDecompress | zlib.Inflate | null = null;
      if (contentEncoding === 'gzip') {
        tapDecoder = zlib.createGunzip();
      } else if (contentEncoding === 'br') {
        tapDecoder = zlib.createBrotliDecompress();
      } else if (contentEncoding === 'deflate') {
        tapDecoder = zlib.createInflate();
      }

      const onDecodedChunk = (buf: Buffer): void => {
        const nowPerf = performance.now();
        if (sseParser && utf8Decoder) {
          sseParser.push(utf8Decoder.write(buf), nowPerf);
        } else if (isJson && jsonBytes < MAX_NON_STREAM_JSON_BYTES) {
          jsonChunks.push(buf);
          jsonBytes += buf.length;
        }
      };

      const finalize = (): void => {
        if (finalized) return;
        finalized = true;
        const endPerf = performance.now();
        const activeHint = readActiveSessionHint();
        const sessionId =
          headerSessionId || reqHints.sessionId || activeHint?.sessionId || 'default';
        const projectPath = activeHint?.cwd ?? null;

        if (sseParser && utf8Decoder) {
          const remainder = utf8Decoder.end();
          if (remainder) sseParser.push(remainder, endPerf);
          const parsed = sseParser.flush(endPerf);
          if (!parsed.sawEvents) return;

          const tEnd = parsed.tEndMs ?? endPerf;
          const durationMs = Math.max(0, tEnd - t0Perf);
          const firstRef = parsed.tFirstTokenMs ?? parsed.tMessageStartMs;
          const ttftMs = firstRef !== null ? Math.max(0, firstRef - t0Perf) : null;
          const firstVisibleMs =
            parsed.tFirstVisibleMs !== null
              ? Math.max(0, parsed.tFirstVisibleMs - t0Perf)
              : null;
          const decodeMs =
            parsed.tFirstTokenMs !== null
              ? Math.max(0, tEnd - parsed.tFirstTokenMs)
              : null;

          options.onUsageEvent({
            sourceTool: 'claude_cli',
            requestId: responseRequestId || parsed.messageId || crypto.randomUUID(),
            sessionId,
            projectPath,
            model: parsed.model || reqHints.model || 'unknown',
            inputTokens: parsed.inputTokens,
            cacheCreationTokens: parsed.cacheCreationTokens,
            cacheReadTokens: parsed.cacheReadTokens,
            outputTokens: parsed.outputTokens,
            startedAtMs: startedAtWallMs,
            ttftMs,
            firstVisibleMs,
            durationMs,
            decodeMs,
            precisionTier: 'proxy',
          });
        } else if (isJson && jsonChunks.length > 0) {
          try {
            const payload = JSON.parse(Buffer.concat(jsonChunks).toString('utf8')) as {
              id?: string;
              model?: string;
              usage?: {
                input_tokens?: number;
                output_tokens?: number;
                cache_creation_input_tokens?: number;
                cache_read_input_tokens?: number;
              };
            };
            if (!payload.usage) return;
            const durationMs = Math.max(0, endPerf - t0Perf);
            options.onUsageEvent({
              sourceTool: 'claude_cli',
              requestId: responseRequestId || payload.id || crypto.randomUUID(),
              sessionId,
              projectPath,
              model: payload.model || reqHints.model || 'unknown',
              inputTokens: payload.usage.input_tokens ?? 0,
              cacheCreationTokens: payload.usage.cache_creation_input_tokens ?? 0,
              cacheReadTokens: payload.usage.cache_read_input_tokens ?? 0,
              outputTokens: payload.usage.output_tokens ?? 0,
              startedAtMs: startedAtWallMs,
              ttftMs: null,
              durationMs,
              decodeMs: null,
              precisionTier: 'proxy_non_stream',
            });
          } catch {
            // Ignore malformed JSON body
          }
        }
      };

      if (tapDecoder) {
        tapDecoder.on('data', (decoded: Buffer) => onDecodedChunk(decoded));
        tapDecoder.on('end', () => finalize());
        tapDecoder.on('error', () => {
          // Never fail client stream if tap decompression fails
        });
      }

      upstreamRes.on('data', (chunk: Buffer) => {
        // ZERO-BUFFERING: write to client FIRST before tapping
        res.write(chunk);
        if (tapDecoder) {
          tapDecoder.write(chunk);
        } else {
          onDecodedChunk(chunk);
        }
      });

      upstreamRes.on('end', () => {
        res.end();
        if (tapDecoder) {
          tapDecoder.end();
        } else {
          finalize();
        }
      });

      upstreamRes.on('error', () => {
        if (!res.writableEnded) res.end();
        finalize();
      });
    },
  );

  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          type: 'error',
          error: {
            type: 'kusage_proxy_error',
            message: `Upstream connection failed: ${err.message}`,
          },
        }),
      );
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  req.on('aborted', () => {
    upstreamReq.destroy();
  });

  if (trackMessages) {
    req.on('data', (chunk: Buffer) => {
      upstreamReq.write(chunk);
      reqBodyTotalBytes += chunk.length;
      if (reqBodyTotalBytes <= MAX_REQUEST_META_PARSE_BYTES) {
        reqBodyTapChunks.push(chunk);
      } else {
        // Keep only first and last chunk for large bodies
        if (reqBodyTapChunks.length === 0) {
          reqBodyTapChunks.push(chunk.subarray(0, 8192));
        } else if (reqBodyTapChunks.length === 1) {
          reqBodyTapChunks.push(chunk.subarray(-8192));
        } else {
          reqBodyTapChunks[1] = chunk.subarray(-8192);
        }
      }
    });

    req.on('end', () => {
      reqHints = extractHintsFromBody(reqBodyTapChunks, reqBodyTotalBytes);
      t0Perf = performance.now();
      startedAtWallMs = Date.now();
      upstreamReq.end();
    });
  } else {
    req.pipe(upstreamReq);
  }
}
