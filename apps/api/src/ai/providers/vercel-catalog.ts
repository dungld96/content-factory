// Vercel AI Gateway public model list → registry import plan (P7 decision V4). Vendor-specific
// mapping lives here, next to the adapter wiring. `GET /v1/models` needs no key; its prices are
// decimal strings in USD per token (the unit is not stated by the docs, so the import checks it
// against two known list prices before trusting it; verification record §2).
import { z } from 'zod';

import { LlmParameter, UsdAmount, type PriceMetric } from '@acf/ai-core';

import type { ImportPlanEntry, PlannedPrice } from './openrouter-catalog.js';

const priceString = z.string();
const vercelModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  type: z.string().optional(),
  context_window: z.number().int().positive().nullish(),
  max_tokens: z.number().int().positive().nullish(),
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
      contextLength: m.context_window ?? null,
      maxOutputTokens: m.max_tokens ?? null,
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

/** The public model list URL (no credentials needed). */
export const vercelCatalogUrl = (baseUrl: string) => `${baseUrl.replace(/\/+$/, '')}/models`;

/** Fetches Vercel's public model list and plans the requested model keys (text only, P7a). */
export async function planVercelImport(
  baseUrl: string,
  modelKeys: readonly string[],
  signal: AbortSignal = AbortSignal.timeout(30_000),
): Promise<ImportPlanEntry[]> {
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
      : planVercelTextModel(entry);
  });
}
