// Vercel AI Gateway model list → import plan (P7 decision V4). Entries follow the shape of
// `GET https://ai-gateway.vercel.sh/v1/models` as read on 2026-12-01 (verification record §3).
import { describe, expect, it } from 'vitest';

import {
  planVercelImageModel,
  planVercelTextModel,
  planVercelVideoModel,
  vercelUnitProblem,
} from './vercel-catalog.js';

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

// Seedream entries as listed on 2026-12-03 (verification record §8).
const seedream55 = {
  id: 'bytedance/seedream-5.5',
  context_window: 0,
  max_tokens: 0,
  type: 'image',
  tags: ['image-generation', 'file-input'],
  modalities: { input: ['text', 'pdf'], output: ['image'] },
  pricing: {
    image: '0.035',
    image_dimension_quality_pricing: [
      { max_pixels: 2601123, cost: '0.02' },
      { min_pixels: 2601124, max_pixels: 4624220, cost: '0.035' },
    ],
  },
  zdr: 'none',
  no_training: 'all',
};

describe('planVercelImageModel', () => {
  it('records the listed per-image price with Seedream limits, and explains the estimate', () => {
    const plan = planVercelImageModel(seedream55);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.model).toMatchObject({
      modelKey: 'bytedance/seedream-5.5',
      endpoint: 'vercel',
      supportedParameters: ['aspect_ratio', 'input_references', 'resolution'],
      constraints: { maxImages: 1, maxReferences: 10, resolutions: ['1.5K', '2K'], seed: false },
    });
    expect(plan.model.prices).toHaveLength(1);
    expect(plan.model.prices[0]).toMatchObject({ metric: 'output_images', sourceValue: '0.035' });
    expect(plan.model.warnings.join(' ')).toContain('zero-data-retention');
    expect(plan.model.warnings.join(' ')).toContain('Pixel-tier prices not imported');
    expect(plan.model.warnings.join(' ')).not.toContain('Not verified live');
  });

  it('marks other Seedream versions as not verified live', () => {
    const plan = planVercelImageModel({ ...seedream55, id: 'bytedance/seedream-4.5' });
    expect(plan.ok && plan.model.warnings.join(' ')).toContain('Not verified live');
  });

  it('refuses other image families, text models and models without a per-image price', () => {
    expect(planVercelImageModel({ ...seedream55, id: 'openai/gpt-image-2' })).toMatchObject({
      ok: false,
      reason: expect.stringContaining('Seedream models only') as unknown,
    });
    expect(planVercelImageModel(haiku)).toMatchObject({ ok: false });
    expect(planVercelImageModel({ ...seedream55, pricing: {} })).toMatchObject({
      ok: false,
      reason: 'no per-image price listed',
    });
  });
});

// Video entries as listed on 2026-12-03 (verification record §9, §10).
const grokLite = {
  id: 'spacexai/grok-imagine-video-1.5-lite',
  type: 'video',
  context_window: 0,
  max_tokens: 0,
  zdr: 'none',
  video_capabilities: {
    supported_operations: ['text-to-video', 'image-to-video'],
    supported_resolutions: ['480p', '720p', '1080p'],
    supported_aspect_ratios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'],
    supported_durations_seconds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    generate_audio: true,
    input_limits: { image: { max_count: 7, supported_sources: ['url', 'base64'] } },
  },
  pricing: {
    video_duration_pricing: [
      { resolution: '480p', cost_per_second: '0.02' },
      { resolution: '720p', cost_per_second: '0.03' },
      { resolution: '1080p', cost_per_second: '0.14' },
    ],
  },
};
const klingTurbo = {
  id: 'klingai/kling-v2.5-turbo-i2v',
  type: 'video',
  video_capabilities: {
    supported_operations: ['image-to-video', 'first-last-frame'],
    supported_resolutions: ['720p', '1080p'],
    supported_aspect_ratios: ['16:9', '9:16', '1:1'],
    supported_durations_seconds: [5, 10],
    generate_audio: true,
    input_limits: { image: { supported_sources: ['url', 'base64', 'buffer'] } },
  },
  pricing: {
    video_duration_pricing: [
      { mode: 'std', cost_per_second: '0.042' },
      { mode: 'pro', cost_per_second: '0.07' },
    ],
  },
};

describe('planVercelVideoModel', () => {
  it('records per-second prices by resolution with an inline-frame cap', () => {
    const plan = planVercelVideoModel(grokLite);
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.model.constraints).toEqual({
      kind: 'video',
      durations: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      resolutions: ['480p', '720p', '1080p'],
      aspectRatios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'],
      frameImages: ['first_frame'],
      audio: true,
      seed: false,
      maxInlineFrameBytes: 204800,
    });
    expect(plan.model.prices.map((p) => [p.metric, p.variant, p.unitPrice.toString()])).toEqual([
      ['output_video_seconds', '480p', '0.02'],
      ['output_video_seconds', '720p', '0.03'],
      ['output_video_seconds', '1080p', '0.14'],
    ]);
  });

  it('imports the std mode price only', () => {
    const plan = planVercelVideoModel(klingTurbo);
    expect(plan.ok && plan.model.prices.map((p) => [p.variant, p.unitPrice.toString()])).toEqual([
      ['', '0.042'],
    ]);
    expect(plan.ok && plan.model.warnings.join(' ')).toContain('std mode');
  });

  it('refuses URL-only, text-to-video-only and token-priced models with the reason', () => {
    const urlOnly = {
      ...klingTurbo,
      id: 'bytedance/seedance-2.0-mini',
      video_capabilities: {
        ...klingTurbo.video_capabilities,
        input_limits: { image: { supported_sources: ['url'] } },
      },
    };
    expect(planVercelVideoModel(urlOnly)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('URL only') as unknown,
    });
    const textOnly = {
      ...grokLite,
      id: 'google/veo-3.1-lite-generate-001',
      video_capabilities: {
        ...grokLite.video_capabilities,
        supported_operations: ['text-to-video'],
      },
    };
    expect(planVercelVideoModel(textOnly)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('image-to-video') as unknown,
    });
    const tokenPriced = { ...grokLite, pricing: { video_token_pricing: { tiers: [] } } };
    expect(planVercelVideoModel(tokenPriced)).toMatchObject({
      ok: false,
      reason: expect.stringContaining('per-second') as unknown,
    });
  });
});
