import http from 'node:http';
import { isSelfLoopUrl } from '../core/config.js';
import { getLatestSnapshotPath, readJsonSafe } from '../core/paths.js';
import { UsageStorage } from '../core/storage.js';
import type { KusageConfig, LiveSnapshot, NormalizedUsageEvent } from '../core/types.js';
import { handleOtlpRequest } from './otlp-receiver.js';
import { handleProxyRequest } from './sse-proxy.js';

export interface DaemonServerHandle {
  server: http.Server;
  port: number;
  close: () => Promise<void>;
  getStats: () => { requestsProcessed: number; startedAtMs: number };
}

export interface CreateDaemonServerOptions {
  config: KusageConfig;
  storage: UsageStorage;
  onShutdownRequested?: () => void;
}

export async function startDaemonServer(
  options: CreateDaemonServerOptions,
): Promise<DaemonServerHandle> {
  const { config, storage } = options;

  if (
    config.enableProxy &&
    config.upstreamBaseUrl &&
    isSelfLoopUrl(config.upstreamBaseUrl, config.port)
  ) {
    throw new Error(
      `Refusing to start proxy: upstreamBaseUrl (${config.upstreamBaseUrl}) points to kusage itself on port ${config.port}`,
    );
  }

  const startedAtMs = Date.now();
  let requestsProcessed = 0;

  const recordUsage = (event: NormalizedUsageEvent): void => {
    try {
      const { record } = storage.upsertRequest(event);
      storage.writeLiveSnapshots(record);
      requestsProcessed += 1;
    } catch {
      // Never crash daemon on storage write errors
    }
  };

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0] ?? '/';
    const method = (req.method || 'GET').toUpperCase();

    if (urlPath === '/__kusage/health' && method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          pid: process.pid,
          port: actualPort,
          upstreamBaseUrl: config.enableProxy ? config.upstreamBaseUrl : null,
          enableProxy: config.enableProxy,
          enableOtel: config.enableOtel,
          startedAtMs,
          requestsProcessed,
        }),
      );
      return;
    }

    if (urlPath === '/__kusage/live' && method === 'GET') {
      const snap = readJsonSafe<LiveSnapshot>(getLatestSnapshotPath());
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(snap ?? {}));
      return;
    }

    if (urlPath === '/__kusage/shutdown' && method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      setImmediate(() => {
        if (options.onShutdownRequested) {
          options.onShutdownRequested();
        } else {
          server.close();
        }
      });
      return;
    }

    if (
      config.enableOtel &&
      method === 'POST' &&
      (urlPath === '/v1/logs' || urlPath === '/v1/metrics' || urlPath === '/v1/traces')
    ) {
      handleOtlpRequest(req, res, {
        otlpForwardEndpoint: config.otlpForwardEndpoint,
        onUsageEvent: recordUsage,
      });
      return;
    }

    if (config.enableProxy && config.upstreamBaseUrl) {
      handleProxyRequest(req, res, {
        upstreamBaseUrl: config.upstreamBaseUrl,
        onUsageEvent: recordUsage,
      });
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found (kusage proxy upstream not configured)' }));
  });

  let actualPort = config.port;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        actualPort = addr.port;
      }
      resolve();
    });
  });

  return {
    server,
    port: actualPort,
    getStats: () => ({ requestsProcessed, startedAtMs }),
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
