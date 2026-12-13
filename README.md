# Hibiki 響 · Japanese shadowing studio

Practice Japanese by shadowing short phrases. Listen to a phrase, record yourself speaking along with it or solo, then compare pitch contours and sound profiles measured from both recordings. Kept takes stay in your browser.

## Run it

```sh
python -m venv .venv && . .venv/bin/activate
python -m pip install -r requirements-analysis.txt -r requirements-media.txt
python server.py            # http://localhost:8765
```

Open **http://localhost:8765** (or 127.0.0.1). Microphone access requires localhost or HTTPS. The server binds to loopback only and refuses other Host or Origin headers. It is for one trusted user, not a public service.

With no Python extras installed, the studio still works using the offline browser analysis (`static/browser-audio.js`): uploads are decoded and split in the browser, and link import is disabled. The UI labels which engine produced every result.

| Feature | Needs | Engine label in the UI |
| --- | --- | --- |
| Pitch and spectrum comparison | `requirements-analysis.txt` | *Neural analysis · local server* (SwiftF0, or Praat fallback) |
| Same, without the server extras | nothing | *Offline analysis · this browser* (YIN) |
| Upload import (audio or video) | FFmpeg (system or `imageio-ffmpeg`) | split by pauses on the server |
| YouTube link import | FFmpeg, `yt-dlp`, Node 22+ | YouTube may block server requests; upload instead |
| Japanese transcripts for imports | `faster-whisper`, `SHADOW_ASR_MODEL=large-v3-turbo` | see `MEDIA_IMPORT.md` |
| Sound-level (phone) hints | `SHADOW_PHONE_MODEL=1` + weights | see `PHONES.md` |

## Using the studio

- **Phrases**: pick a chunk, then press *Play reference*. Speed changes keep the pitch.
- **Record take**: *Shadow along* plays the reference while recording (wear headphones) and stops after the phrase. *Solo* records until you press Stop (30 s max).
- **Keep / Retake / Discard**: kept takes, and the imported recording they belong to, are stored in IndexedDB. *Saved takes* lists them for playback, deletion or reopening in the studio.
- **Sound lab**:
  - *Pitch contour* overlays both F0 traces, in Hz on a log scale or in semitones relative to each speaker's median. Unvoiced frames are left as gaps.
  - *Sound profile* shows both log-mel spectrograms on shared scales.
  - *Mouth guide* shows target lip and tongue illustrations for the sounds in the phrase. Hibiki does not measure your mouth.
- Keys: `Space` play, `R` record or stop, `←`/`→` change phrase.

The feedback describes acoustic differences from this one speaker. It is not a validated pronunciation score.

## Layout

| Path | Role |
| --- | --- |
| `server.py` | Static site and API: `GET /api/status`, `POST /api/import/upload`, `POST /api/import/link`, `GET /api/media/<id>.wav`, `POST /api/feedback` |
| `studio.template.html` | Page shell. The server fills its slots on each request. |
| `static/app.js`, `app.css` | Studio controller: playback, recording, IndexedDB, sound lab, library, import |
| `static/mouth.js`, `icons.js` | Articulation illustrations and kana-to-sound mapping; inline icons |
| `static/browser-audio.js` | Offline decode, split, analyze, compare and WAV export |
| `analysis.py`, `media_import.py`, `phone_feedback.py` | Python speech modules (see `docs/`, `MEDIA_IMPORT.md`, `PHONES.md`) |
| `static/demo/` | Starter café lesson (synthesized voice, CC BY 3.0, see `CREDITS.md`) |

## Tests

```sh
node --test tests/browser-audio.test.cjs
python -m unittest discover -s tests -p 'test_*.py' -v
# Browser acceptance (server running; Playwright + Chromium; fake microphone):
node tests/e2e-studio.cjs
```
