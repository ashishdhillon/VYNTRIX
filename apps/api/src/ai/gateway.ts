import type { ProviderDTO, ProviderType } from '@vyntrix/shared';
import type { AppConfig } from '../config.js';
import type { VyntrixStore } from '../db/repositories.js';
import { AnthropicAdapter } from './adapters/anthropic.js';
import { GeminiAdapter, RECOMMENDED_GEMINI_MODELS } from './adapters/gemini.js';
import { OllamaAdapter } from './adapters/ollama.js';
import { OpenAICompatibleAdapter } from './adapters/openai.js';
import {
  type GenerateOptions,
  type GenerateResult,
  type ProviderAdapter,
  ProviderNotConfiguredError,
  type ProviderTestResult,
  type ResolvedProvider,
} from './types.js';

/**
 * Repair JSON truncated by a model hitting its output limit: close an open
 * string, drop a dangling key/colon/comma, remove trailing commas and close
 * every open bracket in stack order. Best-effort only; callers still validate
 * the parsed shape, and generateJson retries once if this fails.
 */
export function repairTruncatedJson(candidate: string): string {
  let text = candidate.trim();
  const stripDangling = (t: string): string => {
    for (;;) {
      const stripped = t
        .replace(/,\s*"[^"\\]*(?:\\.[^"\\]*)*"\s*:?\s*$/, '')
        .replace(/[{,]\s*"[^"\\]*(?:\\.[^"\\]*)*"\s*:\s*$/, (m) =>
          m.startsWith('{') ? '{' : '',
        )
        .replace(/,\s*$/, '');
      if (stripped === t) return t;
      t = stripped;
    }
  };
  text = stripDangling(text);
  const scan = (t: string) => {
    const stack: string[] = [];
    let inString = false;
    let escaped = false;
    let stringStart = -1;
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        stringStart = i;
      } else if (ch === '{' || ch === '[') stack.push(ch);
      else if (ch === '}' || ch === ']') stack.pop();
    }
    return { stack, inString, escaped, stringStart };
  };
  let state = scan(text);
  if (state.inString) {
    const before = text.slice(0, state.stringStart).trimEnd();
    const prev = before[before.length - 1];
    if (
      (prev === '{' || prev === ',') &&
      state.stack[state.stack.length - 1] === '{'
    ) {
      // Truncated mid-key: drop the partial key entirely.
      text = stripDangling(before.replace(/,\s*$/, ''));
    } else {
      if (state.escaped) text += '\\';
      text += '"';
    }
    state = scan(text);
  }
  text = text.replace(/,\s*([}\]])/g, '$1').replace(/,\s*$/, '');
  const stack = [...state.stack];
  while (stack.length > 0) {
    text += stack.pop() === '{' ? '}' : ']';
  }
  return text;
}

function firstBalancedJson(candidate: string): string | null {
  const start = candidate.search(/[{[]/);
  if (start === -1) return null;
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i++) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') stack.push(ch);
    else if (ch === '}' || ch === ']') {
      stack.pop();
      if (stack.length === 0) return candidate.slice(start, i + 1);
    }
  }
  return candidate.slice(start); // truncated: caller repairs it
}

export function extractJsonObject<T>(raw: string): T {
  const trimmed = raw.trim();
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)(?:```|$)/i);
  const candidate = (fencedMatch ? fencedMatch[1] : trimmed).trim();
  const attempts = [
    candidate,
    firstBalancedJson(candidate),
    firstBalancedJson(candidate)
      ? repairTruncatedJson(firstBalancedJson(candidate)!)
      : null,
    repairTruncatedJson(candidate),
  ].filter((a): a is string => Boolean(a));
  for (const attempt of attempts) {
    try {
      return JSON.parse(attempt) as T;
    } catch {
      // try the next, more repaired, candidate
    }
  }
  throw new Error(`Model did not return valid JSON: ${trimmed.slice(0, 200)}`);
}

export interface ProviderUsageMetrics {
  requests: number;
  failures: number;
  rateLimits: number;
  tokensIn: number;
  tokensOut: number;
  estimatedCostUsd: number;
  avgLatencyMs: number;
  byProvider: Record<
    string,
    {
      requests: number;
      failures: number;
      tokensIn: number;
      tokensOut: number;
      estimatedCostUsd: number;
      lastModel: string;
    }
  >;
}

function estimateCallCostUsd(
  providerType: ProviderType,
  tokensIn: number,
  tokensOut: number,
): number {
  if (providerType === 'ollama') return 0;
  // Conservative indicative blend ($0.15/1M in, $0.60/1M out for flash/mini tiers; adjusted for larger tiers)
  const inRate = providerType === 'gemini' ? 0.00000025 : 0.0000015;
  const outRate = providerType === 'gemini' ? 0.000001 : 0.000005;
  return Number((tokensIn * inRate + tokensOut * outRate).toFixed(6));
}

export class ModelGateway {
  private readonly adapters: Record<ProviderType, ProviderAdapter>;
  private readonly telemetry: ProviderUsageMetrics = {
    requests: 0,
    failures: 0,
    rateLimits: 0,
    tokensIn: 0,
    tokensOut: 0,
    estimatedCostUsd: 0,
    avgLatencyMs: 0,
    byProvider: {},
  };
  private totalLatencyMs = 0;

  constructor(
    private readonly store: VyntrixStore,
    private readonly config: AppConfig,
    customAdapters?: Partial<Record<ProviderType, ProviderAdapter>>,
  ) {
    this.adapters = {
      gemini: customAdapters?.gemini ?? new GeminiAdapter(),
      openai: customAdapters?.openai ?? new OpenAICompatibleAdapter(),
      anthropic: customAdapters?.anthropic ?? new AnthropicAdapter(),
      ollama: customAdapters?.ollama ?? new OllamaAdapter(),
    };
  }

  listAllProviders(): ProviderDTO[] {
    const dbProviders = this.store.listProviders();
    const envProviders = this.getEnvironmentProviders().map((p) => ({
      id: p.id,
      name: p.name,
      type: p.type,
      baseUrl: p.baseUrl,
      hasApiKey: Boolean(p.apiKey),
      maskedKey: p.apiKey ? `${p.apiKey.slice(0, 4)}••••${p.apiKey.slice(-4)}` : null,
      defaultModel: p.defaultModel,
      isDefault: dbProviders.length === 0 && p.id === this.getEnvironmentProviders()[0]?.id,
      source: 'environment' as const,
      lastTestedAt: null,
      lastTestStatus: null,
      lastTestMessage: null,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    }));
    return [...dbProviders, ...envProviders];
  }

  getEnvironmentProviders(): ResolvedProvider[] {
    const list: ResolvedProvider[] = [];
    // Groq first: preferred free provider (no training on inputs/outputs,
    // zero-data-retention available). Uses the OpenAI-compatible adapter.
    if (this.config.envProviders.groqApiKey) {
      list.push({
        id: 'env_groq',
        name: 'Groq (.env)',
        type: 'openai',
        baseUrl: this.config.envProviders.groqBaseUrl,
        apiKey: this.config.envProviders.groqApiKey,
        defaultModel: this.config.envProviders.groqModel,
        source: 'environment',
      });
    }
    if (this.config.envProviders.geminiApiKey) {
      list.push({
        id: 'env_gemini',
        name: 'Google Gemini (.env)',
        type: 'gemini',
        baseUrl: null,
        apiKey: this.config.envProviders.geminiApiKey,
        defaultModel: 'gemini-4-hydrogen',
        source: 'environment',
      });
    }
    if (this.config.envProviders.openaiApiKey) {
      list.push({
        id: 'env_openai',
        name: 'OpenAI (.env)',
        type: 'openai',
        baseUrl: this.config.envProviders.openaiBaseUrl,
        apiKey: this.config.envProviders.openaiApiKey,
        defaultModel: 'gpt-4o',
        source: 'environment',
      });
    }
    if (this.config.envProviders.anthropicApiKey) {
      list.push({
        id: 'env_anthropic',
        name: 'Anthropic (.env)',
        type: 'anthropic',
        baseUrl: null,
        apiKey: this.config.envProviders.anthropicApiKey,
        defaultModel: 'claude-sonnet-4-20250514',
        source: 'environment',
      });
    }
    return list;
  }

  resolveProvider(providerId?: string | null): ResolvedProvider {
    if (providerId) {
      const dbMatch = this.store.getProviderSecret(providerId);
      if (dbMatch) {
        return {
          id: dbMatch.id,
          name: dbMatch.name,
          type: dbMatch.type,
          baseUrl: dbMatch.baseUrl,
          apiKey: dbMatch.apiKey,
          defaultModel: dbMatch.defaultModel,
          source: 'database',
        };
      }
      const envMatch = this.getEnvironmentProviders().find(
        (p) => p.id === providerId,
      );
      if (envMatch) return envMatch;
    }

    const dbDefault = this.store.getDefaultProviderSecret();
    if (dbDefault) {
      return {
        id: dbDefault.id,
        name: dbDefault.name,
        type: dbDefault.type,
        baseUrl: dbDefault.baseUrl,
        apiKey: dbDefault.apiKey,
        defaultModel: dbDefault.defaultModel,
        source: 'database',
      };
    }

    const envFirst = this.getEnvironmentProviders()[0];
    if (envFirst) return envFirst;

    throw new ProviderNotConfiguredError();
  }

  hasConfiguredProvider(): boolean {
    try {
      this.resolveProvider();
      return true;
    } catch {
      return false;
    }
  }

  async generate(
    options: Omit<GenerateOptions, 'model'> & {
      providerId?: string | null;
      model?: string | null;
      taskComplexity?: 'low' | 'medium' | 'high';
    },
  ): Promise<GenerateResult & { provider: ResolvedProvider }> {
    const provider = this.resolveProvider(options.providerId);
    const adapter = this.adapters[provider.type];
    const model = options.model || provider.defaultModel;
    this.telemetry.requests++;
    const pBucket =
      this.telemetry.byProvider[provider.name] ??
      (this.telemetry.byProvider[provider.name] = {
        requests: 0,
        failures: 0,
        tokensIn: 0,
        tokensOut: 0,
        estimatedCostUsd: 0,
        lastModel: model,
      });
    pBucket.requests++;
    pBucket.lastModel = model;

    try {
      const result = await adapter.generate(provider, {
        ...options,
        model,
      });
      return this.recordSuccessTelemetry(provider, pBucket, result);
    } catch (err) {
      this.telemetry.failures++;
      pBucket.failures++;
      const msg = err instanceof Error ? err.message : String(err);
      const isTransientOrQuota = /429|rate limit|quota|503|high demand|overloaded/i.test(
        msg,
      );
      if (isTransientOrQuota) {
        this.telemetry.rateLimits++;
      }

      if (provider.type === 'gemini' && !options.model && isTransientOrQuota) {
        for (const fallbackModel of RECOMMENDED_GEMINI_MODELS) {
          if (fallbackModel === model) continue;
          try {
            this.telemetry.requests++;
            pBucket.requests++;
            pBucket.lastModel = fallbackModel;
            const retryRes = await adapter.generate(provider, {
              ...options,
              model: fallbackModel,
            });
            return this.recordSuccessTelemetry(provider, pBucket, retryRes);
          } catch {
            this.telemetry.failures++;
            pBucket.failures++;
          }
        }
      }
      throw err;
    }
  }

  private recordSuccessTelemetry(
    provider: ResolvedProvider,
    pBucket: {
      requests: number;
      failures: number;
      tokensIn: number;
      tokensOut: number;
      estimatedCostUsd: number;
      lastModel: string;
    },
    result: GenerateResult,
  ): GenerateResult & { provider: ResolvedProvider } {
    this.telemetry.tokensIn += result.tokensIn;
    this.telemetry.tokensOut += result.tokensOut;
    this.totalLatencyMs += result.latencyMs;
    this.telemetry.avgLatencyMs = Math.round(
      this.totalLatencyMs / Math.max(1, this.telemetry.requests),
    );
    const cost = estimateCallCostUsd(
      provider.type,
      result.tokensIn,
      result.tokensOut,
    );
    this.telemetry.estimatedCostUsd = Number(
      (this.telemetry.estimatedCostUsd + cost).toFixed(6),
    );
    pBucket.tokensIn += result.tokensIn;
    pBucket.tokensOut += result.tokensOut;
    pBucket.estimatedCostUsd = Number(
      (pBucket.estimatedCostUsd + cost).toFixed(6),
    );
    return { ...result, provider };
  }

  getUsageMetrics(): ProviderUsageMetrics {
    return {
      ...this.telemetry,
      byProvider: structuredClone(this.telemetry.byProvider),
    };
  }

  async generateJson<T>(
    options: Omit<GenerateOptions, 'model'> & {
      providerId?: string | null;
      model?: string | null;
      jsonSchema: Record<string, unknown>;
    },
  ): Promise<{
    data: T;
    raw: GenerateResult;
    provider: ResolvedProvider;
  }> {
    const res = await this.generate(options);
    try {
      const data = extractJsonObject<T>(res.text);
      return { data, raw: res, provider: res.provider };
    } catch {
      // One compact retry: truncated/verbose model JSON is common on free
      // tiers with small TPM budgets. Keep strings short so it fits.
      const retry = await this.generate({
        ...options,
        maxTokens: Math.min(options.maxTokens ?? 2048, 4096),
        messages: [
          ...options.messages,
          {
            role: 'user',
            content:
              'Your previous reply was not valid, complete JSON. Reply ONLY with compact valid JSON matching the requested schema. No markdown fences, no commentary, keep every string short so the JSON is not truncated.',
          },
        ],
      });
      const data = extractJsonObject<T>(retry.text);
      return { data, raw: retry, provider: retry.provider };
    }
  }

  async testProviderById(providerId: string): Promise<ProviderTestResult> {
    const provider = this.resolveProvider(providerId);
    const adapter = this.adapters[provider.type];
    const result = await adapter.testConnection(provider);
    if (provider.source === 'database') {
      this.store.recordProviderTestResult(
        provider.id,
        result.ok ? 'ok' : 'error',
        result.message,
      );
    }
    return result;
  }
}
