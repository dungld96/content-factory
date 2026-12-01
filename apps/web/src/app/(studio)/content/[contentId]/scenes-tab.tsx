'use client';

import Link from 'next/link';
import { useEffect, useMemo, useState, type ReactNode } from 'react';

import type {
  AssetDto,
  GenerationJobDto,
  ImageEstimateDto,
  StoryboardImagesDto,
  StoryboardVideosDto,
  StoryboardVoiceoversDto,
  VideoEstimateDto,
  VoiceoverEstimateDto,
  VoiceProfileDto,
} from '@acf/contracts';

import { CancelActiveRuns } from '@/components/cancel-run';
import { CostConfirmDialog, estimateText } from '@/components/cost-confirm';
import { DeliveredOutputActions, JobErrorDetail } from '@/components/delivered-output';
import { useLocale, useT } from '@/components/i18n-provider';
import { Icon } from '@/components/icon';
import { RelativeTime } from '@/components/local-time';
import { Modal } from '@/components/modal';
import { ModelSelect, type ModelOption } from '@/components/model-select';
import { assetContentUrl } from '@/lib/asset-url';
import { formatSeconds, jobErrorText } from '@/lib/format';
import type { MessageKey } from '@/lib/i18n';
import { buildSceneRows, type Cell, type CellState, type SceneRow } from '@/lib/scene-board';

import {
  ReferenceLimitNotice,
  ReferencePickerDialog,
  referenceLimitOf,
  type ReferenceLimit,
} from './reference-limit';
import { useSceneGeneration } from './use-scene-generation';

/** Storyboard fields of a scene shown in the studio (title, shot, camera). */
export interface SceneInfo {
  readonly visualDescription: string;
  readonly shotType: string;
  readonly cameraAngle: string;
  readonly cameraMovement: string;
  readonly onScreenText: string;
}

type Tone = 'ok' | 'warn' | 'error' | 'busy' | 'idle';

const CELL_TONE: Readonly<Record<CellState, Tone>> = {
  chosen: 'ok',
  pick: 'warn',
  running: 'busy',
  queued: 'busy',
  failed: 'error',
  waiting: 'idle',
  todo: 'idle',
  none: 'idle',
};

const pad = (n: number) => String(n).padStart(2, '0');

/** `#scenes?scene=2` or `#scenes?filter=failed` (Next step) → the scene to open. */
function sceneFromHash(rows: readonly SceneRow[]): string | null {
  const [, query] = window.location.hash.slice(1).split('?');
  const params = new URLSearchParams(query ?? '');
  const n = Number(params.get('scene'));
  if (n) return rows.find((r) => r.sceneNumber === n)?.sceneId ?? null;
  if (params.get('filter') === 'failed') {
    return rows.find((r) => r.status === 'failed')?.sceneId ?? null;
  }
  return null;
}

/**
 * Scene Studio (the Scenes tab): one scene at a time, its keyframe → clip → voice-over as a
 * chain of blocks. The keyframe is generated, picked and approved first; the clip block stays
 * locked until the scene has a keyframe, which becomes the clip's input. The scene list on the
 * right shows every scene's progress and switches scenes.
 */
export function ScenesTab(props: {
  readonly contentId: string;
  readonly canEdit: boolean;
  readonly images: StoryboardImagesDto | null;
  readonly videos: StoryboardVideosDto | null;
  readonly voiceovers: StoryboardVoiceoversDto | null;
  /** No approved storyboard yet (gate 2). */
  readonly locked: boolean;
  readonly loadFailed: boolean;
  readonly generating: boolean;
  readonly imageModels: readonly ModelOption[];
  readonly videoModels: readonly ModelOption[];
  readonly profiles: readonly VoiceProfileDto[];
  /** P4d: voice-over on for the item (off hides the voice-over block). */
  readonly voiceEnabled: boolean;
  /** R-D4: paid generations above this total (USD) or with an unknown price ask first. */
  readonly confirmThresholdUsd: string;
  readonly aspectRatio: string;
  /** Storyboard details per scene id (when the loaded storyboard is the approved one). */
  readonly sceneInfo: Readonly<Record<string, SceneInfo>>;
}) {
  const t = useT();
  const rows = useMemo(
    () => buildSceneRows(props.images, props.videos, props.voiceovers, props.voiceEnabled, t),
    [props.images, props.videos, props.voiceovers, props.voiceEnabled, t],
  );
  const ordered = useMemo(() => [...rows].sort((a, b) => a.sceneNumber - b.sceneNumber), [rows]);
  // Failed scenes first (buildSceneRows order): open the one that needs attention.
  const [current, setCurrent] = useState<string | null>(null);
  const currentId =
    rows.find((r) => r.sceneId === current)?.sceneId ??
    rows.find((r) => r.status !== 'done')?.sceneId ??
    ordered[0]?.sceneId ??
    null;

  useEffect(() => {
    const apply = () => {
      const id = sceneFromHash(rows);
      if (id) setCurrent(id);
    };
    apply();
    window.addEventListener('hashchange', apply);
    return () => {
      window.removeEventListener('hashchange', apply);
    };
  }, [rows]);

  if (props.locked) {
    return (
      <section className="card work-card">
        <div className="section-head">
          <div>
            <h2>{t('st.title')}</h2>
            <p>{t('st.lockedHint')}</p>
          </div>
        </div>
        <div className="empty">{t('st.locked')}</div>
      </section>
    );
  }
  if (props.loadFailed || !props.images || !props.videos) {
    return (
      <p className="notice error" role="alert">
        {t('st.loadError')}
      </p>
    );
  }

  const row = rows.find((r) => r.sceneId === currentId);
  const image = props.images.scenes.find((s) => s.sceneId === currentId);
  const video = props.videos.scenes.find((s) => s.sceneId === currentId);
  const voice = props.voiceovers?.scenes.find((s) => s.sceneId === currentId);
  const info = currentId ? props.sceneInfo[currentId] : undefined;
  const done = rows.filter((r) => r.status === 'done').length;

  function choose(sceneId: string) {
    setCurrent(sceneId);
    const n = rows.find((r) => r.sceneId === sceneId)?.sceneNumber;
    if (n) window.history.replaceState(null, '', `#scenes?scene=${String(n)}`);
  }

  return (
    <div className="ss" aria-label={t('ss.label')}>
      <div className="ss-layout">
        <aside className="ss-side">
          <section className="ss-panel" aria-label={t('ss.list')}>
            <div className="ss-panel-head">
              <b>{t('ss.list')}</b>
              <span className="muted">{t('ss.doneOf', { done, total: rows.length })}</span>
            </div>
            <div className="ss-progress">
              <div className="ss-bar">
                <i
                  style={{
                    width: `${String(rows.length ? Math.round((done / rows.length) * 100) : 0)}%`,
                  }}
                />
              </div>
            </div>
            <ul className="ss-scenes">
              {ordered.map((r) => {
                const img = props.images?.scenes.find((s) => s.sceneId === r.sceneId);
                const thumb = r.cells[0].asset ?? img?.candidates[0] ?? null;
                const sceneInfo = props.sceneInfo[r.sceneId];
                return (
                  <li key={r.sceneId}>
                    <button
                      type="button"
                      className={r.sceneId === currentId ? 'ss-scene on' : 'ss-scene'}
                      aria-current={r.sceneId === currentId ? 'true' : undefined}
                      aria-label={t('st.rowLabel', {
                        number: r.sceneNumber,
                        status: r.statusLabel,
                      })}
                      onClick={() => {
                        choose(r.sceneId);
                      }}
                    >
                      {thumb ? (
                        // eslint-disable-next-line @next/next/no-img-element -- authenticated API media
                        <img src={assetContentUrl(thumb.id)} alt="" loading="lazy" />
                      ) : (
                        <span className="ss-thumb" aria-hidden="true">
                          <Icon name="image" size={18} />
                        </span>
                      )}
                      <span className="ss-scene-text">
                        <b>
                          {pad(r.sceneNumber)}
                          {sceneInfo ? ` · ${sceneInfo.shotType}` : ''}
                        </b>
                        {sceneInfo && <small>{shortTitle(sceneInfo.visualDescription, 48)}</small>}
                        <span className="ss-badges">
                          {r.cells
                            .filter((c) => props.voiceEnabled || c.stage !== 'voiceover')
                            .map((c) => (
                              <span key={c.stage} className={`ss-tiny ${CELL_TONE[c.state]}`}>
                                {t(STAGE_SHORT[c.stage])} · {c.label}
                              </span>
                            ))}
                        </span>
                      </span>
                      {video && (
                        <span className="ss-time">
                          {props.videos?.scenes.find((s) => s.sceneId === r.sceneId)
                            ?.durationSeconds ?? ''}
                          s
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          {row && video && (
            <section className="ss-panel" aria-label={t('ss.info')}>
              <div className="ss-panel-head">
                <b>{t('ss.info')}</b>
              </div>
              <dl className="ss-detail">
                <div>
                  <dt>{t('st.colScene')}</dt>
                  <dd>{pad(row.sceneNumber)}</dd>
                </div>
                <div>
                  <dt>{t('ss.duration')}</dt>
                  <dd>{t('ss.seconds', { count: video.durationSeconds })}</dd>
                </div>
                {info && (
                  <>
                    <div>
                      <dt>{t('ss.shot')}</dt>
                      <dd>{info.shotType}</dd>
                    </div>
                    <div>
                      <dt>{t('ss.camera')}</dt>
                      <dd>
                        {info.cameraAngle} · {info.cameraMovement}
                      </dd>
                    </div>
                    {info.onScreenText && (
                      <div>
                        <dt>{t('ss.onScreen')}</dt>
                        <dd>{info.onScreenText}</dd>
                      </div>
                    )}
                  </>
                )}
                <div>
                  <dt>{t('st.colStatus')}</dt>
                  <dd>{row.statusLabel}</dd>
                </div>
              </dl>
            </section>
          )}

          {row && (
            <section className="ss-panel" aria-label={t('ss.activity')}>
              <div className="ss-panel-head">
                <b>{t('ss.activity')}</b>
              </div>
              <SceneActivity cells={row.cells} voiceEnabled={props.voiceEnabled} />
            </section>
          )}
        </aside>
        <section className="ss-center" aria-label={t('ss.current')}>
          {row && image && video ? (
            <>
              <div className="ss-scenehead">
                <div>
                  <h2>
                    {t('clips.scene', { number: pad(row.sceneNumber) })}
                    {info ? ` · ${shortTitle(info.visualDescription)}` : ''}
                  </h2>
                  <p>
                    {[
                      info?.shotType,
                      info?.cameraAngle,
                      t('ss.seconds', { count: video.durationSeconds }),
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </div>
              </div>
              <KeyframeBlock
                key={`k-${row.sceneId}`}
                base={`/storyboards/${props.images.storyboardVersionId}/images`}
                scene={image}
                cell={row.cells[0]}
                canEdit={props.canEdit}
                models={props.imageModels}
                aspectRatio={props.aspectRatio}
                thresholdUsd={props.confirmThresholdUsd}
              />
              <Connector open={video.keyframe !== null} />
              <ClipBlock
                key={`c-${row.sceneId}`}
                base={`/storyboards/${props.videos.storyboardVersionId}/videos`}
                scene={video}
                cell={row.cells[1]}
                canEdit={props.canEdit}
                models={props.videoModels}
                thresholdUsd={props.confirmThresholdUsd}
              />
              {props.voiceEnabled && props.voiceovers && voice && (
                <>
                  <Connector open plain />
                  <VoiceBlock
                    key={`v-${row.sceneId}`}
                    contentId={props.contentId}
                    base={`/storyboards/${props.voiceovers.storyboardVersionId}/voiceovers`}
                    voiceProfileId={props.voiceovers.voiceProfileId}
                    scene={voice}
                    cell={row.cells[2]}
                    profiles={props.profiles}
                    canEdit={props.canEdit}
                    thresholdUsd={props.confirmThresholdUsd}
                  />
                </>
              )}
            </>
          ) : (
            <div className="empty">{t('ss.noScenes')}</div>
          )}
        </section>
      </div>
    </div>
  );
}

const STAGE_SHORT: Readonly<Record<Cell['stage'], MessageKey>> = {
  keyframes: 'st.keyframe',
  clips: 'st.clip',
  voiceover: 'st.voiceover',
};

function shortTitle(text: string, max = 60): string {
  const first = text.split(/[.;\n]/)[0]?.trim() ?? text;
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

function Connector(props: { readonly open: boolean; readonly plain?: boolean }) {
  const t = useT();
  return (
    <div className="ss-connector" aria-hidden="true">
      <span className={props.open ? 'ss-connector-label' : 'ss-connector-label locked'}>
        <Icon name={props.open ? 'arrowRight' : 'lock'} size={12} />
        {props.plain ? t('ss.thenVoice') : props.open ? t('ss.linked') : t('ss.unlock')}
      </span>
    </div>
  );
}

function StatePill({ cell }: { readonly cell: Cell }) {
  return (
    <span className={`ss-state ${CELL_TONE[cell.state]}`} role="status">
      {cell.label}
      {cell.sub && cell.state !== 'chosen' ? ` · ${cell.sub}` : ''}
    </span>
  );
}

function BlockHead(props: {
  readonly step: string;
  readonly title: string;
  readonly sub: string;
  readonly cell: Cell;
  readonly muted?: boolean;
}) {
  return (
    <div className="ss-blockhead">
      <div className="ss-blocktitle">
        <span className={props.muted ? 'ss-stepicon muted' : 'ss-stepicon'}>{props.step}</span>
        <div>
          <b>{props.title}</b>
          <small>{props.sub}</small>
        </div>
      </div>
      <StatePill cell={props.cell} />
    </div>
  );
}

/** The job line of a block: status, provider progress, error and P3d recovery. */
function JobStatus(props: {
  readonly job: GenerationJobDto | null;
  readonly canEdit: boolean;
  readonly extra?: ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  const { job } = props;
  if (!job) return null;
  return (
    <div
      className={job.status === 'failed' ? 'ss-job error' : 'ss-job'}
      role={job.status === 'failed' ? 'alert' : 'status'}
    >
      {t(`state.${job.status}`)}
      {job.attempt > 1 ? ` ${t('pc.attempt', { count: job.attempt })}` : ''}
      {job.errorCode ? ` — ${jobErrorText(job.errorCode, locale)}` : ''}
      {props.extra}
      <JobErrorDetail job={job} /> <DeliveredOutputActions job={job} canEdit={props.canEdit} />
    </div>
  );
}

function costLine(
  t: ReturnType<typeof useT>,
  estimate: { totalEstimatedUsd: string | null; unknownCost: boolean } | null,
  planned: number,
  unit: string,
): ReactNode {
  if (!estimate) return t('clips.pricing');
  if (planned === 0) return t('ss.costNothing');
  return (
    <>
      {t('ss.cost')} <b>{estimateText(estimate.totalEstimatedUsd, estimate.unknownCost)}</b>
      {` / ${unit}`}
    </>
  );
}

/** A candidate the editor can pick; read-only (no button) for viewers. */
function Pickable(props: {
  readonly canEdit: boolean;
  readonly on: boolean;
  readonly className: string;
  readonly onPick: () => void;
  readonly children: ReactNode;
}) {
  return props.canEdit ? (
    <button
      type="button"
      className={props.className}
      aria-pressed={props.on}
      onClick={props.onPick}
    >
      {props.children}
    </button>
  ) : (
    <div className={props.className}>{props.children}</div>
  );
}

/** Pick a candidate (local), then approve and use it in one step. */
function useChoice(chosen: AssetDto | null, candidates: readonly AssetDto[]) {
  const usable = candidates.filter((c) => c.approvalStatus !== 'rejected');
  const [picked, setPicked] = useState<string | null>(null);
  const selectedId =
    candidates.find((c) => c.id === picked)?.id ?? chosen?.id ?? usable[0]?.id ?? null;
  const selected = candidates.find((c) => c.id === selectedId) ?? null;
  return { selected, pick: setPicked };
}

// --- ① Keyframe --------------------------------------------------------------------------------

function KeyframeBlock(props: {
  readonly base: string;
  readonly scene: StoryboardImagesDto['scenes'][number];
  readonly cell: Cell;
  readonly canEdit: boolean;
  readonly models: readonly ModelOption[];
  readonly aspectRatio: string;
  readonly thresholdUsd: string;
}) {
  const t = useT();
  const { scene, canEdit } = props;
  const [count, setCount] = useState(1);
  const [modelKey, setModelKey] = useState('');
  // A chosen subset of the scene's references (when the model accepts fewer than it has).
  const [refs, setRefs] = useState<{ ids: readonly string[]; limit: ReferenceLimit } | null>(null);
  const [choosingRefs, setChoosingRefs] = useState<ReferenceLimit | null>(null);
  const gen = useSceneGeneration<ImageEstimateDto>({
    base: props.base,
    sceneId: scene.sceneId,
    regenerate: scene.keyframe !== null || scene.candidates.length > 0,
    settings: {
      count,
      ...(modelKey ? { modelKey } : {}),
      ...(refs ? { referenceAssetIds: refs.ids } : {}),
    },
    enabled: canEdit && scene.activeJob === null,
    shape: `${scene.keyframe?.id ?? ''}:${scene.activeJob?.id ?? ''}:${String(scene.candidates.length)}`,
    thresholdUsd: props.thresholdUsd,
    queuedText: (n) => t('img.queued', { count: n }),
    nothingText: t('img.nothing'),
  });
  const { selected, pick } = useChoice(scene.keyframe, scene.candidates);
  const running = scene.activeJob !== null;
  const [preview, setPreview] = useState<number | null>(null);
  const refLimit = referenceLimitOf(gen.failure, scene.sceneId);

  async function approve(asset: AssetDto | null = selected) {
    if (!asset) return;
    if (asset.approvalStatus !== 'approved') {
      if (!(await gen.act(`/assets/${asset.id}/approve`))) return;
    }
    if (await gen.act(`/scenes/${scene.sceneId}/keyframe`, 'PUT', { assetId: asset.id })) {
      setPreview(null);
      gen.refresh();
    }
  }

  return (
    <section
      className="ss-block key"
      aria-label={t('img.sceneTitle', { number: scene.sceneNumber })}
    >
      <BlockHead step="1" title={t('ss.key.title')} sub={t('ss.key.sub')} cell={props.cell} />
      <div className="ss-body">
        <div className="ss-form">
          <div className="ss-fieldlabel">
            {t('ss.key.prompt')} <span>{t('ss.fromStoryboard')}</span>
          </div>
          <p className="ss-prompt">{scene.imagePrompt}</p>
          {canEdit && (
            <>
              <div className="ss-fields">
                <ModelSelect
                  models={props.models}
                  value={modelKey}
                  disabled={gen.busy}
                  onChange={setModelKey}
                />
                <label className="field">
                  {t('ss.key.count')}
                  <select
                    value={count}
                    onChange={(e) => {
                      setCount(Number(e.target.value));
                    }}
                  >
                    {[1, 2, 3, 4].map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  {t('ss.ratio')}
                  <input value={props.aspectRatio} readOnly />
                </label>
              </div>
              <p className="ss-costhint">
                {costLine(t, gen.estimate, gen.planned.length, t('ss.key.unit', { count }))}
              </p>
              <div className="ss-generate">
                <button
                  type="button"
                  className="btn primary"
                  disabled={gen.busy || running}
                  onClick={() => void gen.start()}
                >
                  <Icon name="generate" />{' '}
                  {running
                    ? t('ss.generating')
                    : scene.candidates.length > 0
                      ? t('ss.key.again')
                      : t('ss.key.generate')}
                </button>
                <CancelActiveRuns jobs={[scene.activeJob]} />
              </div>
            </>
          )}
          {canEdit && refs && !refLimit && (
            <p className="small-text ref-using">
              {t('ss.refs.using', {
                count: refs.ids.length,
                total: refs.limit.references.length,
              })}{' '}
              <button
                type="button"
                className="btn ghost small"
                disabled={gen.busy}
                onClick={() => {
                  setChoosingRefs(refs.limit);
                }}
              >
                {t('ss.refs.change')}
              </button>{' '}
              ·{' '}
              <button
                type="button"
                className="btn ghost small"
                disabled={gen.busy}
                onClick={() => {
                  setRefs(null);
                }}
              >
                {t('ss.refs.useAll')}
              </button>
            </p>
          )}
          <JobStatus job={scene.activeJob ?? scene.lastJob} canEdit={canEdit} />
          {refLimit
            ? canEdit && (
                <ReferenceLimitNotice
                  limit={refLimit}
                  busy={gen.busy}
                  onChoose={() => {
                    setChoosingRefs(refLimit);
                  }}
                />
              )
            : gen.error && (
                <p className="form-error" role="alert">
                  {gen.error}
                </p>
              )}
        </div>
        <div className="ss-results">
          <div className="ss-resultshead">
            <b>
              {t('ss.key.results')} <span className="muted">({scene.candidates.length})</span>
            </b>
            <span className="muted">{t('ss.key.pickOne')}</span>
          </div>
          {scene.candidates.length === 0 ? (
            <div className="ss-empty">{running ? t('ss.key.running') : t('ss.key.none')}</div>
          ) : (
            <ul
              className="ss-gallery"
              aria-label={t('img.candidates', { number: scene.sceneNumber })}
            >
              {scene.candidates.map((asset, i) => {
                const label = t('img.candidate', { number: scene.sceneNumber, index: i + 1 });
                const isKey = scene.keyframe?.id === asset.id;
                const on = selected?.id === asset.id;
                return (
                  <li
                    key={asset.id}
                    aria-label={label}
                    className={`ss-variant${on ? ' on' : ''}${asset.approvalStatus === 'rejected' ? ' rejected' : ''}`}
                  >
                    {isKey && (
                      <span className="ss-check" aria-hidden="true">
                        <Icon name="check" size={11} />
                      </span>
                    )}
                    <button
                      type="button"
                      className="ss-zoom"
                      aria-label={t('ss.preview.open', { label })}
                      onClick={() => {
                        setPreview(i);
                      }}
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element -- authenticated API stream */}
                      <img src={assetContentUrl(asset.id)} alt={label} loading="lazy" />
                      <span className="ss-zoom-ic" aria-hidden="true">
                        <Icon name="eye" size={14} />
                      </span>
                    </button>
                    <Pickable
                      canEdit={canEdit}
                      on={on}
                      className="ss-pick"
                      onPick={() => {
                        pick(asset.id);
                      }}
                    >
                      <b>{t('img.candidateN', { index: i + 1 })}</b>
                      <small>
                        {isKey
                          ? t('ss.approvedChosen')
                          : asset.approvalStatus === 'rejected'
                            ? t('ss.rejected')
                            : on && canEdit
                              ? t('ss.selected')
                              : canEdit
                                ? t('ss.clickToPick')
                                : ''}
                      </small>
                    </Pickable>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
      <ChoiceFoot
        canEdit={canEdit}
        busy={gen.busy}
        selected={selected}
        chosen={scene.keyframe}
        chosenText={t('ss.key.chosen')}
        noneText={t('ss.key.noneSelected')}
        approveLabel={t('ss.key.approve')}
        onApprove={() => void approve()}
        onReject={() =>
          void gen.act(`/assets/${selected?.id ?? ''}/reject`).then((ok) => {
            if (ok) gen.refresh();
          })
        }
      />
      <ImagePreview
        sceneNumber={scene.sceneNumber}
        candidates={scene.candidates}
        index={preview}
        keyframeId={scene.keyframe?.id ?? null}
        selectedId={selected?.id ?? null}
        canEdit={canEdit}
        busy={gen.busy}
        onIndex={setPreview}
        onPick={(asset) => {
          pick(asset.id);
        }}
        onApprove={(asset) => {
          pick(asset.id);
          void approve(asset);
        }}
      />
      {choosingRefs && (
        <ReferencePickerDialog
          open
          limit={choosingRefs}
          initial={refs?.ids ?? null}
          onCancel={() => {
            setChoosingRefs(null);
          }}
          onApply={(ids) => {
            setRefs({ ids, limit: choosingRefs });
            setChoosingRefs(null);
          }}
        />
      )}
      {gen.pending && (
        <CostConfirmDialog
          open
          title={t('img.confirmTitle', { count: 1 })}
          description={gen.pending.plan.modelKey}
          lines={gen.pending.plan.scenes
            .filter((s) => s.action === 'generate')
            .map((s) => ({
              label: t('clips.scene', { number: s.sceneNumber }),
              usd: s.estimatedUsd,
            }))}
          totalUsd={gen.pending.plan.totalEstimatedUsd}
          unknown={gen.pending.plan.unknownCost}
          thresholdUsd={props.thresholdUsd}
          reasons={gen.pending.reasons}
          action={t('clips.confirmAction')}
          busy={gen.busy}
          onCancel={gen.cancel}
          onConfirm={() => void gen.confirm()}
        />
      )}
    </section>
  );
}

/**
 * A generated image at full size (keyframe block): previous / next with the arrow keys, and
 * for editors "Select" and "Approve keyframe" without closing the gallery first.
 */
function ImagePreview(props: {
  readonly sceneNumber: number;
  readonly candidates: readonly AssetDto[];
  readonly index: number | null;
  readonly keyframeId: string | null;
  readonly selectedId: string | null;
  readonly canEdit: boolean;
  readonly busy: boolean;
  readonly onIndex: (index: number | null) => void;
  readonly onPick: (asset: AssetDto) => void;
  readonly onApprove: (asset: AssetDto) => void;
}) {
  const t = useT();
  const { candidates, index } = props;
  const asset = index === null ? undefined : candidates[index];
  const total = candidates.length;
  const go = (step: number) => {
    if (index !== null && total > 0) props.onIndex((index + step + total) % total);
  };
  const isKey = asset?.id === props.keyframeId;
  const rejected = asset?.approvalStatus === 'rejected';
  const label = asset
    ? t('img.candidate', { number: props.sceneNumber, index: (index ?? 0) + 1 })
    : '';
  return (
    <Modal
      open={asset !== undefined}
      onClose={() => {
        props.onIndex(null);
      }}
      title={t('ss.preview.title', {
        number: props.sceneNumber,
        index: (index ?? 0) + 1,
        total,
      })}
    >
      {asset && (
        <div
          className="ss-lightbox"
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight') go(1);
            if (e.key === 'ArrowLeft') go(-1);
          }}
        >
          <div className="ss-lightbox-stage">
            {/* eslint-disable-next-line @next/next/no-img-element -- authenticated API stream */}
            <img src={assetContentUrl(asset.id)} alt={label} />
            {total > 1 && (
              <>
                <button
                  type="button"
                  className="ss-nav prev"
                  aria-label={t('ss.preview.prev')}
                  onClick={() => {
                    go(-1);
                  }}
                >
                  <Icon name="chevronRight" size={18} />
                </button>
                <button
                  type="button"
                  className="ss-nav next"
                  aria-label={t('ss.preview.next')}
                  onClick={() => {
                    go(1);
                  }}
                >
                  <Icon name="chevronRight" size={18} />
                </button>
              </>
            )}
          </div>
          <p className="ss-lightbox-meta">
            {asset.width && asset.height
              ? `${String(asset.width)} × ${String(asset.height)}`
              : t('img.sizeUnknown')}
            {' · '}
            {isKey
              ? t('ss.approvedChosen')
              : rejected
                ? t('ss.rejected')
                : asset.id === props.selectedId && props.canEdit
                  ? t('ss.selected')
                  : asset.approvalStatus === 'approved'
                    ? t('ss.preview.approved')
                    : t('ss.preview.pending')}
          </p>
          <div className="form-actions">
            <button
              type="button"
              className="btn"
              onClick={() => {
                props.onIndex(null);
              }}
            >
              {t('common.close')}
            </button>
            {props.canEdit && !isKey && !rejected && (
              <>
                {asset.id !== props.selectedId && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      props.onPick(asset);
                    }}
                  >
                    {t('ss.preview.select')}
                  </button>
                )}
                <button
                  type="button"
                  className="btn success"
                  disabled={props.busy}
                  onClick={() => {
                    props.onApprove(asset);
                  }}
                >
                  <Icon name="check" /> {t('ss.key.approve')}
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

/** Footer of a block: what is selected, Reject and Approve (approve + use as the scene's). */
function ChoiceFoot(props: {
  readonly canEdit: boolean;
  readonly busy: boolean;
  readonly selected: AssetDto | null;
  readonly chosen: AssetDto | null;
  readonly chosenText: string;
  readonly noneText: string;
  readonly approveLabel: string;
  readonly onApprove: () => void;
  readonly onReject: () => void;
}) {
  const t = useT();
  const { selected, chosen } = props;
  const isChosen = selected !== null && selected.id === chosen?.id;
  const rejected = selected?.approvalStatus === 'rejected';
  return (
    <div className="ss-foot">
      <span className="ss-selectedinfo">
        {isChosen
          ? props.chosenText
          : selected
            ? rejected
              ? t('ss.rejectedPick')
              : t('ss.readyToApprove')
            : props.noneText}
      </span>
      {props.canEdit && selected && !isChosen && (
        <span className="ss-footactions">
          {!rejected && (
            <button type="button" className="btn sm" disabled={props.busy} onClick={props.onReject}>
              {t('clips.reject')}
            </button>
          )}
          <button
            type="button"
            className="btn success"
            disabled={props.busy || rejected}
            onClick={props.onApprove}
          >
            <Icon name="check" /> {props.approveLabel}
          </button>
        </span>
      )}
    </div>
  );
}

// --- ② Clip ------------------------------------------------------------------------------------

function ClipBlock(props: {
  readonly base: string;
  readonly scene: StoryboardVideosDto['scenes'][number];
  readonly cell: Cell;
  readonly canEdit: boolean;
  readonly models: readonly ModelOption[];
  readonly thresholdUsd: string;
}) {
  const t = useT();
  const { scene, canEdit } = props;
  const [resolution, setResolution] = useState<VideoEstimateDto['resolution']>('720p');
  const [modelKey, setModelKey] = useState('');
  const locked = scene.keyframe === null;
  const gen = useSceneGeneration<VideoEstimateDto>({
    base: props.base,
    sceneId: scene.sceneId,
    regenerate: scene.clip !== null || scene.candidates.length > 0,
    settings: { resolution, ...(modelKey ? { modelKey } : {}) },
    enabled: canEdit && !locked && scene.activeJob === null,
    shape: `${scene.clip?.id ?? ''}:${scene.activeJob?.id ?? ''}:${scene.keyframe?.id ?? ''}:${String(scene.candidates.length)}`,
    thresholdUsd: props.thresholdUsd,
    confirmEstimate: true,
    queuedText: (n) => t('clips.queued', { count: n }),
    nothingText: t('clips.nothing'),
    overBudgetText: t('clips.overBudget'),
  });
  const { selected, pick } = useChoice(scene.clip, scene.candidates);
  const running = scene.activeJob !== null;
  const plan = gen.planned[0] as VideoEstimateDto['scenes'][number] | undefined;
  const job = scene.activeJob ?? scene.lastJob;
  const progress = scene.progress;

  async function approve() {
    if (!selected) return;
    if (selected.approvalStatus !== 'approved') {
      if (!(await gen.act(`/assets/${selected.id}/approve`))) return;
    }
    if (await gen.act(`/scenes/${scene.sceneId}/clip`, 'PUT', { assetId: selected.id })) {
      gen.refresh();
    }
  }

  return (
    <section
      className={locked ? 'ss-block video locked' : 'ss-block video'}
      aria-label={t('clips.sceneTitle', { number: scene.sceneNumber })}
    >
      <BlockHead
        step="2"
        title={t('ss.clip.title')}
        sub={t('ss.clip.sub')}
        cell={props.cell}
        muted={locked}
      />
      <div className="ss-body">
        <div className="ss-form">
          <div className="ss-fieldlabel">
            {t('ss.clip.input')} <span>{t('ss.clip.inputHint')}</span>
          </div>
          <div className={scene.keyframe ? 'ss-inputref' : 'ss-inputref empty'}>
            {scene.keyframe ? (
              // eslint-disable-next-line @next/next/no-img-element -- authenticated API media
              <img src={assetContentUrl(scene.keyframe.id)} alt="" />
            ) : (
              <span className="ss-thumb" aria-hidden="true">
                <Icon name="image" size={16} />
              </span>
            )}
            <span>
              <b>{scene.keyframe ? t('ss.clip.keyReady') : t('ss.clip.keyMissing')}</b>
              <small>
                {scene.keyframe?.width && scene.keyframe.height
                  ? `${String(scene.keyframe.width)} × ${String(scene.keyframe.height)}`
                  : t('ss.clip.keyMissingHint')}
              </small>
            </span>
          </div>
          <div className="ss-fieldlabel">
            {t('ss.clip.prompt')} <span>{t('ss.fromStoryboard')}</span>
          </div>
          <p className="ss-prompt">{scene.videoPrompt}</p>
          {canEdit && !locked && (
            <>
              <div className="ss-fields">
                <ModelSelect
                  models={props.models}
                  value={modelKey}
                  disabled={gen.busy}
                  onChange={setModelKey}
                />
                <label className="field">
                  {t('clips.resolution')}
                  <select
                    value={resolution}
                    onChange={(e) => {
                      setResolution(e.target.value as VideoEstimateDto['resolution']);
                    }}
                  >
                    <option value="480p">480p</option>
                    <option value="720p">720p</option>
                    <option value="1080p">1080p</option>
                  </select>
                </label>
                <label className="field">
                  {t('ss.duration')}
                  <input value={t('ss.seconds', { count: scene.durationSeconds })} readOnly />
                </label>
              </div>
              <p className="ss-costhint">
                {costLine(t, gen.estimate, gen.planned.length, t('ss.clip.unit'))}
                {plan?.billedSeconds != null && plan.billedSeconds > scene.durationSeconds
                  ? ` · ${t('ss.clip.billed', { count: plan.billedSeconds })}`
                  : ''}
              </p>
              {gen.estimate?.providerRetainsInputs && (
                <p className="ss-costhint">{t('clips.retains')}</p>
              )}
              <div className="ss-generate">
                <button
                  type="button"
                  className="btn primary"
                  disabled={gen.busy || running}
                  onClick={() => void gen.start()}
                >
                  <Icon name="play" />{' '}
                  {running
                    ? t('ss.generating')
                    : scene.candidates.length > 0
                      ? t('ss.clip.again')
                      : t('ss.clip.generate')}
                </button>
                <CancelActiveRuns jobs={[scene.activeJob]} video />
              </div>
            </>
          )}
          <JobStatus
            job={job}
            canEdit={canEdit}
            extra={
              job?.status === 'running' && progress ? (
                <>
                  {' '}
                  {progress.providerStatus
                    ? t('clips.provider', {
                        status: progress.providerStatus,
                        count: progress.pollCount,
                      })
                    : t('clips.submitting')}
                  {canEdit && progress.providerStatus && (
                    <>
                      {' '}
                      <button
                        type="button"
                        className="btn sm"
                        disabled={gen.busy}
                        onClick={() =>
                          void gen.act(`/generation-jobs/${job.id}/recheck`).then((ok) => {
                            if (ok) gen.refresh();
                          })
                        }
                      >
                        {t('clips.checkAgain')}
                      </button>
                    </>
                  )}
                </>
              ) : null
            }
          />
          {gen.error && (
            <p className="form-error" role="alert">
              {gen.error}
            </p>
          )}
        </div>
        <div className="ss-results">
          {scene.candidates.length === 0 ? (
            <div className="ss-preview">
              <Icon name="film" size={26} />
              <b>{running ? t('ss.clip.running') : t('ss.clip.none')}</b>
              <small>{t('ss.clip.noneHint')}</small>
            </div>
          ) : (
            <>
              <div className="ss-resultshead">
                <b>
                  {t('ss.clip.results')} <span className="muted">({scene.candidates.length})</span>
                </b>
                <span className="muted">{t('ss.key.pickOne')}</span>
              </div>
              <ul
                className="ss-clips"
                aria-label={t('clips.candidates', { number: scene.sceneNumber })}
              >
                {scene.candidates.map((asset, i) => {
                  const label = t('clips.candidate', { number: scene.sceneNumber, index: i + 1 });
                  const isClip = scene.clip?.id === asset.id;
                  const on = selected?.id === asset.id;
                  return (
                    <li
                      key={asset.id}
                      aria-label={label}
                      className={`ss-variant${on ? ' on' : ''}${asset.approvalStatus === 'rejected' ? ' rejected' : ''}`}
                    >
                      {isClip && (
                        <span className="ss-check" aria-hidden="true">
                          <Icon name="check" size={11} />
                        </span>
                      )}
                      {/* Range-streamed through the same-origin API (M5a). */}
                      <video
                        src={assetContentUrl(asset.id)}
                        controls
                        preload="metadata"
                        playsInline
                        aria-label={t('clips.play', { label })}
                      />
                      <Pickable
                        canEdit={canEdit}
                        on={on}
                        className="ss-pick"
                        onPick={() => {
                          pick(asset.id);
                        }}
                      >
                        <b>{t('clips.clipN', { index: i + 1 })}</b>
                        <small>
                          {asset.durationMs ? formatSeconds(asset.durationMs) : ''}
                          {' · '}
                          {isClip
                            ? t('ss.approvedChosen')
                            : asset.approvalStatus === 'rejected'
                              ? t('ss.rejected')
                              : on && canEdit
                                ? t('ss.selected')
                                : canEdit
                                  ? t('ss.clickToPick')
                                  : ''}
                        </small>
                      </Pickable>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
        {locked && (
          <div className="ss-lock">
            <div className="ss-lockcard">
              <span className="ss-lockicon" aria-hidden="true">
                <Icon name="lock" size={16} />
              </span>
              <b>{t('ss.clip.locked')}</b>
              <p>{t('ss.clip.lockedHint')}</p>
            </div>
          </div>
        )}
      </div>
      <ChoiceFoot
        canEdit={canEdit && !locked}
        busy={gen.busy}
        selected={locked ? null : selected}
        chosen={scene.clip}
        chosenText={t('ss.clip.chosen')}
        noneText={locked ? t('ss.clip.lockedFoot') : t('ss.clip.noneSelected')}
        approveLabel={t('ss.clip.approve')}
        onApprove={() => void approve()}
        onReject={() =>
          void gen.act(`/assets/${selected?.id ?? ''}/reject`).then((ok) => {
            if (ok) gen.refresh();
          })
        }
      />
      {gen.pending && (
        <CostConfirmDialog
          open
          title={t('clips.confirmTitle', { count: 1 })}
          description={`${gen.pending.plan.modelKey} · ${resolution}`}
          lines={gen.pending.plan.scenes
            .filter((s) => s.action === 'generate')
            .map((s) => ({
              label: t('clips.scene', { number: s.sceneNumber }),
              usd: s.estimatedUsd,
            }))}
          totalUsd={gen.pending.plan.totalEstimatedUsd}
          unknown={gen.pending.plan.unknownCost}
          thresholdUsd={props.thresholdUsd}
          reasons={gen.pending.reasons}
          action={t('clips.confirmAction')}
          busy={gen.busy}
          onCancel={gen.cancel}
          onConfirm={() => void gen.confirm()}
        />
      )}
    </section>
  );
}

// --- ③ Voice-over ------------------------------------------------------------------------------

function VoiceBlock(props: {
  readonly contentId: string;
  readonly base: string;
  readonly voiceProfileId: string | null;
  readonly scene: StoryboardVoiceoversDto['scenes'][number];
  readonly cell: Cell;
  readonly profiles: readonly VoiceProfileDto[];
  readonly canEdit: boolean;
  readonly thresholdUsd: string;
}) {
  const t = useT();
  const { scene, canEdit } = props;
  const profile = props.profiles.find((p) => p.id === props.voiceProfileId);
  const needed = scene.text !== '';
  const gen = useSceneGeneration<VoiceoverEstimateDto>({
    base: props.base,
    sceneId: scene.sceneId,
    regenerate: scene.voiceover !== null || scene.candidates.length > 0,
    settings: {},
    enabled: canEdit && needed && profile !== undefined && scene.activeJob === null,
    shape: `${props.voiceProfileId ?? ''}:${scene.voiceover?.id ?? ''}:${scene.activeJob?.id ?? ''}:${String(scene.candidates.length)}`,
    thresholdUsd: props.thresholdUsd,
    queuedText: (n) => t('vo.queued', { count: n }),
    nothingText: t('vo.nothing'),
  });
  const { selected, pick } = useChoice(scene.voiceover, scene.candidates);
  const running = scene.activeJob !== null;

  async function approve() {
    if (!selected) return;
    if (selected.approvalStatus !== 'approved') {
      if (!(await gen.act(`/assets/${selected.id}/approve`))) return;
    }
    if (await gen.act(`/scenes/${scene.sceneId}/voiceover`, 'PUT', { assetId: selected.id })) {
      gen.refresh();
    }
  }

  return (
    <section
      className="ss-block voice"
      aria-label={t('vo.sceneTitle', { number: scene.sceneNumber })}
    >
      <BlockHead step="3" title={t('ss.vo.title')} sub={t('ss.vo.sub')} cell={props.cell} />
      <div className="ss-body">
        <div className="ss-form">
          <div className="ss-fieldlabel">
            {t('ss.vo.text')} <span>{t('ss.fromStoryboard')}</span>
          </div>
          <p className="ss-prompt">{needed ? scene.text : t('vo.sceneNoText')}</p>
          {canEdit && needed && (
            <>
              <div className="ss-fields two">
                <label className="field">
                  {t('vo.profile')}
                  <select
                    value={props.voiceProfileId ?? ''}
                    disabled={gen.busy}
                    onChange={(e) =>
                      void gen
                        .act('/content/' + props.contentId, 'PATCH', {
                          voiceProfileId: e.target.value || null,
                        })
                        .then((ok) => {
                          if (ok) gen.refresh();
                        })
                    }
                  >
                    <option value="">{t('vo.noProfile')}</option>
                    {props.profiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} · {p.voice} · {p.language}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  {t('ss.duration')}
                  <input value={t('ss.seconds', { count: scene.durationSeconds })} readOnly />
                </label>
              </div>
              {props.profiles.length === 0 && (
                <p className="muted small-text">
                  {t('vo.noProfiles')} <Link href="/settings/voices">{t('vo.settings')}</Link>.
                </p>
              )}
              {profile && (
                <p className="ss-costhint">
                  {costLine(t, gen.estimate, gen.planned.length, t('ss.vo.unit'))}
                </p>
              )}
              <div className="ss-generate">
                <button
                  type="button"
                  className="btn primary"
                  disabled={gen.busy || running || !profile}
                  onClick={() => void gen.start()}
                >
                  <Icon name="mic" />{' '}
                  {running
                    ? t('ss.generating')
                    : scene.candidates.length > 0
                      ? t('ss.vo.again')
                      : t('ss.vo.generate')}
                </button>
                <CancelActiveRuns jobs={[scene.activeJob]} />
              </div>
            </>
          )}
          <JobStatus job={scene.activeJob ?? scene.lastJob} canEdit={canEdit} />
          {gen.error && (
            <p className="form-error" role="alert">
              {gen.error}
            </p>
          )}
        </div>
        <div className="ss-results">
          {scene.candidates.length === 0 ? (
            <div className="ss-empty">
              {!needed ? t('ss.vo.notNeeded') : running ? t('ss.vo.running') : t('ss.vo.none')}
            </div>
          ) : (
            <ul
              className="ss-audios"
              aria-label={t('vo.candidates', { number: scene.sceneNumber })}
            >
              {scene.candidates.map((asset, i) => {
                const label = t('vo.candidate', { number: scene.sceneNumber, index: i + 1 });
                const isChosen = scene.voiceover?.id === asset.id;
                const on = selected?.id === asset.id;
                const tooLong =
                  asset.durationMs !== null && asset.durationMs > scene.durationSeconds * 1000;
                return (
                  <li
                    key={asset.id}
                    aria-label={label}
                    className={`ss-audio${on ? ' on' : ''}${asset.approvalStatus === 'rejected' ? ' rejected' : ''}`}
                  >
                    <audio
                      src={assetContentUrl(asset.id)}
                      controls
                      preload="metadata"
                      aria-label={t('clips.play', { label })}
                    />
                    <Pickable
                      canEdit={canEdit}
                      on={on}
                      className="ss-pick"
                      onPick={() => {
                        pick(asset.id);
                      }}
                    >
                      <b>
                        {asset.sourceType === 'upload'
                          ? (asset.originalFilename ?? t('vo.imported'))
                          : t('vo.generated')}
                      </b>
                      <small className={tooLong ? 'warn' : undefined}>
                        {asset.durationMs !== null ? formatSeconds(asset.durationMs) : ''}
                        {tooLong ? ` ${t('vo.longer')}` : ''}
                        {' · '}
                        {isChosen
                          ? t('ss.approvedChosen')
                          : asset.approvalStatus === 'rejected'
                            ? t('ss.rejected')
                            : on && canEdit
                              ? t('ss.selected')
                              : canEdit
                                ? t('ss.clickToPick')
                                : ''}
                      </small>
                    </Pickable>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
      <ChoiceFoot
        canEdit={canEdit}
        busy={gen.busy}
        selected={selected}
        chosen={scene.voiceover}
        chosenText={t('ss.vo.chosen')}
        noneText={needed ? t('ss.vo.noneSelected') : t('ss.vo.notNeeded')}
        approveLabel={t('ss.vo.approve')}
        onApprove={() => void approve()}
        onReject={() =>
          void gen.act(`/assets/${selected?.id ?? ''}/reject`).then((ok) => {
            if (ok) gen.refresh();
          })
        }
      />
      {gen.pending && (
        <CostConfirmDialog
          open
          title={t('vo.confirmTitle', { count: 1 })}
          description={gen.pending.plan.modelKey}
          lines={gen.pending.plan.scenes
            .filter((s) => s.action === 'generate')
            .map((s) => ({
              label: t('clips.scene', { number: s.sceneNumber }),
              usd: s.estimatedUsd,
            }))}
          totalUsd={gen.pending.plan.totalEstimatedUsd}
          unknown={gen.pending.plan.unknownCost}
          thresholdUsd={props.thresholdUsd}
          reasons={gen.pending.reasons}
          action={t('clips.confirmAction')}
          busy={gen.busy}
          onCancel={gen.cancel}
          onConfirm={() => void gen.confirm()}
        />
      )}
    </section>
  );
}

// --- Activity ----------------------------------------------------------------------------------

function SceneActivity(props: { readonly cells: readonly Cell[]; readonly voiceEnabled: boolean }) {
  const t = useT();
  const locale = useLocale();
  const events = props.cells
    .filter((c) => c.job && (props.voiceEnabled || c.stage !== 'voiceover'))
    .map((c) => ({ stage: c.stage, job: c.job as GenerationJobDto }))
    .sort((a, b) => when(b.job).localeCompare(when(a.job)));
  if (events.length === 0) return <p className="ss-none muted">{t('ss.noActivity')}</p>;
  return (
    <ul className="ss-events">
      {events.map((e) => (
        <li key={e.job.id}>
          <i aria-hidden="true" className={e.job.status === 'failed' ? 'bad' : undefined} />
          <span>
            <b>{t(STAGE_SHORT[e.stage])}:</b> {t(`state.${e.job.status}`)}
            {e.job.errorCode ? ` — ${jobErrorText(e.job.errorCode, locale)}` : ''}
            <br />
            <RelativeTime iso={when(e.job)} />
          </span>
        </li>
      ))}
    </ul>
  );
}

const when = (job: GenerationJobDto) => job.completedAt ?? job.startedAt ?? job.queuedAt;
