// TabScribe — offscreen document.
//
// The only place media + transcription network calls happen. It:
//   1. Turns the service worker's stream id into a real tab MediaStream.
//   2. Re-pipes that audio to the speakers so the user still hears the tab
//      (capturing a tab mutes it otherwise).
//   3. Records in self-contained ~N-second WebM files (stop/restart per chunk,
//      because MediaRecorder timeslice blobs after the first aren't decodable
//      on their own) and POSTs each to OpenAI for transcription.
//
// Ordering: each chunk gets a chronological sequence number; transcripts are
// forwarded to the background in that order even if their network requests
// resolve out of order.
// Final chunk: on STOP the last slice is always transcribed (any size) and all
// in-flight transcriptions finish before teardown, so trailing words aren't lost.

let mediaStream = null;
let audioCtx = null;
let recorder = null;
let chunkTimer = null;
let settings = null;
let stopping = false;

let chunkSeq = 0; // next chunk index to assign (chronological)
let nextEmit = 0; // next index to forward to the background
const pending = new Map(); // seq -> text, buffered until emittable in order
let inflight = []; // transcription promises, awaited before teardown

const MIN_BYTES = 1000; // skip near-empty *mid-stream* chunks (final is exempt)

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.target !== 'offscreen') return;
  if (msg.type === 'START') startCapture(msg.streamId, msg.settings);
  else if (msg.type === 'STOP') stopCapture();
});

function sendBg(type, extra) {
  chrome.runtime.sendMessage({ target: 'background', type, ...(extra || {}) }).catch(() => {});
}

function pickMime() {
  const prefs = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
  for (const m of prefs) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

// Forward transcript fragments to the background in chronological order,
// regardless of the order their network requests resolved.
function emitInOrder(seq, text) {
  pending.set(seq, text || '');
  while (pending.has(nextEmit)) {
    const t = pending.get(nextEmit);
    pending.delete(nextEmit);
    nextEmit++;
    if (t && t.trim()) sendBg('TRANSCRIPT_CHUNK', { text: t });
  }
}

async function startCapture(streamId, s) {
  settings = s;
  stopping = false;
  chunkSeq = 0;
  nextEmit = 0;
  pending.clear();
  inflight = [];

  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
      video: false
    });
  } catch (e) {
    sendBg('CAPTURE_FAILED', { error: 'Failed to capture tab audio: ' + e.message });
    return;
  }

  // Passthrough: keep the tab audible to the user while we record it.
  audioCtx = new AudioContext();
  audioCtx.createMediaStreamSource(mediaStream).connect(audioCtx.destination);

  sendBg('CAPTURE_STARTED', {});
  startRecorderCycle();
}

function startRecorderCycle() {
  if (!mediaStream) return;
  const chunks = [];
  const mime = pickMime();
  const rec = new MediaRecorder(mediaStream, mime ? { mimeType: mime } : undefined);
  recorder = rec;

  rec.ondataavailable = (e) => {
    if (e.data && e.data.size) chunks.push(e.data);
  };

  rec.onstop = async () => {
    clearTimeout(chunkTimer);
    const blob = new Blob(chunks, { type: rec.mimeType || 'audio/webm' });
    if (!stopping) {
      // Restart immediately so the capture gap at the seam stays minimal.
      startRecorderCycle();
      if (blob.size > MIN_BYTES) transcribeTracked(blob, chunkSeq++);
    } else {
      // Final chunk: transcribe it no matter how short so trailing words survive.
      if (blob.size > 0) transcribeTracked(blob, chunkSeq++);
      await Promise.allSettled(inflight); // let every chunk finish before teardown
      finishStop();
    }
  };

  rec.start();
  const seconds = Math.max(10, Math.min(60, settings.chunkSeconds || 25));
  chunkTimer = setTimeout(() => {
    if (rec.state === 'recording') rec.stop();
  }, seconds * 1000);
}

function transcribeTracked(blob, seq) {
  const p = transcribeBlob(blob, seq);
  inflight.push(p);
  return p;
}

async function transcribeBlob(blob, seq) {
  try {
    const ext = (blob.type || '').includes('ogg') ? 'ogg' : 'webm';
    const form = new FormData();
    form.append('file', blob, `chunk.${ext}`);
    form.append('model', settings.model || 'gpt-4o-mini-transcribe');
    form.append('response_format', 'text');
    if (settings.language) form.append('language', settings.language);

    const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + settings.apiKey },
      body: form
    });

    if (!res.ok) {
      const detail = (await res.text()).slice(0, 200);
      sendBg('CAPTURE_ERROR', { error: `Transcription failed (${res.status}): ${detail}` });
      emitInOrder(seq, ''); // unblock ordering so later chunks still flow
      return;
    }
    const text = await res.text();
    emitInOrder(seq, text);
  } catch (e) {
    sendBg('CAPTURE_ERROR', { error: 'Network error during transcription: ' + e.message });
    emitInOrder(seq, ''); // unblock ordering
  }
}

function stopCapture() {
  stopping = true;
  clearTimeout(chunkTimer);
  if (recorder && recorder.state === 'recording') {
    recorder.stop(); // onstop -> transcribe final -> await all -> finishStop()
  } else {
    Promise.allSettled(inflight).then(finishStop);
  }
}

function finishStop() {
  try { if (mediaStream) mediaStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
  try { if (audioCtx) audioCtx.close(); } catch (_) {}
  mediaStream = null;
  audioCtx = null;
  recorder = null;
  sendBg('CAPTURE_STOPPED', {});
}
