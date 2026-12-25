import { AI_CONFIG } from '@shared/config.ts';
import {
  aiMode, aiProblem, allowOwnKey, byokErrorReason, byokKeyChanged, clearByokInvalid, onAiModeChange, ownKeyAllowed, ownKeyPaused, ownKeyReady, refreshAiAccess, setAiChoices,
} from '../ai/access';
import {
  getByokHealth, getByokKey, getByokUsage, hasByokKey, looksLikeGeminiKey, setByokHealth, setByokKey, testByokKey,
} from '../ai/byok';
import { currentUser } from '../cloud/auth';
import { openSignIn, uploadSaves } from './account';
import { initAiConsent, openAiConsent } from './aiConsent';
import { byId } from './dom';
import { runButtonProgress } from './interactions';
import { closeModal, openModal } from './modal';
import { openSettings } from './settings';
import { showToast } from './toast';
import { renderMain } from './view';

// AI settings (the account's switch, the person's own Gemini key, what gets
// sent), and the gates every AI entry point goes through.

export interface ByokModalOptions {
  /** Feature that triggered the prompt, e.g. "make AI plans". */
  reason?: string;
}

let testingInSettings = false;

/** Text for a button that needs AI: guests are told to sign in instead. */
export function aiLabel(label: string): string {
  return aiMode() === 'guest' ? 'Sign in to use AI' : label;
}

/** True when Backpocket's AI can run now. Otherwise offers the next step. */
export function requireAi(): boolean {
  switch (aiMode()) {
    case 'on': return true;
    case 'guest': openSignIn(); break;
    case 'not-agreed': openAiConsent(); break;
    case 'off': showToast('AI is turned off in Settings.', false, [{ label: 'Settings', onClick: openSettings }]); break;
    case 'checking':
      switch (aiProblem()) {
        case 'needs-upload':
          showToast('Upload the saves on this device to your account first, then you can use AI.', false, [{ label: 'Upload', onClick: uploadSaves }], 8000);
          break;
        case 'not-connected': showToast('This device isn\'t connected to your account yet. Check your connection and reload the page.', false); break;
        case 'unanswered':
          showToast('Couldn\'t check your AI settings. Check your connection and try again.', false);
          void refreshAiAccess(currentUser());
          break;
        default: showToast('Checking your AI settings. Try again in a moment.', false);
      }
      break;
    case 'unavailable': showToast('AI isn\'t set up for this copy of Backpocket.', false); break;
  }
  return false;
}

/** The same for features that run on the person's own Gemini key, which don't need the agreement. */
export function requireOwnKey(what: string): boolean {
  if (ownKeyReady()) return true;
  if (!ownKeyAllowed()) return requireAi();
  openByokModal({ reason: what });
  return false;
}

function accountStatus(): { dot: string; title: string; desc: string } {
  switch (aiMode()) {
    case 'on':
      return { dot: 'synced', title: 'AI is on', desc: 'New saves get a folder or a choice of folders, a title and tags, and you can search by meaning.' };
    case 'off':
      return { dot: 'local', title: 'AI is off', desc: 'Nothing is sent to AI while this is off. Everything else still works.' };
    case 'not-agreed':
      return { dot: 'local', title: 'AI sorting and search are off', desc: 'Turn on AI to get new saves sorted and to search by meaning.' };
    case 'checking':
      if (aiProblem() === 'needs-upload') {
        return { dot: 'local', title: 'Upload your saves to use AI', desc: 'The saves on this device aren\'t in your account yet. AI works only with saves in your account.' };
      }
      if (aiProblem() === 'not-connected') {
        return { dot: 'offline', title: 'AI is paused', desc: 'This device isn\'t connected to your account yet. Check your connection and reload the page.' };
      }
      return aiProblem()
        ? { dot: 'offline', title: 'AI is paused', desc: 'Couldn\'t check your AI settings. Backpocket tries again when you\'re back online.' }
        : { dot: 'syncing', title: 'Checking AI…', desc: 'Looking up the choice you made for this account.' };
    default:
      return { dot: 'local', title: 'Sign in to use AI', desc: 'It sorts new saves and finds them by meaning. Everything else works without an account.' };
  }
}

function keyStatus(): { desc: string; usage: string } {
  const covers = aiMode() !== 'not-agreed' ? 'For plans, playful reminders, and sorting when you reach the daily limit.'
    : (hasByokKey() ? 'Used for' : 'For') + ' plans and playful reminders. Turn on AI above to also sort with it when you reach the daily limit.';
  if (!hasByokKey()) return { desc: covers, usage: '' };
  if (aiMode() === 'guest') return { desc: 'Saved on this device. It works again after you sign in.', usage: '' };
  if (ownKeyPaused()) {
    return { desc: 'Saved on this device but switched off, because you turned AI off earlier. You can use it for plans and playful reminders without turning on AI above.', usage: '' };
  }
  const used = getByokUsage();
  const usage = `${AI_CONFIG.model} · ${used.used} of ${used.limit} calls today`;
  const error = byokErrorReason();
  if (error) return { desc: error, usage };
  const health = getByokHealth();
  return {
    desc: covers
      + (aiMode() === 'off' ? ' Used only while AI is on.' : '')
      + (health?.ok && health.latencyMs ? ` Last check passed (${health.latencyMs} ms).` : ''),
    usage,
  };
}

function setTestResult(text: string | null, ok?: boolean): void {
  const el = byId('aiTestResult');
  el.hidden = !text;
  el.textContent = text || '';
  el.dataset.state = ok === true ? 'ok' : ok === false ? 'error' : '';
}

async function runSettingsConnectionTest(): Promise<void> {
  const key = getByokKey();
  if (!key || testingInSettings) return;
  testingInSettings = true;
  setTestResult('Testing connection to Google Gemini…');
  renderAiSettings();
  const res = await testByokKey(key);
  testingInSettings = false;
  setByokHealth(res);
  if (res.ok) {
    clearByokInvalid();
    setTestResult(res.message, true);
  } else {
    setTestResult(res.message, false);
  }
  renderAiSettings();
}

/** The value being saved, so nothing puts the switch back meanwhile. */
let savingSwitch: boolean | null = null;

async function onSwitch(toggle: HTMLInputElement): Promise<void> {
  if (savingSwitch !== null) { toggle.checked = savingSwitch; return; }
  if (aiMode() === 'not-agreed') { toggle.checked = false; openAiConsent(); return; }
  savingSwitch = toggle.checked;
  try {
    await setAiChoices({ enabled: savingSwitch });
  } catch {
    showToast('Couldn\'t save that, so nothing changed. Check your connection and try again.', false);
  } finally {
    savingSwitch = null;
    renderAiSettings();
  }
}

function renderActions(el: HTMLElement, actions: Array<{ label: string; run: () => void; cls?: string; disabled?: boolean }>): void {
  el.replaceChildren(...actions.map((a) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'row-btn' + (a.cls ? ' ' + a.cls : '');
    b.textContent = a.label;
    b.disabled = !!a.disabled;
    b.onclick = a.run;
    return b;
  }));
}

function removeKey(): void {
  setByokKey(null);
  setTestResult(null);
  byokKeyChanged();
  showToast('Key removed from this device', true);
}

function renderAiSettings(): void {
  const mode = aiMode();
  byId('settingsAi').hidden = mode === 'unavailable';
  const info = accountStatus();
  byId('aiStatusDot').dataset.status = info.dot;
  byId('aiStatusTitle').textContent = info.title;
  byId('aiStatusText').textContent = info.desc;

  byId<HTMLInputElement>('aiEnabledToggle').checked = savingSwitch ?? mode === 'on';
  byId('aiToggleRow').hidden = mode === 'guest' || mode === 'checking' || mode === 'unavailable';
  renderActions(byId('aiActions'),
    mode === 'guest' ? [{ label: 'Sign in', cls: 'accent', run: () => { closeModal(byId('settingsModal')); openSignIn(); } }]
      : aiProblem() === 'needs-upload' ? [{ label: 'Upload', cls: 'accent', run: uploadSaves }]
        : aiProblem() === 'unanswered' ? [{ label: 'Try again', run: () => void refreshAiAccess(currentUser()) }]
        : []);

  const saved = hasByokKey();
  const key = keyStatus();
  const usage = byId('aiUsageMeta');
  // A guest's key does nothing, but it's theirs to remove.
  byId('aiKeySection').hidden = mode === 'guest' && !saved;
  byId('aiKeyText').textContent = key.desc;
  usage.hidden = !key.usage;
  usage.textContent = key.usage;
  const remove = { label: 'Remove key', cls: 'danger', run: removeKey };
  renderActions(byId('aiKeyActions'),
    !saved ? [{ label: 'Add free Gemini key', cls: 'accent', run: () => openByokModal() }]
      : mode === 'guest' ? [remove]
        : [
          ownKeyPaused() ? { label: 'Use this key', cls: 'accent', run: allowOwnKey }
            : { label: testingInSettings ? 'Testing…' : 'Test connection', disabled: testingInSettings, run: () => void runSettingsConnectionTest() },
          byokErrorReason() ? { label: 'Fix key', cls: 'accent', run: () => openByokModal() } : { label: 'Change key', run: () => openByokModal() },
          remove,
        ]);
}

function updateByokPasteBtn(): void {
  const input = byId<HTMLInputElement>('byokInput');
  const pasteBtn = byId('byokPasteBtn');
  const canRead = typeof navigator !== 'undefined' && !!navigator.clipboard?.readText;
  pasteBtn.hidden = !canRead || input.value.trim().length > 0;
}

export function openByokModal(opts: ByokModalOptions = {}): void {
  const input = byId<HTMLInputElement>('byokInput');
  const existing = getByokKey() || '';
  input.value = existing;
  input.type = 'password';
  byId('byokRevealBtn').textContent = 'Show';
  byId('byokRevealBtn').setAttribute('aria-label', 'Show key');

  const error = byokErrorReason();
  const paused = !!existing && ownKeyPaused();
  byId('byokTitle').textContent = error ? 'Update your Gemini key' : paused ? 'Use your Gemini key again?' : existing ? 'Change your Gemini key' : 'Add your free Gemini key';
  byId('byokIntro').textContent = error
    || (paused ? 'It\'s switched off because you turned AI off earlier. Save it again to use it. ' : '')
      + (opts.reason && !existing ? `Add a free Gemini key from Google AI Studio to ${opts.reason}. ` : '')
      + 'Backpocket uses your key for plans and playful reminders, and with AI on, for sorting when you reach the daily limit.';
  byId('byokCancelBtn').textContent = existing ? 'Cancel' : 'Not now';

  byId('byokError').hidden = true;
  byId('byokSuccess').hidden = true;
  updateByokPasteBtn();
  openModal(byId('byokModal'));
}

async function saveByok(): Promise<void> {
  const input = byId<HTMLInputElement>('byokInput');
  const key = input.value.trim().replace(/^["']|["']$/g, '');
  const err = byId('byokError');
  const okEl = byId('byokSuccess');
  err.hidden = true;
  okEl.hidden = true;

  if (!looksLikeGeminiKey(key)) {
    err.textContent = 'That doesn\'t look like a Gemini API key. Copy the full key from Google AI Studio.';
    err.hidden = false;
    return;
  }

  const btn = byId<HTMLButtonElement>('byokSaveBtn');
  const res = await runButtonProgress(btn, () => testByokKey(key), {
    workingLabel: 'Testing key…',
    doneLabel: 'Verified',
    isSuccess: (r) => (r as { ok: boolean }).ok,
  });

  if (!res.ok) {
    err.textContent = res.message;
    err.hidden = false;
    return;
  }

  setByokKey(key);
  setByokHealth(res);
  byokKeyChanged();
  allowOwnKey();
  setTestResult(res.message, true);
  okEl.textContent = res.message;
  okEl.hidden = false;
  closeModal(byId('byokModal'));
  showToast('Gemini key saved on this device', true);
}

export function initAiUi(): void {
  const modal = byId('byokModal');
  const input = byId<HTMLInputElement>('byokInput');

  byId<HTMLInputElement>('aiEnabledToggle').addEventListener('change', (e) => void onSwitch(e.target as HTMLInputElement));

  byId<HTMLFormElement>('byokForm').onsubmit = (e) => { e.preventDefault(); void saveByok(); };
  byId('byokCancelBtn').onclick = () => closeModal(modal);

  input.addEventListener('input', () => {
    byId('byokError').hidden = true;
    updateByokPasteBtn();
  });

  byId('byokRevealBtn').onclick = () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    byId('byokRevealBtn').textContent = show ? 'Hide' : 'Show';
    byId('byokRevealBtn').setAttribute('aria-label', show ? 'Hide key' : 'Show key');
  };

  byId('byokPasteBtn').onclick = async () => {
    try {
      const raw = (await navigator.clipboard.readText()).trim().replace(/^["']|["']$/g, '');
      if (!raw) { showToast('Your clipboard is empty.', false); return; }
      input.value = raw;
      byId('byokError').hidden = true;
      updateByokPasteBtn();
      byId('byokSaveBtn').focus();
    } catch {
      showToast('Paste your key directly into the field.', false);
      input.focus();
    }
  };

  initAiConsent();
  onAiModeChange(() => { renderAiSettings(); renderMain(); });
  renderAiSettings();
}
