import { reducedMotion } from './motion';

// Number odometer: every digit is a reel of two 0-9 runs (positions 0 to 19), so
// a digit can always roll on past 9 instead of rewinding or swapping.

const RUN = 10;

/** Where a reel rolls from and to: up through higher digits, or down through lower ones. */
export function rollPath(position: number, digit: number, up: boolean): { from: number; to: number } {
  if (up) {
    const from = position > digit + RUN ? position - RUN : position; // the same digit, one run earlier
    return { from, to: digit >= from ? digit : digit + RUN };
  }
  const from = position < digit ? position + RUN : position;
  return { from, to: digit + RUN <= from ? digit + RUN : digit };
}

function createSlot(): HTMLElement {
  const slot = document.createElement('span');
  slot.className = 'odo-digit';
  const val = document.createElement('span');
  val.className = 'odo-val';
  const reel = document.createElement('span');
  reel.className = 'odo-reel';
  reel.setAttribute('aria-hidden', 'true');
  slot.append(val, reel);
  return slot;
}

const reelOf = (slot: Element) => slot.querySelector<HTMLElement>('.odo-reel')!;
const positionOf = (slot: Element) => Number(reelOf(slot).style.getPropertyValue('--d')) || 0;

/**
 * Shows a whole number with each digit rolling into place. `entrance` spins every
 * digit in from 0 (zeros too), for numbers that have just come into view.
 */
export function setOdometerValue(el: HTMLElement, value: string | number, entrance = false): void {
  const next = String(value);
  const prev = el.dataset.odoValue;
  if (prev === next && !entrance) return;
  el.dataset.odoValue = next;

  if (reducedMotion() || !/^\d+$/.test(next)) {
    el.classList.remove('is-odometer');
    el.textContent = next;
    return;
  }

  const prevNumber = prev && /^\d+$/.test(prev) ? prev : '0';
  const up = entrance || Number(next) >= Number(prevNumber);
  // Slots line up from the ones column, so 9 to 10 rolls the 9 and adds a digit in front.
  const slots = [...el.querySelectorAll<HTMLElement>('.odo-digit')].slice(-next.length);
  while (slots.length < next.length) {
    const slot = createSlot();
    reelOf(slot).style.setProperty('--d', prevNumber.at(-(slots.length + 1)) ?? '0');
    slots.unshift(slot);
  }
  el.classList.add('is-odometer');
  el.classList.toggle('is-entrance', entrance);
  if (el.children.length !== slots.length || slots.some((s, i) => el.children[i] !== s)) el.replaceChildren(...slots);

  const paths = slots.map((slot, i) => {
    const digit = Number(next[i]);
    slot.querySelector('.odo-val')!.textContent = next[i];
    const reel = reelOf(slot);
    const path = entrance ? { from: 0, to: digit + RUN } : rollPath(positionOf(slot), digit, up);
    reel.style.setProperty('--i', String(i));
    if (path.from !== positionOf(slot)) {
      reel.style.transition = 'none';
      reel.style.setProperty('--d', String(path.from));
    }
    return { reel, to: path.to };
  });
  void el.offsetHeight; // commit the starting positions, so the change below is what animates
  for (const { reel, to } of paths) {
    reel.style.transition = '';
    reel.style.setProperty('--d', String(to));
  }
}
