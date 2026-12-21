import { AI_CONFIG } from '@shared/config.ts';
import {
  aiMode, aiReady, aiSettled, byokErrorReason, byokKeyChanged, clearByokInvalid, onAiModeChange, refreshAiAccess,
} from '../ai/access';
import {
  getByokHealth, getByokKey, getByokUsage, looksLikeGeminiKey, setByokHealth, setByokKey, testByokKey,
} from '../ai/byok';
import { AI_PRIVACY_NOTE } from '../ai/notice';
import { currentUser } from '../cloud/auth';
import { CLOUD_CONFIGURED, SHARED_AI_ENABLED } from '../config';
import { store } from '../data/store';
import { onFreshSignIn } from './account';
import { byId } from './dom';
import { runButtonProgress } from './interactions';
import { closeModal, onModalClose, openModal } from './modal';
import { openSettings } from './settings';
import { showToast } from './toast';
import { renderMain } from './view';

// AI settings (status, key diagnostics, transparency, bring-your-own-key),
// post-sign-in guided setup, and the gate every AI entry point goes through.

export interface ByokModalOptions {
  /** Post-Google-sign-in prompt (dismissing sets aiOnboardingDismissed). */
  onboarding?: boolean;
  /** Feature that triggered the prompt, e.g. "make plans". */
  reason?: string;
}

let modalOnboarding = false;
let testingInSettings = false;

/**
 * True when AI can run now. Otherwise explains why and offers the next step:
 * both guests and signed-in users can connect their own free Gemini key.
 */
export function requireAi(what: string): boolean {
  if (aiReady()) return true;
  const mode = aiMode();
  if (mode === 'unavailable') showToast('AI isn\'t set up for this copy of Backpocket.', false);
  else if (mode === 'checking') showToast('Checking AI access… try again in a moment.', false);
  else if (mode === 'byok-error') openByokModal({ reason: what });
  else if (mode === 'guest' || mode === 'needs-key') openByokModal({ reason: what });
  else if (!store.settings.aiEnabled) showToast('AI is turned off in Settings.', false, [{ label: 'Settings', onClick: openSettings }]);
  return false;
}

function statusMeta(): { dot: string; title: string; desc: string; usage: string } {
  const mode = aiMode();
  const usage = getByokUsage();
  const usageLine = `${AI_CONFIG.model} · ${usage.used} of ${usage.limit} calls today`;
  switch (mode) {
    case 'unavailable':
      return { dot: 'local', title: 'Unavailable', desc: 'Not available in this build.', usage: '' };
    case 'checking':
      return { dot: 'syncing', title: 'Checking AI…', desc: 'Verifying access for this session.', usage: '' };
    case 'byok': {
      const enabled = store.settings.aiEnabled;
      const health = getByokHealth();
      const extra = health?.ok && health.latencyMs ? ` Last check passed (${health.latencyMs} ms).` : '';
      return {
        dot: enabled ? 'synced' : 'local',
        title: enabled ? 'Connected · Your Gemini key' : 'Paused · Your Gemini key',
        desc: 'Stored only on this device. Calls go straight to Google Gemini.' + extra,
        usage: usageLine,
      };
    }
    case 'byok-error':
      return {
        dot: 'error',
        title: 'Key needs attention',
        desc: byokErrorReason() || 'Google rejected your saved Gemini key. Update or test it below.',
        usage: usageLine,
      };
    case 'server':
      return {
        dot: store.settings.aiEnabled ? 'synced' : 'local',
        title: store.settings.aiEnabled ? 'On · Shared key (fallback)' : 'Paused · Shared key',
        desc: 'You can switch to your own free Gemini key anytime for your own quota and direct calls.',
        usage: AI_CONFIG.model,
      };
    case 'needs-key':
    case 'guest':
    default:
      return {
        dot: 'local',
        title: 'AI is off · Free local tools active',
        desc: 'Keyword search, natural-language filters, folders, Daily Queue and checklists all work without a key. Add a free Gemini key anytime for AI sorting and plans.',
        usage: '',
      };
  }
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
    const embedNote = res.embedOk === false ? ' (embeddings model unavailable)' : '';
    setTestResult(res.message + embedNote, true);
  } else {
    setTestResult(res.message, false);
  }
  renderAiSettings();
}

function renderAiSettings(): void {
  const mode = aiMode();
  const section = byId('settingsAi');
  section.hidden = mode === 'unavailable';
  const info = statusMeta();
  byId('aiStatusDot').dataset.status = info.dot;
  byId('aiStatusTitle').textContent = info.title;
  byId('aiStatusText').textContent = info.desc;
  const usageEl = byId('aiUsageMeta');
  usageEl.hidden = !info.usage;
  usageEl.textContent = info.usage;
  byId('aiPrivacyNote').textContent = AI_PRIVACY_NOTE;

  const toggle = byId<HTMLInputElement>('aiEnabledToggle');
  toggle.checked = store.settings.aiEnabled;
  byId('aiToggleRow').hidden = !(mode === 'server' || mode === 'byok');

  // Discreet optional fallback check only when signed in without a BYOK key.
  const recheckBtn = byId<HTMLButtonElement>('aiRecheckBtn');
  recheckBtn.hidden = !(SHARED_AI_ENABLED && CLOUD_CONFIGURED && currentUser() && (mode === 'needs-key' || mode === 'server'));

  const actions = byId('aiActions');
  actions.replaceChildren();
  const add = (label: string, fn: () => void, cls = 'row-btn', disabled = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = label;
    b.disabled = disabled;
    b.onclick = fn;
    actions.appendChild(b);
  };

  if (mode === 'guest' || mode === 'needs-key') {
    add('Connect free Gemini key', () => openByokModal(), 'row-btn accent');
  } else if (mode === 'server') {
    add('Switch to my own free key', () => openByokModal(), 'row-btn accent');
  } else if (mode === 'byok' || mode === 'byok-error') {
    if (mode === 'byok-error') add('Fix key', () => openByokModal(), 'row-btn accent');
    add(testingInSettings ? 'Testing…' : 'Test connection', () => void runSettingsConnectionTest(), 'row-btn', testingInSettings);
    add('Change key', () => openByokModal());
    add('Remove key', () => {
      setByokKey(null);
      setTestResult(null);
      byokKeyChanged(currentUser());
      renderAiSettings();
      showToast('Key removed from this device', true);
    }, 'row-btn danger');
  }
}

function updateByokPasteBtn(): void {
  const input = byId<HTMLInputElement>('byokInput');
  const pasteBtn = byId('byokPasteBtn');
  const canRead = typeof navigator !== 'undefined' && !!navigator.clipboard?.readText;
  pasteBtn.hidden = !canRead || input.value.trim().length > 0;
}

export function openByokModal(opts: ByokModalOptions = {}): void {
  modalOnboarding = !!opts.onboarding;
  const input = byId<HTMLInputElement>('byokInput');
  const existing = getByokKey() || '';
  input.value = existing;
  input.type = 'password';
  byId('byokRevealBtn').textContent = 'Show';
  byId('byokRevealBtn').setAttribute('aria-label', 'Show key');

  const title = byId('byokTitle');
  const intro = byId('byokIntro');
  const cancel = byId('byokCancelBtn');

  if (opts.onboarding) {
    title.textContent = 'Add free AI to your account';
    intro.textContent = 'You\'re signed in and syncing. Connect a free Gemini key from Google AI Studio to unlock auto-sorting, search by meaning and folder plans, or skip for now and keep using free local tools.';
    cancel.textContent = 'Skip for now';
  } else if (aiMode() === 'byok-error') {
    title.textContent = 'Update your Gemini key';
    intro.textContent = byokErrorReason() || 'Google rejected your saved Gemini key. Paste a working key from Google AI Studio below.';
    cancel.textContent = 'Cancel';
  } else if (existing) {
    title.textContent = 'Change your Gemini key';
    intro.textContent = 'Update the Gemini API key stored in this browser. Calls go straight to Google using your own free quota.';
    cancel.textContent = 'Cancel';
  } else if (opts.reason) {
    title.textContent = 'Connect your free Gemini key';
    intro.textContent = `Add your own free Gemini key from Google AI Studio to ${opts.reason}. Your key stays on this device and works even without an account.`;
    cancel.textContent = 'Not now';
  } else {
    title.textContent = 'Connect your free Gemini key';
    intro.textContent = 'Unlock AI sorting, search by meaning and folder plans with Google\'s free tier. Works with or without a Backpocket account.';
    cancel.textContent = 'Not now';
  }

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
  store.setSettings({ aiEnabled: true, aiPreferByok: true, aiOnboardingDismissed: true });
  modalOnboarding = false;
  byokKeyChanged(currentUser());
  setTestResult(res.message, true);
  okEl.textContent = res.message;
  okEl.hidden = false;
  closeModal(byId('byokModal'));
  showToast('Gemini key verified on this device - AI is on', true);
}

export function initAiUi(): void {
  const modal = byId('byokModal');
  const input = byId<HTMLInputElement>('byokInput');

  byId<HTMLInputElement>('aiEnabledToggle').addEventListener('change', (e) => {
    store.setSettings({ aiEnabled: (e.target as HTMLInputElement).checked });
    renderMain();
  });

  byId<HTMLFormElement>('byokForm').onsubmit = (e) => { e.preventDefault(); void saveByok(); };
  byId('byokCancelBtn').onclick = () => {
    if (modalOnboarding) store.setSettings({ aiOnboardingDismissed: true });
    modalOnboarding = false;
    closeModal(modal);
  };
  onModalClose(modal, () => {
    if (modalOnboarding) {
      store.setSettings({ aiOnboardingDismissed: true });
      modalOnboarding = false;
    }
  });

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

  byId('aiRecheckBtn').onclick = async () => {
    const btn = byId<HTMLButtonElement>('aiRecheckBtn');
    btn.disabled = true;
    btn.textContent = 'Checking…';
    setTestResult(null);
    await refreshAiAccess(currentUser(), true);
    btn.disabled = false;
    btn.textContent = 'Check shared access';
    if (aiMode() === 'server') setTestResult('Shared fallback is active for this account.', true);
    else setTestResult('No shared key for this account. Connect your own free Gemini key above.', false);
    renderAiSettings();
  };

  onFreshSignIn(() => {
    void aiSettled().then(() => {
      if (aiMode() === 'needs-key' && !store.settings.aiOnboardingDismissed && !document.querySelector('.modal-backdrop.show')) {
        openByokModal({ onboarding: true });
      }
    });
  });

  onAiModeChange(() => { renderAiSettings(); renderMain(); });
  store.subscribe((c) => { if (c.kind === 'settings') renderAiSettings(); });
  renderAiSettings();
}
