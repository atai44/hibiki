# Hibiki

Japanese shadowing practice that runs entirely in the browser.

1. Upload a recording of Japanese speech. It is transcribed with Whisper and split into phrases.
2. Play a phrase. Each word lights up as it is spoken.
3. Record yourself after a 3-second countdown, either along with the reference (use headphones) or solo.
4. Compare the pitch contour and spectrogram with the original, then keep the take or retake it.

Nothing is uploaded. Audio, transcripts and saved takes stay in your browser (IndexedDB).

## How it works

| File | Role |
| --- | --- |
| `web/index.html`, `style.css`, `app.js` | The page |
| `web/recorder-worklet.js` | Raw microphone capture (saved as WAV) |
| `web/asr-worker.js` | Whisper through transformers.js, with word timestamps. It tries large-v3-turbo on WebGPU, then small, then base. The model downloads from Hugging Face on the first import and is cached by the browser. |
| `web/analysis.js` | SwiftF0 neural pitch through onnxruntime-web (`web/models`, MIT), and the take-vs-reference comparison |
| `web/audio.js` | Decoding, pause splitting, spectrum, and a fallback YIN pitch tracker |
| `web/mouth.js` | Target mouth-shape diagrams |

Every push to `main` publishes `web/` to GitHub Pages (`.github/workflows/pages.yml`).

## Tests

```sh
node --test tests/browser-audio.test.cjs
HIBIKI_LIBS=<dir with onnxruntime-web and @huggingface/transformers> node tests/e2e.cjs   # Playwright + Chromium
```

The café recording in `tests/fixtures` is synthesized speech (CC BY 3.0; see `CREDITS.md`) and is used only by the tests.
