import { store } from '../data/store';
import { openSettings } from '../ui/settings';
import { showToast } from '../ui/toast';

const OWN_KEY_NOTE = 'Plans use your own Gemini key, so the saves in the folder go to Google.';

/** Shown once, the first time a plan is made. The agreement covers everything else. */
export function showAiNoticeOnce(): void {
  if (store.settings.aiNoticeSeen) return;
  store.setSettings({ aiNoticeSeen: true });
  showToast(OWN_KEY_NOTE, false, [{ label: 'Settings', onClick: openSettings }], 9000);
}
