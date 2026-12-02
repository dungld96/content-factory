import { z } from 'zod';

import type { GenerationContext } from '../capability.js';
import {
  ProviderError,
  ProviderErrorCode,
  ProviderErrorOutcome,
  type ProviderErrorDetails,
} from '../errors.js';
import {
  LlmFinishReason,
  LlmParameter,
  parseLlmRequest,
  type LlmProvider,
  type LlmRequest,
  type LlmResult,
} from '../llm.js';
import { callSignal } from '../mixroute/errors.js';
// Both gateways speak the OpenAI chat-completions shape; the body parser and usage mapping are
// shared rather than copied.
import {
  buildMixRouteChatBody as buildOpenAiChatBody,
  mixRouteCompletionSchema as openAiCompletionSchema,
  normalizeMixRouteUsage as normalizeOpenAiUsage,
} from '../mixroute/llm-provider.js';
import { UsdAmount } from '../money.js';
import { VERCEL_PROVIDER_KEY, vercelEndpoint, vercelHeaders, type VercelConfig } from './config.js';
import { vercelRejection } from './errors.js';
import { awaitVercelGenerationCost } from './generation-cost.js';

type Completion = ReturnType<typeof openAiCompletionSchema.parse>;

/**
 * Builds the `POST /chat/completions` body (verification record §1, §4). A zero-data-retention
 * request asks Vercel to route only to ZDR providers and to disallow prompt training (P7 decision
 * V5); no provider order or fallback models are sent (V7). Exported for contract tests.
 */
export function buildVercelChatBody(request: LlmRequest): Record<string, unknown> {
  const body = buildOpenAiChatBody(request);
  if (request.dataPolicy?.zeroDataRetention) {
    body['providerOptions'] = {
      gateway: { zeroDataRetention: true, disallowPromptTraining: true },
    };
  }
  return body;
}

const usageCostSchema = z.object({
  usage: z.object({ cost: z.union([z.number(), z.string()]).nullish() }).nullish(),
});

/**
 * `usage.cost` (USD) when the gateway reports it in the response body (verification record §6).
 * `null` when absent or unreadable: the caller falls back to the generation lookup.
 */
export function usageCostOf(raw: string): UsdAmount | null {
  try {
    const cost = usageCostSchema.safeParse(JSON.parse(raw)).data?.usage?.cost;
    return cost === null || cost === undefined ? null : UsdAmount.parse(cost);
  } catch {
    return null;
  }
}

function textOf(message: NonNullable<Completion['choices']>[number]['message']): string {
  const value = message?.content;
  if (typeof value === 'string') return value;
  if (!value) return '';
  return value
    .filter((part) => part.type === 'text')
    .map((part) => part.text ?? '')
    .join('');
}

function finishReasonOf(reason: string | null | undefined): LlmFinishReason {
  if (reason === 'stop') return LlmFinishReason.STOP;
  if (reason === 'length') return LlmFinishReason.LENGTH;
  return LlmFinishReason.OTHER;
}

/**
 * Vercel AI Gateway adapter for {@link LlmProvider} (P7a). Non-streaming chat completions through
 * the built-in `fetch`. The response carries no cost, so after a successful call the adapter
 * reads it from `GET /generation?id=…` (decision V3): `reportedCost` is that cost, or `null` when
 * the usage event is not ready yet (the ledger then records the registry estimate, never zero).
 * Never retries and never logs.
 */
export class VercelLlmProvider implements LlmProvider {
  readonly providerKey = VERCEL_PROVIDER_KEY;
  readonly supportedParameters: ReadonlySet<LlmParameter> = new Set(Object.values(LlmParameter));
  private readonly endpoint: string;

  constructor(private readonly config: VercelConfig) {
    this.endpoint = vercelEndpoint(config, '/chat/completions');
  }

  async complete(
    input: LlmRequest,
    context: GenerationContext,
    signal: AbortSignal,
  ): Promise<LlmResult> {
    const request = parseLlmRequest(input);
    const combined = callSignal(signal, context.deadlineAt, this.config.timeoutMs);

    const started = performance.now();
    let response: Response;
    let raw: string;
    try {
      response = await fetch(this.endpoint, {
        method: 'POST',
        headers: vercelHeaders(this.config),
        body: JSON.stringify(buildVercelChatBody(request)),
        signal: combined,
        redirect: 'error',
      });
      raw = await response.text();
    } catch (error) {
      // The request may have reached the gateway and been charged: the outcome is unknown.
      throw new ProviderError(
        combined.aborted ? ProviderErrorCode.TIMEOUT : ProviderErrorCode.NETWORK,
        combined.aborted
          ? 'request timed out or was aborted'
          : 'network error calling Vercel AI Gateway',
        { outcome: ProviderErrorOutcome.UNKNOWN, cause: error },
      );
    }
    const latencyMs = Math.round(performance.now() - started);
    if (!response.ok) throw vercelRejection(response, raw);
    const body = this.parse(raw);
    const generationId = body.id ?? undefined;
    // Live (2026-12-01): the response's `usage.cost` carries the call's cost, although the docs
    // show it only in AI SDK metadata. The generation lookup is the fallback; its usage event
    // took ~10 s to appear, so it usually misses and the call is recorded at the estimate.
    const reportedCost: UsdAmount | null =
      usageCostOf(raw) ??
      (generationId === undefined
        ? null
        : ((await awaitVercelGenerationCost(this.config, generationId, signal))?.totalCost ??
          null));
    return this.completion(body, generationId, reportedCost, latencyMs);
  }

  private parse(raw: string): Completion {
    try {
      const parsed = openAiCompletionSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) throw parsed.error;
      return parsed.data;
    } catch (cause) {
      throw new ProviderError(
        ProviderErrorCode.MALFORMED_RESPONSE,
        'unparseable Vercel AI Gateway response',
        { outcome: ProviderErrorOutcome.FAILED_AFTER_ACCEPTANCE, cause },
      );
    }
  }

  private completion(
    body: Completion,
    generationId: string | undefined,
    reportedCost: UsdAmount | null,
    latencyMs: number,
  ): LlmResult {
    const usage = body.usage ? normalizeOpenAiUsage(body.usage) : undefined;
    const fail = (code: ProviderErrorCode, message: string): ProviderError => {
      const details: ProviderErrorDetails = {
        outcome: ProviderErrorOutcome.FAILED_AFTER_ACCEPTANCE,
        reportedCost,
        ...(usage ? { usage } : {}),
        ...(generationId === undefined ? {} : { providerRequestId: generationId }),
      };
      return new ProviderError(code, message, details);
    };

    const choice = body.choices?.[0];
    if (!choice) throw fail(ProviderErrorCode.MALFORMED_RESPONSE, 'response has no choices');
    if (!usage) throw fail(ProviderErrorCode.MALFORMED_RESPONSE, 'response has no usage');
    if (choice.finish_reason === 'content_filter' || (choice.message?.refusal ?? '') !== '') {
      throw fail(ProviderErrorCode.CONTENT_POLICY, 'content policy (content_filter)');
    }
    const text = textOf(choice.message);
    if (text.length === 0) throw fail(ProviderErrorCode.EMPTY_OUTPUT, 'empty completion');

    return {
      text,
      finishReason: finishReasonOf(choice.finish_reason),
      providerRequestId: generationId ?? '',
      servedModel: body.model ?? '',
      usage,
      reportedCost,
      latencyMs,
    };
  }
}
