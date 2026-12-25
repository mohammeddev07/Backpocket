import { onAccountChange } from '../ui/account';
import { initAiUi } from '../ui/aiUi';
import { initPlans } from '../ui/planView';
import { refreshAiAccess } from './access';
import { recheckAccess } from './recheck';
import { initRelated } from './related';
import { clearSemanticCache, initSemanticSearch } from './semantic';
import { initServerSort } from './serverSort';
import { initSortOnSave } from './sortOnSave';

/** Wires up sort-on-save, semantic search, plans and AI settings. */
export function initAi(): void {
  initAiUi();
  initSortOnSave();
  initSemanticSearch();
  initServerSort();
  initPlans();
  initRelated();
  recheckAccess();
  onAccountChange((user) => {
    clearSemanticCache();
    void refreshAiAccess(user);
  });
}
