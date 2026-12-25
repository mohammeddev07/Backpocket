import { aiMode, onAiModeChange, setAiChoices } from '../ai/access';
import { AI_ASKED_PREFIX, hasByokKey } from '../ai/byok';
import { currentUser } from '../cloud/auth';
import { onAccountConnected } from './account';
import { byId } from './dom';
import { runButtonProgress } from './interactions';
import { closeModal, openModal } from './modal';
import { showToast } from './toast';

// The agreement sheet. Nothing goes to Backpocket's AI before someone says yes
// here. It opens by itself once per account on a device, and after that only
// when an AI feature is tapped.

const askedKey = () => AI_ASKED_PREFIX + (currentUser()?.id ?? '');
const wasAsked = () => { try { return !!localStorage.getItem(askedKey()); } catch { return false; } };

export function openAiConsent(): void {
  try { localStorage.setItem(askedKey(), '1'); } catch { /* ignore */ }
  byId('aiConsentKeyNote').hidden = !hasByokKey();
  byId('aiConsentError').hidden = true;
  openModal(byId('aiConsentModal'));
}

/** The account connected and hasn't been asked yet. Stays set until its choice is known. */
let waiting = false;

function askOnce(): void {
  if (!waiting || aiMode() === 'checking') return;
  waiting = false;
  if (aiMode() !== 'not-agreed' || wasAsked()) return;
  // Not on top of something else, and not under someone's typing. Next visit will do.
  if (document.querySelector('.modal-backdrop.show') || document.activeElement?.matches('input, textarea')) return;
  openAiConsent();
}

let agreeing = false;
async function agree(): Promise<void> {
  agreeing = true;
  const err = byId('aiConsentError');
  const later = byId<HTMLButtonElement>('aiConsentLaterBtn');
  err.hidden = true;
  later.disabled = true;
  try {
    await runButtonProgress(byId<HTMLButtonElement>('aiConsentOkBtn'), () => setAiChoices({ enabled: true }), {
      workingLabel: 'Turning on…', doneLabel: 'AI is on',
    });
    closeModal(byId('aiConsentModal'));
    showToast('AI is on. You can turn it off anytime in Settings.', true);
  } catch {
    err.textContent = 'Couldn\'t turn on AI. Check your connection and try again.';
    err.hidden = false;
  } finally {
    agreeing = false;
    later.disabled = false;
  }
}

export function initAiConsent(): void {
  const modal = byId('aiConsentModal');
  byId('aiConsentOkBtn').onclick = () => void agree();
  byId('aiConsentLaterBtn').onclick = () => closeModal(modal);
  onAccountConnected(() => { waiting = true; askOnce(); });
  onAiModeChange((mode) => {
    // A yes must come from the account that was asked, and may already have been
    // given in another tab. A yes given here closes the sheet itself, above.
    if (mode !== 'not-agreed' && !(mode === 'on' && agreeing)) closeModal(modal);
    askOnce();
  });
}
