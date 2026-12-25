import { describe, expect, it } from 'vitest';
import { keyboardInsets } from './keyboardInset';

const screen = { top: 0, bottom: 667 };

describe('keyboardInsets', () => {
  it('reports the space the keyboard covers', () => {
    expect(keyboardInsets(screen, { offsetTop: 0, height: 367, scale: 1 })).toEqual({ top: 0, bottom: 300 });
  });

  it('splits the hidden space when the browser scrolled the page up behind the keyboard', () => {
    expect(keyboardInsets(screen, { offsetTop: 120, height: 367, scale: 1 })).toEqual({ top: 120, bottom: 180 });
  });

  it('never goes negative when the visual viewport overshoots', () => {
    expect(keyboardInsets(screen, { offsetTop: 340, height: 367, scale: 1 })).toEqual({ top: 340, bottom: 0 });
  });

  it('ignores no keyboard, browser toolbars and pinch zoom', () => {
    expect(keyboardInsets(screen, { offsetTop: 0, height: 667, scale: 1 })).toBeNull();
    expect(keyboardInsets(screen, { offsetTop: 0, height: 583, scale: 1 })).toBeNull();
    expect(keyboardInsets(screen, { offsetTop: 100, height: 333, scale: 2 })).toBeNull();
  });
});
