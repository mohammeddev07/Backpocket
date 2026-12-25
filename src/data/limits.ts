// The server's column limits, shared by the forms, import and sync.
// Postgres counts code points, so an emoji is one character.

export const TITLE_MAX = 1000;
export const NOTE_MAX = 5000;

/** Shortens text to `max` characters without cutting an emoji in half. */
export function cut<T extends string | null>(text: T, max: number): T {
  return text && text.length > max ? ([...(text as string)].slice(0, max).join('') as T) : text;
}

/** A time Postgres can read: a real date in the years 1 to 9999. */
export function isStorableTime(v: unknown): v is number {
  return typeof v === 'number' && v >= -62_135_596_800_000 && v < 253_402_300_800_000;
}
