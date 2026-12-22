import { beforeEach, describe, expect, it, vi } from 'vitest';
import { rollPath, setOdometerValue } from './odometer';

describe('rollPath', () => {
  it('rolls up to a higher digit, and on past 9 to a lower one', () => {
    expect(rollPath(3, 7, true)).toEqual({ from: 3, to: 7 });
    expect(rollPath(9, 0, true)).toEqual({ from: 9, to: 10 });
  });
  it('rolls down to a lower digit, and back past 0 to a higher one', () => {
    expect(rollPath(7, 3, false)).toEqual({ from: 7, to: 3 });
    expect(rollPath(0, 9, false)).toEqual({ from: 10, to: 9 });
  });
  it('always lands on the digit, inside the reel, starting from the digit shown', () => {
    for (let pos = 0; pos < 20; pos++) for (let d = 0; d < 10; d++) for (const up of [true, false]) {
      const { from, to } = rollPath(pos, d, up);
      expect(from % 10).toBe(pos % 10);
      expect(to % 10).toBe(d);
      expect(Math.min(from, to)).toBeGreaterThanOrEqual(0);
      expect(Math.max(from, to)).toBeLessThan(20);
      expect(up ? to >= from : to <= from).toBe(true);
    }
  });
});

describe('setOdometerValue', () => {
  beforeEach(() => vi.stubGlobal('matchMedia', () => ({ matches: false })));
  const positions = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('.odo-reel')].map((r) => r.style.getPropertyValue('--d'));

  it('keeps the digits already there when the number gains or loses one', () => {
    const el = document.createElement('span');
    setOdometerValue(el, 9);
    const ones = el.lastElementChild;
    setOdometerValue(el, 10);
    expect(el.textContent).toBe('10');
    expect(el.lastElementChild).toBe(ones);
    expect(positions(el)).toEqual(['1', '10']);
    setOdometerValue(el, 9);
    expect(el.textContent).toBe('9');
    expect(el.lastElementChild).toBe(ones);
    expect(positions(el)).toEqual(['9']);
  });
  it('spins every digit on entrance, zeros and unchanged numbers included', () => {
    const el = document.createElement('span');
    setOdometerValue(el, 40);
    setOdometerValue(el, 40, true);
    expect(positions(el)).toEqual(['14', '10']);
  });
});
