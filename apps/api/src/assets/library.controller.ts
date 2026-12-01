import { Controller, Delete, Get, HttpCode, Patch, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import type { z } from 'zod';

import {
  assetSchema,
  folderIdParamsSchema,
  libraryFolderListSchema,
  libraryFolderNameRequestSchema,
  libraryFolderSchema,
  listLibraryAssetsQuerySchema,
  pageSchema,
  UPLOADABLE_AUDIO_TYPES,
  UPLOADABLE_IMAGE_TYPES,
  uploadAssetQuerySchema,
  type AssetDto,
  type LibraryFolderDto,
  type LibraryFolderListDto,
  type LibraryFolderNameRequest,
  type ListLibraryAssetsQuery,
  type Page,
  type UploadAssetQuery,
} from '@acf/contracts';

import { CurrentActor, type Actor } from '../auth/actor.js';
import { Endpoint, ValidBody, ValidParams, ValidQuery } from '../common/http/endpoint.js';
import { AssetsService } from './assets.service.js';
import { LibraryService } from './library.service.js';

type FolderParams = z.infer<typeof folderIdParamsSchema>;
const tags = ['library'];

/**
 * The shared asset library (P6, ADR-0024). Every signed-in account has full rights (F4); a
 * permissions redesign comes later.
 */
@Controller('library')
export class LibraryController {
  constructor(
    private readonly library: LibraryService,
    private readonly assets: AssetsService,
  ) {}

  @Get('folders')
  @Endpoint({
    summary: 'Library folders with active asset counts (Uncategorized first)',
    tags,
    responses: { 200: { description: 'Folders', schema: libraryFolderListSchema } },
    errors: [401],
  })
  folders(): Promise<LibraryFolderListDto> {
    return this.library.folders();
  }

  @Post('folders')
  @Endpoint({
    summary: 'Create a library folder (names are unique, ignoring case)',
    tags,
    body: libraryFolderNameRequestSchema,
    responses: { 201: { description: 'The folder', schema: libraryFolderSchema } },
    errors: [400, 401, 409],
  })
  create(
    @CurrentActor() actor: Actor,
    @ValidBody() body: LibraryFolderNameRequest,
  ): Promise<LibraryFolderDto> {
    return this.library.create(actor, body.name);
  }

  @Patch('folders/:folderId')
  @Endpoint({
    summary: 'Rename a library folder (not Uncategorized)',
    tags,
    params: folderIdParamsSchema,
    body: libraryFolderNameRequestSchema,
    responses: { 200: { description: 'The folder', schema: libraryFolderSchema } },
    errors: [400, 401, 404, 409],
  })
  rename(
    @ValidParams() params: FolderParams,
    @ValidBody() body: LibraryFolderNameRequest,
  ): Promise<LibraryFolderDto> {
    return this.library.rename(params.folderId, body.name);
  }

  @Delete('folders/:folderId')
  @HttpCode(204)
  @Endpoint({
    summary: 'Delete an empty library folder (not Uncategorized)',
    tags,
    params: folderIdParamsSchema,
    responses: { 204: { description: 'Deleted' } },
    errors: [400, 401, 404, 409],
  })
  async delete(@ValidParams() params: FolderParams): Promise<void> {
    await this.library.delete(params.folderId);
  }

  @Get('assets')
  @Endpoint({
    summary: 'List library assets (newest first), by folder, type, purpose or text',
    tags,
    query: listLibraryAssetsQuerySchema,
    responses: { 200: { description: 'Page of assets', schema: pageSchema(assetSchema) } },
    errors: [400, 401],
  })
  list(@ValidQuery() query: ListLibraryAssetsQuery): Promise<Page<AssetDto>> {
    return this.library.assets(query);
  }

  @Post('assets/upload')
  @Endpoint({
    summary:
      'Upload an image or audio file into a folder (absent: Uncategorized); the raw file is the request body (≤ 25 MB; PNG/JPEG/WebP, MP3/WAV/M4A)',
    tags,
    query: uploadAssetQuerySchema,
    binaryBody: [...UPLOADABLE_IMAGE_TYPES, ...UPLOADABLE_AUDIO_TYPES],
    responses: { 201: { description: 'Stored and registered', schema: assetSchema } },
    errors: [400, 401, 409, 413, 415, 422, 503],
  })
  upload(
    @CurrentActor() actor: Actor,
    @ValidQuery() query: UploadAssetQuery,
    @Req() request: Request,
  ): Promise<AssetDto> {
    return this.assets.upload(actor, query, request);
  }
}
