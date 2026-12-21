import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeInkSpread, transitionThemeInk } from './themeTransition';

describe('computeInkSpread', () => {
  it('centers on the trigger element and reaches the farthest viewport corner', () => {
    const spread = computeInkSpread(
      { left: 20, top: 20, width: 40, height: 40 },
      { width: 1000, height: 800 },
    );
    expect(spread.x).toBe(40);
    expect(spread.y).toBe(40);
    // Farthest corner is (1000, 800): distance = hypot(960, 760) = 1224.418...
    expect(spread.radius).toBe(Math.ceil(Math.hypot(960, 760)));
  });

  it('handles a top-right toggle and measures distance to bottom-left corner', () => {
    const spread = computeInkSpread(
      { left: 320, top: 10, width: 40, height: 40 },
      { width: 400, height: 800 },
    );
    expect(spread.x).toBe(340);
    expect(spread.y).toBe(30);
    expect(spread.radius).toBe(Math.ceil(Math.hypot(340, 770)));
  });

  it('falls back to viewport center when rect is missing or hidden', () => {
    const fromNull = computeInkSpread(null, { width: 600, height: 400 });
    expect(fromNull).toEqual({ x: 300, y: 200, radius: Math.ceil(Math.hypot(300, 200)) });

    const fromZero = computeInkSpread(
      { left: 0, top: 0, width: 0, height: 0 },
      { width: 600, height: 400 },
    );
    expect(fromZero).toEqual(fromNull);
  });
});

describe('transitionThemeInk', () => {
  const docRec = document as unknown as Record<string, unknown>;
  const originalMatchMedia = window.matchMedia;
  const originalStartVT = docRec.startViewTransition;
  const originalAnimate = document.documentElement.animate;

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
    if (originalStartVT === undefined) {
      delete docRec.startViewTransition;
    } else {
      docRec.startViewTransition = originalStartVT;
    }
    document.documentElement.animate = originalAnimate;
    delete document.documentElement.dataset.themeTransition;
  });

  it('animates ::view-transition-new(root) clipPath from the toggle center and cleans up', async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: false }) as unknown as typeof window.matchMedia;
    let resolveFinished!: () => void;
    const finished = new Promise<void>((r) => { resolveFinished = r; });
    const startViewTransition = vi.fn((cb: () => void) => {
      cb();
      return { ready: Promise.resolve(), finished };
    });
    docRec.startViewTransition = startViewTransition;

    const animate = vi.fn();
    document.documentElement.animate = animate;

    const btn = document.createElement('button');
    btn.getBoundingClientRect = () => ({ left: 100, top: 20, width: 40, height: 40 } as DOMRect);

    const apply = vi.fn();
    transitionThemeInk(apply, btn);

    expect(apply).toHaveBeenCalledOnce();
    expect(startViewTransition).toHaveBeenCalledOnce();
    expect(document.documentElement.dataset.themeTransition).toBe('ink');

    await Promise.resolve();
    expect(animate).toHaveBeenCalledOnce();
    const [keyframes, options] = animate.mock.calls[0];
    expect(keyframes.clipPath[0]).toBe('circle(0px at 120px 40px)');
    expect(keyframes.clipPath[1]).toMatch(/^circle\(\d+px at 120px 40px\)$/);
    expect(options.pseudoElement).toBe('::view-transition-new(root)');

    resolveFinished();
    await finished;
    await Promise.resolve();
    expect(document.documentElement.dataset.themeTransition).toBeUndefined();
  });

  it('skips view transition under prefers-reduced-motion', () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
    const startViewTransition = vi.fn();
    docRec.startViewTransition = startViewTransition;

    const apply = vi.fn();
    transitionThemeInk(apply);

    expect(apply).toHaveBeenCalledOnce();
    expect(startViewTransition).not.toHaveBeenCalled();
    expect(document.documentElement.dataset.themeTransition).toBeUndefined();
  });
});
