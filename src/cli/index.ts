import fs from 'node:fs';
import { parseArgs } from 'node:util';
import {
  getDefaultClaudeSettingsPath,
  runSetup,
  runUninstall,
} from '../adapters/claude-cli/setup.js';
import { loadConfig } from '../core/config.js';
import {
  getConfigPath,
  getDbPath,
  getLatestSnapshotPath,
  readJsonSafe,
} from '../core/paths.js';
import { suppressSqliteWarning, UsageStorage } from '../core/storage.js';
import type { LiveSnapshot, QueryFilter } from '../core/types.js';
import {
  checkDaemonHealth,
  ensureDaemonRunning,
  removePidFile,
  stopDaemon,
  writePidFile,
} from '../daemon/lifecycle.js';
import { startDaemonServer } from '../daemon/server.js';
import {
  renderBreakdownTable,
  renderRecentTable,
  renderSummaryReport,
} from './formatter.js';

suppressSqliteWarning();

const VERSION = '0.1.0';

function printHelp(): void {
  const help = `
kusage v${VERSION} — Token usage & input/output speed telemetry for Claude Code CLI

Usage:
  kusage setup [options]        Configure Claude Code settings.json & start daemon
    --upstream <url>            Upstream ANTHROPIC_BASE_URL (for exact TTFT & tok/s)
    --port <port>               Local daemon port (default: 43180)
    --no-proxy                  Disable SSE reverse proxy (OTEL/statusLine only)
    --no-otel                   Disable OTLP receiver configuration
    --dry-run                   Preview changes without writing settings.json

  kusage uninstall              Stop daemon and restore ~/.claude/settings.json

  kusage stats [options]        Show token usage & input/output speed tables
    --today | --week | --month | --all   Time range (default: --today)
    --session <id>              Filter by session ID
    --model <name>              Filter by model substring
    --by-model                  Breakdown by model (default)
    --by-day                    Breakdown by calendar day
    --by-session                Breakdown by session
    --recent [N]                Show N most recent API requests (default: 15)
    --json                      Output machine-readable JSON

  kusage daemon <cmd>           Manage background daemon
    start | stop | restart | status | ensure [--quiet] | run

  kusage doctor                 Diagnose daemon, proxy, OTEL, statusLine & DB
`.trimStart();
  process.stdout.write(help);
}

function buildTimeFilter(flags: {
  today?: boolean;
  week?: boolean;
  month?: boolean;
  all?: boolean;
  session?: string;
  model?: string;
}): { filter: QueryFilter; label: string } {
  const filter: QueryFilter = {};
  let label = 'Today';

  if (flags.all) {
    label = 'All Time';
  } else if (flags.month) {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    d.setHours(0, 0, 0, 0);
    filter.sinceMs = d.getTime();
    label = 'Last 30 Days';
  } else if (flags.week) {
    const d = new Date();
    d.setDate(d.getDate() - 7);
    d.setHours(0, 0, 0, 0);
    filter.sinceMs = d.getTime();
    label = 'Last 7 Days';
  } else {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    filter.sinceMs = d.getTime();
    label = 'Today';
  }

  if (flags.session) filter.sessionId = flags.session;
  if (flags.model) filter.model = flags.model;

  return { filter, label };
}

async function cmdSetup(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      upstream: { type: 'string' },
      port: { type: 'string' },
      'no-proxy': { type: 'boolean', default: false },
      'no-otel': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      'settings-path': { type: 'string' },
    },
    strict: false,
  });

  const port = values.port ? Number(values.port) : undefined;
  const result = runSetup({
    upstream: typeof values.upstream === 'string' ? values.upstream : undefined,
    port: port && Number.isInteger(port) ? port : undefined,
    enableProxy: !values['no-proxy'],
    enableOtel: !values['no-otel'],
    dryRun: Boolean(values['dry-run']),
    settingsPath:
      typeof values['settings-path'] === 'string' ? values['settings-path'] : undefined,
  });

  if (result.dryRun) {
    process.stdout.write('[dry-run] Planned config:\n');
    process.stdout.write(`${JSON.stringify(result.config, null, 2)}\n`);
    process.stdout.write('[dry-run] Planned settings.json:\n');
    process.stdout.write(`${JSON.stringify(result.settings, null, 2)}\n`);
    return;
  }

  process.stdout.write(`Updated ${result.settingsPath}\n`);
  if (result.backupPath) {
    process.stdout.write(`Backup saved to ${result.backupPath}\n`);
  }
  process.stdout.write(
    `Proxy: ${result.config.enableProxy ? `http://127.0.0.1:${result.config.port} -> ${result.config.upstreamBaseUrl}` : 'disabled'}\n`,
  );
  process.stdout.write(
    `OTEL:  ${result.config.enableOtel ? `http://127.0.0.1:${result.config.port}/v1/logs` : 'disabled'}\n`,
  );

  for (const w of result.warnings) {
    process.stdout.write(`Warning: ${w}\n`);
  }

  // Start or restart daemon so new upstream takes effect
  await stopDaemon(result.config.port);
  const ensured = await ensureDaemonRunning({ port: result.config.port });
  if (ensured.health) {
    process.stdout.write(
      `Daemon running on 127.0.0.1:${ensured.health.port} (pid ${ensured.health.pid})\n`,
    );
  } else {
    process.stdout.write('Warning: daemon did not respond in time; run `kusage doctor`\n');
  }
}

async function cmdUninstall(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: { 'settings-path': { type: 'string' } },
    strict: false,
  });
  await stopDaemon();
  const res = runUninstall({
    settingsPath:
      typeof values['settings-path'] === 'string' ? values['settings-path'] : undefined,
  });
  if (res.restored) {
    process.stdout.write(`Restored ${res.settingsPath}\n`);
    if (res.backupPath) process.stdout.write(`Pre-uninstall backup: ${res.backupPath}\n`);
  } else {
    process.stdout.write(`Settings file not found at ${res.settingsPath}\n`);
  }
}

async function cmdDaemon(args: string[]): Promise<void> {
  const sub = args[0] || 'status';
  const rest = args.slice(1);
  const { values } = parseArgs({
    args: rest,
    options: { quiet: { type: 'boolean', default: false } },
    strict: false,
  });
  const quiet = Boolean(values.quiet);
  const config = loadConfig();

  if (sub === 'run') {
    const storage = new UsageStorage();
    let handle: Awaited<ReturnType<typeof startDaemonServer>> | null = null;
    const shutdown = async () => {
      if (handle) await handle.close();
      storage.close();
      removePidFile();
      process.exit(0);
    };

    handle = await startDaemonServer({
      config,
      storage,
      onShutdownRequested: () => {
        void shutdown();
      },
    });
    writePidFile(process.pid);
    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
    return;
  }

  if (sub === 'start' || sub === 'ensure') {
    const res = await ensureDaemonRunning({ port: config.port });
    if (!quiet) {
      if (res.health) {
        process.stdout.write(
          `${res.started ? 'Started' : 'Already running'} kusage daemon on 127.0.0.1:${res.health.port} (pid ${res.health.pid})\n`,
        );
      } else {
        process.stderr.write('Failed to start kusage daemon\n');
        process.exitCode = 1;
      }
    }
    return;
  }

  if (sub === 'stop') {
    const stopped = await stopDaemon(config.port);
    if (!quiet) {
      process.stdout.write(stopped ? 'Daemon stopped\n' : 'Daemon was not running\n');
    }
    return;
  }

  if (sub === 'restart') {
    await stopDaemon(config.port);
    const res = await ensureDaemonRunning({ port: config.port });
    if (!quiet) {
      if (res.health) {
        process.stdout.write(
          `Restarted kusage daemon on 127.0.0.1:${res.health.port} (pid ${res.health.pid})\n`,
        );
      } else {
        process.stderr.write('Failed to restart kusage daemon\n');
        process.exitCode = 1;
      }
    }
    return;
  }

  if (sub === 'status') {
    const health = await checkDaemonHealth(config.port);
    if (health) {
      process.stdout.write(
        `Running | pid=${health.pid} | port=${health.port} | proxy=${health.upstreamBaseUrl ?? 'off'} | processed=${health.requestsProcessed}\n`,
      );
    } else {
      process.stdout.write(`Stopped (configured port ${config.port})\n`);
    }
    return;
  }

  process.stderr.write(`Unknown daemon subcommand: ${sub}\n`);
  process.exitCode = 1;
}

function cmdStats(args: string[]): void {
  const { values } = parseArgs({
    args,
    options: {
      today: { type: 'boolean', default: false },
      week: { type: 'boolean', default: false },
      month: { type: 'boolean', default: false },
      all: { type: 'boolean', default: false },
      session: { type: 'string' },
      model: { type: 'string' },
      'by-model': { type: 'boolean', default: false },
      'by-day': { type: 'boolean', default: false },
      'by-session': { type: 'boolean', default: false },
      recent: { type: 'boolean', default: false },
      limit: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    strict: false,
  });

  const { filter, label } = buildTimeFilter({
    today: Boolean(values.today),
    week: Boolean(values.week),
    month: Boolean(values.month),
    all: Boolean(values.all),
    session: typeof values.session === 'string' ? values.session : undefined,
    model: typeof values.model === 'string' ? values.model : undefined,
  });

  const storage = new UsageStorage();
  try {
    const summary = storage.getSummary(filter);

    if (values.json) {
      const payload: Record<string, unknown> = { range: label, summary };
      if (values['by-day']) payload.byDay = storage.getBreakdownByDay(filter);
      else if (values['by-session']) payload.bySession = storage.getBreakdownBySession(filter);
      else if (values.recent) {
        const lim = values.limit ? Number(values.limit) : 15;
        payload.recent = storage.getRecentRequests(filter, Number.isFinite(lim) ? lim : 15);
      } else {
        payload.byModel = storage.getBreakdownByModel(filter);
      }
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      return;
    }

    const parts: string[] = [renderSummaryReport(`kusage Stats — ${label}`, summary)];

    if (values['by-day']) {
      parts.push('\nBy Day:');
      parts.push(renderBreakdownTable('Date', storage.getBreakdownByDay(filter)));
    } else if (values['by-session']) {
      parts.push('\nBy Session:');
      parts.push(renderBreakdownTable('Session', storage.getBreakdownBySession(filter)));
    } else if (values.recent) {
      const lim = values.limit ? Number(values.limit) : 15;
      parts.push(`\nRecent Requests (limit ${Number.isFinite(lim) ? lim : 15}):`);
      parts.push(renderRecentTable(storage.getRecentRequests(filter, Number.isFinite(lim) ? lim : 15)));
    } else {
      parts.push('\nBy Model:');
      parts.push(renderBreakdownTable('Model', storage.getBreakdownByModel(filter)));
    }

    process.stdout.write(`${parts.join('\n')}\n`);
  } finally {
    storage.close();
  }
}

async function cmdDoctor(): Promise<void> {
  const config = loadConfig();
  const health = await checkDaemonHealth(config.port);
  const settingsPath = getDefaultClaudeSettingsPath();
  const settings = readJsonSafe<{
    statusLine?: { command?: string };
    env?: Record<string, string>;
  }>(settingsPath);
  const snap = readJsonSafe<LiveSnapshot>(getLatestSnapshotPath());

  const lines: string[] = [
    `kusage doctor (v${VERSION})`,
    `  Node.js:      ${process.version}`,
    `  Config:       ${getConfigPath()} (${fs.existsSync(getConfigPath()) ? 'exists' : 'not initialized'})`,
    `  Database:     ${getDbPath()} (${fs.existsSync(getDbPath()) ? 'exists' : 'will create on first use'})`,
    `  Daemon:       ${health ? `RUNNING (pid=${health.pid}, port=${health.port}, processed=${health.requestsProcessed})` : `STOPPED (port=${config.port})`}`,
    `  Proxy Mode:   ${config.enableProxy && config.upstreamBaseUrl ? `ENABLED -> ${config.upstreamBaseUrl}` : 'DISABLED (run kusage setup --upstream <url>)'}`,
    `  OTEL Mode:    ${config.enableOtel ? `ENABLED (127.0.0.1:${config.port}/v1/logs)` : 'DISABLED'}`,
    `  settings.json:${fs.existsSync(settingsPath) ? ` ${settingsPath}` : ' not found'}`,
    `    statusLine: ${settings?.statusLine?.command ?? '(not set)'}`,
    `    ANTHROPIC_BASE_URL (settings): ${settings?.env?.ANTHROPIC_BASE_URL ?? '(not set)'}`,
    `    ANTHROPIC_BASE_URL (shell):    ${process.env.ANTHROPIC_BASE_URL ?? '(not set)'}`,
    `  Live Snapshot:${snap ? ` updated ${new Date(snap.updatedAtMs).toISOString()} (${snap.model}, ${snap.precisionTier})` : ' none yet'}`,
  ];

  // Verify DB readability
  try {
    const storage = new UsageStorage();
    const summary = storage.getSummary({});
    storage.close();
    lines.push(`  DB Records:   ${summary.requests} total requests`);
  } catch (err) {
    lines.push(`  DB Error:     ${err instanceof Error ? err.message : String(err)}`);
  }

  process.stdout.write(`${lines.join('\n')}\n`);
}

async function cmdHook(args: string[]): Promise<void> {
  const hookName = args[0] || '';
  if (hookName === 'stop') {
    // Lightweight non-blocking hook: ensure daemon health silently if configured
    const config = loadConfig();
    if (config.enableProxy || config.enableOtel) {
      await checkDaemonHealth(config.port, 150);
    }
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const rest = argv.slice(1);

  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    printHelp();
    return;
  }
  if (cmd === '-v' || cmd === '--version') {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  switch (cmd) {
    case 'setup':
      await cmdSetup(rest);
      break;
    case 'uninstall':
      await cmdUninstall(rest);
      break;
    case 'daemon':
      await cmdDaemon(rest);
      break;
    case 'stats':
      cmdStats(rest);
      break;
    case 'doctor':
      await cmdDoctor();
      break;
    case 'hook':
      await cmdHook(rest);
      break;
    default:
      process.stderr.write(`Unknown command: ${cmd}\nRun \`kusage --help\` for usage.\n`);
      process.exitCode = 1;
  }
}

main().catch((err) => {
  process.stderr.write(`kusage error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
