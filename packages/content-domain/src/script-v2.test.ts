import { describe, expect, it } from 'vitest';

import { renderPrompt, scriptContentSchema, scriptV1, scriptV2 } from './index.js';
import { sampleScript } from './testing/index.js';

const vars = {
  language: 'vi',
  targetDurationSeconds: 15,
  aspectRatio: '9:16',
  brief: {
    topic: 'Desk keyboard',
    audience: null,
    objective: null,
    tone: null,
    callToAction: null,
    notes: null,
    sourceUrls: [],
  },
  claimFlags: [],
  character: null,
  environment: null,
};

describe('script.v2 (P4d: voice-over off means no narration)', () => {
  it('asks for a script without narration when the item has no voice-over', () => {
    const silent = renderPrompt(scriptV2, { ...vars, voiceOver: false });
    expect(silent.templateId).toBe('script.v2');
    expect(silent.snapshot).toContain('NO voice-over');
    expect(silent.snapshot).toContain('Set voiceOver to an empty string');
  });

  it('is script.v1 word for word when the item has a voice-over', () => {
    const spoken = renderPrompt(scriptV2, { ...vars, voiceOver: true });
    expect(spoken.snapshot).toBe(renderPrompt(scriptV1, vars).snapshot);
    expect(spoken.snapshot).not.toContain('NO voice-over');
  });

  it('requires the voice-over switch', () => {
    expect(() => renderPrompt(scriptV2, vars)).toThrow(/voiceOver/);
  });

  it('accepts a script whose narration is empty', () => {
    expect(scriptContentSchema.safeParse({ ...sampleScript(), voiceOver: '' }).success).toBe(true);
  });
});
