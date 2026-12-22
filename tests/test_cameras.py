"""Camera connection against a real RTSP server running inside the test."""

import socket
import time

import pytest
from rtsp_server import FakeCamera

from milex import cameras
from milex.sources import Source, brand_url

DVR = {f"/Streaming/Channels/{n}02": n for n in (1, 2, 3, 5)}


def wait_for(check, seconds=15):
    end = time.time() + seconds
    while time.time() < end:
        if value := check():
            return value
        time.sleep(0.05)
    raise AssertionError("timed out")


def test_finds_make_and_channels_of_a_recorder():
    with FakeCamera(DVR) as cam:
        got = cameras.find_channels("127.0.0.1", "admin", "p@ss:1", cam.port)
        assert got == {"brand": "hikvision", "channels": [1, 2, 3, 5], "error": ""}


def test_says_exactly_what_is_wrong():
    with FakeCamera(DVR) as cam:
        ask = lambda **k: cameras.find_channels(**{"host": "127.0.0.1", "user": "admin", "password": "p@ss:1",
                                                   "port": cam.port, **k})["error"]
        assert ask(password="wrong") == cameras.SAY["login"]
        assert ask(user="", password="") == cameras.SAY["login"]
        assert ask(brand="reolink") == cameras.SAY["path"]
    with socket.socket() as s:         # a free port nobody listens on
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    assert cameras.find_channels("127.0.0.1", port=port)["error"] in (cameras.SAY["port"], cameras.SAY["host"])


def test_several_cameras_play_at_once_with_their_own_picture():
    with FakeCamera(DVR) as cam:
        sources = {n: Source("ip", brand_url("hikvision", "127.0.0.1", "admin", "p@ss:1", n, True, cam.port))
                   for n in (1, 2, 3, 5)}
        try:
            for n, s in sources.items():
                wait_for(lambda s=s: s.latest()[2] is not None)
                frame = s.latest()[2]
                assert frame.shape == (240, 320, 3) and abs(int(frame.mean()) - 40 * n) < 6
                assert s.status == "live" and not s.error
        finally:
            for s in sources.values():
                s.stop()


def test_reconnects_after_the_camera_restarts():
    cam = FakeCamera(DVR)
    url = brand_url("hikvision", "127.0.0.1", "admin", "p@ss:1", 1, True, cam.port)
    s = Source("ip", url)
    try:
        wait_for(lambda: s.status == "live")
        cam.__exit__()
        wait_for(lambda: s.status == "offline", 25)
        assert "p@ss" not in s.error and "p%40ss" not in s.error
    finally:
        s.stop()


def test_reads_what_an_onvif_camera_says():
    text = ("<d:Scopes>onvif://www.onvif.org/name/HIKVISION%20DS-2CD onvif://www.onvif.org/hardware/DS-2CD2043"
            " onvif://www.onvif.org/type/video_encoder</d:Scopes>")
    assert cameras.parse_onvif(text) == {"name": "HIKVISION DS-2CD DS-2CD2043", "brand": "hikvision"}


@pytest.mark.parametrize("address", ["127.0.0.9"])
def test_discovery_lists_devices_with_a_camera_port(monkeypatch, address):
    monkeypatch.setattr(cameras, "port_open", lambda h, *_: h in ("127.0.0.20", "127.0.0.3"))
    monkeypatch.setattr(cameras, "ask_onvif", lambda a: {"127.0.0.3": {"name": "Door", "brand": "dahua"}})
    assert cameras.discover([address]) == [
        {"host": "127.0.0.3", "rtsp": True, "name": "Door", "brand": "dahua"},
        {"host": "127.0.0.20", "rtsp": True, "name": "", "brand": ""}]
