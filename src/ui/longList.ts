// Draws only the rows near the screen. Every row has its <li> from the start, so
// the scrollbar and the count a screen reader gives are right; the ones further
// away are empty and as tall as they were last time, or as the average row.

/** Screens to draw above and below the visible one, so ordinary scrolling never catches up. */
const AHEAD = 1;

export class LongList {
  private ids: string[] = [];
  private items: HTMLElement[] = [];
  private build: (index: number) => HTMLElement = () => document.createElement('li');
  /** Indexes that are still empty. */
  private empty = new Set<number>();
  private kind = '';
  /** Row heights per kind of row, then id, so that coming back to a list lands on the same place. */
  private heights = new Map<string, Map<string, string>>();
  private shape = '';
  /** The rows of the last list, for `show` to keep if the same ones come back. */
  private last: { ids: string[]; items: HTMLElement[]; empty: Set<number>; kind: string } | null = null;

  constructor(private readonly list: HTMLElement) {
    window.addEventListener('scroll', () => this.fill(), { passive: true });
    window.addEventListener('resize', () => this.fill());
    // Turning a phone can change the layout after the resize event.
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => requestAnimationFrame(() => this.fill())).observe(list);
    // Tab must find the next row at once, not only when the page has scrolled there.
    list.addEventListener('focusin', (e) => {
      const at = this.indexOf(e.target as Element);
      if (at >= 0) for (const i of [at - 1, at + 1]) this.row(i);
    });
    window.addEventListener('beforeprint', () => { for (const i of [...this.empty]) this.draw(i); });
  }

  /** Forgets the rows, before something else is put in the list. */
  clear(): void {
    this.remember();
    if (this.items.length) this.last = { ids: this.ids, items: this.items, empty: this.empty, kind: this.kind };
    this.ids = [];
    this.items = [];
    this.empty = new Set();
  }

  /** Puts in the rows, all empty. Call `fill` once the rest of the page is in place. `kind`: rows that look alike. */
  show(ids: string[], kind: string, build: (index: number) => HTMLElement): void {
    const before = this.kind;
    this.clear();
    const { last } = this;
    this.last = null;
    Object.assign(this, { ids, kind, build });
    // A row that looks a little different is still a far better guess than the average, so Select keeps the place.
    const known = [this.heights.get(kind), this.heights.get(before), ...this.heights.values()];
    const waiting = (id: string) => {
      const li = document.createElement('li');
      li.className = 'link-waiting';
      li.style.height = known.find((h) => h?.has(id))?.get(id) ?? '';
      return li;
    };
    this.empty = new Set(ids.keys());
    // The same saves in the same order, as after marking one done: only the drawn rows are replaced, because
    // laying out thousands of new ones is what takes the time.
    if (last && last.kind === kind && this.list.childElementCount === ids.length && last.ids.length === ids.length
      && ids.every((id, i) => id === last.ids[i]) && last.items.every((li) => li.parentNode === this.list)) {
      this.items = last.items;
      ids.forEach((id, i) => {
        if (last.empty.has(i)) return;
        const li = waiting(id);
        this.items[i].replaceWith(li);
        this.items[i] = li;
      });
      return;
    }
    this.items = ids.map(waiting);
    this.list.replaceChildren(...this.items);
  }

  /** Draws the rows near the screen that are still empty. */
  fill(): void {
    if (!this.empty.size) return;
    this.checkShape();
    // Drawn rows can be shorter than expected and bring more into range.
    for (let pass = 0; pass < 4; pass++) {
      const todo = this.near().filter((i) => this.empty.has(i));
      if (!todo.length) return;
      todo.forEach((i) => this.draw(i));
      if (!this.list.style.getPropertyValue('--row-height')) this.estimate();
    }
  }

  /** The row at this index, drawn if it wasn't yet. */
  row(i: number): HTMLElement | undefined {
    if (this.empty.has(i)) this.draw(i);
    return this.items[i];
  }

  indexOf(el: Element | null): number { return el ? this.items.findIndex((li) => li.contains(el)) : -1; }

  private draw(i: number): void {
    const li = this.build(i);
    this.items[i].replaceWith(li);
    this.items[i] = li;
    this.empty.delete(i);
  }

  private near(): number[] {
    const screen = window.innerHeight;
    const top = -AHEAD * screen, bottom = (1 + AHEAD) * screen;
    let lo = 0, hi = this.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.items[mid].getBoundingClientRect().bottom < top) lo = mid + 1; else hi = mid;
    }
    const out: number[] = [];
    for (let i = lo; i < this.items.length && this.items[i].getBoundingClientRect().top < bottom; i++) out.push(i);
    return out;
  }

  private currentShape(): string { return this.list.clientWidth + (this.list.classList.contains('is-grid') ? ' grid' : ''); }

  /** Heights only hold for one width and layout. */
  private checkShape(): void {
    const shape = this.currentShape();
    if (shape === this.shape) return;
    this.shape = shape;
    this.heights.clear();
    this.list.style.removeProperty('--row-height');
    for (const i of this.empty) this.items[i].style.height = '';
  }

  // Computed, not measured on screen: a row may be shrunk by its press or entrance animation.
  private heightOf(i: number): string { return getComputedStyle(this.items[i]).height; }

  private estimate(): void {
    const drawn = this.items.flatMap((_, i) => (this.empty.has(i) ? [] : [parseFloat(this.heightOf(i))]));
    this.list.style.setProperty('--row-height', drawn.reduce((a, b) => a + b, 0) / drawn.length + 'px');
  }

  private remember(): void {
    if (!this.items.length || this.shape !== this.currentShape()) return;
    const known = this.heights.get(this.kind) ?? new Map<string, string>();
    this.items.forEach((_, i) => { if (!this.empty.has(i)) known.set(this.ids[i], this.heightOf(i)); });
    this.heights.set(this.kind, known);
  }
}
