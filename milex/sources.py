"""Video sources: RTSP/HTTP cameras, USB webcams, video files, YouTube."""

from __future__ import annotations

import os
import re
import shutil
import threading
import time
from urllib.parse import quote, urlsplit, urlunsplit

# TCP avoids the grey smeared frames typical of RTSP over UDP on busy Wi-Fi.
os.environ.setdefault("OPENCV_FFMPEG_CAPTURE_OPTIONS", "rtsp_transport;tcp")
os.environ.setdefault("OPENCV_LOG_LEVEL", "ERROR")

import cv2  # noqa: E402

BRANDS = {
    "hikvision": "/Streaming/Channels/{ch}0{s}",
    "dahua": "/cam/realmonitor?channel={ch}&subtype={s0}",
    "tapo": "/stream{s}",
    "reolink": "/h264Preview_0{ch}_{ms}",
    "uniview": "/unicast/c{ch}/s{s0}/live",
}


def brand_url(brand, host, user="", password="", channel=1, sub=True, port=554) -> str:
    """Build an RTSP URL. The sub stream is lighter and is enough for detection."""
    path = BRANDS[brand].format(
        ch=channel, s=2 if sub else 1, s0=1 if sub else 0, ms="sub" if sub else "main")
    auth = f"{quote(user, safe='')}:{quote(password, safe='')}@" if user else ""
    return f"rtsp://{auth}{host}:{port}{path}"


def mask(url: str) -> str:
    """Hide credentials before a URL ever reaches the browser or an error message."""
    parts = urlsplit(url)
    netloc = parts.netloc
    if "@" in netloc:
        netloc = "***@" + netloc.rsplit("@", 1)[1]
    query = re.sub(r"((?:pass|pwd|password|token|key|user|usr)\w*=)[^&]*", r"\1***",
                   parts.query, flags=re.I)
    return urlunsplit(parts._replace(netloc=netloc, query=query))


def resolve_youtube(url: str) -> tuple[str, bool]:
    """Returns (direct media url, is_live)."""
    import yt_dlp

    host = (urlsplit(url).hostname or "").lower()
    if not (host == "youtu.be" or host == "youtube.com" or host.endswith(".youtube.com")):
        raise ValueError("not a YouTube link")
    runtimes = {n: {"path": p} for n in ("deno", "node") if (p := shutil.which(n))}
    opts = {
        "quiet": True, "no_warnings": True, "noplaylist": True,
        "format": "bv*[height<=720][vcodec^=avc1]/b[height<=720]/bv*[height<=720]/b",
        "js_runtimes": runtimes or {"deno": {}},
    }
    with yt_dlp.YoutubeDL(opts) as y:
        info = y.extract_info(url, download=False)
    return info["url"], bool(info.get("is_live"))


def grab(url: str) -> bytes | None:
    """One small picture from a stream, to show the owner which camera this is."""
    cap = cv2.VideoCapture(url, cv2.CAP_FFMPEG,
                           [cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, 8000, cv2.CAP_PROP_READ_TIMEOUT_MSEC, 8000])
    try:
        ok, frame = cap.read()
        if not ok:
            return None
        h, w = frame.shape[:2]
        return cv2.imencode(".jpg", cv2.resize(frame, (320, int(320 * h / w))))[1].tobytes()
    finally:
        cap.release()


class Source:
    """Reads in its own thread and keeps only the newest frame, so we never lag behind."""

    def __init__(self, kind: str, url: str):
        self.kind, self.url = kind, url
        self.status, self.error = "connecting", ""
        self.lock = threading.Lock()
        self.frame = None
        self.seq = 0
        self.loops = 0           # how many times a recording started over
        self.ts = 0.0
        self._part = 0
        self._stop = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True, name=f"src-{kind}")
        self.thread.start()

    def latest(self):
        with self.lock:
            return self.seq, self.ts, self.frame

    def stop(self):
        self._stop.set()

    def _publish(self, frame):
        h, w = frame.shape[:2]
        if max(h, w) > 1280:
            r = 1280 / max(h, w)
            frame = cv2.resize(frame, (int(w * r), int(h * r)), interpolation=cv2.INTER_AREA)
        with self.lock:
            self.frame = frame
            self.ts = time.time()
            self.seq += 1
        self.status, self.error = "live", ""

    def _run(self):
        delay = 1.0
        while not self._stop.is_set():
            started = time.time()
            try:
                self._capture()
            except Exception as e:
                self.error = self._explain(e)
            if self._stop.is_set():
                return
            self.status = "offline"
            delay = 1.0 if time.time() - started > 30 else min(delay * 2, 30)
            self._stop.wait(delay)

    @staticmethod
    def _explain(e: Exception) -> str:
        text = re.sub(r"\x1b\[[0-9;]*m", "", str(e))
        return re.sub(r"\w+://\S+", lambda m: mask(m.group()), text)[:200]

    def _open(self):
        limits = [cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, 15000, cv2.CAP_PROP_READ_TIMEOUT_MSEC, 15000]
        if self.kind == "usb":
            cap = cv2.VideoCapture(int(self.url), cv2.CAP_DSHOW if os.name == "nt" else cv2.CAP_ANY)
            return cap, False
        if self.kind == "youtube":
            url, live = resolve_youtube(self.url)
            return cv2.VideoCapture(url, cv2.CAP_FFMPEG, limits), not live
        if self.kind == "file":
            parts = self.url.split("|")          # several recordings play one after the other
            path = parts[self._part % len(parts)]
            if not os.path.isfile(path):
                raise FileNotFoundError("ملف الفيديو مش موجود")
            return cv2.VideoCapture(path, cv2.CAP_FFMPEG, limits), True
        return cv2.VideoCapture(self.url, cv2.CAP_FFMPEG, limits), False

    def _capture(self):
        cap, recorded = self._open()
        try:
            if not cap.isOpened():
                raise ConnectionError("مقدرناش نفتح الفيديو. راجع العنوان واسم المستخدم والباسورد")
            fps = cap.get(cv2.CAP_PROP_FPS)
            step = 1 / fps if recorded and 1 <= fps <= 120 else 0
            due = time.monotonic()
            got = 0
            while not self._stop.is_set():
                if not cap.grab():
                    if recorded and got > 1:      # end of a recording: play the next, or start over
                        got, self._part = 0, self._part + 1
                        if self._part % len(self.url.split("|")) == 0:
                            self.loops += 1
                        cap.release()
                        cap, recorded = self._open()
                        if cap.isOpened():
                            continue
                    raise ConnectionError("البث اتقطع")
                got += 1
                if step:                          # recordings play at real speed
                    due += step
                    wait = due - time.monotonic()
                    if wait > 0:
                        self._stop.wait(wait)
                    elif wait < -1:
                        due = time.monotonic()
                    elif wait < -step:
                        continue                  # behind: skip decoding this frame
                ok, frame = cap.retrieve()
                if ok and frame is not None:
                    self._publish(frame)
        finally:
            cap.release()
