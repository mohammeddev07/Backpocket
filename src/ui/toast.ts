import { byId, ICON_CHECK, svgIcon } from './dom';

export interface ToastAction { label: string; onClick: () => void }

interface ToastEntry {
  id: number;
  el: HTMLElement;
  timer?: ReturnType<typeof setTimeout>;
  holdMs: number;
}

const MAX_STACK = 3;
let nextId = 1;
const stack: ToastEntry[] = [];
let listenersBound = false;
let stackPaused = false;

function layoutStack(): void {
  const host = byId('toast');
  host.classList.toggle('show', stack.length > 0);
  host.classList.toggle('is-stacked', stack.length > 1);
  // Compute expanded Y offsets from actual card heights so expanding never overlaps.
  let offset = 0;
  stack.forEach((entry, idx) => {
    entry.el.style.setProperty('--stack-i', String(idx));
    entry.el.style.setProperty('--stack-z', String(MAX_STACK - idx));
    entry.el.style.setProperty('--expand-y', `${-offset}px`);
    const h = entry.el.offsetHeight || 50;
    offset += h + 10;
  });
}

function armEntry(entry: ToastEntry, ms: number): void {
  clearTimeout(entry.timer);
  entry.el.classList.remove('is-paused');
  const bar = entry.el.querySelector<HTMLElement>('.toast-progress-bar');
  if (bar) {
    bar.style.animation = 'none';
    void bar.getBoundingClientRect();
    bar.style.animation = '';
    bar.style.setProperty('--toast-ms', ms + 'ms');
  }
  if (!stackPaused) {
    entry.timer = setTimeout(() => dismissEntry(entry.id), ms);
  }
}

function dismissEntry(id: number): void {
  const idx = stack.findIndex((e) => e.id === id);
  if (idx < 0) return;
  const [entry] = stack.splice(idx, 1);
  clearTimeout(entry.timer);
  entry.el.classList.add('is-leaving');
  layoutStack();
  setTimeout(() => entry.el.remove(), 220);
}

function pauseAll(): void {
  stackPaused = true;
  const host = byId('toast');
  host.classList.add('is-paused', 'is-expanded');
  for (const entry of stack) {
    clearTimeout(entry.timer);
    entry.el.classList.add('is-paused');
  }
  layoutStack();
}

function resumeAll(): void {
  stackPaused = false;
  const host = byId('toast');
  host.classList.remove('is-paused', 'is-expanded');
  for (const entry of stack) {
    armEntry(entry, Math.min(entry.holdMs, 2600));
  }
}

function bindToastInteractions(toastHost: HTMLElement): void {
  if (listenersBound) return;
  listenersBound = true;
  toastHost.addEventListener('mouseenter', pauseAll);
  toastHost.addEventListener('focusin', pauseAll);
  toastHost.addEventListener('mouseleave', resumeAll);
  toastHost.addEventListener('focusout', (e) => {
    if (!toastHost.contains(e.relatedTarget as Node | null)) resumeAll();
  });

  // Touch: swipe down on the front toast to dismiss it cleanly.
  let startY: number | null = null;
  toastHost.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch' || (e.target as Element).closest('button')) return;
    if (!stack.length) return;
    startY = e.clientY;
    pauseAll();
    toastHost.classList.add('is-dragging');
    toastHost.setPointerCapture(e.pointerId);
  });
  toastHost.addEventListener('pointermove', (e) => {
    if (startY === null || !stack[0]) return;
    const dy = Math.max(0, e.clientY - startY);
    stack[0].el.style.translate = `0px ${dy}px`;
    stack[0].el.style.opacity = String(Math.max(0.25, 1 - dy / 90));
  });
  const end = (e: PointerEvent) => {
    if (startY === null) return;
    const dy = e.clientY - startY;
    startY = null;
    toastHost.classList.remove('is-dragging');
    const front = stack[0];
    if (front) {
      front.el.style.translate = '';
      front.el.style.opacity = '';
      if (dy > 28) dismissEntry(front.id);
    }
    resumeAll();
  };
  toastHost.addEventListener('pointerup', end);
  toastHost.addEventListener('pointercancel', end);
}

export function hideToast(): void {
  while (stack.length) {
    const entry = stack.pop()!;
    clearTimeout(entry.timer);
    entry.el.remove();
  }
  stackPaused = false;
  const host = byId('toast');
  host.classList.remove('show', 'is-paused', 'is-dragging', 'is-stacked', 'is-expanded');
}

/**
 * Shows a toast in the notification stack. Multiple rapid notifications compress
 * into a layered pile and expand smoothly on hover or focus.
 */
export function showToast(msg: string, ok: boolean, actions?: (() => void) | ToastAction[], ms?: number): void {
  const host = byId('toast');
  bindToastInteractions(host);
  host.setAttribute('role', ok ? 'status' : 'alert');
  host.setAttribute('aria-live', ok ? 'polite' : 'assertive');

  const card = document.createElement('div');
  card.className = 'toast-card' + (ok ? '' : ' is-error');
  const id = nextId++;

  if (ok) {
    const check = document.createElement('span');
    check.className = 'check';
    check.innerHTML = ICON_CHECK;
    card.appendChild(check);
  } else {
    const warn = document.createElement('span');
    warn.className = 'warn';
    warn.appendChild(svgIcon('alert'));
    card.appendChild(warn);
  }
  const text = document.createElement('span');
  text.className = 'toast-msg';
  text.textContent = msg;
  card.appendChild(text);

  const list: ToastAction[] = typeof actions === 'function' ? [{ label: 'Undo', onClick: actions }] : (actions || []);
  for (const a of list) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-undo';
    btn.textContent = a.label;
    btn.onclick = () => { a.onClick(); dismissEntry(id); };
    card.appendChild(btn);
  }
  if (list.length > 0 || !ok) {
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'toast-close';
    close.setAttribute('aria-label', 'Dismiss notification');
    close.appendChild(svgIcon('x'));
    close.onclick = () => dismissEntry(id);
    card.appendChild(close);
  }
  if (list.length > 0) {
    const track = document.createElement('span');
    track.className = 'toast-progress';
    track.setAttribute('aria-hidden', 'true');
    const bar = document.createElement('span');
    bar.className = 'toast-progress-bar';
    track.appendChild(bar);
    card.appendChild(track);
  }

  card.classList.toggle('has-actions', list.length > 0 || !ok);
  host.appendChild(card);

  const holdMs = ms ?? (list.length ? 6000 : ok ? 2600 : 4500);
  const entry: ToastEntry = { id, el: card, holdMs };
  stack.unshift(entry);
  while (stack.length > MAX_STACK) {
    const oldest = stack.pop()!;
    clearTimeout(oldest.timer);
    oldest.el.remove();
  }

  layoutStack();
  armEntry(entry, holdMs);
}
