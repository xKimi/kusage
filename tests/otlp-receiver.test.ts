import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { UsageStorage } from '../src/core/storage.js';
import { type DaemonServerHandle, startDaemonServer } from '../src/daemon/server.js';

describe('otlp-receiver', () => {
  let tmpDir: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kusage-otlp-'));
    prevHome = process.env.KUSAGE_HOME;
    process.env.KUSAGE_HOME = tmpDir;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.KUSAGE_HOME;
    else process.env.KUSAGE_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ingests claude_code.api_request OTLP/HTTP JSON logs into SQLite', async () => {
    let storage: UsageStorage | null = null;
    let daemon: DaemonServerHandle | null = null;

    try {
      storage = new UsageStorage(path.join(tmpDir, 'otlp.db'));
      daemon = await startDaemonServer({
        config: {
          port: 0,
          upstreamBaseUrl: null,
          enableProxy: false,
          enableOtel: true,
          otlpForwardEndpoint: null,
          previousStatusLine: null,
          previousAnthropicBaseUrl: null,
        },
        storage,
      });
      const payload = JSON.stringify({
        resourceLogs: [
          {
            resource: {
              attributes: [{ key: 'session.id', value: { stringValue: 'sess_otel_42' } }],
            },
            scopeLogs: [
              {
                logRecords: [
                  {
                    timeUnixNano: String(Date.now() * 1_000_000),
                    body: { stringValue: 'claude_code.api_request' },
                    attributes: [
                      { key: 'event.name', value: { stringValue: 'claude_code.api_request' } },
                      { key: 'request_id', value: { stringValue: 'req_otel_1' } },
                      { key: 'model', value: { stringValue: 'claude-sonnet-4-6' } },
                      { key: 'input_tokens', value: { intValue: '800' } },
                      { key: 'cache_read_tokens', value: { intValue: '3200' } },
                      { key: 'cache_creation_tokens', value: { intValue: '200' } },
                      { key: 'output_tokens', value: { intValue: '160' } },
                      { key: 'duration_ms', value: { doubleValue: 2000 } },
                      { key: 'cost_usd', value: { doubleValue: 0.015 } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      });

      const daemonPort = daemon.port;
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: daemonPort,
            path: '/v1/logs',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(payload),
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end(payload);
      });

      assert.equal(status, 200);
      // Wait briefly for async parse after 200 response
      await new Promise((r) => setTimeout(r, 30));

      const rows = storage.getRequests({});
      assert.equal(rows.length, 1);
      assert.equal(rows[0].request_id, 'req_otel_1');
      assert.equal(rows[0].session_id, 'sess_otel_42');
      assert.equal(rows[0].precision_tier, 'otel');
      assert.equal(rows[0].cost_usd, 0.015);
      assert.ok(Math.abs((rows[0].output_tps ?? 0) - 80) < 0.01);
    } finally {
      try {
        if (daemon) {
          const closePromise = daemon.close();
          daemon.server.closeAllConnections?.();
          await closePromise;
        }
      } finally {
        if (storage) {
          storage.close();
        }
      }
    }
  });
});
