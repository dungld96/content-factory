// Vercel AI Gateway model list → import plan (P7 decision V4). Entries follow the shape of
// `GET https://ai-gateway.vercel.sh/v1/models` as read on 2026-12-01 (verification record §3).
import { describe, expect, it } from 'vitest';

import { planVercelTextModel, vercelUnitProblem } from './vercel-catalog.js';

const haiku = {
  id: 'anthropic/claude-haiku-5.5',
  name: 'Claude Haiku 5.5',
  type: 'language',
  context_window: 200000,
  max_tokens: 64000,
  modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
  supported_parameters: ['max_tokens', 'temperature', 'top_p', 'stop', 'response_format', 'tools'],
  pricing: {
    input: '0.0000001',
    input_tiers: [
      { cost: '0.0000001', min: 0, max: 100001 },
      { cost: '0.0000005', min: 100001 },
    ],
    output: '0.0000005',
    input_cache_read: '0.00000001',
    input_cache_write: '0.000000125',
    web_search: '10',
  },
};

const flashLite = {
  id: 'google/gemini-3.5-flash-lite',
  type: 'language',
  modalities: { input: ['text', 'image', 'pdf', 'video'], output: ['text'] },
  pricing: {
    input: '0.0000003',
    output: '0.0000025',
    input_cache_read: '0.00000003',
    regional: { us: { input: '0.00000033' } },
  },
};

describe('planVercelTextModel', () => {
  it('records token prices as published, with the prompt-size tier', () => {
    const entry = planVercelTextModel(haiku);
    expect(entry.ok).toBe(true);
    if (!entry.ok) return;
    expect(entry.model.prices.map((p) => [p.metric, p.sourceValue, p.minPromptTokens])).toEqual([
      ['input_tokens', '0.0000001', 0],
      ['output_tokens', '0.0000005', 0],
      ['cached_input_tokens', '0.00000001', 0],
      ['cache_write_tokens', '0.000000125', 0],
      ['input_tokens', '0.0000005', 100001],
    ]);
    expect(entry.model).toMatchObject({
      modelKey: 'anthropic/claude-haiku-5.5',
      displayName: 'Claude Haiku 5.5 (Vercel)',
      contextLength: 200000,
      maxOutputTokens: 64000,
      // Only the parameters the adapter knows; tools are dropped.
      supportedParameters: ['max_tokens', 'response_format', 'stop', 'temperature', 'top_p'],
    });
    expect(entry.model.warnings).toEqual([
      'price field "web_search" not imported (does not apply to text calls)',
    ]);
  });

  it('assumes the chat endpoint’s parameters when none are listed, and says so', () => {
    const entry = planVercelTextModel(flashLite);
    expect(entry.ok).toBe(true);
    if (!entry.ok) return;
    expect(entry.model.supportedParameters).toEqual([
      'max_tokens',
      'response_format',
      'stop',
      'temperature',
      'top_p',
    ]);
    expect(entry.model.warnings).toContain(
      'no supported parameters listed: the chat endpoint’s documented ones are assumed',
    );
    // Regional prices are not a separate field to import.
    expect(entry.model.warnings.join(' ')).not.toContain('regional');
  });

  it('warns when the price depends on the provider Vercel routes to', () => {
    const entry = planVercelTextModel({
      id: 'deepseek/deepseek-v4-flash',
      type: 'language',
      pricing: { input: '0.00000013', output: '0.00000026', varies_by_provider: true },
    });
    expect(entry.ok && entry.model.warnings).toContain(
      'price varies by the provider Vercel routes to; the estimate uses the listed price',
    );
  });

  it('refuses non-text models and models without token prices', () => {
    expect(planVercelTextModel({ id: 'bytedance/seedream-5.5', type: 'image' })).toMatchObject({
      ok: false,
      reason: 'not a text model (type image); P7a imports text only',
    });
    expect(
      planVercelTextModel({ id: 'x/y', type: 'language', pricing: { input: '0.000001' } }),
    ).toMatchObject({ ok: false, reason: 'no input/output token price listed' });
    expect(planVercelTextModel({ name: 'no id' })).toMatchObject({ ok: false });
  });
});

describe('vercelUnitProblem', () => {
  it('accepts the list when the anchors carry their known per-token prices', () => {
    expect(vercelUnitProblem([haiku, flashLite])).toBeNull();
    expect(vercelUnitProblem([])).toBeNull(); // anchors absent: nothing to compare
  });

  it('refuses the list when an anchor is listed at another scale (e.g. per 1M tokens)', () => {
    const perMillion = { ...flashLite, pricing: { ...flashLite.pricing, input: '0.3' } };
    expect(vercelUnitProblem([haiku, perMillion])).toBe(
      'price unit check failed: google/gemini-3.5-flash-lite input is listed as 0.3, expected 0.0000003 USD per token',
    );
  });
});
