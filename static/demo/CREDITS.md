# At the coffee shop: audio credits

This Japanese café lesson was written for this application. `lesson.wav` is synthesized speech, not a recording of a human speaker. It was generated from the six Japanese sentences in `lesson.json` with [Open JTalk](https://open-jtalk.sourceforge.net/) and HTS Voice **Mei (normal)**. No external speech service is contacted during playback. The waveform was resampled, trimmed, peak-normalized, and joined with pauses. Clip times are seconds from the start of `lesson.wav`.

HTS Voice “Mei”: Copyright © 2009–2013 Nagoya Institute of Technology, Department of Computer Science. Some rights reserved. [Original voice notice](https://github.com/hecomi/node-openjtalk/blob/master/voice/mei/COPYRIGHT.txt). [Voice file](https://github.com/hecomi/node-openjtalk/blob/master/voice/mei/mei_normal.htsvoice). The voice is licensed under [Creative Commons Attribution 3.0 Unported](https://creativecommons.org/licenses/by/3.0/). The bundled synthesized lesson recording is provided under the same license. The voice's authors do not endorse the lesson.

## Regenerate (optional, Debian)

The WAV and transcript are included. Generating them again requires Open JTalk, the UTF-8 dictionary, Python with NumPy and SciPy, and the credited voice file:

```sh
sudo apt-get install open-jtalk open-jtalk-mecab-naist-jdic
curl -fL https://raw.githubusercontent.com/hecomi/node-openjtalk/master/voice/mei/mei_normal.htsvoice -o /tmp/cafe-mei.htsvoice
python scripts/build_cafe_lesson.py /tmp/cafe-mei.htsvoice
```

The generator verifies the SHA-256 of the voice file before proceeding. The application does not need the synthesizer, dictionary, or voice model installed to play the included lesson.
