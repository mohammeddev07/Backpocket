import { store } from '../data/store';
import { DEFAULT_FILTERS } from '../search/filters';
import { byId } from './dom';
import { closeMenu } from './menu';
import { closeTopModal, onModalOpen, openModalCount } from './modal';
import { clearFilters, currentPlace, go, onLeave, restorePlace, type Place } from './view';

// Browser history: one entry per screen, and one per open dialog on top of it.
// Closing a dialog any other way than with Back keeps its entry, because going
// back is not immediate and would race with what comes next. The next screen or
// dialog reuses that entry, and Back passes over it.

interface Entry {
  /** Position in this tab's history, to tell Back from Forward. */
  n: number;
  /** How many dialogs are open at this entry. */
  dialogs: number;
  /** Only which screen: the browser keeps this on disk, and a search can be private. */
  place: Pick<Place, 'mode' | 'folderId'>;
}

let here: Entry;
/** Each entry's screen as it was last seen. history.state can only be updated for the current one. */
const left = new Map<number, Place>();

const same = (a: Entry['place'], b: Entry['place']) => a.mode === b.mode && (a.mode !== 'folder' || a.folderId === b.folderId);
/** A screen known only by name, as after a reload. */
const BLANK = { query: '', filters: DEFAULT_FILTERS, related: null, shuffleSeed: 0, planTabFor: null, scroll: 0 };
/** A deleted folder shows as the Library. */
const existing = <P extends Entry['place']>(p: P): P => (p.mode === 'folder' && !store.folder(p.folderId) ? { ...p, mode: 'all' } : p);

function put({ n: at, dialogs, place }: Omit<Entry, 'place'> & { place: Place }, how: 'pushState' | 'replaceState'): void {
  const entry: Entry = { n: at, dialogs, place: { mode: place.mode, folderId: place.folderId } };
  here = entry;
  for (const n of left.keys()) if (n > entry.n) left.delete(n); // a new step drops what was ahead
  left.set(entry.n, place);
  // Safari refuses too many calls in a short time. The app works on, only Back is less exact.
  try { history[how]({ bp: entry }, ''); } catch { /* ignore */ }
}

/** Remembers the screen being left, also for the entries of closed dialogs and the one under them. */
function remember(from: Place): void {
  for (let n = here.n; ; n--) {
    const at = left.get(n);
    if (n !== here.n && (!at || !same(at, from))) return;
    left.set(n, from);
  }
}

/** Moves on to a new entry, over the one a closed dialog left if there is one. */
function advance(dialogs: number, place: Place, open: number): void {
  if (here.dialogs > open) put({ n: here.n, dialogs, place }, 'replaceState');
  else put({ n: here.n + 1, dialogs, place }, 'pushState');
}

function onPop(e: PopStateEvent): void {
  const to = (e.state as { bp?: Entry } | null)?.bp;
  // An in-page link such as "Skip to content" added an entry: same screen, so Back passes over it.
  if (!to) { put({ ...here, n: here.n + 1, place: currentPlace() }, 'replaceState'); return; }
  const back = to.n < here.n;
  const now = currentPlace();
  remember(now);
  here = to;
  closeMenu();

  let closed = false;
  while (openModalCount() > to.dialogs) { closeTopModal(); closed = true; }
  const place = existing(left.get(to.n) ?? { ...BLANK, ...to.place });
  if (!same(place, now)) restorePlace(place);
  else if (back && !closed) history.back(); // nothing would change on screen
}

/** The saves here were replaced (sign-out and remove, another account), so searches in the old ones go too. */
function forget(): void {
  left.clear();
  clearFilters();
  byId<HTMLInputElement>('searchInput').value = ''; // the list leaves it alone while it has focus
}

/** Shows the first screen: the Daily Queue when the app is opened, and after a reload where it was. */
export function startHistory(): void {
  const kept = (history.state as { bp?: Entry } | null)?.bp;
  history.scrollRestoration = 'manual'; // the browser would scroll before the screen is drawn
  // Search and filters may have changed since the entry was made, so only the screen itself comes back.
  const place = kept && existing(kept.place);
  go(place?.mode ?? 'queue', place?.folderId);
  put({ n: kept?.n ?? 0, dialogs: kept?.dialogs ?? 0, place: currentPlace() }, 'replaceState');
  onLeave((from) => {
    remember(from);
    put({ ...here, place: from }, 'replaceState');
    return () => advance(openModalCount(), currentPlace(), openModalCount());
  });
  onModalOpen((count) => advance(count, currentPlace(), count - 1));
  store.subscribe((c) => { if (c.kind === 'all') forget(); });
  window.addEventListener('popstate', onPop);
}
