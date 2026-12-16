import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../core/config.js';
import { ensureDir, getDaemonLogPath, getPidPath } from '../core/paths.js';

export interface DaemonHealth {
  ok: boolean;
  pid: number;
  port: number;
  upstreamBaseUrl: string | null;
  enableProxy: boolean;
  enableOtel: boolean;
  startedAtMs: number;
  requestsProcessed: number;
}

export function checkDaemonHealth(port: number, timeoutMs = 300): Promise<DaemonHealth | null> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/__kusage/health',
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as DaemonHealth;
            resolve(parsed.ok ? parsed : null);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

function sendShutdownRequest(port: number, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/__kusage/shutdown',
        method: 'POST',
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function writePidFile(pid: number): void {
  const pidPath = getPidPath();
  ensureDir(path.dirname(pidPath));
  fs.writeFileSync(pidPath, String(pid), 'utf8');
}

export function removePidFile(): void {
  const pidPath = getPidPath();
  try {
    if (fs.existsSync(pidPath)) fs.unlinkSync(pidPath);
  } catch {
    // Ignore
  }
}

export function readPidFile(): number | null {
  try {
    const raw = fs.readFileSync(getPidPath(), 'utf8').trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export async function ensureDaemonRunning(options?: {
  port?: number;
  waitMs?: number;
}): Promise<{ started: boolean; health: DaemonHealth | null }> {
  const config = loadConfig();
  const port = options?.port ?? config.port;
  const existing = await checkDaemonHealth(port, 250);
  if (existing) {
    return { started: false, health: existing };
  }

  const logPath = getDaemonLogPath();
  ensureDir(path.dirname(logPath));
  const outFd = fs.openSync(logPath, 'a');

  const currentFile = fileURLToPath(import.meta.url);
  const cliEntry = path.resolve(path.dirname(currentFile), '../cli/index.js');

  const child = spawn(
    process.execPath,
    ['--no-warnings=ExperimentalWarning', cliEntry, 'daemon', 'run'],
    {
      detached: true,
      stdio: ['ignore', outFd, outFd],
      env: { ...process.env },
    },
  );
  child.unref();
  fs.closeSync(outFd);

  const deadline = Date.now() + (options?.waitMs ?? 2000);
  while (Date.now() < deadline) {
    await sleep(80);
    const health = await checkDaemonHealth(port, 200);
    if (health) {
      return { started: true, health };
    }
  }

  return { started: false, health: null };
}

export async function stopDaemon(port?: number): Promise<boolean> {
  const config = loadConfig();
  const targetPort = port ?? config.port;
  const health = await checkDaemonHealth(targetPort, 300);

  if (health) {
    await sendShutdownRequest(targetPort, 500);
    for (let i = 0; i < 15; i += 1) {
      await sleep(80);
      const stillUp = await checkDaemonHealth(targetPort, 150);
      if (!stillUp) {
        removePidFile();
        return true;
      }
    }
  }

  const pid = health?.pid ?? readPidFile();
  if (pid) {
    try {
      process.kill(pid, 'SIGTERM');
      await sleep(200);
    } catch {
      // Process already dead
    }
    removePidFile();
    return true;
  }

  return false;
}
