// Generic popover menu (link "⋯" menu + folder kebab menu).

import { computeMenuOrigin } from './interactions';
import { settled } from './motion';

export type MenuItem =
  | { separator: true }
  | { label: string; onClick: () => void; danger?: boolean; separator?: false };

let openMenuEl: HTMLElement | null = null;
let openMenuAnchor: HTMLElement | null = null;
let openMenuCloser: ((e: Event) => void) | null = null;

export function closeMenu(): void {
  const menu = openMenuEl;
  const anchor = openMenuAnchor;
  openMenuEl = null;
  openMenuAnchor = null;
  if (anchor) anchor.setAttribute('aria-expanded', 'false');
  if (menu) {
    // Out of reach (pointer, keyboard, screen readers) at once; gone when its exit ends.
    menu.classList.add('is-closing');
    menu.inert = true;
    void settled(menu, false).then(() => menu.remove());
  }
  if (openMenuCloser) {
    document.removeEventListener('click', openMenuCloser, true);
    document.removeEventListener('keydown', openMenuCloser, true);
    openMenuCloser = null;
  }
}

export function openMenu(anchor: HTMLElement, items: MenuItem[]): void {
  // Clicking the same trigger while its menu is open toggles it closed.
  if (openMenuAnchor === anchor && openMenuEl) {
    closeMenu();
    return;
  }
  closeMenu();
  const menu = document.createElement('div');
  menu.className = 'dropdown-menu';
  menu.setAttribute('role', 'menu');
  items.forEach((item) => {
    if (item.separator) {
      const sep = document.createElement('div');
      sep.className = 'menu-sep';
      sep.setAttribute('role', 'separator');
      menu.appendChild(sep);
      return;
    }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'menu-item' + (item.danger ? ' danger' : '');
    btn.setAttribute('role', 'menuitem');
    btn.textContent = item.label;
    btn.onclick = (e) => {
      e.stopPropagation();
      const keyboard = btn.matches(':focus-visible');
      closeMenu();
      // Before the action, so a dialog it opens can hand focus back too.
      if (keyboard) anchor.focus({ preventScroll: true });
      item.onClick();
    };
    menu.appendChild(btn);
  });
  document.body.appendChild(menu);
  const r = anchor.getBoundingClientRect();
  let left = r.right - menu.offsetWidth;
  if (left < 8) left = 8;
  if (left + menu.offsetWidth > window.innerWidth - 8) left = Math.max(8, window.innerWidth - menu.offsetWidth - 8);
  let top = r.bottom + 4;
  if (top + menu.offsetHeight > window.innerHeight - 8) top = r.top - menu.offsetHeight - 4;
  if (top < 8) top = 8;
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
  const origin = computeMenuOrigin(r, { left, top }, { width: menu.offsetWidth, height: menu.offsetHeight });
  menu.style.transformOrigin = `${origin.x}px ${origin.y}px`;
  openMenuEl = menu;
  openMenuAnchor = anchor;
  anchor.setAttribute('aria-haspopup', 'menu');
  anchor.setAttribute('aria-expanded', 'true');
  const closer = (e: Event) => {
    if (e.type === 'keydown') {
      if ((e as KeyboardEvent).key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(); anchor.focus(); }
      return;
    }
    if (!menu.contains(e.target as Node) && !anchor.contains(e.target as Node)) closeMenu();
  };
  openMenuCloser = closer;
  setTimeout(() => {
    document.addEventListener('click', closer, true);
    document.addEventListener('keydown', closer, true);
  }, 0);

  // Arrow-key cycling between items, per the APG menu pattern. Tab closes
  // the menu instead of tabbing into it, since menus aren't a tab stop.
  menu.addEventListener('keydown', (e) => {
    const menuItems = Array.from(menu.querySelectorAll<HTMLElement>('.menu-item'));
    const i = menuItems.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); (menuItems[i + 1] || menuItems[0]).focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); (menuItems[i - 1] || menuItems[menuItems.length - 1]).focus(); }
    else if (e.key === 'Home') { e.preventDefault(); menuItems[0].focus(); }
    else if (e.key === 'End') { e.preventDefault(); menuItems[menuItems.length - 1].focus(); }
    else if (e.key === 'Tab') { closeMenu(); }
  });

  const first = menu.querySelector<HTMLElement>('.menu-item');
  if (first) first.focus();
}
