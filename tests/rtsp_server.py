"""A small but real RTSP camera for tests: digest login, several channels, MJPEG over TCP."""

from __future__ import annotations

import hashlib
import re
import socketserver
import struct
import threading
import time

import cv2
import numpy as np


def scan(jpeg: bytes):
    """Quantisation tables and entropy coded data of a baseline JPEG."""
    tables, i = b"", 2
    while True:
        marker, size = jpeg[i + 1], struct.unpack(">H", jpeg[i + 2:i + 4])[0]
        if marker == 0xDB:
            part = jpeg[i + 4:i + 2 + size]
            tables += b"".join(part[k + 1:k + 65] for k in range(0, len(part), 65))
        i += 2 + size
        if marker == 0xDA:
            return tables, jpeg[i:-2]


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        cam, session = self.server.cam, "1"
        while True:
            head = b""
            while not head.endswith(b"\r\n\r\n"):
                line = self.rfile.readline()
                if not line:
                    return
                head += line
            text = head.decode()
            method, uri = text.split(" ")[:2]
            seq = re.search(r"CSeq: (\d+)", text).group(1)
            say = lambda code, extra="", body="": self.wfile.write(
                (f"RTSP/1.0 {code}\r\nCSeq: {seq}\r\nSession: {session}\r\n{extra}"
                 + (f"Content-Length: {len(body)}\r\n" if body else "") + f"\r\n{body}").encode())
            if method == "OPTIONS":
                say("200 OK", "Public: OPTIONS, DESCRIBE, SETUP, PLAY, TEARDOWN\r\n")
                continue
            if not self.allowed(text, method):
                say("401 Unauthorized", 'WWW-Authenticate: Digest realm="cam", nonce="abc123"\r\n')
                continue
            channel = next((n for path, n in cam.paths.items() if path in uri), None)
            if channel is None:
                say("404 Not Found")
            elif method == "DESCRIBE":
                say("200 OK", f"Content-Base: {uri}/\r\nContent-Type: application/sdp\r\n",
                    "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=cam\r\nt=0 0\r\nm=video 0 RTP/AVP 26\r\na=control:track1\r\n")
            elif method == "SETUP":
                say("200 OK", "Transport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n")
            elif method == "PLAY":
                say("200 OK")
                return self.play(channel)
            else:
                say("200 OK")

    def allowed(self, text, method):
        cam = self.server.cam
        got = dict(re.findall(r'(\w+)="([^"]*)"', text))
        md = lambda t: hashlib.md5(t.encode()).hexdigest()
        want = md(f"{md(f'{cam.user}:cam:{cam.password}')}:abc123:{md(method + ':' + got.get('uri', ''))}")
        return got.get("response") == want

    def play(self, channel):
        n = 0
        start = time.time()
        while not self.server.cam.closed:
            frame = self.server.cam.picture(channel)
            h, w = frame.shape[:2]
            tables, data = scan(cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 80])[1].tobytes())
            stamp = int((time.time() - start) * 90000)
            for at in range(0, len(data), 1300):
                part = data[at:at + 1300]
                last = at + 1300 >= len(data)
                jpeg = struct.pack(">I", at) + bytes([1, 255, w // 8, h // 8])
                if at == 0:
                    jpeg += struct.pack(">BBH", 0, 0, len(tables)) + tables
                rtp = struct.pack(">BBHII", 0x80, 26 | (0x80 if last else 0), n & 0xFFFF, stamp, 7) + jpeg + part
                n += 1
                self.wfile.write(b"$\0" + struct.pack(">H", len(rtp)) + rtp)
            time.sleep(0.1)


class Server(socketserver.ThreadingTCPServer):
    daemon_threads, allow_reuse_address = True, True

    def handle_error(self, *_):
        pass


class FakeCamera:
    """`paths`: part of the address -> channel number."""

    def __init__(self, paths: dict[str, int], user="admin", password="p@ss:1", picture=None):
        self.paths, self.user, self.password, self.closed = paths, user, password, False
        self.picture = picture or (lambda channel: np.full((240, 320, 3), 40 * channel, np.uint8))
        self.server = Server(("127.0.0.1", 0), Handler)
        self.server.cam = self
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.closed = True
        self.server.shutdown()
        self.server.server_close()
