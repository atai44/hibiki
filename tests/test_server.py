"""Local API contract: loopback hygiene, imports and analysis round trips. No network."""
import http.client
import io
import json
import threading
import unittest
import uuid

import numpy as np
import soundfile as sf

import server


def wav_bytes(seconds=1.2, f0=220., rate=24000, silent=False):
    t = np.arange(int(seconds * rate)) / rate
    y = np.zeros_like(t) if silent else .25 * sum(np.sin(2 * np.pi * k * f0 * t) / k for k in range(1, 10))
    y[: rate // 10] = 0
    buf = io.BytesIO()
    sf.write(buf, y, rate, format='WAV', subtype='PCM_16')
    return buf.getvalue()


def multipart(fields):
    boundary = uuid.uuid4().hex
    out = io.BytesIO()
    for name, (filename, data, ctype) in fields.items():
        out.write(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"'.encode())
        if filename:
            out.write(f'; filename="{filename}"'.encode())
        out.write(f'\r\nContent-Type: {ctype}\r\n\r\n'.encode() + data + b'\r\n')
    out.write(f'--{boundary}--\r\n'.encode())
    return out.getvalue(), f'multipart/form-data; boundary={boundary}'


class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = server.ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        cls.port = cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=60)
        h = {'Host': f'127.0.0.1:{self.port}', **(headers or {})}
        conn.request(method, path, body=body, headers=h)
        resp = conn.getresponse()
        data = resp.read()
        conn.close()
        return resp.status, data

    def post_form(self, path, fields, headers=None):
        body, ctype = multipart(fields)
        status, data = self.request('POST', path, body, {'Content-Type': ctype, **(headers or {})})
        return status, json.loads(data)

    def test_index_fills_every_slot(self):
        status, body = self.request('GET', '/')
        html = body.decode()
        self.assertEqual(status, 200)
        for slot in ('__CSS__', '__ART__', '__DEMO__', '__AUDIO__', '__APP__'):
            self.assertNotIn(slot, html)
        demo = html.split('<script id="demoData" type="application/json">')[1].split('</script>')[0]
        self.assertEqual(len(json.loads(demo)['chunks']), 6)

    def test_rejects_foreign_host_origin_and_traversal(self):
        self.assertEqual(self.request('GET', '/', headers={'Host': 'attacker.example'})[0], 403)
        status, _ = self.post_form('/api/feedback', {'take': ('t.wav', wav_bytes(), 'audio/wav')},
                                   {'Origin': 'https://attacker.example'})
        self.assertEqual(status, 403)
        self.assertEqual(self.request('GET', '/static/../server.py')[0], 404)
        self.assertEqual(self.request('GET', '/static/')[0], 404)
        self.assertEqual(self.request('GET', '/api/media/..%2fx.wav')[0], 404)

    def test_status_reports_capabilities(self):
        status, body = self.request('GET', '/api/status')
        caps = json.loads(body)
        self.assertEqual(status, 200)
        self.assertEqual(set(caps), {'analysis', 'upload', 'link', 'transcription', 'phones'})

    def test_feedback_round_trip_and_engine_consistency(self):
        if not server.capabilities()['analysis']['available']:
            self.skipTest('analysis requirements not installed')
        ref, take = wav_bytes(1.2, 220), wav_bytes(1.5, 180)
        status, out = self.post_form('/api/feedback', {'reference': ('r.wav', ref, 'audio/wav'),
                                                       'take': ('t.wav', take, 'audio/wav')})
        self.assertEqual(status, 200, out)
        self.assertEqual(out['reference']['model'], out['take']['model'])
        self.assertTrue(any(f.startswith('Pacing') for f in out['feedback']))
        # A precomputed reference from another engine is re-analyzed, never mixed.
        stale = dict(out['reference'], model='Some other tracker')
        status, again = self.post_form('/api/feedback', {
            'reference': ('r.wav', ref, 'audio/wav'), 'take': ('t.wav', take, 'audio/wav'),
            'reference_analysis': ('r.json', json.dumps(stale).encode(), 'application/json')})
        self.assertEqual(status, 200)
        self.assertEqual(again['reference']['model'], again['take']['model'])
        status, silent = self.post_form('/api/feedback', {'reference': ('r.wav', ref, 'audio/wav'),
                                                          'take': ('t.wav', wav_bytes(silent=True), 'audio/wav')})
        self.assertEqual(status, 200)
        self.assertIn('Too little', silent['feedback'][0])

    def test_upload_import_serves_decoded_audio(self):
        if not server.capabilities()['upload']['available']:
            self.skipTest('FFmpeg not available')
        status, out = self.post_form('/api/import/upload', {'name': (None, b'drill.wav', 'text/plain'),
                                                            'file': ('drill.wav', wav_bytes(1.5), 'audio/wav')})
        self.assertEqual(status, 200, out)
        self.assertEqual(out['title'], 'drill')
        self.assertTrue(out['chunks'])
        status, audio = self.request('GET', out['audio'])
        self.assertEqual(status, 200)
        self.assertEqual(audio[:4], b'RIFF')
        status, out = self.post_form('/api/import/upload', {'file': ('x.wav', b'not audio at all', 'audio/wav')})
        self.assertEqual(status, 422)

    def test_link_import_only_accepts_youtube(self):
        if not server.capabilities()['link']['available']:
            self.skipTest('link import requirements not installed')
        for url in ('https://example.com/a.mp4', 'http://www.youtube.com/watch?v=dQw4w9WgXcQ', 'file:///etc/passwd'):
            status, body = self.request('POST', '/api/import/link', json.dumps({'url': url}),
                                        {'Content-Type': 'application/json'})
            self.assertEqual(status, 422, url)
            self.assertIn('YouTube', json.loads(body)['error'])


if __name__ == '__main__':
    unittest.main()
