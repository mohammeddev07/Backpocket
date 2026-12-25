import { describe, expect, it } from 'vitest';
import { toMs } from './motion';

describe('toMs', () => {
  it('reads the same duration however the build wrote it', () => {
    expect(toMs('950ms')).toBe(950);
    expect(toMs('.95s')).toBeCloseTo(950);
    expect(toMs(' 0.95s ')).toBeCloseTo(950);
  });
});
