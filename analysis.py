"""Single-speaker pitch contours, log-mel spectra, and descriptive A/B feedback.

The bundled SwiftF0 ONNX model runs locally. Set PITCH_ENGINE=praat to use
Praat's autocorrelation tracker instead. No ASR or phone alignment is implied.
"""
from functools import lru_cache
from math import gcd
import logging
import os

import numpy as np
import soundfile as sf
from scipy.fft import dct
from scipy.signal import resample_poly
from scipy.spatial.distance import cdist

SR = 16000
FFT = 512
HOP = 160
FMIN, FMAX = 55., 750.
logger = logging.getLogger(__name__)


@lru_cache(maxsize=1)
def _detector():
    from swift_f0 import SwiftF0
    return SwiftF0(threads=2, spin=False)


def _pitch(audio):
    peak = float(np.max(np.abs(audio)))
    y = np.pad(audio, (0, max(0, 1600 - len(audio))))
    # Gain is only raised for the detector, never for the chart or silence gate.
    if .001 < peak < .05:
        y = y * (.1 / peak)
    if os.environ.get('PITCH_ENGINE', 'auto').lower() != 'praat':
        try:
            r = _detector().detect(y, SR, fmin=FMIN, fmax=FMAX)
            t, hz, valid = r.timestamps, r.pitch_hz, r.confidence >= .7
            model = 'SwiftF0 · pretrained neural pitch'
        except Exception as exc:  # onnxruntime errors don't subclass RuntimeError
            logger.warning('SwiftF0 failed (%s: %s); using Praat', type(exc).__name__, exc)
            model = None
    else:
        model = None
    if model is None:
        import parselmouth
        p = parselmouth.Sound(y, SR).to_pitch_ac(time_step=.016, pitch_floor=FMIN,
                                                  pitch_ceiling=FMAX, voicing_threshold=.55)
        t, hz = p.xs(), p.selected_array['frequency']
        valid = (hz > 0) & (p.selected_array['strength'] >= .55)
        model = 'Praat · autocorrelation pitch'
    t, hz = np.asarray(t), np.asarray(hz)
    # Window RMS relative to the loudest region, plus an absolute -68 dBFS floor.
    idx = np.rint(t * SR).astype(int).clip(0, len(audio))
    lo, hi = np.maximum(idx-256, 0), np.minimum(idx+256, len(audio))
    s = np.r_[0., np.cumsum(audio.astype(float)**2)]
    rms = np.sqrt((s[hi] - s[lo]) / np.maximum(1, hi-lo))
    valid = valid & np.isfinite(hz) & (hz >= FMIN) & (hz <= FMAX)
    valid &= rms > max(.0004, .013 * rms.max(initial=0.))
    return [[round(float(x), 4), round(float(v), 2) if ok else None]
            for x, v, ok in zip(t, hz, valid) if 0 <= x < len(audio)/SR], model


@lru_cache(maxsize=1)
def _melbank():
    edges = 700 * np.expm1(np.linspace(np.log1p(60/700), np.log1p(7600/700), 66))
    f = np.fft.rfftfreq(FFT, 1/SR)[None, :]
    lo, mid, hi = [a[:, None] for a in (edges[:-2], edges[1:-1], edges[2:])]
    weights = np.maximum(0., np.minimum((f-lo)/(mid-lo), (hi-f)/(hi-mid)))
    weights /= weights.sum(axis=1, keepdims=True)
    return weights, edges[1:-1]


def _spectrum(y):
    padded = np.pad(y, FFT//2)
    frames = np.lib.stride_tricks.sliding_window_view(padded, FFT)[::HOP]
    frames = frames[:(len(y)-1)//HOP+1]
    power = np.abs(np.fft.rfft(frames * np.hanning(FFT), axis=1))**2
    bank, hz = _melbank()
    mel = power @ bank.T
    # Average power before taking logs; cap payload while retaining short bursts.
    starts = np.linspace(0, len(mel), min(360, len(mel))+1, dtype=int)
    pooled = np.add.reduceat(mel, starts[:-1], axis=0) / np.diff(starts)[:, None]
    times = (starts[:-1] + starts[1:] - 1) * HOP / (2*SR)
    db = 10*np.log10(np.maximum(1e-16, pooled) / max(1e-8, pooled.max()))
    return {'time': times.round(4).tolist(), 'hz': hz.round(2).tolist(),
            'db': np.clip(db.T, -80, 0).round(1).tolist()}


def analyze(path):
    """Analyze a single practice clip (up to 120 seconds). Results are JSON-safe."""
    with sf.SoundFile(path) as src:
        if not 0 < src.frames <= src.samplerate * 120:
            raise ValueError('Analyze a nonempty practice clip of at most 120 seconds.')
        y = src.read(dtype='float32', always_2d=True).mean(axis=1)
        sr = src.samplerate
    if not np.isfinite(y).all():
        raise ValueError('Audio contains non-finite samples.')
    duration = len(y)/sr
    if sr != SR:
        divisor = gcd(SR, sr)
        y = resample_poly(y, SR//divisor, sr//divisor)
    inds = np.linspace(0, len(y), min(320, len(y))+1, dtype=int)[:-1]
    peaks = np.maximum.reduceat(np.abs(y), inds)
    wave = np.round(peaks / max(1e-6, peaks.max()), 4).astype(float).tolist()
    pitch, model = _pitch(y)
    return {'duration': round(duration, 5), 'pitch': pitch, 'wave': wave,
            'spectrum': _spectrum(y), 'model': model}


def _active(clip):
    db = np.asarray(clip['spectrum']['db'], dtype=float).T
    times = np.asarray(clip['spectrum']['time'], dtype=float)
    active = np.where(np.max(db, axis=1) > -37.)[0]
    if active.size < 3:
        return None
    ids = np.arange(active[0], active[-1]+1)
    # Bound DTW cost independently of clip length.
    ids = ids[np.linspace(0, len(ids)-1, min(160, len(ids)), dtype=int)]
    return times[ids], db[ids]


def _alignment(a, b):
    """DTW on low-order mel cepstra (without level), in a 20%-wide timing band."""
    def features(x):
        v = dct(np.maximum(x, -65.), axis=1, norm='ortho')[:, 1:13]
        return v / np.maximum(1., np.linalg.norm(v, axis=1, keepdims=True))
    costs = cdist(features(a), features(b), 'euclidean')
    n, m = costs.shape
    dist = np.full((n+1,m+1), np.inf)
    prev = np.zeros((n,m), np.int8)
    dist[0,0] = 0.
    for i in range(n):
        for j in range(m):
            if abs(i/(n-1) - j/(m-1)) > .20 + 1/min(n,m):
                continue
            options = dist[i,j], dist[i,j+1]+.12, dist[i+1,j]+.12
            k = int(np.argmin(options))
            dist[i+1,j+1] = options[k] + costs[i,j]
            prev[i,j] = k
    i, j = n-1, m-1
    path = []
    while i >= 0 and j >= 0:
        path.append((i,j))
        k = prev[i,j]
        i, j = i - int(k != 2), j - int(k != 1)
    return np.asarray(path[::-1]).T


def _voicing(clip, times):
    if not clip['pitch']:
        return np.full(len(times), np.nan)
    t, v = np.asarray(clip['pitch'], dtype=float).T
    idx = np.searchsorted(t, times).clip(0, len(t)-1)
    left = np.maximum(0, idx-1)
    idx = np.where(abs(t[left]-times) < abs(t[idx]-times), left, idx)
    return np.where((abs(t[idx]-times) <= .04) & (v[idx] > 0), v[idx], np.nan)


def compare(reference_analysis, take_analysis):
    """Describe acoustic differences. No numeric pronunciation or accent grade."""
    reference, take = reference_analysis, take_analysis
    a, b = _active(reference), _active(take)
    if a is None or b is None:
        return {'feedback': ['Too little audible material to compare. Try recording the whole phrase in a quiet room.']}
    rt, rd = a
    tt, td = b
    if min(rt[-1]-rt[0], tt[-1]-tt[0]) < .12:
        return {'feedback': ['This clip is too short for reliable phrase-level feedback.']}
    if rd.shape[1] != td.shape[1] or not np.allclose(reference['spectrum']['hz'], take['spectrum']['hz'], rtol=.025, atol=5):
        return {'feedback': ['The two clips use different spectrum settings. Reanalyze both with the same engine before comparing.']}
    ri, ti = _alignment(rd, td)
    rp, tp = _voicing(reference, rt), _voicing(take, tt)
    voiced = np.isfinite(rp[ri]) & np.isfinite(tp[ti])
    if min(np.unique(ri[voiced]).size, np.unique(ti[voiced]).size) < 5 or voiced.mean() < .15:
        return {'feedback': ['The recordings contain too little overlapping voiced speech for a reliable comparison. Record the same phrase clearly without music.']}
    refspan, takespan = rt[-1]-rt[0], tt[-1]-tt[0]
    ratio = takespan/refspan
    pace = ('longer' if ratio > 1.15 else 'shorter' if ratio < .85 else 'close in length')
    notes = [f'Pacing: your audible phrase is {pace} ({takespan:.2f} s; reference {refspan:.2f} s).']
    # Compare relative contours in semitones to avoid grading natural voice register.
    rs = 12*np.log2(rp/np.nanmedian(rp)); ts = 12*np.log2(tp/np.nanmedian(tp))
    deviations = ts[ti] - rs[ri]
    summaries = []
    for part, name in enumerate(('start', 'middle', 'end')):
        mask = voiced & (np.minimum(2, (3*(rt[ri]-rt[0])/refspan).astype(int)) == part)
        if min(np.unique(ri[mask]).size, np.unique(ti[mask]).size) >= 4:
            summaries.append((name, np.median(deviations[mask])))
    if summaries:
        name, diff = max(summaries, key=lambda item: abs(item[1]))
        if abs(diff) >= 2.:
            where = 'higher' if diff > 0 else 'lower'
            notes.append(f'Pitch: around the {name}, your contour sits {where} relative to your usual pitch than the reference does. Replay that part and trace its rise or fall.')
        else:
            notes.append('Pitch: the typical relative pitch level in the comparable phrase sections is within two semitones of the reference. Listen for shorter rises or drops that the section medians can miss.')
    else:
        notes.append('Pitch: too few matched voiced frames in each phrase section to localize a contour difference.')
    hz = np.asarray(reference['spectrum']['hz'])
    high = (hz >= 2000) & (hz < 4500)
    low = (hz >= 300) & (hz < 1800)
    def balance(db):
        p = 10**(db/10)
        return 10*np.log10(p[:,high].mean(axis=1)/p[:,low].mean(axis=1))
    delta = np.median((balance(td)[ti] - balance(rd)[ri])[voiced])
    if abs(delta) >= 5:
        notes.append(f"Spectrum: your matched voiced sounds have {'more' if delta > 0 else 'less'} upper-band energy relative to the lower bands. Mic placement and voice timbre can also cause this difference.")
    else:
        notes.append('Spectrum: the typical balance of upper and lower bands is similar in matched voiced sounds. This alone cannot verify vowel or consonant accuracy.')
    return {'feedback': notes}
