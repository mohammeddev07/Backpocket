import type { Link } from './types';

function hostOf(raw: string): string {
  try { return new URL(raw).hostname.replace(/^www\./, ''); } catch { return raw; }
}

// Free, zero-network title extraction from clean URL slugs (GitHub repos,
// Reddit posts, Wikipedia articles, X handles, blog kebab-case slugs).
// Used only as a display fallback when neither user, oEmbed nor AI set a title.

function decodeSlug(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function humanizeSlug(slug: string): string | null {
  const cleaned = decodeSlug(slug)
    .replace(/\.[a-z0-9]{1,5}$/i, '')
    // Medium/Substack/CMS trailing hex or numeric ids ("-a1b2c3d4e5f6" or "-1234567")
    .replace(/[-_](?:[0-9a-f]{8,}|\d{5,})$/i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 4 || !/[a-zA-Z]{2,}/.test(cleaned)) return null;
  if (/^(index|home|page|post|article|watch|video|reel|reels|p|status|share|embed|v)$/i.test(cleaned)) return null;
  const titled = cleaned[0]!.toUpperCase() + cleaned.slice(1);
  return titled.length > 90 ? titled.slice(0, 87).trimEnd() + '…' : titled;
}

/** Extracts a readable fallback title from well-known URL structures, or null. */
export function inferTitleFromUrl(rawUrl: string): string | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\./, '').toLowerCase();
  const segs = u.pathname.split('/').filter(Boolean);
  if (!segs.length) return null;

  // GitHub: owner/repo (plus issues/pull/discussions context)
  if (host === 'github.com' && segs.length >= 2) {
    const base = decodeSlug(segs[0]) + '/' + decodeSlug(segs[1]);
    if ((segs[2] === 'issues' || segs[2] === 'pull' || segs[2] === 'discussions') && segs[3]) {
      return `${base} #${segs[3]}`;
    }
    return base;
  }

  // Reddit: /r/<sub>/comments/<id>/<slug>
  if ((host === 'reddit.com' || host === 'old.reddit.com' || host.endsWith('.reddit.com')) && segs[0] === 'r' && segs[1]) {
    if (segs[2] === 'comments' && segs[4]) {
      const slug = humanizeSlug(segs[4]);
      if (slug) return `${slug} (r/${segs[1]})`;
    }
    return `r/${segs[1]}`;
  }

  // Wikipedia: /wiki/<Article_Title>
  if (host.endsWith('.wikipedia.org') && segs[0] === 'wiki' && segs[1]) {
    const title = decodeSlug(segs[1]).replace(/_/g, ' ').trim();
    if (title) return title;
  }

  // X / Twitter: /<handle>/status/<id>
  if ((host === 'x.com' || host === 'twitter.com') && segs[0] && !['i', 'home', 'search', 'explore', 'intent'].includes(segs[0])) {
    if (segs[1] === 'status') return `@${decodeSlug(segs[0])} on X`;
  }

  // Instagram / TikTok profile or handle when present in URL
  if (host === 'tiktok.com' && segs[0]?.startsWith('@')) {
    return `${decodeSlug(segs[0])} on TikTok`;
  }

  // Generic blog/article slugs (skip short opaque IDs on social hosts)
  if (host === 'youtu.be' || host === 'youtube.com' || host === 'm.youtube.com' || host === 'instagram.com' || host === 'vm.tiktok.com' || host === 't.co') {
    return null;
  }
  const last = segs[segs.length - 1]!;
  if (last.includes('-') || last.includes('_')) {
    return humanizeSlug(last);
  }
  return null;
}

/** Display title for a saved link: saved title -> clean URL title -> domain. */
export function displayTitle(link: Pick<Link, 'title' | 'url'>): string {
  return link.title || inferTitleFromUrl(link.url) || hostOf(link.url);
}
