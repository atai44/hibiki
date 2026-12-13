# Acoustic analysis

Install `requirements-analysis.txt` for the Python backend. [SwiftF0](https://github.com/lars76/swift-f0) ships its pretrained pitch model in the wheel, so there is no checkpoint to fetch at runtime. ONNX Runtime runs inference on CPU. To select [Praat](https://www.fon.hum.uva.nl/praat/) autocorrelation instead, set `PITCH_ENGINE=praat` before starting the server. The response identifies the tracker actually used; Praat is also used when the neural runtime cannot load. Neither engine identifies the speaker or separates speech from music.

## Signals

- Audio is mixed to mono and resampled to 16 kHz using a polyphase filter. Pitch is in Hz on a 16 ms grid within 55–750 Hz. Unvoiced or unreliable estimates are `null`, never 0 Hz. SwiftF0 frames must pass a confidence cutoff of 0.7 and a local level gate. Praat uses its voicing and candidate-strength checks plus the same level gate.
- The waveform is an unsigned, peak-normalized amplitude envelope. It is a navigation aid rather than a plot of sound pressure.
- The spectrogram averages Hann-windowed short-time Fourier power into 64 triangular mel bands between 60 Hz and 7.6 kHz (32 ms windows, 10 ms hop). Values are decibels relative to the strongest band/time bin within the clip. The floor is −80 dB. Each spectrum is normalized independently, so it cannot compare recording volume. `db[f][t]` corresponds to `hz[f]` and `time[t]`.

## What the coaching means

Pacing uses time between the first and last audible spectral frames, excluding quiet margins but including internal pauses. Short time series of low-order mel cepstra are matched by monotone dynamic time warping constrained near the diagonal. Only pairs with voiced pitch in both recordings are used for contour and spectrum comments. Relative pitch is in semitones centered on each speaker's own median. The commentary summarizes the beginning, middle, and end of the phrase; it does not align individual morae. Spectral feedback compares 2–4.5 kHz to 0.3–1.8 kHz energy on voiced pairs. Thresholds are coaching heuristics, not calibrated quality scores.

This comparison assumes both clips contain the same isolated phrase. It cannot determine whether the text was read correctly, identify a mispronounced consonant, verify a Japanese pitch-accent category, or distinguish microphone coloration from voice timbre. Inspect the contours and replay the highlighted part before changing pronunciation. Silence, insufficient shared voicing, and very short clips produce a quality warning in place of a result.

Run `python -m unittest discover -s tests -p test_speech_analysis.py -v` to check the two trackers, plot payloads, silence handling, and pacing on deterministic acoustic test signals.
