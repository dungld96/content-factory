# P7 Design Review Package — Third gateway: Vercel AI Gateway

- Status: **Revision 1, approved by the owner (2026-12-01)**: V1–V8 as proposed ("ok làm đi").
- Date: 2026-12-01
- Request (owner, 2026-12-01): "tôi muốn thêm gateway vercel".
- Baseline: P5 (MixRoute, ADR-0023): gateways are registry providers of kind `gateway` behind the
  capability interfaces, with per-task routes and a bulk gateway switch in Settings.
- Provider facts: `docs/design/p7/vercel-ai-gateway-verification.md`.

P7 adds Vercel AI Gateway as a third gateway on the same pattern as MixRoute. Two things differ
and drive the design: Vercel **publishes prices in its model API** (no curated catalog), and it
**does not return the cost in the raw HTTP response** (a separate generation lookup does).

## 0. Decisions

| ID  | Decision                                                                                                                                                                                                                                                                                                                                                                                  |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1  | **Vercel is a third gateway** (`ai_providers.key = vercel`, kind `gateway`). Adapters in `@acf/ai-core/vercel`, wired only in `packages/ai-runtime/src/providers`. Key in the environment: **`AI_GATEWAY_API_KEY`** (Vercel's documented name); `AI_GATEWAY_BASE_URL`, `AI_GATEWAY_TIMEOUT_MS`                                                                                            |
| V2  | **Phased.** **P7a**: text (script, storyboard) + key check + model import + gateway switch. **P7b**: keyframe images, only after one budget-capped paid smoke call confirms sizes and reference images for the chosen model. Video and voice are **not planned** until Vercel documents image-to-video over HTTP (Veo 3.1 Lite there is text-to-video only) and the speech request schema |
| V3  | **Cost**: after each call the adapter asks `GET /v1/generation?id=…` (up to 3 tries over ~3 s) and records `total_cost` as **reported**. If the lookup is not ready, the call is recorded **estimated** from registry prices (never zero), and a background job retries the lookup later and updates the record to reported (budgets settle on the reported value)                        |
| V4  | **Models and prices from Vercel's API**: the Settings model import reads `GET /v1/models` (public) and records prices with source `official_api` (per token; tiers such as Haiku's > 100,001 tokens kept). New models start disabled, as with OpenRouter. No curated catalog                                                                                                              |
| V5  | **Data policy**: Vercel supports per-request zero data retention and no-training. A route that requires ZDR sends `providerOptions.gateway.zeroDataRetention: true` (and `disallowPromptTraining: true`); `400 no_zdr_providers_available` → invalid request, not retried. Vercel can therefore serve ZDR routes (unlike MixRoute)                                                        |
| V6  | **Key test**: `GET /v1/credits` (authenticated): valid / rejected / unreachable, and Settings shows the credit **balance**. The free monthly credit is not counted as capacity                                                                                                                                                                                                            |
| V7  | **Routing inside Vercel**: no `order`/`only`/fallback models are sent (AI_PROVIDER_STRATEGY §6: no automatic fallback); Vercel picks the provider for the model. The chosen provider is stored in the call metadata when the lookup returns it                                                                                                                                            |
| V8  | **Errors**: 401 → auth failure; 402 → `PROVIDER_BUDGET_EXCEEDED` (no credits / budget; not retried); 403 → policy/plan block (not retried); 429 → retry with `retry-after`; 5xx / timeout → retry; network error after sending → outcome `unknown` (may be charged)                                                                                                                       |

**Out of scope:** keys in the UI; OIDC; BYOK; Vercel's provider fallbacks; video and voice
through Vercel (V2); cost reports beyond the per-call lookup.

## 1. Acceptance (P7a)

| Criterion                                                                                                             | Evidence                                                  |
| --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Script and storyboard run through Vercel with the right model id and OpenAI body                                      | Contract tests on recorded fixtures (no paid calls in CI) |
| Cost is reported from the generation lookup; estimated when it is not ready, then reconciled                          | Unit + integration tests with a mock Vercel server        |
| ZDR routes send the ZDR options; `no_zdr_providers_available` fails without retry                                     | Contract tests                                            |
| Settings: key check shows the balance; model import lists Vercel models with prices; the gateway switch offers Vercel | API integration + E2E                                     |
| 402 / 403 / 429 / 5xx map as V8                                                                                       | Contract tests                                            |

## 2. Implementation plan (one slice at a time)

| Slice | Scope                                                                                                                       |
| ----- | --------------------------------------------------------------------------------------------------------------------------- |
| P7a-1 | `@acf/ai-core/vercel`: LLM adapter, error mapping, generation lookup, key check; fixtures and contract tests; mock provider |
| P7a-2 | Registry: `vercel` provider row, `/v1/models` import (prices, tiers), env config, cost reconciliation job                   |
| P7a-3 | Settings: key status with balance, import from Vercel, gateway switch includes Vercel; docs                                 |
| P7b   | Images (Seedream), after the paid smoke call: implemented 2026-12-03, see §4                                                |

## 3. Risks

- **Cost reported late**: until the lookup answers, the cost is an estimate. Budgets reserve from
  the estimate as today, then settle on the reported value.
- **Price unit not stated** by Vercel's docs; the import checks it against two known list prices
  (Gemini 3.5 Flash Lite, Claude Haiku 5.5) and refuses to import if they disagree.
- **Model ids differ** between gateways (`anthropic/claude-haiku-5.5` vs OpenRouter's id); the
  gateway switch suggests equivalents by family, as in P5.

## 4. Implementation results

**P7a-1 (adapter), 2026-12-01.** `@acf/ai-core/vercel` (new package subpath; the ESLint rule lets
only `packages/ai-runtime/src/providers` import it):

- `VercelLlmProvider`: OpenAI chat body shared with the MixRoute adapter; ZDR routes add
  `providerOptions.gateway { zeroDataRetention, disallowPromptTraining }`; no provider order or
  fallbacks. After a successful call it reads `GET /generation?id=<response id>` up to 3 times
  (1 s apart, configurable) and reports `total_cost`; otherwise `reportedCost: null` (estimate).
  A charged failure (empty output, content filter) carries the looked-up cost on the error.
- `vercelRejection` / `classifyVercelError`: V8 table (401 auth, 402 budget, 403 permission
  denied, `no_zdr_providers_available` invalid request, 429 with `retry-after`, 5xx retried).
- `checkVercelKey` (`GET /credits`: balance as `limitRemaining`, used as `usage`),
  `listVercelModels` (public `GET /models` with prices; odd entries skipped),
  `lookupVercelGenerationCost` / `awaitVercelGenerationCost` (never throw; unknown is `null`).
- Local tests use the existing generic `MockLlmProvider` with `providerKey: 'vercel'`; no new mock.

Deviation: V7 said the provider Vercel chose would be stored with the call; `LlmResult` has no
field for it, so it is read by the lookup but not stored (P7a-2 can add it to the invocation
metadata if wanted).

Evidence: 19 contract tests on a local fixture server (no network, no cost); `@acf/ai-core`
typecheck, build, lint and unit tests (286) pass.

**P7a-2 / P7a-3 (wiring, registry, Settings), 2026-12-01.**

- Environment: `AI_GATEWAY_API_KEY` (length-checked only: the key format is not documented),
  `AI_GATEWAY_BASE_URL` (https in production), `AI_GATEWAY_TIMEOUT_MS`; `.env.example` documents
  them. `ai-runtime` builds `VercelLlmProvider` and the `/credits` key check when the key is set.
  The LLM service ceiling adds 20 s for the cost lookups after a Vercel call (each lookup ≤ 5 s).
- Registry: `VERCEL_PROVIDER_ROW` (kind `gateway`, seeded disabled unless the key is set; models
  are imported, not seeded). `supportsZeroDataRetention('vercel')` is true, so ZDR routes may move
  to Vercel in the gateway switch.
- Import: `POST /ai/models/import` with `gateway: 'vercel'` (text catalog only in P7a; image,
  video and voice answer 422). `apps/api/src/ai/providers/vercel-catalog.ts` reads the public
  `GET /v1/models`, refuses the whole list if a unit anchor (Gemini 3.5 Flash Lite, Claude Haiku
  5.5) is not at its known per-token price, maps `input`/`output`/cache prices and `input_tiers`
  (e.g. ≥ 100,001 prompt tokens), warns on `varies_by_provider`, and keeps only parameters the
  adapter knows (the chat endpoint's documented ones when the model lists none). Prices are
  written by the existing import writer with source `official_api`.
- Settings: the import form offers "Vercel AI Gateway"; the gateway switch lists it automatically
  (every provider of kind `gateway`); the key check shows the balance and credits used.

**Deviation from V3 (cost reconciliation):** `ai_invocations` rows are frozen once completed
(trigger AC011) and budgets settle at completion, so updating an estimated call to its reported
cost later would need a new append-only reconciliation table and budget adjustments. P7a keeps the
lookup at call time only (3 tries, 1 s apart): reported when ready, otherwise recorded as an
estimate from the registry prices, as MixRoute calls are. A reconciliation table is proposed for
later if the first live runs show the lookup often misses.

Evidence: unit tests (`vercel-catalog.test.ts` 6, contract tests 19); `integration:api` +
`integration:worker` 1074/1074 including the Vercel import (preview, apply, tiered prices, image
refused) and the provider lists; lint and typecheck clean. Not yet done: a live call with a real
`AI_GATEWAY_API_KEY` (no key configured) — the first one should confirm the generation lookup
timing and that `/v1/models` parameter names match the adapter's.

**Live verification, 2026-12-02.** Owner's key: the free-tier credit does not cover Gemini 3.5
Flash Lite or Claude Haiku 5.5 (HTTP 403, recorded `PERMISSION_DENIED`, not retried, cost
unknown). `openai/gpt-5.2-fast` (owner's choice) succeeded. The response's `usage.cost` carries
the call's cost (verification record §6), so `VercelLlmProvider` reads it first (`usageCostOf`)
and uses the generation lookup only as a fallback; this resolves the V3 deviation for normal
calls (cost recorded `reported` at completion, equal to the estimate). Contract tests 20/20.
Routes are not switched: the pilot models need purchased credits.

**P7b — keyframe images (Seedream), 2026-12-03.** Unblocked by the owner buying AI Gateway
credits (the free tier refuses every image model, verification record §8). Decided by
recommendation (owner: "làm tiếp đi"), within V1–V8:

- **Protocol.** The `/v1/images/*` endpoints document neither sizes nor reference images, so
  `VercelImageProvider` (`@acf/ai-core/vercel`) speaks the gateway's own image protocol, as
  `@ai-sdk/gateway` does: `POST /v4/ai/image-model` (same origin as `AI_GATEWAY_BASE_URL`), model
  in `ai-model-id`, references in `files`, explicit `size` from the MixRoute Seedream size table
  (1.5K/2K, all ≤ 2.6 MP), `providerOptions.bytedance.watermark: false` (without it Seedream
  stamps "AI generated" on the image). One image per call, no seed.
- **Seedream only.** Other families take other options; the import refuses them. Seedream 5.5 is
  verified live; other Seedream versions import with a "not verified live" warning.
- **Cost.** Read from the response (`providerMetadata.gateway.cost`), generation lookup as
  fallback, estimate only when neither answers. The import records `pricing.image` (5.5:
  $0.035/image) as the estimate rather than the ≤ 2.6 MP tier ($0.02): with one reference image
  Vercel billed $0.028 and the list states no reference price.
- **ZDR.** Vercel lists every Seedream model with `zdr: none`. `supportsZeroDataRetention` is now
  per task: Vercel keeps ZDR for text only, so a ZDR image route is never switched to Vercel
  (gateway switch: `zdr_required`) and `route set --zdr` refuses it; the adapter also refuses a
  ZDR request before sending.
- **Settings / CLI.** Import › Vercel offers Image models; `pnpm ai:registry model
import-vercel-images <key>... [--tier] [--apply]`. Image models start disabled, as every import.
- Import fix found live: image entries list `context_window: 0` / `max_tokens: 0`; the list
  schema accepted only positive values and refused them. 0 now means "not stated".

Evidence: contract tests 29/29 (new: body, refusals, headers/endpoint, cost from the response,
lookup fallback, live 403 shape, empty output); `vercel-catalog.test.ts` (image plans);
gateway-switch test for text-only ZDR; full unit suite passes except the two Windows-environment
files (`deploy/backup.test.ts` EFTYPE, `packages/media` caption render). Live: `pnpm ai:registry
smoke-image bytedance/seedream-5.5 --provider vercel --resolution 2K --max-cost-usd 0.08` → 1152×2048
PNG in 21 s, no watermark, cost **reported $0.02**. Spend on P7b checks: $0.076 (two direct
probes at $0.028 with a reference, one smoke at $0.02). Not run: API integration/E2E suites.

Video (P7c) has its own design package: `docs/design/P7c-design-review-package.md` (implemented
2026-12-03, results in its §6).
