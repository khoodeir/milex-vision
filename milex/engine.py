"""Ties everything together: cameras -> detections -> tables -> events -> alerts."""

from __future__ import annotations

import logging
import threading
import time
from collections import deque
from pathlib import Path
from statistics import median_low

import cv2
import numpy as np

from . import geometry as geo
from .detector import PERSON, TABLE, TABLEWARE, Detector
from .fusion import merge_people, merge_tables
from .notify import Notifier
from .sources import Source, mask
from .staff import signature, similarity, swatch
from .store import Store
from .tables import EMPTY, ORDERED, WAITING, Observation, Rules, Table
from .tracker import Tracker, iou_matrix

log = logging.getLogger("milex")

FRESH = 8.0           # older camera results are ignored
MIN_PERIOD = 0.2      # at most 5 analysed frames per second per camera
SETTLED = 180.0       # nobody serves one table for this long: it is a guest
STAFF_REACH_M = 2.2   # a waiter further than this is not serving the table
SEATED_M = 1.6         # people this close to a busy table are its guests
SAME_TABLE_M = 1.2    # floor distance under which two zones are the same table


def minutes(seconds: float) -> str:
    n = int(seconds // 60)
    if n < 1:
        return f"{int(seconds)} ثانية"
    return "دقيقة" if n == 1 else "دقيقتين" if n == 2 else f"{n} دقايق" if n <= 10 else f"{n} دقيقة"


class CameraRuntime:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.source = Source(cfg["kind"], cfg["url"])
        self.tracker = Tracker()
        self.zones: dict[int, np.ndarray] = {}
        self.matrix = None
        self.seq = 0
        self.ts = 0.0
        self.shown = None                      # (frame, tracks) last analysed
        self.tables: dict[int, Observation] = {}
        self.loose: list = []                  # people not sitting at a table
        self.ms = 0.0
        self.fps = 0.0
        self.hits: list[dict] = []             # recurring dining-table boxes
        self.frames = 0
        self.hints: list[str] = []             # what hurts accuracy on this camera
        self.checked = 0.0
        self.sizes: deque = deque(maxlen=200)  # person heights relative to the frame


class Engine:
    def __init__(self, store: Store, models: Path):
        self.store, self.models = store, models
        self.lock = threading.RLock()
        self.settings = store.settings()
        self.notifier = Notifier(lambda: self.settings)
        self.cameras: dict[int, CameraRuntime] = {}
        self.tables: dict[int, Table] = {}
        self.names: dict[int, dict] = {}
        self.sessions: dict[int, int] = {}
        self.blind: set[int] = set()
        self.detector: Detector | None = None
        self.model_error = ""
        self._model_retry = 0.0
        self._saved = 0.0
        self._people = ([], 0, 0)
        self._recent: deque = deque(maxlen=11)
        self._stop = threading.Event()
        self.reload()
        self._restore()

    # -- configuration ----------------------------------------------------
    def reload(self):
        with self.lock:
            self.settings = self.store.settings()
            wanted = {c["id"]: c for c in self.store.cameras() if c["enabled"]}
            for cid in list(self.cameras):
                old = self.cameras[cid].cfg
                new = wanted.get(cid)
                if not new or (new["kind"], new["url"]) != (old["kind"], old["url"]):
                    self.cameras.pop(cid).source.stop()
            for cid, cfg in wanted.items():
                if cid not in self.cameras:
                    self.cameras[cid] = CameraRuntime(cfg)
                cam = self.cameras[cid]
                cam.cfg, cam.matrix = cfg, geo.floor_matrix(cfg["calibration"])
                cam.zones = {}
            for z in self.store.zones():
                if z["camera_id"] in self.cameras:
                    self.cameras[z["camera_id"]].zones[z["table_id"]] = np.array(z["polygon"])
            self.names = {t["id"]: t for t in self.store.tables()}
            for tid in list(self.tables):
                if tid not in self.names:
                    if self.tables[tid].phase != EMPTY:
                        self._handle(self.tables[tid].close())
                    del self.tables[tid]
            for tid in self.names:
                self.tables.setdefault(tid, Table(tid))

    def _restore(self):
        now = time.time()
        for row in self.store.open_sessions():
            tid = row["table_id"]
            recent = now - (row["last_seen"] or row["seated_at"]) < 600
            if tid in self.tables and recent and self.tables[tid].phase == EMPTY:
                self.tables[tid].restore(row, now)
                self.sessions[tid] = row["id"]
            else:
                self.store.run("UPDATE sessions SET left_at=COALESCE(last_seen,seated_at) WHERE id=?",
                               row["id"])

    def start(self):
        threading.Thread(target=self._loop, daemon=True, name="engine").start()

    def stop(self):
        self._stop.set()
        with self.lock:
            for cam in self.cameras.values():
                cam.source.stop()
            self._save_progress()

    # -- main loop --------------------------------------------------------
    def _loop(self):
        ticked = 0.0
        while not self._stop.is_set():
            try:
                worked = self._analyse_next()
                now = time.time()
                if now - ticked >= 0.5:
                    ticked = now
                    self.tick(now)
                if not worked:
                    self._stop.wait(0.02)
            except Exception:
                log.exception("engine step failed")
                self._stop.wait(1)

    def _analyse_next(self) -> bool:
        with self.lock:
            due = sorted(self.cameras.values(), key=lambda c: c.ts)
        for cam in due:
            seq, ts, frame, ready = cam.source.latest()
            if frame is None or seq == cam.seq or ts - cam.ts < MIN_PERIOD:
                continue
            t0 = time.perf_counter()
            if ready is None:
                if not self._load_model():
                    continue
                ready = self.detector(frame)
            cam.ms = 0.8 * cam.ms + 200 * (time.perf_counter() - t0) if cam.ms else \
                1000 * (time.perf_counter() - t0)
            with self.lock:
                self.ingest(cam, seq, ts, frame, *ready)
            return True
        return False

    def _load_model(self) -> bool:
        name = self.settings["model"]
        if self.detector and self.detector.name == name:
            return True
        if time.time() < self._model_retry:
            return self.detector is not None
        try:
            self.detector, self.model_error = Detector(name, self.models), ""
            return True
        except Exception as e:
            log.exception("model load failed")
            self.model_error = f"تحميل موديل الذكاء الاصطناعي فشل ({type(e).__name__}). هنحاول تاني."
            self._model_retry = time.time() + 30
            return self.detector is not None

    # -- one camera frame -------------------------------------------------
    def ingest(self, cam: CameraRuntime, seq, ts, frame, cls, conf, boxes):
        step = min(ts - cam.ts, 2.0) if cam.ts else 0.0
        if cam.ts:
            cam.fps = 0.8 * cam.fps + 0.2 / max(ts - cam.ts, 1e-3)
        cam.seq, cam.ts = seq, ts
        size = np.array([frame.shape[1], frame.shape[0]])
        people = cls == PERSON
        tracks = cam.tracker.update(boxes[people], conf[people], ts)
        zones = {tid: p * size for tid, p in cam.zones.items()}

        for t in tracks:
            self._update_uniform(t, frame)
            t.table = self._best_zone(cam, t, zones, size)
        heights = {
            tid: np.median([t.height for t in tracks if t.table == tid and t.guest_time.get(tid, 0) > 5] or [0])
            for tid in zones
        }
        for t in tracks:
            t.staff = self._is_staff(t, heights, ts)
            # Strolling past is not a visit: a waiter must actually stop at the table.
            slow = t.speed() < (0.25 if t.staff else 0.3)
            if t.table is None or not slow:
                t.table = None
                continue
            book = t.stand_time if t.staff else t.guest_time
            book[t.table] = book.get(t.table, 0) + step

        observed = {tid: Observation() for tid in zones}
        for t in tracks:
            if t.table is None:
                continue
            if t.staff:
                observed[t.table].staff = True
            else:
                observed[t.table].guests += 1
        for box in boxes[np.isin(cls, list(TABLEWARE))]:
            c = (float((box[0] + box[2]) / 2), float((box[1] + box[3]) / 2))
            for tid, poly in zones.items():
                if cv2.pointPolygonTest(poly.astype(np.float32).reshape(-1, 1, 2), c, False) >= 0:
                    observed[tid].tableware += 1
                    break
        cam.tables = observed
        cam.loose = []
        for t in tracks:
            if t.table is not None and not t.staff:
                continue
            spot = None
            if cam.matrix is not None:
                foot = np.array([(t.box[0] + t.box[2]) / 2, t.box[3]]) / size
                spot = geo.to_floor(cam.matrix, foot)
            cam.loose.append((t.staff, spot))
        cam.shown = (frame, [
            {"box": (t.box / np.tile(size, 2)).round(4).tolist(), "staff": t.staff, "table": t.table}
            for t in tracks
        ])
        self._collect_tables(cam, boxes[cls == TABLE] / np.tile(size, 2))
        cam.sizes.extend(t.height / size[1] for t in tracks)
        if ts - cam.checked > 5:
            cam.checked = ts
            cam.hints = self._quality(cam, frame)

    def _best_zone(self, cam, t, zones, size):
        # A waiter stands beside the table, so staff get a slightly larger zone.
        likely_staff = t.roamer or t.uniform > 0.6
        scores = {
            tid: geo.overlap(t.box, geo.scale_polygon(poly, 1.25) if likely_staff else poly)
            for tid, poly in zones.items()
        }
        scores = {tid: s for tid, s in scores.items() if s >= (0.2 if likely_staff else 0.35)}
        if not scores:
            return None
        if likely_staff and cam.matrix is not None:
            # Someone standing far behind a table overlaps it in the picture, and between two
            # tables the picture is ambiguous. Real floor distance settles both cases.
            foot = geo.to_floor(cam.matrix, np.array([(t.box[0] + t.box[2]) / 2, t.box[3]]) / size)
            spots = {tid: geo.to_floor(cam.matrix, geo.ground_anchor(cam.zones[tid])) for tid in scores}
            if foot and all(spots.values()):
                reach = {tid: np.hypot(p[0] - foot[0], p[1] - foot[1]) for tid, p in spots.items()}
                nearest = min(reach, key=reach.get)
                return nearest if reach[nearest] <= STAFF_REACH_M else None
        return max(scores, key=scores.get)

    def _update_uniform(self, t, frame):
        colors = self.settings["staff_colors"]
        if not colors:
            t.uniform, t.uniform_n = 0.0, 0
            return
        sig = signature(frame, t.box)
        if sig is None:
            return
        hit = max(similarity(sig, c["hist"]) for c in colors) >= self.settings["staff_threshold"]
        t.uniform = float(hit) if t.uniform_n == 0 else 0.8 * t.uniform + 0.2 * hit
        t.uniform_n += 1

    def _is_staff(self, t, heights, ts) -> bool:
        if t.table is not None and t.stand_time.get(t.table, 0) + t.guest_time.get(t.table, 0) > SETTLED:
            return False
        if self.settings["staff_colors"]:
            return t.uniform_n >= 3 and t.uniform > 0.6
        if not self.settings["staff_behaviour"]:
            return False
        if t.roamer:
            return True
        tid = t.table
        if tid is None or tid not in self.tables:
            return False
        table = self.tables[tid]
        upright = (
            table.phase != EMPTY and ts - table.seated_at > 15
            and t.guest_time.get(tid, 0) < 10
            and heights.get(tid, 0) > 0 and t.height >= 1.2 * heights[tid]
            and t.height >= 1.9 * (t.box[2] - t.box[0])
        )
        if upright and sum(v >= 3 for v in t.stand_time.values()) >= 3:
            t.roamer = True
        return bool(upright)

    @staticmethod
    def _quality(cam, frame) -> list[str]:
        """Tell the owner what limits accuracy instead of failing silently."""
        grey = cv2.cvtColor(cv2.resize(frame, (640, 360)), cv2.COLOR_BGR2GRAY)
        hints = []
        if grey.mean() < 45:
            hints.append("الصورة ضلمة. زوّد الإضاءة أو شغّل وضع الليل في الكاميرا")
        elif cv2.Laplacian(grey, cv2.CV_64F).var() < 25:
            hints.append("الصورة مش واضحة. نضّف العدسة أو اظبط الفوكس")
        if len(cam.sizes) >= 50 and np.median(cam.sizes) < 0.09:
            hints.append("الناس باينة صغيرة. قرّب الكاميرا أو استخدم جودة أعلى والموديل الأدق")
        if cam.frames > 20 and cam.fps < 0.7:
            hints.append("التحليل بطيء. اختار الموديل السريع أو قلل عدد الكاميرات")
        return hints

    def _collect_tables(self, cam, boxes):
        cam.frames += 1
        if cam.frames > 400:
            cam.frames //= 2
            for h in cam.hits:
                h["n"] /= 2
            cam.hits = [h for h in cam.hits if h["n"] >= 1]
        for box in boxes:
            for h in cam.hits:
                if iou_matrix(h["box"][None], box[None])[0, 0] > 0.5:
                    h["box"] = 0.9 * h["box"] + 0.1 * box
                    h["n"] += 1
                    break
            else:
                cam.hits.append({"box": box.copy(), "n": 1})

    # -- tables -----------------------------------------------------------
    def rules(self) -> Rules:
        return Rules(**{k: self.settings[k] for k in Rules.__dataclass_fields__})

    def tick(self, now: float):
        with self.lock:
            fresh = [c for c in self.cameras.values() if now - c.ts < FRESH]
            merged = merge_tables([c.tables for c in fresh])
            rules = self.rules()
            self.blind = set(self.tables) - set(merged)
            for tid, seen in merged.items():
                if tid in self.tables:    # a blind table keeps its state untouched
                    for event in self.tables[tid].update(now, seen, rules):
                        self._handle(event, now)
            dots, guests, staff = self._count_people(fresh)
            self._recent.append((guests, staff))      # median of ~5 s hides one-frame glitches
            self._people = (dots, median_low(g for g, _ in self._recent),
                            median_low(s for _, s in self._recent))
            if now - self._saved > 15:
                self._save_progress()

    def _save_progress(self):
        self._saved = time.time()
        for tid, sid in self.sessions.items():
            t = self.tables.get(tid)
            if t:
                self.store.run("UPDATE sessions SET last_seen=?, guests_max=? WHERE id=?",
                               t.last_seen, t.guests_max, sid)

    def _handle(self, event: dict, now: float | None = None):
        now = now or time.time()
        tid, kind = event["table"], event["type"]
        name = self.names[tid]["name"] if tid in self.names else "?"
        sid = self.sessions.get(tid)
        if kind == "seated":
            t = self.tables[tid]
            self.sessions[tid] = self.store.run(
                "INSERT INTO sessions(table_id,table_name,seated_at,last_seen,guests_max) VALUES(?,?,?,?,?)",
                tid, name, event["at"], now, t.guests_max)
        elif kind == "ordered":
            self.store.run("UPDATE sessions SET order_at=?, order_source=? WHERE id=?",
                           event["at"], self.tables[tid].order_source, sid)
            self._settle(tid, "order_late", now)
        elif kind == "served":
            self.store.run("UPDATE sessions SET served_at=? WHERE id=?", event["at"], sid)
            self._settle(tid, "food_late", now)
        elif kind == "reopened":
            self.store.run(
                "UPDATE sessions SET order_at=NULL, order_source=NULL, served_at=NULL WHERE id=?", sid)
        elif kind == "left":
            self.store.run("UPDATE sessions SET left_at=?, last_seen=?, guests_max=? WHERE id=?",
                           event["at"], event["at"], event["guests_max"], sid)
            self.sessions.pop(tid, None)
            self._settle(tid, None, now)
        elif kind in ("order_late", "food_late"):
            waited = minutes(event["waited"])
            text = (f"ترابيزة {name} مستنية حد ياخد طلبها من {waited}" if kind == "order_late"
                    else f"ترابيزة {name} طلبت من {waited} والأكل لسه ماوصلش")
            self.store.run("UPDATE sessions SET late=1 WHERE id=?", sid)
            self._settle(tid, kind, now)      # a repeat replaces the first alert
            aid = self.store.run("INSERT INTO alerts(ts,type,table_id,text,level) VALUES(?,?,?,?,?)",
                                 now, kind, tid, text, event["level"])
            self.notifier.push({"id": aid, "type": kind, "table": name, "text": text,
                                "level": event["level"], "waited_seconds": int(event["waited"]), "ts": now})

    def _settle(self, tid, kind, now):
        """Close alerts whose cause has gone away."""
        self.store.run("UPDATE alerts SET ack_at=? WHERE ack_at IS NULL AND table_id=? AND (? IS NULL OR type=?)",
                       now, tid, kind, kind)

    def act(self, table_id: int, action: str) -> bool:
        with self.lock:
            t, now = self.tables[table_id], time.time()
            if action == "ordered" and t.phase == WAITING:
                event = t.mark_ordered(now)
            elif action == "served" and t.phase == ORDERED:
                event = t.mark_served(now)
            elif action == "undo" and t.phase not in (EMPTY, WAITING):
                event = t.undo_order()
            elif action == "clear" and t.phase != EMPTY:
                event = t.close()
            else:
                return False
            if table_id in self.sessions:
                self.store.run("UPDATE sessions SET corrected=1 WHERE id=?", self.sessions[table_id])
            self._handle(event, now)
            return True

    # -- setup helpers ----------------------------------------------------
    def table_spots(self, skip_camera=None) -> dict[int, tuple[float, float]]:
        """Floor position of every table seen by a calibrated camera."""
        spots: dict[int, list] = {}
        with self.lock:
            for cid, cam in self.cameras.items():
                if cam.matrix is None or cid == skip_camera:
                    continue
                for tid, poly in cam.zones.items():
                    p = geo.to_floor(cam.matrix, geo.ground_anchor(poly))
                    if p:
                        spots.setdefault(tid, []).append(p)
        return {tid: tuple(np.mean(p, axis=0).round(2).tolist()) for tid, p in spots.items()}

    def match_table(self, camera_id: int, polygon) -> int | None:
        """Is this new zone a table that another camera already knows?"""
        with self.lock:
            cam = self.cameras.get(camera_id)
            if cam is None or cam.matrix is None:
                return None
            here = geo.to_floor(cam.matrix, geo.ground_anchor(polygon))
            if here is None:
                return None
            area = cam.cfg["area"]
            near = [
                (float(np.hypot(p[0] - here[0], p[1] - here[1])), tid)
                for tid, p in self.table_spots(camera_id).items()
                if tid not in cam.zones and any(
                    tid in c.zones and c.cfg["area"] == area for c in self.cameras.values())
            ]
        near = [n for n in near if n[0] <= SAME_TABLE_M]
        return min(near)[1] if near else None

    def proposals(self, camera_id: int) -> list[dict]:
        with self.lock:
            cam = self.cameras[camera_id]
            need = max(3, cam.frames * 0.2)
            found = []
            taken = [p for p in cam.zones.values()]
            for h in sorted(cam.hits, key=lambda h: -h["n"]):
                if h["n"] < need:
                    continue
                x1, y1, x2, y2 = h["box"]
                w, t = x2 - x1, y2 - y1
                x1, x2, y1, y2 = x1 - w * 0.2, x2 + w * 0.2, y1 - t * 0.3, y2 + t * 0.3
                poly = np.clip([[x1, y1], [x2, y1], [x2, y2], [x1, y2]], 0, 1).round(4)
                if any(geo.polygon_overlap(poly, p) > 0.5 for p in taken):
                    continue
                taken.append(poly)
                found.append({"polygon": poly.tolist(), "table_id": self.match_table(camera_id, poly)})
            return found

    def sample_staff(self, camera_id: int, x: float, y: float) -> dict | None:
        with self.lock:
            shown = self.cameras[camera_id].shown
        if shown is None:
            return None
        frame, tracks = shown
        inside = [t["box"] for t in tracks
                  if t["box"][0] <= x <= t["box"][2] and t["box"][1] <= y <= t["box"][3]]
        if not inside:
            return None
        box = min(inside, key=lambda b: (b[2] - b[0]) * (b[3] - b[1]))
        px = np.array(box) * np.tile([frame.shape[1], frame.shape[0]], 2)
        sig = signature(frame, px)
        return None if sig is None else {"hist": sig.round(5).tolist(), "color": swatch(frame, px)}

    # -- output -----------------------------------------------------------
    def jpeg(self, camera_id: int, width: int) -> bytes | None:
        with self.lock:
            cam = self.cameras.get(camera_id)
        if cam is None:
            return None
        frame = cam.source.latest()[2]
        if self.settings["blur_heads"]:
            if cam.shown is None:
                return None
            frame, tracks = cam.shown    # blur needs boxes that belong to this very frame
            frame = frame.copy()
            h, w = frame.shape[:2]
            for t in tracks:
                x1, y1, x2, y2 = (np.array(t["box"]) * [w, h, w, h]).astype(int)
                roi = frame[max(y1, 0):y1 + max((y2 - y1) // 4, 4), max(x1, 0):x2]
                if roi.size:
                    small = cv2.resize(roi, (4, 3), interpolation=cv2.INTER_AREA)
                    roi[:] = cv2.resize(small, (roi.shape[1], roi.shape[0]))
        if frame is None:
            return None
        if frame.shape[1] > width:
            frame = cv2.resize(frame, (width, int(frame.shape[0] * width / frame.shape[1])),
                               interpolation=cv2.INTER_AREA)
        ok, data = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 78])
        return data.tobytes() if ok else None

    def state(self) -> dict:
        now = time.time()
        with self.lock:
            spots = self.table_spots()
            views: dict[int, int] = {}
            for cam in self.cameras.values():
                for tid in cam.zones:
                    views[tid] = views.get(tid, 0) + 1
            tables = [{
                "id": tid, "name": info["name"], "seats": info["seats"],
                "phase": t.phase, "guests": t.guests if t.phase != EMPTY else 0,
                "seated_at": t.seated_at, "order_at": t.order_at, "served_at": t.served_at,
                "order_source": t.order_source, "late": t.late_level > 0 and t.phase == WAITING
                or t.food_alerted and t.phase == ORDERED,
                "blind": tid in self.blind, "views": views.get(tid, 0), "spot": spots.get(tid),
            } for tid, info in self.names.items() if (t := self.tables.get(tid))]
            dots, guests, staff = self._people
            busy = sum(t["phase"] != EMPTY for t in tables)
            guests = max(guests, sum(t["guests"] for t in tables))   # never below the cards
            return {
                "now": now,
                "kpi": {"tables": len(tables), "busy": busy, "free": len(tables) - busy,
                        "waiting": sum(t["phase"] == WAITING for t in tables),
                        "guests": guests, "staff": staff},
                "tables": tables,
                "people": dots,
                "cameras": [{
                    "id": cid, "name": c.cfg["name"], "area": c.cfg["area"],
                    "status": c.source.status, "error": c.source.error,
                    "fps": round(c.fps, 1) if now - c.ts < FRESH else 0, "ms": round(c.ms),
                    "hints": c.hints if c.source.status == "live" else [],
                    "tracks": c.shown[1] if c.shown and now - c.ts < FRESH else [],
                } for cid, c in self.cameras.items()],
                "alerts": self.store.all(
                    "SELECT * FROM alerts WHERE ack_at IS NULL ORDER BY ts DESC LIMIT 50"),
                "model": {"name": self.settings["model"], "error": self.model_error,
                          "device": self.detector.provider if self.detector else None},
                "delivery": self.notifier.errors,
            }

    def _count_people(self, cams):
        """Everyone in the restaurant, each counted once.

        Calibrated cameras are merged on the floor plan. Uncalibrated ones in the same area
        may show the same people, so there we trust the single best view instead of adding.
        """
        dots, guests, staff = [], 0, 0
        spots = self.table_spots()
        for area in {c.cfg["area"] for c in cams}:
            here = [c for c in cams if c.cfg["area"] == area]
            known = {tid for c in here for tid in c.zones}
            busy = {tid: t.guests for tid, t in self.tables.items() if tid in known and t.phase != EMPTY}
            taken = [spots[tid] for tid in busy if tid in spots]
            floor = []
            for cam in (c for c in here if c.matrix is not None):
                for is_staff, p in cam.loose:
                    # A camera may see guests of a table it has no zone for: already counted.
                    if p and (is_staff or not any(
                            np.hypot(s[0] - p[0], s[1] - p[1]) < SEATED_M for s in taken)):
                        floor.append({"camera": cam.cfg["id"], "x": p[0], "y": p[1], "staff": is_staff})
            merged = merge_people(floor)
            flat = [c for c in here if c.matrix is None]
            seated = sum(busy.values())
            guests += max([seated + sum(not m["staff"] for m in merged)] + [
                sum(o.guests for o in c.tables.values()) + sum(not s for s, _ in c.loose) for c in flat])
            staff += max([sum(m["staff"] for m in merged)] + [sum(s for s, _ in c.loose) for c in flat])
            dots += [{"x": round(m["x"], 2), "y": round(m["y"], 2), "staff": m["staff"]} for m in merged]
        return dots, guests, staff


def public_camera(c: dict) -> dict:
    return {**c, "url": mask(c["url"]) if c["kind"] == "ip" else c["url"]}
