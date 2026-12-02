import { z } from 'zod';

import { ProviderError, ProviderErrorCode, ProviderErrorOutcome } from '../errors.js';
import { parseRetryAfter } from '../openrouter/errors.js';

/**
 * Vercel AI Gateway errors (verification record §5): OpenAI-shaped
 * `{ "error": { "message", "type", "param", "code" } }` on chat completions, `{ "error":
 * { "message", "type" } }` on the REST endpoints.
 */
export const vercelErrorBodySchema = z.object({
  error: z.object({
    message: z.string().optional(),
    type: z.string().nullable().optional(),
    code: z.union([z.string(), z.number()]).nullable().optional(),
  }),
});
export type VercelErrorObject = z.infer<typeof vercelErrorBodySchema>['error'];

/** `error.type` / `error.code` values with a meaning of their own. */
const BY_CODE: Readonly<Record<string, ProviderErrorCode>> = {
  rate_limit_exceeded: ProviderErrorCode.RATE_LIMITED,
  // 402: the team's budget for this entity is used up (no retry, CLAUDE.md §7).
  quota_for_entity_exceeded: ProviderErrorCode.PROVIDER_BUDGET_EXCEEDED,
  insufficient_funds: ProviderErrorCode.PROVIDER_BUDGET_EXCEEDED,
  // 400: a zero-data-retention request that no ZDR provider serves for this model.
  no_zdr_providers_available: ProviderErrorCode.INVALID_REQUEST,
  model_not_found: ProviderErrorCode.MODEL_NOT_FOUND,
  context_length_exceeded: ProviderErrorCode.CONTEXT_LENGTH_EXCEEDED,
  content_filter: ProviderErrorCode.CONTENT_POLICY,
  content_policy_violation: ProviderErrorCode.CONTENT_POLICY,
};

/**
 * Documented statuses (P7 decision V8): 401 key; 402 no credit balance or budget exhausted;
 * 403 plan, model restriction, allowlist or ZDR on an ineligible plan; 429 rate limit.
 */
function byStatus(status: number): ProviderErrorCode {
  switch (status) {
    case 401:
      return ProviderErrorCode.AUTHENTICATION;
    case 402:
      return ProviderErrorCode.PROVIDER_BUDGET_EXCEEDED;
    case 403:
      return ProviderErrorCode.PERMISSION_DENIED;
    case 404:
      return ProviderErrorCode.MODEL_NOT_FOUND;
    case 408:
    case 504:
      return ProviderErrorCode.TIMEOUT;
    case 429:
      return ProviderErrorCode.RATE_LIMITED;
    case 502:
    case 503:
      return ProviderErrorCode.PROVIDER_UNAVAILABLE;
    default:
      return status >= 500 ? ProviderErrorCode.PROVIDER_ERROR : ProviderErrorCode.INVALID_REQUEST;
  }
}

export interface ClassifiedVercelError {
  readonly code: ProviderErrorCode;
  readonly providerErrorType: string | undefined;
  readonly providerCode: string | undefined;
  readonly message: string;
}

export function classifyVercelError(
  status: number,
  error: VercelErrorObject | undefined,
): ClassifiedVercelError {
  const providerCode =
    error?.code === null || error?.code === undefined ? undefined : String(error.code);
  const providerErrorType = error?.type ?? undefined;
  const code =
    (providerCode !== undefined ? BY_CODE[providerCode] : undefined) ??
    (providerErrorType !== undefined ? BY_CODE[providerErrorType] : undefined) ??
    byStatus(status);
  const message =
    code === ProviderErrorCode.CONTENT_POLICY
      ? 'content policy (Vercel AI Gateway)' // the message may echo the prompt
      : (error?.message ?? `Vercel AI Gateway HTTP ${String(status)}`);
  return { code, providerErrorType, providerCode, message };
}

/** A non-2xx response: the request was rejected before generation. */
export function vercelRejection(response: Response, raw: string): ProviderError {
  let error: VercelErrorObject | undefined;
  try {
    const parsed = vercelErrorBodySchema.safeParse(JSON.parse(raw));
    if (parsed.success) error = parsed.data.error;
  } catch {
    // Not JSON (e.g. an HTML error page): classify by status alone.
  }
  const classified = classifyVercelError(response.status, error);
  const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
  return new ProviderError(classified.code, classified.message, {
    outcome: ProviderErrorOutcome.REJECTED,
    httpStatus: response.status,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(classified.providerErrorType === undefined
      ? {}
      : { providerErrorType: classified.providerErrorType }),
    ...(classified.providerCode === undefined ? {} : { providerCode: classified.providerCode }),
  });
}
