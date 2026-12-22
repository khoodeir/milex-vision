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
    order_visit: float = 8        # a visit this long without visible writing -> ask
    serve_visit: float = 3        # a later visit this long without visible food -> ask
    serve_gap: float = 90         # ...but not sooner than this after the order
    trust_visits: bool = False    # accept those visits instead of asking
    order_late: float = 300       # alert when nobody took the order
    food_late: float = 1500       # alert when food has not arrived (0 = off)


@dataclass
class Observation:
    """What all cameras together currently see at one table."""

    guests: int = 0
    staff: bool = False
    writing: bool = False          # the waiter is seen writing the order down
    food: float | None = None      # when a new dish of food was put on the table
    drink: float | None = None     # same for drinks


class Table:
    MAX_STEP = 2.0   # a longer gap means we were blind, so it must not count
    BLINK = 5.0      # detections may drop out for this long
    WROTE = 2.5      # seconds of visible writing that prove an order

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
        self._wrote = 0.0
        self._drink_at = None
        self._denied = 0.0     # dishes older than this were rejected by hand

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

        ended = self._track_visit(seen, step)
        if self.phase == WAITING:
            if self._wrote >= self.WROTE and not self._visit_used:
                events.append(self.mark_ordered(ts, "writing"))
            elif self._visit >= rules.order_visit and not self._visit_used and rules.trust_visits:
                events.append(self.mark_ordered(ts, "visit"))
            elif ended >= rules.order_visit:
                events.append({"type": "ask_order", "table": self.id, "at": ts})
        if seen.food and self.phase in (WAITING, ORDERED) and seen.food > max(
                self.order_at or self.seated_at, self._denied):
            if self.phase == WAITING:      # food on the table proves an order we did not see
                events.append(self.mark_ordered(seen.food, "food"))
            events.append(self.mark_served(seen.food, "food"))
        elif self.phase == ORDERED and ts - self.order_at >= rules.serve_gap:
            if self._visit >= rules.serve_visit and not self._visit_used and rules.trust_visits:
                events.append(self.mark_served(ts, "visit"))
            elif ended >= rules.serve_visit:
                events.append({"type": "ask_food", "table": self.id, "at": ts})
        if seen.drink and seen.drink > max(self.seated_at, (self._drink_at or -60) + 60):
            self._drink_at = seen.drink
            events.append({"type": "drinks", "table": self.id, "at": seen.drink, "how": "drink"})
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
        self._visit, self._visit_used, self._wrote = 0.0, False, 0.0
        return [{"type": "seated", "table": self.id, "at": self.seated_at}]

    def _count(self, ts: float, guests: int):
        """Median over a few seconds, so someone brushing past is not counted as a guest."""
        self._counts.append((ts, guests))
        while ts - self._counts[0][0] > 6:
            self._counts.popleft()
        self.guests = median_low(n for _, n in self._counts)
        if ts - self._counts[0][0] >= 4:
            self.guests_max = max(self.guests_max, self.guests)

    def _track_visit(self, seen: Observation, step: float) -> float:
        """Follow the waiter's visit. Returns its length once, when an unexplained one ends."""
        if seen.staff:
            self._visit += step
            self._wrote += step if seen.writing else 0.0
            self._visit_gap = 0.0
            return 0.0
        self._visit_gap += step
        if self._visit_gap <= self.BLINK:
            return 0.0
        ended = 0.0 if self._visit_used else self._visit
        self._visit, self._visit_used, self._wrote = 0.0, False, 0.0
        return ended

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
        self._visit_used = True
        return {"type": "ordered", "table": self.id, "at": ts, "how": source}

    def mark_served(self, ts, source="manual"):
        self.phase, self.served_at = EATING, ts
        self._visit_used = True
        return {"type": "served", "table": self.id, "at": ts, "how": source}

    def undo_served(self):
        self.phase, self.served_at = ORDERED, None
        self._visit_used, self._denied = True, self._ts or 0.0
        return {"type": "unserved", "table": self.id}

    def undo_order(self):
        self.phase = WAITING
        self.order_at = self.served_at = self.order_source = None
        self._visit_used, self.food_alerted, self._denied = True, False, self._ts or 0.0
        return {"type": "reopened", "table": self.id}

    def close(self):
        event = {"type": "left", "table": self.id, "at": self.last_seen, "guests_max": self.guests_max}
        self._reset()
        return event
