// Vercel AI Gateway public model list → registry import plan (P7 decision V4). Vendor-specific
// mapping lives here, next to the adapter wiring. `GET /v1/models` needs no key; its prices are
// decimal strings in USD per token (the unit is not stated by the docs, so the import checks it
// against two known list prices before trusting it; verification record §2).
import { z } from 'zod';

import { LlmParameter, PriceMetric, UsdAmount } from '@acf/ai-core';

import type { ImportPlanEntry, PlannedPrice } from './openrouter-catalog.js';
import type { ImagePlanEntry } from './openrouter-image-catalog.js';
import type {
  MediaPlanEntry,
  PlannedPrice as PlannedMediaPrice,
} from './openrouter-media-catalog.js';

const priceString = z.string();
const vercelModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  type: z.string().optional(),
  // Image models list 0 for both (live, 2026-12-03): 0 means "not stated".
  context_window: z.number().int().nonnegative().nullish(),
  max_tokens: z.number().int().nonnegative().nullish(),
  modalities: z
    .object({ input: z.array(z.string()).optional(), output: z.array(z.string()).optional() })
    .nullish(),
  supported_parameters: z.array(z.string()).nullish(),
  pricing: z
    .object({
      input: priceString.optional(),
      output: priceString.optional(),
      input_cache_read: priceString.optional(),
      input_cache_write: priceString.optional(),
      input_tiers: z
        .array(
          z.object({
            cost: priceString,
            min: z.number().int().nonnegative(),
            max: z.number().int().positive().optional(),
          }),
        )
        .optional(),
    })
    .catchall(z.unknown())
    .nullish(),
});
type VercelModel = z.infer<typeof vercelModelSchema>;

const listSchema = z.object({ data: z.array(z.unknown()) });

const METRIC_BY_FIELD = {
  input: 'input_tokens',
  output: 'output_tokens',
  input_cache_read: 'cached_input_tokens',
  input_cache_write: 'cache_write_tokens',
} as const satisfies Record<string, PriceMetric>;
type PriceField = keyof typeof METRIC_BY_FIELD;

/** Fields that never apply to a text call, or are handled separately (tiers). */
const IGNORED_PRICE_FIELDS = new Set(['input_tiers', 'output_tiers', 'regional']);
const LLM_PARAMETERS = new Set<string>(Object.values(LlmParameter));
/** The chat endpoint's documented parameters, used when a model lists none. */
const CHAT_PARAMETERS = ['max_tokens', 'temperature', 'top_p', 'stop', 'response_format'];

/**
 * Known list prices (per token) that pin the unit of Vercel's `pricing` strings: the same models'
 * published per-1M prices (verification record §3). If Vercel lists either model at a different
 * value, the unit is not what the import assumes and nothing is imported.
 */
export const VERCEL_UNIT_ANCHORS: readonly { modelKey: string; input: string }[] = [
  { modelKey: 'google/gemini-3.5-flash-lite', input: '0.0000003' },
  { modelKey: 'anthropic/claude-haiku-5.5', input: '0.0000001' },
];

function planPrice(
  field: PriceField,
  value: string,
  minPromptTokens: number,
): PlannedPrice | string {
  let unitPrice: UsdAmount;
  try {
    unitPrice = UsdAmount.parse(value);
  } catch {
    return `unparseable ${field} price ${JSON.stringify(value)}`;
  }
  return { metric: METRIC_BY_FIELD[field], sourceValue: value.trim(), unitPrice, minPromptTokens };
}

/** Maps one model of Vercel's list to a text import plan entry; refuses what it cannot represent. */
export function planVercelTextModel(raw: unknown): ImportPlanEntry {
  const parsed = vercelModelSchema.safeParse(raw);
  const key = typeof raw === 'object' && raw !== null && 'id' in raw ? String(raw.id) : '?';
  if (!parsed.success) {
    return { modelKey: key, ok: false, reason: 'model entry does not match the documented shape' };
  }
  const m: VercelModel = parsed.data;
  if (m.type !== undefined && m.type !== 'language') {
    return {
      modelKey: m.id,
      ok: false,
      reason: `not a text model (type ${m.type}); P7a imports text only`,
    };
  }
  const output = m.modalities?.output ?? ['text'];
  if (!output.includes('text')) {
    return { modelKey: m.id, ok: false, reason: 'not a text-output model' };
  }
  const pricing = m.pricing ?? {};
  const prices: PlannedPrice[] = [];
  const warnings: string[] = [];
  for (const field of Object.keys(METRIC_BY_FIELD) as PriceField[]) {
    const value = pricing[field];
    if (typeof value !== 'string') continue;
    const planned = planPrice(field, value, 0);
    if (typeof planned === 'string') return { modelKey: m.id, ok: false, reason: planned };
    prices.push(planned);
  }
  // Input tiers by prompt size (e.g. Claude Haiku above 100,001 tokens); the base tier is `input`.
  for (const tier of pricing.input_tiers ?? []) {
    if (tier.min === 0) continue;
    const planned = planPrice('input', tier.cost, tier.min);
    if (typeof planned === 'string') return { modelKey: m.id, ok: false, reason: planned };
    prices.push(planned);
  }
  if (Array.isArray(pricing['output_tiers']) && pricing['output_tiers'].length > 1) {
    warnings.push('output price tiers not imported: the estimate uses the base output price');
  }
  if (pricing['varies_by_provider'] === true) {
    warnings.push(
      'price varies by the provider Vercel routes to; the estimate uses the listed price',
    );
  }
  for (const field of Object.keys(pricing)) {
    if (
      !(field in METRIC_BY_FIELD) &&
      !IGNORED_PRICE_FIELDS.has(field) &&
      field !== 'varies_by_provider'
    ) {
      warnings.push(`price field "${field}" not imported (does not apply to text calls)`);
    }
  }
  if (
    !prices.some((p) => p.metric === 'input_tokens') ||
    !prices.some((p) => p.metric === 'output_tokens')
  ) {
    return { modelKey: m.id, ok: false, reason: 'no input/output token price listed' };
  }
  const listed = m.supported_parameters;
  const supportedParameters =
    listed && listed.length > 0
      ? listed.filter((p) => LLM_PARAMETERS.has(p)).sort()
      : [...CHAT_PARAMETERS].sort();
  if (!listed || listed.length === 0) {
    warnings.push(
      'no supported parameters listed: the chat endpoint’s documented ones are assumed',
    );
  }
  return {
    modelKey: m.id,
    ok: true,
    model: {
      modelKey: m.id,
      canonicalSlug: null,
      displayName: `${m.name ?? m.id} (Vercel)`,
      supportedParameters,
      inputModalities: m.modalities?.input ?? ['text'],
      outputModalities: output,
      contextLength: m.context_window || null,
      maxOutputTokens: m.max_tokens || null,
      isFreeVariant: false,
      expiresAt: null,
      prices,
      warnings,
    },
  };
}

/**
 * Refuses the whole list when a unit anchor is listed at another price (the import would record
 * every price at the wrong scale). `null` when the anchors agree or are absent.
 */
export function vercelUnitProblem(entries: readonly unknown[]): string | null {
  for (const anchor of VERCEL_UNIT_ANCHORS) {
    const entry = entries.find(
      (e) => typeof e === 'object' && e !== null && 'id' in e && e.id === anchor.modelKey,
    );
    const parsed = vercelModelSchema.safeParse(entry);
    const listed = parsed.success ? parsed.data.pricing?.input : undefined;
    if (listed === undefined) continue;
    if (UsdAmount.parse(listed).units !== UsdAmount.parse(anchor.input).units) {
      return `price unit check failed: ${anchor.modelKey} input is listed as ${listed}, expected ${anchor.input} USD per token`;
    }
  }
  return null;
}

/** The image models the Vercel adapter builds requests for (mirrors `isVercelSeedreamModel`). */
const VERCEL_SEEDREAM = /^bytedance\/seedream-/i;

/**
 * Maps one image model of Vercel's list (P7b). The adapter speaks Seedream only (verified live
 * for Seedream 5.5, verification record §8), so other image families are refused. The estimate
 * uses the listed `pricing.image` (Seedream 5.5: $0.035), not the lower pixel tier ($0.02): live, a
 * call with one reference image was billed $0.028 (without references $0.02), and the list has no
 * reference price. Every call records the cost Vercel reports, so the estimate only sizes the
 * budget reservation.
 */
export function planVercelImageModel(raw: unknown): ImagePlanEntry {
  const parsed = vercelModelSchema.safeParse(raw);
  const key = typeof raw === 'object' && raw !== null && 'id' in raw ? String(raw.id) : '?';
  if (!parsed.success) {
    return { modelKey: key, ok: false, reason: 'model entry does not match the documented shape' };
  }
  const m: VercelModel = parsed.data;
  if (m.type !== 'image') {
    return { modelKey: m.id, ok: false, reason: `not an image model (type ${m.type ?? '?'})` };
  }
  if (!VERCEL_SEEDREAM.test(m.id)) {
    return {
      modelKey: m.id,
      ok: false,
      reason:
        'Vercel images support Seedream models only for now (other image families take other options)',
    };
  }
  const listed = m.pricing?.['image'];
  let unitPrice: UsdAmount;
  try {
    if (typeof listed !== 'string') throw new Error('missing');
    unitPrice = UsdAmount.parse(listed);
  } catch {
    return { modelKey: m.id, ok: false, reason: 'no per-image price listed' };
  }
  const warnings = [
    'No zero-data-retention endpoint (Vercel lists zdr: none): routes that require ZDR stay on their gateway',
  ];
  if (Array.isArray(m.pricing?.['image_dimension_quality_pricing'])) {
    warnings.push(
      `Pixel-tier prices not imported: the estimate uses the listed ${listed} per image; Vercel's reported cost is recorded per call (live: $0.02 without references, $0.028 with one)`,
    );
  }
  if (m.id !== 'bytedance/seedream-5.5') {
    warnings.push('Not verified live: Seedream 5.5 sizes, references and options are assumed');
  }
  return {
    modelKey: m.id,
    ok: true,
    model: {
      modelKey: m.id,
      endpoint: 'vercel',
      // The adapter sends an explicit size for the ratio and tier (no seed, one image per call).
      supportedParameters: ['aspect_ratio', 'input_references', 'resolution'],
      constraints: {
        maxImages: 1,
        maxReferences: 10,
        aspectRatios: ['9:16', '1:1', '16:9'],
        resolutions: ['1.5K', '2K'],
        seed: false,
      },
      prices: [{ metric: PriceMetric.OUTPUT_IMAGES, variant: '', sourceValue: listed, unitPrice }],
      warnings,
    },
  };
}

/** The public model list URL (no credentials needed). */
export const vercelCatalogUrl = (baseUrl: string) => `${baseUrl.replace(/\/+$/, '')}/models`;

/** Fetches Vercel's public model list and plans the requested model keys (text, P7a). */
export async function planVercelImport(
  baseUrl: string,
  modelKeys: readonly string[],
  signal: AbortSignal = AbortSignal.timeout(30_000),
): Promise<ImportPlanEntry[]> {
  return planFromList(baseUrl, modelKeys, signal, planVercelTextModel);
}

/** Same for image models (P7b). */
export async function planVercelImageImport(
  baseUrl: string,
  modelKeys: readonly string[],
  signal: AbortSignal = AbortSignal.timeout(30_000),
): Promise<ImagePlanEntry[]> {
  return planFromList(baseUrl, modelKeys, signal, planVercelImageModel);
}

async function planFromList<T>(
  baseUrl: string,
  modelKeys: readonly string[],
  signal: AbortSignal,
  plan: (entry: unknown) => T,
): Promise<(T | { modelKey: string; ok: false; reason: string })[]> {
  const response = await fetch(vercelCatalogUrl(baseUrl), {
    headers: { Accept: 'application/json' },
    signal,
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  const list = listSchema.safeParse(await response.json());
  if (!list.success) throw new Error('the model list does not match the documented shape');
  const unit = vercelUnitProblem(list.data.data);
  if (unit) throw new Error(unit);
  return modelKeys.map((key) => {
    const entry = list.data.data.find(
      (e) => typeof e === 'object' && e !== null && 'id' in e && e.id === key,
    );
    return entry === undefined
      ? { modelKey: key, ok: false, reason: 'not in Vercel’s model list' }
      : plan(entry);
  });
}

// ----------------------------------------------------------------------------- video (P7c)

const videoPriceEntrySchema = z
  .object({
    resolution: z.string().optional(),
    audio: z.boolean().optional(),
    mode: z.string().optional(),
    voice_control: z.boolean().optional(),
    cost_per_second: z.string(),
  })
  .loose();

const vercelVideoModelSchema = z
  .object({
    id: z.string().min(1),
    type: z.string().optional(),
    description: z.string().nullish(),
    zdr: z.string().nullish(),
    video_capabilities: z
      .object({
        supported_operations: z.array(z.string()).default([]),
        supported_resolutions: z.array(z.string()).default([]),
        supported_aspect_ratios: z.array(z.string()).default([]),
        supported_durations_seconds: z.array(z.number().int()).default([]),
        generate_audio: z.boolean().nullish(),
        input_limits: z
          .object({
            image: z
              .object({ supported_sources: z.array(z.string()).default([]) })
              .loose()
              .nullish(),
          })
          .loose()
          .nullish(),
      })
      .loose()
      .nullish(),
    pricing: z
      .object({ video_duration_pricing: z.array(videoPriceEntrySchema).optional() })
      .loose()
      .nullish(),
  })
  .loose();

/** Resolutions the pipeline can request (`VideoResolution`). */
const PIPELINE_RESOLUTIONS = new Set(['480p', '720p', '1080p']);
/**
 * Per-second price modes that apply to our calls: none, Kling's default `std`, HeyGen's
 * `image_to_video`. Pro modes, voice control and other operations are not imported.
 */
const IMPORTED_MODES = new Set([undefined, 'std', 'image_to_video']);

/** Frame cap for Vercel video models (P7c C2; mirrors `VERCEL_INLINE_FRAME_MAX_BYTES`). */
export const VERCEL_INLINE_FRAME_MAX_BYTES = 200 * 1024;

/**
 * Maps one video model of Vercel's list (P7c, decisions C3, C4). Only image-to-video models that
 * offer 9:16 and take the first frame as base64 can be used (the keyframe goes inline); prices
 * come from `video_duration_pricing` as registry variants (`720p-silent`, `720p`, `silent`, ``).
 */
export function planVercelVideoModel(raw: unknown): MediaPlanEntry {
  const parsed = vercelVideoModelSchema.safeParse(raw);
  const key = typeof raw === 'object' && raw !== null && 'id' in raw ? String(raw.id) : '?';
  if (!parsed.success) {
    return { modelKey: key, ok: false, reason: 'model entry does not match the documented shape' };
  }
  const m = parsed.data;
  const caps = m.video_capabilities;
  if (m.type !== 'video' || !caps) {
    return { modelKey: m.id, ok: false, reason: `not a video model (type ${m.type ?? '?'})` };
  }
  if (!caps.supported_operations.includes('image-to-video')) {
    return {
      modelKey: m.id,
      ok: false,
      reason: 'no image-to-video: clips start from the keyframe',
    };
  }
  if (!caps.supported_aspect_ratios.includes('9:16')) {
    return { modelKey: m.id, ok: false, reason: 'no 9:16 output' };
  }
  if (!(caps.input_limits?.image?.supported_sources ?? []).includes('base64')) {
    return {
      modelKey: m.id,
      ok: false,
      reason: 'takes the first frame by URL only; keyframes are sent inline (P7c C3)',
    };
  }
  const resolutions = caps.supported_resolutions
    .map((r) => r.toLowerCase())
    .filter((r) => PIPELINE_RESOLUTIONS.has(r));
  const durations = [...new Set(caps.supported_durations_seconds.filter((d) => d > 0))].sort(
    (a, b) => a - b,
  );
  if (resolutions.length === 0 || durations.length === 0) {
    return { modelKey: m.id, ok: false, reason: 'no 480p/720p/1080p output or no durations' };
  }
  const entries = m.pricing?.video_duration_pricing;
  if (!entries || entries.length === 0) {
    return {
      modelKey: m.id,
      ok: false,
      reason: 'no per-second price (token-priced or unpriced models are not imported)',
    };
  }
  const warnings: string[] = [
    'No zero-data-retention for video (ZDR rejects async jobs): ZDR clip routes stay on their gateway',
    `The first frame is sent as a JPEG of at most ${String(VERCEL_INLINE_FRAME_MAX_BYTES / 1024)} KiB, scaled to the clip size`,
  ];
  const byVariant = new Map<string, PlannedMediaPrice>();
  for (const entry of entries) {
    if (!IMPORTED_MODES.has(entry.mode) || entry.voice_control === true) continue;
    let unitPrice: UsdAmount;
    try {
      unitPrice = UsdAmount.parse(entry.cost_per_second);
    } catch {
      warnings.push(`price ${entry.cost_per_second} not readable; the reported cost covers it`);
      continue;
    }
    const sound = entry.audio === true ? 'audio' : entry.audio === false ? 'silent' : undefined;
    const variant = [entry.resolution?.toLowerCase(), sound].filter(Boolean).join('-');
    const current = byVariant.get(variant);
    // Two prices for one variant (e.g. an unlabelled default): keep the higher one (estimate).
    if (current && current.unitPrice.compare(unitPrice) >= 0) continue;
    byVariant.set(variant, {
      metric: PriceMetric.OUTPUT_VIDEO_SECONDS,
      variant,
      sourceValue: `${entry.cost_per_second}/s${entry.mode ? ` (${entry.mode})` : ''}`,
      unitPrice,
    });
  }
  if (byVariant.size === 0) {
    return { modelKey: m.id, ok: false, reason: 'no per-second price for the standard mode' };
  }
  if (entries.some((e) => e.mode === 'std')) {
    warnings.push('Priced at the std mode (Vercel’s default; the adapter sends no mode)');
  }
  return {
    modelKey: m.id,
    ok: true,
    model: {
      modelKey: m.id,
      kind: 'video',
      constraints: {
        kind: 'video',
        durations,
        resolutions,
        aspectRatios: caps.supported_aspect_ratios,
        frameImages: ['first_frame'],
        audio: caps.generate_audio ?? null,
        seed: false,
        maxInlineFrameBytes: VERCEL_INLINE_FRAME_MAX_BYTES,
      },
      prices: [...byVariant.values()],
      warnings,
      description: m.description ?? null,
    },
  };
}

/** Same as {@link planVercelImageImport} for video models (P7c). */
export async function planVercelVideoImport(
  baseUrl: string,
  modelKeys: readonly string[],
  signal: AbortSignal = AbortSignal.timeout(30_000),
): Promise<MediaPlanEntry[]> {
  return planFromList(baseUrl, modelKeys, signal, planVercelVideoModel);
}
