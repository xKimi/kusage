import { getConfigPath, readJsonSafe, writeJsonAtomic } from './paths.js';
import type { KusageConfig } from './types.js';

export const DEFAULT_PORT = 43180;

export const DEFAULT_CONFIG: KusageConfig = {
  port: DEFAULT_PORT,
  upstreamBaseUrl: null,
  enableProxy: true,
  enableOtel: true,
  otlpForwardEndpoint: null,
  previousStatusLine: null,
  previousAnthropicBaseUrl: null,
};

export function loadConfig(): KusageConfig {
  const raw = readJsonSafe<Partial<KusageConfig>>(getConfigPath());
  const envPort = process.env.KUSAGE_PORT ? Number(process.env.KUSAGE_PORT) : undefined;
  const envUpstream = process.env.KUSAGE_UPSTREAM_BASE_URL || undefined;

  const port =
    envPort && Number.isInteger(envPort) && envPort > 0 && envPort < 65536
      ? envPort
      : typeof raw?.port === 'number' && Number.isInteger(raw.port) && raw.port > 0 && raw.port < 65536
        ? raw.port
        : DEFAULT_PORT;

  return {
    port,
    upstreamBaseUrl: envUpstream ?? raw?.upstreamBaseUrl ?? null,
    enableProxy: typeof raw?.enableProxy === 'boolean' ? raw.enableProxy : true,
    enableOtel: typeof raw?.enableOtel === 'boolean' ? raw.enableOtel : true,
    otlpForwardEndpoint: raw?.otlpForwardEndpoint ?? null,
    previousStatusLine: raw?.previousStatusLine ?? null,
    previousAnthropicBaseUrl: raw?.previousAnthropicBaseUrl ?? null,
  };
}

export function saveConfig(config: KusageConfig): void {
  writeJsonAtomic(getConfigPath(), config);
}

export function isSelfLoopUrl(urlStr: string, listenPort: number): boolean {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
    return isLoopback && port === listenPort;
  } catch {
    return false;
  }
}
