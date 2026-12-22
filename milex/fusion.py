"""Merge what several cameras see so nobody and no table is counted twice."""

from __future__ import annotations

from .tables import Observation


def merge_tables(views: list[dict[int, Observation]]) -> dict[int, Observation]:
    """The same table seen by N cameras is ONE table: take the best view, never the sum."""
    merged: dict[int, Observation] = {}
    for view in views:
        for table_id, o in view.items():
            m = merged.setdefault(table_id, Observation())
            m.guests = max(m.guests, o.guests)
            m.staff = m.staff or o.staff
            m.writing = m.writing or o.writing
            m.food = max(m.food or 0, o.food or 0) or None
            m.drink = max(m.drink or 0, o.drink or 0) or None
    return merged


def merge_people(people: list[dict], radius: float = 0.9) -> list[dict]:
    """Greedy cross-camera clustering of people standing on the calibrated floor.

    Two detections merge only when they come from different cameras.
    """
    clusters: list[dict] = []
    for p in people:
        best, best_d = None, radius
        for c in clusters:
            if p["camera"] in c["cameras"]:
                continue
            d = ((p["x"] - c["x"]) ** 2 + (p["y"] - c["y"]) ** 2) ** 0.5
            if d < best_d:
                best, best_d = c, d
        if best is None:
            clusters.append({"x": p["x"], "y": p["y"], "staff": p["staff"], "cameras": {p["camera"]}})
        else:
            n = len(best["cameras"])
            best["x"] = (best["x"] * n + p["x"]) / (n + 1)
            best["y"] = (best["y"] * n + p["y"]) / (n + 1)
            best["staff"] = best["staff"] or p["staff"]
            best["cameras"].add(p["camera"])
    return clusters

