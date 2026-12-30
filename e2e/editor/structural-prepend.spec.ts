import { expect, test } from '@playwright/test';
import { createPage, createWorkspace, editor, outline, redo, undo } from './helpers';

test('undoing a prepended duplicate and the first edit restores an editable empty page', async ({
  page,
}) => {
  await createWorkspace(page);
  await createPage(page, 'Shared duplicate');
  await page.keyboard.type('existing');
  await expect.poll(() => outline(page)).toEqual(['paragraph:existing']);
  // Keep the first edit and subsequent structural transaction in separate undo steps.
  await page.waitForTimeout(650);
  await editor(page).evaluate((element) => {
    const instance = (
      element as HTMLElement & {
        editor: {
          view: {
            state: {
              tr: { split(pos: number): { insertText(text: string, pos: number): unknown } };
            };
            dispatch(tr: unknown): void;
          };
        };
      }
    ).editor;
    instance.view.dispatch(instance.view.state.tr.split(1).insertText('existing', 1));
  });
  await expect.poll(() => outline(page)).toEqual(['paragraph:existing', 'paragraph:existing']);
  await undo(page);
  await expect.poll(() => outline(page)).toEqual(['paragraph:existing']);
  await undo(page);
  await expect.poll(() => outline(page)).toEqual(['paragraph:']);
  await expect(editor(page)).toHaveAttribute('contenteditable', 'true');
  await redo(page);
  await expect.poll(() => outline(page)).toEqual(['paragraph:existing']);
});
