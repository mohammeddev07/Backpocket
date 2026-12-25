import { describe, expect, it } from 'vitest';
import { neighbourVote } from './vote.ts';

const near = (folderId: string, ...similarities: number[]) => similarities.map((similarity) => ({ folderId, similarity }));

describe('neighbourVote', () => {
  it('moves when 3 of 8 hold 70% of the weight', () => {
    const r = neighbourVote([...near('a', 0.7, 0.7, 0.7), ...near('b', 0.18, 0.18, 0.18), ...near('c', 0.18, 0.18)]);
    expect(r?.folderId).toBe('a');
    expect(r?.share).toBeCloseTo(0.7);
  });

  it('does not move at 69%', () => {
    expect(neighbourVote([...near('a', 0.69, 0.69, 0.69), ...near('b', 0.186, 0.186, 0.186, 0.186, 0.186)])).toBeNull();
  });

  it('needs at least 3 in the folder', () => {
    expect(neighbourVote(near('a', 0.9, 0.9))).toBeNull();
  });

  it('ignores negative similarities', () => {
    expect(neighbourVote([...near('a', 0.5, 0.5, 0.5), ...near('b', -0.9, -0.9)])).toEqual({ folderId: 'a', share: 1 });
    expect(neighbourVote([...near('a', 0.5, 0.5, -0.5)])).toBeNull();
  });

  it('counts only the 8 nearest, in any order', () => {
    const r = neighbourVote([...near('b', 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1), ...near('a', 0.9, 0.9, 0.9, 0.9, 0.9, 0.9)]);
    expect(r?.folderId).toBe('a');
    expect(r?.share).toBeCloseTo(5.4 / 5.6);
  });

  it('is null with no neighbours', () => {
    expect(neighbourVote([])).toBeNull();
  });
});
