"""Notices dishes that were put on a table, as opposed to things that were already there,
things in somebody's hands, and things that only looked like a dish for a moment."""

from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

SETTLE = 2.0      # a dish must stay in one place this long
FORGET = 120.0    # hidden for longer than this: gone
VOTES = 2         # looks that must agree on food or drink
LOOKS = 4         # looks before we give up on it


@dataclass
class Dish:
    center: np.ndarray
    size: float
    box: np.ndarray
    first: float
    last: float
    hits: int = 1
    looked: float = 0.0
    looks: int = 0
    votes: list = field(default_factory=list)
    kind: str = ""            # "food" or "drink" once both models agree
    old: bool = True          # nothing says yet that a waiter brought it
    checked: bool = False     # compared with the picture from before the visit

    @property
    def placed(self) -> bool:
        return self.hits >= 3 and self.last - self.first >= SETTLE

    def vote(self, kind: str, ts: float):
        self.looks, self.looked = self.looks + 1, ts
        if kind:
            self.votes.append(kind)
        for k in ("food", "drink"):
            if self.votes.count(k) >= VOTES:
                self.kind = k

    def compare(self, kind_before: str):
        """The same spot before the waiter came. Food that was there already did not arrive now."""
        self.checked = True
        if kind_before == self.kind:
            self.old = True


class Dishes:
    """The dishes of one table as one camera sees them."""

    def __init__(self):
        self.items: list[Dish] = []
        self.started = None

    def update(self, ts: float, boxes, visit: tuple[float, float] | None):
        """`visit`: first and last moment a waiter was seen at this table recently."""
        if self.started is None:
            self.started = ts
        self.items = [d for d in self.items if ts - d.last < (FORGET if d.placed else 3)]
        used = set()
        for box in boxes:
            c, size = (box[:2] + box[2:]) / 2, float(np.hypot(*(box[2:] - box[:2])))
            near = [(float(np.linalg.norm(d.center - c)), i) for i, d in enumerate(self.items) if i not in used]
            far, i = min(near, default=(1e9, -1))
            if i >= 0 and far < 0.45 * max(size, self.items[i].size):
                d = self.items[i]
                d.center, d.size, d.box = 0.85 * d.center + 0.15 * c, 0.8 * d.size + 0.2 * size, box
                d.last, d.hits = ts, d.hits + 1
            else:
                i = len(self.items)
                self.items.append(Dish(c, size, box, ts, ts))
            used.add(i)
        # Without a waiter around, it was there all along or a guest moved it. The waiter may be
        # recognised a moment after the plate is down, so this is asked again every time.
        for d in self.items:
            if d.old and not d.checked and visit and visit[0] - 1 <= d.first <= visit[1] + 6:
                d.old = False

    def unsure(self, ts: float) -> Dish | None:
        """The dish that needs a closer look now, if any."""
        waiting = [d for d in self.items if d.placed and not d.old and not d.checked
                   and (d.kind or d.looks < LOOKS and d.last == ts and ts - d.looked >= 0.6)]
        return min(waiting, key=lambda d: d.looks, default=None)

    def arrived(self, kind: str) -> Dish | None:
        """Newest dish of this kind that a waiter brought."""
        found = [d for d in self.items if d.kind == kind and d.checked and not d.old]
        return max(found, key=lambda d: d.first, default=None)
