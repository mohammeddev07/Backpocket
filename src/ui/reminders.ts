import { setStatus } from '../actions';
import { aiReady, aiSettled } from '../ai/access';
import { aiCall } from '../ai/client';
import { revisitPickIds } from '../ai/related';
import { APP_CONFIG } from '../config';
import {
  isNudgeable, NUDGE_GAP_MS, NUDGE_HISTORY_KEY, NUDGE_META_KEY, NUDGE_NEXT_KEY, NUDGE_SYNC_TAG, nudgeCopy, pickForgotten,
  pushNudgeHistory, recentlyNudged, usablePrepared, type NudgeHistoryEntry, type PreparedNudge,
} from '../data/nudge';
import { store } from '../data/store';
import { pathLabel } from '../data/tree';
import type { Link } from '../data/types';
import { domainOf } from '../platform';
import { byId, plural } from './dom';
import { linkVisual, openLink } from './list';
import { closeModal } from './modal';
import { showToast } from './toast';

// "Forgotten save" reminders. Two delivery paths, no server:
// - in-app: a nudge banner when Backpocket is opened (every browser);
// - background: Periodic Background Sync wakes the service worker about once
//   a day (Chromium, installed app only; see src/sw.ts). iPhone web apps
//   can't do this without a push server, so they get the in-app nudge only.
//
// With AI on, the link is picked by closeness to recent saves (embeddings,
// no AI call) and the text is written by AI (one call). The next nudge is
// prepared ahead and stored, so the worker can use it too: about one AI call
// per day, only while the app is used.

type Mode = 'background' | 'in-app' | 'blocked';
type SyncRegistration = ServiceWorkerRegistration & {
  periodicSync?: { register(tag: string, o: { minInterval: number }): Promise<void>; unregister(tag: string): Promise<void> };
};

let lastMode: Mode = 'in-app';

async function registration(): Promise<SyncRegistration | undefined> {
  if (!('serviceWorker' in navigator)) return undefined;
  // getRegistration, not .ready: in dev there's no worker and .ready never settles.
  return (await navigator.serviceWorker.getRegistration().catch(() => undefined)) as SyncRegistration | undefined;
}

const MIN_AGE = () => APP_CONFIG.revisitMinAgeDays;

/** Smart pick (closest to recent saves) when available, else the daily rotation; skips recent nudges. */
async function chooseLink(now: number): Promise<Link | null> {
  const links = store.liveLinks();
  const skip = recentlyNudged(await store.db.getMeta<NudgeHistoryEntry[]>(NUDGE_HISTORY_KEY), now);
  for (const id of await revisitPickIds(MIN_AGE())) {
    const l = store.link(id);
    if (isNudgeable(l, now, MIN_AGE()) && !skip.has(l.id)) return l;
  }
  return pickForgotten(links, now, MIN_AGE(), skip);
}

/** AI-written title + body when AI is on; the built-in templates otherwise (or if AI fails). */
async function writeCopy(link: Link, now: number): Promise<{ title: string; body: string }> {
  if (aiReady()) {
    try {
      const { nudge } = await aiCall('nudge', { input: {
        title: link.title || domainOf(link.url), platform: link.platform,
        days: (now - link.createdAt) / 86_400_000, folder: pathLabel(store.liveFolders(), link.folderId), domain: domainOf(link.url),
      } });
      if (nudge) return nudge;
    } catch { /* fall back to a template */ }
  }
  return nudgeCopy(link, now);
}

let preparing: Promise<PreparedNudge | null> | null = null;
/** Picks and writes the next nudge and stores it for the page or the worker (one at a time). */
function prepareNext(now = Date.now()): Promise<PreparedNudge | null> {
  preparing ??= buildNext(now).finally(() => { preparing = null; });
  return preparing;
}

async function buildNext(now: number): Promise<PreparedNudge | null> {
  const link = await chooseLink(now);
  if (!link) { await store.db.setMeta(NUDGE_NEXT_KEY, null); return null; }
  const prepared = { linkId: link.id, ...(await writeCopy(link, now)), at: now };
  await store.db.setMeta(NUDGE_NEXT_KEY, prepared);
  return prepared;
}

async function ensurePrepared(): Promise<void> {
  if (!store.settings.remindersEnabled) return;
  await aiSettled();
  const p = await store.db.getMeta<PreparedNudge>(NUDGE_NEXT_KEY);
  if (!usablePrepared(p, store.liveLinks(), Date.now(), MIN_AGE())) await prepareNext();
}

// ---- In-app reminder banner ----
let bannerTimer: ReturnType<typeof setTimeout> | undefined;
const BANNER_MS = 12_000;

function resetProgressBar(ms: number): void {
  const bar = byId('nudgeProgressBar');
  bar.style.animation = 'none';
  void bar.getBoundingClientRect();
  bar.style.animation = '';
  bar.style.setProperty('--nudge-ms', ms + 'ms');
}

function hideNudge(): void {
  const el = byId('nudgeBanner');
  clearTimeout(bannerTimer);
  el.classList.remove('show', 'is-dragging', 'is-paused');
  el.style.transform = '';
  el.style.opacity = '';
  setTimeout(() => { if (!el.classList.contains('show')) el.hidden = true; }, 400);
}

/** Auto-hides, but never while the pointer or keyboard focus is on it (time to read and act). */
function armNudgeTimer(ms: number): void {
  clearTimeout(bannerTimer);
  byId('nudgeBanner').classList.remove('is-paused');
  resetProgressBar(ms);
  bannerTimer = setTimeout(hideNudge, ms);
}

function pauseNudgeTimer(): void {
  clearTimeout(bannerTimer);
  byId('nudgeBanner').classList.add('is-paused');
}

export function showNudge(link: Link | null, copy: { title: string; body: string }, isPreview = false): void {
  const el = byId('nudgeBanner');
  byId('nudgeWhen').textContent = isPreview ? 'preview' : 'now';
  byId('nudgeTitle').textContent = copy.title;
  byId('nudgeBody').textContent = copy.body;

  const ctx = byId('nudgeContext');
  const thumb = byId('nudgeThumb');
  const openBtn = byId<HTMLButtonElement>('nudgeOpenBtn');
  const doneBtn = byId<HTMLButtonElement>('nudgeDoneBtn');

  if (link) {
    const folder = store.folder(link.folderId);
    const folderName = pathLabel(store.liveFolders(), link.folderId);
    ctx.replaceChildren();
    const dot = document.createElement('span');
    dot.className = 'nudge-dot';
    if (folder && !folder.isSystem) dot.style.background = folder.color;
    ctx.append(dot, document.createTextNode(folderName + ' · ' + domainOf(link.url)));
    ctx.hidden = false;

    thumb.replaceChildren(linkVisual(link));
    thumb.hidden = false;
    openBtn.hidden = false;
    openBtn.onclick = () => { openLink(link); hideNudge(); };
    doneBtn.hidden = isPreview && !store.link(link.id);
    doneBtn.onclick = () => {
      setStatus([link.id], 'done');
      hideNudge();
      showToast('Marked as done', true, () => setStatus([link.id], 'unread'));
    };
  } else {
    ctx.hidden = true;
    thumb.replaceChildren();
    thumb.hidden = true;
    openBtn.hidden = true;
    doneBtn.hidden = true;
  }

  el.hidden = false;
  el.style.transform = '';
  el.style.opacity = '';
  requestAnimationFrame(() => requestAnimationFrame(() => {
    el.classList.add('show');
    armNudgeTimer(BANNER_MS);
  }));
  // The banner itself isn't a live region (it holds buttons), so announce it separately.
  const announce = byId('nudgeAnnounce');
  announce.textContent = '';
  setTimeout(() => { announce.textContent = 'Reminder: ' + copy.title + ' ' + copy.body; }, 100);
}

/** Shows a safe in-app preview without advancing cooldown or nudge history. */
export function previewNudge(): void {
  const now = Date.now();
  const links = store.liveLinks();
  const candidate = pickForgotten(links, now, MIN_AGE())
    ?? links.find((l) => l.status !== 'done')
    ?? links[0]
    ?? null;
  if (candidate) {
    const fakeAgeLink = now - candidate.createdAt < MIN_AGE() * 86_400_000
      ? { ...candidate, createdAt: now - (MIN_AGE() + 2) * 86_400_000 }
      : candidate;
    showNudge(candidate, nudgeCopy(fakeAgeLink, now), true);
  } else {
    showNudge(null, {
      title: 'Your order is getting cold',
      body: 'Once you save links and leave one unopened for ' + MIN_AGE() + ' days, friendly nudges like this will bring it back.',
    }, true);
  }
}

function initNudgeBanner(): void {
  const el = byId('nudgeBanner');
  byId('nudgeLaterBtn').onclick = hideNudge;
  byId('nudgeCloseBtn').onclick = hideNudge;
  el.addEventListener('mouseenter', pauseNudgeTimer);
  el.addEventListener('focusin', pauseNudgeTimer);
  el.addEventListener('mouseleave', () => { if (el.classList.contains('show')) armNudgeTimer(5000); });
  el.addEventListener('focusout', (e) => {
    if (!el.contains(e.relatedTarget as Node | null) && el.classList.contains('show')) armNudgeTimer(5000);
  });
  // Global Escape dismisses the banner whenever no modal is open on top.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && el.classList.contains('show') && !document.querySelector('.modal-backdrop.show')) {
      e.preventDefault();
      hideNudge();
    }
  });

  // Swipe up (mobile) or right (desktop) to dismiss cleanly, like a system notification.
  let start: { x: number; y: number } | null = null;
  const isDesktop = () => window.matchMedia('(min-width: 768px) and (min-height: 520px)').matches;
  el.addEventListener('pointerdown', (e) => {
    if ((e.target as Element).closest('button')) return;
    start = { x: e.clientX, y: e.clientY };
    pauseNudgeTimer();
    el.classList.add('is-dragging');
    el.setPointerCapture(e.pointerId);
  });
  el.addEventListener('pointermove', (e) => {
    if (!start) return;
    if (isDesktop()) {
      const dx = Math.max(0, e.clientX - start.x);
      el.style.transform = `translate(${dx}px, 0)`;
      el.style.opacity = String(Math.max(0.25, 1 - dx / 220));
    } else {
      const dy = Math.min(0, e.clientY - start.y);
      el.style.transform = `translate(var(--nudge-x), ${dy}px)`;
      el.style.opacity = String(Math.max(0.25, 1 + dy / 140));
    }
  });
  const end = (e: PointerEvent) => {
    if (!start) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    start = null;
    el.classList.remove('is-dragging');
    if ((isDesktop() && dx > 68) || (!isDesktop() && dy < -40)) {
      hideNudge();
    } else {
      el.style.transform = '';
      el.style.opacity = '';
      if (el.classList.contains('show')) armNudgeTimer(5000);
    }
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

let nudging = false;
/** In-app nudge on open/return, at most once per NUDGE_GAP_MS (shared with the worker). */
export async function maybeNudge(): Promise<void> {
  if (nudging || !store.settings.remindersEnabled || document.visibilityState !== 'visible') return;
  if (document.querySelector('.modal-backdrop.show')) return;
  nudging = true;
  try {
    const now = Date.now();
    const last = (await store.db.getMeta<number>(NUDGE_META_KEY)) || 0;
    if (now - last < NUDGE_GAP_MS) return;
    await aiSettled();
    let p = await store.db.getMeta<PreparedNudge>(NUDGE_NEXT_KEY);
    if (!usablePrepared(p, store.liveLinks(), now, MIN_AGE())) p = await prepareNext(now) ?? undefined;
    const link = p && store.link(p.linkId);
    if (!p || !link) return;
    await store.db.setMeta(NUDGE_META_KEY, now);
    await store.db.setMeta(NUDGE_HISTORY_KEY, pushNudgeHistory(await store.db.getMeta(NUDGE_HISTORY_KEY), link.id, now));
    await store.db.setMeta(NUDGE_NEXT_KEY, null);
    showNudge(link, p);
    // Have tomorrow's ready, so a background notification can use it too.
    setTimeout(() => void ensurePrepared(), 30_000);
  } finally {
    nudging = false;
  }
}

/** Turns background delivery on/off. Only prompts for permission when `prompt` (a user tap). */
async function setBackground(on: boolean, prompt: boolean): Promise<Mode> {
  // Ask before any await so the browser still sees the tap as the trigger.
  const asked = on && prompt && 'Notification' in window && Notification.permission === 'default'
    ? Notification.requestPermission() : null;
  const reg = await registration();
  if (!on) { await reg?.periodicSync?.unregister(NUDGE_SYNC_TAG).catch(() => {}); return 'in-app'; }
  if (!('Notification' in window)) return 'in-app';
  if (asked) await asked;
  if (Notification.permission === 'denied') return 'blocked';
  if (Notification.permission !== 'granted' || !reg?.periodicSync) return 'in-app';
  try {
    const state = await navigator.permissions.query({ name: 'periodic-background-sync' as PermissionName });
    if (state.state !== 'granted') return 'in-app';
    await reg.periodicSync.register(NUDGE_SYNC_TAG, { minInterval: 12 * 3_600_000 });
    return 'background';
  } catch {
    return 'in-app';
  }
}

const MODE_LABEL: Record<Mode, string> = {
  background: 'Background + in-app',
  'in-app': 'In-app only',
  blocked: 'Blocked in browser',
};

const STATUS: Record<Mode, string> = {
  background: 'Expect about one nudge a day, even when Backpocket is closed. Your device decides the exact timing.',
  'in-app': 'Nudges appear when you open Backpocket. Background alerts need the installed app in Chrome on Android or desktop.',
  blocked: 'In-app nudges still work, but system notifications are blocked for this site in your browser settings.',
};

function renderStatus(mode: Mode = lastMode): void {
  lastMode = mode;
  const on = store.settings.remindersEnabled;
  const meta = byId('remindersMeta');
  const previewBtn = byId('remindersPreviewBtn');
  meta.hidden = !on;
  previewBtn.hidden = !on;
  meta.dataset.mode = on ? mode : '';
  if (!on) return;

  const badge = byId('remindersModeBadge');
  badge.textContent = MODE_LABEL[mode];
  badge.dataset.mode = mode;

  const now = Date.now();
  const readyCount = store.liveLinks().filter((l) => isNudgeable(l, now, MIN_AGE())).length;
  byId('remindersPoolNote').textContent = readyCount > 0
    ? plural(readyCount, 'forgotten save') + ' ready'
    : 'No saves older than ' + MIN_AGE() + ' days yet';
  byId('remindersStatus').textContent = STATUS[mode];
}

export function initReminders(): void {
  initNudgeBanner();
  const toggle = byId<HTMLInputElement>('remindersToggle');
  toggle.checked = store.settings.remindersEnabled;
  toggle.addEventListener('change', async () => {
    store.setSettings({ remindersEnabled: toggle.checked });
    renderStatus('in-app'); // until the permission prompt is answered
    renderStatus(await setBackground(toggle.checked, true));
    if (toggle.checked) void ensurePrepared();
  });
  byId('remindersPreviewBtn').onclick = () => {
    closeModal(byId('settingsModal'));
    setTimeout(() => previewNudge(), 180);
  };
  store.subscribe(() => { if (store.settings.remindersEnabled) renderStatus(lastMode); });
  // Re-arm background sync on load (no prompt), and nudge when returning to the app.
  void setBackground(store.settings.remindersEnabled, false).then(renderStatus);
  document.addEventListener('visibilitychange', () => void maybeNudge());
  setTimeout(() => void ensurePrepared(), 12_000);
}
