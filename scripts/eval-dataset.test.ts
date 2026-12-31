// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { goldenSet, parseCsv } from './eval-dataset.ts';

const folder = (id: string, name: string, parentId: string | null = null) =>
  ({ id, parentId, name, isSystem: false, createdAt: 1, deletedAt: null });
const link = (id: string, extra: object = {}) => ({
  id, folderId: 'fc', url: `https://example.com/${id}`, platform: 'Link', title: id, titleSource: 'user',
  note: null, sharedText: null, tags: [], createdAt: 1, deletedAt: null, ...extra,
});
const backup = {
  schemaVersion: 2,
  folders: [folder('fc', 'Cooking'), folder('fb', 'Baking', 'fc')],
  links: [link('a'), link('b'), link('c', { title: 'guessed', titleSource: 'ai' })],
};
/** The heading of the id column is "why" again, as Numbers exported it. */
const HEADER = 'no,site,title,note,caption,url,expected,also_ok,case,why,why';
const sheet = (...rows: Array<[id: string, expected: string, alsoOk: string, kind: string]>) =>
  [HEADER, ...rows.map(([id, e, a, k], i) => `${i + 1},,,,,,${e},${a},${k},,${id}`)].join('\r\n');

describe('parseCsv', () => {
  it('keeps commas, quotes and line breaks inside quoted cells', () => {
    expect(parseCsv('\uFEFFa,"b,""c""\nd",\ne,f,g\n')).toEqual([['a', 'b,"c"\nd', ''], ['e', 'f', 'g']]);
  });
});

describe('goldenSet', () => {
  it('finds folders by path or own name, in any case', () => {
    const { examples, problems } = goldenSet(backup, sheet(['a', 'baking', 'Cooking', 'Either'], ['b', 'Cooking › Baking', '', 'Clear']));
    expect(problems).toEqual([]);
    expect(examples.map((e) => e.output)).toEqual([
      { case: 'either', folderIds: ['fb', 'fc'], folders: ['Cooking › Baking', 'Cooking'] },
      { case: 'clear', folderIds: ['fb'], folders: ['Cooking › Baking'] },
    ]);
  });

  it('leaves out rows that break the rule', () => {
    const { examples, problems } = goldenSet(backup, sheet(
      ['a', 'Cooking', '', 'new'], ['b', '', '', ''], ['c', 'Gardening', '', 'clear'], ['z', '', '', 'unclear'],
    ));
    expect(examples).toEqual([]);
    expect(problems).toEqual([
      'Row 1: new must have no folder',
      'Row 2: case must be clear, either, new or unclear',
      'Row 3: a folder name matches no single folder',
      'Row 4: the link is not in this backup',
    ]);
  });

  it('gives the task no title the AI wrote', () => {
    const [example] = goldenSet(backup, sheet(['c', '', '', 'unclear'])).examples;
    expect(example.input.title).toBeNull();
  });
});
