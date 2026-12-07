import { byId, ICON_CHECK, svgIcon } from './dom';

export interface ToastAction { label: string; onClick: () => void }

let toastTimer: ReturnType<typeof setTimeout> | undefined;
let toastHoldMs = 2600;
let listenersBound = false;

function armToast(ms: number): void {
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, ms);
}

function bindToastPause(toastEl: HTMLElement): void {
  if (listenersBound) return;
  listenersBound = true;
  // Never vanish while the user is reading or aiming for Undo.
  const pause = () => clearTimeout(toastTimer);
  const resume = () => { if (toastEl.classList.contains('show')) armToast(Math.min(toastHoldMs, 2600)); };
  toastEl.addEventListener('mouseenter', pause);
  toastEl.addEventListener('focusin', pause);
  toastEl.addEventListener('mouseleave', resume);
  toastEl.addEventListener('focusout', resume);
}

export function hideToast(): void {
  clearTimeout(toastTimer);
  byId('toast').classList.remove('show');
}

/**
 * Shows a toast. Pass an undo function (v1 signature) or a list of actions
 * ("Undo", "Change"). Toasts with actions stay up longer and pause on hover/focus.
 */
export function showToast(msg: string, ok: boolean, actions?: (() => void) | ToastAction[], ms?: number): void {
  const toastEl = byId('toast');
  bindToastPause(toastEl);
  toastEl.replaceChildren();
  toastEl.classList.toggle('is-error', !ok);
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
  toastEl.classList.toggle('has-actions', list.length > 0);
  toastEl.classList.add('show');
  toastHoldMs = ms ?? (list.length ? 6000 : ok ? 2600 : 4000);
  armToast(toastHoldMs);
}
