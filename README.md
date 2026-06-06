# TabScribe — Tab Audio Transcriber

A Chrome extension (Manifest V3) that transcribes the audio of a chosen Chrome tab to text
in real time. Built for watching tutorials without manually taking notes.

- **Tab audio only** — it captures the tab you pick, never your microphone (no mic permission
  is requested).
- **Stays in the browser** — audio leaves only as transcription requests to OpenAI.
- **Live transcript** — recorded in ~25s chunks, so text streams in as the lesson plays.

## Install (load unpacked)

1. Go to `chrome://extensions`.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this project folder (the one containing `manifest.json`).
4. Pin the extension, then click it → the **⚙︎** gear → paste your **OpenAI API key** → Save.
   - Get a key at https://platform.openai.com/api-keys.

## Use

1. Open and play a tutorial tab (YouTube, Udemy, Anthropic, etc.).
2. Click the TabScribe icon, pick that tab in the dropdown, click **Start**.
3. You keep hearing the audio; transcript text appears within ~30s and keeps growing.
4. Click **Stop** when done, then **Copy** or **Download .md**.

Closing the popup does **not** stop capture — reopen it any time to see progress.

## Summary / notes

After transcribing, click **Summarize ✨** to turn the raw transcript into structured study
notes (overview → key concepts → takeaways). Both the raw transcript and the summary are kept
in separate panels, each independently copyable. Pick the summarizer from the **Summarize with**
dropdown:

- **OpenAI** (`gpt-4o-mini`, `gpt-4o`) — reuses your OpenAI key.
- **Claude** (`Haiku 4.5`, `Sonnet 4.6`) — needs an Anthropic key (add it in ⚙ Settings).

Tick **Compact** for the shortest possible notes — terse bullet fragments only, with no
intro, no conclusion, and no filler, while keeping every important fact, name, and step. The
choice is remembered between sessions.

A live **cost estimate** (transcription + summary) shows under the controls, and the exact
token cost is shown after each summary runs.

## Settings (⚙)

- **OpenAI API key** — required (transcription + OpenAI summaries).
- **Anthropic API key** — optional; only for Claude summaries.
- **Transcription model** — `gpt-4o-mini-transcribe` (default), `gpt-4o-transcribe`, `whisper-1`.
- **Summary model** — default summarizer (also switchable from the popup).
- **Chunk length** — 10–60s. Shorter = faster live text but more API calls.
- **Language hint** — optional ISO code (e.g. `en`) to skip auto-detect.

## Files

| File | Role |
| --- | --- |
| `manifest.json` | MV3 config + permissions (`tabCapture`, `offscreen`, `storage`, `tabs`) |
| `background.js` | Service worker: orchestration + session state |
| `offscreen.html/js` | Captures tab audio, re-pipes it to speakers, chunk-records, calls OpenAI |
| `popup.html/js/css` | UI: tab picker, start/stop, live transcript, copy/download |
| `options.html/js` | API key + model/chunk/language settings |

## Roadmap

- Per-session history / saved transcripts.
- Timestamped transcript segments.
