import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import zlib from 'node:zlib';
import { UsageStorage } from '../src/core/storage.js';
import { buildUpstreamUrl } from '../src/daemon/sse-proxy.js';
import { type DaemonServerHandle, startDaemonServer } from '../src/daemon/server.js';

function postHttp(
  port: number,
  reqPath: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('sse-proxy', () => {
  let tmpDir: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kusage-proxy-'));
    prevHome = process.env.KUSAGE_HOME;
    process.env.KUSAGE_HOME = tmpDir;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.KUSAGE_HOME;
    else process.env.KUSAGE_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('joins upstream path prefixes and query strings cleanly', () => {
    const u = buildUpstreamUrl('https://gateway.example.com/anthropic/', '/v1/messages?beta=true');
    assert.equal(u.toString(), 'https://gateway.example.com/anthropic/v1/messages?beta=true');
  });

  it('transparently streams SSE, measures TTFT/Decode, handles thinking_delta & third-party usage', async () => {
    let lastUpstreamPath = '';

    const mockUpstream = http.createServer((req, res) => {
      lastUpstreamPath = req.url || '';
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (lastUpstreamPath.includes('nonstream=1')) {
          const payload = JSON.stringify({
            id: 'msg_nonstream_1',
            model: 'deepseek-v3',
            content: [{ type: 'text', text: 'secret response text' }],
            usage: { input_tokens: 1200, output_tokens: 60 },
          });
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-encoding': 'gzip',
          });
          res.end(zlib.gzipSync(payload));
          return;
        }

        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'request-id': 'req_sse_001',
        });

        // Simulate 80ms prefill latency before message_start + first thinking_delta
        setTimeout(() => {
          res.write(
            `event: message_start\ndata: ${JSON.stringify({
              type: 'message_start',
              message: {
                id: 'msg_001',
                model: 'kimi-k2.5',
                usage: {
                  input_tokens: 600,
                  cache_creation_input_tokens: 400,
                  cache_read_input_tokens: 4000,
                  output_tokens: 1,
                },
              },
            })}\n\n`,
          );
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'thinking_delta', thinking: 'TOP_SECRET_THOUGHT' },
            })}\n\n`,
          );
        }, 80);

        // Simulate 120ms decode phase
        setTimeout(() => {
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: 'content_block_delta',
              index: 1,
              delta: { type: 'text_delta', text: 'TOP_SECRET_ANSWER' },
            })}\n\n`,
          );
          res.write(
            `event: message_delta\ndata: ${JSON.stringify({
              type: 'message_delta',
              delta: { stop_reason: 'end_turn' },
              usage: { output_tokens: 120 },
            })}\n\n`,
          );
          res.write(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
          res.end();
        }, 200);
      });
    });

    let storage: UsageStorage | null = null;
    let daemon: DaemonServerHandle | null = null;

    try {
      await new Promise<void>((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
      const upstreamPort = (mockUpstream.address() as { port: number }).port;

      storage = new UsageStorage(path.join(tmpDir, 'proxy.db'));
      daemon = await startDaemonServer({
        config: {
          port: 0,
          upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/anthropic`,
          enableProxy: true,
          enableOtel: true,
          otlpForwardEndpoint: null,
          previousStatusLine: null,
          previousAnthropicBaseUrl: null,
        },
        storage,
      });
      // 1. Streaming SSE request
      const sseRes = await postHttp(
        daemon.port,
        '/v1/messages?beta=true',
        JSON.stringify({
          model: 'kimi-k2.5',
          stream: true,
          metadata: { user_id: 'user_abc_session_sess-proxy-99' },
          messages: [{ role: 'user', content: 'TOP_SECRET_PROMPT' }],
        }),
      );

      assert.equal(sseRes.status, 200);
      assert.equal(lastUpstreamPath, '/anthropic/v1/messages?beta=true');
      assert.ok(sseRes.body.includes('TOP_SECRET_ANSWER'));

      const rows = storage.getRequests({});
      assert.equal(rows.length, 1);
      const r = rows[0];
      assert.equal(r.request_id, 'req_sse_001');
      assert.equal(r.session_id, 'sess-proxy-99');
      assert.equal(r.model, 'kimi-k2.5');
      assert.equal(r.input_tokens, 600);
      assert.equal(r.cache_creation_tokens, 400);
      assert.equal(r.cache_read_tokens, 4000);
      assert.equal(r.output_tokens, 120);
      assert.equal(r.precision_tier, 'proxy');
      assert.ok((r.ttft_ms ?? 0) >= 50);
      assert.ok((r.decode_ms ?? 0) >= 80);
      assert.ok((r.input_tps ?? 0) > 0);
      assert.ok((r.prefill_tps ?? 0) > 0);
      assert.ok((r.output_tps ?? 0) > 0);

      // Privacy check: prompt/thought/answer must NOT appear in DB or snapshot files
      const dbRaw = fs.readFileSync(path.join(tmpDir, 'proxy.db')).toString('utf8');
      assert.equal(dbRaw.includes('TOP_SECRET_PROMPT'), false);
      assert.equal(dbRaw.includes('TOP_SECRET_THOUGHT'), false);
      assert.equal(dbRaw.includes('TOP_SECRET_ANSWER'), false);

      // 2. Non-streaming gzipped JSON response
      const jsonRes = await postHttp(
        daemon.port,
        '/v1/messages?nonstream=1',
        JSON.stringify({ model: 'deepseek-v3', stream: false, messages: [] }),
      );
      assert.equal(jsonRes.status, 200);
      // Wait briefly for passive gzip tap stream to finish asynchronously after zero-buffered res.end()
      await new Promise((r) => setTimeout(r, 40));
      const allRows = storage.getRequests({});
      assert.equal(allRows.length, 2);
      const nonStream = allRows.find((x) => x.request_id === 'msg_nonstream_1');
      assert.ok(nonStream);
      assert.equal(nonStream.precision_tier, 'proxy_non_stream');
      assert.equal(nonStream.input_tokens, 1200);
      assert.equal(nonStream.output_tokens, 60);
    } finally {
      try {
        if (daemon) {
          const closePromise = daemon.close();
          daemon.server.closeAllConnections?.();
          await closePromise;
        }
      } finally {
        try {
          if (storage) {
            storage.close();
          }
        } finally {
          if (mockUpstream.listening) {
            await new Promise<void>((resolve) => {
              mockUpstream.close(() => resolve());
              mockUpstream.closeAllConnections?.();
            });
          }
        }
      }
    }
  });
});
