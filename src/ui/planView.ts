import { AI_CONFIG } from '@shared/config.ts';
import { aiMode, ownKeyReady } from '../ai/access';
import { aiErrorMessage, ownKeyCall } from '../ai/client';
import { showAiNoticeOnce } from '../ai/notice';
import { uid } from '../data/ids';
import { cut } from '../data/limits';
import { ACTIVE_PLAN_META_KEY } from '../data/queue';
import { store } from '../data/store';
import type { Folder, Link, Plan } from '../data/types';
import { displayTitle } from '../data/urlMeta';
import { aiLabel, requireOwnKey } from './aiUi';
import { confirmDialog } from './confirmDialog';
import { plural, svgIcon } from './dom';
import { collapseAndRemove, handoffFromSkeleton } from './interactions';
import { addHeaderExtra, addListOverride, fallbackCopy, openLink } from './list';
import { addFolderMenuItems } from './nav';
import { showToast } from './toast';
import { go, renderMain, view } from './view';

// Folder -> plan: a checklist saved to `plans`, shown in a Plan tab of the
// folder view. Works for free as a manual checklist, or upgraded with AI into
// a synthesized step-by-step plan. Ticks sync like any other edit, and a plan
// can be pinned to feed its next step straight into the Daily Queue.

/** Folder whose Plan tab is open (null = Links tab). */
let planTabFor: string | null = null;
const generating = new Set<string>();
let activePlanId: string | null = null;

export function getActivePlanId(): string | null { return activePlanId; }

export async function setActivePlanId(id: string | null): Promise<void> {
  activePlanId = id;
  await store.db.setMeta(ACTIVE_PLAN_META_KEY, id).catch(() => {});
  renderMain();
}

const folderLinks = (folderId: string): Link[] =>
  store.liveLinks().filter((l) => l.folderId === folderId).sort((a, b) => b.createdAt - a.createdAt);
const currentPlan = (folderId: string): Plan | undefined =>
  store.livePlans().filter((p) => p.folderId === folderId).sort((a, b) => b.updatedAt - a.updatedAt)[0];

/** Free, deterministic checklist from the folder's saves (no AI key needed). */
export function createManualPlan(folder: Folder): void {
  const links = folderLinks(folder.id);
  if (links.length < 2) { showToast('A checklist needs at least 2 links in the folder.', false); return; }
  const unread = links.filter((l) => l.status !== 'done').reverse();
  const source = (unread.length >= 2 ? unread : [...links].reverse()).slice(0, 15);
  const existing = currentPlan(folder.id);
  const now = Date.now();
  if (existing) store.softDelete('plans', [existing.id]);
  store.write('plans', [{
    id: uid(),
    folderId: folder.id,
    title: folder.name + ' checklist',
    summary: `Ordered from your ${plural(source.length, 'save')} in ${folder.name}. Tick off each step or add your own below.`,
    model: 'manual',
    items: source.map((l) => ({
      id: uid(),
      text: 'Go through ' + cut(displayTitle(l), 100),
      done: l.status === 'done',
      linkIds: [l.id],
    })),
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  }]);
  if (view.mode !== 'folder' || view.folderId !== folder.id) go('folder', folder.id);
  planTabFor = folder.id;
  renderMain();
  showToast('Checklist created', true);
}

export async function makePlan(folder: Folder, confirmReplace = true): Promise<void> {
  if (!requireOwnKey('make AI plans')) return;
  let links = folderLinks(folder.id);
  if (links.length < 2) { showToast('A plan needs at least 2 links in the folder.', false); return; }
  const existing = currentPlan(folder.id);
  if (existing && confirmReplace) {
    const ok = await confirmDialog({
      title: 'Replace this plan?',
      message: 'Generating a new AI plan for "' + folder.name + '" will replace your current checklist.',
      detail: 'Any ticked steps on the current plan will be lost.',
      confirmLabel: 'Replace plan',
      danger: true,
    });
    if (!ok) return;
    links = folderLinks(folder.id); // the saves may have changed while the question was open
    if (links.length < 2) return;
  }
  if (generating.has(folder.id)) return;

  showAiNoticeOnce();
  if (view.mode !== 'folder' || view.folderId !== folder.id) go('folder', folder.id);
  generating.add(folder.id);
  planTabFor = folder.id;
  renderMain();
  try {
    const { plan, model } = await ownKeyCall('plan', {
      input: {
        folder: folder.name,
        links: links.slice(0, AI_CONFIG.maxPlanLinks).map((l) => ({
          id: l.id, title: l.title, note: l.note, caption: l.sharedText, url: l.url, platform: l.platform,
        })),
      },
    });
    if (!plan.items.length) throw new Error('The plan came back empty.');
    const now = Date.now();
    const wasPinned = existing && activePlanId === existing.id;
    if (existing) store.softDelete('plans', [existing.id]);
    const created = store.write('plans', [{
      id: uid(), folderId: folder.id, title: plan.title, summary: plan.summary, model,
      items: plan.items.map((it) => ({ id: uid(), text: it.text, done: false, linkIds: it.link_ids })),
      createdAt: now, updatedAt: now, deletedAt: null,
    }])[0];
    if (wasPinned && created) void setActivePlanId(created.id);
  } catch (e) {
    showToast('Couldn\'t make a plan - ' + aiErrorMessage(e), false, undefined, 5000);
  } finally {
    generating.delete(folder.id);
    renderMain();
  }
}

function planAsText(plan: Plan): string {
  const lines = [plan.title, '', plan.summary, ''];
  plan.items.forEach((it, i) => {
    lines.push((it.done ? '☑ ' : '☐ ') + (i + 1) + '. ' + it.text);
    for (const id of it.linkIds) {
      const l = store.link(id);
      if (l) lines.push('   - ' + displayTitle(l) + ' - ' + l.url);
    }
  });
  return lines.join('\n').trim() + '\n';
}

function copyText(text: string): void {
  const done = () => showToast('Plan copied', true);
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
  else fallbackCopy(text, done);
}

async function sharePlan(plan: Plan): Promise<void> {
  const text = planAsText(plan);
  if (navigator.share) {
    try { await navigator.share({ title: plan.title, text }); return; } catch (e) {
      if ((e as Error)?.name === 'AbortError') return;
    }
  }
  copyText(text);
}

export function togglePlanItem(planId: string, itemId: string, done: boolean): void {
  const cur = store.plans.get(planId);
  if (!cur) return;
  store.write('plans', [{ ...cur, items: cur.items.map((it) => (it.id === itemId ? { ...it, done } : it)) }]);
}

function addPlanStep(plan: Plan, text: string): void {
  const clean = text.trim();
  if (!clean) return;
  const cur = store.plans.get(plan.id);
  if (!cur) return;
  store.write('plans', [{ ...cur, items: [...cur.items, { id: uid(), text: clean, done: false, linkIds: [] }] }]);
}

function removePlanStep(plan: Plan, itemId: string): void {
  const cur = store.plans.get(plan.id);
  if (!cur || cur.items.length <= 1) {
    showToast('A plan needs at least 1 step.', false);
    return;
  }
  const prevItems = cur.items;
  const nextItems = prevItems.filter((it) => it.id !== itemId);
  if (nextItems.length === prevItems.length) return;
  store.write('plans', [{ ...cur, items: nextItems }]);
  showToast('Step removed', true, () => {
    const latest = store.plans.get(plan.id);
    if (latest) store.write('plans', [{ ...latest, items: prevItems }]);
  });
}

function skeleton(): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'plan plan-skeleton';
  wrap.setAttribute('aria-busy', 'true');
  const status = document.createElement('p');
  status.className = 'plan-summary';
  status.setAttribute('role', 'status');
  status.textContent = 'Making a plan from this folder… you can keep using the app.';
  wrap.appendChild(status);
  for (let i = 0; i < 6; i++) {
    const bar = document.createElement('div');
    bar.className = 'skeleton-bar';
    bar.style.width = (60 + ((i * 37) % 35)) + '%';
    wrap.appendChild(bar);
  }
  return wrap;
}

function renderPlan(listEl: HTMLElement, folder: Folder): void {
  const prevSkeleton = listEl.querySelector<HTMLElement>('.plan-skeleton');
  const before = listEl.querySelector<HTMLInputElement>('.plan-add-step input');
  const typing = before && before === document.activeElement;
  listEl.replaceChildren();
  if (generating.has(folder.id)) { listEl.appendChild(skeleton()); return; }
  const plan = currentPlan(folder.id);
  if (!plan) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    const t = document.createElement('p');
    t.className = 'empty-title';
    t.textContent = 'Turn this folder into a plan';
    const p = document.createElement('p');
    const ready = ownKeyReady();
    p.textContent = ready
      ? 'Use AI to turn these saves into an ordered step-by-step plan, or start a free manual checklist right away.'
      : 'Start a free manual checklist from these saves right now'
        + (aiMode() === 'unavailable' ? '.' : aiMode() === 'guest' ? ', or sign in and add your free Gemini key to get a step-by-step plan.'
          : ', or use your own free Gemini key to get a step-by-step plan.');
    const row = document.createElement('div');
    row.className = 'empty-actions';
    const aiBtn = document.createElement('button');
    aiBtn.type = 'button';
    aiBtn.className = ready ? 'btn-primary empty-cta' : 'btn-ghost empty-cta';
    aiBtn.textContent = aiLabel('Make a plan with AI');
    aiBtn.onclick = () => void makePlan(folder, false);
    const manualBtn = document.createElement('button');
    manualBtn.type = 'button';
    manualBtn.className = ready ? 'btn-ghost empty-cta' : 'btn-primary empty-cta';
    manualBtn.textContent = 'Start free checklist';
    manualBtn.onclick = () => createManualPlan(folder);
    if (ready) row.append(aiBtn, manualBtn);
    else if (aiMode() === 'unavailable') row.append(manualBtn);
    else row.append(manualBtn, aiBtn);
    empty.append(t, p, row);
    listEl.appendChild(empty);
    return;
  }

  const section = document.createElement('section');
  section.className = 'plan';
  section.setAttribute('aria-labelledby', 'planTitle');
  const pinned = activePlanId === plan.id;

  const headCard = document.createElement('div');
  headCard.className = 'plan-head-card';
  const badgeRow = document.createElement('div');
  badgeRow.className = 'plan-badges';
  const sourceNote = document.createElement('span');
  sourceNote.className = 'plan-source';
  sourceNote.textContent = plan.model === 'manual' ? 'Manual checklist' : 'AI plan · ' + plan.model;
  badgeRow.appendChild(sourceNote);
  if (pinned) {
    const pinBadge = document.createElement('span');
    pinBadge.className = 'plan-pinned-pill';
    pinBadge.append(svgIcon('flame'), document.createTextNode('Focused in Daily Queue'));
    badgeRow.appendChild(pinBadge);
  }

  const h = document.createElement('h2');
  h.className = 'plan-title';
  h.id = 'planTitle';
  h.textContent = plan.title;
  const summary = document.createElement('p');
  summary.className = 'plan-summary';
  summary.textContent = plan.summary;
  const doneCount = plan.items.filter((i) => i.done).length;
  const pct = plan.items.length ? Math.round((doneCount / plan.items.length) * 100) : 0;
  const progressRow = document.createElement('div');
  progressRow.className = 'plan-progress-row';
  const progress = document.createElement('p');
  progress.className = 'plan-progress';
  progress.textContent = doneCount + ' of ' + plural(plan.items.length, 'step') + ' done';
  const pctEl = document.createElement('span');
  pctEl.className = 'plan-pct';
  pctEl.textContent = pct + '%';
  progressRow.append(progress, pctEl);

  const meter = document.createElement('div');
  meter.className = 'plan-meter';
  meter.setAttribute('role', 'progressbar');
  meter.setAttribute('aria-valuemin', '0');
  meter.setAttribute('aria-valuemax', String(plan.items.length));
  meter.setAttribute('aria-valuenow', String(doneCount));
  meter.setAttribute('aria-label', 'Plan progress');
  const fill = document.createElement('span');
  fill.style.transform = `scaleX(${plan.items.length ? doneCount / plan.items.length : 0})`;
  meter.appendChild(fill);
  headCard.append(badgeRow, h, summary, progressRow, meter);
  if (plan.items.length > 0 && doneCount === plan.items.length) {
    const doneNote = document.createElement('p');
    doneNote.className = 'plan-complete-note';
    doneNote.append(svgIcon('check'), document.createTextNode('All steps completed. Nice work finishing this folder plan.'));
    headCard.appendChild(doneNote);
  }

  const ol = document.createElement('ol');
  ol.className = 'plan-items';
  for (const it of plan.items) {
    const li = document.createElement('li');
    li.className = 'plan-item' + (it.done ? ' done' : '');
    const rowTop = document.createElement('div');
    rowTop.className = 'plan-step-row';
    const label = document.createElement('label');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = it.done;
    cb.onchange = () => togglePlanItem(plan.id, it.id, cb.checked);
    const text = document.createElement('span');
    text.textContent = it.text;
    label.append(cb, text);
    rowTop.appendChild(label);

    if (plan.items.length > 1) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'plan-step-del';
      delBtn.setAttribute('aria-label', 'Remove step: ' + it.text.slice(0, 40));
      delBtn.title = 'Remove step';
      delBtn.appendChild(svgIcon('x'));
      delBtn.onclick = () => collapseAndRemove(li, () => removePlanStep(plan, it.id));
      rowTop.appendChild(delBtn);
    }
    li.appendChild(rowTop);
    const chips = document.createElement('div');
    chips.className = 'plan-links';
    for (const id of it.linkIds) {
      const l = store.link(id);
      if (!l) continue;
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'plan-link-chip';
      chip.textContent = displayTitle(l).slice(0, 48);
      chip.title = 'Open: ' + displayTitle(l);
      chip.onclick = () => openLink(l);
      chips.appendChild(chip);
    }
    if (chips.children.length) li.appendChild(chips);
    ol.appendChild(li);
  }

  // Lightweight inline "+ Add step" form (no modal needed)
  const addForm = document.createElement('form');
  addForm.className = 'plan-add-step';
  const addInput = document.createElement('input');
  addInput.type = 'text';
  addInput.placeholder = 'Add a step…';
  addInput.setAttribute('aria-label', 'Add a step');
  addInput.autocomplete = 'off';
  addInput.maxLength = 300;
  addInput.dataset.plan = plan.id;
  const addBtn = document.createElement('button');
  addBtn.type = 'submit';
  addBtn.className = 'btn-ghost';
  addBtn.textContent = 'Add';
  addForm.onsubmit = (e) => {
    e.preventDefault();
    if (!addInput.value.trim()) return;
    addPlanStep(plan, addInput.value);
    addInput.value = '';
  };
  addForm.append(addInput, addBtn);

  const actions = document.createElement('div');
  actions.className = 'plan-actions';
  const act = (label: string, fn: () => void, cls = 'btn-ghost') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = label;
    b.onclick = fn;
    actions.appendChild(b);
  };
  act(pinned ? 'Focused in Daily Queue' : 'Focus in Daily Queue', () => {
    void setActivePlanId(pinned ? null : plan.id).then(() => {
      showToast(pinned ? 'Unpinned from Daily Queue' : 'Next step will lead your Daily Queue', true);
    });
  }, pinned ? 'btn-primary' : 'btn-ghost');
  if (aiMode() !== 'unavailable') act(aiLabel(plan.model === 'manual' ? 'Upgrade with AI' : 'Regenerate'), () => void makePlan(folder, true));
  act('Copy as text', () => copyText(planAsText(plan)));
  act('Share', () => void sharePlan(plan));
  act('Delete', async () => {
    const ok = await confirmDialog({
      title: 'Delete this plan?',
      message: 'The checklist will be removed. Your saved links stay untouched in the folder.',
      confirmLabel: 'Delete plan',
      danger: true,
    });
    if (!ok) return;
    if (activePlanId === plan.id) void setActivePlanId(null);
    store.softDelete('plans', [plan.id]);
    showToast('Plan deleted', true, () => store.restore('plans', [plan.id]));
  }, 'btn-ghost danger');

  section.append(headCard, ol, addForm, actions);
  listEl.appendChild(section);
  // Another tab or sync can redraw this while someone types.
  if (before?.dataset.plan === plan.id) {
    addInput.value = before.value;
    if (typing) {
      addInput.focus({ preventScroll: true });
      addInput.setSelectionRange(before.selectionStart, before.selectionEnd);
    }
  }
  handoffFromSkeleton(listEl, prevSkeleton);
}

/** Links | Plan tabs in the folder header. */
function tabs(container: HTMLElement): void {
  if (view.mode !== 'folder') { planTabFor = null; return; }
  const folder = store.folder(view.folderId);
  if (!folder || folder.isSystem) return;
  if (planTabFor && planTabFor !== folder.id) planTabFor = null;
  const hasPlan = !!currentPlan(folder.id) || generating.has(folder.id);
  if (!hasPlan && folderLinks(folder.id).length < 2) return;
  const seg = document.createElement('div');
  seg.className = 'segmented header-tabs';
  seg.setAttribute('role', 'tablist');
  seg.setAttribute('aria-label', 'Folder view');
  const options: Array<[string, boolean]> = [['Links', false], ['Plan', true]];
  options.forEach(([label, isPlan], idx) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('role', 'tab');
    const selected = (planTabFor === folder.id) === isPlan;
    b.setAttribute('aria-selected', String(selected));
    b.tabIndex = selected ? 0 : -1;
    b.textContent = label;
    b.onclick = () => { planTabFor = isPlan ? folder.id : null; renderMain(); };
    b.onkeydown = (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') return;
      e.preventDefault();
      const nextIdx = e.key === 'Home' ? 0 : e.key === 'End' ? options.length - 1
        : (idx + (e.key === 'ArrowRight' ? 1 : -1) + options.length) % options.length;
      planTabFor = options[nextIdx][1] ? folder.id : null;
      renderMain();
      setTimeout(() => document.querySelector<HTMLElement>('.header-tabs [aria-selected="true"]')?.focus());
    };
    seg.appendChild(b);
  });
  container.prepend(seg);
}

export function initPlans(): void {
  void store.db.getMeta<string | null>(ACTIVE_PLAN_META_KEY).then((id) => {
    activePlanId = id ?? null;
  }).catch(() => {});
  store.onMeta(ACTIVE_PLAN_META_KEY, () => void store.db.getMeta<string | null>(ACTIVE_PLAN_META_KEY).then((id) => {
    activePlanId = id ?? null;
    renderMain();
  }).catch(() => {}));
  addFolderMenuItems((folder) => {
    if (folder.isSystem || folderLinks(folder.id).length < 2) return [];
    const has = !!currentPlan(folder.id);
    return [{
      label: has ? 'Open plan' : 'Make a plan',
      onClick: () => {
        if (!has && !ownKeyReady()) {
          if (view.mode !== 'folder' || view.folderId !== folder.id) go('folder', folder.id);
          planTabFor = folder.id;
          renderMain();
          return;
        }
        if (!has) { void makePlan(folder, false); return; }
        if (view.mode !== 'folder' || view.folderId !== folder.id) go('folder', folder.id);
        planTabFor = folder.id;
        renderMain();
      },
    }];
  });
  addHeaderExtra(tabs);
  addListOverride((listEl) => {
    if (view.mode !== 'folder' || planTabFor !== view.folderId) return false;
    const folder = store.folder(view.folderId);
    if (!folder) return false;
    renderPlan(listEl, folder);
    return true;
  });
}
