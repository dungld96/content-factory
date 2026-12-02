-- P6 (ADR-0024): a shared asset library organised by one-level folders
-- (design: docs/design/P6-design-review-package.md §2).
--
-- Library assets: project_id NULL, exactly one folder, no production links.
-- Production assets: project_id set, no folder; all their composite FKs stay.
-- Relations that may point at an upload use a simple FK plus a "usable by this project" trigger.
-- Per-project collections become folders and are dropped.

-- ---------------------------------------------------------------- folders

CREATE TABLE "library_folders" (
    "id" UUID NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "system_key" VARCHAR(32),
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "library_folders_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "library_folders_system_key_key" ON "library_folders"("system_key");
CREATE INDEX "library_folders_created_by_id_idx" ON "library_folders"("created_by_id");
ALTER TABLE "library_folders" ADD CONSTRAINT "library_folders_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE "library_folders"
  ADD CONSTRAINT "library_folders_name_nonempty" CHECK (length(btrim("name")) > 0),
  ADD CONSTRAINT "library_folders_system_has_no_creator" CHECK ("system_key" IS NULL OR "created_by_id" IS NULL),
  ADD CONSTRAINT "library_folders_user_has_creator" CHECK ("system_key" IS NOT NULL OR "created_by_id" IS NOT NULL);

-- Names are unique ignoring case (an expression index would show as Prisma drift, so a trigger
-- serialises folder writes and checks). System folders cannot be renamed, re-keyed or deleted;
-- a non-empty folder cannot be deleted (assets.folder_id is ON DELETE RESTRICT).
CREATE FUNCTION acf_library_folder_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.system_key IS NOT NULL THEN
      RAISE EXCEPTION USING ERRCODE = 'AC020', MESSAGE = 'a system folder cannot be deleted';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.system_key IS DISTINCT FROM OLD.system_key THEN
      RAISE EXCEPTION USING ERRCODE = 'AC020', MESSAGE = 'a folder''s system key is immutable';
    END IF;
    IF OLD.system_key IS NOT NULL AND NEW.name IS DISTINCT FROM OLD.name THEN
      RAISE EXCEPTION USING ERRCODE = 'AC020', MESSAGE = 'a system folder cannot be renamed';
    END IF;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('acf_library_folders_name'));
  IF EXISTS (SELECT 1 FROM library_folders
             WHERE lower(btrim(name)) = lower(btrim(NEW.name)) AND id <> NEW.id) THEN
    RAISE EXCEPTION USING ERRCODE = 'AC019', MESSAGE = 'a library folder already has this name';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER library_folders_guard BEFORE INSERT OR UPDATE OR DELETE ON "library_folders"
  FOR EACH ROW EXECUTE FUNCTION acf_library_folder_guard();

INSERT INTO "library_folders" ("id", "name", "system_key", "updated_at")
VALUES (gen_random_uuid(), 'Uncategorized', 'uncategorized', now());

-- Active collections become folders. A name used by several projects gets the project name.
CREATE TEMP TABLE p6_collection_folder AS
SELECT c.id AS collection_id,
       gen_random_uuid() AS folder_id,
       CASE WHEN count(*) OVER (PARTITION BY lower(btrim(c.name))) > 1
                 OR lower(btrim(c.name)) = 'uncategorized'
            THEN left(btrim(c.name) || ' (' || p.name || ')', 100)
            ELSE btrim(c.name) END AS name,
       c.created_by_id, c.created_at
  FROM asset_collections c JOIN projects p ON p.id = c.project_id
 WHERE c.archived_at IS NULL;

INSERT INTO "library_folders" ("id", "name", "created_by_id", "created_at", "updated_at")
SELECT folder_id, name, created_by_id, created_at, now() FROM p6_collection_folder;

-- ---------------------------------------------------------------- relations that may point at an upload

ALTER TABLE "asset_inputs" DROP CONSTRAINT "asset_inputs_project_id_input_asset_id_fkey";
ALTER TABLE "character_version_assets" DROP CONSTRAINT "character_version_assets_project_id_asset_id_fkey";
ALTER TABLE "character_versions" DROP CONSTRAINT "character_versions_project_id_primary_asset_id_fkey";
ALTER TABLE "environment_version_assets" DROP CONSTRAINT "environment_version_assets_project_id_asset_id_fkey";
ALTER TABLE "environment_versions" DROP CONSTRAINT "environment_versions_project_id_primary_asset_id_fkey";
ALTER TABLE "scene_voiceover_events" DROP CONSTRAINT "scene_voiceover_events_project_id_asset_id_fkey";
ALTER TABLE "scene_voiceovers" DROP CONSTRAINT "scene_voiceovers_project_id_asset_id_fkey";
ALTER TABLE "storyboard_scene_assets" DROP CONSTRAINT "storyboard_scene_assets_project_id_asset_id_fkey";

ALTER TABLE "character_versions" ADD CONSTRAINT "character_versions_primary_asset_id_fkey" FOREIGN KEY ("primary_asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "character_version_assets" ADD CONSTRAINT "character_version_assets_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "environment_versions" ADD CONSTRAINT "environment_versions_primary_asset_id_fkey" FOREIGN KEY ("primary_asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "environment_version_assets" ADD CONSTRAINT "environment_version_assets_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "storyboard_scene_assets" ADD CONSTRAINT "storyboard_scene_assets_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "asset_inputs" ADD CONSTRAINT "asset_inputs_input_asset_id_fkey" FOREIGN KEY ("input_asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "scene_voiceovers" ADD CONSTRAINT "scene_voiceovers_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "scene_voiceover_events" ADD CONSTRAINT "scene_voiceover_events_asset_id_fkey" FOREIGN KEY ("asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- "A library asset, or an asset of this project" (AC018). TG_ARGV[0] names the asset column.
CREATE FUNCTION acf_asset_usable_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  wanted uuid := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
  owner_project uuid;
BEGIN
  IF wanted IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT project_id INTO owner_project FROM assets WHERE id = wanted;
  IF FOUND AND owner_project IS NOT NULL AND owner_project IS DISTINCT FROM NEW.project_id THEN
    RAISE EXCEPTION USING ERRCODE = 'AC018',
      MESSAGE = format('asset %s belongs to another project (only library assets are shared)', wanted);
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER character_versions_asset_usable BEFORE INSERT OR UPDATE ON "character_versions"
  FOR EACH ROW EXECUTE FUNCTION acf_asset_usable_guard('primary_asset_id');
CREATE TRIGGER character_version_assets_asset_usable BEFORE INSERT OR UPDATE ON "character_version_assets"
  FOR EACH ROW EXECUTE FUNCTION acf_asset_usable_guard('asset_id');
CREATE TRIGGER environment_versions_asset_usable BEFORE INSERT OR UPDATE ON "environment_versions"
  FOR EACH ROW EXECUTE FUNCTION acf_asset_usable_guard('primary_asset_id');
CREATE TRIGGER environment_version_assets_asset_usable BEFORE INSERT OR UPDATE ON "environment_version_assets"
  FOR EACH ROW EXECUTE FUNCTION acf_asset_usable_guard('asset_id');
CREATE TRIGGER storyboard_scene_assets_asset_usable BEFORE INSERT OR UPDATE ON "storyboard_scene_assets"
  FOR EACH ROW EXECUTE FUNCTION acf_asset_usable_guard('asset_id');
CREATE TRIGGER asset_inputs_asset_usable BEFORE INSERT OR UPDATE ON "asset_inputs"
  FOR EACH ROW EXECUTE FUNCTION acf_asset_usable_guard('input_asset_id');
CREATE TRIGGER scene_voiceovers_asset_usable BEFORE INSERT OR UPDATE ON "scene_voiceovers"
  FOR EACH ROW EXECUTE FUNCTION acf_asset_usable_guard('asset_id');
CREATE TRIGGER scene_voiceover_events_asset_usable BEFORE INSERT OR UPDATE ON "scene_voiceover_events"
  FOR EACH ROW EXECUTE FUNCTION acf_asset_usable_guard('asset_id');

-- ---------------------------------------------------------------- assets

ALTER TABLE "assets" ADD COLUMN     "folder_id" UUID,
ADD COLUMN     "promoted_from_asset_id" UUID,
ALTER COLUMN "project_id" DROP NOT NULL;

CREATE INDEX "assets_folder_id_created_at_id_idx" ON "assets"("folder_id", "created_at" DESC, "id" DESC);
CREATE INDEX "assets_promoted_from_asset_id_idx" ON "assets"("promoted_from_asset_id");
ALTER TABLE "assets" ADD CONSTRAINT "assets_folder_id_fkey" FOREIGN KEY ("folder_id") REFERENCES "library_folders"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "assets" ADD CONSTRAINT "assets_promoted_from_asset_id_fkey" FOREIGN KEY ("promoted_from_asset_id") REFERENCES "assets"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- Existing uploads move to the library: uploaded/imported reference images, images and audio
-- with no production link and not used as a lineage parent. They take the folder of their
-- oldest active collection membership, else Uncategorized. project_id is frozen by the asset
-- guard, so the guard is off for this one statement only (the migrator owns the table).
ALTER TABLE "assets" DISABLE TRIGGER "assets_guard";

WITH candidate AS (
  SELECT a.id
    FROM assets a
   WHERE a.source_type IN ('upload', 'import')
     AND a.asset_type IN ('reference', 'image', 'audio')
     AND a.content_item_id IS NULL
     AND a.generation_job_id IS NULL
     AND a.storyboard_scene_id IS NULL
     AND a.source_asset_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM assets d WHERE d.source_asset_id = a.id)
), first_folder AS (
  SELECT DISTINCT ON (i.asset_id) i.asset_id, m.folder_id
    FROM asset_collection_items i
    JOIN p6_collection_folder m ON m.collection_id = i.collection_id
   ORDER BY i.asset_id, i.added_at, i.collection_id
)
UPDATE assets a
   SET project_id = NULL,
       folder_id = coalesce(f.folder_id,
                            (SELECT id FROM library_folders WHERE system_key = 'uncategorized'))
  FROM candidate c
  LEFT JOIN first_folder f ON f.asset_id = c.id
 WHERE a.id = c.id;

ALTER TABLE "assets" ENABLE TRIGGER "assets_guard";

ALTER TABLE "assets"
  ADD CONSTRAINT "assets_library_xor_project" CHECK (("project_id" IS NULL) = ("folder_id" IS NOT NULL)),
  ADD CONSTRAINT "assets_library_unlinked" CHECK (
    "project_id" IS NOT NULL OR ("content_item_id" IS NULL AND "generation_job_id" IS NULL
      AND "storyboard_scene_id" IS NULL AND "source_asset_id" IS NULL)),
  ADD CONSTRAINT "assets_library_kind" CHECK (
    "folder_id" IS NULL OR ("asset_type" IN ('reference', 'image', 'video', 'audio')
      AND "source_type" IN ('upload', 'import'))),
  ADD CONSTRAINT "assets_promoted_is_library" CHECK ("promoted_from_asset_id" IS NULL OR "folder_id" IS NOT NULL),
  ADD CONSTRAINT "assets_not_promoted_from_self" CHECK ("promoted_from_asset_id" IS DISTINCT FROM "id");

-- The guard also freezes promoted_from_asset_id. folder_id stays mutable (moving between
-- folders); the CHECKs keep production assets without a folder.
CREATE OR REPLACE FUNCTION acf_asset_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  frozen_keys text[] := ARRAY['id','project_id','content_item_id','asset_type','source_type',
    'source_asset_id','source_note','storage_key','mime_type','size_bytes','checksum_sha256',
    'width','height','duration_ms','original_filename','created_by_id','created_at',
    'generation_job_id','storyboard_scene_id','promoted_from_asset_id'];
  k text;
BEGIN
  FOREACH k IN ARRAY frozen_keys LOOP
    IF (to_jsonb(NEW) -> k) IS DISTINCT FROM (to_jsonb(OLD) -> k) THEN
      RAISE EXCEPTION USING ERRCODE = 'AC005', MESSAGE = format('asset column %s is immutable', k);
    END IF;
  END LOOP;

  -- P2a A2: reserved metadata keys keep the value written at insert (also: never removed).
  FOREACH k IN ARRAY acf_system_metadata_keys() LOOP
    IF (NEW.metadata -> k) IS DISTINCT FROM (OLD.metadata -> k) THEN
      RAISE EXCEPTION USING ERRCODE = 'AC005', MESSAGE = format('asset metadata key %s is immutable', k);
    END IF;
  END LOOP;

  IF NEW.archived_at IS NOT NULL AND OLD.archived_at IS NULL THEN
    IF EXISTS (SELECT 1 FROM character_versions   WHERE primary_asset_id = NEW.id AND status = 'approved')
    OR EXISTS (SELECT 1 FROM environment_versions WHERE primary_asset_id = NEW.id AND status = 'approved')
    OR EXISTS (SELECT 1 FROM character_version_assets l JOIN character_versions v ON v.id = l.character_version_id
               WHERE l.asset_id = NEW.id AND v.status = 'approved')
    OR EXISTS (SELECT 1 FROM environment_version_assets l JOIN environment_versions v ON v.id = l.environment_version_id
               WHERE l.asset_id = NEW.id AND v.status = 'approved') THEN
      RAISE EXCEPTION USING ERRCODE = 'AC008', MESSAGE = 'asset is referenced by an approved version and cannot be archived';
    END IF;
    IF EXISTS (SELECT 1 FROM scene_keyframes WHERE asset_id = NEW.id) THEN
      RAISE EXCEPTION USING ERRCODE = 'AC008', MESSAGE = 'asset is a scene keyframe and cannot be archived';
    END IF;
    IF EXISTS (SELECT 1 FROM scene_clips WHERE asset_id = NEW.id)
    OR EXISTS (SELECT 1 FROM scene_voiceovers WHERE asset_id = NEW.id) THEN
      RAISE EXCEPTION USING ERRCODE = 'AC008', MESSAGE = 'asset is a selected scene clip or voice-over and cannot be archived';
    END IF;
  END IF;

  IF OLD.approval_status = 'approved' AND NEW.approval_status <> 'approved' THEN
    IF EXISTS (SELECT 1 FROM scene_keyframes WHERE asset_id = NEW.id) THEN
      RAISE EXCEPTION USING ERRCODE = 'AC015', MESSAGE = 'a scene keyframe must stay approved';
    END IF;
    IF EXISTS (SELECT 1 FROM scene_clips WHERE asset_id = NEW.id)
    OR EXISTS (SELECT 1 FROM scene_voiceovers WHERE asset_id = NEW.id) THEN
      RAISE EXCEPTION USING ERRCODE = 'AC016', MESSAGE = 'a selected scene clip or voice-over must stay approved';
    END IF;
  END IF;
  RETURN NEW;
END $$;

-- Imported narration may now be a library audio upload. The library has no review step
-- (2026-12-01), so a library asset only has to be active and not rejected; production assets
-- keep the approval rule.
CREATE OR REPLACE FUNCTION acf_scene_media_selection_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  a record;
  scene_item uuid;
  wanted text := TG_ARGV[0];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.storyboard_scene_id, NEW.project_id)
     IS DISTINCT FROM (OLD.storyboard_scene_id, OLD.project_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'AC016', MESSAGE = 'a selection belongs to its scene';
  END IF;
  SELECT asset_type::text AS asset_type, approval_status::text AS approval_status, archived_at,
         content_item_id, source_type::text AS source_type, folder_id
    INTO a FROM assets WHERE id = NEW.asset_id FOR SHARE;
  SELECT v.content_item_id INTO scene_item
    FROM storyboard_scenes s JOIN storyboard_versions v ON v.id = s.storyboard_version_id
    WHERE s.id = NEW.storyboard_scene_id;
  IF a.asset_type IS DISTINCT FROM wanted
     OR a.archived_at IS NOT NULL
     OR (a.folder_id IS NULL AND a.approval_status IS DISTINCT FROM 'approved')
     OR (a.folder_id IS NOT NULL AND a.approval_status = 'rejected')
     OR NOT (a.content_item_id IS NOT DISTINCT FROM scene_item
             OR (wanted = 'audio' AND a.source_type = 'upload' AND a.content_item_id IS NULL)) THEN
    RAISE EXCEPTION USING ERRCODE = 'AC016',
      MESSAGE = format('a scene selection must be an approved, active %s of the scene''s content item', wanted);
  END IF;
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------- collections (replaced by folders)

ALTER TABLE "asset_collection_items" DROP CONSTRAINT "asset_collection_items_added_by_id_fkey";
ALTER TABLE "asset_collection_items" DROP CONSTRAINT "asset_collection_items_project_id_asset_id_fkey";
ALTER TABLE "asset_collection_items" DROP CONSTRAINT "asset_collection_items_project_id_collection_id_fkey";
ALTER TABLE "asset_collections" DROP CONSTRAINT "asset_collections_created_by_id_fkey";
ALTER TABLE "asset_collections" DROP CONSTRAINT "asset_collections_project_id_fkey";
DROP TABLE "asset_collection_items";
DROP TABLE "asset_collections";
DROP TABLE p6_collection_folder;
