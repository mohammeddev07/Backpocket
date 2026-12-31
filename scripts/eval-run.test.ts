// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { judge } from './eval-run.ts';

const card = (folderId: string | null, newFolderPath: string | null = null) => ({ folderId, newFolderPath });

describe('judge', () => {
  it('scores a move against every accepted folder', () => {
    const want = { case: 'either', folderIds: ['a', 'b'] };
    expect(judge(want, { moved: 'b', card: [] })).toEqual({ correct: 1, move_right: 1 });
    expect(judge(want, { moved: 'c', card: [] })).toEqual({ correct: 0, move_right: 0 });
  });

  it('scores the card when the link stayed', () => {
    expect(judge({ case: 'clear', folderIds: ['a'] }, { moved: null, card: [card('c'), card('a')] }))
      .toEqual({ correct: 1, card_has_it: 1 });
  });

  it('wants a new folder offered for new, and no move for unclear', () => {
    const want = { case: 'new', folderIds: [] };
    expect(judge(want, { moved: null, card: [card(null, 'Gym')] })).toEqual({ correct: 1, new_folder_offered: 1 });
    expect(judge(want, { moved: 'a', card: [] })).toEqual({ correct: 0, move_right: 0, new_folder_offered: 0 });
    expect(judge({ case: 'unclear', folderIds: [] }, { moved: null, card: [card('a')] })).toEqual({ correct: 1 });
  });
});
