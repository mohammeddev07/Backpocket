// The on-screen keyboard covers the layout viewport instead of shrinking it (iOS
// Safari, Chrome Android 108+), so a fixed bottom sheet ends up behind it. This
// publishes the covered space as --kb-top / --kb-bottom plus a .keyboard-open
// class on the root; app.css uses them to fit dialogs into what is left.

export interface Box { top: number; bottom: number }
export interface Viewport { offsetTop: number; height: number; scale: number }

/** Browser toolbars and the hardware-keyboard bar hide less than this; keyboards hide more. */
const MIN_KEYBOARD = 120;

/** Space of `box` hidden above and below the visual viewport, or null when no keyboard is open. */
export function keyboardInsets(box: Box, vv: Viewport): Box | null {
  if (vv.scale > 1.01) return null; // pinch zoom also shrinks the visual viewport
  if (box.bottom - box.top - vv.height < MIN_KEYBOARD) return null;
  return {
    top: Math.max(0, Math.round(vv.offsetTop - box.top)),
    bottom: Math.max(0, Math.round(box.bottom - vv.offsetTop - vv.height)),
  };
}

export function initKeyboardInset(): void {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;

  const revealFocused = () => {
    const el = document.activeElement;
    if (el?.matches('.modal input, .modal textarea')) el.scrollIntoView({ block: 'nearest' });
  };

  const update = () => {
    // An open backdrop is the box we lay out in, so measure it: browsers disagree
    // on whether innerHeight or clientHeight matches a fixed element.
    const box = document.querySelector('.modal-backdrop.show')?.getBoundingClientRect()
      ?? { top: 0, bottom: Math.max(window.innerHeight, root.clientHeight) };
    const insets = keyboardInsets(box, vv);
    root.classList.toggle('keyboard-open', !!insets);
    root.style.setProperty('--kb-top', `${insets?.top ?? 0}px`);
    root.style.setProperty('--kb-bottom', `${insets?.bottom ?? 0}px`);
  };

  // Opening the keyboard or turning the phone resizes the sheet; plain scrolling shouldn't move it.
  vv.addEventListener('resize', () => { update(); if (root.classList.contains('keyboard-open')) revealFocused(); });
  vv.addEventListener('scroll', update);
  // Moving between fields while the keyboard is already up.
  document.addEventListener('focusin', () => { if (root.classList.contains('keyboard-open')) revealFocused(); });
}
