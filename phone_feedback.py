"""Local Japanese phone hypotheses. No transcripts, network calls or persistent audio."""
import io
import json
import logging
import os
from difflib import SequenceMatcher
from functools import lru_cache
from itertools import groupby
from math import gcd
from pathlib import Path
from threading import Lock

MODEL_ID = 'prj-beatrice/japanese-hubert-base-phoneme-ctc-v4'
REVISION = 'f5fe07043bcb0b77a86faf72ac6d8fc1ae558f99'
DEFAULT_DIR = Path.home() / '.cache' / 'japanese-phones' / REVISION
_LOCK = Lock()
_IGNORE = {'PAD', 'SOS', 'EOS', 'sil', 'pau'}


class UnclearAudio(ValueError):
    pass


@lru_cache(maxsize=1)
def _load(directory):
    from transformers import HubertForCTC
    weights = Path(directory)
    vocab = json.loads((weights / 'vocab.json').read_text())
    model = HubertForCTC.from_pretrained(str(weights), local_files_only=True, use_safetensors=True).eval()
    return model, {v: k for k, v in vocab.items()}


def _wave(source):
    import numpy as np
    import soundfile as sf
    from scipy.signal import resample_poly
    with sf.SoundFile(io.BytesIO(source) if isinstance(source, bytes) else source) as stream:
        fs = stream.samplerate
        if not (8000 <= fs <= 192000 and 1 <= stream.channels <= 8 and 0.20 <= len(stream) / fs <= 18):
            raise UnclearAudio('Use one short spoken phrase (0.2–18 seconds).')
        y = stream.read(dtype='float32', always_2d=True).mean(axis=1)
    if not np.isfinite(y).all() or np.mean(np.abs(y) >= 0.995) > 0.04:
        raise UnclearAudio('The audio is clipped or unreadable. Try a lower microphone level.')
    y -= np.mean(y)
    if np.sqrt(np.mean(y*y)) < 0.002:
        raise UnclearAudio('Too little audible speech. Move closer to the microphone.')
    g = gcd(fs, 16000)
    y = resample_poly(y, 16000 // g, fs // g).astype('float32')
    return np.pad(y, (16000, 8000))


def _phones(audio, model, vocab):
    import numpy as np
    import torch
    with torch.inference_mode():
        logits = model(torch.from_numpy(audio).unsqueeze(0)).logits[0]
        peak, ids = logits.softmax(-1).max(dim=-1)
    tokens, scores = [], []
    for idx, frames in groupby(zip(ids.tolist(), peak.tolist()), key=lambda t: t[0]):
        label = vocab[idx]
        if label in _IGNORE:
            continue
        tokens.append({'I': 'i', 'U': 'u'}.get(label, label))
        scores.append(max(p for _, p in frames))
    if len(tokens) < 3 or 'UNK' in tokens or np.median(scores) < 0.65:
        raise UnclearAudio('The recognizer could not resolve enough clear Japanese sounds. Try the phrase again.')
    return tokens, scores


def _notation(tokens):
    return '/' + ' '.join(tokens) + '/'


def _compare(a, b):
    ref, ref_score = a
    take, take_score = b
    match = SequenceMatcher(a=ref, b=take, autojunk=False)
    if match.ratio() < 0.5:
        return ['The recognized sound sequences differ too much to locate a reliable contrast. Check the selected phrase and retry.']
    if ref == take:
        return ['The recognizer heard the same sound sequence in both clips. Listen separately for timing and pitch.']
    tips = []
    for op, i, j, k, l in match.get_opcodes():
        if op == 'equal' or max(j-i, l-k) > 4:
            continue
        # Adjacent sounds anchor an insertion or deletion, as it has no score on one side.
        context = ref_score[max(0,i-1):j+1] + take_score[max(0,k-1):l+1]
        if min(context) < 0.60:
            continue
        where = f'after {_notation(ref[max(0,i-2):i])}' if i else 'at the start'
        target, heard = _notation(ref[i:j]), _notation(take[k:l])
        if op == 'insert':
            tips.append(f'Possible extra {heard} {where}. Replay both clips and listen for that sound.')
        elif op == 'delete':
            tips.append(f'Listen for {target} {where}. The recognizer heard it only in the reference.')
        else:
            tips.append(f'Compare {target} in the reference with {heard} in your take {where}. This may be a recognition error.')
        if len(tips) == 2:
            break
    return tips or ['Some recognized sounds differed, but no local contrast was clear enough to call out.']


def phone_feedback(ref_wav, take_wav) -> list[str]:
    """Compare WAV paths or WAV bytes. Disabled by default; all inspection stays local."""
    if os.environ.get('SHADOW_PHONE_MODEL') != '1':
        return ['Japanese phone recognition is off. No individual sounds were scored.']
    try:
        wave_a, wave_b = _wave(ref_wav), _wave(take_wav)
        with _LOCK:
            model, vocab = _load(os.environ.get('SHADOW_PHONE_DIR', str(DEFAULT_DIR)))
            return _compare(_phones(wave_a, model, vocab), _phones(wave_b, model, vocab))
    except UnclearAudio as exc:
        return [str(exc)]
    except Exception as exc:
        logging.getLogger(__name__).warning('Japanese phone comparison unavailable (%s)', type(exc).__name__)
        return ['Japanese phone recognition is unavailable. Check the local model installation and WAV files; no sounds were scored.']
