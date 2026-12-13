"""Hibiki local studio server: static site plus a loopback-only speech API.

Run:  python server.py            (http://127.0.0.1:8765)
      python server.py --port 9000

This server is for one trusted user on this machine. It binds to loopback,
rejects foreign Host/Origin headers, and never acts as a general download proxy:
links go through media_import's YouTube allowlist and size/time caps.
"""
import argparse
import errno
from email.parser import BytesParser
from email.policy import HTTP
import importlib.util
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import logging
import os
from pathlib import Path
import re
import secrets
import shutil
import tempfile
import threading
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / 'static'
MAX_UPLOAD = 100 * 1024**2 + 1024 * 1024   # media cap plus multipart slack
MAX_CLIP = 12 * 1024**2                    # two short WAV clips for feedback
MAX_JSON = 4 * 1024**2
KEEP_IMPORTS = 8
log = logging.getLogger('hibiki')


def _has(module):
    try:
        return importlib.util.find_spec(module) is not None
    except (ImportError, ValueError):
        return False


def capabilities():
    """What this process can actually do. Nothing is downloaded here."""
    analysis = _has('numpy') and _has('scipy') and _has('soundfile')
    swift, praat = _has('swift_f0'), _has('parselmouth')
    ffmpeg = bool(shutil.which('ffmpeg')) or _has('imageio_ffmpeg')
    asr = os.getenv('SHADOW_ASR_MODEL', '').strip()
    phones_on = os.environ.get('SHADOW_PHONE_MODEL') == '1'
    phone_dir = Path(os.environ.get('SHADOW_PHONE_DIR', str(
        Path.home() / '.cache' / 'japanese-phones' / 'f5fe07043bcb0b77a86faf72ac6d8fc1ae558f99')))
    phones_ready = phones_on and _has('torch') and _has('transformers') and (phone_dir / 'model.safetensors').is_file()
    engine = None
    if analysis and (swift or praat):
        forced = os.environ.get('PITCH_ENGINE', 'auto').lower() == 'praat'
        engine = 'Praat · autocorrelation pitch' if forced or not swift else 'SwiftF0 · pretrained neural pitch'
    return {
        'analysis': {'available': engine is not None, 'engine': engine, 'fallback': 'Praat' if praat else None},
        'upload': {'available': ffmpeg},
        'link': {'available': ffmpeg and _has('yt_dlp'),
                 'note': 'YouTube links only. YouTube may block this server; upload a file instead if it fails.'},
        'transcription': {'available': bool(asr) and _has('faster_whisper'), 'model': asr or None,
                          'configured': bool(asr)},
        'phones': {'enabled': phones_on, 'available': phones_ready},
    }


class Imports:
    """Decoded imports live in a private temp dir for the life of the process."""

    def __init__(self):
        self.dir = Path(tempfile.mkdtemp(prefix='hibiki-media-'))
        self.lock = threading.Lock()
        self.order = []

    def new_path(self):
        token = secrets.token_urlsafe(12)
        return token, self.dir / f'{token}.wav'

    def publish(self, token):
        with self.lock:
            self.order.append(token)
            while len(self.order) > KEEP_IMPORTS:
                (self.dir / f'{self.order.pop(0)}.wav').unlink(missing_ok=True)

    def path(self, token):
        if not re.fullmatch(r'[A-Za-z0-9_-]{16}', token):
            return None
        p = self.dir / f'{token}.wav'
        return p if p.is_file() else None

    def cleanup(self):
        shutil.rmtree(self.dir, ignore_errors=True)


IMPORTS = Imports()


def render_index():
    html = (ROOT / 'studio.template.html').read_text(encoding='utf-8')
    lesson = (STATIC / 'demo' / 'lesson.json').read_text(encoding='utf-8')
    demo = json.dumps(json.loads(lesson), ensure_ascii=False).replace('</', '<\\/')
    swaps = {
        '<style>/*__CSS__*/</style>': '<link rel="stylesheet" href="/static/studio.css"><link rel="stylesheet" href="/static/app.css"><link rel="icon" href="/static/favicon.svg">',
        '__ART__': '/static/kissaten.svg',
        '__DEMO__': demo,
        '<script>/*__AUDIO__*/</script>': '<script src="/static/browser-audio.js"></script>',
        '<script>/*__APP__*/</script>': '<script src="/static/icons.js"></script><script src="/static/mouth.js"></script><script src="/static/app.js"></script>',
    }
    for slot, value in swaps.items():
        if slot not in html:
            raise RuntimeError(f'Template slot missing: {slot}')
        html = html.replace(slot, value)
    return html.encode('utf-8')


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status, self.message = status, message


class Handler(SimpleHTTPRequestHandler):
    server_version = 'Hibiki'
    sys_version = ''
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, '.js': 'text/javascript',
                      '.json': 'application/json', '.wav': 'audio/wav', '.svg': 'image/svg+xml',
                      '.ttf': 'font/ttf', '.css': 'text/css'}

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_message(self, fmt, *args):
        log.info('%s %s', self.address_string(), fmt % args)

    # ---- request hygiene -------------------------------------------------
    def _allowed_host(self):
        host = (self.headers.get('Host') or '').lower()
        port = self.server.server_address[1]
        return host in {f'127.0.0.1:{port}', f'localhost:{port}', f'[::1]:{port}'}

    def _same_origin(self):
        origin = self.headers.get('Origin')
        if origin is None:
            return True
        u = urlsplit(origin)
        return u.scheme == 'http' and f'{u.hostname}:{u.port}' in {
            f'127.0.0.1:{self.server.server_address[1]}', f'localhost:{self.server.server_address[1]}'}

    def end_headers(self):
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
        self.send_header('Permissions-Policy', 'microphone=(self), camera=()')
        super().end_headers()

    def _json(self, payload, status=HTTPStatus.OK):
        body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def _body(self, limit):
        try:
            length = int(self.headers.get('Content-Length', ''))
        except ValueError:
            raise ApiError(HTTPStatus.LENGTH_REQUIRED, 'Missing request length.')
        if length <= 0:
            raise ApiError(HTTPStatus.BAD_REQUEST, 'Empty request.')
        if length > limit:
            raise ApiError(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, 'The file is larger than the 100 MiB limit.'
                           if limit >= MAX_UPLOAD else 'The request is too large.')
        data = self.rfile.read(length)
        if len(data) != length:
            raise ApiError(HTTPStatus.BAD_REQUEST, 'The upload was interrupted.')
        return data

    def _form(self, limit):
        ctype = self.headers.get('Content-Type', '')
        if not ctype.startswith('multipart/form-data'):
            raise ApiError(HTTPStatus.UNSUPPORTED_MEDIA_TYPE, 'Expected multipart form data.')
        body = self._body(limit)
        msg = BytesParser(policy=HTTP).parsebytes(b'Content-Type: ' + ctype.encode('latin-1') + b'\r\n\r\n' + body)
        fields = {}
        for part in msg.iter_parts():
            name = part.get_param('name', header='content-disposition')
            if name:
                fields[name] = part.get_payload(decode=True) or b''
        return fields

    # ---- routing ---------------------------------------------------------
    def do_GET(self):
        if not self._allowed_host():
            return self.send_error(HTTPStatus.FORBIDDEN, 'Use http://127.0.0.1 or http://localhost.')
        path = urlsplit(self.path).path
        if path in {'/', '/index.html'}:
            body = render_index()
            self.send_response(HTTPStatus.OK)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; "
                             "style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
            self.end_headers()
            self.wfile.write(body)
            return
        if path == '/api/status':
            return self._json(capabilities())
        m = re.fullmatch(r'/api/media/([A-Za-z0-9_-]+)\.wav', path)
        if m:
            p = IMPORTS.path(m[1])
            if not p:
                return self._json({'error': 'This import has expired. Import it again.'}, HTTPStatus.NOT_FOUND)
            data = p.read_bytes()
            self.send_response(HTTPStatus.OK)
            self.send_header('Content-Type', 'audio/wav')
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(data)
            return
        if path.startswith('/static/') and '..' not in path:
            return super().do_GET()
        self.send_error(HTTPStatus.NOT_FOUND)

    def list_directory(self, path):
        self.send_error(HTTPStatus.NOT_FOUND)
        return None

    def do_HEAD(self):
        self.send_error(HTTPStatus.METHOD_NOT_ALLOWED)

    def do_POST(self):
        if not self._allowed_host() or not self._same_origin():
            return self._json({'error': 'Cross-site requests are not accepted.'}, HTTPStatus.FORBIDDEN)
        routes = {'/api/import/upload': self.import_upload, '/api/import/link': self.import_link,
                  '/api/feedback': self.feedback}
        handler = routes.get(urlsplit(self.path).path)
        if not handler:
            return self._json({'error': 'Not found.'}, HTTPStatus.NOT_FOUND)
        try:
            self._json(handler())
        except ApiError as exc:
            self._json({'error': exc.message}, exc.status)
        except ValueError as exc:   # MediaError and analysis input errors are user-actionable
            self._json({'error': str(exc)}, HTTPStatus.UNPROCESSABLE_ENTITY)
        except Exception:
            log.exception('Request failed')
            self._json({'error': 'The local server hit an unexpected error. See the server log.'},
                       HTTPStatus.INTERNAL_SERVER_ERROR)

    # ---- API -------------------------------------------------------------
    def _finish_import(self, token, dest, duration, title, kind):
        import media_import
        rows = media_import.chunks(dest)
        IMPORTS.publish(token)
        return {'id': token, 'audio': f'/api/media/{token}.wav', 'duration': duration, 'title': title,
                'kind': kind, 'chunks': rows, 'segmenter': 'whisper' if os.getenv('SHADOW_ASR_MODEL', '').strip() else 'pauses'}

    def import_upload(self):
        if not capabilities()['upload']['available']:
            raise ApiError(HTTPStatus.SERVICE_UNAVAILABLE, 'Server decoding needs FFmpeg (requirements-media.txt).')
        import media_import
        fields = self._form(MAX_UPLOAD)
        data = fields.get('file')
        if not data:
            raise ApiError(HTTPStatus.BAD_REQUEST, 'Choose a file to import.')
        title = (fields.get('name') or b'Imported recording').decode('utf-8', 'replace')[:120]
        title = re.sub(r'\.[A-Za-z0-9]{1,5}$', '', title) or 'Imported recording'
        token, dest = IMPORTS.new_path()
        with tempfile.TemporaryDirectory(dir=IMPORTS.dir) as tmp:
            src = Path(tmp) / 'upload'
            src.write_bytes(data)
            del data, fields
            duration = media_import.prepare_upload(src, dest)
        return self._finish_import(token, dest, duration, title, 'upload')

    def import_link(self):
        if not capabilities()['link']['available']:
            raise ApiError(HTTPStatus.SERVICE_UNAVAILABLE, 'Link import needs FFmpeg and yt-dlp (requirements-media.txt).')
        import media_import
        try:
            url = json.loads(self._body(MAX_JSON)).get('url', '')
        except (ValueError, AttributeError):
            raise ApiError(HTTPStatus.BAD_REQUEST, 'Send a JSON body with a url.')
        if not isinstance(url, str) or len(url) > 2048:
            raise ApiError(HTTPStatus.BAD_REQUEST, 'Paste a single video link.')
        token, dest = IMPORTS.new_path()
        duration = media_import.prepare_link(url.strip(), dest)
        return self._finish_import(token, dest, duration, 'Video import', 'link')

    def feedback(self):
        """Analyze a take (and reference, unless its analysis is supplied) and compare."""
        caps = capabilities()
        if not caps['analysis']['available']:
            raise ApiError(HTTPStatus.SERVICE_UNAVAILABLE, 'Server analysis needs requirements-analysis.txt.')
        import analysis
        fields = self._form(MAX_CLIP)
        take_wav, ref_wav = fields.get('take'), fields.get('reference')
        if not take_wav:
            raise ApiError(HTTPStatus.BAD_REQUEST, 'Missing take audio.')
        take = analysis.analyze(io.BytesIO(take_wav))
        if fields.get('reference_analysis'):
            try:
                reference = json.loads(fields['reference_analysis'])
                assert isinstance(reference, dict) and {'pitch', 'spectrum', 'duration', 'model'} <= reference.keys()
            except (ValueError, AssertionError):
                raise ApiError(HTTPStatus.BAD_REQUEST, 'Reference analysis is malformed.')
            if reference['model'] != take['model']:
                # Never compare contours from two different trackers.
                if not ref_wav:
                    raise ApiError(HTTPStatus.CONFLICT, 'Reference was analyzed with a different pitch engine.')
                reference = analysis.analyze(io.BytesIO(ref_wav))
        elif ref_wav:
            reference = analysis.analyze(io.BytesIO(ref_wav))
        else:
            raise ApiError(HTTPStatus.BAD_REQUEST, 'Missing reference audio.')
        result = {'reference': reference, 'take': take, 'feedback': analysis.compare(reference, take)['feedback'],
                  'engine': 'server', 'phones': None}
        if caps['phones']['enabled'] and ref_wav:
            from phone_feedback import phone_feedback
            result['phones'] = {'available': caps['phones']['available'], 'feedback': phone_feedback(ref_wav, take_wav)}
        return result


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--port', type=int, default=int(os.environ.get('HIBIKI_PORT', 8765)))
    parser.add_argument('--host', default='127.0.0.1', choices=['127.0.0.1', 'localhost', '::1'],
                        help='Loopback only; the downloader must not be exposed publicly.')
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format='%(asctime)s %(levelname)s %(message)s')
    render_index()  # fail fast on a broken template
    ThreadingHTTPServer.daemon_threads = True
    try:
        httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    except OSError as exc:
        if exc.errno != errno.EADDRINUSE:
            raise
        raise SystemExit(f'Port {args.port} is already in use, probably by another Hibiki server you started earlier.\n'
                         f'Open http://localhost:{args.port} if that one is still running, stop it with:\n'
                         f'    lsof -ti tcp:{args.port} | xargs kill\n'
                         f'or start this one on another port:  python server.py --port {args.port + 1}')
    caps = capabilities()
    log.info('Hibiki on http://%s:%d  analysis=%s upload=%s link=%s asr=%s phones=%s', 'localhost' if args.host != '::1' else '[::1]',
             args.port, caps['analysis']['engine'] or 'browser only', caps['upload']['available'],
             caps['link']['available'], caps['transcription']['model'] or 'off', caps['phones']['available'])
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
        IMPORTS.cleanup()


if __name__ == '__main__':
    main()
