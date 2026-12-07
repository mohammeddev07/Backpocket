import { describe, expect, it } from 'vitest';
import { agoWords, buildQueue, currentStreak, dayKey, moveId, nextPlanFocus, recordStreakDay, topUpQueue, whyNow } from './queue';
import type { Link, Plan } from './types';

const NOW = new Date(2026, 9, 16, 9, 0).getTime();
const DAY = 86_400_000;
const link = (id: string, p: Partial<Link> = {}): Link => ({
  id, folderId: 'inbox', url: 'https://example.com/' + id, platform: 'Link', title: null, titleSource: null, note: null,
  sharedText: null, thumbnailUrl: null, tags: [], status: 'unread', openedAt: null, aiMeta: null,
  createdAt: NOW, updatedAt: NOW, deletedAt: null, ...p,
});

describe('buildQueue', () => {
  const links = [
    link('old1', { createdAt: NOW - 30 * DAY }),
    link('old2', { createdAt: NOW - 20 * DAY }),
    link('new1', { createdAt: NOW - DAY }),
    link('seen', { createdAt: NOW - 40 * DAY, openedAt: NOW - DAY }),
    link('done', { createdAt: NOW - 50 * DAY, status: 'done' }),
    link('gone', { createdAt: NOW - 50 * DAY, deletedAt: NOW }),
  ];

  it('forgotten first, then unopened, then opened; never done or deleted', () => {
    const q = buildQueue(links, NOW, 7);
    expect(q.slice(0, 2).sort()).toEqual(['old1', 'old2']);
    expect(q.slice(2)).toEqual(['new1', 'seen']);
  });

  it('smart picks lead, and the size is capped', () => {
    expect(buildQueue(links, NOW, 7, ['seen', 'done'], 2)).toEqual(['seen', expect.stringMatching(/^old/)]);
  });

  it('is stable within a day', () => {
    const many = Array.from({ length: 20 }, (_, i) => link('l' + i, { createdAt: NOW - (10 + i) * DAY }));
    expect(buildQueue(many, NOW, 7)).toEqual(buildQueue(many, NOW + 3 * 3600_000, 7));
  });
});

describe('topUpQueue', () => {
  it('fills a queue picked before anything was saved', () => {
    expect(topUpQueue([], [link('a'), link('b')], NOW, 7).sort()).toEqual(['a', 'b']);
  });

  it('keeps done links (no refills after clearing) and replaces deleted ones', () => {
    const links = [link('d', { status: 'done' }), link('x', { deletedAt: NOW }), link('n')];
    expect(topUpQueue(['d', 'x'], links, NOW, 7, 2)).toEqual(['d', 'n']);
  });
});

describe('streak', () => {
  const today = dayKey(NOW);
  const yesterday = dayKey(NOW - DAY);

  it('counts consecutive days once each', () => {
    let s = recordStreakDay(undefined, yesterday);
    s = recordStreakDay(s, today);
    s = recordStreakDay(s, today);
    expect(s).toEqual({ last: today, count: 2 });
  });

  it('a missed day starts over', () => {
    expect(recordStreakDay({ last: dayKey(NOW - 3 * DAY), count: 9 }, today)).toEqual({ last: today, count: 1 });
  });

  it('is still alive until the end of the day after', () => {
    expect(currentStreak({ last: yesterday, count: 4 }, today)).toBe(4);
    expect(currentStreak({ last: dayKey(NOW - 2 * DAY), count: 4 }, today)).toBe(0);
    expect(currentStreak(undefined, today)).toBe(0);
  });
});

describe('moveId', () => {
  it('takes the target\'s place in either direction', () => {
    expect(moveId(['a', 'b', 'c', 'd'], 'd', 'b')).toEqual(['a', 'd', 'b', 'c']);
    expect(moveId(['a', 'b', 'c', 'd'], 'a', 'c')).toEqual(['b', 'c', 'a', 'd']);
  });

  it('ignores unknown ids and self moves', () => {
    const ids = ['a', 'b'];
    expect(moveId(ids, 'a', 'a')).toBe(ids);
    expect(moveId(ids, 'z', 'a')).toBe(ids);
    expect(moveId(ids, 'a', 'z')).toBe(ids);
  });
});

describe('whyNow', () => {
  it('says how long a forgotten save has waited', () => {
    expect(agoWords(NOW - 3 * DAY, NOW)).toBe('3 days ago');
    expect(agoWords(NOW - 21 * DAY, NOW)).toBe('3 weeks ago');
    expect(whyNow(link('a', { createdAt: NOW - 21 * DAY }), NOW, 7)).toBe('Saved 3 weeks ago and never opened');
    expect(whyNow(link('a', { createdAt: NOW - DAY }), NOW, 7)).toBe('Saved yesterday');
  });

  it('nudges to finish what was opened', () => {
    expect(whyNow(link('a', { openedAt: NOW - 60_000 }), NOW, 7)).toBe('You opened this today. Mark it done when you finish.');
    expect(whyNow(link('a', { openedAt: NOW - 10 * DAY }), NOW, 7)).toBe('You opened this 10 days ago. Finish it off.');
  });
});

describe('nextPlanFocus', () => {
  it('picks the first unchecked plan step pointing at a live link', () => {
    const plan: Plan = {
      id: 'p1', folderId: 'f1', title: 'Learn cooking', summary: '', model: 'manual',
      items: [
        { id: 'i1', text: 'Done step', done: true, linkIds: ['a'] },
        { id: 'i2', text: 'Knife skills', done: false, linkIds: ['b'] },
      ],
      createdAt: NOW, updatedAt: NOW, deletedAt: null,
    };
    const focus = nextPlanFocus(plan, [link('a'), link('b')]);
    expect(focus).toMatchObject({ planId: 'p1', itemId: 'i2', stepIndex: 2, stepTotal: 2, linkId: 'b' });
  });
});
