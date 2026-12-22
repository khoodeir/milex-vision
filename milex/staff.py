"""Recognise staff by uniform colour. No faces and no identities are involved."""

from __future__ import annotations

import cv2
import numpy as np

HUES = 12


def torso(frame, box):
    h, w = frame.shape[:2]
    x1, y1, x2, y2 = box
    bw, bh = x2 - x1, y2 - y1
    xa, xb = int(max(0, x1 + bw * 0.25)), int(min(w, x1 + bw * 0.75))
    ya, yb = int(max(0, y1 + bh * 0.2)), int(min(h, y1 + bh * 0.5))
    if xb - xa < 4 or yb - ya < 4:
        return None
    return frame[ya:yb, xa:xb]


def signature(frame, box):
    """28-bin clothing histogram: 4 greys (black to white) + 12 hues x 2 brightnesses."""
    crop = torso(frame, box)
    if crop is None:
        return None
    hsv = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV).reshape(-1, 3).astype(int)
    hue, sat, val = hsv[:, 0], hsv[:, 1], hsv[:, 2]
    grey = (sat < 50) | (val < 45)
    hist = np.zeros(4 + HUES * 2)
    np.add.at(hist, np.minimum(val[grey] // 64, 3), 1)
    c = ~grey
    np.add.at(hist, 4 + (hue[c] * HUES // 180) * 2 + (val[c] > 140), 1)
    # Bleed a little into neighbouring hues so lighting shifts do not break the match.
    hues = hist[4:].reshape(HUES, 2)
    hist[4:] = (0.7 * hues + 0.15 * np.roll(hues, 1, 0) + 0.15 * np.roll(hues, -1, 0)).ravel()
    return hist / hist.sum()


def similarity(a, b) -> float:
    return float(np.sqrt(np.asarray(a) * np.asarray(b)).sum())


def swatch(frame, box) -> str:
    b, g, r = np.median(torso(frame, box).reshape(-1, 3), axis=0).astype(int)
    return f"#{r:02x}{g:02x}{b:02x}"
