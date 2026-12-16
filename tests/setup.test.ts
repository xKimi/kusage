import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { runSetup, runUninstall } from '../src/adapters/claude-cli/setup.js';

describe('setup and uninstall', () => {
  let tmpDir: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kusage-setup-'));
    prevHome = process.env.KUSAGE_HOME;
    process.env.KUSAGE_HOME = tmpDir;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.KUSAGE_HOME;
    else process.env.KUSAGE_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('backs up settings.json, chains existing statusLine, prevents self-loop, and uninstalls cleanly', () => {
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        statusLine: { type: 'command', command: 'echo custom-bar' },
        env: {
          ANTHROPIC_BASE_URL: 'https://my-gateway.example.com/anthropic',
          ANTHROPIC_API_KEY: 'sk-test-never-copied',
        },
      }),
      'utf8',
    );

    // 1. Setup auto-detects upstream from settings.json
    const res = runSetup({ settingsPath, port: 43188 });
    assert.ok(res.backupPath && fs.existsSync(res.backupPath));
    assert.equal(res.config.upstreamBaseUrl, 'https://my-gateway.example.com/anthropic');
    assert.equal(res.config.previousStatusLine, 'echo custom-bar');
    assert.equal(res.config.previousAnthropicBaseUrl, 'https://my-gateway.example.com/anthropic');
    assert.equal(res.settings.env?.ANTHROPIC_BASE_URL, 'http://127.0.0.1:43188');
    assert.equal(res.settings.env?.OTEL_EXPORTER_OTLP_ENDPOINT, 'http://127.0.0.1:43188');
    assert.equal(res.settings.env?.ANTHROPIC_API_KEY, 'sk-test-never-copied');

    // Privacy check: API key must NOT be written into kusage config.json
    const kusageConfigRaw = fs.readFileSync(path.join(tmpDir, 'config.json'), 'utf8');
    assert.equal(kusageConfigRaw.includes('sk-test-never-copied'), false);

    // 2. Running setup a second time must NOT self-loop onto 127.0.0.1:43188
    const res2 = runSetup({ settingsPath, port: 43188 });
    assert.equal(res2.config.upstreamBaseUrl, 'https://my-gateway.example.com/anthropic');

    // 3. Explicit self-loop --upstream must throw
    assert.throws(() => {
      runSetup({ settingsPath, port: 43188, upstream: 'http://127.0.0.1:43188' });
    }, /cannot point to kusage itself/);

    // 4. Uninstall restores original settings.json values cleanly
    const un = runUninstall({ settingsPath });
    assert.equal(un.restored, true);
    const restored = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
      statusLine?: { command?: string };
      env?: Record<string, string>;
    };
    assert.equal(restored.statusLine?.command, 'echo custom-bar');
    assert.equal(restored.env?.ANTHROPIC_BASE_URL, 'https://my-gateway.example.com/anthropic');
    assert.equal(restored.env?.OTEL_EXPORTER_OTLP_ENDPOINT, undefined);
    assert.equal(restored.env?.ANTHROPIC_API_KEY, 'sk-test-never-copied');
  });
});
