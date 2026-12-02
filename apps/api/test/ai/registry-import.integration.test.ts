// P1d: model import and prices over HTTP, against a local stand-in for OpenRouter's public
// catalog (no network, no key, no cost). Operators only; every write is audited.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MockLlmProvider } from '@acf/ai-core/testing';
import { aiModelSchema, importAiModelsResponseSchema } from '@acf/contracts';
import type { PrismaClient } from '@acf/database';

import { seedAiRegistry } from '../../src/cli/seed-ai.js';
import {
  inspector,
  resetDatabase,
  startAuthApp,
  userAdmin,
  type AuthTestApp,
} from '../support/auth-app.js';
import { actAs, emailOf, seedUsers, signInAll } from '../support/workspace.js';

const CATALOG = {
  data: [
    {
      id: 'acme/tiny-chat',
      name: 'Acme Tiny Chat',
      architecture: { input_modalities: ['text'], output_modalities: ['text'] },
      supported_parameters: ['max_tokens', 'seed', 'response_format', 'structured_outputs'],
      pricing: { prompt: '0.0000001', completion: '0.0000004' },
    },
  ],
};

/** Vercel AI Gateway's public model list (P7), as read on 2026-12-01. */
const VERCEL_MODELS = {
  object: 'list',
  data: [
    {
      id: 'anthropic/claude-haiku-5.5',
      name: 'Claude Haiku 5.5',
      type: 'language',
      context_window: 200000,
      max_tokens: 64000,
      modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
      pricing: {
        input: '0.0000001',
        input_tiers: [
          { cost: '0.0000001', min: 0, max: 100001 },
          { cost: '0.0000005', min: 100001 },
        ],
        output: '0.0000005',
      },
    },
    {
      id: 'google/gemini-3.5-flash-lite',
      type: 'language',
      pricing: { input: '0.0000003', output: '0.0000025' },
    },
    // Image entries as listed on 2026-12-03: 0 for the token limits (P7b).
    {
      id: 'bytedance/seedream-5.5',
      type: 'image',
      context_window: 0,
      max_tokens: 0,
      modalities: { input: ['text', 'pdf'], output: ['image'] },
      pricing: {
        image: '0.035',
        image_dimension_quality_pricing: [{ max_pixels: 2601123, cost: '0.02' }],
      },
      zdr: 'none',
    },
    { id: 'openai/gpt-image-2', type: 'image', pricing: { input: '0.000005' } },
    // Video entries as listed on 2026-12-03 (P7c).
    {
      id: 'spacexai/grok-imagine-video-1.5-lite',
      type: 'video',
      context_window: 0,
      max_tokens: 0,
      video_capabilities: {
        supported_operations: ['text-to-video', 'image-to-video'],
        supported_resolutions: ['480p', '720p', '1080p'],
        supported_aspect_ratios: ['16:9', '9:16'],
        supported_durations_seconds: [1, 5, 10],
        generate_audio: true,
        input_limits: { image: { supported_sources: ['url', 'base64'] } },
      },
      pricing: {
        video_duration_pricing: [
          { resolution: '480p', cost_per_second: '0.02' },
          { resolution: '720p', cost_per_second: '0.03' },
        ],
      },
    },
    {
      id: 'bytedance/seedance-2.0-mini',
      type: 'video',
      video_capabilities: {
        supported_operations: ['image-to-video'],
        supported_resolutions: ['720p'],
        supported_aspect_ratios: ['9:16'],
        supported_durations_seconds: [5],
        input_limits: { image: { supported_sources: ['url'] } },
      },
      pricing: { video_token_pricing: { tiers: [] } },
    },
  ],
};

let catalog: Server;
let api: AuthTestApp;
let db: pg.Client;
let prisma: PrismaClient;
let as: ReturnType<typeof actAs>;

beforeAll(async () => {
  catalog = createServer((req, res) => {
    if (req.url === '/vercel/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(VERCEL_MODELS));
      return;
    }
    if (req.url?.startsWith('/api/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(CATALOG));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => catalog.listen(0, '127.0.0.1', resolve));
  const port = (catalog.address() as AddressInfo).port;
  db = await inspector();
  await resetDatabase(db);
  const admin = userAdmin();
  prisma = admin.prisma;
  const ids = await seedUsers(admin.users);
  await seedAiRegistry(prisma, { openrouterConfigured: false });
  api = await startAuthApp(
    {
      OPERATOR_EMAILS: emailOf('owner'),
      OPENROUTER_BASE_URL: `http://127.0.0.1:${String(port)}/api/v1`,
      AI_GATEWAY_BASE_URL: `http://127.0.0.1:${String(port)}/vercel/v1`,
    },
    { llmProviders: new Map([['mock', new MockLlmProvider({ providerKey: 'mock' })]]) },
  );
  as = actAs(api.baseUrl, await signInAll(api.baseUrl, ids));
});

afterAll(async () => {
  await api.close();
  await prisma.$disconnect();
  await db.end();
  await new Promise<void>((resolve) => {
    catalog.close(() => {
      resolve();
    });
  });
});

describe('model import (P1d)', () => {
  it('previews without writing, then imports a disabled model with its prices, audited', async () => {
    const body = { catalog: 'llm', modelKeys: ['acme/tiny-chat', 'acme/missing'], tier: 'economy' };
    expect(
      (await as('editor', 'POST', '/ai/models/import', { body: { ...body, apply: false } })).status,
    ).toBe(403);

    const preview = importAiModelsResponseSchema.parse(
      (await as('owner', 'POST', '/ai/models/import', { body: { ...body, apply: false } })).json,
    );
    expect(preview.applied).toBe(false);
    expect(preview.entries.map((e) => [e.modelKey, e.ok])).toEqual([
      ['acme/tiny-chat', true],
      ['acme/missing', false],
    ]);
    expect(preview.entries[0]?.summary).toContain('input_tokens = 0.0000001');
    expect(await prisma.aiModel.count({ where: { modelKey: 'acme/tiny-chat' } })).toBe(0);

    const applied = importAiModelsResponseSchema.parse(
      (await as('owner', 'POST', '/ai/models/import', { body: { ...body, apply: true } })).json,
    );
    expect(applied.entries.map((e) => [e.modelKey, e.action])).toEqual([
      ['acme/tiny-chat', 'created'],
      ['acme/missing', 'refused'],
    ]);
    const model = await prisma.aiModel.findFirstOrThrow({
      where: { modelKey: 'acme/tiny-chat' },
      include: { prices: true },
    });
    expect(model.status).toBe('disabled');
    expect(model.prices.map((p) => p.metric).sort()).toEqual(['input_tokens', 'output_tokens']);
    const event = await prisma.aiRegistryEvent.findFirstOrThrow({
      where: { action: 'model_imported', target: 'acme/tiny-chat' },
    });
    expect(event).toMatchObject({ source: 'api' });
    expect(event.actorId).not.toBeNull();
  });

  it('appends a price (operators only), never changing earlier rows', async () => {
    const model = await prisma.aiModel.findFirstOrThrow({ where: { modelKey: 'acme/tiny-chat' } });
    const price = {
      metric: 'request',
      usdPerUnit: '0.001',
      source: 'manual_estimate',
      sourceUrl: 'https://example.com/pricing',
    };
    expect(
      (await as('editor', 'POST', `/ai/models/${model.id}/prices`, { body: price })).status,
    ).toBe(403);
    const res = await as('owner', 'POST', `/ai/models/${model.id}/prices`, { body: price });
    expect(res.status).toBe(201);
    const dto = aiModelSchema.parse(res.json);
    expect(dto.activePrices.find((p) => p.metric === 'request')).toBeDefined();
    expect(await prisma.aiModelPrice.count({ where: { modelId: model.id } })).toBe(3);
    expect(
      await prisma.aiRegistryEvent.count({ where: { action: 'price_added', source: 'api' } }),
    ).toBe(1);
  });

  it('answers 502 when the catalog cannot be read', async () => {
    const res = await as('owner', 'POST', '/ai/models/import', {
      body: { catalog: 'video', modelKeys: ['acme/clip'], apply: false },
    });
    expect([res.status, (res.json as { error: { code: string } }).error.code]).toEqual([
      502,
      'CATALOG_UNAVAILABLE',
    ]);
  });
});

describe('Vercel AI Gateway import (P7a, P7b, P7c)', () => {
  it('imports text models from Vercel’s public list, disabled, with tiered prices from the API', async () => {
    const body = {
      gateway: 'vercel',
      catalog: 'llm',
      modelKeys: ['anthropic/claude-haiku-5.5', 'bytedance/seedream-5.5', 'acme/missing'],
      tier: 'economy',
    };
    const preview = importAiModelsResponseSchema.parse(
      (await as('owner', 'POST', '/ai/models/import', { body: { ...body, apply: false } })).json,
    );
    expect(preview.entries.map((e) => [e.modelKey, e.ok, e.reason])).toEqual([
      ['anthropic/claude-haiku-5.5', true, null],
      ['bytedance/seedream-5.5', false, 'not a text model (type image); P7a imports text only'],
      ['acme/missing', false, 'not in Vercel’s model list'],
    ]);
    expect(preview.entries[0]?.summary).toContain('input_tokens≥100001 = 0.0000005');

    const applied = importAiModelsResponseSchema.parse(
      (await as('owner', 'POST', '/ai/models/import', { body: { ...body, apply: true } })).json,
    );
    expect(applied.entries[0]?.action).toBe('created');
    const model = await prisma.aiModel.findFirstOrThrow({
      where: { modelKey: 'anthropic/claude-haiku-5.5', provider: { key: 'vercel' } },
      include: { prices: true, provider: true },
    });
    expect(model.status).toBe('disabled');
    expect(model.provider.kind).toBe('gateway');
    expect(
      model.prices
        .map((p) => [p.metric, p.minPromptTokens, p.source, p.unitPrice.toString()])
        .sort(),
    ).toEqual([
      ['input_tokens', 0, 'official_api', '1e-7'],
      ['input_tokens', 100001, 'official_api', '5e-7'],
      ['output_tokens', 0, 'official_api', '5e-7'],
    ]);
  });

  it('imports Seedream image models (P7b), disabled, with the listed per-image price', async () => {
    const body = {
      gateway: 'vercel',
      catalog: 'image',
      modelKeys: ['bytedance/seedream-5.5', 'openai/gpt-image-2'],
      tier: 'economy',
    };
    const preview = importAiModelsResponseSchema.parse(
      (await as('owner', 'POST', '/ai/models/import', { body: { ...body, apply: false } })).json,
    );
    expect(preview.entries.map((e) => [e.modelKey, e.ok])).toEqual([
      ['bytedance/seedream-5.5', true],
      ['openai/gpt-image-2', false],
    ]);
    expect(preview.entries[0]?.summary).toContain('output_images = 0.035');

    const applied = importAiModelsResponseSchema.parse(
      (await as('owner', 'POST', '/ai/models/import', { body: { ...body, apply: true } })).json,
    );
    expect(applied.entries[0]?.action).toBe('created');
    const model = await prisma.aiModel.findFirstOrThrow({
      where: { modelKey: 'bytedance/seedream-5.5', provider: { key: 'vercel' } },
      include: { prices: true, capabilities: true },
    });
    expect(model.status).toBe('disabled');
    expect(model.capabilities.map((c) => c.capability)).toContain('image_generation');
    expect(model.prices.map((p) => [p.metric, p.source, p.unitPrice.toString()])).toEqual([
      ['output_images', 'official_api', '0.035'],
    ]);
  });

  it('imports image-to-video models (P7c) with per-second prices and the inline-frame cap', async () => {
    const body = {
      gateway: 'vercel',
      catalog: 'video',
      modelKeys: ['spacexai/grok-imagine-video-1.5-lite', 'bytedance/seedance-2.0-mini'],
      tier: 'economy',
    };
    const preview = importAiModelsResponseSchema.parse(
      (await as('owner', 'POST', '/ai/models/import', { body: { ...body, apply: false } })).json,
    );
    expect(preview.entries.map((e) => [e.modelKey, e.ok])).toEqual([
      ['spacexai/grok-imagine-video-1.5-lite', true],
      ['bytedance/seedance-2.0-mini', false],
    ]);
    expect(preview.entries[1]?.reason).toContain('URL only');

    const applied = importAiModelsResponseSchema.parse(
      (await as('owner', 'POST', '/ai/models/import', { body: { ...body, apply: true } })).json,
    );
    expect(applied.entries[0]?.action).toBe('created');
    const model = await prisma.aiModel.findFirstOrThrow({
      where: { modelKey: 'spacexai/grok-imagine-video-1.5-lite', provider: { key: 'vercel' } },
      include: { prices: true, capabilities: true },
    });
    expect(model.status).toBe('disabled');
    expect(model.capabilities.map((c) => c.capability)).toContain('video_generation');
    expect(model.mediaConstraints).toMatchObject({ maxInlineFrameBytes: 204800 });
    expect(model.prices.map((p) => [p.metric, p.variant, p.unitPrice.toString()]).sort()).toEqual([
      ['output_video_seconds', '480p', '0.02'],
      ['output_video_seconds', '720p', '0.03'],
    ]);
  });

  it('refuses Vercel voice imports', async () => {
    const res = await as('owner', 'POST', '/ai/models/import', {
      body: { gateway: 'vercel', catalog: 'tts', modelKeys: ['openai/tts-1'], apply: false },
    });
    expect(res.status).toBe(422);
  });
});
