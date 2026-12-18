# kusage

Real-time **Token Usage** & **Input/Output Speed (TTFT / Prefill / Decode tok/s)** telemetry plugin for **Claude Code CLI**. Built with Node.js ≥ 22.5.0 and TypeScript with zero runtime external dependencies (using built-in Node SQLite).

## Purpose & Key Features

- **Real-Time Bottom `statusLine`**: Reads atomic JSON hot snapshots without blocking conversations or querying SQLite directly, displaying the current working directory and Git branch, active model, context window usage (`Ctx %`), cumulative input/output tokens with cache hit rate (`%⚡`), input/output speed, `TTFT`, and estimated cost.
- **Zero-Buffering Local SSE Reverse Proxy (Exact Speed)**: Transparently proxies `POST /v1/messages` with zero added buffering latency, accurately measuring **TTFT**, **Effective Input Throughput (tok/s)**, **Uncached Prefill Speed (tok/s)**, and **Output Decode Speed (tok/s)** — built for custom `ANTHROPIC_BASE_URL` gateways and third-party Anthropic-compatible models (Claude, Kimi, DeepSeek, GLM, MiniMax, Qwen, LiteLLM, etc.).
- **Multi-Source Precision Fusion & Deduplication**: Combines the SSE Proxy (`proxy` exact mode), OTLP/HTTP JSON Receiver (`otel`), and `statusLine` stdin delta fallback, deduplicating by `request_id` while preserving the highest timing precision.
- **Automatic Lifecycle Hooks**: Built-in `SessionStart` hook automatically ensures the local background daemon is running (`daemon ensure --quiet`), and the `Stop` hook syncs state when a turn finishes.
- **Non-Destructive Setup & One-Command Restore**: Automatically backs up `~/.claude/settings.json` to `~/.kusage/backups/` before editing; preserves your existing `statusLine` (chained output), `ANTHROPIC_BASE_URL`, and `OTEL_EXPORTER_OTLP_ENDPOINT` (OTLP Tee forwarding), and restores them cleanly on uninstall.
- **Local-First & Privacy-Focused**: The daemon binds strictly to `127.0.0.1` (default port `43180`), recording only token counts, timing, and model metadata — **never** storing prompts, model responses, or API keys.

## Prerequisites

- **Node.js**: `>= 22.5.0` (uses built-in `node:sqlite`)
- **Claude Code CLI**: `>= 2.1.275` for one-step `claude plugin install ... --marketplace`

## Installation & Setup

### 1. Install Dependencies & Build

```bash
npm install
npm run build
```

> Optional: Run `npm link` to register `kusage` globally; otherwise replace `kusage` in the commands below with `node /path/to/kusage/bin/kusage.js`.

### 2. Install into Claude Code

#### Option A: Permanent Claude Code Plugin (Recommended)

The repository ships with `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json`, allowing permanent installation without passing `--plugin-dir` on every run:

```bash
# Install into user scope in one step (Claude Code >= 2.1.275)
claude plugin install kusage --marketplace /path/to/kusage

# Or interactively inside Claude Code:
# /plugin install kusage --marketplace /path/to/kusage

# List or uninstall the plugin
claude plugin list
claude plugin uninstall kusage@kusage-local
```

#### Option B: Temporary Dev Loading

```bash
claude --plugin-dir /path/to/kusage
```

### 3. One-Time Setup (Required)

Claude Code plugins are sandboxed from silently modifying `~/.claude/settings.json`. After installing the plugin, run `setup` once to configure `settings.json` and start the local daemon.

Run the slash command inside Claude Code:

```text
/kusage:setup --upstream https://your-anthropic-gateway.example.com
```

Or run the CLI directly in your terminal:

```bash
kusage setup --upstream https://your-anthropic-gateway.example.com
```

Common `setup` options:

| Option | Description |
| --- | --- |
| `--upstream <url>` | Upstream `ANTHROPIC_BASE_URL` (auto-detected if already set in `~/.claude/settings.json` or your shell environment; enables exact proxy speed measurement) |
| `--port <port>` | Local daemon listen port (default: `43180`) |
| `--no-proxy` | Disable the local SSE reverse proxy and use OTEL + `statusLine` E2E stats only (useful when no custom gateway is configured) |
| `--no-otel` | Skip writing OTEL telemetry configuration |
| `--dry-run` | Preview the planned config and `settings.json` without writing to disk |

## Usage

### 1. Real-Time Bottom `statusLine`

Once `setup` is complete, Claude Code's bottom status line displays live telemetry such as:

```text
kusage (main) │ claude-sonnet-4-6 │ Ctx 42% │ In 125.4k (78%⚡) Out 4.2k │ ↓48.5k/s ↑86.2/s │ TTFT 1.2s │ $0.08
```

Field breakdown:

- **Working Directory & Git Branch**: Current working directory (condensed relative to the workspace root when inside a subdirectory) and active Git branch (or `@short-sha` on detached HEAD).
- **Model**: Active model name for the current session (e.g., `claude-sonnet-4-6`).
- **`Ctx %`**: Context window usage percentage (color-coded green/yellow/red by threshold).
- **`In ... (XX%⚡) Out ...`**: Cumulative input/output tokens and cache hit rate (`cache_read / total_input`).
- **`↓.../s ↑.../s`**: Input speed (`↓`) and output speed (`↑`); prefixed with `E2E ` when running without the exact SSE proxy.
- **`TTFT`**: Time to first token for the latest request (or session average).
- **`$...`**: Estimated cost based on built-in or custom pricing.

### 2. Built-in Claude Code Slash Commands

Available directly inside Claude Code conversations:

- `/kusage:setup [--upstream <url>] [--port <port>] [--dry-run]`: Initialize or update proxy, OTEL, and `statusLine` settings.
- `/kusage:stats [--today|--week|--month|--all] [--by-model|--by-day|--by-session|--recent] [--model <name>]`: View formatted usage and speed tables in chat.
- `/kusage:doctor`: Diagnose the daemon, proxy upstream, OTEL telemetry, `statusLine`, and SQLite database.

### 3. Standalone CLI Commands

#### Usage & Speed Reports (`stats`)

```bash
kusage stats --today                         # Today's summary + model breakdown (default)
kusage stats --week --by-day                 # Last 7 days by calendar date
kusage stats --month --by-session            # Last 30 days by session
kusage stats --all --recent --limit 20       # Most recent N API calls (default limit: 15)
kusage stats --today --model sonnet --json   # Filter by model substring & output JSON (also supports --session <id>)
```

#### Daemon Management (`daemon`)

```bash
kusage daemon start | stop | restart | status | ensure [--quiet] | run
```

#### Diagnostics (`doctor`)

Checks Node.js version, config file, SQLite database, daemon health, `settings.json`, and latest snapshot:

```bash
kusage doctor
```

#### Uninstall & Restore (`uninstall`)

Stops the background daemon and restores `~/.claude/settings.json` (reverting `statusLine`, `ANTHROPIC_BASE_URL`, and OTEL settings):

```bash
kusage uninstall
```

> `kusage uninstall` preserves your historical data in `~/.kusage/kusage.db`. To remove the plugin from Claude Code as well, run `claude plugin uninstall kusage@kusage-local`.

## Metric Definitions

- **TTFT**: Time from sending `POST /v1/messages` to receiving the first `content_block_delta` (including `thinking_delta`).
- **Input Speed (`↓`)**: In exact proxy mode, `(input + cache_creation + cache_read) / TTFT`; in E2E mode, total input tokens divided by total request duration (requires duration `>= 10ms`).
- **Uncached Prefill Speed**: Computed only in exact proxy mode when `(input + cache_creation) >= 50 tokens`: `(input + cache_creation) / TTFT`.
- **Output Speed (`↑`)**: In exact proxy mode, decode speed `output_tokens / (duration - TTFT)`; in E2E mode, `output_tokens / duration`. Filtered to `output_tokens >= 5` and decode/total duration `>= 50ms` to avoid short-response glitches.

## Data Storage, Custom Pricing & Environment Variables

### Local Data Directory (`~/.kusage/`)

| Path | Purpose |
| --- | --- |
| `~/.kusage/config.json` | Proxy port, upstream URL, OTEL forwarding, and backed-up original settings |
| `~/.kusage/kusage.db` | Local SQLite database storing request-level and session-level telemetry |
| `~/.kusage/live/` | Atomic JSON hot snapshots read by `statusLine` (`latest.json`, `sessions/*.json`, etc.) |
| `~/.kusage/backups/` | Automatic backups of `~/.claude/settings.json` created before each modification |
| `~/.kusage/daemon.pid` / `daemon.log` | Local daemon PID file and runtime log |
| `~/.kusage/pricing.json` | Optional user-defined model pricing overrides |

### Custom Model Pricing

`kusage` includes built-in pricing for Claude 4.x / 3.x, Kimi, DeepSeek, GLM, MiniMax, and Qwen models. To override or add rates, create `~/.kusage/pricing.json` (USD per 1M tokens):

```json
{
  "claude-sonnet-4-6": {
    "input": 3.0,
    "output": 15.0,
    "cacheWrite": 3.75,
    "cacheRead": 0.3
  }
}
```

### Environment Variables

- `KUSAGE_HOME`: Custom data and config directory (default: `~/.kusage`).
- `KUSAGE_PORT`: Override the local daemon listen port (default: `43180`).
- `KUSAGE_UPSTREAM_BASE_URL`: Override `upstreamBaseUrl` from `config.json`.
- `NO_COLOR`: Disable ANSI colors in the bottom `statusLine`.
