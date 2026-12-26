import { DEFAULT_FILTERS, type ListFilters, type ViewMode } from '../search/filters';

// UI view state (what's selected/filtered) - separate from stored data.

export const view = {
  /** 'all' = All saves, 'folder' = one folder (the Inbox is a folder), 'revisit'. */
  mode: 'all' as ViewMode,
  folderId: '',
  query: '',
  filters: { ...DEFAULT_FILTERS } as ListFilters,
  shuffleSeed: 0,
  selectMode: false,
  selectedIds: new Set<string>(),
  saveTargetId: '',
  /** Link rows in the last render, so re-renders only animate new ones. */
  shownLinkIds: new Set<string>(),
  /** Most recently saved link/folder, for landing highlight & card entrance. */
  justSavedId: null as string | null,
  justSavedFolderId: null as string | null,
  /** Recently toggled status/favorite IDs for micro-feedback pops. */
  justDoneIds: new Set<string>(),
  justFavoritedId: null as string | null,
  /** True right after a view switch, so view entrance plays once (never on search typing). */
  navAnimating: false,
  /** Active desktop drag payload (filing a link into a folder or reordering folders). */
  dragging: null as null | { kind: 'link' | 'folder'; id: string },
  /** A modal/inline edit is open that a background re-render would disturb. */
  editing: false,
  /** "More like this": the list shows these saves (nearest first) instead of the view. */
  related: null as null | { id: string; title: string; ids: string[] },
  /** Folder whose Plan tab is open (null = Links tab). */
  planTabFor: null as string | null,
};

/** A screen as someone left it, to come back to with Back. */
export type Place = Pick<typeof view, 'mode' | 'folderId' | 'query' | 'filters' | 'related' | 'shuffleSeed' | 'planTabFor'> & { scroll: number };

export function currentPlace(): Place {
  const { mode, folderId, query, filters, related, shuffleSeed, planTabFor } = view;
  return { mode, folderId, query, filters: { ...filters }, related, shuffleSeed, planTabFor, scroll: window.scrollY };
}

let leaveHook: (from: Place) => () => void = () => () => {};
/** Called before the screen changes; what it returns is called after. */
export function onLeave(fn: typeof leaveHook): void { leaveHook = fn; }

/** Shows a screen as it was left. The sort stays, as it does between folders. */
export function restorePlace({ scroll, ...place }: Place): void {
  Object.assign(view, place, { filters: { ...place.filters, sort: view.filters.sort }, selectMode: false });
  view.selectedIds.clear();
  // The search box only takes a new value while nobody is typing in it.
  if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
  navigateHook();
  renderAll();
  window.scrollTo({ top: scroll, behavior: 'instant' as ScrollBehavior });
}

/** Clears search and filters (sort is kept, like v1 kept it across folders). */
export function clearFilters(): void {
  view.related = null;
  view.query = '';
  view.filters = { ...DEFAULT_FILTERS, sort: view.filters.sort };
}

type Renderer = () => void;
const renderers: Record<'nav' | 'main' | 'saveTarget', Renderer> = {
  nav: () => {}, main: () => {}, saveTarget: () => {},
};
export function setRenderer(name: keyof typeof renderers, fn: Renderer): void { renderers[name] = fn; }
export function renderNav(): void { renderers.nav(); }
export function renderMain(): void { renderers.main(); }
export function renderAll(): void { renderers.nav(); renderers.main(); renderers.saveTarget(); }

let scheduled = false;
/** A change came in while `editing`, so the list on screen is old. */
let skipped = false;
/** Batches re-renders triggered by store changes into one per microtask. */
export function scheduleRender(): void {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    if (view.editing) { skipped = true; renderers.nav(); return; }
    skipped = false;
    renderAll();
  });
}

/** The edit is over: shows what changed meanwhile. */
export function endEditing(): void {
  view.editing = false;
  if (skipped) scheduleRender();
}

let navigateHook: () => void = () => {};
export function onNavigate(fn: () => void): void { navigateHook = fn; }

/** Switch view: All saves, a folder, or Revisit. Resets search and filters. */
export function go(mode: ViewMode, folderId = ''): void {
  const changed = view.mode !== mode || (mode === 'folder' && view.folderId !== folderId);
  const arrived = changed ? leaveHook(currentPlace()) : () => {};
  view.mode = mode;
  if (mode === 'folder') view.folderId = folderId;
  view.shuffleSeed = 0;
  view.selectMode = false;
  view.selectedIds.clear();
  view.navAnimating = changed;
  clearFilters();
  navigateHook();
  renderAll();
  view.navAnimating = false;
  if (changed && typeof window !== 'undefined' && window.scrollY > 0) {
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }
  arrived();
}
