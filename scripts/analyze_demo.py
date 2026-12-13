"""Build real reference analyses from the bundled TTS lesson; run from repo root."""
import io
import json
from pathlib import Path
import sys

import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from analysis import analyze


def main():
    demo = ROOT / 'static' / 'demo'
    lesson = json.loads((demo / 'lesson.json').read_text())
    audio, sr = sf.read(demo / 'lesson.wav')
    analyses = []
    for chunk in lesson['chunks']:
        wav = io.BytesIO()
        sf.write(wav, audio[round(chunk['start']*sr):round(chunk['end']*sr)], sr, format='WAV')
        wav.seek(0)
        result = analyze(wav)
        if not result['model'].startswith('SwiftF0') or not any(hz for _, hz in result['pitch']):
            raise ValueError(f"Neural reference analysis failed for {chunk['text']}")
        print(f"{chunk['text']} | {result['duration']:.2f}s | {result['model']}")
        analyses.append(result)
    (demo / 'analyses.json').write_text(json.dumps(analyses, ensure_ascii=False, separators=(',', ':'), allow_nan=False))


if __name__ == '__main__':
    main()
