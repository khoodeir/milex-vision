"""The life of a table: empty -> waiting -> ordered -> eating -> empty.

Pure logic with injected time, so every rule is unit tested without cameras.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from statistics import median_low

EMPTY, WAITING, ORDERED, EATING = "empty", "waiting", "ordered", "eating"


@dataclass
class Rules:
    seat_confirm: float = 10      # guests present this long -> table is occupied
    empty_confirm: float = 45     # guests gone this long -> table is free
    order_visit: float = 8        # waiter at the table this long -> order taken
    serve_visit: float = 3        # later visit this long -> food delivered
    serve_gap: float = 90         # ...but not sooner than this after the order
    order_late: float = 300       # alert when nobody took the order
    food_late: float = 1500       # alert when food has not arrived (0 = off)


@dataclass
class Observation:
    """What all cameras together currently see at one table."""

    guests: int = 0
    staff: bool = False
    tableware: int = 0


class Table:
    MAX_STEP = 2.0   # a longer gap means we were blind, so it must not count
    BLINK = 5.0      # detections may drop out for this long

    def __init__(self, table_id: int):
        self.id = table_id
        self.phase = EMPTY
        self._ts = None
        self._reset()

    def _reset(self):
        self.phase = EMPTY
        self.seated_at = self.order_at = self.served_at = None
        self.order_source = None
        self.guests = self.guests_max = 0
        self.last_seen = None
        self.late_level = 0
        self.food_alerted = False
        self._counts = deque()
        self._candidate = None
        self._absent = 0.0
        self._visit = 0.0
        self._visit_gap = 0.0
        self._visit_used = False
        self._ware_base = 0
        self._ware_time = 0.0

    def restore(self, row: dict, now: float):
        self.seated_at, self.order_at = row["seated_at"], row["order_at"]
        self.served_at, self.order_source = row["served_at"], row["order_source"]
        self.guests_max, self.last_seen = row["guests_max"], row["last_seen"] or now
        self.phase = EATING if self.served_at else ORDERED if self.order_at else WAITING

    def update(self, ts: float, seen: Observation, rules: Rules) -> list[dict]:
        step = 0.0 if self._ts is None else min(max(ts - self._ts, 0), self.MAX_STEP)
        self._ts = ts
        if self.phase == EMPTY:
            return self._update_empty(ts, seen, rules, step)

        events = []
        if seen.guests:
            self.last_seen, self._absent = ts, 0.0
            self._count(ts, seen.guests)
        else:
            self._absent += step
            if self._absent >= rules.empty_confirm:
                return [self.close()]

        self._track_visit(seen.staff, step)
        if self.phase == WAITING:
            self._ware_base = max(self._ware_base, seen.tableware)
            if self._visit >= rules.order_visit and not self._visit_used:
                events.append(self.mark_ordered(ts, "camera"))
        elif self.phase == ORDERED:
            self._ware_time = (
                self._ware_time + step if seen.tableware >= self._ware_base + 2 else 0.0
            )
            waited = ts - self.order_at
            visited = self._visit >= rules.serve_visit and not self._visit_used
            if waited >= rules.serve_gap and visited or self._ware_time >= 10:
                events.append(self.mark_served(ts))
        return events + self._lateness(ts, rules)

    def _update_empty(self, ts, seen, rules, step):
        if not seen.guests:
            self._absent += step
            if self._absent > self.BLINK:
                self._candidate = None
            return []
        self._absent = 0.0
        if self._candidate is None:
            self._candidate = ts
        self.last_seen = ts
        self._count(ts, seen.guests)
        if ts - self._candidate < rules.seat_confirm:
            return []
        self.phase, self.seated_at = WAITING, self._candidate
        self.guests_max = max(self.guests_max, self.guests)
        self._ware_base = seen.tableware
        self._visit, self._visit_used = 0.0, False
        return [{"type": "seated", "table": self.id, "at": self.seated_at}]

    def _count(self, ts: float, guests: int):
        """Median over a few seconds, so someone brushing past is not counted as a guest."""
        self._counts.append((ts, guests))
        while ts - self._counts[0][0] > 6:
            self._counts.popleft()
        self.guests = median_low(n for _, n in self._counts)
        if ts - self._counts[0][0] >= 4:
            self.guests_max = max(self.guests_max, self.guests)

    def _track_visit(self, staff: bool, step: float):
        if staff:
            self._visit += step
            self._visit_gap = 0.0
        else:
            self._visit_gap += step
            if self._visit_gap > self.BLINK:
                self._visit, self._visit_used = 0.0, False

    def _lateness(self, ts, rules):
        if self.phase == WAITING and rules.order_late:
            waited = ts - self.seated_at
            level = min(int(waited // rules.order_late), 2)   # once, then once more at 2x
            if level > self.late_level:
                self.late_level = level
                return [{"type": "order_late", "table": self.id, "waited": waited, "level": level}]
        if self.phase == ORDERED and rules.food_late and not self.food_alerted:
            waited = ts - self.order_at
            if waited >= rules.food_late:
                self.food_alerted = True
                return [{"type": "food_late", "table": self.id, "waited": waited, "level": 1}]
        return []

    # Used by the state machine and by the staff's manual buttons alike.
    def mark_ordered(self, ts, source="manual"):
        self.phase, self.order_at, self.order_source = ORDERED, ts, source
        self._visit_used, self._ware_time = True, 0.0
        return {"type": "ordered", "table": self.id, "at": ts}

    def mark_served(self, ts):
        self.phase, self.served_at = EATING, ts
        self._visit_used = True
        return {"type": "served", "table": self.id, "at": ts}

    def undo_order(self):
        self.phase = WAITING
        self.order_at = self.served_at = self.order_source = None
        self._visit_used, self.food_alerted = True, False
        return {"type": "reopened", "table": self.id}

    def close(self):
        event = {"type": "left", "table": self.id, "at": self.last_seen, "guests_max": self.guests_max}
        self._reset()
        return event
