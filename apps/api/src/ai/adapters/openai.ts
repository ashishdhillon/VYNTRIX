import type {
  ChatToolCall,
  GenerateOptions,
  GenerateResult,
  ProviderAdapter,
  ProviderTestResult,
  ResolvedProvider,
} from '../types.js';
import { ProviderExecutionError } from '../types.js';


/** Groq's free tier: 8k tokens/minute and no json_schema response_format. */
export function isGroqBaseUrl(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname.endsWith('groq.com');
  } catch {
    return /groq\.com/i.test(baseUrl);
  }
}

export function responseFormatFor(
  baseUrl: string,
  jsonSchema: Record<string, unknown>,
): Record<string, unknown> {
  if (isGroqBaseUrl(baseUrl)) {
    // gpt-oss on Groq rejects json_schema; json_object + schema in the
    // system prompt is the supported structured-output mode there.
    return { type: 'json_object' };
  }
  return {
    type: 'json_schema',
    json_schema: { name: 'vyntrix_structured_output', schema: jsonSchema },
  };
}

/**
 * Requested max_tokens counts against Groq's 8k TPM budget, so an uncapped
 * 16k request 429s before it starts. Cap Groq output; default small.
 */
export function capMaxTokensForProvider(
  baseUrl: string,
  requested: number | undefined,
): number | undefined {
  if (!isGroqBaseUrl(baseUrl)) return requested;
  return Math.min(requested ?? 2048, 4096);
}

/** Parse Retry-After header or Groq's "try again in 15.25s" / "in 1m2s". */
export function parseRetryAfterMs(
  retryAfterHeader: string | null,
  bodyText: string,
  attempt: number,
): number {
  if (retryAfterHeader) {
    const secs = Number(retryAfterHeader);
    if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
    const when = Date.parse(retryAfterHeader);
    if (!Number.isNaN(when)) return Math.max(0, when - Date.now());
  }
  const m = bodyText.match(
    /try again in\s+(?:(\d+(?:\.\d+)?)m)?\s*(\d+(?:\.\d+)?)s/i,
  );
  if (m) return Math.round((Number(m[1] ?? 0) * 60 + Number(m[2])) * 1000);
  return Math.min(1000 * 2 ** attempt, 30000);
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export class OpenAICompatibleAdapter implements ProviderAdapter {
  constructor(
    private readonly sleepFn: (ms: number) => Promise<void> = sleep,
    private readonly maxRateLimitRetries = 3,
  ) {}

  private baseUrl(provider: ResolvedProvider): string {
    return (provider.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  }

  async generate(
    provider: ResolvedProvider,
    options: GenerateOptions,
  ): Promise<GenerateResult> {
    const start = Date.now();
    const base = this.baseUrl(provider);
    const model = options.model || provider.defaultModel || 'gpt-4o-mini';

    const messages: Array<Record<string, unknown>> = [];
    const groqJson = Boolean(options.jsonSchema) && isGroqBaseUrl(base);
    if (options.systemInstruction || groqJson) {
      messages.push({
        role: 'system',
        content: [
          options.systemInstruction ?? '',
          groqJson
            ? `Respond ONLY with valid JSON matching this JSON Schema:\n${JSON.stringify(options.jsonSchema)}`
            : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
      });
    }
    for (const msg of options.messages) {
      if (msg.role === 'user') {
        messages.push({ role: 'user', content: msg.content });
      } else if (msg.role === 'assistant') {
        const entry: Record<string, unknown> = {
          role: 'assistant',
          content: msg.content || null,
        };
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          entry.tool_calls = msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments),
            },
          }));
        }
        messages.push(entry);
      } else if (msg.role === 'tool') {
        messages.push({
          role: 'tool',
          tool_call_id: msg.callId,
          content: msg.content,
        });
      }
    }

    const body: Record<string, unknown> = {
      model,
      messages,
      stream: false,
    };
    if (typeof options.temperature === 'number') {
      body.temperature = options.temperature;
    }
    const cappedMaxTokens = capMaxTokensForProvider(base, options.maxTokens);
    if (typeof cappedMaxTokens === 'number') {
      body.max_tokens = cappedMaxTokens;
    }
    if (options.tools && options.tools.length > 0) {
      body.tools = options.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
    }
    if (options.jsonSchema) {
      body.response_format = responseFormatFor(base, options.jsonSchema);
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (provider.apiKey) {
      headers.Authorization = `Bearer ${provider.apiKey}`;
    }

    const useStream = Boolean(options.onTextDelta) && !options.tools?.length;
    if (useStream) {
      body.stream = true;
      body.stream_options = { include_usage: true };
    }

    let res: Response;
    for (let attempt = 0; ; attempt++) {
      res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: options.signal,
      });
      if (res.ok) break;
      const errText = await res.text().catch(() => '');
      const retryable = res.status === 429 || res.status === 503;
      if (!retryable || attempt >= this.maxRateLimitRetries) {
        throw new ProviderExecutionError(
          `OpenAI-compatible API (${res.status}): ${errText || res.statusText}`,
        );
      }
      // Honour the provider's own retry delay (Groq TPM resets per minute);
      // cap so a daily run cannot hang indefinitely.
      const waitMs = Math.min(
        parseRetryAfterMs(res.headers.get('retry-after'), errText, attempt) +
          250,
        65000,
      );
      await this.sleepFn(waitMs);
    }

    if (useStream && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let text = '';
      let tokensIn = 0;
      let tokensOut = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === '[DONE]') continue;
          try {
            const parsed = JSON.parse(payload) as {
              choices?: Array<{ delta?: { content?: string } }>;
              usage?: { prompt_tokens?: number; completion_tokens?: number };
            };
            const delta = parsed.choices?.[0]?.delta?.content;
            if (delta) {
              text += delta;
              options.onTextDelta?.(delta);
            }
            if (parsed.usage) {
              tokensIn = parsed.usage.prompt_tokens ?? tokensIn;
              tokensOut = parsed.usage.completion_tokens ?? tokensOut;
            }
          } catch {
            // ignore partial SSE chunks
          }
        }
      }

      return {
        text,
        thoughtSummary: '',
        toolCalls: [],
        tokensIn,
        tokensOut,
        latencyMs: Date.now() - start,
        model,
      };
    }

    const json = (await res.json()) as {
      choices?: Array<{
        message?: {
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            function: { name: string; arguments: string };
          }>;
        };
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };

    const msg = json.choices?.[0]?.message;
    const text = msg?.content ?? '';
    if (text && options.onTextDelta) {
      options.onTextDelta(text);
    }

    const toolCalls: ChatToolCall[] = (msg?.tool_calls ?? []).map((tc) => {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || '{}') as Record<
          string,
          unknown
        >;
      } catch {
        args = { raw: tc.function.arguments };
      }
      return {
        id: tc.id,
        name: tc.function.name,
        arguments: args,
      };
    });

    return {
      text,
      thoughtSummary: '',
      toolCalls,
      tokensIn: json.usage?.prompt_tokens ?? 0,
      tokensOut: json.usage?.completion_tokens ?? 0,
      latencyMs: Date.now() - start,
      model,
    };
  }

  async testConnection(provider: ResolvedProvider): Promise<ProviderTestResult> {
    const start = Date.now();
    const base = this.baseUrl(provider);
    try {
      const headers: Record<string, string> = {};
      if (provider.apiKey) {
        headers.Authorization = `Bearer ${provider.apiKey}`;
      }
      const res = await fetch(`${base}/models`, { headers });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: `HTTP ${res.status}: ${body || res.statusText}`,
        };
      }
      const json = (await res.json()) as {
        data?: Array<{ id: string }>;
      };
      const models = (json.data ?? []).slice(0, 25).map((m) => m.id);
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: `Connected (${models.length} models listed)`,
        availableModels: models,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
