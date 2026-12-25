/** Compares hashes, so the time taken says nothing about the secret or its length. */
export async function sameToken(given: string | null, secret: string | undefined): Promise<boolean> {
  if (!given || !secret) return false;
  const [a, b] = await Promise.all([given, secret].map(async (s) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))));
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
