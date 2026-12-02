// Contract tests for the Vercel AI Gateway adapters (P7a) against a local HTTP fixture server: the
// real `fetch` path, request shape and headers, the cost lookup, and every response class.
//
// FIXTURES ARE DERIVED FROM THE DOCUMENTED SAMPLES (docs/design/p7/vercel-ai-gateway-verification.md,
// retrieved 2026-12-01), not recorded from live traffic. The first manual smoke run records real
// responses to extend them.
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { GenerationContext } from '../capability.js';
import { ProviderError, ProviderErrorCode, ProviderErrorOutcome } from '../errors.js';
import type { LlmRequest } from '../llm.js';
import type { ImageRequest, VideoRequest } from '../media.js';
import type { VercelConfig } from './config.js';
import { lookupVercelGenerationCost } from './generation-cost.js';
import { checkVercelKey } from './key-check.js';
import { buildVercelImageBody, VercelImageProvider } from './image-provider.js';
import { buildVercelChatBody, VercelLlmProvider } from './llm-provider.js';
import { buildVercelVideoBody, VercelVideoProvider } from './video-provider.js';
import { listVercelModels } from './model-list.js';

interface Scripted {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Record<string, string>;
  readonly delayMs?: number;
}
interface Received {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingMessage['headers'];
  readonly body: Record<string, unknown> | null;
}

const API_KEY = 'vck_0123456789abcdef0123456789abcdef';
let server: Server;
let baseUrl: string;
const script: Scripted[] = [];
const received: Received[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      received.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : null,
      });
      const next = script.shift() ?? { status: 500, body: { error: { message: 'unscripted' } } };
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(next.status, { 'content-type': 'application/json', ...next.headers });
        res.end(typeof next.body === 'string' ? next.body : JSON.stringify(next.body));
      }, next.delayMs ?? 0);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v1`;
});

afterAll(async () => {
  server.closeAllConnections();
  server.close();
  await once(server, 'close');
});

beforeEach(() => {
  script.length = 0;
  received.length = 0;
});

const config = (extra: Partial<VercelConfig> = {}): VercelConfig => ({
  apiKey: API_KEY,
  baseUrl,
  timeoutMs: 5_000,
  costLookup: { attempts: 3, delayMs: 1 },
  ...extra,
});

const context: GenerationContext = {
  projectId: '00000000-0000-7000-8000-000000000001',
  correlationId: 'corr-1',
  qualityTier: 'economy',
};

async function rejectionOf(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ProviderError);
    return error as ProviderError;
  }
  throw new Error('expected a rejection');
}

const SCRIPT_SCHEMA = { type: 'object', properties: { title: { type: 'string' } } };

const llmRequest: LlmRequest = {
  modelKey: 'google/gemini-3.5-flash-lite',
  messages: [
    { role: 'system', content: 'You write scripts.' },
    { role: 'user', content: 'A 30 s script about tea.' },
  ],
  maxOutputTokens: 800,
  temperature: 0.7,
  responseFormat: {
    type: 'json_schema',
    name: 'Script',
    schema: SCRIPT_SCHEMA,
    strict: true,
  },
};

/** The documented chat-completions sample shape; `id` is the generation id. */
const completion = {
  id: 'gen_01JABCDEF0123456789ABCDEFG',
  object: 'chat.completion',
  created: 1764547200,
  model: 'google/gemini-3.5-flash-lite',
  choices: [
    { index: 0, message: { role: 'assistant', content: '{"title":"Tea"}' }, finish_reason: 'stop' },
  ],
  usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
};

const generation = (totalCost: string | number) => ({
  data: { id: completion.id, total_cost: totalCost, provider_name: 'google', usage: 0.0001 },
});

describe('VercelLlmProvider', () => {
  const provider = (extra: Partial<VercelConfig> = {}) => new VercelLlmProvider(config(extra));

  it('sends an OpenAI chat completion with a bearer key, then reads the cost of the generation', async () => {
    script.push({ status: 200, body: completion }, { status: 200, body: generation('0.000111') });
    const result = await provider().complete(llmRequest, context, new AbortController().signal);

    const [call, lookup] = received;
    expect(call?.method).toBe('POST');
    expect(call?.url).toBe('/v1/chat/completions');
    expect(call?.headers['authorization']).toBe(`Bearer ${API_KEY}`);
    expect(call?.body).toEqual({
      model: 'google/gemini-3.5-flash-lite',
      messages: llmRequest.messages,
      max_tokens: 800,
      stream: false,
      temperature: 0.7,
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'Script', strict: true, schema: SCRIPT_SCHEMA },
      },
    });
    // No provider order or fallback models (decision V7).
    expect(call?.body).not.toHaveProperty('providerOptions');
    expect(lookup?.method).toBe('GET');
    expect(lookup?.url).toBe(`/v1/generation?id=${completion.id}`);
    expect(lookup?.headers['authorization']).toBe(`Bearer ${API_KEY}`);

    expect(result).toMatchObject({
      text: '{"title":"Tea"}',
      providerRequestId: completion.id,
      servedModel: 'google/gemini-3.5-flash-lite',
      usage: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 0, reasoningTokens: 0 },
    });
    expect(result.reportedCost?.toString()).toBe('0.000111');
  });

  it('reads the cost from usage.cost when the response carries it (live 2026-12-01), without a lookup', async () => {
    // Shape recorded from a live call: usage also carries market_cost, gateway_cost, cost_details.
    script.push({
      status: 200,
      body: {
        ...completion,
        generationId: completion.id,
        usage: {
          prompt_tokens: 23,
          completion_tokens: 5,
          total_tokens: 28,
          cost: 0.0002205,
          is_byok: false,
          market_cost: 0.0002205,
          gateway_cost: 0.0002205,
        },
      },
    });
    const result = await provider().complete(llmRequest, context, new AbortController().signal);
    expect(received).toHaveLength(1);
    expect(result.reportedCost?.toString()).toBe('0.0002205');
    expect(result.usage).toMatchObject({ inputTokens: 23, outputTokens: 5 });
  });

  it('retries the cost lookup while the usage event is not ready, then reports the cost', async () => {
    script.push(
      { status: 200, body: completion },
      { status: 404, body: { error: { message: 'Usage event not found', type: 'not_found' } } },
      { status: 200, body: generation(0.0005) },
    );
    const result = await provider().complete(llmRequest, context, new AbortController().signal);
    expect(received.filter((r) => r.url?.startsWith('/v1/generation'))).toHaveLength(2);
    expect(result.reportedCost?.toString()).toBe('0.0005');
  });

  it('leaves the cost unknown (null, never zero) when the lookup never answers in time', async () => {
    const notFound = { status: 404, body: { error: { message: 'Usage event not found' } } };
    script.push({ status: 200, body: completion }, notFound, notFound, notFound);
    const result = await provider().complete(llmRequest, context, new AbortController().signal);
    expect(received.filter((r) => r.url?.startsWith('/v1/generation'))).toHaveLength(3);
    expect(result.reportedCost).toBeNull();
    expect(result.text).toBe('{"title":"Tea"}');
  });

  it('asks for zero data retention and no prompt training when the route requires it (V5)', () => {
    const body = buildVercelChatBody({ ...llmRequest, dataPolicy: { zeroDataRetention: true } });
    expect(body['providerOptions']).toEqual({
      gateway: { zeroDataRetention: true, disallowPromptTraining: true },
    });
  });

  it.each([
    [
      401,
      { error: { message: 'Invalid API key', type: 'authentication_error' } },
      'AUTHENTICATION',
    ],
    [
      402,
      { error: { message: 'Budget exhausted', type: 'quota_for_entity_exceeded' } },
      'PROVIDER_BUDGET_EXCEEDED',
    ],
    [402, { error: { message: 'No credits' } }, 'PROVIDER_BUDGET_EXCEEDED'],
    [403, { error: { message: 'ZDR requires a paid plan' } }, 'PERMISSION_DENIED'],
    [
      400,
      { error: { message: 'No ZDR providers', type: 'no_zdr_providers_available' } },
      'INVALID_REQUEST',
    ],
    [404, { error: { message: 'Model not found' } }, 'MODEL_NOT_FOUND'],
    [503, '<html>unavailable</html>', 'PROVIDER_UNAVAILABLE'],
    [500, { error: { message: 'internal' } }, 'PROVIDER_ERROR'],
  ] as const)('maps HTTP %i to %s… (%s)', async (status, body, code) => {
    script.push({ status, body });
    const error = await rejectionOf(
      provider().complete(llmRequest, context, new AbortController().signal),
    );
    expect(error.code).toBe(code);
    expect(error.outcome).toBe(ProviderErrorOutcome.REJECTED);
    expect(error.httpStatus).toBe(status);
    // A rejected call has no generation to look up.
    expect(received).toHaveLength(1);
  });

  it('keeps retry-after on 429', async () => {
    script.push({
      status: 429,
      body: { error: { message: 'Rate limit exceeded', type: 'rate_limit_exceeded' } },
      headers: { 'retry-after': '7' },
    });
    const error = await rejectionOf(
      provider().complete(llmRequest, context, new AbortController().signal),
    );
    expect(error.code).toBe(ProviderErrorCode.RATE_LIMITED);
    expect(error.retryAfterMs).toBe(7_000);
  });

  it('reports a timeout after sending as outcome unknown (it may be charged)', async () => {
    script.push({ status: 200, body: completion, delayMs: 500 });
    const error = await rejectionOf(
      provider({ timeoutMs: 50 }).complete(llmRequest, context, new AbortController().signal),
    );
    expect(error.code).toBe(ProviderErrorCode.TIMEOUT);
    expect(error.outcome).toBe(ProviderErrorOutcome.UNKNOWN);
  });

  it('refuses a malformed body and an empty completion', async () => {
    script.push({ status: 200, body: 'not json' });
    expect(
      (await rejectionOf(provider().complete(llmRequest, context, new AbortController().signal)))
        .code,
    ).toBe(ProviderErrorCode.MALFORMED_RESPONSE);

    script.push(
      {
        status: 200,
        body: {
          ...completion,
          choices: [{ index: 0, message: { content: '' }, finish_reason: 'stop' }],
        },
      },
      { status: 200, body: generation('0.00001') },
    );
    const empty = await rejectionOf(
      provider().complete(llmRequest, context, new AbortController().signal),
    );
    expect(empty.code).toBe(ProviderErrorCode.EMPTY_OUTPUT);
    // The call was charged: its reported cost travels with the error.
    expect(empty.reportedCost?.toString()).toBe('0.00001');
  });
});

describe('lookupVercelGenerationCost', () => {
  it('returns null (unknown) for a body without a cost, never zero', async () => {
    script.push({ status: 200, body: { data: { id: 'gen_x' } } });
    expect(await lookupVercelGenerationCost(config(), 'gen_x')).toBeNull();
  });
});

describe('checkVercelKey', () => {
  it('reads the credit balance with GET /credits', async () => {
    script.push({ status: 200, body: { balance: '95.50', total_used: '4.50' } });
    const result = await checkVercelKey(config());
    expect(received[0]?.url).toBe('/v1/credits');
    expect(received[0]?.headers['authorization']).toBe(`Bearer ${API_KEY}`);
    expect(result).toEqual({
      result: 'valid',
      httpStatus: 200,
      limitRemaining: 95.5,
      usage: 4.5,
      isFreeTier: null,
    });
  });

  it('reports a rejected key and an unreachable gateway', async () => {
    script.push({ status: 401, body: { error: { message: 'Invalid API key' } } });
    expect((await checkVercelKey(config())).result).toBe('rejected');
    script.push({ status: 503, body: 'down' });
    expect((await checkVercelKey(config())).result).toBe('unreachable');
  });
});

describe('listVercelModels', () => {
  it('reads the public model list with prices and skips entries it cannot parse', async () => {
    script.push({
      status: 200,
      body: {
        object: 'list',
        data: [
          {
            id: 'anthropic/claude-haiku-5.5',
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
              input_cache_read: '0.00000001',
              web_search: '10',
            },
          },
          { id: 'bytedance/seedream-5.5', type: 'image', pricing: { image: '0.035' } },
          { name: 'no id' },
        ],
      },
    });
    const models = await listVercelModels(config());
    // Public endpoint: no credential is sent.
    expect(received[0]?.headers['authorization']).toBeUndefined();
    expect(models.map((m) => m.id)).toEqual([
      'anthropic/claude-haiku-5.5',
      'bytedance/seedream-5.5',
    ]);
    expect(models[0]?.pricing?.input_tiers?.[1]).toEqual({ cost: '0.0000005', min: 100001 });
  });
});

// ------------------------------------------------------------------------------------ image
// Shapes recorded from the live Seedream 5.5 calls of 2026-12-03 (verification record §8); the
// image bytes are replaced by a 1×1 PNG.

const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const imageRequest: ImageRequest = {
  modelKey: 'bytedance/seedream-5.5',
  prompt: 'A cup of green tea on a wooden table',
  aspectRatio: '9:16',
  resolution: '2K',
  count: 1,
  references: [{ mimeType: 'image/png', bytes: new Uint8Array(Buffer.from(PNG_B64, 'base64')) }],
};

const imageResponse = {
  images: [PNG_B64],
  warnings: [],
  providerMetadata: {
    gateway: {
      routing: {
        originalModelId: 'bytedance/seedream-5.5',
        resolvedProvider: 'bytedance',
        canonicalSlug: 'bytedance/seedream-5.5',
        finalProvider: 'bytedance',
      },
      cost: '0.028',
      marketCost: '0.028',
      gatewayCost: '0.028',
      generationId: 'gen_01M8VX5ZFRFBAX8Z8W4S08JXZJ',
    },
  },
  usage: { outputTokens: 8100, totalTokens: 8100 },
};

describe('buildVercelImageBody', () => {
  it('sends an explicit size, the references as files and no watermark', () => {
    expect(buildVercelImageBody(imageRequest)).toEqual({
      prompt: imageRequest.prompt,
      n: 1,
      size: '1152x2048',
      providerOptions: { bytedance: { watermark: false } },
      files: [{ type: 'file', mediaType: 'image/png', data: PNG_B64 }],
    });
  });

  it.each([
    [{ modelKey: 'openai/gpt-image-2' }, 'Seedream models only'],
    [{ dataPolicy: { zeroDataRetention: true } }, 'zero-data-retention'],
    [{ count: 2 }, 'one image per call'],
    [{ seed: 7 }, 'seed'],
  ] as const)('refuses %o before sending', (change, message) => {
    const error = (() => {
      try {
        buildVercelImageBody({ ...imageRequest, ...change });
      } catch (e) {
        return e as ProviderError;
      }
      throw new Error('expected a refusal');
    })();
    expect(error.code).toBe(ProviderErrorCode.INVALID_REQUEST);
    expect(error.outcome).toBe(ProviderErrorOutcome.NOT_SENT);
    expect(error.message).toContain(message);
  });
});

describe('VercelImageProvider', () => {
  it('posts to /v4/ai/image-model with the gateway headers and reads the reported cost', async () => {
    script.push({ status: 200, body: imageResponse });
    const result = await new VercelImageProvider(config()).generate(
      imageRequest,
      context,
      new AbortController().signal,
    );
    expect(received).toHaveLength(1); // the cost came in the response: no lookup
    const [call] = received;
    expect(call?.method).toBe('POST');
    expect(call?.url).toBe('/v4/ai/image-model');
    expect(call?.headers['authorization']).toBe(`Bearer ${API_KEY}`);
    expect(call?.headers['ai-model-id']).toBe('bytedance/seedream-5.5');
    expect(call?.headers['ai-image-model-specification-version']).toBe('4');
    expect(call?.headers['ai-gateway-protocol-version']).toBe('0.0.1');
    expect(call?.headers['ai-gateway-auth-method']).toBe('api-key');
    expect(call?.body).toMatchObject({ size: '1152x2048', n: 1 });
    expect(result.images).toHaveLength(1);
    expect(result.images[0]?.declaredType).toBe('image/png');
    expect(result.reportedCost?.toString()).toBe('0.028');
    expect(result.providerRequestId).toBe('gen_01M8VX5ZFRFBAX8Z8W4S08JXZJ');
    expect(result.servedModel).toBe('bytedance/seedream-5.5');
    expect(result.usage).toMatchObject({ outputImages: 1, inputImages: 1, outputTokens: 8100 });
  });

  it('falls back to the generation lookup when the response has no cost', async () => {
    const noCost = structuredClone(imageResponse) as Record<string, unknown>;
    delete (noCost['providerMetadata'] as { gateway: Record<string, unknown> }).gateway['cost'];
    script.push(
      { status: 200, body: noCost },
      { status: 200, body: { data: { id: 'gen_01M8VX5ZFRFBAX8Z8W4S08JXZJ', total_cost: 0.028 } } },
    );
    const result = await new VercelImageProvider(config()).generate(
      imageRequest,
      context,
      new AbortController().signal,
    );
    expect(received[1]?.url).toBe('/v1/generation?id=gen_01M8VX5ZFRFBAX8Z8W4S08JXZJ');
    expect(result.reportedCost?.toString()).toBe('0.028');
  });

  it('maps the live free-tier refusal (403 RestrictedModelsError) to a permission error', async () => {
    script.push({
      status: 403,
      body: {
        error: {
          message: 'Free tier users do not have access to this model.',
          type: 'no_providers_available',
          param: { statusCode: 403, name: 'RestrictedModelsError' },
        },
        providerMetadata: { gateway: { generationId: 'gen_01M8VWPBEH8F0TYJPGR1FK7EXS' } },
      },
    });
    const error = await rejectionOf(
      new VercelImageProvider(config()).generate(
        imageRequest,
        context,
        new AbortController().signal,
      ),
    );
    expect(error.code).toBe(ProviderErrorCode.PERMISSION_DENIED);
    expect(error.outcome).toBe(ProviderErrorOutcome.REJECTED);
  });

  it('treats an empty image list as a failure after acceptance, keeping the cost', async () => {
    script.push({ status: 200, body: { ...imageResponse, images: [] } });
    const error = await rejectionOf(
      new VercelImageProvider(config()).generate(
        imageRequest,
        context,
        new AbortController().signal,
      ),
    );
    expect(error.code).toBe(ProviderErrorCode.EMPTY_OUTPUT);
    expect(error.outcome).toBe(ProviderErrorOutcome.FAILED_AFTER_ACCEPTANCE);
    expect(error.reportedCost?.toString()).toBe('0.028');
  });
});

// ------------------------------------------------------------------------------------ video
// Shapes recorded from the live Grok Imagine Video 1.5 Lite call of 2026-12-03 (verification
// record §10).

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

const videoRequest: VideoRequest = {
  modelKey: 'spacexai/grok-imagine-video-1.5-lite',
  prompt: 'Slow push-in on the desk',
  durationSeconds: 5,
  resolution: '720p',
  aspectRatio: '9:16',
  generateAudio: false,
  firstFrame: { mimeType: 'image/jpeg', bytes: JPEG },
};

const operation = { gatewayJobId: 'job_01M8VYXJ7F5NSHH5ED2ACS0A1T' };
const jobId = `spacexai/grok-imagine-video-1.5-lite ${JSON.stringify(operation)}`;
const started = {
  operation,
  providerMetadata: {
    gateway: { asyncJob: { jobId: operation.gatewayJobId, status: 'queued' } },
  },
  warnings: [],
};
const pending = {
  status: 'pending',
  providerMetadata: { gateway: { asyncJob: { attempts: 1, status: 'running' } } },
};
const completed = (video: Record<string, unknown>) => ({
  status: 'completed',
  videos: [video],
  warnings: [],
  providerMetadata: {
    gateway: {
      asyncJob: { status: 'completed', result: { expiresAt: 1796321150140 } },
      generationId: 'gen_01M8VYXJ7FXF7BD1QG7AMA8GAT',
    },
  },
});
const MP4_URL = 'https://vidgen.x.ai/xai-vidgen-bucket/xai-video-1.mp4';

describe('buildVercelVideoBody', () => {
  it('sends the landscape resolution string, the ratio and the frame as base64', () => {
    expect(buildVercelVideoBody(videoRequest)).toEqual({
      prompt: videoRequest.prompt,
      n: 1,
      aspectRatio: '9:16',
      resolution: '1280x720',
      duration: 5,
      generateAudio: false,
      image: {
        type: 'file',
        mediaType: 'image/jpeg',
        data: Buffer.from(JPEG).toString('base64'),
      },
    });
  });
});

describe('VercelVideoProvider', () => {
  const provider = () => new VercelVideoProvider(config());
  const signal = () => new AbortController().signal;

  it('starts the job with the gateway headers and keeps the model with the operation', async () => {
    script.push({ status: 202, body: started });
    const state = await provider().submit(videoRequest, context, signal());
    const [call] = received;
    expect(call?.url).toBe('/v4/ai/video-model/start');
    expect(call?.headers['ai-model-id']).toBe('spacexai/grok-imagine-video-1.5-lite');
    expect(call?.headers['ai-video-model-specification-version']).toBe('4');
    expect(call?.headers['ai-gateway-protocol-version']).toBe('0.0.1');
    expect(state).toMatchObject({ providerJobId: jobId, status: 'pending', outputCount: 0 });
    expect(state.providerJobId.length).toBeLessThanOrEqual(200);
  });

  it('refuses a start request over 300 KiB before sending', async () => {
    const big = {
      ...videoRequest,
      firstFrame: { mimeType: 'image/jpeg' as const, bytes: new Uint8Array(240 * 1024) },
    };
    const error = await rejectionOf(provider().submit(big, context, signal()));
    expect(error.code).toBe(ProviderErrorCode.INVALID_REQUEST);
    expect(error.outcome).toBe(ProviderErrorOutcome.NOT_SENT);
    expect(received).toHaveLength(0);
  });

  it('polls with the stored operation; pending reads as running', async () => {
    script.push({ status: 200, body: pending });
    const state = await provider().poll(jobId, context, signal());
    expect(received[0]?.url).toBe('/v4/ai/video-model/status');
    expect(received[0]?.body).toEqual({ operation });
    expect(received[0]?.headers['ai-model-id']).toBe('spacexai/grok-imagine-video-1.5-lite');
    expect(state.status).toBe('running');
  });

  it('reads the cost from the generation lookup once completed', async () => {
    script.push(
      { status: 200, body: completed({ type: 'url', url: MP4_URL, mediaType: 'video/mp4' }) },
      { status: 200, body: { data: { id: 'gen_01M8VYXJ7FXF7BD1QG7AMA8GAT', total_cost: 0.11 } } },
    );
    const state = await provider().poll(jobId, context, signal());
    expect(received[1]?.url).toBe('/v1/generation?id=gen_01M8VYXJ7FXF7BD1QG7AMA8GAT');
    expect(state).toMatchObject({ status: 'completed', outputCount: 1 });
    expect(state.reportedCost?.toString()).toBe('0.11');
    expect(state.expiresAt?.getTime()).toBe(1796321150140);
  });

  it('maps error and cancelled', async () => {
    script.push(
      { status: 200, body: { status: 'error', error: 'moderation' } },
      { status: 200, body: { status: 'cancelled' } },
    );
    expect(await provider().poll(jobId, context, signal())).toMatchObject({
      status: 'failed',
      error: 'moderation',
    });
    expect((await provider().poll(jobId, context, signal())).status).toBe('cancelled');
  });

  it('downloads a base64 video from the status, and refuses a non-https URL', async () => {
    const mp4 = Buffer.from('fake mp4 bytes');
    script.push({
      status: 200,
      body: completed({ type: 'base64', data: mp4.toString('base64'), mediaType: 'video/mp4' }),
    });
    const download = await provider().download(jobId, 0, context, signal());
    const chunks: Uint8Array[] = [];
    for await (const chunk of download.body) chunks.push(chunk);
    expect(Buffer.concat(chunks).toString()).toBe('fake mp4 bytes');
    expect(download.contentType).toBe('video/mp4');

    script.push({ status: 200, body: completed({ type: 'url', url: 'http://insecure/x.mp4' }) });
    const error = await rejectionOf(provider().download(jobId, 0, context, signal()));
    expect(error.code).toBe(ProviderErrorCode.MALFORMED_RESPONSE);
  });

  it('refuses a provider job id it did not write', async () => {
    const error = await rejectionOf(provider().poll('not-ours', context, signal()));
    expect(error.outcome).toBe(ProviderErrorOutcome.NOT_SENT);
    expect(received).toHaveLength(0);
  });
});
