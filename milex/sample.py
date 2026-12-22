"""Real restaurant footage to try the program on. Free stock video from mixkit.co, never bundled."""

from __future__ import annotations

import urllib.request
from pathlib import Path

CLIPS = (24405, 24400)      # the same table: the order is taken, then coffee and a sandwich arrive
TABLE = [[0.42, 0.45], [0.97, 0.45], [0.97, 1], [0.42, 1]]


def fetch(clip: int, folder: Path) -> Path:
    path = folder / f"mixkit-{clip}.mp4"
    if not path.exists():
        folder.mkdir(parents=True, exist_ok=True)
        request = urllib.request.Request(f"https://assets.mixkit.co/videos/{clip}/{clip}-720.mp4",
                                         headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(request, timeout=60) as r:
            data = r.read()
        part = path.with_suffix(".part")
        part.write_bytes(data)
        part.replace(path)
    return path


def add_sample(store, folder: Path) -> int:
    url = "|".join(str(fetch(c, folder).resolve()) for c in CLIPS)
    cid = store.add_camera("فيديو حقيقي للتجربة", "الصالة", "file", url)
    store.set_zone(cid, store.add_table(None, 2), TABLE)
    return cid
