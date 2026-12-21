import { reducedMotion } from './motion';

export interface MagneticOffset {
  x: number;
  y: number;
  labelX: number;
  labelY: number;
}

const MAGNETIC_SELECTOR = [
  '.btn-island',
  '.tab-add',
  '.save-cta',
  '.queue-start',
  '.btn-primary',
  '.btn-danger',
  '.btn-ghost',
  '.btn-google',
  '.theme-toggle',
  '.me-btn',
  '.icon-btn:not(.small)',
].join(', ');

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

/**
 * Computes magnetic lean offsets for a button and its inner label.
 * `currentOffset` is subtracted from `rect` so the resting center stays stable
 * while the button is already translated.
 */
export function computeMagneticPull(
  cursor: { x: number; y: number },
  rect: { left: number; top: number; width: number; height: number },
  currentOffset: { x: number; y: number } = { x: 0, y: 0 },
): MagneticOffset {
  if (rect.width <= 0 || rect.height <= 0) {
    return { x: 0, y: 0, labelX: 0, labelY: 0 };
  }
  const restCx = rect.left + rect.width / 2 - currentOffset.x;
  const restCy = rect.top + rect.height / 2 - currentOffset.y;
  const nx = clamp((cursor.x - restCx) / (rect.width / 2), -1, 1);
  const ny = clamp((cursor.y - restCy) / (rect.height / 2), -1, 1);

  const maxX = clamp(rect.width * 0.08, 3.5, 7);
  const maxY = clamp(rect.height * 0.14, 3.5, 6);
  const x = Math.round(nx * maxX * 100) / 100;
  const y = Math.round(ny * maxY * 100) / 100;
  // Label leans further in the same direction inside the already-translated button.
  const labelX = Math.round(x * 0.65 * 100) / 100;
  const labelY = Math.round(y * 0.65 * 100) / 100;
  return { x, y, labelX, labelY };
}

/** Wraps bare text nodes inside a magnetic button so CSS can translate the label independently. */
function ensureMagneticLabels(el: HTMLElement): void {
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE && node.textContent && node.textContent.trim().length > 0) {
      const span = document.createElement('span');
      span.className = 'mag-label';
      node.parentNode?.insertBefore(span, node);
      span.appendChild(node);
    }
  }
}

function isDisabled(el: HTMLElement): boolean {
  return (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true';
}

function applyOffset(el: HTMLElement, offset: MagneticOffset): void {
  el.style.setProperty('--mag-x', `${offset.x}px`);
  el.style.setProperty('--mag-y', `${offset.y}px`);
  el.style.setProperty('--mag-lx', `${offset.labelX}px`);
  el.style.setProperty('--mag-ly', `${offset.labelY}px`);
}

function releaseMagnetic(el: HTMLElement | null): void {
  if (!el) return;
  el.classList.remove('is-magnetic');
  applyOffset(el, { x: 0, y: 0, labelX: 0, labelY: 0 });
}

/**
 * Enables delegated magnetic hover on prominent buttons (fine pointers only,
 * automatically respects `prefers-reduced-motion` and works on dynamically rendered controls).
 */
export function initMagneticButtons(): void {
  let activeEl: HTMLElement | null = null;
  let activeOffset = { x: 0, y: 0 };

  const clear = () => {
    releaseMagnetic(activeEl);
    activeEl = null;
    activeOffset = { x: 0, y: 0 };
  };

  document.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse' || reducedMotion()) {
      if (activeEl) clear();
      return;
    }
    const candidate = (e.target as Element | null)?.closest<HTMLElement>(MAGNETIC_SELECTOR) ?? null;
    const next = candidate && !isDisabled(candidate) ? candidate : null;

    if (next !== activeEl) {
      releaseMagnetic(activeEl);
      activeEl = next;
      activeOffset = { x: 0, y: 0 };
      if (activeEl) {
        ensureMagneticLabels(activeEl);
        activeEl.classList.add('is-magnetic-ready', 'is-magnetic');
      }
    }

    if (!activeEl) return;
    const pull = computeMagneticPull(
      { x: e.clientX, y: e.clientY },
      activeEl.getBoundingClientRect(),
      activeOffset,
    );
    activeOffset = { x: pull.x, y: pull.y };
    applyOffset(activeEl, pull);
  }, { passive: true });

  document.addEventListener('pointerleave', clear);
  window.addEventListener('blur', clear);
}
