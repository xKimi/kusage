import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../core/config.js';
import {
  getActiveSessionPath,
  getLatestSnapshotPath,
  getSessionSnapshotPath,
  getStatusLineStatePath,
  readJsonSafe,
  writeJsonAtomic,
} from '../../core/paths.js';
import type { LiveSnapshot } from '../../core/types.js';

export interface ClaudeStatusLineInput {
  session_id?: string;
  cwd?: string;
  workspace?: { current_dir?: string; project_dir?: string };
  model?: { id?: string; display_name?: string };
  context_window?: {
    total_input_tokens?: number;
    total_output_tokens?: number;
    context_window_size?: number;
    used_percentage?: number;
    current_usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };
  cost?: {
    total_cost_usd?: number;
    total_duration_ms?: number;
    total_api_duration_ms?: number;
  };
}

interface StatusLineDeltaState {
  totalInput: number;
  totalOutput: number;
  totalApiDurationMs: number;
  lastInputTps: number | null;
  lastOutputTps: number | null;
  updatedAtMs: number;
}

const LATEST_SNAPSHOT_MAX_AGE_MS = 5 * 60 * 1000;

function formatCompactNum(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatTps(tps: number | null): string {
  if (tps === null || !Number.isFinite(tps) || tps <= 0) return '--';
  if (tps >= 1000) return `${(tps / 1000).toFixed(1)}k/s`;
  return `${tps.toFixed(1)}/s`;
}

function formatTtft(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return '';
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function formatCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function shortModelName(input: ClaudeStatusLineInput, snap: LiveSnapshot | null): string {
  const display = input.model?.display_name?.trim();
  if (display) return display;
  const raw = input.model?.id || snap?.model || 'Claude';
  const cleaned = raw.includes('/') ? raw.split('/').pop() || raw : raw;
  return cleaned.replace(/-\d{8}$/, '');
}

function ansi(code: string, text: string, useColor: boolean): string {
  return useColor ? `\x1b[${code}m${text}\x1b[0m` : text;
}

export function formatCwd(
  cwd: string,
  projectDir?: string | null,
  homeDir: string = os.homedir(),
): string {
  const normalized = path.resolve(cwd);
  const home = homeDir ? path.resolve(homeDir) : '';

  if (home && normalized === home) return '~';
  if (normalized === path.parse(normalized).root) return normalized;

  if (projectDir) {
    const normalizedProj = path.resolve(projectDir);
    const rel = path.relative(normalizedProj, normalized);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const projName =
        normalizedProj === home ? '~' : path.basename(normalizedProj) || normalizedProj;
      const segs = rel.split(path.sep).filter(Boolean);
      if (segs.length <= 2) {
        return `${projName}/${segs.join('/')}`;
      }
      return `${projName}/…/${segs[segs.length - 1]}`;
    }
  }

  return path.basename(normalized) || normalized;
}

export function getGitBranch(cwd: string): string | null {
  try {
    let dir = path.resolve(cwd);
    let gitDir: string | null = null;

    for (let i = 0; i < 64; i++) {
      const dotGit = path.join(dir, '.git');
      if (fs.existsSync(dotGit)) {
        const stat = fs.statSync(dotGit);
        if (stat.isDirectory()) {
          gitDir = dotGit;
        } else if (stat.isFile()) {
          const content = fs.readFileSync(dotGit, 'utf8');
          const match = content.match(/^gitdir:\s*(.+)$/m);
          if (!match) return null;
          gitDir = path.resolve(dir, match[1].trim());
        }
        break;
      }

      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }

    if (!gitDir) return null;

    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    if (!head) return null;

    if (head === 'ref: refs/heads/.invalid') {
      try {
        const branch = execFileSync('git', ['symbolic-ref', '--short', 'HEAD'], {
          cwd,
          encoding: 'utf8',
          timeout: 150,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (branch) return branch;
      } catch {
        // Fallback to short commit hash for detached HEAD in reftable repos
      }
      try {
        const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
          cwd,
          encoding: 'utf8',
          timeout: 150,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        return sha ? `@${sha}` : null;
      } catch {
        return null;
      }
    }

    if (head.startsWith('ref: refs/heads/')) return head.slice('ref: refs/heads/'.length);
    if (head.startsWith('ref: refs/tags/')) return head.slice('ref: refs/tags/'.length);
    if (head.startsWith('ref: ')) return head.slice('ref: '.length);
    if (/^[0-9a-f]{7,64}$/i.test(head)) return `@${head.slice(0, 7)}`;

    return null;
  } catch {
    return null;
  }
}

function formatBranch(branch: string, maxLen = 32): string {
  if (branch.length <= maxLen) return branch;
  return `${branch.slice(0, maxLen - 1)}…`;
}

function updateDeltaFallback(
  sessionId: string,
  totalInput: number,
  totalOutput: number,
  totalApiDurationMs: number,
): { inputTps: number | null; outputTps: number | null } {
  const statePath = getStatusLineStatePath(sessionId);
  const prev = readJsonSafe<StatusLineDeltaState>(statePath);

  let inputTps = prev?.lastInputTps ?? null;
  let outputTps = prev?.lastOutputTps ?? null;

  if (prev) {
    const dInput = totalInput - prev.totalInput;
    const dOutput = totalOutput - prev.totalOutput;
    const dApiMs = totalApiDurationMs - prev.totalApiDurationMs;
    if (dApiMs >= 50) {
      if (dInput > 0) inputTps = dInput / (dApiMs / 1000);
      if (dOutput >= 5) outputTps = dOutput / (dApiMs / 1000);
    }
  } else if (totalApiDurationMs >= 50) {
    if (totalInput > 0) inputTps = totalInput / (totalApiDurationMs / 1000);
    if (totalOutput >= 5) outputTps = totalOutput / (totalApiDurationMs / 1000);
  }

  try {
    writeJsonAtomic(statePath, {
      totalInput,
      totalOutput,
      totalApiDurationMs,
      lastInputTps: inputTps,
      lastOutputTps: outputTps,
      updatedAtMs: Date.now(),
    } satisfies StatusLineDeltaState);
  } catch {
    // Never fail statusLine on state write errors
  }

  return { inputTps, outputTps };
}

export function renderStatusLine(
  input: ClaudeStatusLineInput,
  options?: { useColor?: boolean; nowMs?: number; gitBranch?: string | null; homeDir?: string },
): string {
  const useColor = options?.useColor ?? !process.env.NO_COLOR;
  const nowMs = options?.nowMs ?? Date.now();
  const sessionId = input.session_id?.trim() || 'default';
  const cwd = input.cwd?.trim() || input.workspace?.current_dir?.trim() || null;
  const projectDir = input.workspace?.project_dir?.trim() || null;

  // Record active session hint for SSE proxy correlation
  if (sessionId !== 'default') {
    try {
      writeJsonAtomic(getActiveSessionPath(), {
        sessionId,
        cwd,
        updatedAtMs: nowMs,
      });
    } catch {
      // Ignore
    }
  }

  // Load hot snapshot (session-specific first, fallback to recent latest)
  let snap = readJsonSafe<LiveSnapshot>(getSessionSnapshotPath(sessionId));
  if (!snap) {
    const latest = readJsonSafe<LiveSnapshot>(getLatestSnapshotPath());
    if (latest && nowMs - latest.updatedAtMs <= LATEST_SNAPSHOT_MAX_AGE_MS) {
      snap = latest;
    }
  }

  const model = shortModelName(input, snap);

  // Context window percentage
  const ctxPct =
    typeof input.context_window?.used_percentage === 'number' &&
    Number.isFinite(input.context_window.used_percentage)
      ? Math.round(input.context_window.used_percentage)
      : null;

  // Token totals & cache hit rate
  const stdinInput = input.context_window?.total_input_tokens ?? 0;
  const stdinOutput = input.context_window?.total_output_tokens ?? 0;
  const stdinApiMs = input.cost?.total_api_duration_ms ?? 0;

  let totalIn = stdinInput;
  let totalOut = stdinOutput;
  let cacheHitPct: number | null = null;

  if (snap && snap.sessionTotals.requests > 0) {
    const snapIn =
      snap.sessionTotals.inputTokens +
      snap.sessionTotals.cacheCreationTokens +
      snap.sessionTotals.cacheReadTokens;
    if (snapIn > totalIn) totalIn = snapIn;
    if (snap.sessionTotals.outputTokens > totalOut) totalOut = snap.sessionTotals.outputTokens;
    if (snapIn > 0) {
      cacheHitPct = Math.round((snap.sessionTotals.cacheReadTokens / snapIn) * 100);
    }
  } else if (input.context_window?.current_usage) {
    const cu = input.context_window.current_usage;
    const cuIn =
      (cu.input_tokens ?? 0) +
      (cu.cache_creation_input_tokens ?? 0) +
      (cu.cache_read_input_tokens ?? 0);
    if (cuIn > 0 && typeof cu.cache_read_input_tokens === 'number') {
      cacheHitPct = Math.round((cu.cache_read_input_tokens / cuIn) * 100);
    }
  }

  // Speed & TTFT
  let isExact = false;
  let inputTps: number | null = null;
  let outputTps: number | null = null;
  let ttftMs: number | null = null;

  if (snap) {
    isExact = snap.precisionTier === 'proxy';
    inputTps = snap.lastRequest.inputTps ?? snap.sessionTotals.avgInputTps;
    outputTps = snap.lastRequest.outputTps ?? snap.sessionTotals.avgOutputTps;
    ttftMs = snap.lastRequest.ttftMs ?? snap.sessionTotals.avgTtftMs;
  }

  if (inputTps === null && outputTps === null && stdinApiMs > 0) {
    const delta = updateDeltaFallback(sessionId, stdinInput, stdinOutput, stdinApiMs);
    inputTps = delta.inputTps;
    outputTps = delta.outputTps;
    isExact = false;
  }

  const costUsd =
    typeof input.cost?.total_cost_usd === 'number' && input.cost.total_cost_usd > 0
      ? input.cost.total_cost_usd
      : snap?.sessionTotals.costUsd ?? 0;

  // Assemble concise single-line segments
  const sep = ansi('90', ' │ ', useColor);
  const parts: string[] = [];

  if (cwd) {
    const displayCwd = formatCwd(cwd, projectDir, options?.homeDir);
    const branch = options?.gitBranch !== undefined ? options.gitBranch : getGitBranch(cwd);
    const cwdPart = ansi('1;34', displayCwd, useColor);
    parts.push(branch ? `${cwdPart} ${ansi('32', `(${formatBranch(branch)})`, useColor)}` : cwdPart);
  }

  parts.push(ansi('1;36', model, useColor));

  if (ctxPct !== null) {
    const ctxColor = ctxPct >= 85 ? '31' : ctxPct >= 65 ? '33' : '32';
    parts.push(ansi(ctxColor, `Ctx ${ctxPct}%`, useColor));
  }

  const cacheTag = cacheHitPct !== null && cacheHitPct > 0 ? ` (${cacheHitPct}%⚡)` : '';
  parts.push(
    `In ${formatCompactNum(totalIn)}${cacheTag} Out ${formatCompactNum(totalOut)}`,
  );

  if (inputTps !== null || outputTps !== null) {
    const speedPrefix = isExact ? '' : 'E2E ';
    const speedStr = `${speedPrefix}↓${formatTps(inputTps)} ↑${formatTps(outputTps)}`;
    parts.push(ansi('35', speedStr, useColor));
  }

  if (ttftMs !== null) {
    parts.push(ansi('33', `TTFT ${formatTtft(ttftMs)}`, useColor));
  }

  if (costUsd > 0) {
    parts.push(ansi('32', formatCost(costUsd), useColor));
  }

  return parts.join(sep);
}

function readStdinWithTimeout(timeoutMs = 300): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    const chunks: Buffer[] = [];
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(done, timeoutMs);
    process.stdin.on('data', (c: Buffer) => chunks.push(c));
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}

function runChainedStatusLine(prevCommand: string, rawStdin: string): string {
  try {
    const out = execSync(prevCommand, {
      input: rawStdin,
      encoding: 'utf8',
      timeout: 300,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    return out.trim();
  } catch {
    return '';
  }
}

async function main(): Promise<void> {
  const rawStdin = await readStdinWithTimeout(300);
  let parsed: ClaudeStatusLineInput = {};
  if (rawStdin.trim()) {
    try {
      parsed = JSON.parse(rawStdin) as ClaudeStatusLineInput;
    } catch {
      parsed = {};
    }
  }

  if (!parsed.cwd && !parsed.workspace?.current_dir) {
    parsed.cwd = process.cwd();
  }

  const kusageLine = renderStatusLine(parsed);
  const config = loadConfig();

  if (config.previousStatusLine && !config.previousStatusLine.includes('kusage')) {
    const prevOut = runChainedStatusLine(config.previousStatusLine, rawStdin);
    if (prevOut) {
      process.stdout.write(`${prevOut} │ ${kusageLine}\n`);
      return;
    }
  }

  process.stdout.write(`${kusageLine}\n`);
}

const isDirectRun =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectRun) {
  main().catch(() => {
    process.stdout.write('kusage\n');
  });
}
