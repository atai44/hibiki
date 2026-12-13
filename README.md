# Hibiki

Japanese shadowing practice. Upload a recording and Hibiki splits it into phrases with a transcript. Play a phrase (the words light up as they're spoken), record yourself after a 3-second countdown, and compare pitch and spectrogram with the original. Takes you keep are stored in your browser.

## Run

```sh
python3 -m venv .venv && . .venv/bin/activate
python -m pip install -r requirements-analysis.txt -r requirements-media.txt
python server.py
```

Open http://localhost:8765. Microphone access requires localhost. The server only accepts connections from this machine.

- **Transcripts.** These come from Whisper `large-v3-turbo` through faster-whisper. The first import downloads the model (about 1.6 GB) from Hugging Face, and transcribing on a CPU can take a minute or more. Set `SHADOW_ASR_MODEL` to choose another model, for example `small` for speed, or `off` for no transcript. If Whisper can't run, the import still works: phrases are split at pauses, without text.
- **YouTube links** work when YouTube allows the download. Otherwise, upload the file.
- **Port in use?** Run `python server.py --port 8766`.

## Microphone troubleshooting

The mic level meter moves during the countdown. If it stays flat:

- **macOS:** open System Settings → Privacy & Security → Microphone and allow your browser, then restart the browser.
- **Input device:** check System Settings → Sound → Input.
- **Bluetooth headsets:** AirPods and similar switch to low-quality call audio while their mic is in use. Use the built-in mic with wired or Bluetooth headphones only for listening.

Hibiki records raw samples (WAV), not compressed browser audio.

## Files

| Path | What it is |
| --- | --- |
| `server.py` | Serves `static/` plus the local API (import, analysis) |
| `static/index.html`, `style.css`, `app.js` | The page |
| `static/recorder-worklet.js` | Microphone capture |
| `static/browser-audio.js` | Fallback decoding and analysis when the server packages are missing |
| `static/mouth.js` | Target mouth-shape diagrams |
| `analysis.py`, `media_import.py`, `phone_feedback.py` | Pitch and spectrum analysis, import and transcription, optional phone model (`PHONES.md`) |

## Tests

```sh
node --test tests/browser-audio.test.cjs
python -m unittest discover -s tests -p 'test_*.py'
node tests/e2e-studio.cjs     # with the server running; needs Playwright + Chromium
```
