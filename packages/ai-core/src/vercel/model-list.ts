import { z } from 'zod';

import { vercelEndpoint, type VercelConfig } from './config.js';

/**
 * One entry of `GET /models` (verification record §1–§2). Prices are decimal strings in USD per
 * token (`input`, `output`, cache) or per image (`image`); unknown fields are kept loose.
 */
export const vercelModelSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  type: z.string().optional(),
  context_window: z.number().int().positive().nullable().optional(),
  max_tokens: z.number().int().positive().nullable().optional(),
  modalities: z
    .object({
      input: z.array(z.string()).optional(),
      output: z.array(z.string()).optional(),
    })
    .nullable()
    .optional(),
  supported_parameters: z.array(z.string()).nullable().optional(),
  pricing: z
    .object({
      input: z.string().optional(),
      output: z.string().optional(),
      input_cache_read: z.string().optional(),
      input_cache_write: z.string().optional(),
      input_tiers: z
        .array(
          z.object({
            cost: z.string(),
            min: z.number().int().nonnegative(),
            max: z.number().int().positive().optional(),
          }),
        )
        .optional(),
      image: z.string().optional(),
    })
    .loose()
    .nullable()
    .optional(),
});
export type VercelModel = z.infer<typeof vercelModelSchema>;

const modelListSchema = z.object({ data: z.array(z.unknown()) });

/**
 * Vercel's public model list with prices (`GET /models`; "No authentication required"). Entries
 * that do not parse are skipped, so one odd model never blocks an import. Throws when the list
 * itself cannot be read.
 */
export async function listVercelModels(
  config: VercelConfig,
  signal?: AbortSignal,
): Promise<VercelModel[]> {
  const timeout = AbortSignal.timeout(Math.min(config.timeoutMs, 20_000));
  const response = await fetch(vercelEndpoint(config, '/models'), {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    redirect: 'error',
  });
  const raw = await response.text();
  if (!response.ok) {
    throw new Error(`Vercel AI Gateway GET /models answered HTTP ${String(response.status)}`);
  }
  const list = modelListSchema.safeParse(JSON.parse(raw));
  if (!list.success) throw new Error('Vercel AI Gateway GET /models returned an unexpected body');
  return list.data.data.flatMap((entry) => {
    const model = vercelModelSchema.safeParse(entry);
    return model.success ? [model.data] : [];
  });
}
