// Shared motion helpers. Timings are the --dur-* and --ease tokens in app.css.
// Under reduced motion the decorative ones do nothing, and the waits resolve
// at once (the stylesheet has already dropped every animation).

export const reducedMotion = (): boolean => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** A token from app.css ('--dur-move'), so JS never carries a copied duration. */
export function token(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** A CSS time in milliseconds. The build rewrites 950ms as .95s, so the unit has to be read. */
export function toMs(time: string): number {
  const n = parseFloat(time);
  return /\dms$/.test(time.trim()) ? n : n * 1000;
}

/** A duration token in milliseconds, or `fallback` if the stylesheet isn't there. */
export function tokenMs(name: string, fallback: number): number {
  return toMs(token(name)) || fallback;
}

/** Resolves when the element's CSS animations finish (at once if there are none). */
export function settled(el: Element, subtree = true): Promise<void> {
  return Promise.all((el.getAnimations?.({ subtree }) ?? []).map((a) => a.finished)).then(() => {}, () => {});
}

/** Restarts the animation a class carries, even if it's mid-way. */
export function replay(el: Element, cls: string): void {
  el.classList.remove(cls);
  void el.getBoundingClientRect(); // a style flush between the two is what restarts it
  el.classList.add(cls);
}

/**
 * Tosses a copy of `source` along a gentle parabolic arc to `target`,
 * shrinking as it lands, then triggers a pocket catch + subtle glow ring.
 * Decorative: whatever it marks is already saved.
 */
export function flyTo(source: Element, target: Element): void {
  const a = source.getBoundingClientRect();
  const b = target.getBoundingClientRect();
  if (reducedMotion() || !a.width || !b.width) return;
  const ghost = source.cloneNode(true) as HTMLElement;
  ghost.classList.add('fly-ghost');
  ghost.setAttribute('aria-hidden', 'true');
  Object.assign(ghost.style, { left: a.left + 'px', top: a.top + 'px', width: a.width + 'px', height: a.height + 'px' });
  document.body.appendChild(ghost);
  const dx = b.left + b.width / 2 - (a.left + a.width / 2);
  const dy = b.top + b.height / 2 - (a.top + a.height / 2);
  const dist = Math.hypot(dx, dy);
  const lift = Math.min(76, Math.max(24, dist * 0.2));
  const tilt = dx >= 0 ? 7 : -7;
  const mid = `translate(${dx * 0.45}px, ${dy * 0.38 - lift}px) scale(.72) rotate(${tilt}deg)`;
  const endScale = Math.max(0.18, Math.min(0.45, (b.width / a.width) * 0.55));
  const landed = `translate(${dx}px, ${dy}px) scale(${endScale}) rotate(${tilt * 1.4}deg)`;
  ghost.animate(
    [
      { transform: 'translate(0, 0) scale(1) rotate(0deg)', opacity: 1, offset: 0 },
      { transform: mid, opacity: 0.96, offset: 0.48 },
      { transform: landed, opacity: 0, offset: 1 },
    ],
    { duration: tokenMs('--dur-save', 460), easing: token('--ease') || 'cubic-bezier(.32, .72, 0, 1)' },
  ).finished.catch(() => {}).then(() => {
    ghost.remove();
    replay(target, 'is-catching');
    catchRing(target);
  });
}

/** A quick warm ripple where a saved link lands (logo, tab icon, or folder). */
export function catchRing(at: Element): void {
  const r = at.getBoundingClientRect();
  if (reducedMotion() || !r.width) return;
  const ring = document.createElement('span');
  ring.className = 'catch-ring';
  ring.setAttribute('aria-hidden', 'true');
  ring.style.left = r.left + r.width / 2 + 'px';
  ring.style.top = r.top + r.height / 2 + 'px';
  document.body.appendChild(ring);
  void settled(ring, false).then(() => ring.remove());
}

/** A small burst of confetti from the middle of `at`. Decorative, and it cleans up after itself. */
export function confetti(at: Element, pieces = 16): void {
  const r = at.getBoundingClientRect();
  if (reducedMotion() || !r.width) return;
  const box = document.createElement('div');
  box.className = 'confetti';
  box.setAttribute('aria-hidden', 'true');
  box.style.left = r.left + r.width / 2 + 'px';
  box.style.top = r.top + r.height / 2 + 'px';
  for (let i = 0; i < pieces; i++) {
    const p = document.createElement('i');
    // Evenly round the circle with a little noise, thrown slightly upward.
    const angle = ((i + Math.random()) / pieces) * 2 * Math.PI;
    const reach = 44 + Math.random() * 52;
    p.style.setProperty('--x', Math.cos(angle) * reach + 'px');
    p.style.setProperty('--y', Math.sin(angle) * reach - 26 + 'px');
    p.style.setProperty('--r', Math.random() * 540 - 270 + 'deg');
    box.appendChild(p);
  }
  document.body.appendChild(box);
  void settled(box).then(() => box.remove());
}
