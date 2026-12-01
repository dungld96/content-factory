import { expect, test, type Locator, type Page } from '@playwright/test';

// The script → storyboard pipeline end to end: web → API → BullMQ → worker → fixture LLM
// (no network, no cost) → PostgreSQL → web. Runs against the seeded demo workspace.
const EDITOR = 'editor@demo.acf.test';
const VIEWER = 'viewer@demo.acf.test';
const passwordOf = (who: 'EDITOR' | 'VIEWER') => process.env[`E2E_PASSWORD_${who}`] ?? '';
const GENERATION_TIMEOUT = 30_000;

async function openDemoContent(page: Page, email: string, password: string) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/:\d+\/$/);
  await page.goto('/projects');
  await page.getByRole('link', { name: 'Demo Studio' }).click();
  await page
    .getByRole('table', { name: 'Content items' })
    .getByRole('link', { name: '5 useful desk gadgets' })
    .click();
  await expect(
    page.getByRole('heading', { level: 1, name: '5 useful desk gadgets' }),
  ).toBeVisible();
}

/**
 * Opens a stage of the content workspace's stage rail (brief & script, storyboard, scenes, render
 * & export; redesign R3). Keyframes, clips and voice-over are stages inside Scenes (UX review U1).
 */
async function openTab(page: Page, name: RegExp) {
  await page.getByRole('tab', { name }).click();
  await expect(page.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true');
}

test.describe.configure({ mode: 'serial' });

test('editor: brief → script → edit → approve → storyboard → scene edit → approve', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await openDemoContent(page, EDITOR, passwordOf('EDITOR'));
  // The brief and its check are the first stage of the rail.
  await openTab(page, /^Brief/);
  await expect(page.getByText('Brief ready')).toBeVisible();
  await openTab(page, /^Script/);

  // Gate 0: generate the script (async job processed by the worker).
  await page.getByRole('button', { name: 'Generate script' }).click();
  await page
    .getByRole('dialog', { name: 'Generate script' })
    .getByRole('button', { name: 'Generate script' })
    .click();
  const v1 = page.getByRole('article', { name: 'Script version 1' });
  await expect(v1).toBeVisible({ timeout: GENERATION_TIMEOUT });
  await expect(v1).toContainText('Pending review');
  await expect(page.getByLabel('Content status')).toHaveText('Script review');

  // An edit never changes v1: it creates v2.
  await page.getByRole('button', { name: 'Edit script' }).click();
  const form = page.getByRole('form', { name: 'Edit script' });
  await form.getByLabel('Hook').fill('Five desk upgrades you will use every single day');
  await form.getByRole('button', { name: 'Save as new version' }).click();
  const v2 = page.getByRole('article', { name: 'Script version 2' });
  await expect(v2).toContainText('Five desk upgrades you will use every single day');
  await expect(v2).toContainText('Edited');

  // Gate 1: approve the script.
  await v2.getByRole('button', { name: 'Approve script' }).click();
  await expect(v2).toContainText('Approved');
  await expect(v2).toContainText('In use');
  await expect(page.getByLabel('Content status')).toHaveText('Script review');

  // Storyboard from the approved script.
  await openTab(page, /^Storyboard/);
  await page.getByRole('button', { name: 'Generate storyboard' }).click();
  await page
    .getByRole('dialog', { name: 'Generate storyboard' })
    .getByRole('button', { name: 'Generate storyboard' })
    .click();
  const s1 = page.getByRole('article', { name: 'Storyboard version 1' });
  await expect(s1).toBeVisible({ timeout: GENERATION_TIMEOUT });
  await expect(s1.getByRole('list', { name: 'Scenes' }).getByRole('listitem')).not.toHaveCount(0);
  await expect(page.getByLabel('Content status')).toHaveText('Storyboard review');

  // A scene edit creates storyboard v2.
  await s1.getByRole('button', { name: 'Edit scene 1' }).click();
  const sceneForm = page.getByRole('form', { name: 'Edit scene 1' });
  await sceneForm.getByLabel('Image prompt').fill('Close-up of a walnut monitor stand, soft light');
  await sceneForm.getByRole('button', { name: 'Save as new version' }).click();
  const s2 = page.getByRole('article', { name: 'Storyboard version 2' });
  await expect(s2).toContainText('Close-up of a walnut monitor stand, soft light');

  // Gate 2: approve the storyboard.
  await s2.getByRole('button', { name: 'Approve storyboard' }).click();
  await expect(s2).toContainText('Approved');
  await expect(page.getByLabel('Content status')).toHaveText('Storyboard review');

  // A reload shows the persisted state (the tab is kept in the URL hash).
  await page.reload();
  await openTab(page, /^Storyboard/);
  await expect(page.getByRole('article', { name: 'Storyboard version 2' })).toContainText('In use');
});

/** Scene Studio: open scene `n` from the scene list (the URL keeps it across reloads). */
async function openScene(page: Page, n: number) {
  await page
    .getByRole('region', { name: 'Scene list' })
    .getByRole('button', { name: new RegExp(`^Scene ${String(n)}:`) })
    .click();
  await expect(page).toHaveURL(new RegExp(`#scenes\\?scene=${String(n)}$`));
}

/** Reloads until `locator` shows (the worker finished), keeping the open scene. */
async function waitAfterReload(page: Page, locator: Locator) {
  await expect
    .poll(
      async () => {
        await page.reload();
        await expect(page.getByLabel('Scene Studio')).toBeVisible();
        return locator.count();
      },
      { timeout: GENERATION_TIMEOUT, intervals: [1_000] },
    )
    .toBeGreaterThan(0);
}

test('editor: scene images → pick → approve keyframes (gate 3)', async ({ page }) => {
  test.setTimeout(180_000);
  await openDemoContent(page, EDITOR, passwordOf('EDITOR'));
  // With an approved storyboard the workspace opens on Scene Studio.
  await expect(page.getByRole('tab', { name: /^Scenes/ })).toHaveAttribute('aria-selected', 'true');
  const list = page.getByRole('region', { name: 'Scene list' });
  await expect(list).toBeVisible();
  const sceneCount = await list.getByRole('button').count();
  expect(sceneCount).toBeGreaterThan(0);

  for (let n = 1; n <= sceneCount; n++) {
    await openScene(page, n);
    const block = page.getByRole('region', { name: `Scene ${String(n)} images` });
    // The clip step waits for the keyframe.
    await expect(page.getByRole('region', { name: `Scene ${String(n)} clips` })).toContainText(
      'The clip step is locked',
    );
    // The seeded mock image model is free ($0, never "?"): within the cost threshold, one click.
    await expect(block).toContainText('Estimated cost: ~$0');
    await block.getByRole('button', { name: 'Generate keyframe' }).click();
    await expect(page.getByText('1 image job(s) queued.')).toBeVisible();
    const candidate = block.getByRole('listitem', { name: `Scene ${String(n)} candidate 1` });
    await waitAfterReload(page, candidate);
    // The image is streamed through the API from object storage and decodes in the browser.
    const img = candidate.getByRole('img', { name: `Scene ${String(n)} candidate 1` });
    await expect
      .poll(() => img.evaluate((el) => (el as HTMLImageElement).naturalWidth))
      .toBeGreaterThan(0);
    // The first candidate is selected: approve it as the keyframe in one step.
    await block.getByRole('button', { name: 'Approve keyframe' }).click();
    await expect(block).toContainText('Keyframe approved and in use.');
    await expect(page.getByRole('region', { name: `Scene ${String(n)} clips` })).toContainText(
      'Approved keyframe',
    );
  }
  await expect(page.getByLabel('Content status')).toHaveText('Asset review');
});

test('editor: voice profile → clips → voice-over (gate 4)', async ({ page }) => {
  test.setTimeout(240_000);
  await openDemoContent(page, EDITOR, passwordOf('EDITOR'));

  // A project voice profile (Settings → Voice profiles) with the seeded mock TTS model.
  await page.goto('/settings/voices');
  const form = page.getByRole('form', { name: 'New voice profile' });
  await form.getByLabel('Name').fill('Narrator');
  await form
    .getByLabel('Model')
    .selectOption({ label: 'Mock speech (FFmpeg tone) (mock/tone-tts)' });
  await form.getByLabel(/^Voice/).fill('mock-a');
  await form.getByRole('button', { name: 'Create voice profile' }).click();
  await expect(page.getByRole('list', { name: 'Voice profiles' })).toContainText('Narrator');

  await page.goBack();
  await page.reload();
  const list = page.getByRole('region', { name: 'Scene list' });
  await expect(list).toBeVisible();
  const sceneCount = await list.getByRole('button').count();
  expect(sceneCount).toBeGreaterThan(0);

  for (let n = 1; n <= sceneCount; n++) {
    await openScene(page, n);
    const clips = page.getByRole('region', { name: `Scene ${String(n)} clips` });
    // The approved keyframe is the clip input; any enabled video model, default the route.
    await expect(clips).toContainText('Approved keyframe');
    const modelSelect = clips.getByLabel('Model');
    await expect(modelSelect).toHaveValue('');
    await expect(modelSelect).toContainText('Mock video clips');
    await expect(clips).toContainText('Estimated cost: ~$0');
    await expect(clips).toContainText('keeps prompts and keyframes');
    await clips.getByRole('button', { name: 'Generate clip' }).click();
    await expect(page.getByText('1 clip job(s) queued.')).toBeVisible();
    const candidate = clips.getByRole('listitem', { name: `Scene ${String(n)} clip 1` });
    // The worker submits, polls the mock provider, renders and validates a real MP4 (FFmpeg).
    await waitAfterReload(page, candidate);
    // Range-streamed through the API. Playwright's Chromium has no H.264 decoder, so the
    // stream is checked over HTTP instead of decoding it.
    const src = await candidate.locator('video').getAttribute('src');
    expect(src).toBeTruthy();
    const ranged = await page.request.get(src ?? '', { headers: { range: 'bytes=0-15' } });
    expect(ranged.status()).toBe(206);
    expect(ranged.headers()['content-type']).toBe('video/mp4');
    expect((await ranged.body()).subarray(4, 8).toString('latin1')).toBe('ftyp');
    await clips.getByRole('button', { name: 'Approve clip' }).click();
    await expect(clips).toContainText('Clip approved and in use.');

    // Voice-over with the new profile, synthesized by the mock TTS (FFmpeg tone).
    const voice = page.getByRole('region', { name: `Scene ${String(n)} voice-over` });
    const profile = voice.getByLabel('Voice profile');
    if ((await profile.inputValue()) === '') {
      await profile.selectOption({ label: 'Narrator · mock-a · vi' });
      await expect(profile).not.toHaveValue('');
    }
    await expect(voice).toContainText('Estimated cost: ~$0');
    await voice.getByRole('button', { name: 'Generate voice-over' }).click();
    await expect(page.getByText('1 voice-over job(s) queued.')).toBeVisible();
    const audioList = voice.getByRole('list', { name: `Scene ${String(n)} voice-over candidates` });
    await waitAfterReload(page, audioList);
    const audio = audioList.getByRole('listitem').first().locator('audio');
    await expect
      .poll(() => audio.evaluate((el) => (el as HTMLAudioElement).duration), { timeout: 15_000 })
      .toBeGreaterThan(0);
    await voice.getByRole('button', { name: 'Approve voice-over' }).click();
    await expect(voice).toContainText('Voice-over approved and in use.');
  }
  await expect(list).toContainText(`${String(sceneCount)}/${String(sceneCount)} done`);
});

test('editor: render → QC → approve (gate 5) → export the package', async ({ page }) => {
  test.setTimeout(240_000);
  await openDemoContent(page, EDITOR, passwordOf('EDITOR'));
  // Every scene has a clip and a voice-over: the workspace opens on the render tab.
  await expect(page.getByRole('tab', { name: /^Render/ })).toHaveAttribute('aria-selected', 'true');
  const panel = page.getByLabel('Render controls');
  await expect(panel.getByLabel('Render readiness')).toContainText('Ready:');
  await expect(panel).toContainText('upscaled from'); // mock clips are below 1080×1920
  await panel.getByRole('button', { name: 'Render video' }).click();
  await expect(page.getByText('Render queued.')).toBeVisible();

  // The worker renders with FFmpeg (mixed scenes, narration, captions, loudness) and runs QC.
  const card = page.getByRole('article', { name: 'Render 1' });
  await expect
    .poll(
      async () => {
        await page.reload();
        await expect(page.getByLabel('Render controls')).toBeVisible();
        return (await card.count()) > 0 ? card.innerText() : '';
      },
      { timeout: 180_000, intervals: [2_000] },
    )
    .toContain('Review required');
  await expect(card).toContainText('Passed');
  await expect(card).toContainText('1080×1920');
  await expect(card.getByLabel('Cost summary')).toContainText('rendering $0');

  // The video streams through the API with Range support (Chromium here has no H.264 decoder).
  const src = await card.locator('video').getAttribute('src');
  const head = await page.request.get(src ?? '', { headers: { range: 'bytes=0-15' } });
  expect(head.status()).toBe(206);
  expect(head.headers()['content-type']).toBe('video/mp4');

  await card.getByRole('button', { name: 'Approve render' }).click();
  await expect(card).toContainText('Current export');
  await expect(page.getByLabel('Content status')).toHaveText('Approved');
  await card.getByRole('button', { name: 'Export package' }).click();
  await expect(page.getByLabel('Content status')).toHaveText('Exported');

  const downloads = card.getByRole('table', { name: 'Package downloads' });
  for (const name of [
    'video.mp4',
    'captions.srt',
    'thumbnail.jpg',
    'manifest.json',
    'cost-report.json',
  ]) {
    await expect(downloads.getByRole('link', { name })).toBeVisible();
  }
  const srt = await page.request.get(
    (await downloads.getByRole('link', { name: 'captions.srt' }).getAttribute('href')) ?? '',
  );
  expect(await srt.text()).toMatch(/^1\n00:00:00,000 --> /);
  const manifest = (await (
    await page.request.get(
      (await downloads.getByRole('link', { name: 'manifest.json' }).getAttribute('href')) ?? '',
    )
  ).json()) as { outputs: { role: string }[]; review: { status: string } };
  expect(manifest.outputs.map((o) => o.role)).toEqual(['video', 'subtitles', 'thumbnail']);
  expect(manifest.review.status).toBe('approved');
});

test('viewer: sees the versions but no generate, edit or review controls', async ({ page }) => {
  await openDemoContent(page, VIEWER, passwordOf('VIEWER'));
  const noControls = async () => {
    await expect(page.getByRole('button', { name: /Generate/ })).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: /Edit|Approve|Reject|keyframe|Regenerate|Resync/ }),
    ).toHaveCount(0);
  };
  await openTab(page, /^Script/);
  await expect(page.getByRole('article', { name: 'Script version 2' })).toBeVisible();
  await noControls();
  await openTab(page, /^Storyboard/);
  await expect(page.getByRole('article', { name: 'Storyboard version 2' })).toBeVisible();
  await noControls();
  await openTab(page, /^Scenes/);
  await expect(page.getByRole('region', { name: 'Scene list' })).toBeVisible();
  await noControls();
  await openTab(page, /^Render/);
  await expect(page.getByRole('article', { name: 'Render 1' })).toContainText('Current export');
  await expect(page.getByRole('button', { name: /Render video|Export package/ })).toHaveCount(0);
  await noControls();
  await page.getByRole('button', { name: 'History' }).click();
  await expect(page.getByRole('list', { name: 'Version history' })).toContainText(
    'Script v2 approved',
  );
});
