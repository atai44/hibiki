"""Rebuild the bundled TTS lesson; see static/demo/CREDITS.md for setup."""
import argparse
import hashlib
import json
import subprocess
import tempfile
import wave
from pathlib import Path

import numpy as np
from scipy.signal import resample_poly

PHRASES = [
    ('ホットコーヒーを一つください。', 'ほっとこーひーをひとつください。', 'Hotto kōhī o hitotsu kudasai.', 'One hot coffee, please.'),
    ('店内でお願いします。', 'てんないでおねがいします。', 'Tennai de onegai shimasu.', 'For here, please.'),
    ('おすすめは何ですか。', 'おすすめはなんですか。', 'Osusume wa nan desu ka.', 'What do you recommend?'),
    ('ミルクを入れてください。', 'みるくをいれてください。', 'Miruku o irete kudasai.', 'Please add milk.'),
    ('カードで払えますか。', 'かーどではらえますか。', 'Kādo de haraemasu ka.', 'Can I pay by card?'),
    ('ごちそうさまでした。', 'ごちそうさまでした。', 'Gochisōsama deshita.', 'Thank you for the meal.'),
]
RATE = 24000
VOICE_HASH = 'f3be49a6838904a6c218790b64e07c3e83c1886e995dca284b413caab19184de'


def render_phrase(text, path, args):
    subprocess.run(['open_jtalk', '-x', args.dictionary, '-m', str(args.voice), '-r', '0.95', '-ow', str(path)], input=text.encode('utf-8'), check=True)
    with wave.open(str(path), 'rb') as src:
        assert src.getnchannels() == 1 and src.getsampwidth() == 2 and src.getframerate() == 48000
        pcm = np.frombuffer(src.readframes(src.getnframes()), dtype='<i2').astype(float)
    samples = resample_poly(pcm, 1, 2)
    peak = np.max(np.abs(samples))
    active = np.flatnonzero(np.abs(samples) > peak * 0.004)
    if not len(active):
        raise ValueError(f'No speech rendered for {text}')
    speech = samples[max(0, active[0]-RATE//12):active[-1]+RATE//10]
    return np.rint(speech * (28000 / peak)).astype('<i2')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('voice', type=Path)
    parser.add_argument('--dictionary', default='/var/lib/mecab/dic/open-jtalk/naist-jdic')
    args = parser.parse_args()
    if hashlib.sha256(args.voice.read_bytes()).hexdigest() != VOICE_HASH:
        raise ValueError('Expected the credited mei_normal.htsvoice')
    output = Path(__file__).resolve().parents[1] / 'static/demo'
    output.mkdir(parents=True, exist_ok=True)
    chunks = []
    with tempfile.TemporaryDirectory() as tmp, wave.open(str(output/'lesson.wav'), 'wb') as dst:
        dst.setparams((1, 2, RATE, 0, 'NONE', 'not compressed'))
        for i, (text, kana, romaji, translation) in enumerate(PHRASES):
            if i:
                dst.writeframes(bytes(2 * (RATE // 3)))
            speech = render_phrase(text, Path(tmp)/'phrase.wav', args)
            start = dst.tell() / RATE
            dst.writeframes(speech.tobytes())
            chunks.append(dict(text=text, kana=kana, romaji=romaji, translation=translation, start=start, end=dst.tell()/RATE))
            print(f'{i+1}. {text} {start:.3f}–{dst.tell()/RATE:.3f} s')
    meta = dict(title='At the coffee shop', voice='Mei · Japanese TTS', chunks=chunks)
    (output/'lesson.json').write_text(json.dumps(meta, ensure_ascii=False, indent=2)+'\n', encoding='utf-8')

if __name__ == '__main__':
    main()
