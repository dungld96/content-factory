/** Official API base URL (verification record `docs/design/p7/vercel-ai-gateway-verification.md` §1). */
export const VERCEL_DEFAULT_BASE_URL = 'https://ai-gateway.vercel.sh/v1';
export const VERCEL_PROVIDER_KEY = 'vercel';

export interface VercelConfig {
  /** `AI_GATEWAY_API_KEY`. Server-side only; never logged, never returned to clients. */
  readonly apiKey: string;
  /** Default {@link VERCEL_DEFAULT_BASE_URL}; tests point it at a local fixture server. */
  readonly baseUrl: string;
  /** Per-call ceiling, combined with the caller's signal and the context deadline. */
  readonly timeoutMs: number;
  /**
   * Cost lookup after a call (P7 decision V3): `GET /generation?id=…` is tried this many times,
   * `delayMs` apart, before the call is recorded at the registry estimate. Defaults 3 × 1000 ms.
   */
  readonly costLookup?: { readonly attempts: number; readonly delayMs: number };
}

export function vercelEndpoint(config: VercelConfig, path: string): string {
  return `${config.baseUrl.replace(/\/+$/, '')}${path}`;
}

export function vercelHeaders(config: VercelConfig): Record<string, string> {
  return {
    Authorization: `Bearer ${config.apiKey}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
}
