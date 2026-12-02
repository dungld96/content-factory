'use client';

import { useState } from 'react';

import { referenceLimitConflictSchema, type ReferenceLimitConflictDto } from '@acf/contracts';

import { useT } from '@/components/i18n-provider';
import { Modal } from '@/components/modal';
import type { MutationResult } from '@/lib/api-client';
import { assetContentUrl } from '@/lib/asset-url';

type SceneReferences = ReferenceLimitConflictDto['scenes'][number]['references'];

/** The scene's references and the model's limit, when an image request exceeded it. */
export interface ReferenceLimit {
  readonly modelKey: string;
  readonly maxReferences: number;
  readonly references: SceneReferences;
}

/** Reads `422 REFERENCES_EXCEED_MODEL_LIMIT` for one scene; null for any other failure. */
export function referenceLimitOf(
  failure: MutationResult<unknown> | null,
  sceneId: string,
): ReferenceLimit | null {
  if (failure?.code !== 'REFERENCES_EXCEED_MODEL_LIMIT') return null;
  const parsed = referenceLimitConflictSchema.safeParse(failure.current);
  if (!parsed.success) return null;
  const scene = parsed.data.scenes.find((s) => s.sceneId === sceneId);
  if (!scene) return null;
  return {
    modelKey: parsed.data.modelKey,
    maxReferences: parsed.data.maxReferences,
    references: scene.references,
  };
}

/**
 * Too many reference images for the chosen model: says so plainly and offers to choose which
 * ones to send (up to the model's limit).
 */
export function ReferenceLimitNotice(props: {
  readonly limit: ReferenceLimit;
  readonly busy: boolean;
  readonly onChoose: () => void;
}) {
  const t = useT();
  const { limit } = props;
  const total = limit.references.length;
  return (
    <div className="ref-limit" role="alert">
      <p>
        <b>{t('ss.refs.over', { model: limit.modelKey, max: limit.maxReferences, total })}</b>{' '}
        {t('ss.refs.hint')}
      </p>
      {limit.maxReferences > 0 && (
        <button type="button" className="btn" disabled={props.busy} onClick={props.onChoose}>
          {t('ss.refs.choose', { max: limit.maxReferences, total })}
        </button>
      )}
    </div>
  );
}

/** Pick at most `maxReferences` of the scene's references; the order (priority) is kept. */
export function ReferencePickerDialog(props: {
  readonly open: boolean;
  readonly limit: ReferenceLimit;
  /** The current choice; default: the first `maxReferences` (character first, then products). */
  readonly initial: readonly string[] | null;
  readonly onCancel: () => void;
  readonly onApply: (assetIds: readonly string[]) => void;
}) {
  const t = useT();
  const { limit } = props;
  const max = limit.maxReferences;
  const [picked, setPicked] = useState<readonly string[]>(() =>
    (props.initial ?? limit.references.map((r) => r.assetId))
      .filter((id) => limit.references.some((r) => r.assetId === id))
      .slice(0, max),
  );
  const full = picked.length >= max;

  function toggle(assetId: string) {
    setPicked((now) =>
      now.includes(assetId)
        ? now.filter((id) => id !== assetId)
        : now.length < max
          ? [...now, assetId]
          : now,
    );
  }

  return (
    <Modal
      open={props.open}
      onClose={props.onCancel}
      title={t('ss.refs.title')}
      description={t('ss.refs.desc', { model: limit.modelKey, max })}
    >
      <ul className="ref-pick" aria-label={t('ss.refs.title')}>
        {limit.references.map((ref, i) => {
          const on = picked.includes(ref.assetId);
          const label = t('ss.refs.image', {
            role: t(`inputRole.${ref.role}`),
            index: i + 1,
          });
          return (
            <li key={ref.assetId} className={on ? 'on' : undefined}>
              <label>
                <input
                  type="checkbox"
                  checked={on}
                  disabled={!on && full}
                  onChange={() => {
                    toggle(ref.assetId);
                  }}
                />
                {/* eslint-disable-next-line @next/next/no-img-element -- authenticated API stream */}
                <img src={assetContentUrl(ref.assetId)} alt={label} loading="lazy" />
                <span>{label}</span>
              </label>
            </li>
          );
        })}
      </ul>
      <p className={`small-text${full ? '' : ' muted'}`} aria-live="polite">
        {t('ss.refs.picked', { count: picked.length, max })}
      </p>
      <div className="form-actions">
        <button type="button" className="btn" onClick={props.onCancel}>
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={picked.length === 0}
          onClick={() => {
            // Keep the scene's order: character, products, environment, scene references.
            props.onApply(
              limit.references.map((r) => r.assetId).filter((id) => picked.includes(id)),
            );
          }}
        >
          {t('ss.refs.apply')}
        </button>
      </div>
    </Modal>
  );
}
