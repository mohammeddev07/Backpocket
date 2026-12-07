import { byId, ICON_CHECK, svgIcon } from './dom';

export interface ToastAction { label: string; onClick: () => void }

let toastTimer: ReturnType<typeof setTimeout> | undefined;
let toastHoldMs = 2600;
let listenersBound = false;

function armToast(ms: number): void {
  clearTimeout(toastTimer);
  const el = byId('toast');
  el.classList.remove('is-paused');
  const bar = el.querySelector<HTMLElement>('.toast-progress-bar');
  if (bar) {
    bar.style.animation = 'none';
    void bar.getBoundingClientRect();
    bar.style.animation = '';
    bar.style.setProperty('--toast-ms', ms + 'ms');
  }
  toastTimer = setTimeout(hideToast, ms);
}

function pauseToast(): void {
  clearTimeout(toastTimer);
  byId('toast').classList.add('is-paused');
}

function bindToastInteractions(toastEl: HTMLElement): void {
  if (listenersBound) return;
  listenersBound = true;
  // Never vanish while the user is reading or aiming for Undo.
  const resume = () => { if (toastEl.classList.contains('show')) armToast(Math.min(toastHoldMs, 2600)); };
  toastEl.addEventListener('mouseenter', pauseToast);
  toastEl.addEventListener('focusin', pauseToast);
  toastEl.addEventListener('mouseleave', resume);
  toastEl.addEventListener('focusout', (e) => {
    if (!toastEl.contains(e.relatedTarget as Node | null)) resume();
  });

  // Touch: swipe down to dismiss the toast cleanly.
  let startY: number | null = null;
  toastEl.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch' || (e.target as Element).closest('button')) return;
    startY = e.clientY;
    pauseToast();
    toastEl.classList.add('is-dragging');
    toastEl.setPointerCapture(e.pointerId);
  });
  toastEl.addEventListener('pointermove', (e) => {
    if (startY === null) return;
    const dy = Math.max(0, e.clientY - startY);
    toastEl.style.transform = `translateX(-50%) translateY(${dy}px)`;
    toastEl.style.opacity = String(Math.max(0.25, 1 - dy / 90));
  });
  const end = (e: PointerEvent) => {
    if (startY === null) return;
    const dy = e.clientY - startY;
    startY = null;
    toastEl.classList.remove('is-dragging');
    if (dy > 28) {
      hideToast();
    } else {
      toastEl.style.transform = '';
      toastEl.style.opacity = '';
      resume();
    }
  };
  toastEl.addEventListener('pointerup', end);
  toastEl.addEventListener('pointercancel', end);
}

export function hideToast(): void {
  clearTimeout(toastTimer);
  const el = byId('toast');
  el.classList.remove('show', 'is-paused', 'is-dragging');
  el.style.transform = '';
  el.style.opacity = '';
}

/**
 * Shows a toast. Pass an undo function (v1 signature) or a list of actions
 * ("Undo", "Change"). Toasts with actions stay up longer, show a countdown bar,
 * can be dismissed manually or swiped away, and pause on hover/focus.
 */
export function showToast(msg: string, ok: boolean, actions?: (() => void) | ToastAction[], ms?: number): void {
  const toastEl = byId('toast');
  bindToastInteractions(toastEl);
  toastEl.replaceChildren();
  toastEl.classList.toggle('is-error', !ok);
  toastEl.setAttribute('role', ok ? 'status' : 'alert');
  toastEl.setAttribute('aria-live', ok ? 'polite' : 'assertive');

  if (ok) {
    const check = document.createElement('span');
    check.className = 'check';
    check.innerHTML = ICON_CHECK;
    toastEl.appendChild(check);
  } else {
    const warn = document.createElement('span');
    warn.className = 'warn';
    warn.appendChild(svgIcon('alert'));
    toastEl.appendChild(warn);
  }
  const text = document.createElement('span');
  text.className = 'toast-msg';
  text.textContent = msg;
  toastEl.appendChild(text);

  const list: ToastAction[] = typeof actions === 'function' ? [{ label: 'Undo', onClick: actions }] : (actions || []);
  for (const a of list) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-undo';
    btn.textContent = a.label;
    btn.onclick = () => { a.onClick(); hideToast(); };
    toastEl.appendChild(btn);
  }
  if (list.length > 0 || !ok) {
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'toast-close';
    close.setAttribute('aria-label', 'Dismiss notification');
    close.appendChild(svgIcon('x'));
    close.onclick = hideToast;
    toastEl.appendChild(close);
  }
  if (list.length > 0) {
    const track = document.createElement('span');
    track.className = 'toast-progress';
    track.setAttribute('aria-hidden', 'true');
    const bar = document.createElement('span');
    bar.className = 'toast-progress-bar';
    track.appendChild(bar);
    toastEl.appendChild(track);
  }

  toastEl.classList.toggle('has-actions', list.length > 0 || !ok);
  toastEl.style.transform = '';
  toastEl.style.opacity = '';
  toastEl.classList.add('show');
  toastHoldMs = ms ?? (list.length ? 6000 : ok ? 2600 : 4500);
  armToast(toastHoldMs);
}
