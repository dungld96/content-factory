# P6 Design Review Package — Shared Asset Library (folders)

- Status: **Revision 1, approved by the owner (2026-12-01)**: F1–F8 as proposed; the system
  folder is shown as "Chưa phân loại" in Vietnamese and "Uncategorized" in English.
- Date: 2026-12-01
- Baseline: P2a/P2b/P2c implemented (Library review, collections per project, picker uploads),
  the 2026-12-01 Library changes (no review status in the Library; collections listed across
  projects; collection move).
- ADR: [ADR-0024](../adr/0024-shared-asset-library.md) (proposed).

Owner request (2026-12-01): "Assets no longer belong to a project, only to folders and asset types.
Every project can take assets from the library and folders divide it. An upload must choose a
folder; without one it goes to _Uncategorized_." Follow-ups: folders have one level; archiving a
project does not touch the library; **every signed-in account has full rights on the library**
(one account today; permissions are redesigned later).

## 0. Decisions

| ID  | Decision                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | **Two kinds of asset.** _Library assets_ (uploaded or imported reference images, images, music, sound effects) belong to no project: `project_id IS NULL`, `folder_id NOT NULL`. _Production assets_ (keyframes, clips, voice-overs, renders, subtitles, thumbnails, and anything a job or scene made) keep `project_id` and all their composite foreign keys; `folder_id IS NULL`. A `CHECK` enforces exactly one of the two |
| F2  | **Folders, one level, workspace-wide**: `library_folders (id, name, system_key, created_by_id, created_at, updated_at)`. Names are unique, case-insensitive. Each library asset is in **exactly one** folder (`assets.folder_id`); moving = changing it                                                                                                                                                                       |
| F3  | **Uncategorized** is a system folder (`system_key = 'uncategorized'`, created by the migration). Its label comes from the UI language (VI "Chưa phân loại", EN "Uncategorized"), never from the stored name. It cannot be renamed or deleted. An upload without a folder goes there                                                                                                                                           |
| F4  | **Full rights for every signed-in account** on the library and its folders (list, upload, relabel, move, archive asset; create, rename, delete folder). No project role applies. Permissions are redesigned later (out of scope)                                                                                                                                                                                              |
| F5  | **Projects use library assets by ID** wherever they use uploads today: brief product photos, scene references, character/environment versions, music and sound effects. The rule becomes "a library asset, or an asset of this project" (was "an asset of this project"). The production asset that results stays in the project                                                                                              |
| F6  | **Save to Library**: a production image (keyframe or generated image) or clip can be copied into a folder. The copy is a new library asset (new storage object, same bytes and checksum) that records where it came from (`promoted_from_asset_id`). The original is never changed (rule 10)                                                                                                                                  |
| F7  | **Collections are replaced by folders** and removed (tables, endpoints, UI), including the 2026-12-01 collection move endpoint                                                                                                                                                                                                                                                                                                |
| F8  | **Archiving a project does not touch the library.** Archiving a library asset hides it from the Library and the picker; an asset used by an approved character/environment version still cannot be archived (P2a rule, unchanged)                                                                                                                                                                                             |

**Out of scope:** nested folders, bulk move/upload into several folders at once, per-user or
per-folder permissions, workspace roles, tags, deleting files from storage.

## 1. Acceptance

| Criterion                                                                                                                   | Evidence                                       |
| --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| An upload without a folder lands in Uncategorized; with a folder, in that folder                                            | API integration; E2E upload                    |
| A library asset is used by two projects (brief product photo in A, scene reference in B)                                    | API integration                                |
| Moving an asset between folders changes nothing about its use in production (job inputs, execution keys, approved versions) | API integration                                |
| A production asset cannot get a folder; a library asset cannot get a project, content item, job or scene (database `CHECK`) | Database integration                           |
| Uncategorized cannot be renamed or deleted; a non-empty folder cannot be deleted                                            | API integration                                |
| Archiving a project leaves its library assets usable by other projects                                                      | API integration                                |
| Save to Library creates a new asset with lineage; the original is unchanged                                                 | API integration                                |
| Migration: existing uploads move to the library, collections become folders, nothing else changes                           | Migration test on a copy of the local database |
| Library page: folders rail, Uncategorized first, upload asks for a folder, move in the asset panel                          | E2E (EN, VI, phone)                            |

## 2. Data model

```
library_folders
  id uuid PK, name varchar(100), system_key varchar(32) NULL UNIQUE,
  created_by_id uuid FK users, created_at, updated_at
  UNIQUE (lower(name))

assets (changes)
  project_id            NULL allowed (was NOT NULL)
  folder_id             uuid NULL FK library_folders ON DELETE RESTRICT
  promoted_from_asset_id uuid NULL FK assets(id)        -- F6 lineage across the boundary
  CHECK ((project_id IS NULL) = (folder_id IS NOT NULL))
  CHECK (project_id IS NOT NULL OR (content_item_id IS NULL AND generation_job_id IS NULL
         AND storyboard_scene_id IS NULL AND source_asset_id IS NULL))
  CHECK (folder_id IS NULL OR asset_type IN ('reference','image','video','audio'))
  INDEX (folder_id, created_at DESC, id DESC)
```

- The existing composite foreign keys `(project_id, x) → …` stay. With `project_id NULL`
  PostgreSQL skips them (MATCH SIMPLE), which is correct: library assets have none of those links.
- **Tables that point at uploads** today use composite FKs `(project_id, asset_id) → assets
(project_id, id)`, which cannot reach a library asset: `character_version_assets`,
  `character_versions.primary_asset_id`, `environment_version_assets`,
  `environment_versions.primary_asset_id`, `storyboard_scene_assets`, `asset_inputs.input_asset_id`.
  Each becomes a simple FK `asset_id → assets(id)` plus a trigger
  `acf_asset_usable_by_project(asset_id, project_id)`: the asset is a library asset or belongs to
  that project. Services check the same rule first for a clean `422 REFERENCE_INVALID`.
- `folder_id` is the only new **mutable** asset column; `project_id` stays frozen by the P2a guard
  (`acf_asset_guard`), so an asset never switches kind after the migration.
- Storage: existing objects keep their keys (`projects/{projectId}/assets/...`; immutable). New
  library uploads use `library/assets/{assetId}/{sha256}.{ext}`.

### Data migration (one transaction)

1. Create `library_folders` and Uncategorized.
2. Each **active** collection becomes a folder (name clash across projects: `"{name} ({project
name})"`). Archived collections are not migrated.
3. Library candidates: `source_type IN ('upload','import')`, `asset_type IN
('reference','image','audio')`, no content item, job, scene or lineage parent. They get
   `folder_id` = the folder of their oldest active collection membership, else Uncategorized, and
   `project_id = NULL` (done by the migration as table owner; the guard is replaced in the same
   migration so the runtime role still cannot change `project_id`).
4. Composite FKs above → simple FKs + usability trigger.
5. Drop `asset_collection_items` and `asset_collections`.

Local data today: 25 assets in 2 projects, 3 collections. A backup is taken before deploy (§8).

## 3. API

| Endpoint                                                                        | Notes                                                                                                                                                       |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /library/folders`                                                          | Folders with item counts; Uncategorized first, then by name                                                                                                 |
| `POST /library/folders` `{ name }`                                              | `409 NAME_TAKEN`                                                                                                                                            |
| `PATCH /library/folders/:folderId` `{ name }`                                   | Not Uncategorized (`409 SYSTEM_FOLDER`)                                                                                                                     |
| `DELETE /library/folders/:folderId`                                             | Empty folders only (`409 FOLDER_NOT_EMPTY`); not Uncategorized                                                                                              |
| `GET /library/assets?folderId&assetType&purpose&q&includeArchived&cursor&limit` | Paged like today's project list                                                                                                                             |
| `POST /library/assets/upload` (multipart, `folderId` optional)                  | Same validation as today (MIME, size, FFprobe, checksum, music/SFX licence note). No `folderId` → Uncategorized                                             |
| `PATCH /assets/:assetId` `{ label?, folderId? }`                                | `folderId` only for library assets (`422` otherwise)                                                                                                        |
| `POST /assets/:assetId/save-to-library` `{ folderId? }`                         | F6; production image or clip; editor of its project. Idempotent per (source, folder)                                                                        |
| `GET /assets/:assetId`, `/content`, `/lineage`, `/usages`, `/archive`           | Library assets: any signed-in account; production assets: project rules as today                                                                            |
| `GET /projects/:projectId/assets`                                               | Production assets of the project only (the Library's "From production" tab and the picker)                                                                  |
| Removed                                                                         | `POST /projects/:projectId/assets` and `/assets/upload` for uploads (library only now), all `/collections` and `/projects/:projectId/collections` endpoints |

Reference checks change in one place, `referenceAssetProblem` (content-domain) plus a shared
`AssetUsability` service: brief product photos, scene references, character/environment versions,
render music and SFX (render plan options = library audio with that purpose, not rejected, not
archived).

## 4. Web

- **Library page** (`/assets`): left rail = folders (Uncategorized first, counts, "New folder",
  rename/delete in a folder menu) and asset types. No project filter. A second tab **"From
  production"** keeps today's per-project view of generated assets with "Save to Library".
- **Upload**: the dialog asks for a folder (default: the open folder, else Uncategorized); no
  project choice.
- **Asset panel**: "Move to folder" select; relabel; archive. No review status (2026-12-01 rule).
- **Asset picker** (brief, scenes, characters, render music): two sources, "Library" (folder
  filter) and "This project" (production assets); uploads from the picker go to a chosen folder.
- Every string through `t()` (EN/VI).

## 5. Tests

| Layer                | Tests                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Unit                 | `referenceAssetProblem` for library/project/foreign assets; folder name rules                                             |
| Database integration | CHECK constraints, usability trigger, guard still freezes `project_id`, migration on a seeded copy                        |
| API integration      | §1 rows; permission matrix entries for the new endpoints (signed-in: 200; anonymous: 401)                                 |
| E2E                  | Upload into a folder and into Uncategorized; move; use a library photo in two productions; save a keyframe to the Library |

## 6. Implementation plan (one slice at a time, review between slices)

| Slice | Scope                                                                                                                         |
| ----- | ----------------------------------------------------------------------------------------------------------------------------- |
| P6a   | Migration + Prisma schema + database tests (F1–F3, §2)                                                                        |
| P6b   | API: folders, library list/upload, move, usability rule in every reference path, save to Library, collections removed (F4–F8) |
| P6c   | Web: Library page, upload dialog, asset panel, picker, i18n                                                                   |
| P6d   | E2E, docs (M1/P2b notes, README), deploy notes                                                                                |

## 7. Risks

- **Composite-FK rework touches approved versions' tables** (character/environment versions,
  scene references). The append-only and immutability triggers on those tables stay; only the FK
  shape changes. Covered by database integration tests on existing rows.
- **Lost project isolation for uploads** is intended (owner). Production outputs keep it.
- **`project_id` becomes nullable**: every query that assumed it (costs, archive, lineage,
  provenance panel) is reviewed in P6b; production paths only ever read production assets.
- Migration is irreversible in practice (collections dropped). Backup first.

## 8. Deploy notes

Take a database backup, run the migration, run `pnpm media:selftest`. No storage objects move.

## 9. Implementation results

**P6a (database), 2026-12-01.** Migration `20261201100000_p6_shared_library`, Prisma schema
(`LibraryFolder`, nullable `Asset.projectId`, `folderId`, `promotedFromAssetId`; eight relations
to uploads are simple FKs). Deviations from §2, found while implementing:

- **Imported narration** (audio uploads with `purpose = voiceover`) is also a library asset, so
  `scene_voiceovers` and `scene_voiceover_events` joined the simple-FK + usability-trigger list
  (8 relations, not 6). The selection guard accepts a library audio that is active and not
  rejected (the library has no review step); production assets keep the approval rule.
- **Folder name uniqueness** is a trigger (`acf_library_folder_guard`, advisory lock), not an
  expression index, which Prisma would report as drift.
- New SQLSTATEs: `AC018` asset not usable by this project, `AC019` folder name taken, `AC020`
  system folder immutable.
- A lineage parent (an upload another asset was derived from) stays a project asset.
- Test helpers truncate `users … CASCADE`, which empties `library_folders`; the database helper
  re-creates Uncategorized, and the API will create it on demand (P6b).

Evidence: the migration applied to a copy of the local database (11 uploads → Uncategorized,
3 collections → folders, production assets unchanged, guards exercised by hand, no Prisma
drift); `integration:database` 308/308 passed (Windows run through a test-only `pnpm` shim).
The API does not compile until P6b (collections service, nullable `projectId`).

**P6b (API), 2026-12-01.** `LibraryService`/`LibraryController` (`/library/folders` CRUD,
`/library/assets` list and upload), `PATCH /assets/:id` with `folderId` (library assets only,
`422 WRONG_ASSET_KIND` otherwise), `POST /assets/:id/save-to-library`, library-aware asset access
(`requireAssetAccess`: no project → every signed-in account), and the "library or this project"
rule (`assetUsableBy`) in every reference path: brief product photos, scene references, image
reference files, character/environment versions, imported narration, render music and SFX
(options, validation, worker inputs), image job references in the worker. Collections endpoints
removed. New API codes `SYSTEM_FOLDER`, `FOLDER_NOT_EMPTY`, `WRONG_ASSET_KIND`; SQLSTATEs map
AC018 → 422 `REFERENCE_INVALID`, AC019 → 409 `NAME_TAKEN`, AC020 → 409 `SYSTEM_FOLDER`.
Deviations:

- `POST /projects/:projectId/assets/upload` is kept as a **deprecated alias** (project editor
  check, then the library upload) so the web keeps working until P6c moves it to
  `/library/assets/upload`; the `contentItemId` upload parameter is gone (no client used it).
- `uploadAssetQuery` gains `folderId`; library uploads are stored at
  `library/assets/{assetId}/{sha256}.{ext}`.

Evidence: local database backed up (`pg_dump`, outside the repo) and migrated; API and worker
typecheck and lint clean; `integration:api` + `integration:worker` 1077/1077,
`integration:database` + `integration:storage` 314/314; unit tests unchanged (the 12 known
Windows failures in `backup.sh` and the FFmpeg font test). The web does not compile until P6c
(collections types in the Library page and the asset picker).

**P6c (web), 2026-12-01.** Library page (`/assets`) with two tabs: **Library** (folders rail:
all folders, Uncategorized first with its label in the UI language, counts, "New folder";
rename/delete for the open folder; type filters combine with the folder) and **From production**
(per-project generated media, project filter, "Save to Library" into a chosen folder). The upload
dialog chooses a folder (default: the open folder, else Uncategorized) instead of a project; the
asset panel moves a library asset to another folder. The asset picker (brief product photos,
scene references, characters/environments) has two sources, Library (folder filter, "choose all
in folder", uploads into the open folder) and This project. `uploadToLibrary` replaces the
project upload in the web client; collection UI and strings removed (EN/VI).
`POST /projects/:projectId/assets/upload` (the P6b alias) is removed now that no client uses it.

Evidence: web typecheck, lint and unit tests (2068) pass; checked live in the browser (create
folder, move an asset, refused delete of a non-empty folder, rename, move back, delete; upload
dialog folders; From production tab with Save to Library; picker sources and folders).
