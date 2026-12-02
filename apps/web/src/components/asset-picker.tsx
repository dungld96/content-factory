'use client';

import { useEffect, useRef, useState } from 'react';

import type { AssetDto, LibraryFolderListDto, Page } from '@acf/contracts';

import { Icon } from '@/components/icon';
import { Modal } from '@/components/modal';
import { fetchJson, uploadToLibrary } from '@/lib/api-client';
import { assetContentUrl } from '@/lib/asset-url';
import { folderLabel } from '@/lib/library';
import { mediaTypeLabel } from '@/lib/media-labels';
import { uploadMany } from '@/lib/upload-many';
import { useLocale, useT } from '@/components/i18n-provider';

const PAGE = 48;

export const assetName = (a: AssetDto) =>
  a.originalFilename ?? a.label ?? `${a.assetType}-${a.id.slice(0, 8)}`;

/** An asset can be bound to production: active and not rejected (P2b L2). */
export const selectable = (a: AssetDto) => a.archivedAt === null && a.approvalStatus !== 'rejected';

/** Library asset types (P6): uploads and saved copies. */
const LIBRARY_TYPES = new Set<AssetDto['assetType']>(['reference', 'image', 'video', 'audio']);

/**
 * Chooses assets for production (P2b L2, P2c, P6). Two sources: the shared Library (filtered by
 * folder; every project may use it) and this project's own assets. "Add to Library" uploads
 * reference images into the open folder (else Uncategorized) through the normal upload path, so
 * they can be chosen at once. Returns asset IDs; the caller stores them through its versioned API.
 */
export function AssetPicker(props: {
  readonly projectId: string;
  readonly open: boolean;
  readonly title: string;
  /** Asset types offered, e.g. ['reference', 'image']. */
  readonly types: readonly AssetDto['assetType'][];
  readonly multiple?: boolean;
  readonly selected: readonly string[];
  readonly onClose: () => void;
  readonly onDone: (assetIds: string[]) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [source, setSource] = useState<'library' | 'project'>('library');
  const [q, setQ] = useState('');
  const [folderId, setFolderId] = useState('');
  const [folders, setFolders] = useState<LibraryFolderListDto['data']>([]);
  const [assets, setAssets] = useState<AssetDto[] | null>(null);
  const [chosen, setChosen] = useState<string[]>([...props.selected]);
  const [reload, setReload] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const canUpload = props.types.includes('reference');

  useEffect(() => {
    if (!props.open) return;
    let live = true;
    void fetchJson<LibraryFolderListDto>('/library/folders').then((f) => {
      if (live) setFolders(f?.data ?? []);
    });
    return () => {
      live = false;
    };
  }, [props.open, reload]);

  useEffect(() => {
    if (!props.open) return;
    let live = true;
    const types =
      source === 'library' ? props.types.filter((x) => LIBRARY_TYPES.has(x)) : props.types;
    const queries = types.map((type) => {
      const query = new URLSearchParams({ limit: String(PAGE), assetType: type });
      if (q.trim()) query.set('q', q.trim());
      if (source === 'library' && folderId) query.set('folderId', folderId);
      return fetchJson<Page<AssetDto>>(
        source === 'library'
          ? `/library/assets?${query.toString()}`
          : `/projects/${props.projectId}/assets?${query.toString()}`,
      );
    });
    void Promise.all(queries).then((pages) => {
      if (!live) return;
      setAssets(
        pages.flatMap((p) => p?.data ?? []).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      );
    });
    return () => {
      live = false;
    };
  }, [props.open, props.projectId, props.types, source, q, folderId, reload]);

  function toggle(id: string) {
    setChosen((prev) =>
      props.multiple
        ? prev.includes(id)
          ? prev.filter((x) => x !== id)
          : [...prev, id]
        : prev[0] === id
          ? []
          : [id],
    );
  }

  function chooseAll() {
    const ids = (assets ?? []).filter(selectable).map((a) => a.id);
    setChosen((prev) => [...new Set([...prev, ...ids])]);
  }

  async function upload(files: FileList | null) {
    if (!files || files.length === 0) return;
    setUploading(true);
    setError(null);
    // Several files at once (UPLOAD_CONCURRENCY), into the open folder (else Uncategorized).
    const outcomes = await uploadMany(Array.from(files), async (f) => {
      const r = await uploadToLibrary<AssetDto>(f, {
        assetType: 'reference',
        label: f.name.replace(/\.[a-z0-9]+$/i, ''),
        ...(folderId ? { folderId } : {}),
      });
      return r.ok && r.data
        ? { id: r.data.id, problem: null }
        : {
            id: null,
            problem: t('picker.failed', {
              name: f.name,
              message: r.message ?? t('picker.uploadFailed'),
            }),
          };
    });
    const added = outcomes.flatMap((o) => (o.result.id ? [o.result.id] : []));
    const problems = outcomes.flatMap((o) => (o.result.problem ? [o.result.problem] : []));
    if (problems.length > 0) setError(problems.join(' '));
    setUploading(false);
    if (file.current) file.current.value = '';
    if (added.length > 0) {
      setSource('library');
      setChosen((prev) => (props.multiple ? [...prev, ...added] : added.slice(-1)));
      setReload((n) => n + 1);
    }
  }

  const folder = folders.find((f) => f.id === folderId);
  const folderName = folder ? folderLabel(t, folder) : undefined;

  return (
    <Modal
      open={props.open}
      onClose={props.onClose}
      title={props.title}
      description={t('picker.desc')}
    >
      <div className="picker-toolbar">
        <label className="field">
          {t('picker.source')}
          <select
            value={source}
            onChange={(e) => {
              setSource(e.target.value === 'project' ? 'project' : 'library');
            }}
          >
            <option value="library">{t('picker.sourceLibrary')}</option>
            <option value="project">{t('picker.sourceProject')}</option>
          </select>
        </label>
        {source === 'library' && (
          <label className="field">
            {t('picker.folder')}
            <select
              value={folderId}
              onChange={(e) => {
                setFolderId(e.target.value);
              }}
            >
              <option value="">{t('library.allFolders')}</option>
              {folders.map((f) => (
                <option key={f.id} value={f.id}>
                  {folderLabel(t, f)} ({f.itemCount})
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="field">
          {t('picker.search')}
          <input
            type="search"
            value={q}
            maxLength={100}
            onChange={(e) => {
              setQ(e.target.value);
            }}
          />
        </label>
        {props.multiple && source === 'library' && folderName && (
          <button type="button" className="btn small" onClick={chooseAll}>
            <Icon name="check" /> {t('picker.chooseAll', { name: folderName })}
          </button>
        )}
        {canUpload && (
          <>
            <input
              ref={file}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple={props.multiple}
              hidden
              aria-label={t('picker.filesLabel')}
              onChange={(e) => void upload(e.target.files)}
            />
            <button
              type="button"
              className="btn small"
              disabled={uploading}
              onClick={() => file.current?.click()}
            >
              <Icon name="upload" />{' '}
              {uploading
                ? t('upload.uploading')
                : folderName
                  ? t('picker.addToFolder', { name: folderName })
                  : t('picker.addToLibrary')}
            </button>
          </>
        )}
      </div>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {assets === null ? (
        <p className="muted small-text" aria-busy="true">
          {t('common.loading')}
        </p>
      ) : assets.length === 0 ? (
        <p className="muted small-text">
          {source === 'project'
            ? t('picker.emptyProject')
            : folderId
              ? t('picker.emptyFolder')
              : t('picker.emptyLibrary')}
        </p>
      ) : (
        <ul className="asset-grid" aria-label={t('picker.gridLabel')}>
          {assets.map((a) => (
            <li key={a.id}>
              <button
                type="button"
                className="asset"
                aria-pressed={chosen.includes(a.id)}
                disabled={!selectable(a)}
                onClick={() => {
                  toggle(a.id);
                }}
              >
                <span className="asset-visual">
                  {a.mimeType.startsWith('image/') ? (
                    // eslint-disable-next-line @next/next/no-img-element -- authenticated API stream
                    <img src={assetContentUrl(a.id)} alt={assetName(a)} loading="lazy" />
                  ) : (
                    <span>{mediaTypeLabel(a.mimeType, locale)}</span>
                  )}
                </span>
                <span className="asset-meta">
                  <b>{assetName(a)}</b>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="form-actions">
        <button type="button" className="btn" onClick={props.onClose}>
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className="btn primary"
          onClick={() => {
            props.onDone(chosen);
          }}
        >
          {chosen.length === 0 ? t('picker.useNone') : t('picker.use', { count: chosen.length })}
        </button>
      </div>
    </Modal>
  );
}
