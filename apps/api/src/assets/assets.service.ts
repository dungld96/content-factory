import type { Readable } from 'node:stream';

import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';

import {
  ApiErrorCode,
  assetInputRoleSchema,
  type AssetDto,
  type AssetInputListDto,
  type AssetProductionUsageDto,
  type AssetType,
  type AssetUsagesDto,
  type LineageResponse,
  type Page,
  type RegisterAssetRequest,
  type UpdateAssetRequest,
  type UploadAssetQuery,
} from '@acf/contracts';
import { mediaTools, type ApiEnv } from '@acf/config';
import { mergeEditedMetadata, reservedMetadataKeys } from '@acf/content-domain';
import {
  inspectAudio,
  MediaToolsMissingError,
  MediaValidationError,
  type InspectedAudio,
} from '@acf/media';
import {
  libraryObjectKey,
  ImageValidationError,
  isStoredMimeType,
  inspectImage,
  uuidv7,
  type ByteRange,
  type ObjectBody,
} from '@acf/storage';
import { Prisma, type Asset } from '@acf/database';

import type { Actor } from '../auth/actor.js';
import { ApiError } from '../common/api-error.js';
import { definedOnly } from '../common/defined-only.js';
import {
  archived,
  guardedUpdateFailure,
  notFound,
  referenceNotFound,
} from '../common/domain-errors.js';
import { validationError } from '../common/http/endpoint.js';
import { keysetAfter, NEWEST_FIRST, toPage } from '../common/http/pagination.js';
import { API_ENV } from '../config/api-config.module.js';
import { ObjectStoreService, storageFailure } from '../infrastructure/object-store.service.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { TransactionRunner } from '../infrastructure/transaction-runner.js';
import { ProjectAccess } from '../projects/project-access.service.js';
import { requireAssetAccess, toAssetDto } from './asset-dto.js';
import { LibraryService } from './library.service.js';

const { sql, empty } = Prisma;

export { toAssetDto } from './asset-dto.js';

/** Raw lineage rows use snake_case; map them onto the Prisma `Asset` shape. */
interface AssetRow {
  id: string;
  project_id: string | null;
  folder_id: string | null;
  promoted_from_asset_id: string | null;
  content_item_id: string | null;
  asset_type: Asset['assetType'];
  source_type: Asset['sourceType'];
  source_asset_id: string | null;
  source_note: string | null;
  storage_key: string;
  mime_type: string;
  size_bytes: bigint;
  checksum_sha256: string;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  original_filename: string | null;
  label: string | null;
  metadata: Prisma.JsonValue;
  approval_status: Asset['approvalStatus'];
  reviewed_by_id: string | null;
  reviewed_at: Date | null;
  generation_job_id: string | null;
  storyboard_scene_id: string | null;
  created_by_id: string;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
  depth: number;
}

const fromRow = (r: AssetRow): Asset => ({
  id: r.id,
  projectId: r.project_id,
  folderId: r.folder_id,
  promotedFromAssetId: r.promoted_from_asset_id,
  contentItemId: r.content_item_id,
  assetType: r.asset_type,
  sourceType: r.source_type,
  sourceAssetId: r.source_asset_id,
  sourceNote: r.source_note,
  storageKey: r.storage_key,
  mimeType: r.mime_type,
  sizeBytes: r.size_bytes,
  checksumSha256: r.checksum_sha256,
  width: r.width,
  height: r.height,
  durationMs: r.duration_ms,
  originalFilename: r.original_filename,
  label: r.label,
  metadata: r.metadata,
  approvalStatus: r.approval_status,
  reviewedById: r.reviewed_by_id,
  reviewedAt: r.reviewed_at,
  generationJobId: r.generation_job_id,
  storyboardSceneId: r.storyboard_scene_id,
  createdById: r.created_by_id,
  archivedAt: r.archived_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const ASSET_COLUMNS = sql`a.id, a.project_id, a.folder_id, a.promoted_from_asset_id,
  a.content_item_id, a.asset_type::text AS asset_type,
  a.source_type::text AS source_type, a.source_asset_id, a.source_note, a.storage_key, a.mime_type,
  a.size_bytes, a.checksum_sha256, a.width, a.height, a.duration_ms, a.original_filename, a.label,
  a.metadata, a.approval_status::text AS approval_status, a.reviewed_by_id, a.reviewed_at,
  a.generation_job_id, a.storyboard_scene_id, a.created_by_id, a.archived_at,
  a.created_at, a.updated_at`;

const lineageCursorSchema = z.strictObject({ d: z.number().int().min(1), i: z.uuid() });

function encodeLineageCursor(depth: number, id: string): string {
  return Buffer.from(JSON.stringify({ d: depth, i: id }), 'utf8').toString('base64url');
}

function decodeLineageCursor(cursor: string): { depth: number; id: string } {
  try {
    const parsed = lineageCursorSchema.parse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
    );
    return { depth: parsed.d, id: parsed.i };
  } catch {
    throw new ApiError({
      status: HttpStatus.BAD_REQUEST,
      code: ApiErrorCode.InvalidCursor,
      message: 'The pagination cursor is invalid.',
    });
  }
}

@Injectable()
export class AssetsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly runner: TransactionRunner,
    private readonly access: ProjectAccess,
    private readonly storage: ObjectStoreService,
    private readonly library: LibraryService,
    @Inject(API_ENV) private readonly env: ApiEnv,
  ) {}

  private get db() {
    return this.prisma.client;
  }

  /** Metadata-only registration (decision D8); bytes arrive via presigned upload in M4. */
  async register(actor: Actor, projectId: string, input: RegisterAssetRequest): Promise<AssetDto> {
    await this.access.require(actor, projectId, 'editor', { mutation: true });
    refuseReservedKeys(input.metadata);
    if (!input.storageKey.startsWith(`projects/${projectId}/`)) {
      throw validationError([
        { path: 'body.storageKey', message: `must start with projects/${projectId}/` },
      ]);
    }
    if (input.sourceAssetId) {
      const source = await this.db.asset.findFirst({
        where: { id: input.sourceAssetId, projectId },
        select: { id: true },
      });
      if (!source) throw referenceNotFound('source asset');
    }
    if (input.contentItemId) {
      const item = await this.db.contentItem.findFirst({
        where: { id: input.contentItemId, projectId },
        select: { archivedAt: true },
      });
      if (!item) throw referenceNotFound('content item');
      if (item.archivedAt) throw archived('content item');
    }
    const asset = await this.db.asset.create({
      data: {
        projectId,
        assetType: input.assetType,
        sourceType: input.sourceType,
        sourceAssetId: input.sourceAssetId ?? null,
        sourceNote: input.sourceNote ?? null,
        storageKey: input.storageKey,
        mimeType: input.mimeType,
        sizeBytes: BigInt(input.sizeBytes),
        checksumSha256: input.checksumSha256,
        width: input.width ?? null,
        height: input.height ?? null,
        durationMs: input.durationMs ?? null,
        originalFilename: input.originalFilename ?? null,
        contentItemId: input.contentItemId ?? null,
        label: input.label ?? null,
        metadata: (input.metadata ?? {}) as Prisma.InputJsonObject,
        createdById: actor.userId,
      },
    });
    return toAssetDto(asset);
  }

  /**
   * Raw-body upload into the shared library (M4 design §4.2, M5 §7.3; P6): validate the bytes
   * (magic bytes decide the type; FFprobe for audio), write them write-once under a
   * content-addressed key, then insert the library asset into its folder (absent: Uncategorized).
   * Every signed-in account may upload (P6 F4). A failed insert leaves a private orphan object
   * (swept in M7).
   */
  async upload(
    actor: Actor,
    query: UploadAssetQuery,
    request: { readonly headers: Record<string, string | string[] | undefined> } & Readable,
  ): Promise<AssetDto> {
    const store = this.storage.require();
    const folderId = await this.library.targetFolderId(query.folderId);
    if (
      query.assetType === 'audio' &&
      (query.purpose === 'music' || query.purpose === 'sfx') &&
      !query.licenseNote
    ) {
      throw new ApiError({
        status: HttpStatus.UNPROCESSABLE_ENTITY,
        code: ApiErrorCode.LicenseNoteRequired,
        message:
          'Music and sound effects need a licence note: where they come from and their terms of use.',
      });
    }
    const audio = query.assetType === 'audio';
    const limit = audio ? this.env.UPLOAD_MAX_AUDIO_BYTES : this.env.UPLOAD_MAX_IMAGE_BYTES;
    const kind = audio ? 'audio' : 'image';
    const declaredLength = Number(request.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > limit)
      throw mediaError('MEDIA_TOO_LARGE', kind);
    const bytes = await readBody(request, limit, kind);
    const header = request.headers['content-type'];
    const contentType = typeof header === 'string' ? header : null;

    let file: {
      mimeType: Parameters<typeof libraryObjectKey>[0]['mimeType'];
      sizeBytes: number;
      sha256Hex: string;
      width: number | null;
      height: number | null;
      durationMs: number | null;
      metadata: Prisma.InputJsonObject;
    };
    if (audio) {
      const inspected = await this.inspectAudio(bytes, contentType, limit);
      file = {
        ...inspected,
        width: null,
        height: null,
        metadata: {
          purpose: query.purpose ?? null,
          audio: {
            codec: inspected.codec,
            sampleRate: inspected.sampleRate,
            channels: inspected.channels,
            bitRate: inspected.bitRate,
          },
        },
      };
    } else {
      let image;
      try {
        image = inspectImage(bytes, contentType, { maxBytes: limit });
      } catch (error) {
        if (error instanceof ImageValidationError) {
          throw mediaError(error.code, 'image', error.message);
        }
        throw error;
      }
      file = { ...image, durationMs: null, metadata: {} };
    }

    const id = uuidv7();
    const storageKey = libraryObjectKey({
      assetId: id,
      sha256Hex: file.sha256Hex,
      mimeType: file.mimeType,
    });
    try {
      await store.putIfAbsent(storageKey, bytes, {
        contentType: file.mimeType,
        sha256Hex: file.sha256Hex,
      });
    } catch (error) {
      storageFailure(error);
    }
    const asset = await this.db.asset.create({
      data: {
        id,
        folderId,
        assetType: query.assetType,
        sourceType: 'upload',
        sourceNote: query.licenseNote ?? null,
        storageKey,
        mimeType: file.mimeType,
        sizeBytes: BigInt(file.sizeBytes),
        checksumSha256: file.sha256Hex,
        width: file.width,
        height: file.height,
        durationMs: file.durationMs,
        originalFilename: query.filename ?? null,
        label: query.label ?? null,
        metadata: file.metadata,
        createdById: actor.userId,
      },
    });
    return toAssetDto(asset);
  }

  private async inspectAudio(
    bytes: Uint8Array,
    contentType: string | null,
    limit: number,
  ): Promise<InspectedAudio> {
    try {
      return await inspectAudio(bytes, contentType, {
        maxBytes: limit,
        tools: mediaTools(this.env),
      });
    } catch (error) {
      if (error instanceof MediaValidationError)
        throw mediaError(error.code, 'audio', error.message);
      if (error instanceof MediaToolsMissingError) throw mediaToolsMissing();
      throw error;
    }
  }

  /**
   * The asset's bytes, for streaming (viewer+). `range` = one satisfiable byte range of the file
   * (resolved by the controller against `asset.sizeBytes`); absent = the whole object.
   */
  async content(
    actor: Actor,
    assetId: string,
    range?: (asset: Asset) => ByteRange | undefined,
  ): Promise<{ readonly asset: Asset; readonly body: ObjectBody; readonly range?: ByteRange }> {
    const asset = await this.load(assetId);
    await requireAssetAccess(this.access, actor, asset, 'viewer');
    const store = this.storage.require();
    const wanted = range?.(asset);
    let body: ObjectBody | null;
    try {
      body = await store.get(asset.storageKey, wanted);
    } catch (error) {
      storageFailure(error);
    }
    if (!body) {
      throw new ApiError({
        status: HttpStatus.NOT_FOUND,
        code: ApiErrorCode.AssetContentMissing,
        message: 'The asset is registered, but its file is not in storage.',
      });
    }
    return wanted ? { asset, body, range: wanted } : { asset, body };
  }

  async list(
    actor: Actor,
    projectId: string,
    query: {
      limit: number;
      cursor?: string | undefined;
      includeArchived: boolean;
      assetType?: AssetType | undefined;
      contentItemId?: string | undefined;
      purpose?: 'voiceover' | 'music' | 'sfx' | undefined;
      approvalStatus?: AssetDto['approvalStatus'] | undefined;
      q?: string | undefined;
    },
  ): Promise<Page<AssetDto>> {
    // P6: the project's own (production) assets; library assets are listed by `/library/assets`.
    await this.access.require(actor, projectId, 'viewer');
    const rows = await this.db.asset.findMany({
      where: {
        projectId,
        ...(query.includeArchived ? {} : { archivedAt: null }),
        ...(query.assetType ? { assetType: query.assetType } : {}),
        ...(query.contentItemId ? { contentItemId: query.contentItemId } : {}),
        ...(query.purpose ? { metadata: { path: ['purpose'], equals: query.purpose } } : {}),
        ...(query.approvalStatus ? { approvalStatus: query.approvalStatus } : {}),
        ...(query.q
          ? {
              AND: [
                {
                  OR: [
                    { originalFilename: { contains: query.q, mode: 'insensitive' as const } },
                    { label: { contains: query.q, mode: 'insensitive' as const } },
                  ],
                },
              ],
            }
          : {}),
        ...keysetAfter(query.cursor),
      },
      orderBy: NEWEST_FIRST,
      take: query.limit + 1,
    });
    return toPage(rows, query.limit, toAssetDto);
  }

  async get(actor: Actor, assetId: string): Promise<AssetDto> {
    const asset = await this.load(assetId);
    await requireAssetAccess(this.access, actor, asset, 'viewer');
    return toAssetDto(asset);
  }

  async update(
    actor: Actor,
    assetId: string,
    input: UpdateAssetRequest,
    expected: Date | undefined,
  ): Promise<AssetDto> {
    const asset = await this.load(assetId);
    await requireAssetAccess(this.access, actor, asset, 'editor', { mutation: true });
    refuseReservedKeys(input.metadata);
    // P6: only a library asset has a folder; moving it changes nothing about its use.
    if (input.folderId !== undefined && asset.projectId !== null) {
      throw wrongKind(
        'Only library assets are in folders; save a production asset to the Library first.',
      );
    }
    const folderId =
      input.folderId === undefined ? undefined : await this.library.targetFolderId(input.folderId);
    // P2a A2: an edit replaces the editable keys; the platform's keys keep their stored values.
    const metadata =
      input.metadata === undefined
        ? undefined
        : (mergeEditedMetadata(asset.metadata, input.metadata) as Prisma.InputJsonObject);
    const { count } = await this.db.asset.updateMany({
      where: { id: assetId, archivedAt: null, ...(expected ? { updatedAt: expected } : {}) },
      data: definedOnly({ label: input.label, metadata, folderId }),
    });
    const current = await this.db.asset.findUnique({ where: { id: assetId } });
    if (count === 0 || !current) throw guardedUpdateFailure(current, 'asset');
    return toAssetDto(current);
  }

  /**
   * Design package §7: lock only the asset row (it waits for an approval holding it), re-read
   * usages, then archive. The trigger re-checks (AC008).
   */
  async archive(actor: Actor, assetId: string): Promise<AssetDto> {
    const asset = await this.load(assetId);
    await requireAssetAccess(this.access, actor, asset, 'editor', { mutation: true });
    await this.runner.run('asset.archive', async (tx) => {
      const [locked] = await tx.$queryRaw<{ archived_at: Date | null }[]>`
        SELECT archived_at FROM assets WHERE id = ${assetId}::uuid FOR NO KEY UPDATE`;
      if (!locked) throw notFound('asset');
      if (locked.archived_at) throw archived('asset');
      const [usage] = await tx.$queryRaw<{ used: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM character_versions WHERE primary_asset_id = ${assetId}::uuid AND status = 'approved')
            OR EXISTS (SELECT 1 FROM environment_versions WHERE primary_asset_id = ${assetId}::uuid AND status = 'approved')
            OR EXISTS (SELECT 1 FROM character_version_assets l JOIN character_versions v ON v.id = l.character_version_id
                        WHERE l.asset_id = ${assetId}::uuid AND v.status = 'approved')
            OR EXISTS (SELECT 1 FROM environment_version_assets l JOIN environment_versions v ON v.id = l.environment_version_id
                        WHERE l.asset_id = ${assetId}::uuid AND v.status = 'approved') AS used`;
      if (usage?.used) {
        throw new ApiError({
          status: HttpStatus.CONFLICT,
          code: ApiErrorCode.AssetInUse,
          message: 'The asset is used by an approved version and cannot be archived.',
        });
      }
      await tx.asset.update({ where: { id: assetId }, data: { archivedAt: new Date() } });
    });
    return toAssetDto(await this.load(assetId));
  }

  /** Design package §4.3: bounded recursive traversal in either direction. */
  async lineage(
    actor: Actor,
    assetId: string,
    query: {
      direction: 'ancestors' | 'descendants';
      depth: number;
      limit: number;
      cursor?: string | undefined;
    },
  ): Promise<LineageResponse> {
    const asset = await this.load(assetId);
    await requireAssetAccess(this.access, actor, asset, 'viewer');

    if (query.direction === 'ancestors') {
      // Follows primary keys upward; a chain, so no pagination is needed.
      const rows = await this.db.$queryRaw<AssetRow[]>`
        WITH RECURSIVE chain AS (
          SELECT source_asset_id AS next_id, 1 AS depth FROM assets WHERE id = ${assetId}::uuid
          UNION ALL
          SELECT a.source_asset_id, c.depth + 1 FROM chain c JOIN assets a ON a.id = c.next_id
           WHERE c.depth < ${query.depth})
        SELECT ${ASSET_COLUMNS}, c.depth FROM chain c JOIN assets a ON a.id = c.next_id
         ORDER BY c.depth`;
      return {
        direction: 'ancestors',
        data: rows.map((r) => ({ depth: r.depth, asset: toAssetDto(fromRow(r)) })),
        page: { nextCursor: null, limit: rows.length },
      };
    }

    // Descendants fan out (index on source_asset_id): breadth-first, keyset on (depth, id).
    const after = query.cursor === undefined ? undefined : decodeLineageCursor(query.cursor);
    const rows = await this.db.$queryRaw<AssetRow[]>`
      WITH RECURSIVE tree AS (
        SELECT id, 1 AS depth FROM assets WHERE source_asset_id = ${assetId}::uuid
        UNION ALL
        SELECT a.id, t.depth + 1 FROM tree t JOIN assets a ON a.source_asset_id = t.id
         WHERE t.depth < ${query.depth})
      SELECT ${ASSET_COLUMNS}, t.depth FROM tree t JOIN assets a ON a.id = t.id
       WHERE true ${after ? sql`AND (t.depth, a.id) > (${after.depth}, ${after.id}::uuid)` : empty}
       ORDER BY t.depth, a.id
       LIMIT ${query.limit + 1}`;
    const visible = rows.slice(0, query.limit);
    const last = visible.at(-1);
    return {
      direction: 'descendants',
      data: visible.map((r) => ({ depth: r.depth, asset: toAssetDto(fromRow(r)) })),
      page: {
        nextCursor:
          rows.length > query.limit && last ? encodeLineageCursor(last.depth, last.id) : null,
        limit: query.limit,
      },
    };
  }

  /** Versions referencing the asset, as primary or linked asset (design package §4.3). */
  async usages(actor: Actor, assetId: string): Promise<AssetUsagesDto> {
    const asset = await this.load(assetId);
    await requireAssetAccess(this.access, actor, asset, 'viewer');
    const rows = await this.db.$queryRaw<
      {
        kind: 'character' | 'environment';
        parent_id: string;
        version_id: string;
        version: number;
        status: 'draft' | 'approved';
        reference: 'primary' | 'link';
      }[]
    >`
      SELECT 'character' AS kind, v.character_id AS parent_id, v.id AS version_id, v.version,
             v.status::text AS status, 'primary' AS reference
        FROM character_versions v WHERE v.primary_asset_id = ${assetId}::uuid
      UNION ALL
      SELECT 'character', v.character_id, v.id, v.version, v.status::text, 'link'
        FROM character_version_assets l JOIN character_versions v ON v.id = l.character_version_id
       WHERE l.asset_id = ${assetId}::uuid
      UNION ALL
      SELECT 'environment', v.environment_id, v.id, v.version, v.status::text, 'primary'
        FROM environment_versions v WHERE v.primary_asset_id = ${assetId}::uuid
      UNION ALL
      SELECT 'environment', v.environment_id, v.id, v.version, v.status::text, 'link'
        FROM environment_version_assets l JOIN environment_versions v ON v.id = l.environment_version_id
       WHERE l.asset_id = ${assetId}::uuid
      ORDER BY kind, parent_id, version, reference`;
    return {
      data: rows.map((r) => ({
        kind: r.kind,
        parentId: r.parent_id,
        versionId: r.version_id,
        version: r.version,
        status: r.status,
        reference: r.reference,
      })),
      production: await this.productionUsages(assetId),
    };
  }

  /** What an asset was made from (`asset_inputs`, P2a A3), newest input first. */
  async inputs(actor: Actor, assetId: string): Promise<AssetInputListDto> {
    const asset = await this.load(assetId);
    await requireAssetAccess(this.access, actor, asset, 'viewer');
    const rows = await this.db.assetInput.findMany({
      where: { assetId },
      include: { inputAsset: true },
      orderBy: [{ createdAt: 'desc' }, { inputAssetId: 'asc' }],
      take: PRODUCTION_USAGE_LIMIT,
    });
    return {
      data: rows.map((r) => ({
        role: assetInputRoleSchema.parse(r.role),
        asset: toAssetDto(r.inputAsset),
      })),
    };
  }

  /** Where an asset is used in production (P2a A3): each kind newest first, capped. */
  private async productionUsages(assetId: string): Promise<AssetProductionUsageDto[]> {
    const take = PRODUCTION_USAGE_LIMIT;
    const scene = {
      select: {
        id: true,
        sceneNumber: true,
        storyboardVersionId: true,
        storyboardVersion: { select: { contentItemId: true } },
      },
    } as const;
    const [made, keyframes, clips, voiceovers, references, renders] = await Promise.all([
      this.db.assetInput.findMany({
        where: { inputAssetId: assetId },
        include: { asset: { select: { contentItemId: true } } },
        orderBy: [{ createdAt: 'desc' }, { assetId: 'asc' }],
        take,
      }),
      this.db.sceneKeyframe.findMany({ where: { assetId }, include: { scene }, take }),
      this.db.sceneClip.findMany({ where: { assetId }, include: { scene }, take }),
      this.db.sceneVoiceover.findMany({ where: { assetId }, include: { scene }, take }),
      this.db.storyboardSceneAsset.findMany({ where: { assetId }, include: { scene }, take }),
      this.db.render.findMany({
        where: {
          OR: [
            { videoAssetId: assetId },
            { subtitleAssetId: assetId },
            { thumbnailAssetId: assetId },
          ],
        },
        select: { id: true, contentItemId: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take,
      }),
    ]);
    const none = {
      role: null,
      assetId: null,
      storyboardSceneId: null,
      storyboardVersionId: null,
      sceneNumber: null,
      renderId: null,
    };
    const inScene = (
      kind: 'keyframe' | 'clip' | 'voiceover' | 'scene_reference',
      s: {
        id: string;
        sceneNumber: number;
        storyboardVersionId: string;
        storyboardVersion: { contentItemId: string };
      },
    ): AssetProductionUsageDto => ({
      ...none,
      kind,
      contentItemId: s.storyboardVersion.contentItemId,
      storyboardSceneId: s.id,
      storyboardVersionId: s.storyboardVersionId,
      sceneNumber: s.sceneNumber,
    });
    return [
      ...made.map((m) => ({
        ...none,
        kind: 'generation_input' as const,
        contentItemId: m.asset.contentItemId,
        role: assetInputRoleSchema.parse(m.role),
        assetId: m.assetId,
      })),
      ...keyframes.map((k) => inScene('keyframe', k.scene)),
      ...clips.map((c) => inScene('clip', c.scene)),
      ...voiceovers.map((v) => inScene('voiceover', v.scene)),
      ...references.map((r) => inScene('scene_reference', r.scene)),
      ...renders.map((r) => ({
        ...none,
        kind: 'render_output' as const,
        contentItemId: r.contentItemId,
        renderId: r.id,
      })),
    ];
  }

  /**
   * P6 F6 "Save to Library": copy a production image or clip into a library folder (absent:
   * Uncategorized). The copy is a new library asset with its own storage object (same bytes and
   * checksum) that records its origin (`promotedFromAssetId`); the original never changes
   * (rule 10). Idempotent per (original, folder) while the copy is active.
   */
  async saveToLibrary(
    actor: Actor,
    assetId: string,
    folderIdInput: string | undefined,
  ): Promise<AssetDto> {
    const source = await this.load(assetId);
    if (source.projectId === null) {
      throw wrongKind('The asset is already in the Library.');
    }
    await this.access.require(actor, source.projectId, 'editor', { mutation: true });
    if (source.archivedAt) throw archived('asset');
    if (!PROMOTABLE.has(source.assetType) || !isStoredMimeType(source.mimeType)) {
      throw wrongKind('Only images and clips can be saved to the Library.');
    }
    const folderId = await this.library.targetFolderId(folderIdInput);
    const existing = await this.db.asset.findFirst({
      where: { promotedFromAssetId: source.id, folderId, archivedAt: null },
    });
    if (existing) return toAssetDto(existing);

    const store = this.storage.require();
    let bytes: Uint8Array | null;
    try {
      bytes = await store.getBytes(source.storageKey, PROMOTE_MAX_BYTES);
    } catch (error) {
      storageFailure(error);
    }
    if (!bytes) {
      throw new ApiError({
        status: HttpStatus.NOT_FOUND,
        code: ApiErrorCode.AssetContentMissing,
        message: 'The asset is registered, but its file is not in storage.',
      });
    }
    const id = uuidv7();
    const storageKey = libraryObjectKey({
      assetId: id,
      sha256Hex: source.checksumSha256,
      mimeType: source.mimeType,
    });
    try {
      await store.putIfAbsent(storageKey, bytes, {
        contentType: source.mimeType,
        sha256Hex: source.checksumSha256,
      });
    } catch (error) {
      storageFailure(error);
    }
    const copy = await this.db.asset.create({
      data: {
        id,
        folderId,
        promotedFromAssetId: source.id,
        assetType: source.assetType,
        sourceType: 'import',
        sourceNote: 'Saved to the Library from a production asset.',
        storageKey,
        mimeType: source.mimeType,
        sizeBytes: source.sizeBytes,
        checksumSha256: source.checksumSha256,
        width: source.width,
        height: source.height,
        durationMs: source.durationMs,
        originalFilename: source.originalFilename,
        label: source.label,
        metadata: source.metadata as Prisma.InputJsonObject,
        createdById: actor.userId,
      },
    });
    return toAssetDto(copy);
  }

  private async load(assetId: string): Promise<Asset> {
    const asset = await this.db.asset.findUnique({ where: { id: assetId } });
    if (!asset) throw notFound('asset');
    return asset;
  }
}

const MEDIA_ERRORS = {
  UNSUPPORTED_MEDIA: {
    status: HttpStatus.UNSUPPORTED_MEDIA_TYPE,
    code: ApiErrorCode.UnsupportedMedia,
  },
  MEDIA_TOO_LARGE: { status: HttpStatus.PAYLOAD_TOO_LARGE, code: ApiErrorCode.MediaTooLarge },
  MEDIA_INVALID: { status: HttpStatus.UNPROCESSABLE_ENTITY, code: ApiErrorCode.MediaInvalid },
  MEDIA_TYPE_MISMATCH: {
    status: HttpStatus.UNSUPPORTED_MEDIA_TYPE,
    code: ApiErrorCode.MediaTypeMismatch,
  },
} as const;

function mediaError(
  code: keyof typeof MEDIA_ERRORS,
  kind: 'image' | 'audio',
  detail?: string,
): ApiError {
  const { status, code: apiCode } = MEDIA_ERRORS[code];
  const message =
    code === 'MEDIA_TOO_LARGE'
      ? `The ${kind} is too large.`
      : code === 'UNSUPPORTED_MEDIA'
        ? kind === 'image'
          ? 'Only PNG, JPEG and WebP images are accepted.'
          : 'Only MP3, WAV and M4A/AAC audio is accepted.'
        : code === 'MEDIA_TYPE_MISMATCH'
          ? 'The Content-Type does not match the file.'
          : `The ${kind} cannot be read.`;
  return new ApiError({
    status,
    code: apiCode,
    message: detail ? `${message} (${detail})` : message,
  });
}

/** Rows per kind in `inputs` and `usages.production` (P2a A3). */
const PRODUCTION_USAGE_LIMIT = 100;

/** P6 F6: production assets that can be saved to the Library, and the largest file copied. */
const PROMOTABLE = new Set<Asset['assetType']>(['image', 'reference', 'video']);
const PROMOTE_MAX_BYTES = 512 * 1024 ** 2;

function wrongKind(message: string): ApiError {
  return new ApiError({
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    code: ApiErrorCode.WrongAssetKind,
    message,
  });
}

/** P2a A2: callers may not set the metadata keys the platform writes (`SYSTEM_METADATA_KEYS`). */
function refuseReservedKeys(metadata: Readonly<Record<string, unknown>> | undefined): void {
  const keys = metadata ? reservedMetadataKeys(metadata) : [];
  if (keys.length === 0) return;
  throw new ApiError({
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    code: ApiErrorCode.MetadataKeyReserved,
    message: 'These metadata keys are set by the platform and cannot be changed.',
    details: keys.map((k) => ({ path: `body.metadata.${k}`, message: `${k} is reserved` })),
  });
}

export function mediaToolsMissing(): ApiError {
  return new ApiError({
    status: HttpStatus.SERVICE_UNAVAILABLE,
    code: ApiErrorCode.MediaToolsMissing,
    message: 'Media tools (FFprobe/FFmpeg) are not installed on this server.',
  });
}

/** Reads the raw request body, failing with 413 as soon as it exceeds `limit` bytes. */
async function readBody(
  stream: Readable,
  limit: number,
  kind: 'image' | 'audio',
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > limit) {
      stream.resume(); // drain without keeping the bytes
      throw mediaError('MEDIA_TOO_LARGE', kind);
    }
    chunks.push(buf);
  }
  return new Uint8Array(Buffer.concat(chunks));
}
