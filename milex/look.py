"""Looks at one person or one dish and says what it is: waiter or guest, writing, food or drink.

SigLIP (Apache-2.0, Google) compares the picture with written descriptions. The descriptions
were turned into numbers once (web/models/prompts.bin), so no text model ships with the program.
"""

from __future__ import annotations

import os
from pathlib import Path

import cv2
import numpy as np

from .detector import ensure_model

# Row ranges of prompts.bin. web/browser/engine.js uses the same order.
STAFF, GUEST, WRITE, CARRY, IDLE = slice(0, 6), slice(6, 13), slice(13, 17), slice(17, 22), slice(22, 25)
FOOD, DRINK, CLUTTER = slice(25, 29), slice(29, 33), slice(33, 41)
PROMPTS = np.fromfile(Path(__file__).resolve().parent.parent / "web/models/prompts.bin", "<f4").reshape(-1, 768)

WHO_SCALE = 0.012      # a margin this big makes "waiter" 2.7 times likelier than "guest"
WRITING = 0.03         # margin that separates writing an order from standing or carrying
DISH = 0.012           # margin a dish needs before we believe it


def best(emb, rows) -> float:
    return float((PROMPTS[rows] @ emb).max())


def staff_odds(emb) -> float:
    """Log odds from a single look, limited so one odd frame never decides."""
    return float(np.clip((best(emb, STAFF) - best(emb, GUEST)) / WHO_SCALE, -3, 3))


def writing_margin(emb) -> float:
    return best(emb, WRITE) - max(best(emb, CARRY), best(emb, IDLE))


def dish_kind(emb) -> str:
    scores = {"food": best(emb, FOOD), "drink": best(emb, DRINK), "": best(emb, CLUTTER)}
    first, second = sorted(scores, key=scores.get, reverse=True)[:2]
    return first if scores[first] - scores[second] >= DISH else ""


def taught_odds(emb, examples) -> float:
    """What the owner taught us by clicking on people in their own restaurant."""
    mine = [float(np.dot(e["look"], emb)) for e in examples if e.get("look") and not e.get("guest")]
    theirs = [float(np.dot(e["look"], emb)) for e in examples if e.get("look") and e.get("guest")]
    if mine and theirs:
        return float(np.clip((max(mine) - max(theirs)) / 0.03, -3, 3))
    if mine:
        return float(np.clip((max(mine) - 0.77) / 0.03, -1.5, 3))
    if theirs:
        return float(np.clip((0.83 - max(theirs)) / 0.03, -3, 0))
    return 0.0


def person_crop(frame, box):
    h, w = frame.shape[:2]
    x1, y1, x2, y2 = (int(max(0, v)) for v in box)
    crop = frame[y1:min(y2, h), x1:min(x2, w)]
    return crop.copy() if min(crop.shape[:2]) >= 12 else None


def dish_crop(frame, box):
    h, w = frame.shape[:2]
    cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    r = max(box[2] - box[0], box[3] - box[1]) * 0.8 + 8
    crop = frame[int(max(0, cy - r)):int(min(h, cy + r)), int(max(0, cx - r)):int(min(w, cx + r))]
    return crop.copy() if min(crop.shape[:2]) >= 12 else None


class Look:
    def __init__(self, folder: Path):
        import onnxruntime as ort

        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, (os.cpu_count() or 2) // 2)
        self.session = ort.InferenceSession(
            str(ensure_model("siglip", folder)), opts, providers=["CPUExecutionProvider"])

    def __call__(self, crop) -> np.ndarray:
        x = cv2.resize(crop, (224, 224), interpolation=cv2.INTER_AREA)[:, :, ::-1]
        x = (x.astype(np.float32) / 127.5 - 1).transpose(2, 0, 1)[None]
        out = self.session.run(["pooler_output"], {"pixel_values": x})[0][0]
        return out / np.linalg.norm(out)
