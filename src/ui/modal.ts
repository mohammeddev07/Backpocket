// Dialog accessibility: stacked focus trap, Escape-to-close, focus restoration.
// Watches each backdrop's own 'show' class rather than wrapping every
// open/close call site, so it covers every modal (and bottom sheet) uniformly.
// Only the topmost open modal handles Escape and Tab trapping, so opening a
// child sheet (e.g. Folder Picker from Save Sheet) never closes both at once.

import { settled } from './motion';

const closeHooks = new WeakMap<HTMLElement, () => void>();
const modalStack: HTMLElement[] = [];

function pushModal(backdrop: HTMLElement): void {
  const idx = modalStack.indexOf(backdrop);
  if (idx >= 0) modalStack.splice(idx, 1);
  modalStack.push(backdrop);
}

function removeModal(backdrop: HTMLElement): void {
  const idx = modalStack.indexOf(backdrop);
  if (idx >= 0) modalStack.splice(idx, 1);
}

function isTopModal(backdrop: HTMLElement): boolean {
  return modalStack[modalStack.length - 1] === backdrop;
}

export function setupModalA11y(modalBackdrop: HTMLElement): void {
  const dialog = modalBackdrop.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]');
  if (!dialog) return;
  dialog.tabIndex = -1; // guarantees a focusable fallback even if empty
  let lastFocused: Element | null = null;

  function getFocusable(): HTMLElement[] {
    return Array.from(dialog!.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
    )).filter((el) => el.offsetParent !== null);
  }

  function onKeydown(e: KeyboardEvent) {
    if (!isTopModal(modalBackdrop)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeModal(modalBackdrop);
      return;
    }
    if (e.key === 'Tab') {
      const items = getFocusable();
      if (items.length === 0) return;
      const first = items[0], last = items[items.length - 1];
      if (!dialog!.contains(document.activeElement)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); return; }
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  }

  new MutationObserver(() => {
    if (modalBackdrop.classList.contains('show')) {
      if (lastFocused) return; // already open (class list changed for another reason)
      lastFocused = document.activeElement;
      pushModal(modalBackdrop);
      document.addEventListener('keydown', onKeydown, true);
      setTimeout(() => {
        if (!isTopModal(modalBackdrop)) return;
        const auto = dialog.querySelector<HTMLElement>('[autofocus]');
        (auto && auto.offsetParent !== null ? auto : getFocusable()[0] || dialog).focus();
      }, 50);
    } else {
      removeModal(modalBackdrop);
      document.removeEventListener('keydown', onKeydown, true);
      if (lastFocused instanceof HTMLElement && document.contains(lastFocused)) lastFocused.focus();
      lastFocused = null;
    }
  }).observe(modalBackdrop, { attributes: true, attributeFilter: ['class'] });

  // Backdrop click closes only if this modal is currently on top.
  modalBackdrop.addEventListener('click', (e) => { if (e.target === modalBackdrop && isTopModal(modalBackdrop)) closeModal(modalBackdrop); });
}

/** Open dialogs, oldest first. Unlike modalStack this is right at once, not after the observers ran. */
const open: HTMLElement[] = [];
let openHook: (count: number) => void = () => {};
/** Tells the browser history about each dialog that opens. */
export function onModalOpen(fn: (count: number) => void): void { openHook = fn; }
export const openModalCount = () => open.length;
export function closeTopModal(): void { const top = open.at(-1); if (top) closeModal(top); }

export function openModal(backdrop: HTMLElement): void {
  if (!open.includes(backdrop)) { open.push(backdrop); openHook(open.length); }
  backdrop.classList.remove('is-closing');
  backdrop.classList.add('show');
}

/** Registers cleanup to run whenever this modal closes (button, Escape or backdrop). */
export function onModalClose(backdrop: HTMLElement, fn: () => void): void {
  closeHooks.set(backdrop, fn);
}

export function closeModal(backdrop: HTMLElement): void {
  if (!backdrop.classList.contains('show')) return;
  open.splice(open.indexOf(backdrop), 1);
  // Closed at once for focus, keys and tabs. .is-closing only keeps it painted
  // (and out of reach) while it animates away; see app.css.
  backdrop.classList.replace('show', 'is-closing');
  void settled(backdrop, false).then(() => backdrop.classList.remove('is-closing'));
  closeHooks.get(backdrop)?.();
}
