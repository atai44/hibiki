"""Local-only media regression suite; no network, model weights or microphone needed."""
import array
import io
import math
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import wave

import media_import as mi


def clip(path, spans=((0.5, True), (.5, False), (.6, True)), rate=8000):
    with wave.open(str(path), 'wb') as f:
        f.setparams((1, 2, rate, 0, 'NONE', ''))
        for duration, audible in spans:
            block = array.array('h', (int(5000*math.sin(i*.16)) if audible else 0
                                      for i in range(int(duration*rate))))
            f.writeframes(block.tobytes())


class ImportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.src = Path(self.tmp.name)/'recording.wav'
        self.dest = Path(self.tmp.name)/'canonical.wav'

    def test_upload_split(self):
        clip(self.src)
        self.assertAlmostEqual(mi.prepare_upload(self.src, self.dest), 1.6, places=4)
        with wave.open(str(self.dest), 'rb') as wav:
            self.assertEqual((wav.getframerate(), wav.getnchannels(), wav.getsampwidth()), (16000,1,2))
        with patch.dict('os.environ', SHADOW_ASR_MODEL=''):
            rows = mi.chunks(self.dest)
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[0]['text'], '')
        self.assertLess(rows[0]['end'], rows[1]['start'])
        self.assertLessEqual(rows[1]['end'], 1.6)

    def test_whisper_rows_keep_word_timings(self):
        from types import SimpleNamespace as W
        clip(self.src, spans=((3.0, True),))
        mi.prepare_upload(self.src, self.dest)
        words = [W(word='ホット', start=.2, end=.5), W(word='コーヒー', start=.5, end=.9), W(word='を', start=.9, end=1.0),
                 W(word='ください。', start=1.0, end=1.5), W(word='はい。', start=2.2, end=2.5)]
        model = W(transcribe=lambda *a, **k: ([W(words=words)], None))
        with patch.dict('os.environ', SHADOW_ASR_MODEL='fake'), patch.object(mi, '_asr_model', return_value=model):
            rows, note = mi.segment(self.dest)
        self.assertIsNone(note)
        self.assertEqual([r['text'] for r in rows], ['ホットコーヒーをください。', 'はい。'])
        self.assertEqual([w['text'] for w in rows[0]['words']], ['ホット', 'コーヒー', 'を', 'ください。'])
        self.assertEqual(rows[0]['words'][1]['start'], .5)
        self.assertLessEqual(rows[0]['end'], rows[1]['start'])
        self.assertLess(rows[0]['start'], .2)   # playback margin before the first word

    def test_default_whisper_failure_falls_back_to_pauses(self):
        clip(self.src)
        mi.prepare_upload(self.src, self.dest)
        env = {k: v for k, v in __import__('os').environ.items() if k != 'SHADOW_ASR_MODEL'}
        with patch.dict('os.environ', env, clear=True), patch.object(mi, 'asr_model_name', return_value='large-v3-turbo'), \
                patch.object(mi, '_asr_model', side_effect=mi.MediaError('Japanese ASR could not load.')):
            rows, note = mi.segment(self.dest)
        self.assertEqual(len(rows), 2)
        self.assertIn('No transcript', note)

    def test_invalid_preserves_existing_output(self):
        self.src.write_bytes(b'unknown')
        self.dest.write_bytes(b'existing')
        with self.assertRaises(mi.MediaError):
            mi.prepare_upload(self.src, self.dest)
        self.assertEqual(self.dest.read_bytes(), b'existing')

    def test_long_clip_rejected(self):
        clip(self.src, spans=((601,False),), rate=1000)
        with self.assertRaisesRegex(mi.MediaError,'10 minutes'):
            mi.prepare_upload(self.src, self.dest)
        self.assertFalse(self.dest.exists())

    def test_id_canonicalization(self):
        video_id = 'abcdefghijK'
        canonical = 'https://www.youtube.com/watch?v=' + video_id
        for url in (canonical+'&list=ignored','https://youtu.be/'+video_id, 'https://youtube.com/shorts/'+video_id):
            self.assertEqual(mi._video_url(url), canonical)
        for url in ('https://example.net/watch?v='+video_id, 'http://youtu.be/'+video_id,
                    'https://youtube.com:8443/watch?v='+video_id, 'https://youtu.be/invalid',
                    'https://youtube.com@example.net/watch?v='+video_id, 'file:///movie', 'https://youtube.com/playlist?list=x'):
            with self.assertRaises(mi.MediaError):
                mi._video_url(url)

    def test_cdn_redirect_restricted(self):
        mi._cdn_check('https://r1---sn-a.googlevideo.com/videoplayback?id=abc')
        for url in ('https://untrusted.net/path','https://r.googlevideo.com:443/path','http://r.googlevideo.com/x'):
            with self.assertRaises(mi.MediaError):
                mi._CDNRedirect().redirect_request(None,None,302,'Found',{},url)

    def test_link_ingest_after_extraction(self):
        clip(self.src)
        response = io.BytesIO(self.src.read_bytes())
        response.headers = {}
        with patch.object(mi, '_youtube_stream') as extract, patch.object(mi, 'build_opener') as opener:
            opener.return_value.open.return_value = response
            self.assertAlmostEqual(mi.prepare_link('https://youtu.be/abcdefghijK', self.dest),1.6)
            extract.assert_called_once_with('https://www.youtube.com/watch?v=abcdefghijK')

    def test_download_cap(self):
        response = io.BytesIO(b'12345')
        response.headers = {}
        with patch.object(mi, 'MAX_BYTES', 4), patch.object(mi, '_youtube_stream'), patch.object(mi, 'build_opener') as opener:
            opener.return_value.open.return_value = response
            with self.assertRaisesRegex(mi.MediaError,'100 MiB'):
                mi.prepare_link('https://youtu.be/abcdefghijK', self.dest)
        self.assertFalse(self.dest.exists())


if __name__ == '__main__':
    unittest.main()
