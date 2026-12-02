import { HttpStatus, Injectable } from '@nestjs/common';

import {
  ApiErrorCode,
  type AssetDto,
  type LibraryFolderDto,
  type LibraryFolderListDto,
  type ListLibraryAssetsQuery,
  type Page,
} from '@acf/contracts';
import { UNCATEGORIZED_FOLDER_KEY, type LibraryFolder } from '@acf/database';

import type { Actor } from '../auth/actor.js';
import { ApiError } from '../common/api-error.js';
import { notFound, referenceNotFound } from '../common/domain-errors.js';
import { keysetAfter, NEWEST_FIRST, toPage } from '../common/http/pagination.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { toAssetDto } from './assets.service.js';

const toFolderDto = (f: LibraryFolder, itemCount: number): LibraryFolderDto => ({
  id: f.id,
  name: f.name,
  systemKey: f.systemKey,
  itemCount,
  createdAt: f.createdAt.toISOString(),
  updatedAt: f.updatedAt.toISOString(),
});

const ACTIVE_COUNT = {
  _count: { select: { assets: { where: { archivedAt: null } } } },
} as const;

/**
 * The shared asset library (P6, ADR-0024): one-level folders and the library assets in them.
 * Every signed-in account has full rights here (owner decision F4); project roles do not apply.
 * The database enforces unique names (AC019) and keeps the system folder (AC020).
 */
@Injectable()
export class LibraryService {
  constructor(private readonly prisma: PrismaService) {}

  private get db() {
    return this.prisma.client;
  }

  /**
   * The Uncategorized folder. The migration creates it; a database emptied by tests (or by hand)
   * gets it back on first use.
   */
  async uncategorizedId(): Promise<string> {
    const found = await this.db.libraryFolder.findUnique({
      where: { systemKey: UNCATEGORIZED_FOLDER_KEY },
      select: { id: true },
    });
    if (found) return found.id;
    const created = await this.db.libraryFolder.upsert({
      where: { systemKey: UNCATEGORIZED_FOLDER_KEY },
      create: { name: 'Uncategorized', systemKey: UNCATEGORIZED_FOLDER_KEY },
      update: {},
      select: { id: true },
    });
    return created.id;
  }

  /** The folder an upload or a move goes to: the given one (must exist), else Uncategorized. */
  async targetFolderId(folderId: string | undefined): Promise<string> {
    if (folderId === undefined) return this.uncategorizedId();
    const folder = await this.db.libraryFolder.findUnique({
      where: { id: folderId },
      select: { id: true },
    });
    if (!folder) throw referenceNotFound('folder');
    return folder.id;
  }

  /** Uncategorized first, then by name. */
  async folders(): Promise<LibraryFolderListDto> {
    await this.uncategorizedId();
    const rows = await this.db.libraryFolder.findMany({ include: ACTIVE_COUNT });
    rows.sort((a, b) =>
      a.systemKey !== b.systemKey
        ? a.systemKey === UNCATEGORIZED_FOLDER_KEY
          ? -1
          : b.systemKey === UNCATEGORIZED_FOLDER_KEY
            ? 1
            : 0
        : a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
    );
    return { data: rows.map((r) => toFolderDto(r, r._count.assets)) };
  }

  async create(actor: Actor, name: string): Promise<LibraryFolderDto> {
    const row = await this.db.libraryFolder.create({
      data: { name, createdById: actor.userId },
      include: ACTIVE_COUNT,
    });
    return toFolderDto(row, row._count.assets);
  }

  async rename(folderId: string, name: string): Promise<LibraryFolderDto> {
    const folder = await this.load(folderId);
    if (folder.systemKey) throw systemFolder('renamed');
    const row = await this.db.libraryFolder.update({
      where: { id: folder.id },
      data: { name },
      include: ACTIVE_COUNT,
    });
    return toFolderDto(row, row._count.assets);
  }

  /** Empty folders only (archived assets count: they still live in the folder). */
  async delete(folderId: string): Promise<void> {
    const folder = await this.load(folderId);
    if (folder.systemKey) throw systemFolder('deleted');
    const used = await this.db.asset.count({ where: { folderId: folder.id } });
    if (used > 0) {
      throw new ApiError({
        status: HttpStatus.CONFLICT,
        code: ApiErrorCode.FolderNotEmpty,
        message: 'Move or archive the assets of this folder first; only empty folders are deleted.',
      });
    }
    await this.db.libraryFolder.delete({ where: { id: folder.id } });
  }

  async assets(query: ListLibraryAssetsQuery): Promise<Page<AssetDto>> {
    const rows = await this.db.asset.findMany({
      where: {
        projectId: null,
        ...(query.folderId ? { folderId: query.folderId } : {}),
        ...(query.includeArchived ? {} : { archivedAt: null }),
        ...(query.assetType ? { assetType: query.assetType } : {}),
        ...(query.purpose ? { metadata: { path: ['purpose'], equals: query.purpose } } : {}),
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

  private async load(folderId: string): Promise<LibraryFolder> {
    const folder = await this.db.libraryFolder.findUnique({ where: { id: folderId } });
    if (!folder) throw notFound('folder');
    return folder;
  }
}

function systemFolder(what: 'renamed' | 'deleted'): ApiError {
  return new ApiError({
    status: HttpStatus.CONFLICT,
    code: ApiErrorCode.SystemFolder,
    message: `The Uncategorized folder cannot be ${what}.`,
  });
}
