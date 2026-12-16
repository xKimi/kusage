# kusage

[English](./README.md) | **简体中文**

面向 **Claude Code CLI** 的实时 **Token 用量**与**输入/输出速度（TTFT / Prefill / Decode tok/s）**遥测插件。基于 Node.js ≥ 22.5.0 与 TypeScript 构建，零运行时外部依赖（直接使用 Node 内置 SQLite）。

## 插件用途与核心特性

- **实时底部状态栏（`statusLine`）**：直接读取原子 JSON 热快照，不阻塞对话、不直接查询 SQLite，实时展示当前模型、上下文窗口占用率（`Ctx %`）、累计输入/输出 Token 与缓存命中率（`%⚡`）、输入/输出速度、首字延迟（`TTFT`）与预估费用。
- **零缓冲本地 SSE 反向代理（精确测速）**：透明代理 `POST /v1/messages` 且不增加缓冲延迟，精确测量 **TTFT**、**有效输入吞吐（tok/s）**、**未缓存 Prefill 速度（tok/s）** 与 **输出 Decode 速度（tok/s）**；专为使用自定义 `ANTHROPIC_BASE_URL` 网关及第三方 Anthropic 兼容模型（Claude、Kimi、DeepSeek、GLM、MiniMax、Qwen、LiteLLM 等）的场景设计。
- **多源数据融合与自动去重**：融合 SSE 代理（`proxy` 精确模式）、OTLP/HTTP JSON 接收器（`otel`）以及 `statusLine` stdin 增量回退，按 `request_id` 去重并自动保留最高精度的时间指标。
- **Hooks 自动生命周期管理**：内置 `SessionStart` Hook 自动拉起本地后台守护进程（`daemon ensure --quiet`），`Stop` Hook 在对话结束时同步状态。
- **无损接入与一键还原**：修改 `~/.claude/settings.json` 前自动备份至 `~/.kusage/backups/`；保留原有 `statusLine`（支持链式拼接输出）、原 `ANTHROPIC_BASE_URL` 与原 `OTEL_EXPORTER_OTLP_ENDPOINT`（支持 OTLP Tee 转发），卸载时自动恢复。
- **本地优先与隐私安全**：守护进程仅绑定 `127.0.0.1`（默认端口 `43180`），只记录 Token、耗时与模型元数据，**绝不存储**提示词、模型输出正文或 API Key。

## 环境要求

- **Node.js**：`>= 22.5.0`（使用内置 `node:sqlite`）
- **Claude Code CLI**：永久安装插件（`claude plugin install ... --marketplace`）需 Claude Code `>= 2.1.275`

## 安装与初始化

### 1. 安装依赖并构建

```bash
npm install
npm run build
```

> 可选：执行 `npm link` 将 `kusage` 注册为全局命令；若未全局安装，下文中的 `kusage` 均可替换为 `node /path/to/kusage/bin/kusage.js`。

### 2. 安装到 Claude Code

#### 方式一：永久安装为 Claude Code 插件（推荐）

仓库已包含 `.claude-plugin/plugin.json` 与 `.claude-plugin/marketplace.json`，可一次安装并长期生效，无需每次启动都传入 `--plugin-dir`：

```bash
# 一步安装到 user 作用域（Claude Code >= 2.1.275）
claude plugin install kusage --marketplace /path/to/kusage

# 或在 Claude Code 交互界面内执行：
# /plugin install kusage --marketplace /path/to/kusage

# 查看或卸载已安装插件
claude plugin list
claude plugin uninstall kusage@kusage-local
```

#### 方式二：临时加载（开发/试用）

```bash
claude --plugin-dir /path/to/kusage
```

### 3. 初始化配置（必需一次）

由于 Claude Code 插件受沙盒机制限制，不会静默修改 `~/.claude/settings.json`，安装插件后请执行一次 `setup` 完成配置并启动本地守护进程。

在 Claude Code 内执行 Slash Command：

```text
/kusage:setup --upstream https://your-anthropic-gateway.example.com
```

或在终端直接运行 CLI：

```bash
kusage setup --upstream https://your-anthropic-gateway.example.com
```

常用 `setup` 参数说明：

| 参数 | 说明 |
| --- | --- |
| `--upstream <url>` | 上游 `ANTHROPIC_BASE_URL`（若 `~/.claude/settings.json` 或当前 shell 环境变量中已配置，可自动检测；配置后启用精确代理测速） |
| `--port <port>` | 本地守护进程监听端口（默认 `43180`） |
| `--no-proxy` | 关闭本地 SSE 反向代理，仅启用 OTEL 与 `statusLine` 端到端统计（适用于不配置自定义网关的场景） |
| `--no-otel` | 不写入 OTEL 遥测配置 |
| `--dry-run` | 仅预览将要生成的配置与 `settings.json`，不写入磁盘 |

## 使用方式

### 1. 底部状态栏（`statusLine`）实时查看

完成 `setup` 后，Claude Code 底部状态栏会自动显示实时遥测信息，示例如下：

```text
claude-sonnet-4-6 │ Ctx 42% │ In 125.4k (78%⚡) Out 4.2k │ ↓48.5k/s ↑86.2/s │ TTFT 1.2s │ $0.08
```

各字段含义：

- **模型名**：当前会话使用的模型名称（如 `claude-sonnet-4-6`）。
- **`Ctx %`**：当前上下文窗口占用百分比（按使用率分绿/黄/红着色）。
- **`In ... (XX%⚡) Out ...`**：累计输入/输出 Token 数，括号内为缓存命中率（`cache_read / total_input`）。
- **`↓.../s ↑.../s`**：输入速度（`↓`）与输出速度（`↑`）；非代理模式下会带有 `E2E ` 前缀表示端到端速度。
- **`TTFT`**：最近一次（或会话平均）首字延迟。
- **`$...`**：基于内置或自定义单价计算的预估费用。

### 2. Claude Code 内置 Slash Commands

在 Claude Code 对话中可直接使用以下命令：

- `/kusage:setup [--upstream <url>] [--port <port>] [--dry-run]`：初始化或更新代理、OTEL 与状态栏配置。
- `/kusage:stats [--today|--week|--month|--all] [--by-model|--by-day|--by-session|--recent] [--model <name>]`：在对话中直接查看统计报表。
- `/kusage:doctor`：诊断守护进程、代理上游、OTEL、`statusLine` 与 SQLite 数据库状态。

### 3. 独立 CLI 命令

#### 统计查询（`stats`）

```bash
kusage stats --today                         # 今日汇总 + 按模型分组（默认）
kusage stats --week --by-day                 # 近 7 天按日汇总
kusage stats --month --by-session            # 近 30 天按会话汇总
kusage stats --all --recent --limit 20       # 最近 N 次 API 调用明细（默认 15 条）
kusage stats --today --model sonnet --json   # 按模型子串过滤并输出 JSON（也支持 --session <id>）
```

#### 守护进程管理（`daemon`）

```bash
kusage daemon start | stop | restart | status | ensure [--quiet] | run
```

#### 环境诊断（`doctor`）

检查 Node.js 版本、配置文件、SQLite 数据库、守护进程健康状态、当前 `settings.json` 与最新快照：

```bash
kusage doctor
```

#### 卸载与配置还原（`uninstall`）

停止后台守护进程并还原 `~/.claude/settings.json`（恢复原 `statusLine`、`ANTHROPIC_BASE_URL` 与 OTEL 配置）：

```bash
kusage uninstall
```

> `kusage uninstall` 会保留 `~/.kusage/kusage.db` 历史统计数据；如需彻底移除插件，请同时执行 `claude plugin uninstall kusage@kusage-local`。

## 核心指标口径说明

- **TTFT**：从发送 `POST /v1/messages` 到收到首个 `content_block_delta`（含 `thinking_delta`）的耗时。
- **输入速度（`↓`）**：精确代理模式下为 `(input + cache_creation + cache_read) / TTFT`；非代理 E2E 模式下为总输入 Token / 请求总耗时（需耗时 `>= 10ms`）。
- **未缓存 Prefill 速度**：仅在精确代理模式且 `(input + cache_creation) >= 50 tokens` 时计算：`(input + cache_creation) / TTFT`。
- **输出速度（`↑`）**：精确代理模式下为解码速度 `output_tokens / (duration - TTFT)`；非代理 E2E 模式下为 `output_tokens / duration`。仅在 `output_tokens >= 5` 且解码/总耗时 `>= 50ms` 时纳入统计，避免极短回复引发速度抖动。

## 数据存储、自定义价格与环境变量

### 本地数据目录（`~/.kusage/`）

| 路径 | 用途 |
| --- | --- |
| `~/.kusage/config.json` | 代理端口、上游地址、OTEL 转发及备份的原配置信息 |
| `~/.kusage/kusage.db` | 本地 SQLite 数据库，持久化请求级与会话级统计数据 |
| `~/.kusage/live/` | 供 `statusLine` 读取的原子 JSON 热快照（`latest.json`、`sessions/*.json` 等） |
| `~/.kusage/backups/` | 每次修改 `~/.claude/settings.json` 前自动生成的配置备份 |
| `~/.kusage/daemon.pid` / `daemon.log` | 本地守护进程 PID 文件与运行日志 |
| `~/.kusage/pricing.json` | 用户自定义模型价格覆盖文件（可选） |

### 自定义模型价格

`kusage` 已内置 Claude 4.x / 3.x、Kimi、DeepSeek、GLM、MiniMax、Qwen 等常见模型单价。如需覆盖或新增模型价格，可创建 `~/.kusage/pricing.json`（单位：美元 / 1M tokens）：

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

### 环境变量

- `KUSAGE_HOME`：自定义数据与配置目录（默认 `~/.kusage`）。
- `KUSAGE_PORT`：覆盖本地守护进程监听端口（默认 `43180`）。
- `KUSAGE_UPSTREAM_BASE_URL`：覆盖配置文件中的上游 `ANTHROPIC_BASE_URL`。
- `NO_COLOR`：禁用底部 `statusLine` 的 ANSI 终端颜色输出。
