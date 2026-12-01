'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type SyntheticEvent } from 'react';

import type {
  AssetDto,
  AssetInputListDto,
  AssetProductionUsageDto,
  AssetUsagesDto,
  GenerationJobDto,
  LibraryFolderDto,
  LineageResponse,
} from '@acf/contracts';

import { useLocale, useT } from '@/components/i18n-provider';
import { Icon } from '@/components/icon';
import { LocalTime } from '@/components/local-time';
import { Modal } from '@/components/modal';
import { Pill } from '@/components/status-pill';
import { toast } from '@/components/toast';
import { errorText, fetchJson, mutate } from '@/lib/api-client';
import { assetContentUrl } from '@/lib/asset-url';
import { formatBytes, formatSeconds } from '@/lib/format';
import type { MessageKey, Translate } from '@/lib/i18n';
import { folderLabel } from '@/lib/library';
import { mediaTypeLabel } from '@/lib/media-labels';
import { addUsd, formatUsd } from '@/lib/money';

export type AssetRow = AssetDto & {
  /** Where the asset lives: its library folder, or its project (production tab). */
  readonly place: string;
  /** The viewer may relabel, move and archive (library: everyone, P6 F4; production: editors). */
  readonly canEdit: boolean;
};

const IN_USE_CODES = new Set(['KEYFRAME_INVALID', 'SCENE_SELECTION_INVALID']);

/** "+" beside the Folders heading: opens a dialog that creates a library folder (P6). */
export function NewFolderButton() {
  const t = useT();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function close() {
    setOpen(false);
    setError(null);
  }

  async function create(event: SyntheticEvent<HTMLFormElement, SubmitEvent>) {
    event.preventDefault();
    const formEl = event.currentTarget;
    const value = new FormData(formEl).get('name');
    const name = typeof value === 'string' ? value.trim() : '';
    if (!name) return;
    setBusy(true);
    const r = await mutate('POST', '/library/folders', { name });
    setBusy(false);
    if (!r.ok) {
      setError(r.code === 'NAME_TAKEN' ? t('library.folderNameTaken') : errorText(r));
      return;
    }
    formEl.reset();
    close();
    toast(t('library.folderCreated', { name }));
    router.refresh();
  }

  return (
    <>
      <button
        type="button"
        className="btn icon sm ghost"
        aria-label={t('library.newFolder')}
        title={t('library.newFolder')}
        onClick={() => {
          setOpen(true);
        }}
      >
        <Icon name="plus" />
      </button>
      <Modal open={open} onClose={close} title={t('library.newFolder')}>
        <form className="form" aria-label={t('library.newFolder')} onSubmit={(e) => void create(e)}>
          <label className="field">
            {t('library.folderName')}
            <input
              name="name"
              maxLength={100}
              placeholder={t('library.folderPlaceholder')}
              required
              autoFocus
            />
          </label>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions">
            <button type="button" className="btn" onClick={close}>
              {t('common.cancel')}
            </button>
            <button type="submit" className="btn primary" disabled={busy}>
              {t('brand.create')}
            </button>
          </div>
        </form>
      </Modal>
    </>
  );
}

/** Rename or delete the open folder (not Uncategorized; delete only when empty). */
export function FolderActions({
  folder,
  afterDelete,
}: {
  readonly folder: LibraryFolderDto;
  readonly afterDelete: string;
}) {
  const t = useT();
  const router = useRouter();
  const [mode, setMode] = useState<'idle' | 'rename' | 'delete'>('idle');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function rename(event: SyntheticEvent<HTMLFormElement, SubmitEvent>) {
    event.preventDefault();
    const value = new FormData(event.currentTarget).get('name');
    const name = typeof value === 'string' ? value.trim() : '';
    if (!name) return;
    setBusy(true);
    const r = await mutate('PATCH', `/library/folders/${folder.id}`, { name });
    setBusy(false);
    if (!r.ok) {
      setError(r.code === 'NAME_TAKEN' ? t('library.folderNameTaken') : errorText(r));
      return;
    }
    setError(null);
    setMode('idle');
    toast(t('library.folderRenamed'));
    router.refresh();
  }

  async function remove() {
    setBusy(true);
    const r = await mutate('DELETE', `/library/folders/${folder.id}`);
    setBusy(false);
    if (!r.ok) {
      setError(r.code === 'FOLDER_NOT_EMPTY' ? t('library.folderNotEmpty') : errorText(r));
      return;
    }
    toast(t('library.folderDeleted'));
    router.push(afterDelete);
    router.refresh();
  }

  return (
    <div className="row wrap">
      {mode === 'rename' ? (
        <form className="image-toolbar" onSubmit={(e) => void rename(e)}>
          <label className="field">
            {t('library.folderName')}
            <input name="name" defaultValue={folder.name} maxLength={100} required />
          </label>
          <button type="submit" className="btn primary small" disabled={busy}>
            {t('common.save')}
          </button>
          <button
            type="button"
            className="btn small"
            onClick={() => {
              setMode('idle');
              setError(null);
            }}
          >
            {t('common.cancel')}
          </button>
        </form>
      ) : mode === 'delete' ? (
        <>
          <button
            type="button"
            className="btn danger small"
            disabled={busy}
            onClick={() => void remove()}
          >
            {t('library.confirmDeleteFolder', { name: folder.name })}
          </button>
          <button
            type="button"
            className="btn small"
            onClick={() => {
              setMode('idle');
              setError(null);
            }}
          >
            {t('library.keep')}
          </button>
        </>
      ) : (
        <>
          <button
            type="button"
            className="btn ghost small"
            onClick={() => {
              setMode('rename');
            }}
          >
            <Icon name="edit" /> {t('library.renameFolder')}
          </button>
          <button
            type="button"
            className="btn ghost small"
            onClick={() => {
              setMode('delete');
            }}
          >
            {t('library.deleteFolder')}
          </button>
        </>
      )}
      {error && (
        <span className="form-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

/**
 * Label, archive, and (P6) move a library asset to another folder, or save a production image
 * or clip to the Library. Review status lives in production only (no status in the Library).
 */
function AssetActions({
  asset,
  folders,
}: {
  readonly asset: AssetRow;
  readonly folders: readonly LibraryFolderDto[];
}) {
  const t = useT();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const library = asset.projectId === null;
  const promotable =
    !library &&
    (asset.assetType === 'image' || asset.assetType === 'video') &&
    asset.archivedAt === null;

  async function act(
    method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    path: string,
    body: unknown,
    done: string,
  ): Promise<void> {
    setBusy(true);
    setError(null);
    const r = await mutate(method, path, body);
    setBusy(false);
    if (!r.ok) {
      setError(r.code && IN_USE_CODES.has(r.code) ? t('library.inUse') : errorText(r));
      return;
    }
    toast(done);
    setEditing(false);
    setConfirmArchive(false);
    router.refresh();
  }

  function saveLabel(event: SyntheticEvent<HTMLFormElement, SubmitEvent>) {
    event.preventDefault();
    const value = new FormData(event.currentTarget).get('label');
    const label = typeof value === 'string' ? value : '';
    void act('PATCH', `/assets/${asset.id}`, { label }, t('library.labelSaved'));
  }

  if (asset.archivedAt !== null) {
    return <p className="muted small-text">{t('library.archivedReadOnly')}</p>;
  }
  const others = folders.filter((f) => f.id !== asset.folderId);
  return (
    <div className="image-toolbar" aria-label={t('library.actions')}>
      {editing ? (
        <form className="image-toolbar" onSubmit={saveLabel}>
          <label className="field">
            {t('upload.label')}
            <input name="label" defaultValue={asset.label ?? ''} maxLength={200} />
          </label>
          <button type="submit" className="btn primary" disabled={busy}>
            {t('common.save')}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setEditing(false);
            }}
          >
            {t('common.cancel')}
          </button>
        </form>
      ) : (
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => {
            setEditing(true);
          }}
        >
          {t('library.editLabel')}
        </button>
      )}
      {confirmArchive ? (
        <>
          <button
            type="button"
            className="btn danger"
            disabled={busy}
            onClick={() =>
              void act('POST', `/assets/${asset.id}/archive`, {}, t('library.archived'))
            }
          >
            {t('library.confirmArchive')}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setConfirmArchive(false);
            }}
          >
            {t('library.keep')}
          </button>
        </>
      ) : (
        <button
          type="button"
          className="btn ghost"
          disabled={busy}
          onClick={() => {
            setConfirmArchive(true);
          }}
        >
          {t('library.archive')}
        </button>
      )}
      {library && others.length > 0 && (
        <label className="field">
          {t('library.moveToFolder')}
          <select
            value=""
            disabled={busy}
            onChange={(e) => {
              const f = others.find((x) => x.id === e.target.value);
              if (f) {
                void act(
                  'PATCH',
                  `/assets/${asset.id}`,
                  { folderId: f.id },
                  t('library.movedTo', { name: folderLabel(t, f) }),
                );
              }
            }}
          >
            <option value="">{t('library.choose')}</option>
            {others.map((f) => (
              <option key={f.id} value={f.id}>
                {folderLabel(t, f)}
              </option>
            ))}
          </select>
        </label>
      )}
      {promotable && folders.length > 0 && (
        <label className="field">
          {t('library.saveToLibrary')}
          <select
            value=""
            disabled={busy}
            onChange={(e) => {
              const f = folders.find((x) => x.id === e.target.value);
              if (f) {
                void act(
                  'POST',
                  `/assets/${asset.id}/save-to-library`,
                  { folderId: f.id },
                  t('library.savedTo', { name: folderLabel(t, f) }),
                );
              }
            }}
          >
            <option value="">{t('library.choose')}</option>
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {folderLabel(t, f)}
              </option>
            ))}
          </select>
        </label>
      )}
      {error && (
        <span className="form-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

const SOURCE_LABEL: Readonly<Record<AssetDto['sourceType'], MessageKey>> = {
  upload: 'source.upload',
  import: 'source.import',
  generated: 'source.generated',
  derived: 'source.derived',
};

const nameOf = (a: AssetDto) =>
  a.originalFilename ?? a.label ?? `${a.assetType}-${a.id.slice(0, 8)}`;
const isImage = (a: AssetDto) => a.mimeType.startsWith('image/');

interface Provenance {
  readonly ancestors: AssetDto[];
  readonly usages: AssetUsagesDto['data'];
  readonly inputs: AssetInputListDto['data'];
  readonly production: AssetProductionUsageDto[];
  readonly job: GenerationJobDto | null;
}

const ROLE_LABEL = (role: AssetInputListDto['data'][number]['role']): MessageKey =>
  `inputRole.${role}`;

const USE_LABEL = (kind: AssetProductionUsageDto['kind']): MessageKey => `use.${kind}`;

/** One production use, e.g. "Chosen clip · scene 2". */
function usageText(t: Translate, u: AssetProductionUsageDto): string {
  const scene = u.sceneNumber === null ? '' : ` ${t('use.scene', { number: u.sceneNumber })}`;
  const role =
    u.kind === 'generation_input' && u.role
      ? ` ${t('use.asRole', { role: t(ROLE_LABEL(u.role)) })}`
      : '';
  return `${t(USE_LABEL(u.kind))}${role}${scene}`;
}

/** Loads what the API records about where an asset came from and where it is used. */
function useProvenance(asset: AssetDto | null): Provenance | 'loading' | null {
  const [state, setState] = useState<{ id: string; value: Provenance } | null>(null);
  useEffect(() => {
    if (!asset) return;
    let live = true;
    void Promise.all([
      fetchJson<LineageResponse>(`/assets/${asset.id}/lineage?direction=ancestors`),
      fetchJson<AssetUsagesDto>(`/assets/${asset.id}/usages`),
      fetchJson<AssetInputListDto>(`/assets/${asset.id}/inputs`),
      asset.generationJobId
        ? fetchJson<GenerationJobDto>(`/generation-jobs/${asset.generationJobId}`)
        : Promise.resolve(null),
    ]).then(([lineage, usages, inputs, job]) => {
      if (!live) return;
      setState({
        id: asset.id,
        value: {
          ancestors: (lineage?.data ?? [])
            .filter((n) => n.asset.id !== asset.id)
            .map((n) => n.asset),
          usages: usages?.data ?? [],
          production: usages?.production ?? [],
          inputs: inputs?.data ?? [],
          job,
        },
      });
    });
    return () => {
      live = false;
    };
  }, [asset]);
  if (!asset) return null;
  return state?.id === asset.id ? state.value : 'loading';
}

/** Players for clips and audio (Range-streamed through the API, M5a). */
function MediaPreview({ asset }: { readonly asset: AssetDto }) {
  const t = useT();
  if (asset.mimeType.startsWith('video/')) {
    return (
      <video
        className="media-player"
        controls
        preload="metadata"
        src={assetContentUrl(asset.id)}
        aria-label={t('library.play', { name: nameOf(asset) })}
      />
    );
  }
  if (asset.mimeType.startsWith('audio/')) {
    return (
      <audio
        className="media-player"
        controls
        preload="metadata"
        src={assetContentUrl(asset.id)}
        aria-label={t('library.play', { name: nameOf(asset) })}
      />
    );
  }
  return null;
}

function LineagePanel({
  asset,
  folders,
}: {
  readonly asset: AssetRow;
  readonly folders: readonly LibraryFolderDto[];
}) {
  const t = useT();
  const locale = useLocale();
  const provenance = useProvenance(asset);
  return (
    <section className="card lib-detail" aria-label={t('library.lineage')}>
      <div className="card-head">
        <h3>{nameOf(asset)}</h3>
      </div>
      <div className="card-body col lib-detail-body">
        {isImage(asset) ? (
          // eslint-disable-next-line @next/next/no-img-element -- authenticated API stream
          <img className="lib-preview" src={assetContentUrl(asset.id)} alt={nameOf(asset)} />
        ) : (
          <MediaPreview asset={asset} />
        )}
        {asset.canEdit && <AssetActions key={asset.id} asset={asset} folders={folders} />}
        <div className="col">
          <span className="eyebrow">{t('library.lineage')}</span>
          <dl className="kv lineage">
            <dt>{asset.projectId === null ? t('library.dt.folder') : t('library.dt.project')}</dt>
            <dd>{asset.place}</dd>
            <dt>{t('library.dt.source')}</dt>
            <dd>
              {t(SOURCE_LABEL[asset.sourceType])} {asset.assetType}
              {asset.sourceNote ? ` · ${asset.sourceNote}` : ''}
            </dd>
            <dt>{t('library.dt.file')}</dt>
            <dd>
              {mediaTypeLabel(asset.mimeType, locale)} · {formatBytes(asset.sizeBytes)}
              {asset.width && asset.height
                ? ` · ${String(asset.width)}×${String(asset.height)}`
                : ''}
            </dd>
            <dt>{t('library.dt.checksum')}</dt>
            <dd>
              <code>sha256:{asset.checksumSha256.slice(0, 12)}…</code>
            </dd>
            <dt>{t('library.dt.created')}</dt>
            <dd>
              <LocalTime iso={asset.createdAt} />
            </dd>
            {asset.contentItemId && (
              <>
                <dt>{t('library.dt.content')}</dt>
                <dd>
                  <Link href={`/content/${asset.contentItemId}`}>{t('library.openWorkspace')}</Link>
                  {asset.storyboardSceneId && ` ${t('library.sceneCandidate')}`}
                </dd>
              </>
            )}
            {provenance === 'loading' ? (
              <>
                <dt>{t('library.dt.provenance')}</dt>
                <dd aria-busy="true">{t('common.loading')}</dd>
              </>
            ) : (
              provenance && (
                <>
                  {provenance.job && (
                    <>
                      <dt>{t('library.dt.job')}</dt>
                      <dd>
                        {provenance.job.kind} · {provenance.job.status} ·{' '}
                        <code>{provenance.job.id.slice(0, 8)}…</code>
                      </dd>
                      <dt>{t('library.dt.model')}</dt>
                      <dd>{provenance.job.modelKey}</dd>
                      <dt>{t('library.dt.template')}</dt>
                      <dd>{provenance.job.promptTemplateId}</dd>
                      <dt>{t('library.dt.cost')}</dt>
                      <dd>
                        {formatUsd(
                          addUsd(provenance.job.cost.reportedUsd, provenance.job.cost.estimatedUsd),
                        )}
                        {provenance.job.cost.unknownCalls > 0
                          ? ` ${t('library.unknownCalls', { count: provenance.job.cost.unknownCalls })}`
                          : ''}
                      </dd>
                    </>
                  )}
                  <dt>{t('library.dt.madeFrom')}</dt>
                  <dd>
                    {provenance.inputs.length === 0
                      ? t('library.noInputs')
                      : provenance.inputs.map((i, n) => (
                          <span key={i.asset.id}>
                            {n > 0 ? ', ' : ''}
                            {nameOf(i.asset)} ({t(ROLE_LABEL(i.role))})
                          </span>
                        ))}
                  </dd>
                  <dt>{t('library.dt.usedIn')}</dt>
                  <dd>
                    {provenance.production.length === 0
                      ? t('library.notUsed')
                      : provenance.production.map((u, n) => (
                          <span
                            key={`${u.kind}-${u.assetId ?? u.storyboardSceneId ?? u.renderId ?? String(n)}`}
                          >
                            {n > 0 ? ', ' : ''}
                            {u.contentItemId ? (
                              <Link href={`/content/${u.contentItemId}`}>{usageText(t, u)}</Link>
                            ) : (
                              usageText(t, u)
                            )}
                          </span>
                        ))}
                  </dd>
                  <dt>{t('library.dt.derived')}</dt>
                  <dd>
                    {provenance.ancestors.length === 0
                      ? t('library.original')
                      : provenance.ancestors.map(nameOf).join(' ← ')}
                  </dd>
                  <dt>{t('library.dt.brand')}</dt>
                  <dd>
                    {provenance.usages.length === 0
                      ? t('library.noBrand')
                      : provenance.usages
                          .map(
                            (u) => `${u.kind} v${String(u.version)} (${u.reference}, ${u.status})`,
                          )
                          .join(', ')}
                  </dd>
                </>
              )
            )}
          </dl>
        </div>
      </div>
    </section>
  );
}

/** Asset grid (or list) with the selected asset's details and lineage beside it. */
export function AssetBrowser({
  assets,
  folders = [],
  view = 'grid',
}: {
  readonly assets: readonly AssetRow[];
  readonly folders?: readonly LibraryFolderDto[];
  readonly view?: 'grid' | 'list';
}) {
  const t = useT();
  const locale = useLocale();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = assets.find((a) => a.id === selectedId) ?? null;

  if (assets.length === 0) {
    return (
      <section className="card empty">
        <span className="em-ic">
          <Icon name="assets" size={22} />
        </span>
        <h3>{t('library.noAssets')}</h3>
        <p className="muted t-13">{t('library.noAssetsHint')}</p>
      </section>
    );
  }
  const kindTag = (a: AssetDto) =>
    a.mimeType.startsWith('video/')
      ? t('library.tag.clip')
      : a.mimeType.startsWith('audio/')
        ? t('library.tag.audio')
        : a.assetType === 'reference'
          ? t('library.tag.photo')
          : isImage(a)
            ? t('library.tag.image')
            : t('library.tag.file');
  return (
    <div className="lib-content">
      <ul className={view === 'list' ? 'alist' : 'agrid'} aria-label={t('library.gridLabel')}>
        {assets.map((asset) => {
          const name = nameOf(asset);
          return (
            <li key={asset.id}>
              <button
                type="button"
                className={asset.id === selectedId ? 'asset sel' : 'asset'}
                aria-pressed={asset.id === selectedId}
                onClick={() => {
                  setSelectedId(asset.id === selectedId ? null : asset.id);
                }}
              >
                <span className="asset-visual">
                  {isImage(asset) ? (
                    // eslint-disable-next-line @next/next/no-img-element -- authenticated API stream
                    <img src={assetContentUrl(asset.id)} alt={name} loading="lazy" />
                  ) : asset.mimeType.startsWith('video/') ? (
                    // A frame of the clip as its poster (UX review U6); no sound, no controls.
                    <>
                      <video
                        className="asset-poster"
                        src={`${assetContentUrl(asset.id)}#t=0.5`}
                        preload="metadata"
                        muted
                        playsInline
                        aria-hidden="true"
                        tabIndex={-1}
                      />
                      <span className="asset-badge">
                        <Icon name="play" size={12} />
                        {asset.durationMs ? ` ${formatSeconds(asset.durationMs)}` : ''}
                      </span>
                    </>
                  ) : (
                    <span className="asset-kind">
                      <Icon name={asset.mimeType.startsWith('audio/') ? 'music' : 'content'} />
                      {mediaTypeLabel(asset.mimeType, locale)}
                      {asset.durationMs ? ` · ${formatSeconds(asset.durationMs)}` : ''}
                    </span>
                  )}
                  <span className="tp" aria-hidden="true">
                    {kindTag(asset)}
                  </span>
                </span>
                <span className="asset-meta">
                  <b>{name}</b>
                  <span className="t-12 muted">
                    {asset.assetType === 'reference'
                      ? t('library.reference')
                      : t(SOURCE_LABEL[asset.sourceType])}{' '}
                    · {formatBytes(asset.sizeBytes)} · {asset.place}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <aside className="lib-aside">
        {selected ? (
          <LineagePanel asset={selected} folders={folders} />
        ) : (
          <section className="card pad empty">
            <span className="em-ic">
              <Icon name="eye" size={22} />
            </span>
            <p className="t-13 muted">{t('library.selectHint')}</p>
            <Pill tone="green">{t('library.traceability')}</Pill>
          </section>
        )}
      </aside>
    </div>
  );
}
