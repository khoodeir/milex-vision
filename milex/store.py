"""SQLite persistence. One file, no server."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cameras(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, area TEXT NOT NULL, kind TEXT NOT NULL,
  url TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, calibration TEXT);
CREATE TABLE IF NOT EXISTS tables(
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, seats INTEGER NOT NULL DEFAULT 4);
CREATE TABLE IF NOT EXISTS zones(
  camera_id INTEGER NOT NULL REFERENCES cameras(id) ON DELETE CASCADE,
  table_id INTEGER NOT NULL REFERENCES tables(id) ON DELETE CASCADE,
  polygon TEXT NOT NULL, PRIMARY KEY(camera_id, table_id));
CREATE TABLE IF NOT EXISTS sessions(
  id INTEGER PRIMARY KEY, table_id INTEGER NOT NULL, table_name TEXT NOT NULL,
  seated_at REAL NOT NULL, order_at REAL, order_source TEXT, served_at REAL,
  left_at REAL, last_seen REAL, guests_max INTEGER NOT NULL DEFAULT 0,
  late INTEGER NOT NULL DEFAULT 0, corrected INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS sessions_time ON sessions(seated_at);
CREATE TABLE IF NOT EXISTS alerts(
  id INTEGER PRIMARY KEY, ts REAL NOT NULL, type TEXT NOT NULL, table_id INTEGER,
  text TEXT NOT NULL, level INTEGER NOT NULL DEFAULT 1, ack_at REAL);
CREATE TABLE IF NOT EXISTS moments(
  id INTEGER PRIMARY KEY, ts REAL NOT NULL, type TEXT NOT NULL, how TEXT, table_id INTEGER,
  table_name TEXT NOT NULL, session_id INTEGER, verdict INTEGER, photo BLOB);
CREATE INDEX IF NOT EXISTS moments_time ON moments(ts);
"""

DEFAULTS = {
    "model": "yolox_m",
    "seat_confirm": 10, "empty_confirm": 45,
    "order_visit": 8, "serve_visit": 3, "serve_gap": 90,
    "order_late": 300, "food_late": 1500,
    "staff_colors": [], "staff_threshold": 0.8, "staff_behaviour": True,
    "trust_visits": False, "photo_days": 14, "blur_heads": False, "floor_size": [12, 8],
    "telegram_token": "", "telegram_chat": "", "webhook_url": "",
}


class Store:
    def __init__(self, path: Path | str):
        if path != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys=ON")
        self.db.executescript(SCHEMA)

    def run(self, sql, *args) -> int:
        with self.lock:
            return self.db.execute(sql, args).lastrowid

    def all(self, sql, *args) -> list[dict]:
        with self.lock:
            return [dict(r) for r in self.db.execute(sql, args)]

    # settings
    def settings(self) -> dict:
        saved = {r["key"]: json.loads(r["value"]) for r in self.all("SELECT * FROM settings")}
        return {**DEFAULTS, **{k: v for k, v in saved.items() if k in DEFAULTS}}

    def save_settings(self, values: dict):
        for k, v in values.items():
            if k in DEFAULTS:
                self.run("INSERT OR REPLACE INTO settings VALUES(?,?)", k, json.dumps(v))

    # cameras
    def cameras(self) -> list[dict]:
        rows = self.all("SELECT * FROM cameras ORDER BY id")
        for r in rows:
            r["calibration"] = json.loads(r["calibration"]) if r["calibration"] else None
        return rows

    def add_camera(self, name, area, kind, url) -> int:
        return self.run(
            "INSERT INTO cameras(name,area,kind,url) VALUES(?,?,?,?)", name, area, kind, url)

    # tables and zones
    def tables(self) -> list[dict]:
        return self.all("SELECT * FROM tables ORDER BY id")

    def zones(self) -> list[dict]:
        rows = self.all("SELECT * FROM zones")
        for r in rows:
            r["polygon"] = json.loads(r["polygon"])
        return rows

    def add_table(self, name=None, seats=4) -> int:
        with self.lock:
            if not name:
                used = {t["name"] for t in self.tables()}
                name = next(str(i) for i in range(1, 10_000) if str(i) not in used)
            return self.run("INSERT INTO tables(name,seats) VALUES(?,?)", name, seats)

    def set_zone(self, camera_id, table_id, polygon):
        self.run("INSERT OR REPLACE INTO zones VALUES(?,?,?)",
                 camera_id, table_id, json.dumps(polygon))

    def delete_zone(self, camera_id, table_id):
        """Drop one camera's view of a table; the table goes with its last view."""
        with self.lock:
            self.run("DELETE FROM zones WHERE camera_id=? AND table_id=?", camera_id, table_id)
            self.drop_orphan_tables()

    def drop_orphan_tables(self):
        self.run("DELETE FROM tables WHERE id NOT IN (SELECT table_id FROM zones)")

    # sessions
    def open_sessions(self) -> list[dict]:
        return self.all("SELECT * FROM sessions WHERE left_at IS NULL")

    # moments: what was seen, with the picture that proves it
    def moments(self, limit=40, start=0.0) -> list[dict]:
        return self.all(
            "SELECT id, ts, type, how, table_id, table_name, session_id, verdict, photo IS NOT NULL AS photo"
            " FROM moments WHERE ts>=? ORDER BY ts DESC, id DESC LIMIT ?", start, limit)

    def forget_photos(self, now: float):
        days = self.settings()["photo_days"]
        self.run("UPDATE moments SET photo=NULL WHERE photo IS NOT NULL AND ts<?", now - days * 86400)

    def reviewed(self, start: float, end: float) -> dict:
        """How often the program was right, according to the people who checked it."""
        rows = self.all("SELECT verdict FROM moments WHERE ts>=? AND ts<? AND verdict IS NOT NULL"
                        " AND type NOT LIKE 'ask%'", start, end)
        return {"checked": len(rows), "right": sum(r["verdict"] for r in rows)}

    # reports
    def report(self, start: float, end: float) -> dict:
        rows = self.all(
            "SELECT * FROM sessions WHERE seated_at>=? AND seated_at<? ORDER BY seated_at",
            start, end)

        def mean(values):
            values = [v for v in values if v is not None]
            return sum(values) / len(values) if values else None

        waits = lambda rs: mean([r["order_at"] - r["seated_at"] for r in rs
                                 if r["order_at"] and r["order_source"] != "food"])
        stays = lambda rs: mean([r["left_at"] - r["seated_at"] for r in rs if r["left_at"]])
        hours = [0] * 24
        by_table: dict[int, list] = {}
        for r in rows:
            hours[time.localtime(r["seated_at"]).tm_hour] += 1
            by_table.setdefault(r["table_id"], []).append(r)
        return {
            "sessions": len(rows),
            "guests": sum(r["guests_max"] for r in rows),
            "late": sum(r["late"] for r in rows),
            "untouched": sum(not r["corrected"] for r in rows) / len(rows) if rows else None,
            **self.reviewed(start, end),
            "avg_wait": waits(rows),
            "avg_stay": stays(rows),
            "hours": hours,
            "tables": [
                {"name": rs[-1]["table_name"], "sessions": len(rs), "avg_wait": waits(rs),
                 "avg_stay": stays(rs), "late": sum(r["late"] for r in rs)}
                for rs in by_table.values()
            ],
        }
