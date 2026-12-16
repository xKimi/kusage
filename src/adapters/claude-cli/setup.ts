import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PORT,
  isSelfLoopUrl,
  loadConfig,
  saveConfig,
} from '../../core/config.js';
import { ensureDir, getBackupsDir, writeJsonAtomic } from '../../core/paths.js';
import type { KusageConfig } from '../../core/types.js';

export interface ClaudeSettingsFile {
  statusLine?: {
    type?: string;
    command?: string;
    [key: string]: unknown;
  };
  env?: Record<string, string>;
  [key: string]: unknown;
}

export interface SetupOptions {
  settingsPath?: string;
  upstream?: string;
  port?: number;
  enableProxy?: boolean;
  enableOtel?: boolean;
  dryRun?: boolean;
  statusLineCommandOverride?: string;
}

export interface SetupResult {
  settingsPath: string;
  backupPath: string | null;
  config: KusageConfig;
  settings: ClaudeSettingsFile;
  warnings: string[];
  dryRun: boolean;
}

export function getDefaultClaudeSettingsPath(): string {
  return path.join(os.homedir(), '.claude', 'settings.json');
}

export function getDefaultStatusLineCommand(): string {
  const currentFile = fileURLToPath(import.meta.url);
  const statusLineScript = path.resolve(path.dirname(currentFile), 'statusline.js');
  return `node ${statusLineScript}`;
}

function readSettingsFile(settingsPath: string): ClaudeSettingsFile {
  if (!fs.existsSync(settingsPath)) return {};
  const raw = fs.readFileSync(settingsPath, 'utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as ClaudeSettingsFile;
}

function backupSettingsFile(settingsPath: string): string | null {
  if (!fs.existsSync(settingsPath)) return null;
  const backupsDir = getBackupsDir();
  ensureDir(backupsDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = path.join(backupsDir, `settings.${stamp}.json`);
  fs.copyFileSync(settingsPath, backupPath);
  return backupPath;
}

export function runSetup(options: SetupOptions = {}): SetupResult {
  const settingsPath = options.settingsPath ?? getDefaultClaudeSettingsPath();
  const existingConfig = loadConfig();
  const settings = readSettingsFile(settingsPath);
  const env: Record<string, string> = { ...(settings.env ?? {}) };
  const warnings: string[] = [];

  const port = options.port ?? existingConfig.port ?? DEFAULT_PORT;
  const enableProxy = options.enableProxy ?? true;
  const enableOtel = options.enableOtel ?? true;
  const localProxyUrl = `http://127.0.0.1:${port}`;

  // Resolve upstream base URL safely without falling into a self-loop
  const candidates = [
    options.upstream,
    existingConfig.upstreamBaseUrl,
    env.ANTHROPIC_BASE_URL,
    process.env.ANTHROPIC_BASE_URL,
  ];
  let upstreamBaseUrl: string | null = null;
  for (const c of candidates) {
    if (!c || !c.trim()) continue;
    const trimmed = c.trim().replace(/\/+$/, '');
    if (isSelfLoopUrl(trimmed, port)) continue;
    upstreamBaseUrl = trimmed;
    break;
  }

  if (options.upstream && isSelfLoopUrl(options.upstream, port)) {
    throw new Error(
      `Invalid --upstream URL (${options.upstream}): cannot point to kusage itself on port ${port}`,
    );
  }

  if (enableProxy && !upstreamBaseUrl) {
    warnings.push(
      'No upstream ANTHROPIC_BASE_URL detected. Proxy mode will remain inactive until you run: kusage setup --upstream <your-base-url>',
    );
  }

  // Preserve original statusLine if not already kusage
  let previousStatusLine = existingConfig.previousStatusLine;
  const currentStatusCmd = settings.statusLine?.command;
  if (
    currentStatusCmd &&
    !currentStatusCmd.includes('kusage') &&
    !currentStatusCmd.includes('statusline.js')
  ) {
    previousStatusLine = currentStatusCmd;
  }

  // Preserve original ANTHROPIC_BASE_URL for clean uninstall
  let previousAnthropicBaseUrl = existingConfig.previousAnthropicBaseUrl;
  if (env.ANTHROPIC_BASE_URL && !isSelfLoopUrl(env.ANTHROPIC_BASE_URL, port)) {
    previousAnthropicBaseUrl = env.ANTHROPIC_BASE_URL;
  }

  // Preserve existing OTEL endpoint for Tee forwarding
  let otlpForwardEndpoint = existingConfig.otlpForwardEndpoint;
  if (
    env.OTEL_EXPORTER_OTLP_ENDPOINT &&
    !isSelfLoopUrl(env.OTEL_EXPORTER_OTLP_ENDPOINT, port)
  ) {
    otlpForwardEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  }

  const nextConfig: KusageConfig = {
    port,
    upstreamBaseUrl,
    enableProxy: enableProxy && Boolean(upstreamBaseUrl),
    enableOtel,
    otlpForwardEndpoint,
    previousStatusLine,
    previousAnthropicBaseUrl,
  };

  const statusLineCmd = options.statusLineCommandOverride ?? getDefaultStatusLineCommand();
  const nextSettings: ClaudeSettingsFile = {
    ...settings,
    statusLine: {
      type: 'command',
      command: statusLineCmd,
    },
    env: { ...env },
  };

  if (nextConfig.enableProxy && nextConfig.upstreamBaseUrl) {
    nextSettings.env!.ANTHROPIC_BASE_URL = localProxyUrl;
  }

  if (enableOtel) {
    nextSettings.env!.CLAUDE_CODE_ENABLE_TELEMETRY = '1';
    nextSettings.env!.OTEL_LOGS_EXPORTER = 'otlp';
    nextSettings.env!.OTEL_EXPORTER_OTLP_PROTOCOL = 'http/json';
    nextSettings.env!.OTEL_EXPORTER_OTLP_ENDPOINT = localProxyUrl;
  }

  let backupPath: string | null = null;
  if (!options.dryRun) {
    backupPath = backupSettingsFile(settingsPath);
    ensureDir(path.dirname(settingsPath));
    writeJsonAtomic(settingsPath, nextSettings);
    saveConfig(nextConfig);
  }

  return {
    settingsPath,
    backupPath,
    config: nextConfig,
    settings: nextSettings,
    warnings,
    dryRun: Boolean(options.dryRun),
  };
}

export interface UninstallResult {
  settingsPath: string;
  backupPath: string | null;
  restored: boolean;
}

export function runUninstall(options?: { settingsPath?: string }): UninstallResult {
  const settingsPath = options?.settingsPath ?? getDefaultClaudeSettingsPath();
  const config = loadConfig();

  if (!fs.existsSync(settingsPath)) {
    return { settingsPath, backupPath: null, restored: false };
  }

  const backupPath = backupSettingsFile(settingsPath);
  const settings = readSettingsFile(settingsPath);
  const env: Record<string, string> = { ...(settings.env ?? {}) };

  // Restore or remove ANTHROPIC_BASE_URL if it points to kusage
  if (env.ANTHROPIC_BASE_URL && isSelfLoopUrl(env.ANTHROPIC_BASE_URL, config.port)) {
    if (config.previousAnthropicBaseUrl) {
      env.ANTHROPIC_BASE_URL = config.previousAnthropicBaseUrl;
    } else {
      delete env.ANTHROPIC_BASE_URL;
    }
  }

  // Restore or remove OTEL endpoint if it points to kusage
  if (
    env.OTEL_EXPORTER_OTLP_ENDPOINT &&
    isSelfLoopUrl(env.OTEL_EXPORTER_OTLP_ENDPOINT, config.port)
  ) {
    if (config.otlpForwardEndpoint) {
      env.OTEL_EXPORTER_OTLP_ENDPOINT = config.otlpForwardEndpoint;
    } else {
      delete env.OTEL_EXPORTER_OTLP_ENDPOINT;
      delete env.OTEL_EXPORTER_OTLP_PROTOCOL;
      delete env.OTEL_LOGS_EXPORTER;
      delete env.CLAUDE_CODE_ENABLE_TELEMETRY;
    }
  }

  // Restore or remove statusLine if it points to kusage
  if (settings.statusLine?.command && settings.statusLine.command.includes('statusline.js')) {
    if (config.previousStatusLine) {
      settings.statusLine = { type: 'command', command: config.previousStatusLine };
    } else {
      delete settings.statusLine;
    }
  }

  if (Object.keys(env).length > 0) {
    settings.env = env;
  } else {
    delete settings.env;
  }

  writeJsonAtomic(settingsPath, settings);
  return { settingsPath, backupPath, restored: true };
}
