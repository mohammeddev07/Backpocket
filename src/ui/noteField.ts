import { NOTE_MAX } from '../data/limits';
import { replay } from './motion';

// Length check for note fields. Not a maxlength, which would cut a long paste without a word.

/** Shows an error and returns false when the note is too long, unless it still is what it was on opening. */
export function checkNote(field: HTMLTextAreaElement, error: HTMLElement, opened?: string): boolean {
  const length = [...field.value.trim()].length;
  if (length <= NOTE_MAX || field.value === opened) return true;
  const n = (v: number) => v.toLocaleString('en-US');
  error.textContent = `Notes can be up to ${n(NOTE_MAX)} characters. This one has ${n(length)}.`;
  error.hidden = false;
  field.setAttribute('aria-invalid', 'true');
  replay(field, 'is-shaking');
  field.focus();
  field.scrollIntoView({ block: 'nearest' });
  return false;
}

export function clearNoteError(field: HTMLTextAreaElement, error: HTMLElement): void {
  error.hidden = true;
  field.removeAttribute('aria-invalid');
}
