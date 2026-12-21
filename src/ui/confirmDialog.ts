import { byId } from './dom';
import { closeModal, onModalClose, openModal } from './modal';

// Reusable in-app confirmation dialog (replaces jarring native window.confirm).
// Gives destructive actions an explicit verb, clear impact summary, and safe
// default focus on Cancel so accidental Enter/Space never deletes data.

export interface ConfirmOptions {
  title: string;
  message: string;
  detail?: string;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
}

let resolver: ((ok: boolean) => void) | null = null;
let initialized = false;

function settle(ok: boolean): void {
  const res = resolver;
  resolver = null;
  closeModal(byId('confirmModal'));
  res?.(ok);
}

export function initConfirmDialog(): void {
  if (initialized) return;
  initialized = true;
  const modal = byId('confirmModal');
  onModalClose(modal, () => {
    if (resolver) {
      const res = resolver;
      resolver = null;
      res(false);
    }
  });
  byId('confirmCancelBtn').onclick = () => settle(false);
  byId('confirmOkBtn').onclick = () => settle(true);
}

/** Shows a themed modal dialog and resolves to true when confirmed, false otherwise. */
export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  initConfirmDialog();
  if (resolver) settle(false);

  byId('confirmTitle').textContent = opts.title;
  byId('confirmIcon').hidden = !opts.danger;
  byId('confirmMessage').textContent = opts.message;
  const detail = byId('confirmDetail');
  detail.hidden = !opts.detail;
  detail.textContent = opts.detail || '';

  const cancelBtn = byId<HTMLButtonElement>('confirmCancelBtn');
  const okBtn = byId<HTMLButtonElement>('confirmOkBtn');
  cancelBtn.textContent = opts.cancelLabel || 'Cancel';
  okBtn.textContent = opts.confirmLabel;
  okBtn.className = opts.danger ? 'btn-danger' : 'btn-primary';

  // For destructive actions, focus Cancel first so accidental Enter is safe.
  cancelBtn.toggleAttribute('autofocus', !!opts.danger);
  okBtn.toggleAttribute('autofocus', !opts.danger);

  openModal(byId('confirmModal'));
  return new Promise((resolve) => { resolver = resolve; });
}
