// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { namedFirst } from './eval-replay.ts';

const folders = ['Tools', 'Tools › GitHub', 'Food'];

describe('namedFirst', () => {
  it('puts a named folder first, keeps the card size and the new folder', () => {
    expect(namedFirst(['A', 'B', 'C', 'new: X'], '7 GITHUB repos', folders, 3)).toEqual(['Tools › GitHub', 'A', 'B', 'new: X']);
  });

  it('matches whole words only, and never repeats a folder', () => {
    expect(namedFirst(['Food'], 'foodless mytools', folders, 3)).toEqual(['Food']);
    expect(namedFirst(['A', 'Food'], 'some food', folders, 3)).toEqual(['Food', 'A']);
  });
});
