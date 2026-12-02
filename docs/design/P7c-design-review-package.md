# P7c Design Review Package — Video clips through Vercel AI Gateway

- Status: **Revision 1, approved by the owner (2026-12-03)**: C1–C9 as proposed. Smoke reduced to one clip with the cheapest model, only to test the API; no model is chosen (the owner adds models). **Implemented 2026-12-03** (§6). **Implemented 2026-12-03** (§6).
- Date: 2026-12-03
- Request (owner, 2026-12-03): "làm đi" (draft P7c after P7b).
- Baseline: P7 (V1–V8) and P7b (Seedream images through `/v4/ai/image-model`); M5 video lifecycle
  (`VideoProvider`: submit → poll → download; the provider job id is persisted before waiting).
- Provider facts: `docs/design/p7/vercel-ai-gateway-verification.md` §7 (wire protocol) and §9
  (model capabilities, below). No paid video call has been made yet.

Clips start from the approved keyframe (image-to-video). Three facts shape the design:

1. Vercel's video protocol is asynchronous (`start` → `status`), like OpenRouter's, so the existing
   M5 lifecycle fits without new job states.
2. The start request is **capped at 300 KiB** and stored by Vercel; inline images above it fail
   with 413 ("use hosted URLs"). Our keyframes are 1–4 MB PNGs.
3. Most cheap image-to-video models accept the image **only as a URL**. Our object storage is not
   reachable from the internet (local SeaweedFS; staging VPS keeps it private).

## 0. Decisions

| ID  | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | **Protocol.** `POST /v4/ai/video-model/start` (headers as P7b plus `ai-video-model-specification-version: 4`); the returned opaque `operation` is the provider job id. `poll` = `POST /v4/ai/video-model/status { operation }` (`pending` → running; `completed`; `error` → failed with the provider's message; `cancelled`). `download(i)` streams `videos[i]` when it is a URL, or decodes it when it is base64 (re-read from `status`). No blocking `/video-model` call and no webhook: polling already exists and a callback would need a public URL             |
| C2  | **Keyframe sent inline, made to fit.** Before submit the worker prepares the frame with FFmpeg: scale down to the clip's output size (never up), encode JPEG, lower the quality in steps until it fits the model's new optional constraint `maxInlineFrameBytes` (Vercel: 200 KiB raw ≈ 270 KiB base64, leaving room for the prompt). If it cannot fit at the lowest quality step the job fails `INVALID_REQUEST` before any call. The prepared frame is not stored as an asset (it is a transport copy of the approved keyframe; its checksum is logged on the job) |
| C3  | **Only models that take a base64 image.** The import reads `video_capabilities` from `GET /v1/models` (operations, durations, resolutions, aspect ratios, audio, `input_limits.image.supported_sources`) and accepts a model only if it lists `image-to-video`, `9:16` and `base64`. URL-only models (Seedance, Wan 2.6, MiniMax) are refused with that reason. Hosted-URL delivery is deferred: it means exposing storage (or presigned URLs) to the internet and needs its own ADR                                                                                 |
| C4  | **Prices from Vercel's list.** `video_duration_pricing` → `output_video_seconds` per resolution / audio variant, as the OpenRouter video import records them; `mode` tiers (Kling std/pro) import the `std` price and the adapter sends std (confirmed in the smoke call). Token-priced models (`video_token_pricing`) are refused: the estimate would need a token formula Vercel does not publish                                                                                                                                                                  |
| C5  | **Cost.** Read from the `status` response when completed (`providerMetadata.gateway.cost`, as for images), else the generation lookup, else the registry estimate (never zero). The smoke call confirms where it appears                                                                                                                                                                                                                                                                                                                                             |
| C6  | **No ZDR.** Vercel's docs say ZDR rejects async jobs. P7b already keeps Vercel's ZDR to text tasks, so a ZDR clip route never moves to Vercel and the adapter refuses a ZDR request unsent                                                                                                                                                                                                                                                                                                                                                                           |
| C7  | **Silent clips.** `generateAudio: false` as in M5 (voice-over comes from TTS); prices use the silent variant where Vercel lists one                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| C8  | **Job id length.** `generation_jobs.provider_job_id` is `VarChar(200)`. If the smoke call shows a longer `operation`, a migration widens it to `text` (append-only change, documented in DATABASE.md)                                                                                                                                                                                                                                                                                                                                                                |
| C9  | **Errors** as V8; status `error` → `PROVIDER_ERROR` after acceptance (cost unknown unless reported); 402 / "minimum balance" → `PROVIDER_BUDGET_EXCEEDED` (video needs a $10 balance). Orphaned operations are handled by the existing M7 recovery (poll by the stored id)                                                                                                                                                                                                                                                                                           |

**Out of scope:** hosted-URL keyframes (C3), webhooks, first+last-frame and reference-to-video
modes, generated audio, Vercel speech (TTS).

## 1. Candidate models (from `/v1/models`, 2026-12-03)

Image-to-video, 9:16, base64 image accepted. Listed price per second at 720p, silent where split.

| Model                                  | $/s 720p | Durations (s) | ZDR  | Note                         |
| -------------------------------------- | -------- | ------------- | ---- | ---------------------------- |
| `spacexai/grok-imagine-video-1.5-lite` | 0.03     | 1–15          | none | cheapest that fits           |
| `klingai/kling-v2.5-turbo-i2v` (std)   | 0.042    | 5, 10         | none | std/pro mode                 |
| `klingai/kling-v2.6-i2v` (std)         | 0.042    | 5, 10         | none |                              |
| `spacexai/grok-imagine-video-1.5`      | 0.14     | 1–15          | none |                              |
| `google/veo-3.1-fast-generate-001`     | 0.10     | 4, 6, 8       | all  | ZDR not usable (C6)          |
| `klingai/kling-v3.0-i2v` (std)         | 0.168    | 3–15          | none | same family as today's route |

For comparison, today's local clip route is Kling v3.0 std on OpenRouter at $0.084/s; Veo 3.1 Lite
(the pilot model) is text-to-video only on Vercel. Vercel lists Kling v3.0 at twice OpenRouter's
price, so Vercel video is worth it mainly for models OpenRouter lacks or for the cheap tier above.

**Recommendation:** smoke-test `grok-imagine-video-1.5-lite` and `kling-v2.5-turbo-i2v` (one 5 s
720p 9:16 silent clip each from the same keyframe, about $0.15 + $0.21), then the owner picks
by looking at the two clips.

## 2. Implementation plan (one slice at a time)

| Slice | Scope                                                                                                                                                                                                                                                          |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P7c-0 | Paid smoke (cap **$1.00**): two direct calls (§1). Record: `operation` length, status shape, where the cost appears, URL vs base64 output, whether `size`/`mode` options are honoured, the 300 KiB cap with a prepared JPEG. Update the verification record §9 |
| P7c-1 | `VercelVideoProvider` (`@acf/ai-core/vercel`): start/status/download, error mapping, contract tests from the smoke fixtures, mock in local tests                                                                                                               |
| P7c-2 | Frame preparation (worker, `@acf/media` FFmpeg, safe arguments) + `maxInlineFrameBytes` constraint; unit tests with fixture images; never upscales                                                                                                             |
| P7c-3 | Import from `video_capabilities` + prices (C3, C4); Settings › Import › Vercel offers Video; CLI `model import-vercel-videos`; C8 migration if needed; docs                                                                                                    |

## 3. Acceptance

| Criterion                                                                                     | Evidence                                                           |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| A scene clip renders through Vercel from the approved keyframe, 9:16, the chosen duration     | E2E with mocked provider; one live `smoke-video --provider vercel` |
| The start request stays under 300 KiB for any keyframe; too-large frames fail before the call | Unit tests (frame preparation), contract test on body size         |
| Provider job id persisted before polling; worker restart resumes polling, no resubmit         | Integration test (existing M5/M7 recovery with the Vercel mock)    |
| Cost recorded `reported` when Vercel reports it, else estimated (never zero)                  | Contract tests; live smoke                                         |
| URL-only and token-priced models are refused at import with the reason                        | Unit tests (catalog)                                               |
| ZDR clip routes stay off Vercel                                                               | Existing gateway-switch test (P7b)                                 |

## 4. Risks

- **Quality of the downscaled JPEG frame**: the frame is reduced to the output size (720p), which
  the model works at anyway; the smoke compares the clip with today's route.
- **Polling cost/time**: clips may take minutes; the existing poll interval and timeout apply.
- **Undocumented protocol**: the `/v4/ai` paths come from the open-source `@ai-sdk/gateway`, not
  from the REST docs; the protocol-version header pins it, and contract tests catch drift.
- **Minimum balance**: video stops working below $10 of credit (402/403 → budget error, no retry).

## 5. Owner decisions needed

1. Approve C1–C9 (or change any).
2. Approve the P7c-0 smoke budget: **$1.00** cap, two clips (§1).
3. After the smoke: choose the clip model (or keep the current route).

Owner answers (2026-12-03): 1 approved; 2 reduced to one clip with the cheapest model, only to
test the API; 3 no model is chosen or routed — the owner adds models.

## 6. Results (2026-12-03)

| Slice | Done                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P7c-0 | One clip, `grok-imagine-video-1.5-lite`, 5 s, 9:16, silent, **$0.11** reported by `/v1/generation` (verification record §10). `operation` = `{ gatewayJobId }` (~45 chars: no C8 migration). Output is a URL on the upstream host. `resolution: '720x1280'` was ignored (400×736 output): the adapter sends the landscape form (`1280x720`) and the ratio in `aspectRatio`                                                                                                                                          |
| P7c-1 | `VercelVideoProvider` (`packages/ai-core/src/vercel/video-provider.ts`). Provider job id = `<modelKey> <operation JSON>` (the status call needs the model header), ≤ 200 chars or the start counts as an unknown outcome. Start body > 300 KiB → refused unsent. Cost: status `providerMetadata.gateway.cost`, else the generation lookup (live: there). The download URL gets no gateway key; https only; base64 decoded                                                                                           |
| P7c-2 | `prepareInlineFrame` (`packages/media/src/frame.ts`): FFprobe size, scale down to the clip box (never up, even sizes), MJPEG `-q:v` 2→24 until ≤ cap, argument arrays only. New optional constraint `maxInlineFrameBytes` (16 KiB–20 MiB). The worker uses it only when the model sets it; the keyframe asset is unchanged; the prepared frame's checksum is logged (`video_frame_prepared`); too large → `INVALID_REQUEST` before any call                                                                         |
| P7c-3 | `planVercelVideoModel` / `planVercelVideoImport`: accepts `image-to-video` + `9:16` + base64 image source; refuses URL-only, text-only and token-priced models with the reason. `video_duration_pricing` → `output_video_seconds` per resolution/audio variant; Kling `std` imported (`pro`, voice control skipped); constraints carry `maxInlineFrameBytes: 204800`. Settings › Import › Vercel offers Video; CLI `pnpm ai:registry model import-vercel-videos <key>... [--tier] [--apply]`; models start disabled |

Notes against the decisions:

- **C4 mode**: the adapter sends no `mode`; Vercel's default is `std`, so the `std` price is the
  estimate (the import says so). Not confirmed live for Kling (only Grok was called).
- **C6**: `VideoRequest` has no ZDR flag (ZDR exists for no video endpoint); a ZDR route cannot
  switch to Vercel because `supportsZeroDataRetention('vercel', 'video')` is false (P7b test).
- **Acceptance not yet shown**: an end-to-end clip through the worker with a Vercel model
  (`smoke-video --provider vercel`) needs a model the owner imports and enables; not run (paid).

Evidence: contract tests 37/37 (`vercel/contract.test.ts`, 8 new for video from the §10
shapes); `frame.test.ts` 4/4; `video.test.ts` (output box, constraint bounds);
`vercel-catalog.test.ts` 12/12; integration `registry-import` (video import with prices and the
cap, URL-only refusal, TTS still 422) and `media-processor` (JPEG first frame within the cap);
`integration:api` + `integration:worker` 1076/1076. Lint and typecheck clean. Unit suite passes
except the 12 known Windows-environment failures (`deploy/backup.test.ts` EFTYPE,
`packages/media` caption render).
