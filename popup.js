// TabScribe — popup UI. The popup is just a view: all capture state lives in
// the service worker, so closing/reopening the popup never stops a session.

const $ = (id) => document.getElementById(id);
let state = null;
let settings = {};
let summaryText = '';

// --- pricing (USD). Approximate; update if provider prices change. ----------
const PRICING = {
  transcription: {
    // per minute of audio
    'gpt-4o-mini-transcribe': 0.003,
    'gpt-4o-transcribe': 0.006,
    'whisper-1': 0.006
  },
  chat: {
    // per 1,000,000 tokens { in, out }
    'gpt-4o-mini': { in: 0.15, out: 0.6 },
    'gpt-4o': { in: 2.5, out: 10.0 },
    'claude-haiku-4-5': { in: 1.0, out: 5.0 },
    'claude-sonnet-4-6': { in: 3.0, out: 15.0 }
  }
};

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (res) => {
      void chrome.runtime.lastError; // suppress "no receiver" warning
      resolve(res);
    });
  });
}

async function loadSettings() {
  const got = await chrome.storage.local.get('settings');
  settings = got.settings || {};
  return settings;
}

async function patchSettings(patch) {
  settings = { ...settings, ...patch };
  await chrome.storage.local.set({ settings });
}

function refreshSetup() {
  // Inline OpenAI key prompt — transcription always needs an OpenAI key.
  $('setup').style.display = settings.apiKey ? 'none' : 'block';
  return !!settings.apiKey;
}

async function loadTabs() {
  const tabs = (await send({ type: 'LIST_TABS' })) || [];
  const sel = $('tabSelect');
  sel.innerHTML = '';
  if (tabs.length === 0) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = 'No capturable tabs found';
    sel.appendChild(o);
    return;
  }
  for (const t of tabs) {
    const o = document.createElement('option');
    o.value = String(t.id);
    o.textContent = (t.audible ? '🔊 ' : '') + (t.title || t.url);
    if (t.active) o.selected = true;
    sel.appendChild(o);
  }
}

function statusLabel(s) {
  switch (s.status) {
    case 'capturing': return '● Recording “' + (s.tabTitle || 'tab') + '”';
    case 'finishing': return 'Finishing last chunk…';
    case 'error': return 'Error';
    default: return 'Idle';
  }
}

// --- cost estimation -------------------------------------------------------

function audioMinutes(s) {
  if (s.startedAt) {
    const end = s.endedAt || Date.now();
    const m = (end - s.startedAt) / 60000;
    if (m > 0.02) return m;
  }
  // Fallback: estimate from transcript length (~130 words/min of speech).
  const words = (s.transcript || '').trim().split(/\s+/).filter(Boolean).length;
  return words / 130;
}

function estTokens(text) {
  return Math.ceil((text || '').length / 4); // ~4 chars/token
}

function money(v) {
  return '$' + (v < 0.0001 ? '0.0000' : v.toFixed(4));
}

function renderCost() {
  const s = state || {};
  const tModel = $('transcribeModel').value;
  const sModel = $('summaryModel').value;

  const minutes = audioMinutes(s);
  const tRate = PRICING.transcription[tModel] ?? 0.006;
  const transCost = minutes * tRate;

  const inTok = estTokens(s.transcript);
  const outTok = Math.max(150, Math.min(1500, Math.round(inTok * 0.25)));
  const cp = PRICING.chat[sModel];
  const sumCost = cp ? (inTok * cp.in + outTok * cp.out) / 1e6 : 0;

  if (!s.transcript) {
    $('cost').textContent = `Est. ${tRate.toFixed(3)}/min to transcribe · summary priced after.`;
    return;
  }
  $('cost').textContent =
    `Est. — transcribe ${money(transCost)} (${minutes.toFixed(1)} min) · ` +
    `summary ~${money(sumCost)} · total ~${money(transCost + sumCost)}`;
}

function render() {
  const s = state || { status: 'idle', transcript: '', error: '' };
  const busy = s.status === 'capturing' || s.status === 'finishing';

  $('startBtn').style.display = busy ? 'none' : '';
  $('stopBtn').style.display = busy ? '' : 'none';
  $('stopBtn').disabled = s.status === 'finishing';
  $('tabSelect').disabled = busy;
  $('transcribeModel').disabled = busy; // takes effect on next Start
  $('statusText').textContent = statusLabel(s);

  const t = $('transcript');
  // Editable only when not capturing (live chunks would overwrite edits).
  t.contentEditable = busy ? 'false' : 'true';
  // Don't clobber the box while the user is editing it.
  if (document.activeElement !== t) {
    const atBottom = t.scrollHeight - t.scrollTop - t.clientHeight < 40;
    t.textContent = s.transcript || '';
    if (atBottom) t.scrollTop = t.scrollHeight;
  }

  $('error').textContent = s.error || '';
  $('error').style.display = s.error ? 'block' : 'none';

  const hasText = !!(s.transcript && s.transcript.trim());
  $('copyBtn').disabled = !hasText;
  $('downloadBtn').disabled = !hasText;
  $('summarizeBtn').disabled = !hasText;
  $('clearBtn').disabled = busy || !(hasText || summaryText);

  renderCost();
}

function downloadText(text, base) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const blob = new Blob([text], { type: 'text/markdown' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${base}-${stamp}.md`;
  a.click();
  URL.revokeObjectURL(url);
}

// --- summarization (OpenAI chat or Claude messages) ------------------------

const SUMMARY_SYSTEM =
  'You convert a raw lecture/tutorial transcript into thorough, faithful study notes ' +
  'in Markdown.\n\n' +
  'COMPLETENESS — capture everything that matters; do not drop points to be brief:\n' +
  '- Include every distinct concept, definition, claim, example, step, named entity, ' +
  'number, and recommendation in the transcript.\n' +
  '- Preserve the argument’s logic. If the speaker says two things share a cause or ARE ' +
  'the same thing, state that explicitly — do not split one idea into unrelated bullets.\n' +
  '- Keep the concrete examples and contrasts the speaker uses to illustrate points.\n' +
  '- Begin with a one-line statement of the central thesis, then organize the rest under ' +
  'clear headings, ending with a "Takeaways" / practical-advice section if the transcript ' +
  'has one.\n\n' +
  'FIDELITY — no hallucination:\n' +
  '- Use ONLY what is in the transcript. Do not add outside knowledge, definitions, or ' +
  'examples the speaker did not give.\n' +
  '- Do not infer, extrapolate, or strengthen a claim beyond what was said.\n' +
  '- Keep technical terms, names, numbers, and quotes exact. Preserve the speaker’s hedges ' +
  '(e.g. "may", "some") rather than resolving them. When in doubt, omit rather than invent.\n\n' +
  'Output Markdown only — no preamble about what you are doing.';

const COMPACT_SYSTEM =
  'You convert a raw lecture/tutorial transcript into the SHORTEST faithful study notes ' +
  'in Markdown that still contain EVERY important point.\n\n' +
  'Compactness means removing WORDS, never information:\n' +
  '- Terse bullet fragments, not full sentences. Single level where possible.\n' +
  '- No introduction, no overview sentence, no conclusion, no closing or meta remarks ' +
  '("In summary", "This lesson covered", "Hope this helps").\n' +
  '- Drop filler, greetings, repetition, and asides — but KEEP every distinct concept, ' +
  'definition, claim, example, step, named entity, number, and recommendation.\n' +
  '- Preserve the argument’s logic, including any "these are the same thing / share a cause" ' +
  'relationships. Lead with the central thesis as the first bullet.\n\n' +
  'FIDELITY — no hallucination:\n' +
  '- Use ONLY what is in the transcript. No outside knowledge, no inference beyond what is ' +
  'stated. Keep terms, names, numbers, and quotes exact. When in doubt, omit rather than invent.\n\n' +
  'Output Markdown bullets only.';

async function summarizeOpenAI(model, transcript, system) {
  const res = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + settings.apiKey,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      model,
      temperature: 0.2, // stay faithful to the transcript; reduce drift
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: transcript }
      ]
    })
  });
  if (!res.ok) throw new Error(`OpenAI ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content || '(empty summary)';
  const u = data.usage || {};
  return { text, inTok: u.prompt_tokens, outTok: u.completion_tokens };
}

async function summarizeClaude(model, transcript, system) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': settings.anthropicKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
      // Required for browser/extension-origin requests:
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify({
      model,
      max_tokens: 4096,
      temperature: 0.2, // stay faithful to the transcript; reduce drift
      system,
      messages: [{ role: 'user', content: transcript }]
    })
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const text =
    (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n') ||
    '(empty summary)';
  const u = data.usage || {};
  return { text, inTok: u.input_tokens, outTok: u.output_tokens };
}

async function summarize() {
  const transcript = (state && state.transcript) || '';
  if (!transcript.trim()) return;

  const model = $('summaryModel').value;
  const system = $('compactChk').checked ? COMPACT_SYSTEM : SUMMARY_SYSTEM;
  const isClaude = model.startsWith('claude');
  const key = isClaude ? settings.anthropicKey : settings.apiKey;
  if (!key) {
    $('summary').textContent = isClaude
      ? 'Add an Anthropic API key in ⚙ Settings to summarize with Claude.'
      : 'Add an OpenAI API key above to summarize.';
    if (!isClaude) refreshSetup();
    return;
  }

  const btn = $('summarizeBtn');
  btn.disabled = true;
  $('summary').textContent = 'Summarizing…';

  try {
    const r = isClaude
      ? await summarizeClaude(model, transcript, system)
      : await summarizeOpenAI(model, transcript, system);
    summaryText = r.text;
    $('summary').textContent = summaryText;
    $('copySummaryBtn').disabled = false;
    $('downloadSummaryBtn').disabled = false;

    const cp = PRICING.chat[model];
    if (cp && r.inTok != null && r.outTok != null) {
      const cost = (r.inTok * cp.in + r.outTok * cp.out) / 1e6;
      $('cost').textContent =
        `Summary done — ${model}: ${r.inTok} in / ${r.outTok} out tokens · actual ${money(cost)}`;
    }
  } catch (e) {
    $('summary').textContent = 'Summary failed: ' + e.message;
  } finally {
    btn.disabled = false;
  }
}

// --- wiring ----------------------------------------------------------------

$('saveKeyBtn').addEventListener('click', async () => {
  const key = $('apiKeyInline').value.trim();
  if (!key) return;
  await patchSettings({ apiKey: key });
  $('apiKeyInline').value = '';
  refreshSetup();
});

$('transcribeModel').addEventListener('change', async (e) => {
  await patchSettings({ model: e.target.value });
  renderCost();
});

$('summaryModel').addEventListener('change', async (e) => {
  await patchSettings({ summaryModel: e.target.value });
  renderCost();
});

$('compactChk').addEventListener('change', async (e) => {
  await patchSettings({ compact: e.target.checked });
});

$('startBtn').addEventListener('click', async () => {
  await loadSettings();
  if (!refreshSetup()) return; // no OpenAI key -> setup box stays open
  const tabId = parseInt($('tabSelect').value, 10);
  if (!tabId) return;
  await send({ type: 'START_CAPTURE', tabId });
  state = await send({ type: 'GET_STATE' });
  render();
});

$('stopBtn').addEventListener('click', async () => {
  await send({ type: 'STOP_CAPTURE' });
  state = await send({ type: 'GET_STATE' });
  render();
});

$('copyBtn').addEventListener('click', () => {
  navigator.clipboard.writeText((state && state.transcript) || '');
});

$('downloadBtn').addEventListener('click', () => {
  downloadText((state && state.transcript) || '', 'transcript');
});

// Persist manual edits to the transcript when the user clicks away.
$('transcript').addEventListener('blur', async () => {
  const t = $('transcript');
  if (t.contentEditable !== 'true') return;
  const edited = t.innerText.replace(/\n+$/, '');
  if (!state || edited === (state.transcript || '')) return;
  await send({ type: 'SET_TRANSCRIPT', text: edited });
  state = await send({ type: 'GET_STATE' });
  render();
});

$('clearBtn').addEventListener('click', async () => {
  await send({ type: 'CLEAR_SESSION' });
  state = await send({ type: 'GET_STATE' });
  summaryText = '';
  $('summary').textContent = '';
  $('copySummaryBtn').disabled = true;
  $('downloadSummaryBtn').disabled = true;
  render();
});

$('summarizeBtn').addEventListener('click', summarize);

$('copySummaryBtn').addEventListener('click', () => {
  navigator.clipboard.writeText(summaryText || '');
});

$('downloadSummaryBtn').addEventListener('click', () => {
  if (summaryText) downloadText(summaryText, 'summary');
});

$('settingsLink').addEventListener('click', () => chrome.runtime.openOptionsPage());

// Live updates pushed from the service worker.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'STATE_UPDATED') {
    state = msg.state;
    render();
  }
});

(async function init() {
  await loadSettings();
  refreshSetup();
  $('transcribeModel').value = settings.model || 'gpt-4o-mini-transcribe';
  $('summaryModel').value = settings.summaryModel || 'gpt-4o-mini';
  $('compactChk').checked = !!settings.compact;
  await loadTabs();
  state = await send({ type: 'GET_STATE' });
  render();
})();
