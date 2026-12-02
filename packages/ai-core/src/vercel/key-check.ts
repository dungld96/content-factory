import { z } from 'zod';

import type { KeyCheckResult } from '../key-check.js';
import { vercelEndpoint, type VercelConfig } from './config.js';

const creditsSchema = z.object({
  balance: z.union([z.string(), z.number()]),
  total_used: z.union([z.string(), z.number()]).optional(),
});

const amount = (value: string | number | undefined): number | null => {
  if (value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
};

/**
 * Checks a Vercel AI Gateway key with `GET /credits` (P7 decision V6; verification record §1):
 * authenticated, no generation. Reports the credit balance as `limitRemaining` and the credits
 * used as `usage` (USD). The free monthly credit is not reported separately (`isFreeTier` null).
 */
export async function checkVercelKey(
  config: VercelConfig,
  signal?: AbortSignal,
): Promise<KeyCheckResult> {
  const timeout = AbortSignal.timeout(Math.min(config.timeoutMs, 15_000));
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const empty = { limitRemaining: null, usage: null, isFreeTier: null };
  let response: Response;
  let raw: string;
  try {
    response = await fetch(vercelEndpoint(config, '/credits'), {
      method: 'GET',
      headers: { authorization: `Bearer ${config.apiKey}`, accept: 'application/json' },
      signal: combined,
      redirect: 'error',
    });
    raw = await response.text();
  } catch {
    return { result: 'unreachable', httpStatus: null, ...empty };
  }
  if (response.status === 401 || response.status === 403) {
    return { result: 'rejected', httpStatus: response.status, ...empty };
  }
  if (!response.ok) return { result: 'unreachable', httpStatus: response.status, ...empty };
  try {
    const parsed = creditsSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return { result: 'valid', httpStatus: response.status, ...empty };
    return {
      result: 'valid',
      httpStatus: response.status,
      limitRemaining: amount(parsed.data.balance),
      usage: amount(parsed.data.total_used),
      isFreeTier: null,
    };
  } catch {
    return { result: 'valid', httpStatus: response.status, ...empty };
  }
}
