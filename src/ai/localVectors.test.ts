import { describe, expect, it } from 'vitest';
import { cosineWithQuantized, quantizeVector, relatedLocalVectors, revisitLocalPicks, searchLocalVectors } from './localVectors';
import type { StoredVector } from '../data/localStore';
import type { Link } from '../data/types';

const NOW = 1_760_000_000_000;
const DAY = 86_400_000;
const link = (id: string, p: Partial<Link> = {}): Link => ({
  id, folderId: 'inbox', url: 'https://example.com/' + id, platform: 'Link', title: id, titleSource: 'user',
  note: null, sharedText: null, thumbnailUrl: null, tags: [], status: 'unread', openedAt: null, aiMeta: null,
  createdAt: NOW, updatedAt: NOW, deletedAt: null, ...p,
});
const stored = (id: string, vec: number[]): StoredVector => ({ id, hash: 'h', ...quantizeVector(vec), updatedAt: NOW });

describe('localVectors', () => {
  it('quantizes vectors with negligible cosine error', () => {
    const v = [0.8, -0.4, 0.25, 0.1, -0.9, 0.3];
    const q = quantizeVector(v);
    expect(cosineWithQuantized(v, q)).toBeGreaterThan(0.998);
  });

  it('searches and filters local vectors by platform and date', () => {
    const links = [
      link('a', { platform: 'YouTube', createdAt: NOW - DAY }),
      link('b', { platform: 'TikTok', createdAt: NOW - 20 * DAY }),
      link('c', { platform: 'YouTube', createdAt: NOW - 2 * DAY }),
    ];
    const vecs = [
      stored('a', [1, 0, 0]),
      stored('b', [0.95, 0.1, 0]),
      stored('c', [0, 1, 0]),
    ];
    const hits = searchLocalVectors([1, 0, 0], vecs, links, { platform: 'YouTube' }, 10, 0.5);
    expect(hits.map((h) => h.id)).toEqual(['a']);
  });

  it('finds nearest neighbors and ranks forgotten revisit picks against recent saves', () => {
    const links = [
      link('recent', { createdAt: NOW - DAY }),
      link('oldMatch', { createdAt: NOW - 20 * DAY }),
      link('oldOther', { createdAt: NOW - 25 * DAY }),
    ];
    const vecs = [
      stored('recent', [1, 0, 0]),
      stored('oldMatch', [0.9, 0.2, 0]),
      stored('oldOther', [0, 0, 1]),
    ];
    expect(relatedLocalVectors('recent', vecs, links, 2).map((h) => h.id)[0]).toBe('oldMatch');
    expect(revisitLocalPicks(vecs, links, NOW, 7, 1, 5).map((h) => h.id)).toEqual(['oldMatch', 'oldOther']);
  });
});
