export interface SseParseResult {
  messageId: string | null;
  model: string | null;
  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  tMessageStartMs: number | null;
  tFirstTokenMs: number | null;
  tFirstVisibleMs: number | null;
  tEndMs: number | null;
  sawEvents: boolean;
}

interface AnthropicUsagePayload {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

export class AnthropicSseParser {
  private buffer = '';
  private currentEvent: string | null = null;
  private dataLines: string[] = [];

  private messageId: string | null = null;
  private model: string | null = null;
  private inputTokens = 0;
  private cacheCreationTokens = 0;
  private cacheReadTokens = 0;
  private outputTokens = 0;

  private tMessageStartMs: number | null = null;
  private tFirstTokenMs: number | null = null;
  private tFirstVisibleMs: number | null = null;
  private tEndMs: number | null = null;
  private sawEvents = false;

  push(chunk: string, nowMs: number): void {
    this.buffer += chunk;
    let newlineIdx = this.buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      let line = this.buffer.slice(0, newlineIdx);
      this.buffer = this.buffer.slice(newlineIdx + 1);
      if (line.endsWith('\r')) {
        line = line.slice(0, -1);
      }
      this.processLine(line, nowMs);
      newlineIdx = this.buffer.indexOf('\n');
    }
  }

  flush(nowMs: number): SseParseResult {
    if (this.buffer.length > 0) {
      const line = this.buffer.endsWith('\r') ? this.buffer.slice(0, -1) : this.buffer;
      this.buffer = '';
      this.processLine(line, nowMs);
    }
    this.dispatchEvent(nowMs);
    if (this.tEndMs === null && this.sawEvents) {
      this.tEndMs = nowMs;
    }
    return this.getResult();
  }

  getResult(): SseParseResult {
    return {
      messageId: this.messageId,
      model: this.model,
      inputTokens: this.inputTokens,
      cacheCreationTokens: this.cacheCreationTokens,
      cacheReadTokens: this.cacheReadTokens,
      outputTokens: this.outputTokens,
      tMessageStartMs: this.tMessageStartMs,
      tFirstTokenMs: this.tFirstTokenMs,
      tFirstVisibleMs: this.tFirstVisibleMs,
      tEndMs: this.tEndMs,
      sawEvents: this.sawEvents,
    };
  }

  private processLine(line: string, nowMs: number): void {
    if (line === '') {
      this.dispatchEvent(nowMs);
      return;
    }
    if (line.startsWith(':')) {
      // SSE comment / keepalive ping
      return;
    }
    if (line.startsWith('event:')) {
      this.currentEvent = line.slice(6).trim();
      return;
    }
    if (line.startsWith('data:')) {
      const dataPart = line.slice(5);
      this.dataLines.push(dataPart.startsWith(' ') ? dataPart.slice(1) : dataPart);
    }
  }

  private applyUsage(usage: AnthropicUsagePayload | undefined): void {
    if (!usage || typeof usage !== 'object') return;
    if (typeof usage.input_tokens === 'number' && usage.input_tokens > 0) {
      this.inputTokens = usage.input_tokens;
    }
    if (
      typeof usage.cache_creation_input_tokens === 'number' &&
      usage.cache_creation_input_tokens > 0
    ) {
      this.cacheCreationTokens = usage.cache_creation_input_tokens;
    }
    if (
      typeof usage.cache_read_input_tokens === 'number' &&
      usage.cache_read_input_tokens > 0
    ) {
      this.cacheReadTokens = usage.cache_read_input_tokens;
    }
    if (typeof usage.output_tokens === 'number' && usage.output_tokens >= 0) {
      if (usage.output_tokens > this.outputTokens) {
        this.outputTokens = usage.output_tokens;
      }
    }
  }

  private dispatchEvent(nowMs: number): void {
    if (this.dataLines.length === 0) {
      this.currentEvent = null;
      return;
    }
    const rawData = this.dataLines.join('\n').trim();
    const eventName = this.currentEvent;
    this.currentEvent = null;
    this.dataLines = [];

    if (!rawData || rawData === '[DONE]') return;

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawData) as Record<string, unknown>;
    } catch {
      return;
    }

    const type = (typeof payload.type === 'string' ? payload.type : eventName) ?? '';
    if (!type) return;
    this.sawEvents = true;

    if (type === 'message_start') {
      if (this.tMessageStartMs === null) {
        this.tMessageStartMs = nowMs;
      }
      const message = payload.message as Record<string, unknown> | undefined;
      if (message && typeof message === 'object') {
        if (typeof message.id === 'string' && message.id) {
          this.messageId = message.id;
        }
        if (typeof message.model === 'string' && message.model) {
          this.model = message.model;
        }
        this.applyUsage(message.usage as AnthropicUsagePayload | undefined);
      }
      return;
    }

    if (type === 'content_block_delta') {
      if (this.tFirstTokenMs === null) {
        this.tFirstTokenMs = nowMs;
      }
      const delta = payload.delta as Record<string, unknown> | undefined;
      const deltaType = typeof delta?.type === 'string' ? delta.type : '';
      if (
        this.tFirstVisibleMs === null &&
        (deltaType === 'text_delta' || deltaType === 'input_json_delta')
      ) {
        this.tFirstVisibleMs = nowMs;
      }
      return;
    }

    if (type === 'message_delta') {
      this.applyUsage(payload.usage as AnthropicUsagePayload | undefined);
      return;
    }

    if (type === 'message_stop') {
      this.tEndMs = nowMs;
    }
  }
}
