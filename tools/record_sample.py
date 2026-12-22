"""Saves what both models see in the sample footage (web/models/sample.json), so the hosted page can
show it at once instead of after a 135 MB download. The page runs its normal engine on this record."""

import base64
import json
import sys
from pathlib import Path

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from milex import look  # noqa: E402
from milex.detector import PERSON, TABLE, Detector  # noqa: E402
from milex.sample import CLIPS, fetch  # noqa: E402

FPS = 4        # boxes four times a second, a closer look at everybody twice


def main():
    detect, see = Detector("yolox_m", ROOT / "models"), look.Look(ROOT / "models")
    out = []
    for clip in CLIPS:
        cap, frames = cv2.VideoCapture(str(fetch(clip, ROOT / "data/videos"))), []
        rate, n, due = cap.get(cv2.CAP_PROP_FPS), 0, 0.0
        while cap.grab():
            if n / rate >= due:
                due += 1 / FPS
                frame, dets = cap.retrieve()[1], []
                for c, s, b in zip(*detect(frame)):
                    kind = "person" if c == PERSON else "table" if c == TABLE else "ware"
                    if s < (0.15 if kind == "person" else 0.3):
                        continue
                    crop = None if len(frames) % 2 or kind == "table" or kind == "person" and s < 0.5 else (
                        look.person_crop if kind == "person" else look.dish_crop)(frame, b)
                    emb = "" if crop is None else base64.b64encode(
                        np.clip(np.round(see(crop) * 600), -127, 127).astype(np.int8).tobytes()).decode()
                    dets.append([kind, round(float(s), 2), [round(float(v)) for v in b], emb])
                frames.append([round(n / rate, 2), dets])
            n += 1
        out.append(frames)
    path = ROOT / "web/models/sample.json"
    path.write_text(json.dumps(out, separators=(",", ":")))
    print(path.stat().st_size // 1024, "KB", [len(f) for f in out])


if __name__ == "__main__":
    main()
