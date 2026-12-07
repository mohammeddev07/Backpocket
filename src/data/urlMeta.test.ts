import { describe, expect, it } from 'vitest';
import { displayTitle, inferTitleFromUrl } from './urlMeta';

describe('inferTitleFromUrl', () => {
  it('extracts GitHub repo and issue/PR titles', () => {
    expect(inferTitleFromUrl('https://github.com/anthropics/anthropic-cookbook')).toBe('anthropics/anthropic-cookbook');
    expect(inferTitleFromUrl('https://github.com/vitejs/vite/pull/1234')).toBe('vitejs/vite #1234');
  });

  it('extracts Reddit subreddit and post slugs', () => {
    expect(inferTitleFromUrl('https://www.reddit.com/r/cooking/comments/abc123/one_pan_lemon_orzo_recipe/')).toBe('One pan lemon orzo recipe (r/cooking)');
    expect(inferTitleFromUrl('https://reddit.com/r/typescript')).toBe('r/typescript');
  });

  it('extracts Wikipedia articles, X handles, and blog slugs', () => {
    expect(inferTitleFromUrl('https://en.wikipedia.org/wiki/Spaced_repetition')).toBe('Spaced repetition');
    expect(inferTitleFromUrl('https://x.com/karpathy/status/1234567890')).toBe('@karpathy on X');
    expect(inferTitleFromUrl('https://example.com/posts/how-to-build-local-first-apps-9a8b7c6d5e4f')).toBe('How to build local first apps');
  });

  it('returns null for opaque shortlinks and social IDs', () => {
    expect(inferTitleFromUrl('https://youtu.be/dQw4w9WgXcQ')).toBeNull();
    expect(inferTitleFromUrl('https://www.instagram.com/reel/Cx12345/')).toBeNull();
  });

  it('displayTitle prefers saved title, then URL title, then host', () => {
    expect(displayTitle({ title: 'My Title', url: 'https://github.com/a/b' })).toBe('My Title');
    expect(displayTitle({ title: null, url: 'https://github.com/a/b' })).toBe('a/b');
    expect(displayTitle({ title: null, url: 'https://youtu.be/dQw4w9WgXcQ' })).toBe('youtu.be');
  });
});
