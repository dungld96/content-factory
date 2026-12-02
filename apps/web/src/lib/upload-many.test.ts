import { describe, expect, it } from 'vitest';

import { uploadMany } from './upload-many';

const file = (name: string) => new File(['x'], name);

describe('uploadMany', () => {
  it('runs at most `concurrency` at a time and keeps the input order', async () => {
    let running = 0;
    let peak = 0;
    const progress: number[] = [];
    const files = ['a', 'b', 'c', 'd', 'e'].map(file);
    const outcomes = await uploadMany(
      files,
      async (f) => {
        running += 1;
        peak = Math.max(peak, running);
        // Later files finish first: order must still follow the input.
        await new Promise((r) => setTimeout(r, 30 - f.name.charCodeAt(0) + 97));
        running -= 1;
        return f.name.toUpperCase();
      },
      { concurrency: 2, onProgress: (done) => progress.push(done) },
    );
    expect(peak).toBe(2);
    expect(outcomes.map((o) => [o.file.name, o.result])).toEqual([
      ['a', 'A'],
      ['b', 'B'],
      ['c', 'C'],
      ['d', 'D'],
      ['e', 'E'],
    ]);
    expect(progress).toEqual([1, 2, 3, 4, 5]);
  });

  it('handles no files', async () => {
    expect(await uploadMany([], () => Promise.resolve(1))).toEqual([]);
  });
});
