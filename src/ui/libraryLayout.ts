import { store } from '../data/store';

export type LibraryLayout = 'list' | 'grid';

/** Same condition as the top bar in app.css: phones and big screens each keep their own layout. */
export const wideScreen = () => window.matchMedia('(min-width: 768px) and (min-height: 520px)');

const key = () => (wideScreen().matches ? 'libraryLayoutWide' : 'libraryLayout');
export function libraryLayout(): LibraryLayout { return store.settings[key()]; }
export function setLibraryLayout(layout: LibraryLayout): void { store.setSettings({ [key()]: layout }); }
