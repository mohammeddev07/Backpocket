import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { freshInboxSnapshot } from '../data/migrate';
import { openLocalDb } from '../data/localStore';
import { store } from '../data/store';
import type { Link } from '../data/types';
import { byId } from './dom';
import { initLinkEditor, openLinkEditor } from './linkEditor';
import { applySharedPayload, initSaveBox, openSaveSheet } from './saveBox';

const INBOX = 'aaaaaaaa-0000-4000-8000-000000000000';
const LONG = 'n'.repeat(6240);
const TOO_LONG = 'Notes can be up to 5,000 characters. This one has 6,240.';
const field = (id: string) => byId<HTMLTextAreaElement>(id);
const type = (id: string, value: string) => { field(id).value = value; field(id).dispatchEvent(new Event('input')); };

beforeAll(async () => {
  const html = readFileSync('index.html', 'utf8');
  document.body.innerHTML = new DOMParser().parseFromString(html, 'text/html').body.innerHTML;
  Element.prototype.scrollIntoView ??= () => {};
  window.matchMedia ??= (() => ({ matches: true, addEventListener() {} })) as never;
  await store.init(await openLocalDb('note-field-test'));
  initSaveBox();
  initLinkEditor();
});
beforeEach(() => store.replaceAll(freshInboxSnapshot(1, INBOX)));

describe('note length', () => {
  it('a new save with a note over the limit is stopped, and nothing typed is lost', () => {
    openSaveSheet('https://example.com/a');
    type('noteInput', LONG);
    byId('saveBtn').click();
    expect(store.liveLinks()).toEqual([]);
    expect(byId('noteError')).toMatchObject({ hidden: false, textContent: TOO_LONG });
    expect(field('noteInput').value).toBe(LONG);
    expect(field('noteInput').getAttribute('aria-invalid')).toBe('true');

    type('noteInput', '😀'.repeat(5000)); // counted like the server does
    expect(byId('noteError').hidden).toBe(true);
    byId('saveBtn').click();
    expect(store.liveLinks()).toHaveLength(1);
  });

  const old: Link = {
    id: 'bbbbbbbb-0000-4000-8000-000000000001', folderId: INBOX, url: 'https://example.com/b', platform: 'Link', title: 'Old', titleSource: 'user',
    note: 'a\r\n' + LONG, sharedText: null, thumbnailUrl: null, tags: ['Some-Tag-' + 'x'.repeat(60)], status: 'unread', openedAt: null, aiMeta: null,
    createdAt: 1, updatedAt: 1, deletedAt: null,
  };

  it('the editor saves a link whose old long note was not changed, and keeps its tags whole', () => {
    store.write('links', [old]);
    openLinkEditor(old);
    field('editTitle').value = 'New title';
    byId('editSaveBtn').click();
    expect(store.link(old.id)).toMatchObject({ title: 'New title', tags: old.tags });
    expect(store.link(old.id)!.note).toContain(LONG);
  });

  it('the editor stops a changed note that is still too long', () => {
    store.write('links', [old]);
    openLinkEditor(old);
    type('editNote', LONG);
    byId('editSaveBtn').click();
    expect(store.link(old.id)!.note).toBe(old.note);
    expect(byId('editNoteError')).toMatchObject({ hidden: false, textContent: TOO_LONG });
    openLinkEditor(old);
    expect(byId('editNoteError').hidden).toBe(true);
  });
});

it('title and folder name fields stop at the server limits; notes do not cut a paste', () => {
  const max = (id: string) => byId(id).getAttribute('maxlength');
  expect(['titleInput', 'editTitle', 'folderName', 'noteInput', 'editNote'].map(max)).toEqual(['1000', '1000', '200', null, null]);
});

it('a long shared caption is never cut through an emoji', () => {
  const text = 'a' + '😀'.repeat(3000);
  applySharedPayload({ url: 'https://example.com/c', title: text, text: '', urlParam: '', cleanedSearch: '' });
  expect(field('titleInput').value).toBe('a' + '😀'.repeat(999));
  byId('saveBtn').click();
  expect(store.liveLinks()[0].sharedText).toBe('a' + '😀'.repeat(1999));
});
