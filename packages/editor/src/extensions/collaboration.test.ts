import { build as b, docJSONEqual, getPageContent, readDocJSON, writeDocJSON } from '@tessera/core';
import { Editor } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { ySyncPluginKey, yUndoPluginKey } from '@tiptap/y-tiptap';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { deleteBlocks, moveBlock } from '../actions/blocks';
import { editorExtensions } from '../editor-extensions';
import { createTestEditor, linkDocs, pressKey, typeText } from '../test-utils';
import { editAtCaret } from './collaboration';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function setup(...args: Parameters<typeof createTestEditor>) {
  const result = createTestEditor(...args);
  cleanups.push(result.destroy);
  return result;
}

/** Every position inside a textblock, where a caret can go. */
function textPositions(editor: Editor): number[] {
  const positions: number[] = [];
  editor.state.doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    for (let offset = 0; offset <= node.content.size; offset += 1) positions.push(pos + 1 + offset);
    return false;
  });
  return positions;
}

function inSync(editor: Editor, doc: Y.Doc): boolean {
  return docJSONEqual(readDocJSON(doc), editor.getJSON());
}

describe('Yjs sync', () => {
  it('preserves unchanged paragraph identities when collaboration views are reinitialized', () => {
    const { editor, doc } = setup({
      content: b.doc(b.paragraph('first'), b.paragraph('middle'), b.paragraph('last')),
    });
    const original = editor.state.doc;
    const key = new PluginKey('identity-regression');
    editor.registerPlugin(new Plugin({ key }));
    expect(editor.state.doc).toBe(original);
    expect(inSync(editor, doc)).toBe(true);
    editor.unregisterPlugin(key);
    expect(editor.state.doc).toBe(original);
    // The first edit after reinitialization can arrive from a collaborator.
    const peer = new Y.Doc();
    cleanups.push(() => peer.destroy());
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    const text = (getPageContent(peer).get(1) as Y.XmlElement).get(0) as Y.XmlText;
    text.insert(text.length, '!');
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
    expect(editor.state.doc.child(1).textContent).toBe('middle!');
    expect(editor.state.doc.child(0)).toBe(original.child(0));
    expect(editor.state.doc.child(2)).toBe(original.child(2));
    expect(inSync(editor, doc)).toBe(true);
    editor.commands.setTextSelection(1);
    typeText(editor, '+');
    expect(editor.state.doc.child(0).textContent).toBe('+first');
    expect(inSync(editor, doc)).toBe(true);
  });

  it('retargets nested projected nodes without changing the order of overlapping marks', () => {
    const { editor, doc } = setup({
      content: b.doc(
        b.blockquote(
          b.paragraph('first'),
          b.paragraph(b.text('marked', b.mark.bold(), b.mark.italic())),
        ),
        b.paragraph('last'),
      ),
    });
    const original = editor.state.doc;
    const key = new PluginKey('nested-projection');
    editor.registerPlugin(new Plugin({ key }));
    expect(editor.state.doc).toBe(original);
    const peer = new Y.Doc();
    cleanups.push(() => peer.destroy());
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    const quote = getPageContent(peer).get(0) as Y.XmlElement;
    const first = (quote.get(0) as Y.XmlElement).get(0) as Y.XmlText;
    first.insert(first.length, '!');
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
    expect(editor.state.doc.child(0).child(0).textContent).toBe('first!');
    expect(editor.state.doc.child(0).child(1)).toBe(original.child(0).child(1));
    expect(editor.state.doc.child(1)).toBe(original.child(1));
    expect(inSync(editor, doc)).toBe(true);
  });

  it('validates unsupported shared content during plugin reinitialization and recovers', () => {
    const doc = new Y.Doc();
    writeDocJSON(doc, b.doc(b.paragraph('initial')));
    const fragment = getPageContent(doc);
    const element = document.createElement('div');
    document.body.appendChild(element);
    const onContentError = vi.fn();
    const editor = new Editor({
      element,
      extensions: editorExtensions({ fragment }),
      enableContentCheck: true,
      onContentError,
    });
    cleanups.push(() => {
      editor.destroy();
      element.remove();
      doc.destroy();
    });
    const binding = (
      ySyncPluginKey.getState(editor.state) as { binding: { invalidContentError: Error | null } }
    ).binding;
    const unsupported = new Y.XmlElement('unsupportedBlock');
    fragment.insert(1, [unsupported]);
    expect(binding.invalidContentError).not.toBeNull();
    expect(onContentError).toHaveBeenCalled();
    expect(editor.isEditable).toBe(false);
    const key = new PluginKey('invalid-projection');
    editor.registerPlugin(new Plugin({ key }));
    expect(fragment.get(1)).toBe(unsupported);
    expect(binding.invalidContentError).not.toBeNull();
    expect(editor.isEditable).toBe(false);
    editor.unregisterPlugin(key);
    fragment.delete(1, 1);
    expect(binding.invalidContentError).toBeNull();
    expect(editor.isEditable).toBe(true);
    editor.commands.setTextSelection(1);
    typeText(editor, '+');
    expect(editor.state.doc.child(0).textContent).toBe('+initial');
    expect(inSync(editor, doc)).toBe(true);
  });

  it('retains the original shared textblock when Enter prepends a paragraph', () => {
    const { editor, doc } = setup({ content: b.doc(b.paragraph('existing'), b.paragraph('next')) });
    const { binding } = ySyncPluginKey.getState(editor.state) as {
      binding: { type: Y.XmlFragment };
    };
    const original = binding.type.get(0);
    editor.commands.setTextSelection(1);
    pressKey(editor, 'Enter');
    expect(editor.state.doc.childCount).toBe(3);
    expect(editor.state.doc.child(1).textContent).toBe('existing');
    expect(inSync(editor, doc)).toBe(true);
    expect(binding.type.get(1)).toBe(original);
  });

  it('retains the original shared textblock when an identical block is prepended', () => {
    const { editor, doc } = setup({ content: b.doc(b.paragraph('existing'), b.paragraph('next')) });
    const { binding } = ySyncPluginKey.getState(editor.state) as {
      binding: { type: Y.XmlFragment };
    };
    const original = binding.type.get(0);
    // While offline, another client extends the text of the original shared paragraph.
    const peer = new Y.Doc();
    cleanups.push(() => peer.destroy());
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    const text = (getPageContent(peer).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    text.insert(text.length, '!');
    editor.view.dispatch(editor.state.tr.split(1).insertText('existing', 1));
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
    expect(editor.state.doc.childCount).toBe(3);
    expect(editor.state.doc.child(0).textContent).toBe('existing');
    expect(editor.state.doc.child(1).textContent).toBe('existing!');
    expect(inSync(editor, doc)).toBe(true);
    expect(binding.type.get(1)).toBe(original);
  });

  it('handles a keystroke with the same work on a long page as on a short one', () => {
    // Lookups in y-tiptap's map between Yjs types and ProseMirror nodes, for one keystroke in
    // the middle of the page: diffing the page or walking it to the caret looks up every block.
    const lookups = (blocks: number) => {
      const content = b.doc(
        ...Array.from({ length: blocks }, (_, index) => b.paragraph(`Log entry ${index + 1}`)),
      );
      const { editor, doc } = setup({ content });
      let end = 0;
      editor.state.doc.forEach((node, offset, index) => {
        if (index === Math.floor(blocks / 2)) end = offset + node.nodeSize - 1;
      });
      editor.commands.setTextSelection(end);
      const { binding } = ySyncPluginKey.getState(editor.state) as {
        binding: { mapping: Map<unknown, unknown> };
      };
      const get = vi.spyOn(binding.mapping, 'get');
      typeText(editor, '!');
      const count = get.mock.calls.length;
      get.mockRestore();
      expect(inSync(editor, doc)).toBe(true);
      return count;
    };
    expect(lookups(1000)).toBe(lookups(10));
  });

  it('keeps Yjs identical to the page through random edits, undo, redo and a collaborator', () => {
    for (let seed = 1; seed <= 12; seed += 1) {
      let state = seed;
      const random = () => {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
        return state / 2_147_483_648;
      };
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
      const mineDoc = new Y.Doc();
      const theirsDoc = new Y.Doc();
      writeDocJSON(
        mineDoc,
        b.doc(
          b.heading(2, 'Day 1: orbit 3'),
          b.paragraph('Crew woke at 06:00 and ran the ', b.text('checklist', b.mark.bold())),
          b.bulletList(
            b.listItem(b.paragraph('Water: nominal')),
            b.listItem(b.paragraph('Oxygen')),
          ),
          b.toggle('Flight surgeon notes', [b.paragraph('Heart rates steady.')]),
          b.horizontalRule(),
          b.paragraph('End of day report filed.'),
        ),
      );
      cleanups.push(linkDocs(mineDoc, theirsDoc));
      const mine = setup({ doc: mineDoc });
      const theirs = setup({ doc: theirsDoc });
      const undoManager = () =>
        (yUndoPluginKey.getState(mine.editor.state) as { undoManager: Y.UndoManager }).undoManager;
      const history: string[] = [];
      for (let step = 0; step < 40; step += 1) {
        const editor = random() < 0.3 ? theirs.editor : mine.editor;
        const who = editor === mine.editor ? 'I' : 'they';
        const positions = textPositions(editor);
        const roll = random();
        if (roll < 0.35 && positions.length) {
          const at = pick(positions);
          editor.commands.setTextSelection(at);
          const text = pick(['x', 'go ', ' ']);
          typeText(editor, text);
          history.push(`${who} type ${JSON.stringify(text)} at ${at}`);
        } else if (roll < 0.43 && positions.length) {
          const [one, other] = [pick(positions), pick(positions)];
          const [from, to] = [Math.min(one, other), Math.max(one, other)];
          editor.chain().setTextSelection({ from, to }).toggleBold().run();
          history.push(`${who} bold ${from}-${to}`);
        } else if (roll < 0.5) {
          pressKey(editor, 'Enter');
          history.push(`${who} Enter`);
        } else if (roll < 0.57) {
          pressKey(editor, 'Backspace');
          history.push(`${who} Backspace`);
        } else if (roll < 0.63 && editor.state.doc.childCount > 2) {
          const index = Math.floor(random() * (editor.state.doc.childCount - 1));
          let pos = 0;
          for (let i = 0; i < index; i += 1) pos += editor.state.doc.child(i).nodeSize;
          moveBlock(editor, { pos, node: editor.state.doc.child(index) }, 'down');
          history.push(`${who} move block ${index} down`);
        } else if (roll < 0.67 && editor.state.doc.childCount > 1) {
          const index = Math.floor(random() * editor.state.doc.childCount);
          let pos = 0;
          for (let i = 0; i < index; i += 1) pos += editor.state.doc.child(i).nodeSize;
          deleteBlocks(editor, [{ pos, node: editor.state.doc.child(index) }]);
          history.push(`${who} delete block ${index}`);
        } else if (roll < 0.85) {
          if (random() < 0.5) undoManager().stopCapturing();
          mine.editor.commands.undo();
          history.push('I undo');
        } else {
          mine.editor.commands.redo();
          history.push('I redo');
        }
        if (!inSync(mine.editor, mineDoc) || !inSync(theirs.editor, theirsDoc))
          throw new Error(`seed ${seed}: out of sync after ${history.join(', ')}`);
      }
      expect(readDocJSON(theirsDoc)).toEqual(readDocJSON(mineDoc));
      while (cleanups.length) cleanups.pop()?.();
    }
  }, 60_000);
});

describe('editAtCaret', () => {
  it('places text typed next to identical characters at the caret', () => {
    // A space typed in front of someone else's: a diff alone takes theirs for the new one.
    expect(editAtCaret('Notes: ', 'Notes:  ', 7)).toEqual({ index: 6, remove: 0, insert: ' ' });
    expect(editAtCaret('aa', 'aaa', 1)).toEqual({ index: 0, remove: 0, insert: 'a' });
    expect(editAtCaret('abab', 'ababab', 2)).toEqual({ index: 0, remove: 0, insert: 'ab' });
  });

  it('removes the identical character the caret was next to', () => {
    // Backspace between two "a"s removes the first one.
    expect(editAtCaret('aa', 'a', 0)).toEqual({ index: 0, remove: 1, insert: '' });
    expect(editAtCaret('x  y', 'x y', 1)).toEqual({ index: 1, remove: 1, insert: '' });
  });

  it('leaves edits a plain diff places right alone', () => {
    expect(editAtCaret('abc', 'abcd', 4)).toBeNull();
    expect(editAtCaret('aa', 'aaa', 3)).toBeNull();
    expect(editAtCaret('aa', 'a', 1)).toBeNull();
  });

  it('ignores changes that are not an edit at the caret', () => {
    expect(editAtCaret('hello world', 'hello x', 7)).toBeNull(); // typed over a selection
    expect(editAtCaret('(c) x', '© x', 3)).toBeNull(); // an input rule
    expect(editAtCaret('abc', 'abd', 3)).toBeNull();
    expect(editAtCaret('aa', 'aaa', 0)).toBeNull();
  });

  it('never splits a character outside the Basic Plane', () => {
    expect(editAtCaret('x😀', 'x😀😀', 3)).toEqual({ index: 1, remove: 0, insert: '😀' });
    expect(editAtCaret('x😀', 'x😀😀', 4)).toBeNull();
  });
});
