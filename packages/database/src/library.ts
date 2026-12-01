import type { Prisma } from './generated/prisma/client.js';

/** P6 (ADR-0024): `library_folders.system_key` of the folder uploads go to by default. */
export const UNCATEGORIZED_FOLDER_KEY = 'uncategorized';

/**
 * P6: the assets a project may use: library assets (no project) and its own assets. The database
 * enforces the same rule on every relation that may point at an upload (AC018).
 */
export function assetUsableBy(projectId: string): Prisma.AssetWhereInput {
  return { OR: [{ projectId }, { projectId: null }] };
}
