"""Check optional local phone inference on the café test fixture. Run from repo root."""
import io
import json
import os
import sys
from pathlib import Path

import soundfile as sf

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from phone_feedback import DEFAULT_DIR, _load, _phones, _wave, phone_feedback


def main():
    root = ROOT / 'tests/fixtures'
    lesson = json.loads((root / 'lesson.json').read_text())
    audio, sr = sf.read(root / 'lesson.wav', dtype='float32')
    clips = []
    for line in lesson['chunks'][:2]:
        output = io.BytesIO()
        sf.write(output, audio[round(sr*line['start']):round(sr*line['end'])], sr, format='WAV')
        clips.append(output.getvalue())
    if os.environ.get('SHADOW_PHONE_MODEL') != '1':
        raise SystemExit('Set SHADOW_PHONE_MODEL=1 before running this test.')
    model, vocab = _load(os.environ.get('SHADOW_PHONE_DIR', str(DEFAULT_DIR)))
    hypotheses = [_phones(_wave(clip), model, vocab)[0] for clip in clips]
    for line, phones in zip(lesson['chunks'], hypotheses):
        print(line['text'], ' '.join(phones))
    same = phone_feedback(clips[0], clips[0]); distinct = phone_feedback(*clips)
    print('Identical:', same, '\nDifferent:', distinct)
    assert hypotheses[0] != hypotheses[1] and all(len(p) >= 3 for p in hypotheses)
    assert 'same sound sequence' in same[0] and same != distinct and 'unavailable' not in distinct[0]


if __name__ == '__main__':
    main()
