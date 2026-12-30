import { expect, test, type Page } from '@playwright/test';
import type { ClipId, MediaId, TrackId } from '../../src/core/video/timeline';

test.use({ viewport: { width: 1280, height: 800 } });

async function openProject(page: Page, withTimeline = false) {
  await page.goto('/');
  return page.evaluate(async (withTimeline) => {
    const { getAppStore } = (await import(
      '/src/state/store.ts' as string
    )) as typeof import('../../src/state/store');
    const { newDocument } = (await import(
      '/src/state/actions/documents.ts' as string
    )) as typeof import('../../src/state/actions/documents');
    const store = getAppStore();
    const id = newDocument({ name: 'Project', width: 16, height: 16, background: 'white' }, store);

    if (withTimeline) {
      const entry = store.getState().documents[id]!;
      const sourceId = 'still-1' as MediaId;
      const timeline: NonNullable<typeof entry.doc.timeline> = {
        frameTimeBase: { numerator: 1, denominator: 30 },
        sources: [{ id: sourceId, kind: 'still', path: 'photo.png' }],
        tracks: [
          {
            id: 'track-1' as TrackId,
            kind: 'video',
            clips: [
              {
                id: 'clip-1' as ClipId,
                sourceId,
                kind: 'still',
                frames: { startFrame: 12, endFrame: 48 },
              },
            ],
          },
        ],
      };
      store.setState({ documents: { [id]: { ...entry, doc: { ...entry.doc, timeline } } } });
      const { renameLayer } = (await import(
        '/src/state/actions/layers.ts' as string
      )) as typeof import('../../src/state/actions/layers');
      renameLayer(entry.doc.activeLayerId!, 'Photo layer', store);
    }

    return id;
  }, withTimeline);
}

function snapshot(page: Page) {
  return page.evaluate(async () => {
    const { getAppStore } = (await import(
      '/src/state/store.ts' as string
    )) as typeof import('../../src/state/store');
    const state = getAppStore().getState();
    const { doc, dirty, history } = state.documents[state.activeDocumentId!]!;
    return {
      doc,
      dirty,
      order: state.documentOrder,
      activeId: state.activeDocumentId,
      undoCount: history.undoCount,
      redoCount: history.redoCount,
      undoLabel: history.undoLabel,
    };
  });
}

async function openWorkspaceMenu(page: Page) {
  await page.keyboard.press('F10');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('menuitem', { name: 'View', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Theme', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: 'Workspace', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowRight');
}

test('workspace buttons and View commands share the clean project tab', async ({ page }) => {
  const id = await openProject(page);
  const workspace = page.getByRole('group', { name: 'Workspace' });
  const photo = workspace.getByRole('button', { name: 'Photo' });
  const video = workspace.getByRole('button', { name: 'Video' });
  const tab = page.getByRole('tab', { name: 'Project', exact: true });
  const before = await snapshot(page);
  expect(before).toMatchObject({
    dirty: false,
    order: [id],
    activeId: id,
    undoCount: 0,
    redoCount: 0,
  });
  expect(before.doc).not.toHaveProperty('timeline');

  await expect(photo).toHaveAttribute('aria-pressed', 'true');
  await video.focus();
  await page.keyboard.press('Space');
  await expect(video).toBeFocused();
  await expect(video).toHaveAttribute('aria-pressed', 'true');
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab')).toHaveCount(1);
  for (const name of ['Media', 'Preview', 'Timeline', 'Properties']) {
    await expect(page.getByRole('region', { name, exact: true })).toBeVisible();
  }
  await expect(page.getByRole('region', { name: 'Timeline' })).toContainText('No timeline');
  await expect(page.getByRole('region', { name: 'Canvas', exact: true })).toBeHidden();
  expect(await snapshot(page)).toEqual(before);

  await openWorkspaceMenu(page);
  await expect(page.getByRole('menuitemcheckbox', { name: 'Video' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await page.getByRole('menuitemcheckbox', { name: 'Photo' }).press('Enter');
  await expect(photo).toHaveAttribute('aria-pressed', 'true');
  await expect(video).toBeFocused();
  await expect(page.getByRole('region', { name: 'Canvas', exact: true })).toBeVisible();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  expect(await snapshot(page)).toEqual(before);
});

test('workspace changes preserve a dirty project, timeline, and shared undo and redo', async ({
  page,
}) => {
  const id = await openProject(page, true);
  const brush = page.getByRole('button', { name: 'Brush', exact: true });
  await brush.click();
  await expect(brush).toHaveAttribute('aria-pressed', 'true');
  const before = await snapshot(page);
  expect(before).toMatchObject({
    activeId: id,
    order: [id],
    dirty: true,
    undoCount: 1,
    redoCount: 0,
    undoLabel: 'Rename Layer',
  });
  expect(before.doc.layers[0]?.name).toBe('Photo layer');
  expect(before.doc.timeline?.frameTimeBase).toEqual({ numerator: 1, denominator: 30 });

  const workspace = page.getByRole('group', { name: 'Workspace' });
  await page.locator('[data-slot="canvas-surface"]').focus();
  await openWorkspaceMenu(page);
  await expect(page.getByRole('menuitemcheckbox', { name: 'Photo' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitemcheckbox', { name: 'Video' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(workspace.getByRole('button', { name: 'Video' })).toBeFocused();
  await expect(page.getByRole('tab', { name: 'Project*', exact: true })).toBeVisible();
  expect(await snapshot(page)).toEqual(before);

  await page.keyboard.press('Control+z');
  const undone = await snapshot(page);
  expect(undone.doc.layers[0]?.name).toBe('Background');
  expect(undone.doc.timeline).toEqual(before.doc.timeline);
  expect(undone).toMatchObject({ undoCount: 0, redoCount: 1 });

  await workspace.getByRole('button', { name: 'Photo' }).click();
  await expect(brush).toHaveAttribute('aria-pressed', 'true');
  expect(await snapshot(page)).toEqual(undone);
  await page.keyboard.press('Control+Shift+z');
  expect(await snapshot(page)).toEqual(before);
});
