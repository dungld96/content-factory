import type { AssetDto, ProjectRole } from '@acf/contracts';
import type { Asset } from '@acf/database';

import type { Actor } from '../auth/actor.js';
import type { ProjectAccess, RequireOptions } from '../projects/project-access.service.js';

export function toAssetDto(a: Asset): AssetDto {
  return {
    id: a.id,
    projectId: a.projectId,
    folderId: a.folderId,
    promotedFromAssetId: a.promotedFromAssetId,
    contentItemId: a.contentItemId,
    assetType: a.assetType,
    sourceType: a.sourceType,
    sourceAssetId: a.sourceAssetId,
    sourceNote: a.sourceNote,
    storageKey: a.storageKey,
    mimeType: a.mimeType,
    sizeBytes: Number(a.sizeBytes), // ≤ 10 GiB by contract: exact as a JS number
    checksumSha256: a.checksumSha256,
    width: a.width,
    height: a.height,
    durationMs: a.durationMs,
    originalFilename: a.originalFilename,
    label: a.label,
    metadata: a.metadata as Record<string, unknown>,
    approvalStatus: a.approvalStatus,
    reviewedById: a.reviewedById,
    reviewedAt: a.reviewedAt?.toISOString() ?? null,
    generationJobId: a.generationJobId,
    storyboardSceneId: a.storyboardSceneId,
    archivedAt: a.archivedAt?.toISOString() ?? null,
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
  };
}

/**
 * Access to one asset. A library asset (no project) is open to every signed-in account with
 * full rights (P6 F4, until permissions are redesigned); a production asset follows its
 * project's roles as before.
 */
export async function requireAssetAccess(
  access: ProjectAccess,
  actor: Actor,
  asset: { readonly projectId: string | null },
  minimum: ProjectRole,
  options?: RequireOptions,
): Promise<void> {
  if (asset.projectId === null) return;
  await access.require(actor, asset.projectId, minimum, options);
}
