"""Tiny capture proxy: logs every POST body+headers, forwards upstream, streams the reply.

CAP_UP   upstream origin (default https://momoapi.asia)
CAP_OUT  output dir (default /tmp/capcc)
CAP_TAG  file prefix
CAP_PORT listen port (default 18998)
"""
import http.server, socketserver, os, urllib.request, urllib.error, json

UP = os.environ.get('CAP_UP', 'https://momoapi.asia')
OUT = os.environ.get('CAP_OUT', '/tmp/capcc')
TAG = os.environ.get('CAP_TAG', 'x')
PORT = int(os.environ.get('CAP_PORT', '18998'))
os.makedirs(OUT, exist_ok=True)
counter = [0]


class H(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def do_POST(self):
        n = int(self.headers.get('content-length', '0') or 0)
        body = self.rfile.read(n)
        counter[0] += 1
        base = f'{OUT}/{TAG}-{counter[0]:02d}'
        open(base + '.json', 'wb').write(body)
        open(base + '.hdr', 'w').write(json.dumps({'path': self.path, 'headers': dict(self.headers)}, ensure_ascii=False, indent=2))
        fwd = {k: v for k, v in self.headers.items() if k.lower() not in ('host', 'content-length', 'connection')}
        req = urllib.request.Request(UP + self.path, data=body, method='POST', headers=fwd)
        try:
            resp = urllib.request.urlopen(req, timeout=900)
        except urllib.error.HTTPError as e:
            resp = e
        except Exception:
            self.send_response(502); self.send_header('content-length', '0'); self.end_headers(); return
        if resp.status >= 400:
            payload = resp.read()
            self.send_response(resp.status)
            for k, v in resp.headers.items():
                if k.lower() in ('transfer-encoding', 'content-length', 'connection', 'content-encoding'):
                    continue
                self.send_header(k, v)
            self.send_header('content-length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return
        self.send_response(resp.status)
        for k, v in resp.headers.items():
            if k.lower() in ('transfer-encoding', 'content-length', 'connection', 'content-encoding'):
                continue
            self.send_header(k, v)
        self.send_header('Transfer-Encoding', 'chunked')
        self.end_headers()
        try:
            while True:
                chunk = resp.read(1024)
                if not chunk:
                    break
                self.wfile.write(b'%x\r\n' % len(chunk) + chunk + b'\r\n')
                self.wfile.flush()
            self.wfile.write(b'0\r\n\r\n')
        except Exception:
            pass

    def log_message(self, *a):
        pass


socketserver.ThreadingTCPServer.allow_reuse_address = True
with socketserver.ThreadingTCPServer(('127.0.0.1', PORT), H) as s:
    s.serve_forever()
