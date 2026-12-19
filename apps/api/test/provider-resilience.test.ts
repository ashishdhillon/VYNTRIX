import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  capMaxTokensForProvider,
  isGroqBaseUrl,
  OpenAICompatibleAdapter,
  parseRetryAfterMs,
  responseFormatFor,
} from '../src/ai/adapters/openai.js';
import { extractJsonObject } from '../src/ai/gateway.js';
import { dailyRunOutcome } from '../src/engine/daily-engineering.js';

describe('model JSON extraction / repair', () => {
  it('parses fenced JSON with trailing commentary', () => {
    const data = extractJsonObject<{ name: string }>(
      'Here you go:\n```json\n{"name":"Observability CLI"}\n```\nHope that helps!',
    );
    assert.equal(data.name, 'Observability CLI');
  });

  it('repairs JSON truncated mid-string (the Actions log failure)', () => {
    const data = extractJsonObject<{ name: string; description: string }>(
      '{\n  "name": "Observability CLI",\n  "slug": "observability-cli",\n  "description": "A command-line utility that computes an observability score for offline robot demonstration datasets, enabling practit',
    );
    assert.equal(data.name, 'Observability CLI');
    assert.match(data.description, /enabling practit$/);
  });

  it('repairs truncated arrays, trailing commas and mid-key truncation', () => {
    assert.deepEqual(
      extractJsonObject('{"items":[1,2,3,'),
      { items: [1, 2, 3] },
    );
    assert.deepEqual(extractJsonObject('{"a":1,"descri'), { a: 1 });
    assert.deepEqual(extractJsonObject('{"a":1,}'), { a: 1 });
  });

  it('still throws on non-JSON', () => {
    assert.throws(
      () => extractJsonObject('no json here at all'),
      /did not return valid JSON/,
    );
  });
});

describe('Groq provider handling', () => {
  it('detects Groq base URLs', () => {
    assert.equal(isGroqBaseUrl('https://api.groq.com/openai/v1'), true);
    assert.equal(isGroqBaseUrl('https://api.openai.com/v1'), false);
  });

  it('uses json_object for Groq, json_schema for OpenAI', () => {
    const schema = { type: 'object', properties: {} };
    assert.deepEqual(responseFormatFor('https://api.groq.com/openai/v1', schema), {
      type: 'json_object',
    });
    assert.equal(
      responseFormatFor('https://api.openai.com/v1', schema).type,
      'json_schema',
    );
  });

  it('caps requested tokens for Groq TPM budget only', () => {
    assert.equal(capMaxTokensForProvider('https://api.groq.com/openai/v1', 16384), 4096);
    assert.equal(capMaxTokensForProvider('https://api.groq.com/openai/v1', undefined), 2048);
    assert.equal(capMaxTokensForProvider('https://api.openai.com/v1', 16384), 16384);
  });

  it('parses Groq retry delays and Retry-After headers', () => {
    assert.equal(
      parseRetryAfterMs(null, 'Please try again in 15.254999999s. Need more tokens?', 0),
      15255,
    );
    assert.equal(parseRetryAfterMs(null, 'try again in 1m2s', 0), 62000);
    assert.equal(parseRetryAfterMs('7', '', 0), 7000);
  });

  it('retries 429 honouring the provider delay, then succeeds', async () => {
    const waits: number[] = [];
    const adapter = new OpenAICompatibleAdapter(async (ms) => {
      waits.push(ms);
    });
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            error: {
              message:
                'Rate limit reached for model `openai/gpt-oss-120b` on tokens per minute (TPM): Limit 8000, Used 6376, Requested 3658. Please try again in 0.01s.',
              code: 'rate_limit_exceeded',
            },
          }),
          { status: 429 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    try {
      const res = await adapter.generate(
        {
          id: 'env_groq',
          name: 'Groq',
          type: 'openai',
          baseUrl: 'https://api.groq.com/openai/v1',
          apiKey: 'test',
          defaultModel: 'openai/gpt-oss-120b',
          source: 'environment',
        },
        {
          model: 'openai/gpt-oss-120b',
          messages: [{ role: 'user', content: 'hi' }],
          jsonSchema: { type: 'object' },
          maxTokens: 16384,
        },
      );
      assert.equal(res.text, '{"ok":true}');
      assert.equal(calls, 2);
      assert.equal(waits.length, 1);
      assert.ok(waits[0] >= 250 && waits[0] < 1000, `wait ${waits[0]}`);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('daily outcome with committed report', () => {
  it('exits 0 when the report landed even if operations failed', () => {
    const outcome = dailyRunOutcome({
      providerConfigured: true,
      globalError: 'Model did not return valid JSON',
      reportStatus: 'failed',
      commitsVerified: 1,
      reportCommitted: true,
    });
    assert.equal(outcome.exitCode, 0);
    assert.match(outcome.reason, /report committed/i);
  });

  it('still fails when nothing shipped and no report landed', () => {
    const outcome = dailyRunOutcome({
      providerConfigured: true,
      reportStatus: 'failed',
      commitsVerified: 0,
      reportCommitted: false,
    });
    assert.equal(outcome.exitCode, 1);
  });
});
