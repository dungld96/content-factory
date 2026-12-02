import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { fitWithin, FrameTooLargeError, prepareInlineFrame } from './frame.js';
import { probeFile, runTool } from './probe.js';

describe('fitWithin', () => {
  it('scales down into the box, keeping the ratio and even sizes', () => {
    expect(fitWithin(1152, 2048, 720, 1280)).toEqual({ width: 720, height: 1280 });
    expect(fitWithin(1080, 1920, 480, 854)).toEqual({ width: 480, height: 852 });
  });

  it('never enlarges a smaller frame', () => {
    expect(fitWithin(400, 711, 720, 1280)).toEqual({ width: 400, height: 711 });
  });
});

describe('prepareInlineFrame (FFmpeg)', () => {
  let dir: string;
  let keyframe: Uint8Array;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'acf-frame-test-'));
    // Noise compresses badly: the quality steps are exercised.
    const file = path.join(dir, 'key.png');
    await runTool(
      'ffmpeg',
      [
        '-v',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'nullsrc=s=1152x2048,geq=random(1)*255:128:128',
        '-frames:v',
        '1',
        '--',
        file,
      ],
      60_000,
    );
    keyframe = new Uint8Array(await readFile(file));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('returns a JPEG inside the box and under the byte cap', async () => {
    const maxBytes = 200 * 1024;
    const frame = await prepareInlineFrame({
      bytes: keyframe,
      mimeType: 'image/png',
      maxWidth: 720,
      maxHeight: 1280,
      maxBytes,
    });
    expect(frame).toMatchObject({ mimeType: 'image/jpeg', width: 720, height: 1280 });
    expect(frame.bytes.byteLength).toBeLessThanOrEqual(maxBytes);
    expect(frame.quality).toBeGreaterThan(2); // noise needed a lower quality step
    const out = path.join(dir, 'out.jpg');
    await writeFile(out, frame.bytes);
    const probe = await probeFile(out);
    expect(probe.streams[0]).toMatchObject({ codec: 'mjpeg', width: 720, height: 1280 });
  });

  it('fails before any call when the frame cannot fit', async () => {
    await expect(
      prepareInlineFrame({
        bytes: keyframe,
        mimeType: 'image/png',
        maxWidth: 720,
        maxHeight: 1280,
        maxBytes: 1024,
      }),
    ).rejects.toBeInstanceOf(FrameTooLargeError);
  });
});
