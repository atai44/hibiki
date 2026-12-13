# Hibiki: handoff to Claude

**Status (updated):** steps 1–5 below are implemented. `python server.py` serves the studio at http://localhost:8765; see `README.md`. Acceptance checks are in `tests/test_server.py` and `tests/e2e-studio.cjs`. Not yet verified: a real (non-fake) microphone, Safari/Firefox, a successful YouTube download (the build sandbox blocks YouTube), Whisper transcription and the phone model with real weights.

_Original status: working speech-processing components and starter lesson; unfinished website. No GPU is required._

## Product brief

Build a Japanese shadowing studio. Accept uploaded recordings or a video link and extract audio, automatically split it into short practice chunks, and let the learner listen, shadow with the reference, record solo, keep takes and retake. Pitch feedback must use a continuous contour measured from the actual speaker and learner, never a dictionary curve. Pronunciation should show a meaningful acoustic representation and the target mouth shape. Use strong models where available; don't present acoustic similarity as a validated pronunciation score.

## What's in this archive

| Component | Where to start |
| --- | --- |
| Designed UI shell and responsive styling | `studio.template.html`, `static/studio.css`, `static/kissaten.svg`, bundled Japanese font and license |
| Offline/browser audio processing | `static/browser-audio.js`: `AudioLab.decode(blob)`, `split(buffer)`, `analyze(buffer,start,end)`, `compare(ref,take)`, `wav(buffer,start,end)` |
| Reference lesson for an immediate working demo | `static/demo/lesson.wav`, `lesson.json` (phrase timestamps, Japanese, romaji, English), `analyses.json` (actual neural analyses in phrase order), `CREDITS.md` |
| Upload/video processing | `media_import.py`, `MEDIA_IMPORT.md`: `prepare_upload`, `prepare_link`, `chunks`. Pause splitting works offline; optional faster-whisper `large-v3-turbo` gives Japanese transcripts. YouTube extraction can be blocked by the provider; offer upload instead. |
| Pitch and spectral comparison | `analysis.py`, `docs/acoustic-analysis.md`: `analyze(path)`, `compare(reference,take)`. SwiftF0 neural pitch, Praat fallback. Unvoiced frames are null; the log-mel spectrogram is frequency-major. |
| Optional Japanese phone comparison | `phone_feedback.py`, `PHONES.md`: `phone_feedback(ref_wav,take_wav)`. CPU HuBERT phoneme CTC, guarded comparison. Pinned model download and opt-in switch are documented. |

## Recommended next steps

1. **Wire the starter lesson first.** Serve the template and static assets, replace the template's `__CSS__`, `__ART__`, `__DEMO__`, `__AUDIO__` and `__APP__` slots or convert them to normal resource references. Add the missing controller and icons. Make selecting and playing a timed chunk work before enabling import. The template alone won't run. Credit the Mei voice as specified in `static/demo/CREDITS.md`.
2. **Complete the practice loop.** Implement microphone permission handling, record-along (headphones) and solo modes, stop/replay/retake, and IndexedDB for kept clips. Release mic tracks and revoke object URLs. Use localhost or HTTPS. Make storage and microphone failures visible.
3. **Wire the sound lab.** Plot both F0 traces with time and pitch units and gaps over unvoiced frames. Add reference/take log-mel views with shared scales and the comparison messages. The mouth-guide tab is only a shell: add clearly labeled target lip/tongue illustrations, link them to the relevant sound when known, and avoid suggesting the learner's actual mouth position was measured.
4. **Wrap the Python modules in a local-only API.** Import uploads or supported YouTube URLs, return decoded audio and chunks, and analyze pairs of short WAV clips for feedback. Preserve the existing input caps and link allowlist; do not expose the downloader as a public proxy. Make model availability explicit and distinguish offline browser analysis from neural server analysis.
5. **Acceptance test in a real browser.** From the starter lesson, play one phrase, record in each mode, compare, retake, save, reload and replay the kept take. Repeat with an upload, a valid video URL and a blocked URL. Test silence, denied mic, narrow layout and missing model weights. Browser recording, full-site integration and visual review were not completed before handoff.

## Cheap checks in a fresh environment

```sh
node --test tests/browser-audio.test.cjs
python -m venv .venv && . .venv/bin/activate
python -m pip install -r requirements-analysis.txt -r requirements-media.txt
python -m unittest discover -s tests -p test_speech_analysis.py -v
python -m unittest discover -s tests -p test_media_import.py -v
```

See `PHONES.md` for the optional phoneme model and its smoke test; `MEDIA_IMPORT.md` for Whisper setup. Model caches, installed packages, temporary recordings, and logs are intentionally excluded. No need to regenerate the café WAV or precomputed analyses to use them.
