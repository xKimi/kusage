import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { formatCwd, getGitBranch, renderStatusLine } from '../src/adapters/claude-cli/statusline.js';
import { getSessionSnapshotPath, writeJsonAtomic } from '../src/core/paths.js';
import type { LiveSnapshot } from '../src/core/types.js';

describe('statusline', () => {
  let tmpDir: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kusage-sl-'));
    prevHome = process.env.KUSAGE_HOME;
    process.env.KUSAGE_HOME = tmpDir;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.KUSAGE_HOME;
    else process.env.KUSAGE_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('renders exact proxy live snapshot with TTFT and cache hit %', () => {
    const snap: LiveSnapshot = {
      updatedAtMs: Date.now(),
      sessionId: 'sess_sl_1',
      model: 'kimi-k2.5',
      precisionTier: 'proxy',
      lastRequest: {
        requestId: 'req_1',
        inputTokens: 500,
        cacheCreationTokens: 0,
        cacheReadTokens: 4500,
        outputTokens: 200,
        ttftMs: 820,
        durationMs: 3820,
        decodeMs: 3000,
        inputTps: 6097.5,
        prefillTps: 609.7,
        outputTps: 66.7,
        costUsd: 0.012,
      },
      sessionTotals: {
        requests: 3,
        inputTokens: 1500,
        cacheCreationTokens: 500,
        cacheReadTokens: 16000,
        outputTokens: 1200,
        costUsd: 0.14,
        avgInputTps: 5000,
        avgOutputTps: 65,
        avgTtftMs: 800,
      },
      todayTotals: { requests: 10, totalTokens: 50000, costUsd: 0.5 },
    };

    writeJsonAtomic(getSessionSnapshotPath('sess_sl_1'), snap);

    const out = renderStatusLine(
      {
        session_id: 'sess_sl_1',
        model: { display_name: 'Kimi K2.5' },
        context_window: { used_percentage: 34, total_input_tokens: 18000, total_output_tokens: 1200 },
        cost: { total_cost_usd: 0.14, total_api_duration_ms: 9000 },
      },
      { useColor: false },
    );

    assert.ok(out.includes('Kimi K2.5'));
    assert.ok(out.includes('Ctx 34%'));
    assert.ok(out.includes('89%⚡'));
    assert.ok(out.includes('↓6.1k/s ↑66.7/s'));
    assert.ok(out.includes('TTFT 820ms'));
    assert.ok(out.includes('$0.14'));
    assert.equal(out.includes('E2E'), false);
  });

  it('falls back to stdin delta E2E speed when no daemon snapshot exists', () => {
    const out1 = renderStatusLine(
      {
        session_id: 'sess_fallback',
        model: { display_name: 'Sonnet 4.6' },
        context_window: {
          used_percentage: 12,
          total_input_tokens: 4000,
          total_output_tokens: 200,
        },
        cost: { total_cost_usd: 0.02, total_api_duration_ms: 2000 },
      },
      { useColor: false },
    );

    assert.ok(out1.includes('Sonnet 4.6'));
    assert.ok(out1.includes('E2E ↓2.0k/s ↑100.0/s'));

    const out2 = renderStatusLine(
      {
        session_id: 'sess_fallback',
        model: { display_name: 'Sonnet 4.6' },
        context_window: {
          used_percentage: 18,
          total_input_tokens: 10000, // +6000
          total_output_tokens: 500, // +300
        },
        cost: { total_cost_usd: 0.05, total_api_duration_ms: 5000 }, // +3000ms
      },
      { useColor: false },
    );

    assert.ok(out2.includes('E2E ↓2.0k/s ↑100.0/s'));
  });

  it('formats current working directory cleanly across home, root, and project_dir', () => {
    const fakeHome = '/Users/tester';
    assert.equal(formatCwd('/Users/tester', null, fakeHome), '~');
    assert.equal(formatCwd('/', null, fakeHome), '/');
    assert.equal(formatCwd('/Users/tester/projects/kusage', null, fakeHome), 'kusage');
    assert.equal(formatCwd('/Users/tester/projects/kusage/', null, fakeHome), 'kusage');
    assert.equal(
      formatCwd('/Users/tester/projects/kusage/src/cli', '/Users/tester/projects/kusage', fakeHome),
      'kusage/src/cli',
    );
    assert.equal(
      formatCwd(
        '/Users/tester/projects/kusage/a/b/c/deep',
        '/Users/tester/projects/kusage',
        fakeHome,
      ),
      'kusage/…/deep',
    );
    assert.equal(
      formatCwd('/Users/tester/other/repo', '/Users/tester/projects/kusage', fakeHome),
      'repo',
    );
  });

  it('detects git branch from .git/HEAD, nested dirs, worktree .git files, and detached HEAD', () => {
    const nonGitDir = fs.mkdtempSync(path.join(tmpDir, 'nongit-'));
    assert.equal(getGitBranch(nonGitDir), null);

    const repoDir = fs.mkdtempSync(path.join(tmpDir, 'repo-'));
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/feat/my-branch\n', 'utf8');
    assert.equal(getGitBranch(repoDir), 'feat/my-branch');

    const nestedDir = path.join(repoDir, 'packages', 'core');
    fs.mkdirSync(nestedDir, { recursive: true });
    assert.equal(getGitBranch(nestedDir), 'feat/my-branch');

    const wtGitDir = path.join(repoDir, '.git', 'worktrees', 'wt1');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/fix/worktree\n', 'utf8');
    const wtDir = fs.mkdtempSync(path.join(tmpDir, 'wt-'));
    fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');
    assert.equal(getGitBranch(wtDir), 'fix/worktree');

    fs.writeFileSync(
      path.join(repoDir, '.git', 'HEAD'),
      'abcdef1234567890abcdef1234567890abcdef12\n',
      'utf8',
    );
    assert.equal(getGitBranch(repoDir), '@abcdef1');
  });

  it('renders cwd and git branch in statusline with and without color, and truncates long branches', () => {
    const repoDir = path.join(tmpDir, 'my-app');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

    const plain = renderStatusLine(
      {
        session_id: 'sess_git_plain',
        cwd: repoDir,
        model: { display_name: 'Sonnet 4.6' },
      },
      { useColor: false },
    );
    assert.ok(plain.startsWith('my-app (main) │ Sonnet 4.6'));

    const colored = renderStatusLine(
      {
        session_id: 'sess_git_color',
        cwd: repoDir,
        model: { display_name: 'Sonnet 4.6' },
      },
      { useColor: true },
    );
    assert.ok(colored.includes('\x1b[1;34mmy-app\x1b[0m \x1b[32m(main)\x1b[0m'));

    const nonGitDir = path.join(tmpDir, 'plain-dir');
    fs.mkdirSync(nonGitDir, { recursive: true });
    const noGitOut = renderStatusLine(
      {
        session_id: 'sess_nongit',
        cwd: nonGitDir,
        model: { display_name: 'Sonnet 4.6' },
      },
      { useColor: false },
    );
    assert.ok(noGitOut.startsWith('plain-dir │ Sonnet 4.6'));

    const longBranch = 'feature/very-long-branch-name-exceeding-limit';
    const truncatedOut = renderStatusLine(
      {
        session_id: 'sess_long_branch',
        cwd: repoDir,
        model: { display_name: 'Sonnet 4.6' },
      },
      { useColor: false, gitBranch: longBranch },
    );
    assert.ok(truncatedOut.startsWith('my-app (feature/very-long-branch-name-e…) │ Sonnet 4.6'));

    const subDir = path.join(repoDir, 'src', 'cli');
    fs.mkdirSync(subDir, { recursive: true });
    const wsOut = renderStatusLine(
      {
        session_id: 'sess_ws',
        workspace: { current_dir: subDir, project_dir: repoDir },
        model: { display_name: 'Sonnet 4.6' },
      },
      { useColor: false },
    );
    assert.ok(wsOut.startsWith('my-app/src/cli (main) │ Sonnet 4.6'));
  });
});
