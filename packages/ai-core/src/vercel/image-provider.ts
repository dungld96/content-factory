import { z } from 'zod';

import type { GenerationContext } from '../capability.js';
import { ProviderError, ProviderErrorCode, ProviderErrorOutcome } from '../errors.js';
import {
  parseImageRequest,
  type GeneratedImage,
  type ImageAspectRatio,
  type ImageProvider,
  type ImageRequest,
  type ImageResult,
} from '../media.js';
import { callSignal } from '../mixroute/errors.js';
// Same model family, same documented limits and sizes as on MixRoute (P5 G8).
import { SEEDREAM_MAX_REFERENCES, SEEDREAM_SIZES } from '../mixroute/image-provider.js';
import { UsdAmount } from '../money.js';
import { VERCEL_PROVIDER_KEY, vercelHeaders, type VercelConfig } from './config.js';
import { vercelRejection } from './errors.js';
import { awaitVercelGenerationCost } from './generation-cost.js';

/**
 * Vercel AI Gateway image adapter (P7b; verification record
 * `docs/design/p7/vercel-ai-gateway-verification.md` §8). The OpenAI-compatible `/v1/images/*`
 * endpoints do not document sizes or reference images, so the adapter speaks the gateway's own
 * image protocol, the one `@ai-sdk/gateway` uses: `POST /v4/ai/image-model` with the model in the
 * `ai-model-id` header. Verified live for Seedream 5.5: an explicit `size` is honoured, reference
 * images go in `files`, `providerOptions.bytedance.watermark: false` removes the "AI generated"
 * mark, and the response carries the call's cost in `providerMetadata.gateway.cost`.
 *
 * Seedream only for now (other families take other options); one image per call, no seed. No
 * Seedream endpoint on Vercel offers zero data retention, so a ZDR request is refused unsent.
 */

/** The gateway protocol headers `@ai-sdk/gateway` 4.0.160 sends (verification record §7, §8). */
export const VERCEL_GATEWAY_PROTOCOL_VERSION = '0.0.1';
export const VERCEL_IMAGE_SPEC_VERSION = '4';

/** `<origin>/v4/ai/image-model`: same origin as the configured `/v1` base URL. */
export function vercelImageEndpoint(config: VercelConfig): string {
  return new URL('/v4/ai/image-model', config.baseUrl).toString();
}

export function vercelImageHeaders(config: VercelConfig, modelKey: string): Record<string, string> {
  return {
    ...vercelHeaders(config),
    'ai-gateway-protocol-version': VERCEL_GATEWAY_PROTOCOL_VERSION,
    'ai-gateway-auth-method': 'api-key',
    'ai-image-model-specification-version': VERCEL_IMAGE_SPEC_VERSION,
    'ai-model-id': modelKey,
  };
}

/** Image models this adapter can build a request for. */
export function isVercelSeedreamModel(modelKey: string): boolean {
  return /^bytedance\/seedream-/i.test(modelKey);
}

function notSent(message: string): ProviderError {
  return new ProviderError(ProviderErrorCode.INVALID_REQUEST, message, {
    outcome: ProviderErrorOutcome.NOT_SENT,
  });
}

/** Builds the `/v4/ai/image-model` body. Exported for contract tests. */
export function buildVercelImageBody(request: ImageRequest): Record<string, unknown> {
  if (!isVercelSeedreamModel(request.modelKey)) {
    throw notSent('Vercel images support Seedream models only for now');
  }
  if (request.dataPolicy?.zeroDataRetention) {
    throw notSent('Seedream on Vercel AI Gateway offers no zero-data-retention endpoint');
  }
  if (request.count !== 1) throw notSent('Seedream returns one image per call');
  if (request.seed !== undefined) throw notSent('Seedream does not take a seed');
  if (request.references.length > SEEDREAM_MAX_REFERENCES) {
    throw notSent(`Seedream takes at most ${String(SEEDREAM_MAX_REFERENCES)} reference images`);
  }
  const resolution = request.resolution ?? '2K';
  const sizes = (SEEDREAM_SIZES as Partial<Record<string, Record<ImageAspectRatio, string>>>)[
    resolution
  ];
  if (!sizes) throw notSent(`resolution ${resolution} is not supported`);
  const body: Record<string, unknown> = {
    prompt: request.prompt,
    n: 1,
    size: sizes[request.aspectRatio],
    providerOptions: { bytedance: { watermark: false } },
  };
  if (request.references.length > 0) {
    body['files'] = request.references.map((r) => ({
      type: 'file',
      mediaType: r.mimeType,
      data: Buffer.from(r.bytes).toString('base64'),
    }));
  }
  return body;
}

const costString = z.union([z.string(), z.number()]).nullish();

export const vercelImageResponseSchema = z.object({
  images: z.array(z.string()),
  warnings: z.array(z.unknown()).nullish(),
  providerMetadata: z
    .object({
      gateway: z
        .object({
          cost: costString,
          generationId: z.string().nullish(),
          routing: z.object({ canonicalSlug: z.string().nullish() }).loose().nullish(),
        })
        .loose()
        .nullish(),
    })
    .loose()
    .nullish(),
  usage: z
    .object({
      inputTokens: z.number().nullish(),
      outputTokens: z.number().nullish(),
      totalTokens: z.number().nullish(),
    })
    .nullish(),
});
export type VercelImageResponse = z.infer<typeof vercelImageResponseSchema>;

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** The image type from its first bytes (the response states none; live: PNG). */
function sniffImageType(bytes: Uint8Array): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    return 'image/webp';
  }
  return 'application/octet-stream'; // the caller's MIME check refuses it
}

/** `providerMetadata.gateway.cost` (USD), or `null` when absent or unreadable. */
export function vercelImageCostOf(body: VercelImageResponse): UsdAmount | null {
  const cost = body.providerMetadata?.gateway?.cost;
  if (cost === null || cost === undefined) return null;
  try {
    return UsdAmount.parse(cost);
  } catch {
    return null;
  }
}

export class VercelImageProvider implements ImageProvider {
  readonly providerKey = VERCEL_PROVIDER_KEY;
  readonly capability = 'image_generation' as const;
  private readonly endpoint: string;

  constructor(private readonly config: VercelConfig) {
    this.endpoint = vercelImageEndpoint(config);
  }

  async generate(
    input: ImageRequest,
    context: GenerationContext,
    signal: AbortSignal,
  ): Promise<ImageResult> {
    const request = parseImageRequest(input);
    const body = JSON.stringify(buildVercelImageBody(request));
    const combined = callSignal(signal, context.deadlineAt, this.config.timeoutMs);

    const started = performance.now();
    let response: Response;
    let raw: string;
    try {
      response = await fetch(this.endpoint, {
        method: 'POST',
        headers: vercelImageHeaders(this.config, request.modelKey),
        body,
        signal: combined,
        redirect: 'error',
      });
      raw = await response.text();
    } catch (error) {
      // The request may have reached the gateway and been charged: the outcome is unknown.
      throw new ProviderError(
        combined.aborted ? ProviderErrorCode.TIMEOUT : ProviderErrorCode.NETWORK,
        combined.aborted
          ? 'image request timed out or was aborted'
          : 'network error calling Vercel AI Gateway',
        { outcome: ProviderErrorOutcome.UNKNOWN, cause: error },
      );
    }
    const latencyMs = Math.round(performance.now() - started);
    if (!response.ok) throw vercelRejection(response, raw);
    return this.result(raw, latencyMs, request.references.length, signal);
  }

  private async result(
    raw: string,
    latencyMs: number,
    referenceCount: number,
    signal: AbortSignal,
  ): Promise<ImageResult> {
    let body: VercelImageResponse;
    try {
      const parsed = vercelImageResponseSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) throw parsed.error;
      body = parsed.data;
    } catch (cause) {
      throw new ProviderError(ProviderErrorCode.MALFORMED_RESPONSE, 'unparseable image response', {
        outcome: ProviderErrorOutcome.FAILED_AFTER_ACCEPTANCE,
        reportedCost: null,
        cause,
      });
    }
    const generationId = body.providerMetadata?.gateway?.generationId ?? undefined;
    // Live (2026-12-03): the cost is in the response; the generation lookup is the fallback.
    const reportedCost =
      vercelImageCostOf(body) ??
      (generationId === undefined
        ? null
        : ((await awaitVercelGenerationCost(this.config, generationId, signal))?.totalCost ??
          null));
    const failed = (code: ProviderErrorCode, message: string) =>
      new ProviderError(code, message, {
        outcome: ProviderErrorOutcome.FAILED_AFTER_ACCEPTANCE,
        reportedCost,
        ...(generationId === undefined ? {} : { providerRequestId: generationId }),
      });
    if (body.images.length === 0) throw failed(ProviderErrorCode.EMPTY_OUTPUT, 'no images');
    const images: GeneratedImage[] = [];
    for (const item of body.images) {
      const b64 = item.replace(/\s+/g, '');
      if (!BASE64.test(b64)) throw failed(ProviderErrorCode.MALFORMED_RESPONSE, 'not base64');
      const bytes = new Uint8Array(Buffer.from(b64, 'base64'));
      images.push({ declaredType: sniffImageType(bytes), bytes });
    }
    return {
      images,
      usage: {
        outputImages: images.length,
        inputImages: referenceCount,
        outputPixels: null, // set by the caller after decoding the images
        inputPixels: null,
        outputTokens: body.usage?.outputTokens ?? null,
        inputTokens: body.usage?.inputTokens ?? null,
      },
      reportedCost,
      providerRequestId: generationId ?? null,
      servedModel: body.providerMetadata?.gateway?.routing?.canonicalSlug ?? null,
      latencyMs,
    };
  }
}
