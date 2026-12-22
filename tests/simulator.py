"""A simulated restaurant watched by two overlapping cameras.

Only detections are simulated. Tracking, uniform matching, table logic, camera
fusion and alerts are the very same code that runs on real cameras.
"""

from __future__ import annotations

import json
import time

import cv2
import numpy as np

from milex.detector import PERSON
from milex.staff import signature

W, H = 960, 540
FLOOR = (12.0, 8.0)
TABLES = [(2.2, 2.2), (6.0, 2.0), (9.8, 2.2), (2.2, 5.8), (6.0, 6.0), (9.8, 5.8)]
STARTS = [2, 18, 36, 52, 68, 112]
GUESTS = [2, 3, 4, 2, 4, 2]
ORDER = [28, 28, 28, 28, 92, 28]      # table 5 is neglected on purpose
CYCLE, STAY, SERVE = 210, 170, 45
STAFF_BGR = (110, 60, 20)
SHIRTS = [(70, 70, 200), (80, 170, 90), (60, 190, 220), (190, 190, 195), (150, 90, 180)]
SEATS = [(-0.85, 0), (0.85, 0), (0, -0.85), (0, 0.85)]
EPOCH = time.time()

CAMERAS = {
    "a": {"pos": (0.2, 9.6, 4.4), "look": (4.6, 3.6, 0.4), "tables": [0, 1, 3, 4]},
    "b": {"pos": (11.8, 9.6, 4.4), "look": (7.4, 3.6, 0.4), "tables": [1, 2, 4, 5]},
}


class Camera:
    def __init__(self, key):
        c = CAMERAS[key]
        self.tables = c["tables"]
        self.pos = np.array(c["pos"])
        f = np.array(c["look"]) - self.pos
        f = f / np.linalg.norm(f)
        right = np.cross(f, [0, 0, 1])
        right /= np.linalg.norm(right)
        # The floor plan has y pointing down, so mirror x to match what a real camera shows.
        self.axes = np.stack([-right, np.cross(f, right), f])
        self.focal = 560

    def project(self, x, y, z=0.0):
        v = self.axes @ (np.array([x, y, z]) - self.pos)
        return np.array([W / 2 + self.focal * v[0] / v[2], H / 2 + self.focal * v[1] / v[2]])

    def depth(self, x, y):
        return float(np.linalg.norm(np.array([x, y, 1]) - self.pos))

    def zone(self, table):
        x, y = TABLES[table]
        pts = [self.project(x + dx, y + dy, z)
               for dx in (-1.25, 1.25) for dy in (-1.25, 1.25) for z in (0, 0.7)]
        hull = cv2.convexHull(np.array(pts, np.float32)).reshape(-1, 2)
        return np.clip(hull / [W, H], 0, 1).round(4).tolist()

    def calibration(self):
        floor = [(3, 2), (9, 2), (9, 6), (3, 6)]
        return {"image": [(self.project(*p) / [W, H]).tolist() for p in floor],
                "floor": [list(p) for p in floor]}


def lerp(a, b, k):
    k = min(max(k, 0), 1)
    return a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k


def guests(t):
    """People at time t: dicts with x, y, seated, shirt, staff."""
    out = []
    for i, (tx, ty) in enumerate(TABLES):
        local = (t - STARTS[i]) % CYCLE if t >= STARTS[i] else None
        if local is None or local > STAY + 6:
            continue
        for g in range(GUESTS[i]):
            seat = (tx + SEATS[g][0], ty + SEATS[g][1])
            door = (6.0, 7.7)
            if local < 6:
                x, y = lerp(door, seat, local / 6)
            elif local > STAY:
                x, y = lerp(seat, door, (local - STAY) / 6)
            else:
                x, y = seat
            out.append({"x": x, "y": y, "seated": 6 <= local <= STAY, "staff": False,
                        "shirt": SHIRTS[(i + g) % len(SHIRTS)]})
    return out


def jobs(table):
    first = STARTS[table] + ORDER[table]
    return [(first, 9), (first + SERVE, 6)]


def waiters(t):
    out = []
    for w in (0, 1):
        home = (4.1 + 3.8 * w, 0.4)
        stops = [(-100.0, -99.0, home)]
        for table in range(w, 6, 2):
            tx, ty = TABLES[table]
            for start, length in jobs(table):
                for n in range(int(t // CYCLE) - 1, int(t // CYCLE) + 2):
                    if n >= 0:
                        s = start + n * CYCLE
                        stops.append((s, s + length, (tx + 0.8, ty + 0.8)))
        stops.sort()
        x, y = home
        for (_, e0, p0), (s1, e1, p1) in zip(stops, stops[1:]):
            if s1 <= t <= e1:
                x, y = p1
            elif e0 < t < s1:
                gap = s1 - e0
                if gap > 12:      # go home between jobs
                    x, y = lerp(p0, home, (t - e0) / 4) if t < s1 - 4 else lerp(home, p1, (t - s1 + 4) / 4)
                else:
                    x, y = lerp(p0, p1, (t - e0) / gap)
        out.append({"x": x, "y": y, "seated": False, "staff": True, "shirt": STAFF_BGR})
    return out


def has_food(table, t):
    local = (t - STARTS[table]) % CYCLE if t >= STARTS[table] else 0
    return ORDER[table] + SERVE + 5 < local < STAY


class Demo:
    def __init__(self, key):
        self.cam = Camera(key)
        self.background = self._background()

    def _quad(self, img, x0, y0, x1, y1, z, color):
        pts = np.array([self.cam.project(*p, z) for p in ((x0, y0), (x1, y0), (x1, y1), (x0, y1))])
        cv2.fillPoly(img, [pts.astype(np.int32)], color, cv2.LINE_AA)

    def _background(self):
        img = np.full((H, W, 3), (196, 203, 208), np.uint8)
        self._quad(img, 0, 0, 12, 8, 0, (172, 184, 194))
        for x in range(12):
            for y in range(8):
                if (x + y) % 2:
                    self._quad(img, x, y, x + 1, y + 1, 0, (164, 177, 188))
        return img

    def _person(self, img, p):
        height = 1.25 if p["seated"] else 1.72
        foot, head = self.cam.project(p["x"], p["y"]), self.cam.project(p["x"], p["y"], height)
        h = foot[1] - head[1]
        w = h * (0.52 if p["seated"] else 0.36)
        cx = (foot[0] + head[0]) / 2
        x1, y1, x2, y2 = cx - w / 2, head[1], cx + w / 2, foot[1]
        i = lambda *v: tuple(int(a) for a in v)
        cv2.ellipse(img, i(cx, y2), i(w * 0.5, w * 0.16), 0, 0, 360, (140, 150, 158), -1, cv2.LINE_AA)
        cv2.rectangle(img, i(x1 + w * 0.2, y1 + h * 0.5), i(x2 - w * 0.2, y2), (70, 66, 62), -1)
        cv2.rectangle(img, i(x1 + w * 0.08, y1 + h * 0.2), i(x2 - w * 0.08, y1 + h * 0.6), p["shirt"], -1)
        cv2.circle(img, i(cx, y1 + h * 0.1), int(h * 0.1), (140, 170, 214), -1, cv2.LINE_AA)
        return x1, y1, x2, y2

    def render(self, now):
        t = now - EPOCH
        img = self.background.copy()
        people = guests(t) + waiters(t)
        items = [("p", p, self.cam.depth(p["x"], p["y"])) for p in people]
        items += [("t", i, self.cam.depth(*TABLES[i])) for i in range(6)]
        rng = np.random.default_rng(int(now * 1000) % 2**32)
        dets = []
        for kind, obj, _ in sorted(items, key=lambda i: -i[2]):
            if kind == "p":
                box = self._person(img, obj)
                if not (0 < (box[0] + box[2]) / 2 < W and 0 < box[1] and box[3] < H + 60):
                    continue
                if rng.random() > 0.03:     # detectors do miss people
                    noise = rng.normal(0, 1.2, 4)
                    dets.append((PERSON, 0.9, np.array(box) + noise))
            else:
                x, y = TABLES[obj]
                foot, top = self.cam.project(x, y).astype(int), self.cam.project(x, y, 0.75).astype(int)
                self._quad(img, x - 0.3, y - 0.3, x + 0.3, y + 0.3, 0.02, (96, 104, 112))
                cv2.line(img, tuple(foot), tuple(top), (60, 70, 82), 7, cv2.LINE_AA)
                self._quad(img, x - 0.55, y - 0.55, x + 0.55, y + 0.55, 0.75, (92, 124, 158))
                if has_food(obj, t):
                    for dx, dy in ((-0.3, 0), (0.3, 0), (0, 0.3)):
                        c = self.cam.project(x + dx, y + dy, 0.78)
                        cv2.ellipse(img, tuple(c.astype(int)), (11, 6), 0, 0, 360, (240, 242, 244), -1, cv2.LINE_AA)
                        dets.append((45, 0.7, np.array([c[0] - 11, c[1] - 6, c[0] + 11, c[1] + 6])))
        cv2.putText(img, "SIMULATION", (14, 28), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (90, 84, 78), 1, cv2.LINE_AA)
        cls = np.array([d[0] for d in dets], int)
        return img, (cls, np.array([d[1] for d in dets]), np.array([d[2] for d in dets]).reshape(-1, 4))


def seed(store):
    """Fill an empty demo database: 6 tables, 8 zones, 2 calibrated cameras."""
    if store.cameras():
        return
    ids = [store.add_table(str(i + 1), 4) for i in range(6)]
    for key, name in (("a", "كاميرا المدخل"), ("b", "كاميرا الصالة")):
        cam = Camera(key)
        cid = store.add_camera(name, "الصالة", "demo", key)
        store.run("UPDATE cameras SET calibration=? WHERE id=?", json.dumps(cam.calibration()), cid)
        for i in cam.tables:
            store.set_zone(cid, ids[i], cam.zone(i))
    # Learn the uniform from a rendered frame, just like clicking on a waiter.
    img = np.zeros((H, W, 3), np.uint8)
    demo = Demo("a")
    box = demo._person(img, {"x": 5, "y": 4, "seated": False, "shirt": STAFF_BGR})
    b, g, r = STAFF_BGR
    store.save_settings({
        "staff_colors": [{"hist": signature(img, box).tolist(), "color": f"#{r:02x}{g:02x}{b:02x}"}],
        "seat_confirm": 5, "empty_confirm": 8, "order_visit": 5, "serve_gap": 20,
        "order_late": 40, "food_late": 0,
    })
