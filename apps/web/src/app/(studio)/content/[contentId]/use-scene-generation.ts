'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';

import { useT } from '@/components/i18n-provider';
import { toast } from '@/components/toast';
import { errorText, mutate, type MutationResult } from '@/lib/api-client';
import { confirmReasons, type ConfirmReason } from '@/lib/cost-confirm';

/** The fields every stage estimate shares (images, clips, voice-overs). */
export interface StagePlan {
  readonly modelKey: string;
  readonly totalEstimatedUsd: string | null;
  readonly unknownCost: boolean;
  readonly requestBudgetUsd?: string | null;
  readonly scenes: readonly {
    readonly sceneId: string;
    readonly sceneNumber: number;
    readonly action: string;
    readonly estimatedUsd: string | null;
  }[];
}

interface GenerateResponse<P> {
  readonly jobs: readonly unknown[];
  readonly estimate: P;
}

/**
 * Generation for one scene of one stage (Scene Studio): the live price of the next run, then a
 * click generates at once within the cost threshold, or asks first above it or with an unknown
 * price (R-D4). `confirmEstimate` sends the total the user saw (clips, decision V10).
 */
export function useSceneGeneration<P extends StagePlan>(options: {
  /** `/storyboards/{id}/images` etc.; `/estimate` and `/generate` are appended. */
  readonly base: string;
  readonly sceneId: string;
  /** Generate again although results exist (an explicit per-scene action). */
  readonly regenerate: boolean;
  /** Stage settings: `count`, `modelKey`, `resolution`. */
  readonly settings: Readonly<Record<string, unknown>>;
  readonly enabled: boolean;
  /** Changes when the scene's results or jobs change (re-estimates). */
  readonly shape: string;
  readonly thresholdUsd: string;
  readonly confirmEstimate?: boolean;
  readonly queuedText: (count: number) => string;
  readonly nothingText: string;
  readonly overBudgetText?: string;
}) {
  const t = useT();
  const router = useRouter();
  const [estimate, setEstimate] = useState<P | null>(null);
  const [pending, setPending] = useState<{ plan: P; reasons: ConfirmReason[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The last failed estimate or generate request (code and `current` for tailored errors). */
  const [failure, setFailure] = useState<MutationResult<unknown> | null>(null);
  const { base, sceneId, regenerate, settings, enabled, shape } = options;
  const settingsKey = JSON.stringify(settings);

  const body = useCallback(
    () => ({
      ...(JSON.parse(settingsKey) as Record<string, unknown>),
      sceneIds: [sceneId],
      ...(regenerate ? { regenerate: true } : {}),
    }),
    [settingsKey, sceneId, regenerate],
  );

  const estimateNow = useCallback(async (): Promise<MutationResult<P>> => {
    return mutate<P>('POST', `${base}/estimate`, body());
  }, [base, body]);

  // Callers remount per scene (`key`), so errors and pending confirmations never carry over.
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void estimateNow().then((r) => {
      if (!live) return;
      setEstimate(r.ok ? r.data : null);
      setFailure(r.ok ? null : r);
    });
    return () => {
      live = false;
    };
  }, [enabled, estimateNow, shape]);

  const planned = (plan: P | null) => plan?.scenes.filter((s) => s.action === 'generate') ?? [];

  async function generate(plan: P) {
    setPending(null);
    setBusy(true);
    setError(null);
    const r = await mutate<GenerateResponse<P>>('POST', `${base}/generate`, {
      ...body(),
      ...(plan.unknownCost ? { acceptUnknownCost: true } : {}),
      ...(options.confirmEstimate ? { confirmedEstimateUsd: plan.totalEstimatedUsd } : {}),
    });
    setBusy(false);
    if (!r.ok || !r.data) {
      setFailure(r);
      setError(errorText(r));
      return;
    }
    setFailure(null);
    setEstimate(r.data.estimate);
    toast(r.data.jobs.length > 0 ? options.queuedText(r.data.jobs.length) : options.nothingText);
    router.refresh();
  }

  async function start() {
    setBusy(true);
    setError(null);
    const r = await estimateNow();
    setBusy(false);
    const plan = r.ok ? r.data : null;
    if (!plan) {
      setFailure(r);
      setError(errorText(r));
      return;
    }
    setFailure(null);
    setEstimate(plan);
    if (planned(plan).length === 0) {
      toast(options.nothingText);
      return;
    }
    if (
      options.overBudgetText &&
      plan.totalEstimatedUsd !== null &&
      plan.requestBudgetUsd != null &&
      Number(plan.totalEstimatedUsd) > Number(plan.requestBudgetUsd)
    ) {
      setError(options.overBudgetText);
      return;
    }
    const reasons = confirmReasons({
      totalUsd: plan.totalEstimatedUsd,
      unknown: plan.unknownCost,
      thresholdUsd: options.thresholdUsd,
    });
    if (reasons.length === 0) await generate(plan);
    else setPending({ plan, reasons });
  }

  /** Review actions on a result (approve, reject, select), then refresh the page data. */
  async function act(path: string, method: 'POST' | 'PUT' | 'PATCH' = 'POST', payload?: unknown) {
    setBusy(true);
    setError(null);
    const r = await mutate(method, path, payload);
    setBusy(false);
    if (!r.ok) {
      setError(r.message ?? t('form.requestFailed', { status: r.status }));
      return false;
    }
    return true;
  }

  return {
    estimate: enabled ? estimate : null,
    planned: planned(enabled ? estimate : null),
    pending,
    busy,
    error,
    failure,
    start,
    confirm: () => (pending ? generate(pending.plan) : Promise.resolve()),
    cancel: () => {
      setPending(null);
    },
    act,
    refresh: () => {
      router.refresh();
    },
  };
}
