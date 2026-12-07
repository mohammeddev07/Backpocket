import { describe, expect, it } from 'vitest';
import { shouldOfferDomainRule, suggestFolderLocally, type AutoRule } from './rules';
import type { Folder, Link } from './types';

const folder = (id: string, name: string, isSystem = false): Folder => ({
  id, parentId: null, name, color: '#fff', isSystem, position: 0, createdAt: 0, updatedAt: 0, deletedAt: null,
});
const link = (id: string, folderId: string, url: string, tags: string[] = []): Link => ({
  id, folderId, url, platform: 'Link', title: null, titleSource: null, note: null, sharedText: null,
  thumbnailUrl: null, tags, status: 'unread', openedAt: null, aiMeta: null, createdAt: 0, updatedAt: 0, deletedAt: null,
});

const folders = [folder('inbox', 'Inbox', true), folder('tools', 'Tools'), folder('recipes', 'Recipes')];

describe('suggestFolderLocally', () => {
  it('applies explicit domain and tag rules first', () => {
    const rules: AutoRule[] = [
      { id: 'r1', match: 'domain', value: 'github.com', folderId: 'tools', createdAt: 0 },
      { id: 'r2', match: 'tag', value: 'pasta', folderId: 'recipes', createdAt: 0 },
    ];
    expect(suggestFolderLocally({ url: 'https://github.com/foo/bar' }, folders, [], rules)).toMatchObject({
      folderId: 'tools', source: 'rule', confidence: 1,
    });
    expect(suggestFolderLocally({ url: 'https://youtube.com/watch?v=1', tags: ['pasta'] }, folders, [], rules)).toMatchObject({
      folderId: 'recipes', source: 'rule', confidence: 1,
    });
  });

  it('infers folder from non-generic domain history (>=2 saves, >=70%)', () => {
    const history = [
      link('1', 'tools', 'https://github.com/a/b'),
      link('2', 'tools', 'https://github.com/c/d'),
    ];
    expect(suggestFolderLocally({ url: 'https://github.com/e/f' }, folders, history, [])).toMatchObject({
      folderId: 'tools', source: 'local',
    });
  });

  it('never auto-files generic social hosts purely by domain', () => {
    const history = [
      link('1', 'recipes', 'https://www.youtube.com/watch?v=1'),
      link('2', 'recipes', 'https://www.youtube.com/watch?v=2'),
    ];
    expect(suggestFolderLocally({ url: 'https://www.youtube.com/watch?v=3' }, folders, history, [])).toBeNull();
  });

  it('matches folder name and existing folder tags deterministically', () => {
    const history = [link('1', 'recipes', 'https://youtube.com/watch?v=1', ['cooking', 'dinner'])];
    expect(suggestFolderLocally({
      url: 'https://youtube.com/watch?v=2',
      title: 'Quick dinner recipes for busy nights',
    }, folders, history, [])).toMatchObject({ folderId: 'recipes', source: 'local' });
  });

  it('offers a domain rule after 2+ saves from the same non-generic host', () => {
    const history = [
      link('1', 'tools', 'https://github.com/a/b'),
      link('2', 'tools', 'https://github.com/c/d'),
    ];
    expect(shouldOfferDomainRule('https://github.com/c/d', 'tools', history, [])).toBe('github.com');
    expect(shouldOfferDomainRule('https://youtube.com/watch?v=1', 'tools', history, [])).toBeNull();
  });
});
