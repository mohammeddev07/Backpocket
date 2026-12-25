import { describe, expect, it } from 'vitest';
import { buildBackup, mergeImport, parseBackupJson, parseBookmarksHtml, replaceImport, type ImportBundle } from './backup';
import type { Folder, Link, Plan, Snapshot } from './types';

describe('imports keep web links only', () => {
  it('JSON backup drops javascript: links and counts them', () => {
    const r = parseBackupJson(JSON.stringify({
      schemaVersion: 2,
      folders: [{ id: 'f', name: 'Inbox', isSystem: true }],
      links: [{ id: 'ok', url: 'https://example.com', folderId: 'f' }, { id: 'bad', url: 'javascript:alert(1)', folderId: 'f' }],
    }));
    if (!('bundle' in r)) throw new Error(r.error);
    expect(r.bundle.links.map((l) => l.url)).toEqual(['https://example.com']);
    expect(r.bundle.skippedUnsafe).toBe(1);
  });

  it('bookmarks HTML skips bookmarklets', () => {
    const b = parseBookmarksHtml('<DL><DT><A HREF="https://example.com">Site</A><DT><A HREF="javascript:void(0)">Bookmarklet</A></DL>');
    expect(b.links.map((l) => l.url)).toEqual(['https://example.com']);
    expect(b.skippedUnsafe).toBe(1);
  });
});

describe('import ids', () => {
  const NOW = 1_800_000_000_000;
  const MY_INBOX = 'aaaaaaaa-0000-4000-8000-000000000000';
  const target = { systemId: MY_INBOX, topParentId: null };
  const id = (n: number) => `bbbbbbbb-0000-4000-8000-00000000000${n}`;
  const at = { createdAt: 1000, updatedAt: 1000, deletedAt: null };
  const folder = (fid: string, p: Partial<Folder> = {}): Folder =>
    ({ id: fid, parentId: null, name: 'F' + fid.slice(-1), color: '#fff', isSystem: false, position: 0, ...at, ...p });
  const link = (lid: string, folderId: string, p: Partial<Link> = {}): Link => ({
    id: lid, folderId, url: 'https://example.com/' + lid.slice(-1), platform: 'Link', title: null, titleSource: null, note: null, sharedText: null,
    thumbnailUrl: null, tags: [], status: 'unread', openedAt: null, aiMeta: null, ...at, ...p,
  });
  const plan: Plan = {
    id: id(6), folderId: id(2), title: 'Plan', summary: '', model: 'manual', ...at,
    items: [{ id: 's', text: 'Step', done: false, linkIds: [id(4), id(5)] }],
  };
  /** Inbox 0 holds link 5; folder 1 holds folder 2, which holds link 4 and plan 6. */
  const theirs: Snapshot = {
    folders: [folder(id(0), { isSystem: true, name: 'Inbox' }), folder(id(1)), folder(id(2), { parentId: id(1) })],
    links: [link(id(4), id(2)), link(id(5), id(0))],
    plans: [plan],
  };
  const mine = (p: Partial<Snapshot> = {}): Snapshot => ({ links: [], plans: [], ...p, folders: [folder(MY_INBOX, { isSystem: true, name: 'Inbox' }), ...(p.folders ?? [])] });
  const bundle = (s: Snapshot): ImportBundle => {
    const r = parseBackupJson(JSON.stringify(buildBackup(s)), NOW);
    if (!('bundle' in r)) throw new Error(r.error);
    return r.bundle;
  };
  const live = <T extends { deletedAt: number | null }>(rows: T[]) => rows.filter((r) => r.deletedAt == null);
  const apply = (s: Snapshot, r: Snapshot): Snapshot => {
    const put = <T extends { id: string }>(a: T[], b: T[]) => [...new Map([...a, ...b].map((x) => [x.id, x])).values()];
    return { folders: put(s.folders, r.folders), links: put(s.links, r.links), plans: put(s.plans, r.plans) };
  };

  for (const [name, run] of [['merge', mergeImport], ['replace', replaceImport]] as const) {
    it(`${name}: another account's backup gets fresh ids, and every reference follows`, () => {
      const r = run(mine(), bundle(theirs), target, NOW);
      const text = JSON.stringify([r.folders, r.links, r.plans]);
      for (let n = 0; n <= 6; n++) expect(text).not.toContain(id(n));
      const [f1, f2] = ['F1', 'F2'].map((x) => r.folders.find((f) => f.name === x)!);
      const [l4, l5] = [4, 5].map((n) => r.links.find((l) => l.url.endsWith('/' + n))!);
      expect([f1.parentId, f2.parentId]).toEqual([null, f1.id]);
      expect([l4.folderId, l5.folderId]).toEqual([f2.id, MY_INBOX]);
      expect(r.plans[0].folderId).toBe(f2.id);
      expect(r.plans[0].items[0].linkIds).toEqual([l4.id, l5.id]);
      expect(r.folders.some((f) => f.id === MY_INBOX)).toBe(false);
    });

    it(`${name}: importing the same backup twice adds no more than before`, () => {
      const once = apply(mine(), run(mine(), bundle(theirs), target, NOW));
      const twice = apply(once, run(once, bundle(theirs), target, NOW));
      // Merge has always added its folders again; links in the Inbox are skipped.
      const [folders, links, plans] = name === 'merge' ? [5, 3, 2] : [3, 2, 1];
      expect([live(twice.folders), live(twice.links), live(twice.plans)].map((x) => x.length)).toEqual([folders, links, plans]);
    });
  }

  it('replace: rows of this device keep their ids, deleted ones too', () => {
    const own = mine({ folders: [folder(id(1)), folder(id(2), { parentId: id(1), deletedAt: 5 })], links: [link(id(4), id(2), { deletedAt: 5 }), link(id(5), MY_INBOX)], plans: [plan] });
    const r = replaceImport(own, bundle(theirs), target, NOW);
    expect(live(r.folders).map((f) => [f.id, f.parentId])).toEqual([[id(1), null], [id(2), id(1)]]);
    expect(live(r.links).map((l) => [l.id, l.folderId])).toEqual([[id(4), id(2)], [id(5), MY_INBOX]]);
    expect(live(r.plans).map((p) => [p.id, p.folderId, p.items[0].linkIds])).toEqual([[id(6), id(2), [id(4), id(5)]]]);
    expect([...r.folders, ...r.links, ...r.plans].filter((x) => x.deletedAt != null)).toEqual([]);
  });

  it('merge: a deleted folder comes back under its own id, a live one is never overwritten', () => {
    const own = mine({ folders: [folder(id(1)), folder(id(2), { deletedAt: 5 })] });
    const r = mergeImport(own, bundle(theirs), target, NOW);
    expect(r.folders.find((f) => f.name === 'F1')!.id).not.toBe(id(1));
    expect(r.folders.find((f) => f.name === 'F2')!.id).toBe(id(2));
  });

  it('merge: a deleted copy of a link does not count as already saved', () => {
    const own = mine({ links: [link(id(5), MY_INBOX, { deletedAt: 5 })] });
    expect(mergeImport(own, bundle(theirs), target, NOW)).toMatchObject({ addedLinks: 2, skippedDup: 0 });
  });

  it('replace: rows whose folder is not in the file land in the Inbox', () => {
    const r = replaceImport(mine(), bundle({ folders: [theirs.folders[0], folder(id(2), { parentId: id(9) })], links: [link(id(4), id(9))], plans: [] }), target, NOW);
    expect(r.folders[0].parentId).toBeNull();
    expect(r.links[0].folderId).toBe(MY_INBOX);
  });
});

describe('import values', () => {
  const NOW = Date.parse('2026-12-24T00:00:00Z');
  const added = (date: string) => parseBookmarksHtml(`<DL><DT><A HREF="https://example.com" ADD_DATE="${date}">Site</A></DL>`, NOW).links[0].createdAt;

  it('reads ADD_DATE in seconds, milliseconds and microseconds', () => {
    expect(['1700000000', '1700000000000', '1700000000000000'].map(added)).toEqual([1.7e12, 1.7e12, 1.7e12]);
  });

  it('uses the time of the import when ADD_DATE makes no sense', () => {
    expect(['', 'x', '0', '-5', '99999999999', '9'.repeat(30)].map(added)).toEqual(Array(6).fill(NOW));
  });

  it('JSON backup: NUL characters are removed and impossible dates replaced', () => {
    const r = parseBackupJson(JSON.stringify({
      schemaVersion: 2,
      folders: [{ id: 'f', name: 'In\0box', isSystem: true, createdAt: 1.7e18 }],
      links: [{ id: 'l', url: 'https://example.com', folderId: 'f', note: 'a\0b', createdAt: 1.7e18, openedAt: 1.7e18 }],
      plans: [{ id: 'p', folderId: 'f', items: [], createdAt: 'soon' }],
    }), NOW);
    if (!('bundle' in r)) throw new Error(r.error);
    expect(r.bundle.folders[0]).toMatchObject({ name: 'Inbox', createdAt: NOW });
    expect(r.bundle.links[0]).toMatchObject({ note: 'ab', createdAt: NOW, openedAt: null });
    expect(r.bundle.plans[0].createdAt).toBe(NOW);
  });
});
