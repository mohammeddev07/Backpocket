import { describe, expect, it } from 'vitest';
import { computeCarouselDepth, computeMenuOrigin, computeVelocityTilt } from './interactions';

describe('computeMenuOrigin', () => {
  it('places origin at the top-right when menu opens below a right-aligned trigger', () => {
    const origin = computeMenuOrigin(
      { left: 340, top: 60, width: 36, height: 36 },
      { left: 176, top: 100 },
      { width: 200, height: 180 },
    );
    expect(origin).toEqual({ x: 182, y: 0 });
  });

  it('places origin at the bottom when menu flips above the trigger', () => {
    const origin = computeMenuOrigin(
      { left: 340, top: 760, width: 36, height: 36 },
      { left: 176, top: 576 },
      { width: 200, height: 180 },
    );
    expect(origin).toEqual({ x: 182, y: 180 });
  });
});

describe('computeVelocityTilt', () => {
  it('returns 0 for stationary or negligible velocity', () => {
    expect(computeVelocityTilt(0)).toBe(0);
    expect(computeVelocityTilt(0.002)).toBe(0);
  });

  it('tilts proportionally to speed and preserves drag direction sign', () => {
    const slow = computeVelocityTilt(0.3, 24);
    const fast = computeVelocityTilt(2.0, 24);
    const left = computeVelocityTilt(-2.0, 24);
    expect(slow).toBeGreaterThan(0);
    expect(fast).toBeGreaterThan(slow);
    expect(fast).toBeLessThanOrEqual(24);
    expect(left).toBe(-fast);
  });
});

describe('computeCarouselDepth', () => {
  it('returns 0 at the center and increases toward 1 at the edges', () => {
    expect(computeCarouselDepth(200, 200, 200)).toBe(0);
    expect(computeCarouselDepth(300, 200, 200)).toBe(0.5);
    expect(computeCarouselDepth(450, 200, 200)).toBe(1);
    expect(computeCarouselDepth(0, 200, 200)).toBe(1);
  });
});
