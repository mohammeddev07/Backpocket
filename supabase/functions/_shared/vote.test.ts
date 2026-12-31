import { describe, expect, it } from 'vitest';
import { folderChoices, namedFolders, neighbourVote } from './vote.ts';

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

describe('folderChoices', () => {
  const has = (folderId: string) => ({ folderId, newFolderPath: null });
  const saves = [...near('b', 0.5, 0.5), ...near('a', 0.9), ...near('c', 0.3), ...near('d', 0.2)];

  it("puts the folder with most of the similarity first, then the model's", () => {
    expect(folderChoices(saves, has('d'))).toEqual([has('b'), has('d'), has('a')]);
    expect(folderChoices(saves, has('b'))).toEqual([has('b'), has('a'), has('c')]);
  });

  const fresh = { folderId: null, newFolderPath: 'New' };

  it('adds the new folder last when the closest saves and the model disagree, and not when they agree', () => {
    expect(folderChoices(saves, { folderId: 'd', newFolderPath: 'New' })).toEqual([has('b'), has('d'), has('a'), fresh]);
    expect(folderChoices(saves, { folderId: 'b', newFolderPath: 'New' })).toEqual([has('b'), has('a'), has('c')]);
    expect(folderChoices([], { folderId: 'm', newFolderPath: 'New' })).toEqual([has('m'), fresh]);
  });

  it('puts a new folder first when the model says none of theirs fits', () => {
    expect(folderChoices(saves, fresh)).toEqual([fresh, has('b'), has('a'), has('c')]);
  });

  it('works with only one side, and with neither', () => {
    expect(folderChoices(near('a', 0.9), null)).toEqual([has('a')]);
    expect(folderChoices([], has('m'))).toEqual([has('m')]);
    expect(folderChoices(near('a', -0.1), { folderId: null, newFolderPath: null })).toEqual([]);
  });
});

describe('namedFolders', () => {
  const folders = [{ id: 't', path: 'Tools' }, { id: 'g', path: 'Tools › GitHub' }, { id: 'c', path: 'C++ (work)' }];

  it("matches a folder's own name as a whole word, in any case and part", () => {
    expect(namedFolders(['7 GITHUB repos', null], folders)).toEqual(['g']);
    expect(namedFolders([null, 'https://github.com/a/b'], folders)).toEqual(['g']);
    expect(namedFolders(['notes on c++ (work) code'], folders)).toEqual(['c']);
    expect(namedFolders(['mytools and toolset'], folders)).toEqual([]);
  });
});

describe('namedFolders and everyday words', () => {
  it('skips a name made only of short words', () => {
    const folders = [{ id: 'todo', path: 'To Do' }, { id: 'job', path: 'Job' }, { id: 'side', path: 'Side Jobs' }];
    expect(namedFolders(['things to do to land a job'], folders)).toEqual([]);
    expect(namedFolders(['my side jobs'], folders)).toEqual(['side']);
  });
});

describe('folderChoices with a named folder', () => {
  const has = (folderId: string) => ({ folderId, newFolderPath: null });
  const saves = [...near('a', 0.9), ...near('b', 0.5), ...near('c', 0.3)];

  it('puts it first and keeps the number of choices', () => {
    expect(folderChoices(saves, has('b'), ['g'])).toEqual([has('g'), has('a'), has('b')]);
    expect(folderChoices(saves, has('a'), ['b'])).toEqual([has('b'), has('a'), has('c')]);
  });

  it('comes before a new folder, which stays last', () => {
    const fresh = { folderId: null, newFolderPath: 'New' };
    expect(folderChoices([], fresh, ['g'])).toEqual([has('g'), fresh]);
  });
});
