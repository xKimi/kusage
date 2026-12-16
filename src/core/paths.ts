import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function getKusageHome(): string {
  return process.env.KUSAGE_HOME || path.join(os.homedir(), '.kusage');
}

export function getConfigPath(): string {
  return path.join(getKusageHome(), 'config.json');
}

export function getPricingPath(): string {
  return path.join(getKusageHome(), 'pricing.json');
}

export function getDbPath(): string {
  return path.join(getKusageHome(), 'kusage.db');
}

export function getPidPath(): string {
  return path.join(getKusageHome(), 'daemon.pid');
}

export function getDaemonLogPath(): string {
  return path.join(getKusageHome(), 'daemon.log');
}

export function getBackupsDir(): string {
  return path.join(getKusageHome(), 'backups');
}

export function getLiveDir(): string {
  return path.join(getKusageHome(), 'live');
}

export function getLiveSessionsDir(): string {
  return path.join(getLiveDir(), 'sessions');
}

export function getLatestSnapshotPath(): string {
  return path.join(getLiveDir(), 'latest.json');
}

export function getActiveSessionPath(): string {
  return path.join(getLiveDir(), 'active-session.json');
}

export function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128);
  return cleaned || 'default';
}

export function getSessionSnapshotPath(sessionId: string): string {
  return path.join(getLiveSessionsDir(), `${sanitizeId(sessionId)}.json`);
}

export function getStatusLineStatePath(sessionId: string): string {
  return path.join(getLiveDir(), `sl-state-${sanitizeId(sessionId)}.json`);
}

export function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
