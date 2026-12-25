// The shared AI's settings from the function secrets (Deno).

import { cloudflare, type Upstream } from './cloudflare.ts';

/** No client when the owner switched shared AI off or hasn't set it up: then nothing is claimed or charged. */
export function sharedAi(): { ai: Upstream; off: null } | { ai: null; off: 'shared_disabled' | 'not_configured' } {
  if ((Deno.env.get('AI_SHARED_ENABLED') || '').trim().toLowerCase() === 'false') return { ai: null, off: 'shared_disabled' };
  const accountId = Deno.env.get('CLOUDFLARE_ACCOUNT_ID')?.trim();
  const token = Deno.env.get('CLOUDFLARE_API_TOKEN')?.trim();
  if (!accountId || !token) return { ai: null, off: 'not_configured' };
  return { ai: cloudflare({ accountId, token }), off: null };
}
