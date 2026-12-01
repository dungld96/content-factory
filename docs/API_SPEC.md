# REST API Specification

Base path: `/api/v1`  
Format: JSON  
Authentication: server-side sessions in an HttpOnly cookie (ADR-0009, §0.1). Every endpoint except health, login and (outside production) the OpenAPI document requires a session.

Requests and responses are validated with Zod schemas from `packages/contracts`; the same
schemas generate the OpenAPI 3.1 document (`GET /openapi.json`). This file is the readable
overview; the OpenAPI document is the exact contract.

Roles: `owner` > `editor` > `viewer` per project. Unless noted, reads need viewer and changes
need editor.

## 1. Health

Health endpoints are unauthenticated and are never rate limited by business rules.

### `GET /health`
Liveness. Returns `200` while the process is running. It never touches dependencies.

```json
{ "status": "ok", "service": "acf-api", "version": "0.0.0", "uptimeSeconds": 12, "timestamp": "2026-11-17T04:02:41.171Z" }
```

### `GET /health/ready`
Readiness. Checks PostgreSQL (`SELECT 1`) and Redis (`PING`). Each check has a timeout
(`HEALTH_CHECK_TIMEOUT_MS`, default 2000 ms). Returns `200` when every check is `ok`, otherwise
`503`. Failure reasons are limited to `unreachable` or `timeout`; driver messages are never
returned. The response has `Cache-Control: no-store`.

```json
{
  "status": "error",
  "timestamp": "2026-11-17T04:02:50.378Z",
  "checks": {
    "database": { "status": "ok", "latencyMs": 2 },
    "redis": { "status": "error", "latencyMs": 41, "error": "unreachable" }
  }
}
```

Schemas: `packages/contracts/src/health.ts`.

### Correlation IDs
Every response carries `x-correlation-id`. A caller-supplied value is echoed only if it matches
`[A-Za-z0-9._-]{8,128}`; otherwise the server generates a UUID. The same ID appears in server
logs and in error bodies (§11).

## 2. Authentication

Design: ADR-0009 and `docs/design/M1-design-review-package.md` §5. The browser talks only to
the Next.js origin, which rewrites `/api/v1/*` to the API.

- **Session cookie**: `acf_sid` locally, `__Host-acf_sid` when `SESSION_COOKIE_SECURE=true`
  (required in production): `HttpOnly; SameSite=Lax; Path=/`, no `Domain`, rolling 24 h idle
  expiry, 7 d absolute expiry. The server stores only `SHA-256(session ID)`.
- **Origin check**: every `POST`/`PUT`/`PATCH`/`DELETE` must send an `Origin` listed in
  `WEB_ORIGINS`, or, without `Origin`, `Sec-Fetch-Site: same-origin`. Otherwise
  `403 ORIGIN_REJECTED`. This includes login.
- **CSRF**: every state-changing request from a signed-in user sends `x-csrf-token`. The token
  comes from the login response or `GET /auth/csrf`, is bound to the session, and stops working
  after logout or re-login. Missing or invalid: `403 CSRF_INVALID`.
- **Check order**: Origin (`403`) → session (`401 UNAUTHORIZED`) → CSRF (`403`) → request
  validation (`400`).
- Roles are read from the database on every request; a disabled account loses its sessions
  immediately.

### `POST /auth/login`
Public, throttled per client IP (`LOGIN_RATE_LIMIT_PER_MINUTE`, default 10; then
`429 RATE_LIMITED`).

```json
{ "email": "owner@example.com", "password": "…" }
```

`200` sets the session cookie and returns:

```json
{ "user": { "id": "uuid", "email": "owner@example.com", "displayName": "Owner" }, "csrfToken": "…" }
```

Unknown email, wrong password and disabled account all return the same
`401 INVALID_CREDENTIALS`, with no cookie. If the API is configured for Secure cookies but the
request did not arrive over HTTPS through the trusted proxy, login fails closed with
`500 SESSION_COOKIE_NOT_SET`.

### `POST /auth/logout`
Revokes the session immediately and clears the cookies. `204`.

### `GET /auth/me`
```json
{
  "user": { "id": "uuid", "email": "owner@example.com", "displayName": "Owner" },
  "isOperator": false,
  "locale": "vi",
  "memberships": [{ "projectId": "uuid", "projectSlug": "ngan-khanh", "projectName": "Ngân Khánh", "role": "owner" }]
}
```

`locale` is the interface language the user chose (`en` or `vi`, redesign R-D6); `null` follows
the browser.

### `PATCH /auth/me/preferences`
`{ "locale": "en" | "vi" | null }` → the updated `GET /auth/me` body. The signed-in user's own
preferences only; CSRF token required.

### `GET /auth/csrf`
`{ "csrfToken": "…" }` for the current session.

Accounts are created only with the CLI (`pnpm user:create`); there is no sign-up endpoint
(decision D6). Schemas: `packages/contracts/src/auth.ts`.

## 3. Projects

Schemas: `packages/contracts/src/projects.ts`.

**Access rules (all workspace endpoints):** roles are `owner` > `editor` > `viewer` per project
and are checked in services on every request. A caller who is not a member of the project gets
`404 NOT_FOUND` (indistinguishable from a missing project; decision D7). A member whose role is
too low gets `403 FORBIDDEN`. Any change under an archived project returns `409 ARCHIVED`; reads
still work. Single-resource responses carry an `ETag`; `PATCH` honours `If-Match` (§12).

| Endpoint | Minimum role |
|---|---|
| `POST /projects` | any signed-in user (becomes owner) |
| `GET /projects` | lists the caller's memberships only |
| `GET /projects/:projectId`, `GET …/members`, `GET …/channels`, `GET …/content`, `GET /channels/:id`, `GET /content/:id` | viewer |
| channel and content create / update / archive | editor |
| `PATCH /projects/:projectId`, `POST /projects/:projectId/archive`, member add / change / remove | owner |

### `POST /projects`
Create a project. `slug` is globally unique (`409 SLUG_TAKEN`). `defaultLanguage` is a BCP 47
tag (canonicalized, e.g. `en-us` → `en-US`); `timezone` is an IANA zone. Returns `201` with the
project, including the caller's `role`.

Request:
```json
{
  "name": "Ngân Khánh Content",
  "slug": "ngan-khanh-content",
  "defaultLanguage": "vi",
  "timezone": "Asia/Ho_Chi_Minh"
}
```

### `GET /projects`
The caller's projects, newest first, paginated. Archived projects are hidden unless
`?includeArchived=true`.

### `GET /projects/:projectId`
Get project details.

### `PATCH /projects/:projectId`
Update `name`, `slug`, `description`, `defaultLanguage`, `timezone` (owner).

### `POST /projects/:projectId/archive`
Archive the project (owner). It becomes read-only and leaves the default list.

### `POST /projects/:projectId/restore`
Restore an archived project (owner, idempotent); it becomes writable again.

### Members
- `GET /projects/:projectId/members` → `{ "data": [{ "userId", "email", "displayName", "role", … }] }`.
- `POST /projects/:projectId/members` with `{ "email", "role" }` adds an existing active user
  (`404 USER_NOT_FOUND`, `409 ALREADY_MEMBER`).
- `PATCH /projects/:projectId/members/:userId` with `{ "role" }`; `DELETE` removes the member.
- A project always keeps at least one owner: demoting or removing the last owner returns
  `409 LAST_OWNER`. Concurrent owner changes are serialized on the project row (ADR-0011).

### Channels
- `POST /projects/:projectId/channels` with `{ "name", "slug", "platform", "handle"?, "description"? }`;
  `platform` is `tiktok`, `instagram_reels`, `youtube_shorts` or `other`; `slug` is unique per
  project (`409 SLUG_TAKEN`).
- `GET /projects/:projectId/channels` (paginated, `includeArchived`), `GET /channels/:channelId`,
  `PATCH /channels/:channelId`, `POST /channels/:channelId/archive`,
  `POST /channels/:channelId/restore` (idempotent).
- Sending `""` for an optional text field clears it.

## 4. Characters and environments

ADR-0010. Characters and environments have the same
endpoints; replace `characters`/`character-versions`/`characterId` with
`environments`/`environment-versions`/`environmentId`. Schemas: `packages/contracts/src/brand.ts`.
Reads need viewer; everything else needs editor. Changes under an archived character/environment
(or project) return `409 ARCHIVED`.

| Endpoint | Notes |
|---|---|
| `POST /projects/:projectId/characters` | `{ name, slug, description? }`; slug unique per project |
| `GET /projects/:projectId/characters` | paginated; each item includes `master: { id, version, approvedAt } \| null` |
| `GET /characters/:characterId`, `PATCH`, `POST …/archive`, `POST …/restore` | name/slug/description only; the master is never client-writable; restore is idempotent |
| `POST /characters/:characterId/versions` | new **draft**: `{ description, rules?, primaryAssetId?, assets? }`, or `{ basedOnVersionId }` to copy an older version (fields given override the copy) |
| `GET /characters/:characterId/versions` | paginated, newest first |
| `GET /character-versions/:versionId` | includes `assets: [{ assetId, sortOrder, note }]` |
| `PATCH /character-versions/:versionId` | drafts only (`409 VERSION_IMMUTABLE`); `If-Match` |
| `PUT /character-versions/:versionId/assets` | replaces a draft's links; changes the version's ETag; `If-Match` |
| `POST /character-versions/:versionId/approve` | `If-Match` (the ETag the reviewer saw) |

`rules` is the character's identity rules or the environment's visual rules (a JSON object, at
most 50 KB).

**Approval.** A draft becomes `approved` and the character's master in one transaction. The
master is always the highest-numbered approved version (decision D1). Errors:
`409 ALREADY_APPROVED` (with the version in `error.current`), `409 STALE_DRAFT` (the draft is
numbered below the master: create a new draft `basedOnVersionId` it instead), `409 ASSET_ARCHIVED`,
`412 PRECONDITION_FAILED`. Approved versions and their links never change. Rollback is
append-only: base a new draft on the old version and approve it.

Referenced assets must belong to the same project (`422 REFERENCE_NOT_FOUND`) and be active when
first referenced (`409 ASSET_ARCHIVED`). An asset archived later can stay on a draft, but that
draft cannot be approved (decision U4).

## 5. Content

A content item is one **variant** of a **content master** (the shared brief; ADR-0015). Schemas:
`packages/contracts/src/content.ts`, `content-masters.ts`.

### `POST /projects/:projectId/content`
Creates a master **and** this item as its first variant.

Request:
```json
{
  "title": "5 useful desk gadgets",
  "format": "short_video",
  "language": "vi",
  "targetDurationSeconds": 30,
  "aspectRatio": "9:16",
  "brief": {
    "topic": "Useful technology products for office workers",
    "audience": "Vietnamese office workers",
    "objective": "education_and_affiliate",
    "tone": "modern, friendly",
    "callToAction": "Follow for more useful tech"
  }
}
```

The brief accepts `topic` (required), `audience`, `objective`, `tone`, `callToAction`, `notes` and
up to 20 `sourceUrls` (http/https), `characterId`, `environmentId` and up to 4
`productAssetIds` (Library `reference`/`image` assets of the project: product photos sent as
references with every keyframe; an archived, rejected or foreign asset is a brief error
`brief.productAssetIds.N`, and image estimate/generate answer `422 REFERENCE_INVALID`); unknown
keys are rejected. `channelId` (optional) must be an
active channel of the same project (`422 REFERENCE_NOT_FOUND`, `409 ARCHIVED`). Optional
`targetPlatform` (`tiktok`, `instagram_reels`, `youtube_shorts`, `other`): with a channel it must
equal the channel's platform (`422 PLATFORM_CHANNEL_MISMATCH`); a format the platform does not
accept is `422 FORMAT_PLATFORM_INCOMPATIBLE`. `status` is set by the server (`draft`).

Responses include `contentMasterId`, `targetPlatform` (effective: the channel's platform when a
channel is set), `masterBriefRevision` and `masterBriefStale`.

### `GET /projects/:projectId/content`
List content items, newest first, paginated. Filters: `channelId`, `status`, `includeArchived`.

### `GET /content/:contentId`
Get item details and current production status.

### `POST /content/:contentId/archive`
Archive the content item (editor). Nothing is deleted. Refused with `409 CONTENT_HAS_ACTIVE_JOBS`
while one of its jobs is queued or running.

### `POST /content/:contentId/restore`
Restore an archived item (editor, idempotent). `409 ARCHIVED` while its content master (or
project) is archived: restore the master first.

### `PATCH /content/:contentId`
Update `title`, `channelId` (or `null`), `targetPlatform`, `targetDurationSeconds`,
`aspectRatio`, `language`, `brief`, `voiceProfileId` (active profile of the same project, or
`null`), `voiceEnabled` (P4d: `false` switches the voice-over off for the item: voice-over
estimate and generation answer `409 VOICE_DISABLED`, the render plan never asks for voice-overs and
renders carry the audio block with the voice layer off). `format` and `status` are not writable.

### Content masters

| Endpoint | Viewer | Editor/Owner | Notes |
|---|:-:|:-:|---|
| `POST /projects/:projectId/content-masters` | 403 | 201 | `{ title, brief, language }`; no variant |
| `GET /projects/:projectId/content-masters` | ✓ | ✓ | Paginated, newest first; `activeVariantCount`; `includeArchived` |
| `GET /content-masters/:masterId` | ✓ | ✓ | With all variants, newest first |
| `PATCH /content-masters/:masterId` | 403 | ✓ | `title`, `brief`, `language`; `If-Match`; a brief change increments `briefRevision` and marks variants stale |
| `POST /content-masters/:masterId/variants` | 403 | 201 | `{ format, targetDurationSeconds, aspectRatio, title?, language?, channelId?, targetPlatform? }`; copies the master brief; `409 ARCHIVED` for an archived master |
| `POST /content/:contentId/brief/resync` | 403 | ✓ | Copies the master's current brief into the item; `If-Match` |
| `POST /content-masters/:masterId/archive` | 403 | ✓ | `409 MASTER_HAS_ACTIVE_VARIANTS` until every variant is archived |
| `POST /content-masters/:masterId/restore` | 403 | ✓ | Idempotent; its variants stay archived until restored one by one |

## 6. Production runs and jobs

| Endpoint | Behaviour |
|---|---|
| `GET /production-runs/:runId` | Run with its jobs and cost |
| `POST /production-runs/:runId/cancel` | Stops queued work; a running call finishes and its result is discarded. A submitted video is recorded `outcome_unknown` (the provider may still charge) |
| `GET /content/:contentId/jobs` | The item's jobs, newest first (`queuedAt`, then id), without events; filters `kind`, `status`; paged (`limit`, `cursor`). Viewer |
| `GET /generation-jobs/:jobId` | Status, attempts, events, sanitized error, cost (`reportedUsd`, `estimatedUsd`, `unknownCalls`) |
| `POST /generation-jobs/:jobId/recheck` | Immediate, free status read of a running video job |
| `GET /generation-jobs/:jobId/delivered-output` | Viewer (P3d). The paid clip or voice-over the job received, as stored **before** validation, for preview: the stored type, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, single byte ranges. `404` when nothing was stored, `410 ALREADY_FINISHED` (`current.assetId`) once it became an asset |

Runs are created by the generate endpoints below; every generate endpoint returns `202` with job
IDs and never waits for the work. Clients poll the run or job.

### `POST /production-runs/:runId/resume`
Editor. Body `{ acceptPossibleDoubleCharge?, acceptOverBudget?, acceptUnknownCost?,
confirmedEstimateUsd? }`. Each failed or canceled job of the run is requested again for the same
scope (text: the same stage of the item; scene jobs: those scenes, with the original count,
resolution, seed and audio options; render: the same captions and music) through the normal
endpoint's planning, budget checks and reuse, in **one new run** whose `resumedFromRunId` names
the old one. Skipped: `superseded` (a later job of the same stage and scope succeeded),
`in_progress` (one is queued or running), `outcome_unknown` (ended `SUBMIT_OUTCOME_UNKNOWN` or
`CALL_OUTCOME_UNKNOWN`, or `OUTPUT_NOT_STORED`: paid and lost; resumed only with
`acceptPossibleDoubleCharge: true`), `finished_without_charge` (P3d: a clip or voice-over job that
failed **after** its output was delivered, with `MEDIA_TOOLS_MISSING`, `STORAGE_UNAVAILABLE`,
`WORKER_LOST` or `INTERNAL_ERROR`, gets a *finish* job in its own run: it validates and stores the
delivered file, never calls the provider, reserves nothing and needs no confirmation; a second
Resume is `409`). When only finish jobs were created, `run` is their run. Job DTOs carry
`deliveredAt`, `hasDeliveredOutput`, `finishable` and `recoverFromJobId`. `202 { resumedFromRunId, run, skipped }`;
`409 NOTHING_TO_RESUME` (skips in `error.current`) and every error of the underlying request
(`402`/`409` budget, `409 ESTIMATE_CHANGED` for clips without `confirmedEstimateUsd`, ...).

## 7. Script and storyboard

| Endpoint | Behaviour |
|---|---|
| `POST /content/:contentId/brief/validate` | Deterministic brief check (no LLM): `errors` (block generation), `warnings`, claim `flags` |
| `POST /content/:contentId/scripts/generate` | `202 { productionRunId, job, reused }`. Body `{ modelKey?, regenerate? }`, optional `Idempotency-Key` header. Identical inputs reuse the earlier result (`reused: true`, no new cost) unless `regenerate` |
| `GET /content/:contentId/scripts`, `GET /scripts/:id` | Versions newest first; `content` is the schema-validated script with the content plan; `isApproved` marks gate 1 |
| `PATCH /scripts/:id` | Body `{ content }` (full script): **new** version based on `:id` (201); the original never changes |
| `POST /scripts/:id/approve`, `POST /scripts/:id/reject` | One-time review (`{ note? }` on reject). Approval moves gate 1 and clears gate 2 (older storyboards become stale) |
| `POST /scripts/:id/storyboards/generate` | `202`, only from the approved script |
| `GET /content/:contentId/storyboards`, `GET /storyboards/:id` | Versions with `stale`, `isApproved`; detail includes scenes |
| `PATCH /scenes/:sceneId` | Partial scene: **new** storyboard version with that scene changed (201); numbering and total duration (target ± max(1 s, 5 %)) re-validated. `requiredReferenceAssetIds` must be active, non-rejected `reference`/`image` assets of the project (`422 REFERENCE_INVALID`) |
| `POST /storyboards/:id/approve`, `/reject` | One-time review; approval sets gate 2; a stale storyboard is refused |

Storyboard jobs (template `storyboard.v2`) are given the routed clip model's lengths and the
voice profile's narration pace; a scene with another length breaks the rule
`scene_duration_allowed` ("10 s is not a clip length; use one of 4, 6, 8 s"), which the one repair
call fixes or the job fails with `OUTPUT_INVALID`. Rule errors on edits (`422`) list each broken
rule with the measured values in `details`.

Errors: `BRIEF_INVALID` (422, details list the errors), `NO_MODEL_ROUTE` (422),
`GENERATION_IN_PROGRESS` (409, one active job per content item and kind), `INVALID_PIPELINE_STATE`
(409), `SCRIPT_NOT_APPROVED` (409), `STALE_STORYBOARD` (409), `ARTIFACT_IMMUTABLE` (409),
`NOT_CANCELABLE` (409).

## 8. Scene media

Media endpoints work on a storyboard: one request plans every scene (or the listed ones), creates
**one job per scene**, and reuses earlier results. Each has an `estimate` endpoint (free, writes
nothing) and a `generate` endpoint.

### Images (keyframes)

Schemas: `packages/contracts/src/images.ts`.

| Endpoint | Viewer | Editor/Owner | Notes |
|---|:-:|:-:|---|
| `POST /storyboards/:storyboardVersionId/images/estimate` | ✓ | ✓ | Body as below; returns the per-scene plan and price. No cost, nothing written |
| `POST /storyboards/:storyboardVersionId/images/generate` | 403 | 202 | Queues the scenes whose plan is `generate`; reuses keyframes of identical scenes |
| `GET /storyboards/:storyboardVersionId/images` | ✓ | ✓ | Per scene: keyframe, candidates (incl. identical earlier scenes), active and last job; `keyframesComplete` = gate 3 |
| `PUT /scenes/:sceneId/keyframe` | 403 | ✓ | `{ assetId }`: an approved, active image of the scene's content item (`409 KEYFRAME_INVALID` otherwise) |
| `POST /assets/:assetId/approve`, `/reject` | 403 | ✓ | Images and reference images only (`422 ASSET_NOT_REVIEWABLE`); a keyframe cannot be rejected (`409 KEYFRAME_INVALID`) |

Request body (estimate and generate):

```json
{
  "sceneIds": ["uuid"],
  "count": 1,
  "resolution": "2K",
  "modelKey": "bytedance-seed/seedream-5-0-flash",
  "seed": 7,
  "regenerate": false,
  "acceptUnknownCost": false,
  "referenceAssetIds": ["uuid"]
}
```

All fields are optional. Defaults: every scene without a keyframe, 1 candidate (at most 4), 2K
when the model supports it, the model routed to `image_generation` (`pnpm ai:registry route set
image_generation <modelKey> [--zdr]`). Per scene the plan says `generate`, `reuse_keyframe`
(an identical scene of an earlier storyboard version already has a keyframe), `skip_has_keyframe`,
`skip_existing_result` (identical inputs already produced candidates; `regenerate: true` overrides)
or `skip_in_progress`. A scene listed explicitly in `sceneIds` is generated even when it has a
keyframe. References sent with each scene: the character master's primary asset, the environment
master's primary asset, then the scene's reference assets; each must have a stored file. The
brief's product photos are sent with every scene (after the character). `referenceAssetIds`
keeps only those references (e.g. to fit the model's limit); each id must be a reference of a
selected scene (`422 REFERENCE_INVALID` otherwise).

Errors: `409 STORYBOARD_NOT_APPROVED` (gate 2), `409 INVALID_PIPELINE_STATE`, `409
GENERATION_IN_PROGRESS`, `422 NO_MODEL_ROUTE`, `422 MODEL_LIMITS` (resolution, aspect ratio or
seed not supported), `422 REFERENCES_EXCEED_MODEL_LIMIT` (`error.current` =
`{ modelKey, maxReferences, scenes: [{ sceneId, sceneNumber, references: [{ assetId, role }] }] }`
for the scenes over the limit; resend with `referenceAssetIds` or another model), `422
REFERENCE_FILE_MISSING`, `422
UNKNOWN_COST_NOT_ACCEPTED` (the plan is in `error.current`; resend with `acceptUnknownCost: true`),
`503 STORAGE_NOT_CONFIGURED`.

Content status: `storyboard_review`/`asset_review` → `generating_assets` when jobs are queued →
`asset_review` once the item's last image job ends with at least one candidate (otherwise back to
the starting status). Canceling the run (`POST /production-runs/:runId/cancel`) settles the same
way. Image jobs appear in `GET /generation-jobs/:jobId` and `GET /production-runs/:runId` with
`kind: image_generation`.

### Clips, voice-overs and voice profiles

Schemas: `packages/contracts/src/media.ts`.

| Endpoint | Viewer | Editor/Owner | Notes |
|---|:-:|:-:|---|
| `POST /storyboards/:storyboardVersionId/videos/estimate` | ✓ | ✓ | Per scene: action, scene seconds, billed seconds, price; total, `requestBudgetUsd` (the project's per-request budget, `null` = none), `providerRetainsInputs` |
| `POST /storyboards/:storyboardVersionId/videos/generate` | 403 | 202 | Same body + `confirmedEstimateUsd` (the total shown; `null` confirms an unknown one) |
| `GET /storyboards/:storyboardVersionId/videos` | ✓ | ✓ | Per scene: keyframe, clip, candidates, active/last job, provider `progress`; `clipsComplete` |
| `PUT /scenes/:sceneId/clip` | 403 | ✓ | `{ assetId }`: an approved clip of the scene or generated from its keyframe |
| `POST /generation-jobs/:jobId/recheck` | 403 | 202 | "Check again": an immediate status read of a running video job the provider accepted (free) |
| `POST /storyboards/:storyboardVersionId/voiceovers/estimate` | ✓ | ✓ | Per scene: action, characters, price (the content item's voice profile) |
| `POST /storyboards/:storyboardVersionId/voiceovers/generate` | 403 | 202 | Queues one TTS job per scene with voice-over text |
| `GET /storyboards/:storyboardVersionId/voiceovers` | ✓ | ✓ | Per scene: text, voice-over, candidates (generated + imported uploads), `exceedsScene`; `voiceoversComplete` |
| `PUT /scenes/:sceneId/voiceover` | 403 | ✓ | `{ assetId }`: an approved generated voice-over or imported `voiceover` upload |
| `GET /projects/:projectId/voice-profiles` | ✓ | ✓ | `?includeArchived=true` |
| `POST /projects/:projectId/voice-profiles` | 403 | 201 | `{ name, modelKey, voice, language, speed?, instructions? }`; the voice is checked against the model's voices |
| `PATCH /voice-profiles/:voiceProfileId` | 403 | ✓ | Past jobs keep their snapshot |
| `POST /voice-profiles/:voiceProfileId/archive` | 403 | ✓ | |
| `POST /assets/:assetId/approve`, `/reject` | 403 | ✓ | Now also clips (`video`) and `audio`; a selected clip/voice-over cannot be rejected (`409 SCENE_SELECTION_INVALID`) |

Video request body (estimate and generate):

```json
{
  "sceneIds": ["uuid"],
  "resolution": "720p",
  "generateAudio": false,
  "modelKey": "mock/still-video",
  "seed": 7,
  "regenerate": false,
  "acceptUnknownCost": false,
  "confirmedEstimateUsd": "0.6"
}
```

Defaults: every scene with a keyframe and no clip, 720p, no native audio, the model routed to
`video_generation` (`pnpm ai:registry route set video_generation <modelKey>`). The clip length
requested from the provider (`requestedSeconds`) is the smallest supported duration ≥ the scene;
`billedSeconds` is that or the model's minimum billed seconds, if higher (estimates and budget
reservations use it). Plan actions: `generate`, `reuse_clip`,
`skip_has_clip`, `skip_existing_result`, `skip_in_progress`, `skip_no_keyframe`,
`skip_exceeds_model_maximum`. Voice-over actions: `generate`, `reuse_voiceover`,
`skip_has_voiceover`, `skip_existing_result`, `skip_in_progress`, `skip_no_text`.

Errors: `409 STORYBOARD_NOT_APPROVED`, `409 ESTIMATE_CHANGED` (no or a lower confirmed total; the
current plan is in `error.current`), `402 BUDGET_EXCEEDED` / `409 BUDGET_CONFIRMATION_REQUIRED`
(budgets, §10), `422 UNKNOWN_COST_NOT_ACCEPTED`, `409
VOICE_PROFILE_REQUIRED`, `409 CLIP_INVALID`, `409 VOICEOVER_INVALID`, `409 SCENE_SELECTION_INVALID`
(AC016), `409 JOB_NOT_RECHECKABLE`, `409 GENERATION_IN_PROGRESS`, `422 NO_MODEL_ROUTE`, `422
MODEL_LIMITS`, `422 REFERENCE_FILE_MISSING` (keyframe file), `503 STORAGE_NOT_CONFIGURED`.

Job error codes shown to the user (video): `SUBMIT_OUTCOME_UNKNOWN` (never resubmitted
automatically; regenerating may be charged twice; the reservation is held), `PROVIDER_FAILED`/`_CANCELLED`/`_EXPIRED`,
`PROVIDER_TIMEOUT` (followed for 6 h), `OUTPUT_INVALID` (FFprobe), `OUTPUT_EXPIRED`. Canceling a
run with a submitted video records its invocation as `outcome_unknown` (`CANCELED_BY_USER`): the
provider has no cancel endpoint and may still charge.

Text and voice-over jobs end with `CALL_OUTCOME_UNKNOWN` when a provider call timed out or lost
its connection after sending: it is not retried automatically, its reservation is held, and a
resume needs `acceptPossibleDoubleCharge`. Image calls are retried (all-or-nothing billing). Every
job code is listed in `JOB_ERROR_CODES` (`packages/content-domain/src/job-errors.ts`); job DTOs
also carry `storyboardSceneId` (scene media jobs, else `null`).

Content status: as for images (`generating_assets` while any scene media job is active, then
`asset_review`).

## 9. Assets and renders

### Asset metadata

Schemas: `packages/contracts/src/assets.ts`.

| Endpoint | Role | Notes |
|---|---|---|
| `POST /projects/:projectId/assets` | editor | registers metadata; see rules below |
| `GET /projects/:projectId/assets` | viewer | paginated; filters `assetType`, `contentItemId`, `includeArchived`, `purpose` (`voiceover`/`music`), `approvalStatus`, `q` (file name or label, case-insensitive), `collectionId` |
| `GET /projects/:projectId/collections` | viewer | Collections with `itemCount` (`includeArchived`) |
| `POST /projects/:projectId/collections` | editor | `{ name }`; `409 NAME_TAKEN` for an active collection with the same name (case-insensitive) |
| `PATCH /collections/:collectionId`, `POST …/archive`, `POST …/restore` | editor | Rename; archive (never deleted); restore (idempotent; `409 NAME_TAKEN` when an active collection took the name) |
| `PUT /collections/:collectionId/assets/:assetId`, `DELETE …` | editor | Add (idempotent; same project only, else `422`) / remove a membership (`204`). Collections only organise the Library: no production path reads them |
| `GET /assets/:assetId` | viewer | |
| `GET /assets/:assetId/lineage` | viewer | `?direction=ancestors\|descendants&depth=1..50`; descendants are breadth-first and paginated (`limit`, `cursor`) |
| `GET /assets/:assetId/usages` | viewer | `data`: character/environment versions referencing the asset (`primary` or `link`); `production`: where it is used — `generation_input` (with `role` and the asset made from it), `keyframe`/`clip`/`voiceover` selections and `scene_reference` (with scene and storyboard version), `render_output`; at most 100 per kind |
| `GET /assets/:assetId/inputs` | viewer | `{ data: [{ role, asset }] }`: the assets it was generated from (`asset_inputs`; roles `character`, `environment`, `scene_reference`, `keyframe`, `clip`, `voiceover`, `music`) |
| `PATCH /assets/:assetId` | editor | `label`, `metadata` only; `If-Match`. The platform's metadata keys (`SYSTEM_METADATA_KEYS`: `purpose`, the reuse hashes, probe data, …) are kept and cannot be set: `422 METADATA_KEY_RESERVED` (also on registration) |
| `POST /assets/:assetId/archive` | editor | `409 ASSET_IN_USE` while an approved version references it |

Registration rules: `storageKey` must start with `projects/<projectId>/` and contain no `.`/`..`
segments (`409 STORAGE_KEY_TAKEN` if already registered); `mimeType` must match `assetType`
(e.g. `reference`/`image`: PNG, JPEG, WebP; `render`: MP4); `sizeBytes` ≤ 10 GiB;
`checksumSha256` is 64 lowercase hex characters; `sourceType` is `upload`, `import` or `derived`
(`generated` is reserved for provider jobs); `derived` requires a `sourceAssetId` of the
same project. File identity and lineage never change after registration.

### Asset files

Browsers never talk to storage; files go through these endpoints (ADR-0006).

| Endpoint | Role | Notes |
|---|---|---|
| `POST /projects/:projectId/assets/upload?assetType=reference\|image&filename=&label=&contentItemId=` | editor | The **raw image is the request body** (`Content-Type: image/png\|jpeg\|webp`, ≤ 25 MB). The server detects the type from the bytes, reads dimensions, computes SHA-256, stores the file write-once at `projects/{projectId}/assets/{assetId}/{sha256}.{ext}` and returns `201` with the asset (`sourceType: upload`). |
| `POST /projects/:projectId/assets/upload?assetType=audio&purpose=voiceover\|music\|sfx&licenseNote=` | editor | The **raw audio file is the body** (MP3, WAV, M4A/AAC, ≤ 25 MB). Magic bytes and FFprobe decide the type; the measured duration is stored (`durationMs`), codec details in `metadata.audio`, `purpose` in `metadata.purpose`. `purpose` is required; `music` and `sfx` also need `licenseNote` (`422 LICENSE_NOTE_REQUIRED`), stored as `sourceNote`. Without FFprobe: `503 MEDIA_TOOLS_MISSING`. |
| `GET /assets/:assetId/content` | viewer | Streams the file with `ETag: "<sha256>"` (`If-None-Match` → `304`) and `Cache-Control: private, max-age=300`, `Accept-Ranges: bytes`; one byte range (`Range: bytes=a-b`, `a-`, `-n`) answers `206` with `Content-Range`; a range outside the file answers `416 RANGE_NOT_SATISFIABLE` with `Content-Range: bytes */size`. |

Errors: `415 UNSUPPORTED_MEDIA` (not PNG/JPEG/WebP by its bytes), `415 MEDIA_TYPE_MISMATCH`
(`Content-Type` disagrees with the bytes), `413 MEDIA_TOO_LARGE` (file over the limit, or over
8192 px per side / 40 MP), `422 MEDIA_INVALID` (empty or unreadable header), `404
ASSET_CONTENT_MISSING` (a metadata-only asset with no stored file), `503 STORAGE_NOT_CONFIGURED`,
`503 STORAGE_UNAVAILABLE` (retryable).

### Renders and export

ADR-0018. Schemas:
`packages/contracts/src/renders.ts`. A render assembles the chosen clip and voice-over of every
scene of the approved storyboard into one 1080×1920 H.264/AAC MP4 with captions (burned in and
SRT) and optional ducked music, normalised to −14 LUFS; the worker renders it locally with FFmpeg
(no provider, no cost) and runs automated QC.

| Endpoint | Viewer | Editor/Owner | Notes |
|---|:-:|:-:|---|
| `GET /content/:contentId/render-plan` | ✓ | ✓ | Preflight: scenes with chosen clip/voice-over/keyframe, `blockers` (empty = ready), `upscaledFrom`, approved music uploads, `renderInProgress` |
| `POST /content/:contentId/renders` | 403 | 202 | `{ captions?: { burnIn }, music?: { assetId, volumeDb? }, audio?, regenerate? }` → `{ render, reused }`; an identical queued/running/succeeded render is returned (`reused: true`). `audio` (P4, optional): `voice { enabled, gainDb }`, `music { fadeInMs, fadeOutMs, ducking }`, `clipAudio { enabled, gainDb }`, `sfx [{ assetId, sceneId, offsetMs, gainDb }]` (approved `sfx` uploads, else `422 SFX_INVALID`), `scenes [{ sceneId, voiceOffsetMs, muteMusic }]`. Without `audio` the render is the M6 mix (renderer `render.v1`); with it, `render.v2`. Voice off: no voice-over needed, no captions |
| `GET /content/:contentId/renders` | ✓ | ✓ | Newest first, with status, stage, QC, review, `isApproved` |
| `GET /renders/:renderId` | ✓ | ✓ | Status (from the job), last stage, outputs (video, subtitles, thumbnail assets), QC report, review, export |
| `POST /renders/:renderId/approve` | 403 | 200 | `{ note? }`: gate 5; the render becomes `content_items.approved_render_id`; status → `approved` |
| `POST /renders/:renderId/reject` | 403 | 200 | `{ note }` required; status → `asset_review` |
| `POST /renders/:renderId/export` | 403 | 200 | Approved renders only (idempotent); status → `exported` |
| `GET /renders/:renderId/manifest` | ✓ | ✓ | Package manifest: frozen inputs (assets, models), settings, QC, output checksums, approved script |
| `GET /renders/:renderId/cost-report` | ✓ | ✓ | Every AI call of the content item by stage, the subtotal behind this render's assets, `renderCostUsd: "0"`; unknown costs counted, never 0 |

Package files are downloaded separately: the video, SRT and thumbnail through
`GET /assets/:assetId/content` (Range), the manifest and cost report as JSON.

Errors: `409 STORYBOARD_NOT_APPROVED`, `CLIPS_INCOMPLETE`, `VOICEOVERS_INCOMPLETE`,
`VOICEOVER_EXCEEDS_SCENE`, `INPUT_FILE_MISSING`, `STORAGE_NOT_CONFIGURED` (the first preflight
blocker; the plan is in `error.current`), `409 RENDER_IN_PROGRESS`, `409 INVALID_PIPELINE_STATE`,
`422 MUSIC_INVALID` (not an approved `music` upload of the project), `409 RENDER_NOT_REVIEWABLE`
(not finished, or already reviewed), `409 RENDER_NOT_APPROVED` (export before approval; AC017).
Render job errors: `REFERENCE_MISSING`, `RENDER_INPUT_INVALID`, `RENDER_QC_FAILED` (the QC report is
kept on the render), `MEDIA_TOOLS_MISSING`. Canceling the run (`POST /production-runs/:runId/cancel`)
returns the item to the status the render started from.

## 10. Models, budgets, costs and operations

### Model registry and operator settings

Global (not project-scoped) data: any authenticated user may read it (401 otherwise). Changes are
made by **platform operators** (users listed in `OPERATOR_EMAILS`; `GET /auth/me` returns
`isOperator`) or with `pnpm ai:registry`; every change is audited (`ai_registry_events`). Prices and
catalog imports stay CLI-only. Credentials are never accepted or returned; money is a decimal string
in USD (`unitPriceUsd`), never a JSON number (ADR-0012).

| Endpoint | Response |
|---|---|
| `GET /ai/providers` | `{ data: AiProvider[] }`: `key`, `name`, `kind` (gateway/direct/mock), `status`, `configured` (credentials present in this deployment), terms and data-policy links |
| `GET /ai/models` | Paginated `AiModel[]`. Filters `capability`, `status`, `qualityTier`, `providerKey`. Each model lists its capabilities, supported parameters, modalities, limits, quality tier, status, free-variant flag and `activePrices` (one per metric, prompt-size tier and `variant` such as `720p-silent`; a metric with no price has unknown cost, never zero), and `voices` (TTS models: the provider's voice ids, used by the voice-profile picker; `null` otherwise) |
| `GET /ai/models/:modelId` | `AiModel` plus `priceHistory` (append-only price rows with source, URL, effective and captured times). `AiModel` includes `schemaMode` |
| `GET /ai/routes` | Every task (`script_generation`, `storyboard_generation`, `image_generation`, `video_generation`, `tts_generation`) with its model, provider (`status`, `configured`) and `zeroDataRetention`; `model: null` when not routed |
| `PUT /ai/routes/:task` (operator) | `{ modelKey, providerKey?, zeroDataRetention? }`; only an enabled model of an enabled, configured provider with the task's capability, else `422 MODEL_NOT_ROUTABLE`. Applies to new requests |
| `PATCH /ai/providers/:providerKey` (operator) | `{ status }` |
| `PATCH /ai/models/:modelId` (operator) | `{ status?, schemaMode? }` (`schemaMode` for text models only) |
| `POST /ai/models/import` (operator, P1d) | `{ gateway?: openrouter\|mixroute (P5, default openrouter), catalog: llm\|image\|video\|tts, modelKeys (1–10; author/slug for OpenRouter), tier?, apply }`. MixRoute reads the curated catalog (text and image only, `422` otherwise; prices `official_page`; no network call). Reads OpenRouter's public catalog (no key, no cost) through the CLI's planners. `apply: false` previews (`entries[].summary`, `warnings`, `reason`); `apply: true` creates new models **disabled**, appends changed prices and records `model_imported` events (`source: api`). `502 CATALOG_UNAVAILABLE` when the catalog cannot be read |
| `POST /ai/models/:modelId/prices` (operator, P1d) | `{ metric, usdPerUnit (decimal string), source, sourceUrl, effectiveFrom?, minPromptTokens? }` → `201` the model with its active prices. Appends a row (earlier rows never change); `price_added` event |
| `POST /ai/gateways/:providerKey/switch` (operator, P5) | `{ apply, choices? }` (`choices[task]`: a candidate model key, or `null` to keep the task). Per task: `current`, `candidates` (enabled models of the gateway with the task's capability, gateway enabled and configured), `target` (the choice, else the same model family, else the only candidate), `keptBecause` (`already_on_gateway` \| `no_candidate` \| `zdr_required` \| `not_chosen`), `action` (`switched` \| `kept`, when applied). Apply sets all routes in one transaction, one `route_set` event each. `404` unknown provider; `422 MODEL_NOT_ROUTABLE` not a gateway or a choice outside the candidates |
| `POST /ai/providers/:providerKey/test` (operator) | Free credential check: `result` `valid` / `rejected` / `unreachable` / `not_configured`, with `limitRemaining`, `usage`, `isFreeTier` when the provider reports them. Never a paid call; never the key |
| `GET /ai/registry-events` (operator) | The audit, newest first, paged: `source` (`api`/`cli`), `actor`, `action`, `target`, `before`, `after` |

### Budgets

| Endpoint | Viewer | Editor | Owner | Notes |
|---|---|---|---|---|
| `GET /projects/:projectId/budget` | ✓ | ✓ | ✓ | Limits and modes; this UTC month's `spentUsd` (ledger, reported else estimated), `reservedUsd` (open reservations), `heldUsd`, `unknownCalls`, `remainingUsd`, `warning` (≥ 80 % used or reserved) |
| `PUT /projects/:projectId/budget` | 403 | 403 | ✓ | `{ monthly?: { limitUsd, mode }, item?: { limitUsd \| null, mode }, request?: { limitUsd \| null, mode }, confirmThresholdUsd?: string \| null }` (at least one); recorded as a `changed` budget event |
| `GET /settings/spending` | ✓ | ✓ | ✓ | Workspace `{ confirmThresholdUsd, updatedAt }`; `"1"` and `null` until an operator changes it |
| `PUT /settings/spending` | operators only (`OPERATOR_EMAILS`) | | | `{ confirmThresholdUsd }` |

**Cost-confirmation threshold (redesign R-D4).** The budget also returns `confirmThresholdUsd`
(the project's override, `null` = none) and `effectiveConfirmThresholdUsd` (override, else the
workspace's). Thresholds are 0–1000 USD with at most two decimals (`400 VALIDATION_FAILED`
otherwise). The studio generates in one click when an estimate is known and at or below the
effective threshold; above it, or with any unknown price, it asks first. The API's own checks
(confirmed clip estimates, `acceptUnknownCost`, budgets) are unchanged.

Every paid generate request (scripts, storyboards, images, clips, voice-overs) reserves its cost in
the transaction that queues its jobs: the estimate (text: the worst case of prompt allowance plus
output ceiling, twice), or USD 0.50 per call when the cost is unknown. Limits are checked request,
then item, then month; a hard breach always wins over a soft one.

- `402 BUDGET_EXCEEDED`: a hard limit would be exceeded; nothing is queued. `acceptOverBudget`
  does not override it.
- `409 BUDGET_CONFIRMATION_REQUIRED`: a soft limit would be exceeded; resend with
  `acceptOverBudget: true` (recorded as an `override` budget event).

Both carry `error.current = { scope: request|item|month, mode, limitUsd, spentUsd, requestedUsd }`.

### Costs and operations

| Endpoint | Caller | Notes |
|---|---|---|
| `GET /ops/summary` | any signed-in user | Queue depths per queue (`null` when Redis does not answer), jobs of the last 24 h by kind and status, the newest 50 finally failed jobs, provider circuits, this month's budget use per project, held reservations (`canResolve` for owners). Project data only for the caller's projects. |
| `POST /ops/reservations/:reservationId/settle` | owner | `{ note? }`. The provider charged: the reserved amount is kept as `settledChargeUsd` and stays counted as spent. `409 RESERVATION_NOT_HELD`. |
| `POST /ops/reservations/:reservationId/release` | owner | `{ note? }`. The provider did not charge: it stops counting. |
| `GET /projects/:projectId/costs?month=YYYY-MM` | viewer | Month total vs the monthly limit; by content item, stage (job kind) and provider/model; `retryCost` (calls that did not produce their job's result); `costPerApprovedVideo` (all-time cost of items whose render was approved that month, per item); six-month `trend`. Every figure is `{ calls, reportedUsd, estimatedUsd, unknownCalls, heldUsd, totalUsd }`; unknown-cost calls are counted, never priced; a held reservation replaces the ledger rows it covers. |

Circuits are changed only by operators: `pnpm ai:registry circuit list|open|close <providerKey>`.

### Live job tracking (redesign R-D5)

| Endpoint | Notes |
|---|---|
| `GET /jobs/active` | `{ cursor, jobs: ActiveJob[] }`: the caller's queued and running jobs (at most 200) with content title, kind, scene number, status, attempt, and the cursor to follow changes from |
| `GET /events?since=<cursor>` | `text/event-stream`. `event: job` with a `LiveJobEvent` (`id` = cursor, job, project, content and title, run, kind, scene number, `from` → `to`, attempt, time); `event: ready` (no `since`); `event: resync` when the gap is over 15 minutes or 1,000 events (reload the snapshot); `event: ping` every 25 s; `retry: 5000`. `Last-Event-ID` takes precedence over `since`. Headers `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no` |
| `GET /jobs/changes?since=<cursor>` | Polling fallback: `{ cursor, events, resync }`, `ETag`; `304` with a matching `If-None-Match` |

Events are read from `job_events` after commit by one shared tailer per API process (once a
second, only while a stream is open), filtered to the caller's projects (a project joined after
the stream opened is checked on its first event). Cursors are `<createdAt ms>-<event id>`; readers
re-read a 5-second overlap and clients de-duplicate by event id. Schemas:
`packages/contracts/src/live.ts`.

## 11. Errors

```json
{
  "error": {
    "code": "PROVIDER_RATE_LIMITED",
    "message": "The selected provider is temporarily rate limited.",
    "retryable": true,
    "correlationId": "uuid"
  }
}
```

Never return raw provider secrets, stack traces, or internal credentials.

Produced by `apps/api/src/common/api-exception.filter.ts`. Unknown errors become
`500 INTERNAL_ERROR` with a generic message. `retryable` is `true` for 429/502/503/504. Error codes
are listed in `packages/contracts/src/errors.ts`. Common HTTP statuses have a dedicated code (for
example `412 PRECONDITION_FAILED`, `413 PAYLOAD_TOO_LARGE`, `428 PRECONDITION_REQUIRED`); any other
4xx uses `CLIENT_ERROR`, and a domain exception may set its own `code` (e.g. `BUDGET_EXCEEDED`).

A domain error may also override `retryable`, and `400 VALIDATION_FAILED` adds
`details`, one entry per problem, prefixed by the request part:

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "The request is invalid.",
    "retryable": false,
    "correlationId": "uuid",
    "details": [{ "path": "body.email", "message": "Invalid email address" }]
  }
}
```

Database errors map to stable codes (`apps/api/src/common/database-error.mapper.ts`). Services
pre-check every rule, so these are a backstop for races and direct SQL:

| Database condition | Response |
|---|---|
| Unique violation | `409 EMAIL_TAKEN` / `SLUG_TAKEN` / `STORAGE_KEY_TAKEN`, otherwise `409 CONFLICT` |
| Foreign key violation (incl. cross-project composite FK) | `422 REFERENCE_NOT_FOUND` |
| CHECK violation | `422 CONSTRAINT_VIOLATION` |
| `AC001` / `AC009` | `409 VERSION_IMMUTABLE` |
| `AC002` | `409 VERSION_LINKS_FROZEN` |
| `AC003` / `AC004` | `409 MASTER_CONFLICT` |
| `AC005` | `409 ASSET_IDENTITY_IMMUTABLE` |
| `AC006` | `409 ARCHIVE_ONLY` |
| `AC007` | `409 LAST_OWNER` |
| `AC008` | `409 ASSET_IN_USE` |
| `AC010` | `409 ASSET_ARCHIVED` |
| `AC012` | `409 ARTIFACT_IMMUTABLE` |
| `AC013` | `409 STALE_STORYBOARD` |
| `AC014` | `409 CONTENT_MASTER_IMMUTABLE` |
| `AC011` | `409 LEDGER_IMMUTABLE` |
| `AC015` | `409 KEYFRAME_INVALID` |
| `AC016` | `409 SCENE_SELECTION_INVALID` |
| `AC017` | `409 RENDER_NOT_APPROVED` |
| `40001` / `40P01` | `409 CONCURRENT_MODIFICATION`, `retryable: true` (a `40001` is first retried once internally; a `40P01` is never retried, see below) |

Transaction retry policy (`apps/api/src/infrastructure/transaction-runner.ts`). Every attempt runs
at READ COMMITTED (ADR-0011 §6); the error that ends the last attempt propagates unchanged to the
mapper above:

| SQLSTATE | Behavior |
|---|---|
| `40001` (serialization failure) | Retry once; if the retry also fails, propagate the second error |
| `40P01` (deadlock) | Log `deadlock_detected` at error level (a defect: protocol paths cannot deadlock) and propagate immediately; never retried |
| `AC001`–`AC010` | No retry |
| Other errors | No retry |

## 12. Conventions

- UUID identifiers; breaking changes go under a new version path.
- Queued work returns `202 Accepted`; generate endpoints accept an `Idempotency-Key` header.
- **Contracts**: every route declares `@Endpoint({ summary, params, query, body, responses, errors })`
  with Zod schemas (`apps/api/src/common/http/endpoint.ts`). The same schemas validate requests
  (all declared parts at once, after authentication) and generate the OpenAPI document. Request
  objects are strict: unknown keys are rejected.
- **OpenAPI 3.1**: `GET /openapi.json`, generated with `zod-openapi`. Served without
  authentication when `OPENAPI_PUBLIC=true` (the default outside production). A test fails if any
  registered route lacks `@Endpoint` metadata.
- **Pagination**: `?limit` (default 20, max 100) and `?cursor`. Responses are
  `{ "data": [...], "page": { "nextCursor": "…" | null, "limit": 20 } }`. Cursors are opaque
  (base64url of the last row's `createdAt` and `id`, ordered `createdAt DESC, id DESC`); an
  invalid cursor returns `400 INVALID_CURSOR`.
- **Optimistic concurrency**: mutable resources return `ETag: W/"<updatedAt epoch-ms>"` and
  `updatedAt`. `PATCH`, `PUT …/assets` and `POST …/approve` accept `If-Match`; a stale or
  malformed value returns `412 PRECONDITION_FAILED`. With `REQUIRE_IF_MATCH=true`, a missing
  header returns `428 PRECONDITION_REQUIRED`.
- **Security headers**: `helmet` defaults on every response; no `X-Powered-By`.
- **Web pages**: every page from the web app carries a `Content-Security-Policy` with a
  per-request script nonce (`script-src 'self' 'nonce-…' 'strict-dynamic'`, `default-src 'self'`,
  `frame-ancestors 'none'`); `/api/v1/*` responses are the API's own (helmet).
