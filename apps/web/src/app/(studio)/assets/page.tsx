import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';

import type { AssetDto, LibraryFolderListDto, Page, ProjectDto } from '@acf/contracts';

import { UploadAssetButton } from '@/components/forms';
import { Icon, type IconName } from '@/components/icon';
import { QueryFilters } from '@/components/query-filters';
import { PageCrumbs } from '@/components/shell/page-crumbs';
import { apiGet } from '@/lib/api-server';
import { param, type SearchParams } from '@/lib/content-filters';
import { getT } from '@/lib/i18n/server';
import { folderLabel } from '@/lib/library';
import { apiGetAll } from '@/lib/workspace';

import { AssetBrowser, FolderActions, NewFolderButton, type AssetRow } from './asset-browser';

export const dynamic = 'force-dynamic';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getT();
  return { title: t('library.pageTitle') };
}

const PAGE_SIZE = 60;

/** Library assets are uploads and saved copies; production also has renders and subtitles. */
const LIBRARY_TYPES = ['reference', 'image', 'video', 'audio'] as const;
const PRODUCTION_TYPES = ['reference', 'image', 'video', 'audio', 'render', 'subtitle'] as const;
type TypeFilter = (typeof PRODUCTION_TYPES)[number];

/**
 * The shared Library (P6, ADR-0024): folders of uploads and saved copies, usable by every
 * project; and, in a second tab, the media made in productions (per project) with "Save to
 * Library".
 */
export default async function AssetsPage(props: { readonly searchParams: Promise<SearchParams> }) {
  const [query, projects, folders, t] = await Promise.all([
    props.searchParams,
    apiGetAll<ProjectDto>('/projects'),
    apiGet<LibraryFolderListDto>('/library/folders'),
    getT(),
  ]);
  if (projects.kind === 'unauthenticated' || folders.kind === 'unauthenticated') redirect('/login');
  if (projects.kind === 'error' || folders.kind === 'error') {
    return (
      <section className="card notice error" role="alert">
        {t('library.loadError')}
      </section>
    );
  }
  const production = param(query, 'tab') === 'production';
  const types = production ? PRODUCTION_TYPES : LIBRARY_TYPES;
  const type = types.find((value) => value === param(query, 'type'));
  const q = param(query, 'q')?.trim().slice(0, 100);
  const folderList = folders.data.data;
  const folder = production ? undefined : folderList.find((f) => f.id === param(query, 'folder'));
  const projectId = production ? param(query, 'project') : undefined;

  const filters = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (type) filters.set('assetType', type);
  if (q) filters.set('q', q);
  let assets: AssetRow[];
  let truncated: boolean;
  let failed: boolean;
  if (production) {
    // The project's own (production) assets; one page per project.
    const scope = projects.data.items.filter((p) => !projectId || p.id === projectId);
    const lists = await Promise.all(
      scope.map((p) => apiGet<Page<AssetDto>>(`/projects/${p.id}/assets?${filters.toString()}`)),
    );
    failed = lists.some((l) => l.kind !== 'ok');
    truncated = lists.some((l) => l.kind === 'ok' && l.data.page.nextCursor !== null);
    assets = lists
      .flatMap((list, i) =>
        list.kind === 'ok'
          ? list.data.data.map((a) => ({
              ...a,
              place: scope[i]?.name ?? '',
              canEdit: scope[i]?.role !== 'viewer' && scope[i]?.archivedAt === null,
            }))
          : [],
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } else {
    if (folder) filters.set('folderId', folder.id);
    const page = await apiGet<Page<AssetDto>>(`/library/assets?${filters.toString()}`);
    failed = page.kind !== 'ok';
    truncated = page.kind === 'ok' && page.data.page.nextCursor !== null;
    const names = new Map(folderList.map((f) => [f.id, folderLabel(t, f)]));
    // P6 F4: every signed-in account has full rights on the library.
    assets =
      page.kind === 'ok'
        ? page.data.data.map((a) => ({
            ...a,
            place: (a.folderId && names.get(a.folderId)) ?? t('library.inLibrary'),
            canEdit: true,
          }))
        : [];
  }

  const href = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams();
    for (const name of ['tab', 'q', 'type', 'project', 'folder', 'view']) {
      const value = param(query, name);
      if (value) next.set(name, value);
    }
    for (const [name, value] of Object.entries(changes)) {
      if (value === null) next.delete(name);
      else next.set(name, value);
    }
    return next.size > 0 ? `/assets?${next.toString()}` : '/assets';
  };
  const heading = folder
    ? folderLabel(t, folder)
    : production
      ? t('library.tab.production')
      : t('library.allAssets');
  const list = param(query, 'view') === 'list';

  return (
    <>
      <PageCrumbs
        items={[
          { label: t('library.title'), href: '/assets' },
          ...(production ? [{ label: t('library.tab.production') }] : []),
        ]}
      />
      <nav className="seg lib-tabs" aria-label={t('library.tabs')}>
        <Link
          href="/assets"
          className={production ? undefined : 'on'}
          aria-current={production ? undefined : 'page'}
        >
          <Icon name="assets" /> {t('library.tab.library')}
        </Link>
        <Link
          href="/assets?tab=production"
          className={production ? 'on' : undefined}
          aria-current={production ? 'page' : undefined}
        >
          <Icon name="generate" /> {t('library.tab.production')}
        </Link>
      </nav>
      <div className="lib-layout">
        <nav className="card col lib-rail" aria-label={t('library.folders')}>
          {!production && (
            <>
              <div className="row rail-head">
                <span className="eyebrow">{t('library.folders')}</span>
                <span className="spacer" />
                <NewFolderButton />
              </div>
              <Link
                className={!folder ? 'coll on' : 'coll'}
                href={href({ folder: null })}
                aria-current={!folder ? 'true' : undefined}
              >
                <Icon name="assets" />
                {t('library.allFolders')}
              </Link>
              {folderList.map((f) => (
                <Link
                  key={f.id}
                  className={f.id === folder?.id ? 'coll on' : 'coll'}
                  href={href({ folder: f.id })}
                  aria-current={f.id === folder?.id ? 'true' : undefined}
                >
                  <Icon name="folder" />
                  {folderLabel(t, f)}
                  <span className="n">{f.itemCount}</span>
                </Link>
              ))}
              <div className="divider" />
            </>
          )}
          <span className="eyebrow">{t('library.generated')}</span>
          <Link
            className={!type ? 'coll on' : 'coll'}
            href={href({ type: null })}
            aria-current={!type ? 'true' : undefined}
          >
            <Icon name="assets" />
            {t('library.allTypes')}
          </Link>
          {types.map((value) => (
            <Link
              key={value}
              className={type === value ? 'coll on' : 'coll'}
              href={href({ type: value })}
              aria-current={type === value ? 'true' : undefined}
            >
              <Icon name={TYPE_ICON[value]} />
              {t(`library.type.${value}`)}
            </Link>
          ))}
        </nav>

        <section className="col lib-main" aria-label={heading}>
          <div className="row wrap lib-head">
            <h1>{heading}</h1>
            <span className="badge neutral">{assets.length}</span>
            {folder && !folder.systemKey && (
              <FolderActions folder={folder} afterDelete={href({ folder: null })} />
            )}
            <span className="spacer" />
            <nav className="seg" aria-label={t('library.views')}>
              <Link
                href={href({ view: null })}
                className={list ? undefined : 'on'}
                aria-label={t('library.viewGrid')}
              >
                <Icon name="board" />
              </Link>
              <Link
                href={href({ view: 'list' })}
                className={list ? 'on' : undefined}
                aria-label={t('library.viewList')}
              >
                <Icon name="list" />
              </Link>
            </nav>
            <UploadAssetButton folders={folderList} folderId={folder?.id} />
          </div>
          {production && <p className="t-13 muted">{t('library.productionLead')}</p>}
          <div className="row wrap lib-filters">
            <QueryFilters
              search={{ name: 'q', placeholder: t('library.search') }}
              selects={
                production
                  ? [
                      {
                        name: 'project',
                        label: t('filter.project'),
                        allLabel: t('filter.allProjects'),
                        // Two projects can share a name: add the slug then (UX review F13).
                        options: projects.data.items.map((p, _, all) => ({
                          value: p.id,
                          label:
                            all.filter((x) => x.name === p.name).length > 1
                              ? `${p.name} (${p.slug})`
                              : p.name,
                        })),
                      },
                    ]
                  : []
              }
              count={t('library.count', { count: assets.length })}
            />
          </div>
          {truncated && (
            <p className="t-12 muted" role="status">
              {t('library.truncated', { size: PAGE_SIZE })}
            </p>
          )}
          {failed && (
            <p className="callout danger t-13" role="alert">
              {t('library.partial')}
            </p>
          )}
          <AssetBrowser assets={assets} folders={folderList} view={list ? 'list' : 'grid'} />
        </section>
      </div>
    </>
  );
}

const TYPE_ICON: Readonly<Record<TypeFilter, IconName>> = {
  reference: 'image',
  image: 'generate',
  video: 'film',
  audio: 'mic',
  render: 'render',
  subtitle: 'edit',
};
