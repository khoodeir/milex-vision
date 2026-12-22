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
from . import look
from .detector import PERSON, TABLE, TABLEWARE, Detector
from .dishes import Dishes
from .fusion import merge_people, merge_tables
from .notify import Notifier
from .sources import Source, mask
from .staff import signature, similarity, swatch
from .store import Store
from .tables import EATING, EMPTY, ORDERED, WAITING, Observation, Rules, Table
from .tracker import Tracker, iou_matrix

log = logging.getLogger("milex")

FRESH = 8.0           # older camera results are ignored
MIN_PERIOD = 0.2      # at most 5 analysed frames per second per camera
ACT_FRESH = 4.5       # what the waiter was doing this long ago still counts
SAME_PERSON = 0.78    # likeness between two looks at one person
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
        self.loops = 0
        self.ts = 0.0
        self.shown = None                      # (frame, tracks) last analysed
        self.tables: dict[int, Observation] = {}
        self.dishes: dict[int, Dishes] = {}
        self.past: deque = deque(maxlen=4)     # a picture every 2 s, to look back before a visit
        self.before: dict[int, np.ndarray | None] = {}      # table -> that picture, as JPEG
        self.loose: list = []                  # people not sitting at a table
        self.ms = 0.0
        self.fps = 0.0
        self.hits: list[dict] = []             # recurring dining-table boxes
        self.plates: list[dict] = []           # dishes both models agree on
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
        self.look: look.Look | None = None
        self.visits: dict[int, tuple[float, float]] = {}   # table -> first and last sight of a waiter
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
            seq, ts, frame = cam.source.latest()
            if frame is None or seq == cam.seq or ts - cam.ts < MIN_PERIOD:
                continue
            if cam.source.loops != cam.loops:
                cam.loops = cam.source.loops
                self._start_over(cam)
            t0 = time.perf_counter()
            if not self._load_model():
                continue
            ready = self.detector(frame)
            cam.ms = 0.8 * cam.ms + 200 * (time.perf_counter() - t0) if cam.ms else \
                1000 * (time.perf_counter() - t0)
            with self.lock:
                self.ingest(cam, seq, ts, frame, *ready)
            self.look_closer(cam, frame)
            return True
        return False

    def look_closer(self, cam, frame):
        """One closer look per picture. A new dish does not take the turn of the people."""
        for _ in range(2 if self.look else 0):
            with self.lock:
                job = self.closer_look(cam, frame)
            if not job:
                return
            crop, apply, dish = job
            emb = self.look(crop)         # the slow part runs without holding the lock
            with self.lock:
                apply(emb)
            if not dish:
                return

    def _start_over(self, cam):
        """A recording began again: its guests are not the same visit any more."""
        with self.lock:
            cam.tracker, cam.dishes, cam.before = Tracker(), {}, {}
            cam.past.clear()
            for tid in cam.zones:
                self.visits.pop(tid, None)
                if self.tables[tid].phase != EMPTY:
                    self._handle(self.tables[tid].close())

    def _load_model(self) -> bool:
        name = self.settings["model"]
        if self.detector and self.detector.name == name and self.look:
            return True
        if time.time() < self._model_retry:
            return self.detector is not None
        try:
            if not self.detector or self.detector.name != name:
                self.detector = Detector(name, self.models)
            self.look = self.look or look.Look(self.models)
            self.model_error = ""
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

            if t.at != t.table:
                t.at, t.since = t.table, ts
        observed = {tid: Observation() for tid in zones}
        if not cam.past or ts - cam.past[-1][0] >= 2:
            cam.past.append((ts, cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 92])[1]))
        for t in tracks:
            if t.table is None:
                continue
            if t.staff:
                observed[t.table].staff = True
            elif not self.look or t.looks >= 2 or ts - t.first_ts > 8:    # do not count a stranger yet
                observed[t.table].guests += 1
        for t in tracks:
            if t.staff and t.table is not None:
                first, last = self.visits.get(t.table, (0, 0))
                fresh = ts - last >= 15
                self.visits[t.table] = (max(t.since, ts - 10) if fresh else first, ts)
                if fresh:                      # every camera on this table remembers how it looked
                    for c in self.cameras.values():
                        if t.table in c.zones:
                            c.before[t.table] = c.past[0][1] if c.past else None
                recent = [m for at, m in t.acts if ts - at < ACT_FRESH]
                if len(recent) >= 2 and np.mean(recent) >= look.WRITING:
                    observed[t.table].writing = True
        ware = boxes[np.isin(cls, list(TABLEWARE)) & (conf >= 0.3)]
        for tid, poly in zones.items():
            shape = poly.astype(np.float32).reshape(-1, 1, 2)
            here = [b for b in ware if cv2.pointPolygonTest(
                shape, (float((b[0] + b[2]) / 2), float((b[1] + b[3]) / 2)), False) >= 0]
            dishes = cam.dishes.setdefault(tid, Dishes())
            dishes.update(ts, here, self.visits.get(tid))
            food, drink = dishes.arrived("food"), dishes.arrived("drink")
            observed[tid].food = food and food.first
            observed[tid].drink = drink and drink.first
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
            {"id": t.id, "box": (t.box / np.tile(size, 2)).round(4).tolist(), "staff": t.staff, "table": t.table,
             "known": t.looks >= 2 or not self.look,
            "writing": bool(t.staff and t.table is not None and observed[t.table].writing)}
            for t in tracks
        ])
        cam.plates = [{"box": (d.box / np.tile(size, 2)).round(4).tolist(), "kind": d.kind}
                      for ds in cam.dishes.values() for d in ds.items if d.kind and ts - d.last < 2]
        self._collect_tables(cam, boxes[cls == TABLE] / np.tile(size, 2))
        cam.sizes.extend(t.height / size[1] for t in tracks)
        if ts - cam.checked > 5:
            cam.checked = ts
            cam.hints = self._quality(cam, frame)

    def _best_zone(self, cam, t, zones, size):
        # A waiter stands beside the table, so staff get a slightly larger zone.
        likely_staff = t.roamer or t.uniform > 0.6 or t.looks >= 2 and t.odds > 0.3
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

    def closer_look(self, cam, frame):
        """Pick the one person or dish worth a closer look now: (picture, what to do with the answer, is it a dish)."""
        ts, tracks = cam.ts, [t for t in cam.tracker.tracks if t.ts == cam.ts and (t.confirmed or t.score > 0.6)]
        for tid, dishes in cam.dishes.items():
            dish = dishes.unsure(ts)
            if dish and dish.kind:
                jpg = cam.before.get(tid)
                crop = None if jpg is None else look.dish_crop(cv2.imdecode(jpg, cv2.IMREAD_COLOR), dish.box)
                if crop is not None:
                    return crop, lambda emb: dish.compare(look.dish_kind(emb)), True
                dish.compare(dish.kind)    # nothing to compare with: do not claim it was served
            elif dish and (crop := look.dish_crop(frame, dish.box)) is not None:
                return crop, lambda emb: dish.vote(look.dish_kind(emb), ts), True

        def urgency(t):
            if not t.looks or not t.looked:
                return 100.0
            settled = t.looks >= 4 and abs(t.odds) > 1.2
            every = 15.0 if settled else 0.6
            if t.staff and t.table in self.tables:        # is the order being written right now?
                every = 0.4 if self.tables[t.table].phase == WAITING else 1.5
            return (ts - t.looked) / every

        examples = self.settings["staff_colors"]
        for t in sorted(tracks, key=urgency, reverse=True):
            if urgency(t) < 1:
                break
            if self._hidden(t, tracks):
                continue
            crop = look.person_crop(frame, t.box)
            if crop is None:
                continue

            def apply(emb, t=t):
                if t.seen is not None and float(t.seen @ emb) < SAME_PERSON:
                    t.looks, t.odds, t.staff = 0, 0.0, False     # the tracker slid onto somebody else
                    t.guest_time, t.stand_time = {}, {}
                    t.acts.clear()
                t.seen = emb
                writing = look.writing_margin(emb)
                odds = look.staff_odds(emb) + look.taught_odds(emb, examples) + (writing >= look.WRITING)
                t.looks += 1
                t.looked = ts
                # Recent looks count more: people are often half hidden while they walk up.
                t.odds += (float(np.clip(odds, -4, 4)) - t.odds) / min(t.looks, 4)
                t.acts.append((ts, writing))
            return crop, apply, False
        return None

    @staticmethod
    def _hidden(t, tracks) -> bool:
        """Somebody in front covers this person, so a closer look would describe the wrong one."""
        area = (t.box[2] - t.box[0]) * (t.box[3] - t.box[1])
        for o in tracks:
            if o is not t and o.box[3] > t.box[3]:
                wh = np.minimum(t.box[2:], o.box[2:]) - np.maximum(t.box[:2], o.box[:2])
                if min(wh) > 0 and wh[0] * wh[1] > 0.5 * area:
                    return True
        return False

    def _update_uniform(self, t, frame):
        colors = [c for c in self.settings["staff_colors"] if not c.get("guest")]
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
        tid = t.table
        table = self.tables.get(tid)
        upright = bool(
            table and table.phase != EMPTY and ts - table.seated_at > 5
            and t.guest_time.get(tid, 0) < 10
            and heights.get(tid, 0) > 0 and t.height >= 1.2 * heights[tid]
            and t.height >= 1.9 * (t.box[2] - t.box[0])
        )
        taught = any(not c.get("guest") for c in self.settings["staff_colors"])
        if self.look:
            # The picture decides; standing over seated guests and the uniform colour only support it.
            odds = t.odds + 0.7 * upright + (1.5 * (2 * t.uniform - 1) if taught and t.uniform_n >= 3 else 0)
            return t.looks >= 2 and odds > (0 if t.staff else 0.4)
        if taught:
            return t.uniform_n >= 3 and t.uniform > 0.6
        if not self.settings["staff_behaviour"]:
            return False
        if t.roamer:
            return True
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
        self.store.forget_photos(self._saved)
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
            self._question_over(sid)
            self.store.run("UPDATE sessions SET order_at=?, order_source=? WHERE id=?",
                           event["at"], self.tables[tid].order_source, sid)
            self._settle(tid, "order_late", now)
        elif kind == "served":
            self._question_over(sid)
            self.store.run("UPDATE sessions SET served_at=? WHERE id=?", event["at"], sid)
            self._settle(tid, "food_late", now)
        elif kind == "reopened":
            self.store.run(
                "UPDATE sessions SET order_at=NULL, order_source=NULL, served_at=NULL WHERE id=?", sid)
        elif kind == "unserved":
            self.store.run("UPDATE sessions SET served_at=NULL WHERE id=?", sid)
        elif kind == "left":
            self._question_over(sid)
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

        if kind in ("seated", "ordered", "served", "drinks", "left", "ask_order", "ask_food"):
            self.store.run(
                "INSERT INTO moments(ts,type,how,table_id,table_name,session_id,photo) VALUES(?,?,?,?,?,?,?)",
                event["at"] or now, kind, event.get("how"), tid, name, self.sessions.get(tid, sid), self._photo(tid, kind))

    def _question_over(self, sid):
        """An open question is pointless once we know the answer."""
        self.store.run("DELETE FROM moments WHERE session_id=? AND type LIKE 'ask%' AND verdict IS NULL", sid)

    def _photo(self, tid: int, kind: str) -> bytes | None:
        """The table at this very moment, with the waiter or the new dish outlined."""
        if not self.settings["photo_days"]:
            return None
        views = [c for c in self.cameras.values() if tid in c.zones and c.shown and tid in c.tables]
        if not views:
            return None
        cam = max(views, key=lambda c: (c.tables[tid].writing, c.tables[tid].food or 0, c.tables[tid].staff,
                                        c.tables[tid].guests, c.ts))
        frame, tracks = cam.shown
        h, w = frame.shape[:2]
        size = np.array([w, h, w, h])
        frame = self._blurred(frame, tracks) if self.settings["blur_heads"] else frame.copy()
        marks = [np.array(t["box"]) * size for t in tracks if t["table"] == tid and t["staff"]] \
            if kind in ("ordered", "ask_order", "ask_food") else []
        if kind in ("served", "drinks"):
            dish = cam.dishes[tid].arrived("food" if kind == "served" else "drink")
            marks = [dish.box] if dish else []
        for x1, y1, x2, y2 in np.array(marks, int).reshape(-1, 4).tolist():
            cv2.rectangle(frame, (x1, y1), (x2, y2), (42, 217, 181), max(2, w // 400), cv2.LINE_AA)
        zone = cam.zones[tid] * [w, h]
        people = [np.array(t["box"]) * size for t in tracks if t["table"] == tid]
        corners = np.concatenate([zone] + [b.reshape(2, 2) for b in people + list(marks)])
        pad = 0.03 * w
        x1, y1 = np.maximum(corners.min(0) - pad, 0).astype(int)
        x2, y2 = np.minimum(corners.max(0) + pad, [w, h]).astype(int)
        crop = frame[y1:y2, x1:x2]
        if crop.shape[1] > 720:
            crop = cv2.resize(crop, (720, int(crop.shape[0] * 720 / crop.shape[1])), interpolation=cv2.INTER_AREA)
        ok, data = cv2.imencode(".jpg", crop, [cv2.IMWRITE_JPEG_QUALITY, 80])
        return data.tobytes() if ok else None

    def answer(self, moment_id: int, right: bool) -> bool:
        """A person confirms or rejects what we saw. A rejected reading is undone."""
        with self.lock:
            m = next(iter(self.store.all("SELECT * FROM moments WHERE id=?", moment_id)), None)
            if not m:
                return False
            self.store.run("UPDATE moments SET verdict=? WHERE id=?", int(right), moment_id)
            t = self.tables.get(m["table_id"])
            if not t or self.sessions.get(m["table_id"]) != m["session_id"]:
                return True          # an older visit: only the verdict matters
            event = None
            if m["type"] == "ask_order" and right and t.phase == WAITING:
                event = t.mark_ordered(m["ts"])
            elif m["type"] == "ask_food" and right and t.phase == ORDERED:
                event = t.mark_served(m["ts"])
            elif m["type"] == "ordered" and not right and t.phase in (ORDERED, EATING):
                event = t.undo_order()
            elif m["type"] == "served" and not right and t.phase == EATING:
                event = t.undo_served()
            if event:
                if not m["type"].startswith("ask"):
                    self.store.run("UPDATE sessions SET corrected=1 WHERE id=?", m["session_id"])
                self._handle({**event, "how": "answer"}, time.time())
            return True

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
                # People sit behind a table that is seen from the side.
                x1, x2, y1, y2 = x1 - w * 0.2, x2 + w * 0.2, y1 - max(t * 0.3, w * 0.2), y2 + t * 0.3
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
        if sig is None:
            return None
        crop = look.person_crop(frame, px)
        seen = self.look(crop).round(4).tolist() if self.look and crop is not None else None
        return {"hist": sig.round(5).tolist(), "color": swatch(frame, px), "look": seen}

    # -- output -----------------------------------------------------------
    @staticmethod
    def _blurred(frame, tracks):
        frame = frame.copy()
        h, w = frame.shape[:2]
        for t in tracks:
            x1, y1, x2, y2 = (np.array(t["box"]) * [w, h, w, h]).astype(int)
            roi = frame[max(y1, 0):y1 + max((y2 - y1) // 4, 4), max(x1, 0):x2]
            if roi.size:
                small = cv2.resize(roi, (4, 3), interpolation=cv2.INTER_AREA)
                roi[:] = cv2.resize(small, (roi.shape[1], roi.shape[0]))
        return frame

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
            frame = self._blurred(frame, tracks)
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
                    "dishes": c.plates if now - c.ts < FRESH else [],
                } for cid, c in self.cameras.items()],
                "alerts": self.store.all(
                    "SELECT * FROM alerts WHERE ack_at IS NULL ORDER BY ts DESC LIMIT 50"),
                "moments": self.store.moments(30),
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
