import { currentUser } from '../cloud/auth';
import { onStorageChange, refreshAiAccess } from './access';

const GAP_MS = 60_000;

/**
 * Picks up AI choices made elsewhere: on another device when the app comes back
 * into view or online (at most once a minute, later rather than never), and in
 * another tab right away. Returns a function that stops it.
 */
export function recheckAccess(): () => void {
  let last = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const recheck = () => {
    clearTimeout(timer);
    if (document.visibilityState !== 'visible' || !currentUser()) return;
    const wait = last + GAP_MS - Date.now();
    if (wait > 0) { timer = setTimeout(recheck, wait); return; }
    last = Date.now();
    void refreshAiAccess(currentUser());
  };
  const online = () => { last = 0; recheck(); };
  const storage = (e: StorageEvent) => { if (e.key) onStorageChange(e.key); };
  document.addEventListener('visibilitychange', recheck);
  window.addEventListener('online', online);
  window.addEventListener('storage', storage);
  return () => {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', recheck);
    window.removeEventListener('online', online);
    window.removeEventListener('storage', storage);
  };
}
