import { reducedMotion, token } from './motion';

export interface InkRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface InkSpread {
  x: number;
  y: number;
  radius: number;
}

interface ViewTransitionLike {
  ready: Promise<void>;
  finished: Promise<void>;
}

type DocWithViewTransition = Document & {
  startViewTransition?: (cb: () => void) => ViewTransitionLike;
};

/** Computes the circular ink-spread origin and radius needed to cover the viewport. */
export function computeInkSpread(
  rect: InkRect | null,
  viewport: { width: number; height: number },
): InkSpread {
  const hasRect = !!rect && (rect.width > 0 || rect.height > 0);
  const x = hasRect ? rect.left + rect.width / 2 : viewport.width / 2;
  const y = hasRect ? rect.top + rect.height / 2 : viewport.height / 2;
  const maxX = Math.max(x, viewport.width - x);
  const maxY = Math.max(y, viewport.height - y);
  return { x, y, radius: Math.ceil(Math.hypot(maxX, maxY)) };
}

let transitionSeq = 0;

/**
 * Runs a theme change with a radial ink-spread View Transition originating from `originEl`.
 * Falls back to an immediate swap under `prefers-reduced-motion` or unsupported browsers.
 */
export function transitionThemeInk(apply: () => void, originEl?: Element | null): void {
  const doc = document as DocWithViewTransition;
  if (reducedMotion() || !doc.startViewTransition) {
    apply();
    return;
  }

  const origin = computeInkSpread(
    originEl?.getBoundingClientRect() ?? null,
    { width: window.innerWidth, height: window.innerHeight },
  );
  const duration = parseFloat(token('--dur-theme')) || 950;
  const easing = token('--ease-ink') || 'cubic-bezier(.25, .8, .25, 1)';
  const root = document.documentElement;
  const seq = ++transitionSeq;
  root.dataset.themeTransition = 'ink';

  let transition: ViewTransitionLike;
  try {
    transition = doc.startViewTransition(apply);
  } catch {
    if (seq === transitionSeq) delete root.dataset.themeTransition;
    apply();
    return;
  }

  transition.ready.then(() => {
    root.animate(
      {
        clipPath: [
          `circle(0px at ${origin.x}px ${origin.y}px)`,
          `circle(${origin.radius}px at ${origin.x}px ${origin.y}px)`,
        ],
      },
      {
        duration,
        easing,
        fill: 'both',
        pseudoElement: '::view-transition-new(root)',
      },
    );
  }, () => {});

  transition.finished.finally(() => {
    if (seq === transitionSeq) delete root.dataset.themeTransition;
  });
}
