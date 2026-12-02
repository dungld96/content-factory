import { readFile } from 'node:fs/promises';
import path from 'node:path';

import {
  DEFAULT_MEDIA_TOOLS,
  MediaToolError,
  probeFile,
  runTool,
  withTempFile,
  type MediaTools,
} from './probe.js';

/**
 * Keyframe preparation for gateways that take the first frame inline under a byte cap (P7c
 * decision C2; Vercel's video start request is capped at 300 KiB). The approved keyframe is
 * scaled down to the clip's output box (never up), encoded as JPEG, and the quality is lowered in
 * steps until the file fits. The source asset is never changed: the result is a transport copy.
 */

/** FFmpeg `-q:v` steps for MJPEG, best first (2 = near lossless, 24 = visibly compressed). */
export const INLINE_FRAME_QUALITY_STEPS = [2, 4, 6, 9, 13, 18, 24] as const;

export interface PreparedFrame {
  readonly bytes: Uint8Array;
  readonly mimeType: 'image/jpeg';
  readonly width: number;
  readonly height: number;
  /** The `-q:v` step that fitted. */
  readonly quality: number;
}

/** The frame cannot fit `maxBytes` even at the lowest quality step. */
export class FrameTooLargeError extends Error {
  override readonly name = 'FrameTooLargeError';
}

/** The box `width`×`height` scaled to fit inside `maxWidth`×`maxHeight`, never enlarged. */
export function fitWithin(
  width: number,
  height: number,
  maxWidth: number,
  maxHeight: number,
): { width: number; height: number } {
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  // Even sizes: some decoders and models reject odd dimensions.
  const even = (n: number) => Math.max(2, Math.floor((n * scale) / 2) * 2);
  return scale === 1 ? { width, height } : { width: even(width), height: even(height) };
}

const EXTENSION: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

/**
 * @throws {FrameTooLargeError} when no quality step fits.
 * @throws {MediaToolsMissingError | MediaToolError} when FFmpeg/FFprobe fail.
 */
export async function prepareInlineFrame(options: {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly maxBytes: number;
  readonly tools?: MediaTools;
}): Promise<PreparedFrame> {
  const tools = options.tools ?? DEFAULT_MEDIA_TOOLS;
  const extension = EXTENSION[options.mimeType];
  if (!extension) throw new MediaToolError(`unsupported keyframe type ${options.mimeType}`);
  return withTempFile(options.bytes, extension, async (input) => {
    const probe = await probeFile(input, tools);
    const image = probe.streams.find((s) => s.type === 'video' && s.width && s.height);
    if (!image?.width || !image.height) throw new MediaToolError('keyframe has no image stream');
    const size = fitWithin(image.width, image.height, options.maxWidth, options.maxHeight);
    const output = path.join(path.dirname(input), 'frame.jpg');
    for (const quality of INLINE_FRAME_QUALITY_STEPS) {
      await runTool(
        tools.ffmpegPath,
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-i',
          input,
          '-vf',
          `scale=${String(size.width)}:${String(size.height)}:flags=lanczos`,
          '-frames:v',
          '1',
          '-q:v',
          String(quality),
          '--',
          output,
        ],
        tools.timeoutMs,
      );
      const bytes = new Uint8Array(await readFile(output));
      if (bytes.byteLength <= options.maxBytes) {
        return { bytes, mimeType: 'image/jpeg', ...size, quality };
      }
    }
    throw new FrameTooLargeError(
      `the keyframe does not fit ${String(options.maxBytes)} bytes at ${String(size.width)}x${String(size.height)}`,
    );
  });
}
