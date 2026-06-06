// TabScribe — service worker (orchestrator + session source of truth).
//
// Responsibilities:
//   - List capturable tabs for the popup picker.
//   - On START: get a tab-capture stream id, spin up the offscreen document,
//     and hand it the stream id + settings.
//   - Hold session state (status + accumulated transcript) in chrome.storage.session
//     so the popup can re-render after it reopens and so state survives a
//     service-worker restart while the offscreen document keeps capturing.
//   - Relay transcript chunks / errors coming back from the offscreen document.
//
// Message protocol:
//   popup    -> sw : { type: LIST_TABS | GET_STATE | START_CAPTURE | STOP_CAPTURE }
//   sw       -> off: { target:'offscreen', type: START | STOP, ... }
//   off      -> sw : { target:'background', type: CAPTURE_STARTED | CAPTURE_STOPPED |
//                      TRANSCRIPT_CHUNK | CAPTURE_ERROR | CAPTURE_FAILED, ... }
//   sw       -> all: { type: STATE_UPDATED, state }  (popup listens; others ignore)

const OFFSCREEN_PATH = 'offscreen.html';

const DEFAULT_SETTINGS = {
  apiKey: '',
  model: 'gpt-4o-mini-transcribe',
  chunkSeconds: 25,
  language: ''
};

function defaultState() {
  return {
    status: 'idle', // idle | capturing | finishing | error
    tabId: null,
    tabTitle: '',
    transcript: '',
    error: '',
    startedAt: null,
    endedAt: null
  };
}

// --- state helpers ---------------------------------------------------------

async function getState() {
  const { session } = await chrome.storage.session.get('session');
  return session || defaultState();
}

async function setState(patch) {
  const next = { ...(await getState()), ...patch };
  await chrome.storage.session.set({ session: next });
  // Broadcast to the popup (ignored by everyone else). Swallow "no receiver".
  chrome.runtime.sendMessage({ type: 'STATE_UPDATED', state: next }).catch(() => {});
  return next;
}

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

// --- offscreen document lifecycle ------------------------------------------

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ['USER_MEDIA'],
    justification: 'Capture and record the selected tab’s audio for transcription.'
  });
}

async function closeOffscreen() {
  if (await hasOffscreen()) {
    try { await chrome.offscreen.closeDocument(); } catch (_) {}
  }
}

// --- tab listing -----------------------------------------------------------

function isCapturable(url) {
  return !!url && /^(https?|file):/.test(url);
}

async function listTabs() {
  // Prefer tabs that are actually making sound; fall back to all normal tabs.
  let tabs = await chrome.tabs.query({ audible: true });
  if (tabs.length === 0) tabs = await chrome.tabs.query({});
  return tabs
    .filter((t) => isCapturable(t.url))
    .map((t) => ({
      id: t.id,
      title: t.title,
      url: t.url,
      favIconUrl: t.favIconUrl,
      audible: !!t.audible,
      active: !!t.active
    }));
}

// --- capture control -------------------------------------------------------

async function startCapture(targetTabId) {
  const settings = await getSettings();
  if (!settings.apiKey) {
    await setState({ status: 'error', error: 'No OpenAI API key set. Open Settings to add one.' });
    return;
  }

  let tab;
  try {
    tab = await chrome.tabs.get(targetTabId);
  } catch (_) {
    await setState({ status: 'error', error: 'That tab no longer exists.' });
    return;
  }

  let streamId;
  try {
    // Must run after a user invocation (the popup is open + Start was clicked).
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId });
  } catch (e) {
    await setState({
      status: 'error',
      error: 'Could not start tab capture: ' + e.message +
        ' (Tip: capturing works most reliably on the active tab.)'
    });
    return;
  }

  await ensureOffscreen();
  await setState({
    status: 'capturing',
    tabId: targetTabId,
    tabTitle: tab.title || '',
    transcript: '',
    error: '',
    startedAt: Date.now(),
    endedAt: null
  });
  chrome.runtime.sendMessage({ target: 'offscreen', type: 'START', streamId, settings }).catch(() => {});
}

async function stopCapture() {
  const s = await getState();
  if (s.status === 'idle') return;
  await setState({ status: 'finishing' });
  if (await hasOffscreen()) {
    // Offscreen flushes its final chunk, then replies CAPTURE_STOPPED.
    chrome.runtime.sendMessage({ target: 'offscreen', type: 'STOP' }).catch(() => {});
  } else {
    await setState({ status: 'idle' });
  }
}

async function appendTranscript(text) {
  if (!text || !text.trim()) return;
  const s = await getState();
  const sep = s.transcript && !/\s$/.test(s.transcript) ? ' ' : '';
  await setState({ transcript: s.transcript + sep + text.trim() });
}

async function onCaptureStopped() {
  await closeOffscreen();
  await setState({ status: 'idle', endedAt: Date.now() });
}

// Reset the session to a blank slate (transcript, status, timing). Ignored
// while a capture is in progress — stop first.
async function clearSession() {
  const s = await getState();
  if (s.status === 'capturing' || s.status === 'finishing') return;
  await setState(defaultState());
}

// Persist a user-edited transcript. Ignored while capturing so live chunks
// don't fight the user's edits.
async function setTranscript(text) {
  const s = await getState();
  if (s.status === 'capturing' || s.status === 'finishing') return;
  await setState({ transcript: text || '' });
}

// --- message routing -------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // Messages destined for the offscreen document are handled there, not here.
  if (msg.target === 'offscreen') return;

  (async () => {
    switch (msg.type) {
      case 'LIST_TABS':
        sendResponse(await listTabs());
        break;
      case 'GET_STATE':
        sendResponse(await getState());
        break;
      case 'START_CAPTURE':
        await startCapture(msg.tabId);
        sendResponse({ ok: true });
        break;
      case 'STOP_CAPTURE':
        await stopCapture();
        sendResponse({ ok: true });
        break;
      case 'CLEAR_SESSION':
        await clearSession();
        sendResponse({ ok: true });
        break;
      case 'SET_TRANSCRIPT':
        await setTranscript(msg.text);
        sendResponse({ ok: true });
        break;

      // From the offscreen document:
      case 'TRANSCRIPT_CHUNK':
        await appendTranscript(msg.text);
        break;
      case 'CAPTURE_STARTED':
        // status already set to 'capturing' in startCapture()
        break;
      case 'CAPTURE_STOPPED':
        await onCaptureStopped();
        break;
      case 'CAPTURE_ERROR':
        // Non-fatal (e.g. one chunk failed). Surface it but keep capturing.
        await setState({ error: msg.error });
        break;
      case 'CAPTURE_FAILED':
        // Fatal (e.g. getUserMedia failed). Tear down.
        await closeOffscreen();
        await setState({ status: 'error', error: msg.error });
        break;
    }
  })();

  return true; // keep the channel open for async sendResponse
});

// If the captured tab is closed, stop gracefully.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const s = await getState();
  if ((s.status === 'capturing' || s.status === 'finishing') && s.tabId === tabId) {
    await stopCapture();
  }
});
