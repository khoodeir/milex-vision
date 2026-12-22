"""ByteTrack-style two stage tracker that tolerates low and uneven frame rates."""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field

import numpy as np
from scipy.optimize import linear_sum_assignment

HIGH, LOW = 0.4, 0.15
START = 0.5  # flowers and coats often score 0.4-0.5; real people pass this within a few frames


@dataclass
class Track:
    id: int
    box: np.ndarray
    ts: float
    first_ts: float
    score: float
    hits: int = 1
    velocity: np.ndarray = field(default_factory=lambda: np.zeros(2))
    history: deque = field(default_factory=lambda: deque(maxlen=60))
    uniform: float = 0.0
    uniform_n: int = 0
    looks: int = 0            # how many times the second model looked at this person
    odds: float = 0.0         # running log odds of being staff
    looked: float = 0.0
    seen: np.ndarray | None = None   # what they looked like last time
    acts: deque = field(default_factory=lambda: deque(maxlen=4))   # (time, writing margin)
    roamer: bool = False
    guest_time: dict = field(default_factory=dict)
    stand_time: dict = field(default_factory=dict)
    table: int | None = None
    at: int | None = None        # last table they stopped at, and since when
    since: float = 0.0
    staff: bool = False

    @property
    def height(self) -> float:
        return float(self.box[3] - self.box[1])

    @property
    def center(self) -> np.ndarray:
        return np.array([(self.box[0] + self.box[2]) / 2, (self.box[1] + self.box[3]) / 2])

    @property
    def confirmed(self) -> bool:
        return self.hits >= 3

    def speed(self, window: float = 2.0) -> float:
        """Net movement in body heights per second over the last `window` seconds."""
        old = next((h for h in self.history if self.ts - h[0] <= window), None)
        if old is None or self.ts - old[0] < 0.2:
            return 0.0
        moved = np.linalg.norm(self.center - old[1])
        return float(moved / max(self.height, 1.0) / (self.ts - old[0]))


def iou_matrix(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    lt = np.maximum(a[:, None, :2], b[None, :, :2])
    rb = np.minimum(a[:, None, 2:], b[None, :, 2:])
    wh = np.clip(rb - lt, 0, None)
    inter = wh[..., 0] * wh[..., 1]
    area = lambda x: (x[:, 2] - x[:, 0]) * (x[:, 3] - x[:, 1])
    return inter / np.maximum(area(a)[:, None] + area(b)[None] - inter, 1e-6)


class Tracker:
    def __init__(self, max_age: float = 5.0):
        self.max_age = max_age
        self.tracks: list[Track] = []
        self._next = 1

    def update(self, boxes, scores, ts: float) -> list[Track]:
        """Feed one frame; returns the confirmed tracks seen in this frame."""
        boxes = np.asarray(boxes, float).reshape(-1, 4)
        scores = np.asarray(scores, float).reshape(-1)
        self.tracks = [t for t in self.tracks if ts - t.ts <= self.max_age]

        strong = np.flatnonzero(scores >= HIGH)
        weak = np.flatnonzero((scores >= LOW) & (scores < HIGH))
        free = list(self.tracks)
        free, strong = self._match(free, strong, boxes, scores, ts, 0.9)
        # Weak boxes only keep existing tracks alive (e.g. a half hidden guest).
        self._match(free, weak, boxes, scores, ts, 0.35)

        for i in strong:
            if scores[i] < START:
                continue
            t = Track(self._next, boxes[i].copy(), ts, ts, float(scores[i]))
            t.history.append((ts, t.center))
            self._next += 1
            self.tracks.append(t)
        return [t for t in self.tracks if t.ts == ts and t.confirmed]

    def _match(self, tracks, idx, boxes, scores, ts, reach):
        if not tracks or len(idx) == 0:
            return tracks, list(idx)
        predicted = []
        for t in tracks:
            shift = t.velocity * min(ts - t.ts, 1.0)
            predicted.append(t.box + np.tile(shift, 2))
        predicted = np.array(predicted)
        cand = boxes[idx]
        iou = iou_matrix(predicted, cand)
        pc = (predicted[:, None, :2] + predicted[:, None, 2:]) / 2
        cc = (cand[None, :, :2] + cand[None, :, 2:]) / 2
        h = np.maximum(predicted[:, 3] - predicted[:, 1], 1)[:, None]
        ch = np.maximum(cand[:, 3] - cand[:, 1], 1)[None]
        dist = np.linalg.norm(pc - cc, axis=2) / h
        ratio = np.minimum(h / ch, ch / h)
        sim = iou + 0.5 * np.clip(1 - dist / reach, 0, 1) * ratio
        ok = (iou > 0.15) | ((dist < reach) & (ratio > 0.6))
        rows, cols = linear_sum_assignment(-np.where(ok, sim, -10))
        used_t, used_d = set(), set()
        for r, c in zip(rows, cols):
            if not ok[r, c]:
                continue
            t, box = tracks[r], cand[c]
            dt = max(ts - t.ts, 1e-3)
            new_center = (box[:2] + box[2:]) / 2
            t.velocity = 0.6 * t.velocity + 0.4 * (new_center - t.center) / dt
            if iou_matrix(t.box[None], box[None])[0, 0] < 0.4:
                t.looked = 0.0              # a jump: check soon that this is still the same person
            t.box, t.ts, t.score = box.copy(), ts, float(scores[idx[c]])
            t.hits += 1
            t.history.append((ts, t.center))
            used_t.add(r)
            used_d.add(c)
        return (
            [t for i, t in enumerate(tracks) if i not in used_t],
            [d for i, d in enumerate(idx) if i not in used_d],
        )
