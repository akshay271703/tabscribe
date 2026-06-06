// TabScribe — settings page. Persists to chrome.storage.local.

const DEFAULTS = {
  apiKey: '',
  anthropicKey: '',
  model: 'gpt-4o-mini-transcribe',
  summaryModel: 'gpt-4o-mini',
  chunkSeconds: 25,
  language: ''
};

const el = {
  apiKey: document.getElementById('apiKey'),
  anthropicKey: document.getElementById('anthropicKey'),
  model: document.getElementById('model'),
  summaryModel: document.getElementById('summaryModel'),
  chunkSeconds: document.getElementById('chunkSeconds'),
  language: document.getElementById('language'),
  status: document.getElementById('status'),
  saveBtn: document.getElementById('saveBtn')
};

async function load() {
  const { settings } = await chrome.storage.local.get('settings');
  const s = { ...DEFAULTS, ...(settings || {}) };
  el.apiKey.value = s.apiKey;
  el.anthropicKey.value = s.anthropicKey;
  el.model.value = s.model;
  el.summaryModel.value = s.summaryModel;
  el.chunkSeconds.value = s.chunkSeconds;
  el.language.value = s.language;
}

async function save() {
  const chunk = parseInt(el.chunkSeconds.value, 10);
  // Merge so we don't clobber fields the popup also writes.
  const { settings: existing } = await chrome.storage.local.get('settings');
  const settings = {
    ...(existing || {}),
    apiKey: el.apiKey.value.trim(),
    anthropicKey: el.anthropicKey.value.trim(),
    model: el.model.value,
    summaryModel: el.summaryModel.value,
    chunkSeconds: Math.max(10, Math.min(60, Number.isFinite(chunk) ? chunk : 25)),
    language: el.language.value.trim()
  };
  await chrome.storage.local.set({ settings });
  el.chunkSeconds.value = settings.chunkSeconds;
  el.status.textContent = 'Saved ✓';
  setTimeout(() => (el.status.textContent = ''), 1500);
}

el.saveBtn.addEventListener('click', save);
load();
