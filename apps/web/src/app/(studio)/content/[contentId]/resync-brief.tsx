'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';

import { useT } from '@/components/i18n-provider';
import { toast } from '@/components/toast';
import { mutate } from '@/lib/api-client';

/** Copies the master's current brief into this variant (R0). */
export function ResyncBriefButton({ contentId }: { readonly contentId: string }) {
  const t = useT();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <button
        type="button"
        className="btn small"
        onClick={() =>
          void mutate('POST', `/content/${contentId}/brief/resync`).then((r) => {
            if (r.ok) {
              toast(t('img.resynced'));
              router.refresh();
            } else setError(r.message ?? t('form.requestFailed', { status: r.status }));
          })
        }
      >
        {t('img.resync')}
      </button>
      {error && (
        <span className="form-error" role="alert">
          {error}
        </span>
      )}
    </>
  );
}
