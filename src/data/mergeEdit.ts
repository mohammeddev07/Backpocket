// Two open tabs each hold their own copy of a row. A change made on an old copy
// is redone on the row as stored, so what the other tab changed stays.

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** `theirs` with what changed from `base` to `mine`. Mine wins where both changed the same field. */
export function mergeEdit<T extends object>(base: T, mine: T, theirs: T): T {
  const out = { ...theirs };
  for (const key of Object.keys(mine) as Array<keyof T>) {
    const [b, m, t] = [base[key], mine[key], theirs[key]];
    if (same(b, m)) continue;
    out[key] = Array.isArray(b) && Array.isArray(m) && Array.isArray(t) ? mergeList(b, m, t) as T[keyof T] : m;
  }
  return out;
}

const idOf = (x: unknown) => (x && typeof x === 'object' && 'id' in x ? x.id : x);

/** Tags and plan steps: what each side added or removed counts, and a step changed on both sides is merged. */
function mergeList(base: unknown[], mine: unknown[], theirs: unknown[]): unknown[] {
  const before = new Map(base.map((x) => [idOf(x), x]));
  const now = new Map(mine.map((x) => [idOf(x), x]));
  const there = new Set(theirs.map(idOf));
  const kept = theirs.filter((x) => now.has(idOf(x)) || !before.has(idOf(x))).map((x) => {
    const [b, m] = [before.get(idOf(x)), now.get(idOf(x))];
    return b && m && x && typeof x === 'object' ? mergeEdit(b as object, m as object, x) : x;
  });
  return [...kept, ...mine.filter((x) => !before.has(idOf(x)) && !there.has(idOf(x)))];
}
