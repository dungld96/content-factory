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

## 7. Video and speech over HTTP (2026-12-02)

Context7 (`/websites/vercel_ai-gateway`, `/vercel/ai`) returns only AI SDK-level docs
(`experimental_generateVideo` parameters, polling, webhooks); its "endpoint" labels are not wire
paths. The wire protocol comes from the open-source provider `@ai-sdk/gateway` **4.0.160**
(Apache-2.0; `packages/gateway/src/gateway-video-model.ts`, `gateway-speech-model.ts`,
`gateway-provider.ts` on `vercel/ai` main):

- Base URL **`https://ai-gateway.vercel.sh/v4/ai`** (not `/v1`). Common headers:
  `Authorization: Bearer <key>`, `ai-gateway-protocol-version: 0.0.1`,
  `ai-gateway-auth-method: api-key`, `ai-model-id: <model>`.
- **Video** (`ai-video-model-specification-version: 4`):
  - `POST /video-model/start` → JSON `{ operation (opaque), warnings?, providerMetadata? }`;
    optional `callbackUrl` for a webhook (signed `x-ai-gateway-signature`).
  - `POST /video-model/status` with `{ operation }` → `status` `pending` | `completed`
    (`videos[]`: `{type:'url',url,mediaType}` | `{type:'base64',data,mediaType}` | `uploaded`) |
    `error` (`error` string) | `cancelled`.
  - `POST /video-model` (blocking) answers one SSE event (`result` or `error` with
    `message, errorType, statusCode`).
  - Body: `prompt` (text), `n`, `aspectRatio`, `resolution`, `duration`, `fps`, `seed`,
    `generateAudio`, `providerOptions`, `image` (a file: URL, or `{type:'file', data:<base64>,
mediaType}`), `frameImages`, `inputReferences`.
  - Docs: the start request is persisted and **capped at 300 KiB**; inline base64 images over it
    fail with 413, "use hosted URLs". A keyframe must therefore be a URL reachable by Vercel or a
    small re-encoded JPEG. Video needs a **$10 minimum credit balance**; ZDR rejects async jobs.
  - Image-to-video models listed today: Veo 3.1 / 3.1 Fast, Seedance 2.0/2.5 (+fast, mini),
    Kling 3.0 i2v, Wan 3.0, MiniMax H3, Grok Imagine (Veo 3.1 Lite is text-to-video only).
- **Speech** (`ai-speech-model-specification-version: 4`): `POST /speech-model` with `{ text,
voice?, outputFormat?, instructions?, speed?, language?, providerOptions? }` → `{ audio
(string, base64 per the docs page), warnings?, usage?, providerMetadata? }`; no media type in the
  response. Streaming speech is a WebSocket (`wss…/speech-model?ai-model-id=`). 25 speech models
  (ElevenLabs, OpenAI tts-1/-hd, Gemini 3.8 Flash TTS, Microsoft MAI Voice, Fish Audio, …).
- Still unknown until a live call: where video/speech **cost** is reported (`usage`,
  `providerMetadata.gateway`, or only `/v1/generation`), the exact error body of `/v4/ai`, and
  whether the free tier covers any speech model.

## 8. Image smoke attempt (2026-12-03, owner's key)

- Wire protocol (from `@ai-sdk/gateway` 4.0.160 `gateway-image-model.ts`): `POST
https://ai-gateway.vercel.sh/v4/ai/image-model`, headers as §7 plus
  `ai-image-model-specification-version: 4`; body `{ prompt, n, size?, aspectRatio?, seed?,
files?: [{type:'file', mediaType, data:<base64>} | {type:'url', url}], mask?, providerOptions? }`
  → `{ images: [base64…], warnings?, providerMetadata?, usage?, isRetryable? }`. `files` is where
  reference images go.
- `GET /v1/credits` before the call: balance `4.98`, used `0.0195`.
- One call to `bytedance/seedream-5.5` (1080x1920, one 512x512 PNG reference): **HTTP 403**,
  `type no_providers_available`, `name RestrictedModelsError`, "Free tier users do not have access
  to this model". `providerMetadata.gateway.routing` shows `providerAttemptCount 0`, so nothing was
  sent to the provider; a `generationId` is still returned. No charge expected.
- `/v1/models` lists no image or video model tagged `free`; Vercel's pricing page: "To use any
  other model, purchase AI Gateway Credits. Once you purchase credits, your account transitions to
  the paid tier and the monthly free credit no longer applies." Video additionally needs a $10
  minimum balance (§7).
- The owner then bought credits (balance 14.98). Same call: **HTTP 200** in 14.7 s, one PNG
  **1080x1920** (size honoured), the reference visibly used (files work), `warnings: []`,
  `usage: { outputTokens: 8100 }` (= 1080·1920 / 256). **Cost in the response**:
  `providerMetadata.gateway.cost: "0.028"` (also `marketCost`, `gatewayCost`, `inferenceCost`,
  `outputInferenceCost`), plus `generationId` and `routing.canonicalSlug`.
- The image carried an **"AI generated" watermark** (bottom right). A second call with
  `providerOptions: { bytedance: { watermark: false } }` (the option Vercel documents for Seedance)
  returned a clean image, same cost $0.028.
- Through the adapter (`smoke-image … --provider vercel --resolution 2K`, no reference): 1152x2048
  PNG in 21 s, cost **$0.02**. The $0.008 difference is the one reference image; `/v1/models`
  lists no reference price. Not checked: several references, other Seedream versions, ZDR (the
  list says `zdr: none` for every Seedream model).
- Image entries of `/v1/models` list `context_window: 0` and `max_tokens: 0`.
- Spend on these checks: $0.076.

## 9. Video models for image-to-video (2026-12-03, `GET /v1/models`, free)

- Video entries now carry `video_capabilities`: `supported_operations` (`text-to-video`,
  `image-to-video`, `first-last-frame`, `reference-to-video`, `extend-video`),
  `supported_resolutions`, `supported_aspect_ratios`, `supported_durations_seconds`,
  `generate_audio`, `supported_fps`, and `input_limits.image` (`max_count`, `max_file_size_mb`,
  `supported_formats`, `supported_sources`: `url`, `base64`, `buffer`).
- Veo 3.1 Lite lists `text-to-video` only (confirms §3). Image-to-video with a **base64** image
  source: Veo 3.1 / 3.1 Fast, Wan 3.0 (+ prime), Kling 2.5 turbo / 2.6 / 3.0 i2v, Grok Imagine
  Video (+ 1.5, 1.5 lite), HeyGen Video 1, FLUX 3 Video. **URL only**: Seedance (all), Wan 2.6 i2v,
  MiniMax H3.
- Prices: `video_duration_pricing` (per second, by `resolution`, `audio`, `mode`) for most models;
  Seedance 2.x uses `video_token_pricing` (per 1M tokens, with/without video input, minimum token
  floors). ZDR: Veo and Wan list `zdr: all`; the others `none` (and ZDR rejects async jobs, §7).
- Candidate list and the proposal: `docs/design/P7c-design-review-package.md`.

## 10. Video smoke (P7c-0, 2026-12-03, owner's key; one clip, owner's limit)

- `spacexai/grok-imagine-video-1.5-lite`, image-to-video from a 720x1280 JPEG keyframe (80 KB;
  start body 107,525 bytes, under the 300 KiB cap), `aspectRatio: '9:16'`, `duration: 5`,
  `generateAudio: false`, `resolution: '720x1280'`.
- `POST /v4/ai/video-model/start` → **HTTP 202** in 3 s: `{ operation: { gatewayJobId: "job_…" },
  providerMetadata.gateway.asyncJob: { jobId, status: "queued" }, warnings: [] }`. The operation
  is a small JSON object (49 characters serialized): it fits `provider_job_id` (200), no migration
  (C8).
- `POST /status { operation }` → `pending` (asyncJob `running`, `attempts`) for ~20 s, then
  `completed` at 30 s: `videos: [{ type: "url", mediaType: "video/mp4", url: "https://vidgen.x.ai/…" }]`,
  `asyncJob.result.expiresAt` (+24 h), `generationId`. Download HTTP 200, 681 KB MP4 (H.264, 24 fps,
  5.04 s; plus an attached MJPEG cover stream).
- **No cost in the status response.** `GET /v1/generation?id=…` answered immediately after
  completion: `total_cost: 0.11`, `provider_name: xai`, `generation_time: 20317` ms. Credits went
  from 14.9045 to 14.7945.
- **Resolution not honoured: output 400x736 (480p class)**, no warning. Vercel's docs give the
  standard field in landscape form only (`'854x480'`, `'1280x720'`, `'1920x1080'`, also for
  Seedance), and an unrecognised value falls back to the 480p default silently. The adapter maps
  `480p`/`720p`/`1080p` to those strings; the worker's FFprobe check of the output dimensions
  catches a mismatch. Not re-run (owner limited the smoke to one clip).
- Spend: $0.11.
