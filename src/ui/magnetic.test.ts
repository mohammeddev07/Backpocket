import { describe, expect, it } from 'vitest';
import { computeMagneticPull } from './magnetic';

describe('computeMagneticPull', () => {
  it('returns zero offset when cursor is centered on the button', () => {
    const pull = computeMagneticPull(
      { x: 150, y: 120 },
      { left: 100, top: 100, width: 100, height: 40 },
    );
    expect(pull).toEqual({ x: 0, y: 0, labelX: 0, labelY: 0 });
  });

  it('leans the button toward the cursor and leans the label further in the same direction', () => {
    const pull = computeMagneticPull(
      { x: 200, y: 140 },
      { left: 100, top: 100, width: 100, height: 40 },
    );
    expect(pull.x).toBeGreaterThan(0);
    expect(pull.y).toBeGreaterThan(0);
    expect(pull.labelX).toBeGreaterThan(0);
    expect(pull.labelY).toBeGreaterThan(0);
    // Combined visual travel (button + label) exceeds button travel alone.
    expect(pull.x + pull.labelX).toBeGreaterThan(pull.x);
    expect(pull.y + pull.labelY).toBeGreaterThan(pull.y);
  });

  it('subtracts currentOffset so resting center stays stable without feedback drift', () => {
    const rectAtRest = { left: 100, top: 100, width: 100, height: 40 };
    const first = computeMagneticPull({ x: 180, y: 130 }, rectAtRest);
    const shiftedRect = {
      left: rectAtRest.left + first.x,
      top: rectAtRest.top + first.y,
      width: rectAtRest.width,
      height: rectAtRest.height,
    };
    const second = computeMagneticPull({ x: 180, y: 130 }, shiftedRect, { x: first.x, y: first.y });
    expect(second).toEqual(first);
  });

  it('caps displacement on very wide buttons and returns zero for empty rects', () => {
    const wide = computeMagneticPull(
      { x: 600, y: 120 },
      { left: 100, top: 100, width: 500, height: 48 },
    );
    expect(wide.x).toBe(7);
    expect(wide.labelX).toBeCloseTo(4.55, 2);

    const empty = computeMagneticPull({ x: 10, y: 10 }, { left: 0, top: 0, width: 0, height: 0 });
    expect(empty).toEqual({ x: 0, y: 0, labelX: 0, labelY: 0 });
  });
});
