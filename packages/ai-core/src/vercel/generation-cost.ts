import { z } from 'zod';

import { UsdAmount } from '../money.js';
import { vercelEndpoint, type VercelConfig } from './config.js';

/**
 * `GET /generation?id=gen_…` (verification record §2): the documented way to read a call's cost
 * over plain HTTP. Only the fields used here are parsed; others are ignored.
 */
export const vercelGenerationSchema = z.object({
  data: z.object({
    total_cost: z.union([z.string(), z.number()]),
    provider_name: z.string().nullable().optional(),
  }),
});

/** Ceiling of one cost lookup; 3 lookups 1 s apart fit in {@link VERCEL_COST_LOOKUP_BUDGET_MS}. */
export const VERCEL_COST_LOOKUP_TIMEOUT_MS = 5_000;
/** Time a call may spend on its cost lookups after the completion (callers add it to timeouts). */
export const VERCEL_COST_LOOKUP_BUDGET_MS = 20_000;

export interface VercelGenerationCost {
  readonly totalCost: UsdAmount;
  /** The provider Vercel routed to, when reported. */
  readonly providerName: string | null;
}

/**
 * One lookup. `null` when the usage event is not ready yet ("Usage event not found": 404, or any
 * body without a cost) or when the lookup fails: the cost stays unknown, never zero, and the
 * caller records the registry estimate (P7 decision V3). Never throws.
 */
export async function lookupVercelGenerationCost(
  config: VercelConfig,
  generationId: string,
  signal?: AbortSignal,
): Promise<VercelGenerationCost | null> {
  const timeout = AbortSignal.timeout(Math.min(config.timeoutMs, VERCEL_COST_LOOKUP_TIMEOUT_MS));
  try {
    const response = await fetch(
      vercelEndpoint(config, `/generation?id=${encodeURIComponent(generationId)}`),
      {
        method: 'GET',
        headers: { authorization: `Bearer ${config.apiKey}`, accept: 'application/json' },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: 'error',
      },
    );
    const raw = await response.text();
    if (!response.ok) return null;
    const parsed = vercelGenerationSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    return {
      totalCost: UsdAmount.parse(parsed.data.data.total_cost),
      providerName: parsed.data.data.provider_name ?? null,
    };
  } catch {
    return null;
  }
}

/**
 * The lookup right after a call: up to `attempts` tries, `delayMs` apart, stopping early when the
 * caller's signal is aborted. `null` when the cost is still not available.
 */
export async function awaitVercelGenerationCost(
  config: VercelConfig,
  generationId: string,
  signal?: AbortSignal,
): Promise<VercelGenerationCost | null> {
  const attempts = config.costLookup?.attempts ?? 3;
  const delayMs = config.costLookup?.delayMs ?? 1000;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (signal?.aborted) return null;
    if (attempt > 0) await sleep(delayMs, signal);
    const cost = await lookupVercelGenerationCost(config, generationId, signal);
    if (cost) return cost;
  }
  return null;
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
