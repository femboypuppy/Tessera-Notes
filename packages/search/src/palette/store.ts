import { useSyncExternalStore } from 'react';

/**
 * Open state of the command palette. Kept tiny and dependency-free: the palette host (an overlay)
 * is part of the startup bundle, the palette itself loads on demand.
 */
export interface PaletteState {
  open: boolean;
  /** Text to start with (for example `>` for commands). */
  initialQuery: string;
  /** Increments on every open, so the palette resets its state. */
  session: number;
}

let state: PaletteState = { open: false, initialQuery: '', session: 0 };
const listeners = new Set<() => void>();
// The palette opens outside a colocated DialogTrigger (keyboard shortcut or sidebar).
// Remember the actual opener without retaining removed page/editor DOM.
let opener: WeakRef<HTMLElement> | null = null;
let restoreOnClose = false;

function set(next: PaletteState): void {
  state = next;
  for (const listener of [...listeners]) listener();
}

export const paletteStore = {
  getState: (): PaletteState => state,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  open(initialQuery = ''): void {
    if (!state.open) {
      const focused = document.activeElement;
      opener =
        focused instanceof HTMLElement && focused !== document.body ? new WeakRef(focused) : null;
      restoreOnClose = false;
    }
    set({ open: true, initialQuery, session: state.session + 1 });
  },
  /** Selection, navigation or workspace teardown must not steal destination focus. */
  close(): void {
    opener = null;
    restoreOnClose = false;
    if (state.open) set({ ...state, open: false });
  },
  /** Dismiss a mounted palette; restore focus after the dialog's focus trap is gone. */
  cancel(): void {
    if (!state.open) return;
    restoreOnClose = true;
    set({ ...state, open: false });
  },
  restoreFocus(): void {
    if (state.open || !restoreOnClose) return;
    const target = opener?.deref();
    opener = null;
    restoreOnClose = false;
    if (target?.isConnected) {
      target.focus({ preventScroll: true });
      if (document.activeElement === target) return;
    }
    document.getElementById('main')?.focus({ preventScroll: true });
  },
  /**
   * Edits the text the palette starts with, while it is open but not on screen yet (its code is
   * still loading), so keys typed right after Mod+K land in the palette.
   */
  editInitialQuery(edit: (query: string) => string): void {
    if (state.open) set({ ...state, initialQuery: edit(state.initialQuery) });
  },
  /** Mod+K toggles: a second press closes the palette. */
  toggle(initialQuery = ''): void {
    if (state.open) paletteStore.cancel();
    else paletteStore.open(initialQuery);
  },
};

/** The palette state, re-rendering on changes. */
export function usePaletteState(): PaletteState {
  return useSyncExternalStore(paletteStore.subscribe, paletteStore.getState, paletteStore.getState);
}
