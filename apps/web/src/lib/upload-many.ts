/** Files sent at once: enough to hide per-request latency without flooding the API. */
export const UPLOAD_CONCURRENCY = 3;

export interface UploadOutcome<T> {
  readonly file: File;
  readonly result: T;
}

/**
 * Runs `send` for every file, at most `concurrency` at a time, and returns the outcomes in the
 * order of `files` (not of completion). `onProgress` gets the number finished so far.
 */
export async function uploadMany<T>(
  files: readonly File[],
  send: (file: File) => Promise<T>,
  options: {
    readonly concurrency?: number;
    readonly onProgress?: (done: number, total: number) => void;
  } = {},
): Promise<UploadOutcome<T>[]> {
  const limit = Math.max(1, options.concurrency ?? UPLOAD_CONCURRENCY);
  const outcomes = new Array<UploadOutcome<T>>(files.length);
  let next = 0;
  let done = 0;
  async function worker() {
    while (next < files.length) {
      const index = next++;
      const file = files[index];
      if (!file) continue;
      outcomes[index] = { file, result: await send(file) };
      done += 1;
      options.onProgress?.(done, files.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, files.length) }, worker));
  return outcomes;
}
