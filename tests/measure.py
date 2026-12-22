"""Runs the real program on real restaurant footage and counts what it gets right.

    python tests/measure.py            every clip
    python tests/measure.py story      one clip

The footage is free stock video from mixkit.co. It is downloaded, not redistributed.
Expected events were written down by watching the clips.
"""

from __future__ import annotations

import sys
from pathlib import Path

import cv2

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from milex import engine as engine_module  # noqa: E402
from milex.detector import Detector  # noqa: E402
from milex.look import Look  # noqa: E402
from milex.sample import TABLE, fetch  # noqa: E402
from milex.store import Store  # noqa: E402

FPS = 1.4          # what an ordinary laptop manages with the most accurate model
START = 1.7e9
# expect: event -> (earliest, latest) second. staff(box) is the truth for people at the table.
CLIPS = {
    "story": {     # one guest: the order is written down, then coffee and a sandwich arrive
        "files": [24405, 24400], "zone": TABLE, "guests": 1,
        "expect": {"seated": (0, 4), "ordered": (5, 21), "served": (34, 44), "drinks": (33, 48)},
        "staff": lambda x1, y1, x2, y2: (x1 + x2) / 2 < 0.62 and y2 - y1 > 0.45 or y1 < 0.2},
    "couple": {    # a couple orders; nothing is served
        "files": [24406], "zone": [[0.12, 0.45], [0.8, 0.45], [0.8, 1], [0.12, 1]], "guests": 2,
        "expect": {"seated": (0, 3), "ordered": (6, 19)}, "staff": lambda x1, y1, x2, y2: (x1 + x2) / 2 > 0.78},
    "wine": {      # a waiter in a plain white shirt presents a bottle: nobody writes, so no order may be claimed
        "files": [12932], "zone": [[0.1, 0.4], [0.85, 0.4], [0.85, 1], [0.1, 1]], "guests": None,
        "expect": {}, "staff": lambda x1, y1, x2, y2: (x1 + x2) / 2 > 0.7},
    "friends": {   # guests eating and drinking, nobody serves them
        "files": [43248], "zone": [[0, 0.3], [1, 0.3], [1, 1], [0, 1]], "guests": None,
        "expect": {}, "staff": lambda *b: False},
    # First seen after the rules were written. The cake in the second one then led to a rule of its own:
    # food must be missing from the picture taken before the waiter came.
    "new-served": {   # the waiter's head is outside the picture; a sandwich, then coffee
        "files": [24278], "zone": [[0, 0.5], [1, 0.5], [1, 1], [0, 1]], "guests": None,
        "expect": {"seated": (0, 4), "served": (6, 11), "drinks": (6, 15)}, "allow": {"ordered"},
        "staff": lambda x1, y1, x2, y2: True if y1 < 0.05 and x2 < 0.55 else None if x2 > 0.7 and y1 < 0.03 else False},
    "new-menus": {    # cake and coffee are already there while the waiter collects the menus
        "files": [13070], "zone": [[0, 0.4], [1, 0.4], [1, 1], [0, 1]], "guests": 2,
        "expect": {"seated": (0, 4)}, "staff": lambda x1, y1, x2, y2: None if x1 > 0.55 else False},
    # Unseen: truth written down before the first run, and the program was not changed afterwards. These clips
    # are shorter than the time guests must sit before they count, so the first picture is held for `hold`
    # seconds. That time is not scored.
    "unseen-served": {   # another waiter's visit: a sandwich and coffee, he is there from the first second
        "files": [24152], "hold": 15, "zone": [[0.4, 0.5], [1, 0.5], [1, 1], [0.4, 1]], "guests": 1, "allow": {"ordered"},
        "expect": {"seated": (0, 4), "served": (16, 23), "drinks": (16, 24)}, "staff": lambda x1, y1, x2, y2: y1 < 0.25},
    "unseen-friends": {  # four guests, one of them stands and leans over the table like a waiter would
        "files": [23015], "hold": 15, "zone": [[0, 0.3], [1, 0.3], [1, 1], [0, 1]], "guests": 4,
        "expect": {"seated": (0, 4)}, "staff": lambda *b: False},
    "unseen-lunch": {    # two guests with food and drinks that were there all along
        "files": [43998], "hold": 15, "zone": [[0, 0.35], [1, 0.35], [1, 1], [0, 1]], "guests": 2,
        "expect": {"seated": (0, 4)}, "staff": lambda *b: False},
    "unseen-waiter": {   # a waiter alone, first seen from behind: the table must stay free
        "files": [813], "hold": 15, "zone": [[0, 0.1], [1, 0.1], [1, 1], [0, 1]], "guests": None, "never": {"seated"},
        "expect": {}, "staff": lambda *b: True},
}


class Still:
    """A camera that gives nothing by itself: the frames are fed in by hand."""
    status, error, loops = "live", "", 0

    def __init__(self, *_):
        pass

    def stop(self):
        pass

    def latest(self):
        return 0, 0, None


def frames(files, fps, hold=0):
    """(seconds since the start, frame) for the clips played one after the other."""
    base = float(hold)
    for clip in files:
        cap = cv2.VideoCapture(str(fetch(clip, ROOT / "data" / "videos")))
        rate, n, due = cap.get(cv2.CAP_PROP_FPS), 0, 0.0
        while cap.grab():
            if n / rate >= due:
                due += 1 / fps
                frame = cap.retrieve()[1]
                if hold and not n:
                    yield from ((i / fps, frame) for i in range(int(hold * fps)))
                yield base + n / rate, frame
            n += 1
        base += n / rate


def play(name, detector, look, fps=FPS, settings=None, log=print):
    clip = CLIPS[name]
    engine_module.Source = Still
    store = Store(":memory:")
    store.save_settings(settings or {})
    cid = store.add_camera(name, "الصالة", "file", name)
    table = store.add_table("1", 4)
    store.set_zone(cid, table, clip["zone"])
    engine = engine_module.Engine(store, ROOT / "models")
    engine.look, cam = look, engine.cameras[cid]
    right = people = counted = ticks = 0
    for n, (t, frame) in enumerate(frames(clip["files"], fps, clip.get("hold", 0))):
        now = START + t
        engine.ingest(cam, n, now, frame, *detector(frame))
        engine.look_closer(cam, frame)
        engine.tick(now)
        for p in cam.shown[1]:
            truth = clip["staff"](*p["box"])
            if p["table"] == table and t > clip.get("hold", 2) and truth is not None:
                people += 1
                right += p["staff"] == bool(truth)
        if clip["guests"] and engine.tables[table].phase != "empty":
            ticks += 1
            counted += engine.tables[table].guests == clip["guests"]
    seen = [(m["type"], round(m["ts"] - START, 1), m["how"]) for m in reversed(store.moments(100))]
    found = {k: next((at for kind, at, _ in seen if kind == k), None) for k in clip["expect"]}
    hits = sum(at is not None and lo <= at <= hi for at, (lo, hi) in zip(found.values(), clip["expect"].values()))
    false = [s for s in seen if s[0] in {"ordered", "served", "drinks"} | clip.get("never", set()) and s[0] not in clip["expect"]
             and s[0] not in clip.get("allow", ())]
    log(f"{name}: events {hits}/{len(clip['expect'])}, false events {len(false)}, waiter or guest {right}/{people},"
        f" guest count {counted}/{ticks}\n   {seen}")
    return {"hits": hits, "expected": len(clip["expect"]), "false": len(false), "right": right, "people": people,
            "store": store}


if __name__ == "__main__":
    detector, look = Detector("yolox_m", ROOT / "models"), Look(ROOT / "models")
    for clip_name in sys.argv[1:] or CLIPS:
        play(clip_name, detector, look)
