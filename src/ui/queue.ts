import { markOpened, setStatus } from '../actions';
import { aiSettled, onAiModeChange } from '../ai/access';
import { revisitPickIds } from '../ai/related';
import { currentUser } from '../cloud/auth';
import { APP_CONFIG } from '../config';
import {
  ACTIVE_PLAN_META_KEY, buildQueue, currentStreak, dayKey, moveId, nextPlanFocus, QUEUE_META_KEY, recordStreakDay,
  STREAK_META_KEY, topUpQueue, whyNow, type DailyQueue, type PlanFocus, type Streak,
} from '../data/queue';
import { getActivePlanId, togglePlanItem } from './planView';
import { store } from '../data/store';
import { pathLabel } from '../data/tree';
import type { Link } from '../data/types';
import { displayTitle } from '../data/urlMeta';
import { isWebUrl } from '../data/urls';
import { onAccountChange } from './account';
import { byId, svgIcon } from './dom';
import { relativeTime } from './format';
import { computeVelocityTilt, handoffFromSkeleton, initCarouselDepth } from './interactions';
import { addListOverride, linkMenu, linkVisual, openLink } from './list';
import { openMenu } from './menu';
import { confetti, reducedMotion, settled, token, tokenMs } from './motion';
import { hideToast, showToast } from './toast';
import { go, renderMain, view } from './view';

// Daily Queue tab: today's five as one focus card and what's up next, a
// progress strip and the catch streak. Picks and streak logic live in
// data/queue.ts; motion timings are the --dur-* tokens in app.css.

let queue: DailyQueue | null = null;
let streak: Streak | undefined;
let loaded = false;
let smartAttemptedDay: string | null = null;
let userReorderedToday = false;
let initialActivePlanId: string | null = null;

function activePlanFocus(): PlanFocus | null {
  const pid = getActivePlanId() ?? initialActivePlanId;
  if (!pid) return null;
  const plan = store.plans.get(pid);
  return nextPlanFocus(plan, store.liveLinks());
}

// Render memory, so only real changes animate: entering the tab staggers the
// cards once, a newly done item fills its segment, a streak bump pulses.
let entering = true;
let shownDone: { day: string; n: number } | null = null;
let shownStreak = -1;
let busy = false;
let focusId: string | null = null;
let focusNext = false;
let undoLast: { fn: () => void; until: number } | null = null;
let dragId: string | null = null;

const VIDEO = new Set(['YouTube', 'TikTok', 'Instagram']);
const FB_VIDEO = /fb\.watch|\/(reels?|watch|videos)\b/;
const UNDO_MS = 8000;
const today = () => dayKey(Date.now());
const saveMeta = (key: string, value: unknown) => store.db.setMeta(key, value).catch(() => {});
const isVideo = (l: Link) => VIDEO.has(l.platform) || (l.platform === 'Facebook' && FB_VIDEO.test(l.url));
const openedToday = (l: Link) => l.openedAt != null && dayKey(l.openedAt) === today();
const folderColor = (l: Link) => store.liveFolders().find((f) => f.id === l.folderId)?.color;

/** Upgrades today's queue with smart picks once AI settles, if the user hasn't started or reordered yet. */
function maybeUpgradeSmart(day: string): void {
  if (smartAttemptedDay === day || userReorderedToday || !queue || queue.day !== day) return;
  if (queue.ids.some((id) => store.link(id)?.status === 'done')) return;
  smartAttemptedDay = day;
  const snapshot = queue;
  void aiSettled().then(() => revisitPickIds(APP_CONFIG.revisitMinAgeDays)).then((ids) => {
    if (!ids.length || userReorderedToday || !queue || queue.day !== day) return;
    if (queue.ids.some((id) => store.link(id)?.status === 'done')) return;
    if (queue !== snapshot && queue.ids.join() !== snapshot.ids.join()) return;
    queue = { day, ids: buildQueue(store.liveLinks(), Date.now(), APP_CONFIG.revisitMinAgeDays, ids) };
    void saveMeta(QUEUE_META_KEY, queue);
    if (view.mode === 'queue') renderMain();
  });
}

/** Today's five, picked on the first look each day. Smart picks upgrade it once, before anything is done or moved. */
function ensureToday(): DailyQueue {
  const day = today();
  if (queue && queue.day === day) {
    const ids = topUpQueue(queue.ids, store.liveLinks(), Date.now(), APP_CONFIG.revisitMinAgeDays);
    if (ids.join() !== queue.ids.join()) { queue = { day, ids }; void saveMeta(QUEUE_META_KEY, queue); }
    maybeUpgradeSmart(day);
    return queue;
  }
  userReorderedToday = false;
  smartAttemptedDay = null;
  const picked: DailyQueue = { day, ids: buildQueue(store.liveLinks(), Date.now(), APP_CONFIG.revisitMinAgeDays) };
  queue = picked;
  void saveMeta(QUEUE_META_KEY, picked);
  maybeUpgradeSmart(day);
  return picked;
}

function streakText(): string {
  const n = currentStreak(streak, today());
  if (!n) return 'Finish one today to start a streak';
  return streak?.last === today() ? n + '-day streak' : n + '-day streak. Finish one to keep it going';
}

/**
 * Runs a DOM-changing update, then animates each card from where it was
 * (FLIP, transform and opacity only). A card that changed shape, Up next
 * into the focus spot, glides in from its old place instead of stretching.
 * The microtask lets the store's batched re-render land before measuring.
 * Chosen over view transitions, which cost a dropped frame to snapshot.
 */
function transition(update: () => void): Promise<void> {
  const cards = () => [...document.querySelectorAll<HTMLElement>('.queue [data-qid]')];
  if (document.hidden || reducedMotion()) { update(); return Promise.resolve(); }
  const was = new Map(cards().map((el) => [el.dataset.qid!, el.getBoundingClientRect()]));
  update();
  return Promise.resolve().then(() => {
    const timing = { duration: tokenMs('--dur-move', 280), easing: token('--ease') };
    return Promise.all(cards().map((el) => {
      const a = was.get(el.dataset.qid!);
      const b = el.getBoundingClientRect();
      if (!a || (a.left === b.left && a.top === b.top && a.width === b.width)) return null;
      const from = 'translate(' + (a.left - b.left) + 'px, ' + (a.top - b.top) + 'px)';
      const frames = Math.abs(a.width - b.width) > 1
        ? [{ transform: from + ' scale(.94)', opacity: 0 }, { transform: 'none', opacity: 1 }]
        : [{ transform: from }, { transform: 'none' }];
      return el.animate(frames, timing).finished;
    })).then(() => {}, () => {});
  });
}

async function markDone(link: Link, card: HTMLElement, planStep?: PlanFocus | null): Promise<void> {
  if (busy) return;
  busy = true;
  // Keyboard and swipe users carry on with the next card (a mouse click shows no ring there).
  const a = document.activeElement;
  focusNext = !a || a === document.body || card.contains(a);
  card.classList.add('is-leaving');
  await settled(card);
  const before = streak;
  // Undo works from the moment Done lands, not only once the cards stop moving (U can be quick).
  const undo = () => {
    undoLast = null;
    focusId = link.id;
    void transition(() => {
      setStatus([link.id], 'unread');
      if (planStep) togglePlanItem(planStep.planId, planStep.itemId, false);
      // Undo shouldn't leave a streak day behind (a no-op if today already counted before this one).
      streak = before;
      void saveMeta(STREAK_META_KEY, before ?? null);
    }).then(() => showToast('Back in your queue', true));
  };
  undoLast = { fn: undo, until: Date.now() + UNDO_MS };
  await transition(() => {
    setStatus([link.id], 'done');
    if (planStep) togglePlanItem(planStep.planId, planStep.itemId, true);
    streak = recordStreakDay(streak, today());
    void saveMeta(STREAK_META_KEY, streak);
    busy = false; // keys work again as soon as the next card is in place, not after the glide
  });
  if (undoLast?.fn !== undo) return; // already undone
  const ids = queue?.ids ?? [];
  const done = ids.filter((id) => store.link(id)?.status === 'done').length;
  const msg = planStep
    ? `Step ${planStep.stepIndex} of ${planStep.stepTotal} done`
    : 'Done. ' + done + ' of ' + ids.length + ' today';
  showToast(msg, true, [{ label: 'Undo', onClick: undo }], UNDO_MS);
}

function startLink(link: Link): void {
  // window.open has to run inside the tap, so only the card's state change animates.
  if (!isWebUrl(link.url)) { openLink(link); return; }
  window.open(link.url, '_blank', 'noopener,noreferrer');
  focusId = link.id;
  void transition(() => markOpened(link.id));
}

function moveCard(id: string, targetId: string): void {
  if (!queue) return;
  const ids = moveId(queue.ids, id, targetId);
  if (ids === queue.ids) return;
  userReorderedToday = true;
  queue = { day: queue.day, ids };
  void saveMeta(QUEUE_META_KEY, queue);
  focusId = id;
  void transition(renderMain);
}

function titleOf(link: Link): string { return displayTitle(link); }

function button(cls: string, part: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.dataset.part = part;
  b.onclick = onClick;
  return b;
}

function folderLine(link: Link, cls: string): HTMLElement {
  const p = document.createElement('span');
  p.className = cls;
  const dot = document.createElement('span');
  dot.className = 'queue-dot';
  const c = folderColor(link);
  if (c) dot.style.setProperty('--c', c);
  p.append(dot, pathLabel(store.liveFolders(), link.folderId));
  return p;
}

function visual(link: Link): HTMLElement {
  const v = linkVisual(link);
  v.setAttribute('aria-hidden', 'true');
  return v;
}

/**
 * Card root shared by the focus card and Up next. data-qid lets transition()
 * follow a card to its new spot. Any card is a drop target.
 */
function itemShell<K extends 'article' | 'li'>(tag: K, link: Link, cls: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.className = cls;
  el.dataset.qid = link.id;
  el.addEventListener('dragover', (e) => { if (dragId && dragId !== link.id) { e.preventDefault(); el.classList.add('is-drop'); } });
  el.addEventListener('dragleave', () => el.classList.remove('is-drop'));
  el.addEventListener('drop', (e) => { e.preventDefault(); el.classList.remove('is-drop'); if (dragId) moveCard(dragId, link.id); });
  return el;
}

/** Drag/swipe the focus card right to mark it done; tilts with drag velocity and springs back on short swipes. */
function swipeToDone(card: HTMLElement, wrap: HTMLElement, hint: HTMLElement, link: Link): void {
  let x0 = 0, dx = 0, lastX = 0, lastT = 0, smoothVx = 0, tracking = false;
  card.addEventListener('pointerdown', (e) => {
    if ((e.pointerType !== 'touch' && e.pointerType !== 'mouse') || e.button !== 0 || busy) return;
    if (e.pointerType === 'mouse' && (e.target as Element).closest('button, a')) return;
    x0 = lastX = e.clientX;
    lastT = e.timeStamp || performance.now();
    dx = 0; smoothVx = 0; tracking = true;
  });
  card.addEventListener('pointermove', (e) => {
    if (!tracking) return;
    const now = e.timeStamp || performance.now();
    const dt = Math.max(8, now - lastT);
    const vx = (e.clientX - lastX) / dt;
    smoothVx = smoothVx * 0.55 + vx * 0.45;
    lastX = e.clientX;
    lastT = now;
    dx = Math.max(0, e.clientX - x0);
    if (dx > 8) {
      card.classList.add('is-swiping');
      const tilt = computeVelocityTilt(smoothVx, 9);
      card.style.transform = `translateX(${dx}px) rotate(${tilt}deg)`;
      const armed = dx > card.offsetWidth * 0.35;
      wrap.classList.add('is-swiping');
      wrap.classList.toggle('is-armed', armed);
      hint.textContent = armed ? 'Release for Done' : 'Swipe to mark done';
    }
  });
  const end = () => {
    if (!tracking) return;
    tracking = false;
    card.classList.remove('is-swiping');
    wrap.classList.remove('is-swiping', 'is-armed');
    // A swipe that started on a button shouldn't also press it.
    if (dx > 8) card.addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); }, { capture: true, once: true });
    // Far enough: carry on off-screen from where the finger let go. Otherwise spring back.
    if (dx > card.offsetWidth * 0.35) { card.classList.add('is-swiped'); void markDone(link, card); }
    else card.style.transform = '';
  };
  card.addEventListener('pointerup', end);
  card.addEventListener('pointercancel', () => { dx = 0; end(); });
}

/** Mouse: a soft ember follows the pointer across the focus card (a transform, nothing repaints). */
function cursorGlow(card: HTMLElement): void {
  const glow = document.createElement('span');
  glow.className = 'queue-glow';
  glow.setAttribute('aria-hidden', 'true');
  card.prepend(glow);
  card.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse') return;
    const r = card.getBoundingClientRect();
    glow.style.transform = 'translate(' + (e.clientX - r.left) + 'px, ' + (e.clientY - r.top) + 'px)';
  });
}

function focusCard(link: Link, remainingCount: number, planStep?: PlanFocus | null): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'queue-swipe-wrap';
  const bg = document.createElement('div');
  bg.className = 'queue-swipe-bg';
  bg.setAttribute('aria-hidden', 'true');
  const hint = document.createElement('span');
  hint.textContent = 'Swipe to mark done';
  bg.append(svgIcon('check'), hint);

  const card = itemShell('article', link, 'queue-focus');
  const started = openedToday(link);
  card.setAttribute('aria-labelledby', 'queueFocusTitle');

  const media = document.createElement('div');
  media.className = 'queue-media';
  media.appendChild(visual(link));
  if (isVideo(link) && !started) {
    const play = button('queue-play', 'play', () => startLink(link));
    play.setAttribute('aria-label', 'Play ' + titleOf(link));
    play.tabIndex = -1; // the Start button is the same action for keyboards
    play.appendChild(svgIcon('play'));
    media.appendChild(play);
  }

  const body = document.createElement('div');
  body.className = 'queue-body';

  const bodyHead = document.createElement('div');
  bodyHead.className = 'queue-body-head';
  const kickerBtn = document.createElement('button');
  kickerBtn.type = 'button';
  kickerBtn.className = 'queue-kicker';
  kickerBtn.setAttribute('aria-label', 'Go to folder ' + pathLabel(store.liveFolders(), link.folderId));
  kickerBtn.onclick = () => go('folder', link.folderId);
  const dot = document.createElement('span');
  dot.className = 'queue-dot';
  const c = folderColor(link);
  if (c) dot.style.setProperty('--c', c);
  const kickerLabel = document.createElement('span');
  kickerLabel.textContent = pathLabel(store.liveFolders(), link.folderId);
  kickerBtn.append(dot, kickerLabel);

  const kebab = document.createElement('button');
  kebab.type = 'button';
  kebab.className = 'icon-btn small queue-focus-kebab';
  kebab.setAttribute('aria-label', 'More actions for ' + titleOf(link));
  kebab.setAttribute('aria-haspopup', 'menu');
  kebab.setAttribute('aria-expanded', 'false');
  kebab.title = 'More actions';
  kebab.appendChild(svgIcon('dots'));
  kebab.onclick = () => {
    const extra = remainingCount > 1 && queue
      ? [{ label: 'Send to back of queue', onClick: () => moveCard(link.id, queue!.ids[queue!.ids.length - 1]) }]
      : [];
    openMenu(kebab, linkMenu(link, extra));
  };
  bodyHead.append(kickerBtn, kebab);

  const h = document.createElement('h3');
  h.className = 'queue-title';
  h.id = 'queueFocusTitle';
  h.textContent = titleOf(link);
  const why = document.createElement('p');
  why.className = 'queue-why';
  why.textContent = planStep
    ? `${planStep.planTitle} · Step ${planStep.stepIndex} of ${planStep.stepTotal}: ${planStep.stepText}`
    : whyNow(link, Date.now(), APP_CONFIG.revisitMinAgeDays);
  body.append(bodyHead, h, why);
  const desc = (link.note || link.sharedText || '').trim();
  if (desc && desc !== link.title) {
    const p = document.createElement('p');
    p.className = 'queue-desc';
    p.textContent = desc;
    body.appendChild(p);
  }
  if (link.tags.length) {
    const tags = document.createElement('ul');
    tags.className = 'queue-tags';
    tags.setAttribute('aria-label', 'Tags');
    for (const t of link.tags.slice(0, 4)) {
      const li = document.createElement('li');
      li.textContent = '#' + t;
      tags.appendChild(li);
    }
    body.appendChild(tags);
  }

  const actions = document.createElement('div');
  actions.className = 'queue-actions';
  const done = button(started ? 'queue-start with-icon' : 'btn-ghost with-icon queue-done', 'done', () => void markDone(link, card, planStep));
  done.append('Done', svgIcon('check'));
  done.setAttribute('aria-keyshortcuts', 'D');
  const open = button(started ? 'btn-ghost queue-done' : 'queue-start', 'start', () => startLink(link));
  open.textContent = started ? 'Open again' : isVideo(link) ? 'Start watching' : 'Start reading';
  // Once it's been opened, Done is the main thing to do.
  if (started) actions.append(done, open); else actions.append(open, done);
  body.appendChild(actions);
  card.append(media, body);
  swipeToDone(card, wrap, hint, link);
  cursorGlow(card);
  wrap.append(bg, card);
  return wrap;
}

function nextCard(link: Link, i: number): HTMLLIElement {
  const li = itemShell('li', link, 'queue-card');
  li.style.setProperty('--i', String(i + 1));
  li.draggable = true;
  li.addEventListener('dragstart', (e) => {
    dragId = link.id;
    e.dataTransfer?.setData('text/plain', link.url);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
    li.classList.add('is-dragging');
  });
  li.addEventListener('dragend', () => { dragId = null; li.classList.remove('is-dragging'); });
  // The preview sits outside the button (a button may only hold text-level
  // content); tapping anywhere on the card still opens the link.
  const open = button('queue-card-open', 'start', () => startLink(link));
  const t = document.createElement('span');
  t.className = 'queue-card-title';
  t.textContent = titleOf(link);
  const meta = document.createElement('span');
  meta.className = 'queue-meta';
  const ago = document.createElement('span');
  ago.textContent = relativeTime(link.createdAt);
  meta.append(folderLine(link, 'queue-folder'), ago);
  open.append(t, meta);
  li.onclick = (e) => { if (!(e.target as Element).closest('button')) startLink(link); };
  const done = button('queue-card-done', 'done', () => void markDone(link, li));
  done.append(svgIcon('check'));
  done.setAttribute('aria-label', 'Mark ' + titleOf(link) + ' as done');
  done.setAttribute('aria-keyshortcuts', 'D');
  li.append(visual(link), open, done);
  return li;
}

function strip(done: number, total: number): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'queue-progress';
  const bar = document.createElement('div');
  bar.className = 'queue-strip';
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-label', 'Today\'s queue');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', String(total));
  bar.setAttribute('aria-valuenow', String(done));
  bar.setAttribute('aria-valuetext', done + ' of ' + total + ' done today');
  const grew = shownDone?.day === today() && done > shownDone.n;
  for (let i = 0; i < total; i++) {
    const seg = document.createElement('span');
    seg.className = 'queue-seg' + (i < done ? ' is-done' : '') + (grew && i === done - 1 ? ' is-new' : '');
    bar.appendChild(seg);
  }
  const label = document.createElement('p');
  label.className = 'queue-count';
  label.setAttribute('aria-hidden', 'true'); // the progressbar already says it
  label.textContent = done + ' of ' + total + ' done today';
  wrap.append(bar, label);
  return wrap;
}

function restingState(title: string, text: string, cls = '', cta?: { label: string; onClick: () => void }): HTMLElement {
  const box = document.createElement('div');
  box.className = 'empty queue-rest ' + cls;
  const art = document.createElement('div');
  art.className = 'empty-illustration';
  art.appendChild(svgIcon('flame'));
  const t = document.createElement('h3');
  t.className = 'empty-title';
  t.tabIndex = -1; // focus lands here after the last Done
  t.textContent = title;
  const p = document.createElement('p');
  p.textContent = text;
  box.append(art, t, p);
  if (cta) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-ghost';
    btn.textContent = cta.label;
    btn.onclick = cta.onClick;
    box.appendChild(btn);
  }
  return box;
}

function skeleton(): HTMLElement {
  const box = document.createElement('div');
  box.className = 'queue-skeleton';
  box.setAttribute('aria-hidden', 'true');
  box.innerHTML = '<div class="queue-skel queue-skel-focus"></div><div class="queue-skel-row">'
    + '<div class="queue-skel"></div>'.repeat(4) + '</div>';
  return box;
}

function offlineNote(): HTMLElement {
  const p = document.createElement('p');
  p.className = 'queue-offline';
  p.append(svgIcon('cloud'), 'You\'re offline. Links need a connection to open.'
    + (currentUser() ? ' Done items sync when you\'re back.' : ''));
  return p;
}

function keysHint(): HTMLElement {
  const p = document.createElement('p');
  p.className = 'queue-keys';
  p.innerHTML = '<span><kbd>J</kbd> <kbd>K</kbd> move</span><span><kbd>Enter</kbd> open</span><span><kbd>D</kbd> done</span>'
    + '<span><kbd>U</kbd> undo</span><span><kbd>Shift</kbd> <kbd>J</kbd> <kbd>K</kbd> reorder</span>';
  return p;
}

function sectionTitle(text: string, tag: 'h2' | 'h3' = 'h2'): HTMLElement {
  const h = document.createElement(tag);
  h.className = 'section-title';
  h.textContent = text;
  return h;
}

type FocusMemo = { id: string | null; part: string } | null;

/** Which control had focus inside the queue, so a re-render can put it back. */
function focusMemo(listEl: HTMLElement): FocusMemo {
  if (focusId) return { id: focusId, part: 'start' };
  if (focusNext) { focusNext = false; return { id: null, part: 'start' }; }
  const a = document.activeElement as HTMLElement | null;
  if (!a || !listEl.contains(a)) return null;
  return { id: a.closest<HTMLElement>('[data-qid]')?.dataset.qid ?? null, part: a.dataset.part || 'start' };
}

function restoreFocus(listEl: HTMLElement, memo: FocusMemo): void {
  focusId = null;
  if (!memo) return;
  const item = memo.id ? listEl.querySelector<HTMLElement>('[data-qid="' + memo.id + '"]') : null;
  const target = item?.querySelector<HTMLElement>('[data-part="' + memo.part + '"]')
    ?? item?.querySelector<HTMLElement>('[data-part="start"]')
    // The item left (done): carry on with the new focus card, or the cleared message.
    ?? listEl.querySelector<HTMLElement>('.queue-focus .queue-actions > :first-child, .queue-rest .empty-title');
  target?.focus({ preventScroll: true });
}

// The same words as in index.html, so a first visit doesn't change under the reader.
const PITCH = 'Save what you find, and actually come back to it';
const PITCH_MORE = 'Keep links from Instagram, TikTok, YouTube and the rest of the web in one place. Free, works offline, and no account needed.';

function renderQueue(listEl: HTMLElement): void {
  const first = currentUser()?.name?.trim().split(/\s+/)[0];
  const empty = store.liveLinks().length === 0;
  const firstVisit = empty && !currentUser();
  byId('folderTitle').textContent = firstVisit ? PITCH : first ? 'Hey ' + first + '!' : 'Hey there!';
  if (empty) {
    // #appOverview (list.ts) takes the queue's place until there is something to pick from.
    byId('folderCount').textContent = firstVisit ? PITCH_MORE : 'Save your first link and it shows up in your Daily Queue.';
    listEl.replaceChildren();
    return;
  }
  const n = currentStreak(streak, today());
  const pill = document.createElement('span');
  pill.className = 'streak-pill' + (loaded && shownStreak >= 0 && n > shownStreak ? ' is-up' : '');
  pill.append(svgIcon('flame'), streakText());
  byId('folderCount').replaceChildren(pill);
  if (loaded) shownStreak = n;

  const prevSkeleton = listEl.querySelector<HTMLElement>('.queue-skeleton');
  const memo = focusMemo(listEl);
  listEl.replaceChildren();
  const section = document.createElement('section');
  section.className = 'queue' + (entering ? ' is-entering' : '');
  section.setAttribute('aria-labelledby', 'queueHeading');
  const head = document.createElement('div');
  head.className = 'queue-head';
  const h2 = sectionTitle('Daily Queue');
  h2.id = 'queueHeading';
  head.appendChild(h2);
  section.appendChild(head);
  listEl.appendChild(section);

  if (!loaded) {
    section.setAttribute('aria-busy', 'true');
    section.appendChild(skeleton());
    return;
  }
  entering = false;

  const items = ensureToday().ids.map((id) => store.link(id)).filter((l): l is Link => !!l);
  const planFocus = activePlanFocus();
  const planLink = planFocus ? store.link(planFocus.linkId) : undefined;
  let left = items.filter((l) => l.status !== 'done');
  if (planFocus && planLink && planLink.status !== 'done') {
    left = [planLink, ...left.filter((l) => l.id !== planLink.id)];
  }
  const done = items.filter((l) => l.status === 'done').length;
  if (items.length) head.appendChild(strip(done, items.length));
  if (!navigator.onLine) section.appendChild(offlineNote());

  if (!items.length) {
    section.appendChild(restingState('All caught up', 'You\'ve finished every save. New ones show up here.', '', { label: 'Browse Library', onClick: () => go('all') }));
  } else if (!left.length) {
    const days = currentStreak(streak, today());
    const just = shownDone?.day === today() && shownDone.n < items.length;
    const streakLine = days > 1 ? 'Your streak is now ' + days + ' days. ' : days ? 'That starts your streak. ' : '';
    const rest = restingState('That\'s today\'s five', streakLine + 'New picks tomorrow.', 'queue-complete' + (just ? ' is-new' : ''), { label: 'Browse Library', onClick: () => go('all') });
    section.appendChild(rest);
    if (just) confetti(rest.querySelector('.empty-illustration')!);
  } else {
    const focusPlan = planFocus && left[0].id === planFocus.linkId ? planFocus : null;
    section.appendChild(focusCard(left[0], left.length, focusPlan));
    if (left.length > 1) {
      section.appendChild(sectionTitle('Up next', 'h3'));
      const ul = document.createElement('ul');
      ul.className = 'queue-next';
      ul.append(...left.slice(1).map(nextCard));
      section.appendChild(ul);
      initCarouselDepth(ul);
    }
    section.appendChild(keysHint());
  }
  shownDone = { day: today(), n: done };
  restoreFocus(listEl, memo);
  handoffFromSkeleton(section, prevSkeleton);
}

// ---- Keyboard: J/K move, Enter opens, D done, U undo, Shift+J/K reorder ----

function typingOrBlocked(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement;
  return e.ctrlKey || e.metaKey || e.altKey || t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)
    || !!document.querySelector('.modal-backdrop.show, .dropdown-menu:not(.is-closing)');
}

function onKey(e: KeyboardEvent): void {
  if (view.mode !== 'queue' || typingOrBlocked(e)) return;
  const key = e.key.toLowerCase();
  if (key === 'u' && undoLast && Date.now() < undoLast.until) { undoLast.fn(); hideToast(); e.preventDefault(); return; }
  const items = [...document.querySelectorAll<HTMLElement>('.queue [data-qid]')];
  if (!items.length || busy) return;
  const cur = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-qid]') ?? null;
  const idx = cur ? items.indexOf(cur) : -1;
  const at = (i: number) => items[Math.max(0, Math.min(items.length - 1, i))];
  if (key === 'j' || key === 'k') {
    const step = key === 'j' ? 1 : -1;
    if (e.shiftKey && cur) { const target = at(idx + step); if (target !== cur) moveCard(cur.dataset.qid!, target.dataset.qid!); }
    else at(idx < 0 ? 0 : idx + step).querySelector<HTMLElement>('[data-part="start"]')?.focus();
  } else if (key === 'd') {
    (cur ?? items[0]).querySelector<HTMLElement>('[data-part="done"]')?.click();
  } else if (key === 'enter' && !(e.target as Element).closest('button, a')) {
    (cur ?? items[0]).querySelector<HTMLElement>('[data-part="start"]')?.click();
  } else return;
  e.preventDefault();
}

export function initQueue(): void {
  addListOverride((listEl) => {
    if (view.mode !== 'queue') { entering = true; return false; }
    renderQueue(listEl);
    return true;
  });
  onAccountChange(() => { if (view.mode === 'queue') renderMain(); });
  onAiModeChange((m) => {
    if (m === 'on') {
      smartAttemptedDay = null;
      if (loaded) maybeUpgradeSmart(today());
    }
  });
  document.addEventListener('keydown', onKey);
  const rerender = () => { if (view.mode === 'queue') renderMain(); };
  window.addEventListener('online', rerender);
  window.addEventListener('offline', rerender);
  void Promise.all([
    store.db.getMeta<DailyQueue>(QUEUE_META_KEY),
    store.db.getMeta<Streak>(STREAK_META_KEY),
    store.db.getMeta<string | null>(ACTIVE_PLAN_META_KEY),
  ]).then(([q, s, ap]) => {
    queue = q ?? null;
    streak = s;
    initialActivePlanId = ap ?? null;
    loaded = true;
    if (view.mode === 'queue') renderMain();
  });
  // Another tab's order, streak or pinned plan. A change made here while reading is newer, so it stays.
  store.onMeta(QUEUE_META_KEY, () => {
    const before = queue;
    void store.db.getMeta<DailyQueue>(QUEUE_META_KEY).then((q) => {
      if (!q || queue !== before) return;
      queue = q;
      userReorderedToday = true; // smart picks must not replace that order
      rerender();
    }).catch(() => {});
  });
  store.onMeta(STREAK_META_KEY, () => {
    const before = streak;
    void store.db.getMeta<Streak>(STREAK_META_KEY).then((s) => {
      if (streak !== before) return;
      streak = s;
      rerender();
    }).catch(() => {});
  });
  store.onMeta(ACTIVE_PLAN_META_KEY, () => { initialActivePlanId = null; });
}
