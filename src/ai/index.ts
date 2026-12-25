import { currentUser } from '../cloud/auth';
import { onAccountChange } from '../ui/account';
import { initAiUi } from '../ui/aiUi';
import { initPlans } from '../ui/planView';
import { refreshAiAccess } from './access';
import { initEmbeddings } from './embeddings';
import { initRelated } from './related';
import { clearSemanticCache, initSemanticSearch } from './semantic';
import { initSortOnSave } from './sortOnSave';

const RECHECK_MS = 60_000;

/** Picks up AI choices made on another device when the app is opened again or comes back online. */
function recheckAccess(): void {
  let last = Date.now();
  const recheck = () => {
    if (document.visibilityState !== 'visible' || !currentUser() || Date.now() - last < RECHECK_MS) return;
    last = Date.now();
    void refreshAiAccess(currentUser());
  };
  document.addEventListener('visibilitychange', recheck);
  window.addEventListener('online', () => { last = 0; recheck(); });
}

/** Wires up sort-on-save, semantic search, embeddings, plans and AI settings. */
export function initAi(): void {
  initAiUi();
  initSortOnSave();
  initSemanticSearch();
  initEmbeddings();
  initPlans();
  initRelated();
  recheckAccess();
  onAccountChange((user) => {
    clearSemanticCache();
    void refreshAiAccess(user);
  });
}
