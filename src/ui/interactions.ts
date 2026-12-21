import { reducedMotion, settled } from './motion';

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

/** Computes `transform-origin` (px) inside a menu so it grows directly from its trigger button. */
export function computeMenuOrigin(
  anchor: { left: number; top: number; width: number; height: number },
  menuPos: { left: number; top: number },
  menuSize: { width: number; height: number },
): { x: number; y: number } {
  const cx = anchor.left + anchor.width / 2;
  const cy = anchor.top + anchor.height / 2;
  return {
    x: Math.round(clamp(cx - menuPos.left, 0, Math.max(0, menuSize.width))),
    y: Math.round(clamp(cy - menuPos.top, 0, Math.max(0, menuSize.height))),
  };
}

/** Maps horizontal drag velocity (px/ms) to a clamped tilt/spin angle in degrees. */
export function computeVelocityTilt(vxPxPerMs: number, maxDeg = 22): number {
  if (!Number.isFinite(vxPxPerMs) || Math.abs(vxPxPerMs) < 0.01) return 0;
  // Soft saturation curve (tanh) so slow drags tilt gently and fast flicks spin dramatically without jitter.
  const normalized = Math.tanh(vxPxPerMs * 0.85);
  return Math.round(normalized * maxDeg * 10) / 10;
}

/**
 * Smoothly hands off from an outgoing skeleton to newly rendered content inside `container`
 * so the shimmer reveals the content with no hard swap.
 */
export function handoffFromSkeleton(container: HTMLElement, prevSkeleton: HTMLElement | null): void {
  if (!prevSkeleton || reducedMotion()) return;
  container.classList.add('is-skel-handoff');
  const ghost = prevSkeleton.cloneNode(true) as HTMLElement;
  ghost.classList.add('skel-handoff-ghost');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.inert = true;
  container.appendChild(ghost);
  void settled(ghost, false).then(() => {
    ghost.remove();
    container.classList.remove('is-skel-handoff');
  });
}

export interface ButtonProgressOptions {
  workingLabel?: string;
  doneLabel?: string;
  /** How long to hold the blue completed state before restoring (ms). */
  doneHoldMs?: number;
  /** Return false to treat a resolved result as unsuccessful (skips turning blue). */
  isSuccess?: (result: unknown) => boolean;
}

/**
 * Morphs a button into an inline progress bar while `work` runs, then turns it blue
 * on success before restoring its original label.
 */
export async function runButtonProgress<T>(
  btn: HTMLButtonElement,
  work: () => Promise<T>,
  opts: ButtonProgressOptions = {},
): Promise<T> {
  const originalHtml = btn.innerHTML;
  const reduce = reducedMotion();
  btn.disabled = true;
  btn.classList.remove('is-progress-done');
  btn.classList.add('is-progress');
  btn.style.setProperty('--btn-prog', '18%');
  if (opts.workingLabel) btn.textContent = opts.workingLabel;

  let pct = 18;
  const tick = window.setInterval(() => {
    pct = Math.min(88, pct + (92 - pct) * 0.22);
    btn.style.setProperty('--btn-prog', `${Math.round(pct)}%`);
  }, 120);

  try {
    const result = await work();
    window.clearInterval(tick);
    const ok = opts.isSuccess ? opts.isSuccess(result) : true;
    if (ok) {
      btn.style.setProperty('--btn-prog', '100%');
      btn.classList.add('is-progress-done');
      if (opts.doneLabel) btn.textContent = opts.doneLabel;
      if (!reduce) {
        await new Promise<void>((r) => window.setTimeout(r, opts.doneHoldMs ?? 520));
      }
    }
    return result;
  } finally {
    window.clearInterval(tick);
    btn.classList.remove('is-progress', 'is-progress-done');
    btn.style.removeProperty('--btn-prog');
    btn.innerHTML = originalHtml;
    btn.disabled = false;
  }
}

const VELOCITY_TILT_SELECTOR = '#tabAddBtn, .btn-island';

/**
 * Gives prominent hero/action buttons an elastic velocity-tilt drag:
 * dragging the button pulls it on a soft rubber band and spins/tilts it
 * proportionally to how fast you drag it, then springs back on release.
 */
export function initVelocityTiltButtons(): void {
  let target: HTMLElement | null = null;
  let pointerId = -1;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastT = 0;
  let smoothVx = 0;
  let dragged = false;

  const end = () => {
    if (!target) return;
    const el = target;
    target = null;
    pointerId = -1;
    el.classList.remove('is-vel-dragging');
    el.style.removeProperty('--vel-x');
    el.style.removeProperty('--vel-y');
    el.style.removeProperty('--vel-rot');
    if (dragged) {
      el.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); }, { capture: true, once: true });
    }
    dragged = false;
  };

  document.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || reducedMotion()) return;
    const btn = (e.target as Element | null)?.closest<HTMLElement>(VELOCITY_TILT_SELECTOR);
    if (!btn || (btn as HTMLButtonElement).disabled) return;
    target = btn;
    pointerId = e.pointerId;
    startX = lastX = e.clientX;
    startY = e.clientY;
    lastT = e.timeStamp || performance.now();
    smoothVx = 0;
    dragged = false;
  });

  document.addEventListener('pointermove', (e) => {
    if (!target || e.pointerId !== pointerId) return;
    const rawDx = e.clientX - startX;
    const rawDy = e.clientY - startY;
    if (!dragged && Math.hypot(rawDx, rawDy) < 7) return;
    if (!dragged) {
      dragged = true;
      target.classList.add('is-vel-dragging');
    }
    const now = e.timeStamp || performance.now();
    const dt = Math.max(8, now - lastT);
    const vx = (e.clientX - lastX) / dt;
    smoothVx = smoothVx * 0.55 + vx * 0.45;
    lastX = e.clientX;
    lastT = now;

    // Soft rubber-band displacement so the button stays tethered.
    const tx = Math.round(Math.tanh(rawDx / 90) * 28 * 10) / 10;
    const ty = Math.round(Math.tanh(rawDy / 90) * 22 * 10) / 10;
    const rot = computeVelocityTilt(smoothVx, 34);
    target.style.setProperty('--vel-x', `${tx}px`);
    target.style.setProperty('--vel-y', `${ty}px`);
    target.style.setProperty('--vel-rot', `${rot}deg`);
  }, { passive: true });

  document.addEventListener('pointerup', (e) => { if (e.pointerId === pointerId) end(); });
  document.addEventListener('pointercancel', (e) => { if (e.pointerId === pointerId) end(); });
}

// ---- Number odometer ----

/**
 * Renders a numeric string with per-digit vertical reels so each digit rolls
 * into place on change instead of swapping abruptly.
 */
export function setOdometerValue(el: HTMLElement, value: string | number): void {
  const next = String(value);
  if (el.dataset.odoValue === next) return;
  const prev = el.dataset.odoValue;
  el.dataset.odoValue = next;

  if (reducedMotion() || !/^\d+$/.test(next)) {
    el.classList.remove('is-odometer');
    el.textContent = next;
    return;
  }

  // First render or digit count changed: rebuild digit reels and roll from 0 or previous digits.
  const existingReels = el.querySelectorAll<HTMLElement>('.odo-reel');
  const prevPadded = prev && /^\d+$/.test(prev) ? prev.padStart(next.length, '0').slice(-next.length) : null;

  if (existingReels.length !== next.length) {
    el.classList.add('is-odometer');
    el.replaceChildren();

    for (let i = 0; i < next.length; i++) {
      const slot = document.createElement('span');
      slot.className = 'odo-digit';
      const val = document.createElement('span');
      val.className = 'odo-val';
      val.textContent = next[i];
      const reel = document.createElement('span');
      reel.className = 'odo-reel';
      reel.setAttribute('aria-hidden', 'true');
      const startDigit = prevPadded ? Number(prevPadded[i]) : 0;
      reel.style.setProperty('--d', String(startDigit));
      slot.append(val, reel);
      el.appendChild(slot);
    }
    // Flush so the initial transform commits before rolling to the target digits.
    void el.offsetHeight;
  } else {
    const vals = el.querySelectorAll<HTMLElement>('.odo-val');
    for (let i = 0; i < next.length; i++) {
      if (vals[i]) vals[i].textContent = next[i];
    }
  }

  const reels = el.querySelectorAll<HTMLElement>('.odo-reel');
  for (let i = 0; i < next.length; i++) {
    if (reels[i]) reels[i].style.setProperty('--d', next[i]);
  }
}

// ---- Text decode ----

const DECODE_GLYPHS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const decodeTimers = new WeakMap<HTMLElement, number>();

/**
 * Scrambles letters and resolves them left-to-right into `text` on view transitions.
 * Sets `aria-label` immediately so screen readers never announce scrambled glyphs.
 */
export function decodeHeadline(el: HTMLElement, text: string): void {
  const prevRaf = decodeTimers.get(el);
  if (prevRaf) cancelAnimationFrame(prevRaf);
  el.setAttribute('aria-label', text);

  if (reducedMotion() || !text.trim()) {
    el.textContent = text;
    return;
  }

  const len = text.length;
  const duration = Math.min(420, Math.max(220, len * 24));
  const start = performance.now();

  const step = (now: number) => {
    const progress = clamp((now - start) / duration, 0, 1);
    const resolved = Math.floor(progress * len);
    let out = '';
    for (let i = 0; i < len; i++) {
      const ch = text[i];
      if (i < resolved || ch === ' ' || ch === '·' || ch === '-') {
        out += ch;
      } else {
        const idx = (i * 7 + Math.floor(now / 36)) % DECODE_GLYPHS.length;
        out += DECODE_GLYPHS[idx];
      }
    }
    el.textContent = out;
    if (progress < 1) {
      decodeTimers.set(el, requestAnimationFrame(step));
    } else {
      el.textContent = text;
      decodeTimers.delete(el);
    }
  };

  decodeTimers.set(el, requestAnimationFrame(step));
}

// ---- Delete collapse ----

/**
 * Folds a row away and smoothly closes its vertical gap before running `onDone`.
 */
export function collapseAndRemove(el: HTMLElement | null, onDone: () => void): void {
  if (!el || reducedMotion()) {
    onDone();
    return;
  }
  const rect = el.getBoundingClientRect();
  if (!rect.height) {
    onDone();
    return;
  }
  el.style.height = `${rect.height}px`;
  el.style.overflow = 'hidden';
  el.inert = true;
  void el.offsetHeight;
  el.classList.add('is-collapsing');
  el.style.height = '0px';
  el.style.paddingTop = '0px';
  el.style.paddingBottom = '0px';
  el.style.marginTop = '0px';
  el.style.marginBottom = '0px';
  el.style.borderTopWidth = '0px';
  el.style.borderBottomWidth = '0px';
  window.setTimeout(onDone, 260);
}

// ---- Carousel depth ----

/** Computes normalized depth [0 = center sharp, 1 = side shrunk & blurred] for a carousel card. */
export function computeCarouselDepth(cardCenter: number, containerCenter: number, halfSpan: number): number {
  if (halfSpan <= 0) return 0;
  const dist = Math.abs(cardCenter - containerCenter);
  return Math.round(clamp(dist / halfSpan, 0, 1) * 100) / 100;
}

/** Updates `--depth` on horizontal scroll-snap carousel cards so side cards shrink and blur. */
export function initCarouselDepth(container: HTMLElement): void {
  if (reducedMotion()) return;
  const cards = Array.from(container.children) as HTMLElement[];
  if (cards.length < 2) return;

  const update = () => {
    // Only apply scroll-position depth when the container actually scrolls horizontally.
    if (container.scrollWidth <= container.clientWidth + 4) {
      for (const c of cards) c.style.removeProperty('--depth');
      return;
    }
    const cRect = container.getBoundingClientRect();
    const center = cRect.left + cRect.width / 2;
    const halfSpan = Math.max(1, cRect.width * 0.55);
    for (const card of cards) {
      const r = card.getBoundingClientRect();
      const depth = computeCarouselDepth(r.left + r.width / 2, center, halfSpan);
      card.style.setProperty('--depth', String(depth));
    }
  };

  let raf = 0;
  const schedule = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; update(); });
  };

  container.addEventListener('scroll', schedule, { passive: true });
  requestAnimationFrame(update);
}
