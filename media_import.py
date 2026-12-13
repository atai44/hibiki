"""Bounded local media ingestion and Japanese practice-phrase segmentation."""
import array
import functools
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
from urllib.error import URLError
from urllib.parse import parse_qs, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
import wave

MAX_BYTES = 100 * 1024**2
MAX_SECONDS = 600
RATE = 16000
VIDEO_ID = re.compile(r'[A-Za-z0-9_-]{11}\Z')
FORMATS = 'wav,mp3,aac,mov,matroska,webm,ogg,flac,aiff,avi,mpeg,mpegts,asf,amr'


class MediaError(ValueError):
    """Expected, user-actionable import failure."""


def _ffmpeg():
    system = shutil.which('ffmpeg')
    if system:
        return system
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except (ImportError, RuntimeError) as exc:
        raise MediaError('Install requirements-media.txt or put ffmpeg on PATH.') from exc


def prepare_upload(input_path, output_wav):
    """Decode a local regular media file; return duration and atomically publish WAV."""
    src = Path(input_path).resolve()
    try:
        info = src.stat()
    except OSError as exc:
        raise MediaError('Cannot read the uploaded file.') from exc
    if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= MAX_BYTES:
        raise MediaError('Provide a nonempty file no larger than 100 MiB.')
    dest = Path(output_wav)
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
        candidate = Path(tmp) / 'decoded.wav'
        cmd = [_ffmpeg(), '-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror',
               '-protocol_whitelist', 'file', '-format_whitelist', FORMATS, '-threads', '1',
               '-i', str(src), '-map', '0:a:0', '-vn', '-sn', '-dn', '-map_metadata', '-1',
               '-t', str(MAX_SECONDS + 1), '-ac', '1', '-ar', str(RATE), '-c:a', 'pcm_s16le', str(candidate)]
        try:
            subprocess.run(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=90, check=True)
            with wave.open(str(candidate), 'rb') as wav:
                duration = wav.getnframes() / wav.getframerate()
        except (OSError, EOFError, wave.Error, subprocess.SubprocessError) as exc:
            raise MediaError('Could not decode an audio track. Try a WAV, MP3, M4A or MP4 file.') from exc
        if not 0 < duration <= MAX_SECONDS:
            raise MediaError('Provide audio longer than zero and no longer than 10 minutes.')
        candidate.replace(dest)
    return duration


def _video_url(url):
    try:
        u = urlsplit(url)
        if u.scheme != 'https' or u.username is not None or u.password is not None or u.port is not None:
            raise ValueError
        if u.hostname == 'youtu.be':
            video_id = u.path.removeprefix('/')
        elif u.hostname in {'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'}:
            if u.path == '/watch':
                video_id = parse_qs(u.query).get('v', [''])[0]
            else:
                video_id = re.fullmatch(r'/(?:shorts|embed|live)/([^/]+)/?', u.path)[1]
        else:
            raise ValueError
        if not VIDEO_ID.fullmatch(video_id):
            raise ValueError
    except (AttributeError, TypeError, ValueError) as exc:
        raise MediaError('Paste an HTTPS YouTube video or Shorts link, not a playlist or arbitrary URL.') from exc
    return 'https://www.youtube.com/watch?v=' + video_id


def _cdn_check(url):
    u = urlsplit(url)
    if not (u.scheme == 'https' and u.hostname and u.hostname.endswith('.googlevideo.com')
            and not (u.username or u.password or u.port) and re.fullmatch(r'[a-zA-Z0-9.-]+', u.netloc)):
        raise MediaError('YouTube did not provide a supported direct audio stream.')


class _CDNRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        _cdn_check(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _youtube_stream(canonical):
    if importlib.util.find_spec('yt_dlp') is None:
        raise MediaError('Install requirements-media.txt for YouTube imports.')
    cmd = [sys.executable, '-m', 'yt_dlp', '--ignore-config', '--no-plugin-dirs', '--no-playlist',
           '--no-cache-dir', '--js-runtimes', 'node', '--socket-timeout', '12', '--retries', '1', '--extractor-retries', '1',
           '-f', 'bestaudio[protocol=https]/best[protocol=https]', '--dump-json', '--', canonical]
    try:
        result = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                stdin=subprocess.DEVNULL, timeout=60, check=True)
        data = json.loads(result.stdout)
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        raise MediaError('YouTube could not supply audio. The video may be restricted or YouTube may block this server. Upload a file instead.') from exc
    if data.get('is_live') or not 0 < (data.get('duration') or 0) <= MAX_SECONDS:
        raise MediaError('Use an on-demand video of known duration, at most 10 minutes long.')
    if (data.get('filesize') or 0) > MAX_BYTES:
        raise MediaError('This stream exceeds the 100 MiB limit.')
    direct = data.get('url', '')
    _cdn_check(direct)
    safe_headers = {k: v for k, v in (data.get('http_headers') or {}).items()
                    if k.lower() in {'user-agent', 'accept', 'accept-language'}}
    return Request(direct, headers=safe_headers)


def prepare_link(url, output_wav):
    """Import a single public YouTube video via a canonicalized ID and trusted CDN."""
    request = _youtube_stream(_video_url(url))
    with tempfile.TemporaryDirectory() as tmp:
        source = Path(tmp) / 'stream'
        total, deadline = 0, time.monotonic() + 75
        try:
            with build_opener(_CDNRedirect()).open(request, timeout=12) as resp, source.open('wb') as dest:
                if int(resp.headers.get('Content-Length', '0')) > MAX_BYTES:
                    raise MediaError('This stream exceeds the 100 MiB limit.')
                while True:
                    if time.monotonic() > deadline:
                        raise MediaError('The download took too long. Try uploading the file.')
                    block = resp.read1(256 * 1024)
                    if not block:
                        break
                    total += len(block)
                    if total > MAX_BYTES:
                        raise MediaError('This stream exceeds the 100 MiB limit.')
                    dest.write(block)
        except (OSError, URLError) as exc:
            raise MediaError('Could not retrieve the audio stream. Try uploading the file.') from exc
        return prepare_upload(source, output_wav)


def _windows(wav):
    """Read RMS in 20 ms windows (memory bounded independent of audio length)."""
    levels = []
    while raw := wav.readframes(RATE // 50):
        pcm = array.array('h', raw)
        if sys.byteorder != 'little':
            pcm.byteswap()
        levels.append(math.sqrt(sum(i*i for i in pcm) / len(pcm)))
    return levels


def _silence_chunks(levels, duration):
    # The lower percentile estimates the noise floor; cap by a fraction of the
    # high percentile so continuous voiced speech isn't classified as silence.
    sorted_levels = sorted(levels)
    threshold = max(12, min(2.8 * sorted_levels[len(levels)//10],
                            0.17 * sorted_levels[int(0.95*(len(levels)-1))]))
    voiced = [i for i, rms in enumerate(levels) if rms > threshold]
    groups = []
    for i in voiced:
        if not groups or i - groups[-1][-1] >= 18:  # roughly 350 ms quiet
            groups.append([])
        groups[-1].append(i)
    chunks_out = []
    for group in groups:
        if len(group) < 3:
            continue
        start, end = max(0, group[0]/50 - 0.08), min(duration, (group[-1]+1)/50 + 0.10)
        while end - start > 8:
            # Split continuous speech near a local energy minimum, not mid-peak.
            low, high = int((start+4)*50), int((start+7)*50)
            cut = min(range(low, high), key=levels.__getitem__) / 50
            chunks_out.append({'start': round(start, 3), 'end': cut, 'text': ''})
            start = cut
        chunks_out.append({'start': round(start, 3), 'end': end, 'text': ''})
    if not chunks_out:
        raise MediaError('No audible phrases detected. Try a recording with clearer speech.')
    return chunks_out


@functools.lru_cache(maxsize=1)
def _asr_model(name, device):
    try:
        from faster_whisper import WhisperModel
        return WhisperModel(name, device=device, compute_type='float16' if device == 'cuda' else 'int8',
                            cpu_threads=min(4, os.cpu_count() or 1))
    except (ImportError, ValueError, OSError, RuntimeError) as exc:
        raise MediaError('Japanese ASR could not load. Install faster-whisper and the selected model, or unset SHADOW_ASR_MODEL to split by pauses.') from exc


_asr_lock = threading.Lock()


def _asr_chunks(path, duration, name):
    rows = []
    with _asr_lock:
        model = _asr_model(name, os.getenv('SHADOW_ASR_DEVICE', 'cpu'))
        try:
            import numpy as np
            with wave.open(str(path), 'rb') as source:
                audio = np.frombuffer(source.readframes(source.getnframes()), dtype='<i2').astype('float32') / 32768.0
            segments, _ = model.transcribe(audio, language='ja', task='transcribe', beam_size=5,
                                           vad_filter=True, word_timestamps=True, condition_on_previous_text=False)
            for seg in segments:
                words = seg.words or [seg]
                run, begin, finish = '', None, 0
                for word in words:
                    text = getattr(word, 'word', None) or getattr(word, 'text', '')
                    t0 = max(0., float(word.start), rows[-1]['end'] if rows else 0.)
                    t1 = min(duration, float(word.end))
                    if not text.strip() or t1 <= t0:
                        continue
                    if run and (t1-begin > 8 or t0-finish > 0.45):
                        rows.append({'start': begin, 'end': finish, 'text': run.strip()})
                        t0, run, begin = max(t0, finish), '', None
                    begin = t0 if begin is None else begin
                    run += text
                    finish = t1
                    if text.rstrip().endswith(('。', '！', '？', '!', '?')):
                        rows.append({'start': begin, 'end': finish, 'text': run.strip()})
                        run, begin = '', None
                if run:
                    rows.append({'start': begin, 'end': finish, 'text': run.strip()})
        except (ValueError, RuntimeError, OSError) as exc:
            raise MediaError('Japanese transcription failed. Try a clearer clip or disable ASR for pause splitting.') from exc
    if not rows:
        raise MediaError('No Japanese speech detected by the transcription model.')
    return rows


def chunks(wav_path):
    """Segment canonical WAV. SHADOW_ASR_MODEL enables Japanese ASR; otherwise use pauses."""
    name = os.getenv('SHADOW_ASR_MODEL', '').strip()
    with wave.open(str(wav_path), 'rb') as wav:
        if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (1, 2, RATE):
            raise MediaError('Convert the media with prepare_upload first.')
        duration = wav.getnframes() / RATE
        if not 0 < duration <= MAX_SECONDS:
            raise MediaError('Provide audio longer than zero and no longer than 10 minutes.')
        if not name:
            return _silence_chunks(_windows(wav), duration)
    return _asr_chunks(wav_path, duration, name)
