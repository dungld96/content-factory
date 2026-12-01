# Vercel AI Gateway — provider verification (P7)

- Read: 2026-12-01, official documentation under `https://vercel.com/docs/ai-gateway` and the
  public model list `https://ai-gateway.vercel.sh/v1/models`. No paid call was made.
- Rule (CLAUDE.md §6): nothing below is assumed beyond what these pages state. "Not stated" means
  the docs do not say it; such points need a live call before code depends on them.

## 1. Endpoints and authentication

| Fact                                                                                                                                                                                                           | Source                                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Base URL `https://ai-gateway.vercel.sh/v1`; OpenAI-compatible `POST /chat/completions`, `/images/generations`, `/images/edits`, `/embeddings`, `/responses`, `/messages`; `GET /models`, `GET /models/{model}` | `/docs/ai-gateway/openai-compat`, `/docs/ai-gateway/sdks-and-apis/rest-api` |
| `Authorization: Bearer <key>`; documented env var `AI_GATEWAY_API_KEY`. OIDC (`VERCEL_OIDC_TOKEN`) is for Vercel deployments; a server elsewhere uses the API key                                              | `/docs/ai-gateway/authentication-and-byok/authentication`                   |
| `GET /v1/models`: "No authentication required"; fields `id`, `type` (language, image, video, speech, …), `modalities`, `context_window`, `max_tokens`, `supported_parameters`, `pricing`                       | `/docs/ai-gateway/sdks-and-apis/rest-api`                                   |
| `GET /v1/credits` (authenticated): `{"balance","total_used"}` in USD strings                                                                                                                                   | same                                                                        |
| Model ids are `creator/model`, e.g. `google/gemini-3.5-flash-lite`, `anthropic/claude-haiku-5.5`                                                                                                               | `/v1/models`                                                                |

## 2. Pricing and cost reporting

- "AI Gateway charges no markup and no platform fee on tokens. You pay the provider's list price"
  (`/docs/ai-gateway/pricing`). Paid from purchased AI Gateway Credits; credits expire after one
  year. A monthly included credit exists for a subset of models with lower rate limits; its amount
  is not stated, so it is **not** treated as capacity (CLAUDE.md principle 14).
- `/v1/models` `pricing` values are decimal strings; the docs do not state the unit. The values
  match USD per token (e.g. `google/gemini-3.5-flash-lite` `input "0.0000003"` = $0.30 / 1M).
  Images: `pricing.image` per image (plus `image_dimension_quality_pricing` tiers by pixel count).
  Video: `video_duration_pricing` per second by resolution and audio.
- **Per-call cost in the raw HTTP response: not stated.** Samples of `/chat/completions` and
  `/images/generations` show token `usage` only. Cost is documented in AI SDK
  `providerMetadata.gateway.cost`, and over HTTP through `GET /v1/generation?id=gen_…` →
  `data.total_cost` (the chat response `id` is the generation id). Right after a call it can answer
  "Usage event not found"; the docs advise retrying.
- Surcharges outside `cost`: team-wide ZDR $0.10 / 1,000 requests (per-request ZDR is free);
  custom reporting writes $0.075 / 1,000.

## 3. Capabilities relevant to the pipeline

| Task         | Vercel model (exact id)                                                      | Listed price                                             | Fit                                                                                                                                                                                                                                  |
| ------------ | ---------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Script       | `google/gemini-3.5-flash-lite`                                               | in 0.0000003, out 0.0000025 / token                      | ✓ chat completions                                                                                                                                                                                                                   |
| Storyboard   | `anthropic/claude-haiku-5.5`                                                 | in 0.0000001 (0.0000005 > 100,001 tokens), out 0.0000005 | ✓                                                                                                                                                                                                                                    |
| Alternatives | `google/gemini-3.5-flash`, `deepseek/deepseek-v4-flash`                      | see `/v1/models`                                         | ✓                                                                                                                                                                                                                                    |
| Keyframes    | `bytedance/seedream-5.5`, `-5.0-lite`, `-5.0-pro`, `-4.5`                    | 5.5: $0.02 ≤ 2.60 MP, $0.035 above                       | **needs a live call**: size/aspect fields of `/images/generations` are not stated; `seedream-5.5` lists input modalities `text, pdf` (reference images not listed); `/images/edits` takes images but per-model support is not stated |
| Clips        | `google/veo-3.1-lite-generate-001` ($0.03–0.08 / s), `-fast-` , `-generate-` | per second                                               | **does not fit today**: Lite lists `supported_operations ["text-to-video"]`; our clips start from the approved keyframe (image-to-video). The raw HTTP video endpoints (`/v4/ai/video-model/start                                    | status`) have no documented request schema |
| Voice        | `/v4/ai/speech-model` (`openai/tts-1`, `elevenlabs/eleven-v4`, …)            | not read                                                 | AI SDK protocol headers; request schema partly documented — later phase                                                                                                                                                              |

## 4. Routing and data policy

- Per request under `providerOptions.gateway` in the JSON body: `order`, `only`, `models`
  (fallbacks), `sort`, `zeroDataRetention`, `disallowPromptTraining`, `inferenceRegion`
  (`/docs/ai-gateway/models-and-providers/provider-filtering-and-ordering`).
- "AI Gateway has a ZDR policy and does not retain the prompts or responses"; "Vercel does not
  train on your prompts" (FAQ). Per-request `zeroDataRetention: true` routes only to ZDR providers;
  requires Pro/Enterprise or purchased credits (else `403`); `400 no_zdr_providers_available` when
  none serves the model (`/docs/ai-gateway/security-and-compliance/zdr`).

## 5. Errors and limits

`401` bad key; `402` no credit balance or budget exhausted (`quota_for_entity_exceeded`); `403`
plan/model/ZDR restrictions; `429` `rate_limit_exceeded` (sometimes `retry-after`); `400`, `404`,
`500`, `503`. Numeric rate limits: not stated. Error body `{"error":{"message","type","param","code"}}`
(`/docs/ai-gateway/rate-limits`, rest-api page).

## 6. Live checks (2026-12-01, owner's key)

- `GET /v1/credits`: valid; balance `5`, used `0`.
- `GET /v1/models` (live): the unit anchors match (Gemini 3.5 Flash Lite input `0.0000003`, Claude
  Haiku 5.5 input `0.0000001`). Fields seen beyond the docs: `zdr`, `no_training`, `tags`,
  `supported_specifications`, `regions`, `deprecated_at`; Haiku also lists `output_tiers`,
  `input_cache_read_tiers`, `input_cache_write_tiers`. Haiku lists no `temperature` parameter.
- Paid smoke (`ACF_PAID_SMOKE=1 pnpm ai:registry smoke … --provider vercel --max-cost-usd 0.001`)
  for `google/gemini-3.5-flash-lite` and `anthropic/claude-haiku-5.5`: **HTTP 403** "Free tier users
  do not have access to this model. Add AI Gateway credits … or switch to a model available on the
  free tier". The $5 balance is free-tier credit and does not cover these models; which models the
  free tier covers is not in `/v1/models` (only two models carry the `free` tag). Both calls were
  recorded `failed`, `PERMISSION_DENIED`, cost `unknown`, not retried.
- Not yet verified live: a successful completion, the `/generation` lookup timing, and parameter
  names in a real request.
- **First successful calls** (`openai/gpt-5.2-fast`, imported at input `0.0000035`, output
  `0.000028`): HTTP 200 in ~1.2–1.5 s; `id` = `generationId` = `gen_…`; served model
  `openai/gpt-5.2`; 23 prompt + 5 completion tokens.
  - **The raw response carries the cost**: `usage` has `cost`, `market_cost`, `gateway_cost`,
    `is_byok`, `cost_details` (not stated in the docs). `usage.cost` = `0.0002205` = the registry
    estimate to the last digit, which confirms the price unit and the import.
  - `GET /v1/generation?id=…` returned `total_cost` only after **~9.9 s** (7th 1-second try);
    the at-call lookup (3 tries over ~3 s) misses it.
  - The adapter now reads `usage.cost` first and keeps the lookup as a fallback; the rerun was
    recorded `cost_status = reported`.
- Spend on these checks: three successful calls, about $0.0006 in total.
