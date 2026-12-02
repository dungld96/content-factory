import { Readable } from 'node:stream';

import { z } from 'zod';

import type { GenerationContext } from '../capability.js';
import { ProviderError, ProviderErrorCode, ProviderErrorOutcome } from '../errors.js';
import {
  parseVideoRequest,
  VideoJobStatus,
  type VideoDownload,
  type VideoJobState,
  type VideoProvider,
  type VideoRequest,
  type VideoResolution,
} from '../media.js';
import { callSignal } from '../mixroute/errors.js';
import { UsdAmount } from '../money.js';
import { VERCEL_PROVIDER_KEY, vercelHeaders, type VercelConfig } from './config.js';
import { vercelRejection } from './errors.js';
import { awaitVercelGenerationCost } from './generation-cost.js';
import { VERCEL_GATEWAY_PROTOCOL_VERSION } from './image-provider.js';

/**
 * Vercel AI Gateway video adapter (P7c, decisions C1–C9; verification record
 * `docs/design/p7/vercel-ai-gateway-verification.md` §7, §10). The gateway's own async protocol,
 * as `@ai-sdk/gateway` uses it: `POST /v4/ai/video-model/start` returns an opaque `operation`
 * (live: `{ gatewayJobId }`), stored with the model key as the provider job id; `POST
 * /v4/ai/video-model/status { operation }` reports `pending` | `completed` (with `videos`) |
 * `error` | `cancelled`. The first frame goes inline as base64 (C2): the start request is
 * capped at 300 KiB, so the worker prepares the keyframe to fit before calling. Never retries,
 * never logs. ZDR is not offered for video (ZDR rejects async jobs, C6): routes enforce it.
 */

export const VERCEL_VIDEO_SPEC_VERSION = '4';
/** Vercel persists the start request and refuses it above 300 KiB (413, "use hosted URLs"). */
export const VERCEL_VIDEO_START_MAX_BYTES = 300 * 1024;
/**
 * Default `maxInlineFrameBytes` for Vercel video models (C2): base64 grows 4/3, so 200 KiB of
 * JPEG is ~267 KiB, leaving room for the prompt and fields.
 */
export const VERCEL_INLINE_FRAME_MAX_BYTES = 200 * 1024;

/**
 * The standard `resolution` field takes landscape `WxH` only (Vercel's docs; live: `720x1280`
 * was ignored and the 480p default used). The aspect ratio goes in `aspectRatio`.
 */
export const VERCEL_VIDEO_RESOLUTION: Readonly<Record<VideoResolution, string>> = {
  '480p': '854x480',
  '720p': '1280x720',
  '1080p': '1920x1080',
};

/** The provider job id is the operation's JSON; it must fit `provider_job_id` (200). */
const MAX_JOB_ID_CHARS = 200;

export function vercelVideoUrl(config: VercelConfig, path: '/start' | '/status'): string {
  return new URL(`/v4/ai/video-model${path}`, config.baseUrl).toString();
}

function headers(config: VercelConfig, modelKey: string): Record<string, string> {
  return {
    ...vercelHeaders(config),
    'ai-gateway-protocol-version': VERCEL_GATEWAY_PROTOCOL_VERSION,
    'ai-gateway-auth-method': 'api-key',
    'ai-video-model-specification-version': VERCEL_VIDEO_SPEC_VERSION,
    'ai-model-id': modelKey,
  };
}

function notSent(message: string): ProviderError {
  return new ProviderError(ProviderErrorCode.INVALID_REQUEST, message, {
    outcome: ProviderErrorOutcome.NOT_SENT,
  });
}

/** Builds the start body. Exported for contract tests. */
export function buildVercelVideoBody(request: VideoRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    prompt: request.prompt,
    n: 1,
    aspectRatio: request.aspectRatio,
    resolution: VERCEL_VIDEO_RESOLUTION[request.resolution],
    duration: request.durationSeconds,
    generateAudio: request.generateAudio,
  };
  if (request.seed !== undefined) body['seed'] = request.seed;
  if (request.firstFrame) {
    body['image'] = {
      type: 'file',
      mediaType: request.firstFrame.mimeType,
      data: Buffer.from(request.firstFrame.bytes).toString('base64'),
    };
  }
  return body;
}

const videoSchema = z.union([
  z.object({ type: z.literal('url'), url: z.string(), mediaType: z.string().optional() }),
  z.object({ type: z.literal('base64'), data: z.string(), mediaType: z.string().optional() }),
  z.object({ type: z.literal('uploaded'), mediaType: z.string().optional() }),
]);

const gatewayMetadataSchema = z
  .object({
    gateway: z
      .object({
        generationId: z.string().nullish(),
        cost: z.union([z.string(), z.number()]).nullish(),
        asyncJob: z
          .object({
            result: z.object({ expiresAt: z.number().nullish() }).loose().nullish(),
          })
          .loose()
          .nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose()
  .nullish();

export const vercelVideoStartSchema = z.object({
  operation: z.unknown(),
  providerMetadata: gatewayMetadataSchema,
});

export const vercelVideoStatusSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('pending'), providerMetadata: gatewayMetadataSchema }),
  z.object({
    status: z.literal('completed'),
    videos: z.array(videoSchema),
    providerMetadata: gatewayMetadataSchema,
  }),
  z.object({
    status: z.literal('error'),
    error: z.string(),
    providerMetadata: gatewayMetadataSchema,
  }),
  z.object({ status: z.literal('cancelled'), providerMetadata: gatewayMetadataSchema }),
]);
export type VercelVideoStatus = z.infer<typeof vercelVideoStatusSchema>;

/** The stored operation JSON back to the object; refuses anything that is not our JSON. */
function operationOf(operationJson: string): unknown {
  try {
    if (operationJson.length > MAX_JOB_ID_CHARS) throw new Error('too long');
    return JSON.parse(operationJson) as unknown;
  } catch {
    throw notSent('invalid provider job id');
  }
}

function costOf(value: string | number | null | undefined): UsdAmount | null {
  if (value === null || value === undefined) return null;
  try {
    return UsdAmount.parse(value);
  } catch {
    return null;
  }
}

export class VercelVideoProvider implements VideoProvider {
  readonly providerKey = VERCEL_PROVIDER_KEY;
  readonly capability = 'video_generation' as const;

  constructor(private readonly config: VercelConfig) {}

  async submit(
    input: VideoRequest,
    context: GenerationContext,
    signal: AbortSignal,
  ): Promise<VideoJobState> {
    const request = parseVideoRequest(input);
    const body = JSON.stringify(buildVercelVideoBody(request));
    if (Buffer.byteLength(body) > VERCEL_VIDEO_START_MAX_BYTES) {
      throw notSent(
        `the start request is ${String(Buffer.byteLength(body))} bytes; Vercel accepts at most ${String(VERCEL_VIDEO_START_MAX_BYTES)} (prepare the first frame smaller)`,
      );
    }
    const combined = callSignal(signal, context.deadlineAt, this.config.timeoutMs);
    let response: Response;
    let raw: string;
    try {
      response = await fetch(vercelVideoUrl(this.config, '/start'), {
        method: 'POST',
        headers: headers(this.config, request.modelKey),
        body,
        signal: combined,
        redirect: 'error',
      });
      raw = await response.text();
    } catch (error) {
      // The job may have been accepted (and will be charged): never resubmit blindly.
      throw new ProviderError(
        combined.aborted ? ProviderErrorCode.TIMEOUT : ProviderErrorCode.NETWORK,
        combined.aborted ? 'video start timed out or was aborted' : 'network error calling Vercel',
        { outcome: ProviderErrorOutcome.UNKNOWN, cause: error },
      );
    }
    if (!response.ok) throw vercelRejection(response, raw);
    let operation: unknown;
    try {
      operation = vercelVideoStartSchema.parse(JSON.parse(raw)).operation;
    } catch (cause) {
      throw new ProviderError(ProviderErrorCode.MALFORMED_RESPONSE, 'unparseable video start', {
        outcome: ProviderErrorOutcome.UNKNOWN,
        cause,
      });
    }
    const providerJobId = encodeJobId(request.modelKey, JSON.stringify(operation ?? null));
    if (operation === undefined || operation === null || providerJobId.length > MAX_JOB_ID_CHARS) {
      // Accepted, but the job cannot be tracked: it may still be charged.
      throw new ProviderError(ProviderErrorCode.MALFORMED_RESPONSE, 'untrackable video operation', {
        outcome: ProviderErrorOutcome.UNKNOWN,
      });
    }
    return {
      providerJobId,
      status: VideoJobStatus.PENDING,
      error: null,
      reportedCost: null,
      outputCount: 0,
      expiresAt: null,
    };
  }

  async poll(
    providerJobId: string,
    context: GenerationContext,
    signal: AbortSignal,
  ): Promise<VideoJobState> {
    const status = await this.status(providerJobId, context, signal);
    const gateway = status.body.providerMetadata?.gateway;
    switch (status.body.status) {
      case 'pending':
        return this.state(providerJobId, VideoJobStatus.RUNNING);
      case 'cancelled':
        return this.state(providerJobId, VideoJobStatus.CANCELLED);
      case 'error':
        return {
          ...this.state(providerJobId, VideoJobStatus.FAILED),
          error: status.body.error.slice(0, 500),
        };
      case 'completed': {
        // Live (2026-12-03): no cost in the status; the generation lookup has it at completion.
        const generationId = gateway?.generationId ?? undefined;
        const reportedCost =
          costOf(gateway?.cost) ??
          (generationId === undefined
            ? null
            : ((await awaitVercelGenerationCost(this.config, generationId, signal))?.totalCost ??
              null));
        const expiresAt = gateway?.asyncJob?.result?.expiresAt;
        return {
          providerJobId,
          status: VideoJobStatus.COMPLETED,
          error: null,
          reportedCost,
          outputCount: status.body.videos.length,
          expiresAt: typeof expiresAt === 'number' ? new Date(expiresAt) : null,
        };
      }
    }
  }

  async download(
    providerJobId: string,
    index: number,
    context: GenerationContext,
    signal: AbortSignal,
  ): Promise<VideoDownload> {
    if (!Number.isSafeInteger(index) || index < 0) throw notSent('invalid output index');
    const status = await this.status(providerJobId, context, signal);
    if (status.body.status !== 'completed') {
      throw new ProviderError(ProviderErrorCode.PROVIDER_ERROR, 'the video is not ready', {
        outcome: ProviderErrorOutcome.NOT_SENT,
      });
    }
    const video = status.body.videos[index];
    if (!video) throw notSent('no video at that index');
    if (video.type === 'base64') {
      const bytes = new Uint8Array(Buffer.from(video.data, 'base64'));
      return {
        contentType: video.mediaType ?? null,
        contentLength: bytes.byteLength,
        body: Readable.from([bytes]),
      };
    }
    if (video.type !== 'url' || !video.url.startsWith('https://')) {
      throw new ProviderError(ProviderErrorCode.MALFORMED_RESPONSE, 'no downloadable video', {
        outcome: ProviderErrorOutcome.FAILED_AFTER_ACCEPTANCE,
      });
    }
    // The URL is the upstream provider's (live: vidgen.x.ai): never send the gateway key to it.
    const combined = callSignal(signal, context.deadlineAt, this.config.timeoutMs);
    let response: Response;
    try {
      response = await fetch(video.url, { signal: combined, redirect: 'follow' });
    } catch (error) {
      throw new ProviderError(
        combined.aborted ? ProviderErrorCode.TIMEOUT : ProviderErrorCode.NETWORK,
        'could not download the video',
        { outcome: ProviderErrorOutcome.NOT_SENT, cause: error },
      );
    }
    if (!response.ok || !response.body) {
      throw new ProviderError(
        ProviderErrorCode.PROVIDER_ERROR,
        `video download HTTP ${String(response.status)}`,
        { outcome: ProviderErrorOutcome.NOT_SENT, httpStatus: response.status },
      );
    }
    const length = Number(response.headers.get('content-length'));
    return {
      contentType: response.headers.get('content-type') ?? video.mediaType ?? null,
      contentLength: Number.isSafeInteger(length) && length > 0 ? length : null,
      body: response.body,
    };
  }

  private state(providerJobId: string, status: VideoJobStatus): VideoJobState {
    return {
      providerJobId,
      status,
      error: null,
      reportedCost: null,
      outputCount: 0,
      expiresAt: null,
    };
  }

  private async status(
    providerJobId: string,
    context: GenerationContext,
    signal: AbortSignal,
  ): Promise<{ body: VercelVideoStatus }> {
    const { modelKey, operationJson } = decodeJobId(providerJobId);
    const operation = operationOf(operationJson);
    const combined = callSignal(signal, context.deadlineAt, this.config.timeoutMs);
    let response: Response;
    let raw: string;
    try {
      response = await fetch(vercelVideoUrl(this.config, '/status'), {
        method: 'POST',
        headers: headers(this.config, modelKey),
        body: JSON.stringify({ operation }),
        signal: combined,
        redirect: 'error',
      });
      raw = await response.text();
    } catch (error) {
      // A status read costs nothing: the caller may simply poll again.
      throw new ProviderError(
        combined.aborted ? ProviderErrorCode.TIMEOUT : ProviderErrorCode.NETWORK,
        'could not read the video job status',
        { outcome: ProviderErrorOutcome.NOT_SENT, cause: error },
      );
    }
    if (!response.ok) throw vercelRejection(response, raw);
    try {
      return { body: vercelVideoStatusSchema.parse(JSON.parse(raw)) };
    } catch (cause) {
      throw new ProviderError(ProviderErrorCode.MALFORMED_RESPONSE, 'unparseable video status', {
        outcome: ProviderErrorOutcome.NOT_SENT,
        cause,
      });
    }
  }
}

/**
 * The status call needs the model id in a header, and `poll(providerJobId)` gets only the id: the
 * stored id is `<modelKey> <operation JSON>` (model keys have no spaces).
 */
export function encodeJobId(modelKey: string, operationJson: string): string {
  return `${modelKey} ${operationJson}`;
}

export function decodeJobId(providerJobId: string): { modelKey: string; operationJson: string } {
  const space = providerJobId.indexOf(' ');
  if (space <= 0) throw notSent('invalid provider job id');
  return { modelKey: providerJobId.slice(0, space), operationJson: providerJobId.slice(space + 1) };
}
