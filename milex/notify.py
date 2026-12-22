"""Outbound notifications. Delivery never blocks video processing."""

from __future__ import annotations

import json
import queue
import threading
import urllib.error
import urllib.request


def _post(url: str, payload: dict):
    req = urllib.request.Request(
        url, json.dumps(payload).encode(), {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as r:
        r.read()


def send(settings: dict, alert: dict) -> dict[str, str | None]:
    """Deliver to every configured channel. Returns {channel: error or None}."""
    result = {}
    jobs = {}
    if settings["telegram_token"] and settings["telegram_chat"]:
        jobs["telegram"] = (
            f"https://api.telegram.org/bot{settings['telegram_token']}/sendMessage",
            {"chat_id": settings["telegram_chat"], "text": alert["text"]})
    if settings["webhook_url"]:
        jobs["webhook"] = (settings["webhook_url"], alert)
    for channel, (url, payload) in jobs.items():
        try:
            _post(url, payload)
            result[channel] = None
        except urllib.error.HTTPError as e:
            result[channel] = f"HTTP {e.code}"
        except Exception as e:  # the URL holds the token, so never surface the raw message
            result[channel] = type(e).__name__
    return result


class Notifier:
    def __init__(self, get_settings):
        self.get_settings = get_settings
        self.errors: dict[str, str | None] = {}
        self.queue: queue.Queue = queue.Queue(maxsize=200)
        threading.Thread(target=self._run, daemon=True, name="notifier").start()

    def push(self, alert: dict):
        try:
            self.queue.put_nowait(alert)
        except queue.Full:
            self.errors["queue"] = "full"

    def _run(self):
        while True:
            alert = self.queue.get()
            self.errors = send(self.get_settings(), alert)
