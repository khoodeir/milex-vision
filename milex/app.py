"""HTTP API and dashboard."""

from __future__ import annotations

import asyncio
import csv
import hmac
import io
import json
import secrets
import time
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import __version__
from .engine import Engine, public_camera
from .notify import send
from .sources import BRANDS, brand_url
from .store import Store

WEB = Path(__file__).resolve().parent.parent / "web"
SECRETS = ("telegram_token", "webhook_url")
Point = tuple[float, float]


class CameraIn(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    area: str = Field("الصالة", min_length=1, max_length=60)
    kind: Literal["ip", "usb", "file", "youtube"]
    url: str = Field("", max_length=2000)
    brand: str = ""
    host: str = Field("", max_length=200, pattern=r"^[\w.\-]*$")
    port: int = Field(554, ge=1, le=65535)
    user: str = ""
    password: str = ""
    channel: int = Field(1, ge=1, le=256)
    sub: bool = True

    def address(self) -> str:
        url = self.url.strip().strip('"')
        if self.kind == "ip" and self.brand:
            if self.brand not in BRANDS or not self.host:
                raise HTTPException(422, "اكتب عنوان الكاميرا (IP)")
            return brand_url(self.brand, self.host, self.user, self.password,
                             self.channel, self.sub, self.port)
        if self.kind == "ip" and urlsplit(url).scheme not in ("rtsp", "rtsps", "http", "https", "rtmp"):
            raise HTTPException(422, "العنوان لازم يبدأ بـ rtsp:// أو http://")
        if self.kind == "usb" and not url.isdigit():
            raise HTTPException(422, "رقم كاميرا الـ USB لازم يكون رقم، زي 0")
        if not url:
            raise HTTPException(422, "العنوان فاضي")
        return url


class CameraPatch(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=60)
    area: str | None = Field(None, min_length=1, max_length=60)
    enabled: bool | None = None


class ZoneIn(BaseModel):
    polygon: list[Point] = Field(min_length=3, max_length=30)
    table_id: int | None = None
    name: str = Field("", max_length=30)
    seats: int = Field(4, ge=1, le=50)

    @field_validator("polygon")
    @classmethod
    def inside(cls, v):
        if any(not (0 <= c <= 1) for p in v for c in p):
            raise ValueError("polygon must be normalised")
        return v


class Calibration(BaseModel):
    image: list[Point] = Field(min_length=4, max_length=20)
    floor: list[Point] = Field(min_length=4, max_length=20)


class TableIn(BaseModel):
    name: str = Field(min_length=1, max_length=30)
    seats: int = Field(ge=1, le=50)


class Click(BaseModel):
    camera_id: int
    x: float
    y: float


class SettingsIn(BaseModel):
    model: Literal["yolox_m", "yolox_s", "yolox_tiny"] | None = None
    seat_confirm: float | None = Field(None, ge=2, le=600)
    empty_confirm: float | None = Field(None, ge=5, le=1800)
    order_visit: float | None = Field(None, ge=2, le=300)
    serve_visit: float | None = Field(None, ge=1, le=300)
    serve_gap: float | None = Field(None, ge=0, le=7200)
    order_late: float | None = Field(None, ge=0, le=7200)
    food_late: float | None = Field(None, ge=0, le=14400)
    staff_threshold: float | None = Field(None, ge=0.4, le=0.99)
    staff_behaviour: bool | None = None
    blur_heads: bool | None = None
    floor_size: tuple[float, float] | None = None
    telegram_token: str | None = Field(None, max_length=200, pattern=r"^[\w:\-]*$")
    telegram_chat: str | None = Field(None, max_length=100)
    webhook_url: str | None = Field(None, max_length=1000, pattern=r"^(https?://\S+)?$")


def create_app(store: Store, models: Path, password: str = "", demo: bool = False) -> FastAPI:
    engine = Engine(store, models)
    token = secrets.token_urlsafe(32)

    @asynccontextmanager
    async def lifespan(_):
        engine.start()
        yield
        engine.stop()

    app = FastAPI(title="MilEx Vision", version=__version__, lifespan=lifespan,
                  docs_url=None, redoc_url=None, openapi_url=None)
    app.state.engine = engine

    def allowed(cookies) -> bool:
        return not password or hmac.compare_digest(cookies.get("milex", "").encode(), token.encode())

    @app.middleware("http")
    async def guard(request: Request, call_next):
        path = request.url.path
        if path.startswith("/api/") and path != "/api/login":
            if not allowed(request.cookies):
                return JSONResponse({"detail": "login"}, 401)
        if request.method not in ("GET", "HEAD"):
            origin = request.headers.get("origin")
            if origin and urlsplit(origin).netloc != request.headers.get("host"):
                return JSONResponse({"detail": "bad origin"}, 403)
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "SAMEORIGIN"
        response.headers.setdefault("Cache-Control", "no-cache")
        return response

    if not password:   # local only: refuse foreign Host headers (DNS rebinding)
        app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1", "testserver"])

    def camera_or_404(cid: int) -> dict:
        for c in store.cameras():
            if c["id"] == cid:
                return c
        raise HTTPException(404, "الكاميرا مش موجودة")

    def running(cid: int):
        camera_or_404(cid)
        if cid not in engine.cameras:
            raise HTTPException(409, "الكاميرا متوقفة")
        return engine.cameras[cid]

    def table_or_404(tid: int):
        if not any(t["id"] == tid for t in store.tables()):
            raise HTTPException(404, "الترابيزة مش موجودة")

    @app.post("/api/login")
    async def login(request: Request):
        try:
            given = str((await request.json()).get("password", ""))
        except (ValueError, AttributeError):
            given = ""
        if not hmac.compare_digest(given.encode(), password.encode()):
            await asyncio.sleep(1)
            raise HTTPException(401, "الباسورد غلط")
        r = JSONResponse({"ok": True})
        r.set_cookie("milex", token, httponly=True, samesite="strict", max_age=30 * 86400)
        return r

    @app.get("/api/config")
    def config():
        s = store.settings()
        for k in SECRETS:
            s[k] = bool(s[k])
        s["staff_colors"] = [c["color"] for c in s["staff_colors"]]
        return {"version": __version__, "demo": demo, "settings": s,
                "cameras": [public_camera(c) for c in store.cameras()],
                "tables": store.tables(), "zones": store.zones()}

    # cameras ---------------------------------------------------------------
    @app.post("/api/cameras")
    def add_camera(body: CameraIn):
        cid = store.add_camera(body.name.strip(), body.area.strip() or "الصالة", body.kind, body.address())
        engine.reload()
        return {"id": cid}

    @app.patch("/api/cameras/{cid}")
    def edit_camera(cid: int, body: CameraPatch):
        c = camera_or_404(cid)
        c.update(body.model_dump(exclude_none=True))
        store.run("UPDATE cameras SET name=?, area=?, enabled=? WHERE id=?",
                  c["name"], c["area"], int(c["enabled"]), cid)
        engine.reload()
        return {"ok": True}

    @app.delete("/api/cameras/{cid}")
    def delete_camera(cid: int):
        camera_or_404(cid)
        store.run("DELETE FROM cameras WHERE id=?", cid)
        store.drop_orphan_tables()
        engine.reload()
        return {"ok": True}

    @app.get("/api/cameras/{cid}/frame.jpg")
    def frame(cid: int, w: int = 960):
        data = engine.jpeg(cid, min(max(w, 160), 1280))
        if data is None:
            raise HTTPException(503, "no frame yet")
        return Response(data, media_type="image/jpeg", headers={"Cache-Control": "no-store"})

    @app.put("/api/cameras/{cid}/calibration")
    def calibrate(cid: int, body: Calibration):
        from .geometry import floor_matrix
        camera_or_404(cid)
        value = body.model_dump()
        if floor_matrix(value) is None:
            raise HTTPException(422, "النقط مش كفاية أو على خط واحد. اختار 4 نقط متباعدين")
        store.run("UPDATE cameras SET calibration=? WHERE id=?", json.dumps(value), cid)
        engine.reload()
        return {"ok": True}

    @app.delete("/api/cameras/{cid}/calibration")
    def uncalibrate(cid: int):
        store.run("UPDATE cameras SET calibration=NULL WHERE id=?", cid)
        engine.reload()
        return {"ok": True}

    # tables ----------------------------------------------------------------
    @app.get("/api/cameras/{cid}/proposals")
    def proposals(cid: int):
        running(cid)
        return engine.proposals(cid)

    @app.post("/api/cameras/{cid}/match")
    def match(cid: int, body: ZoneIn):
        return {"table_id": engine.match_table(cid, body.polygon)}

    @app.post("/api/cameras/{cid}/zones")
    def add_zone(cid: int, body: ZoneIn):
        camera_or_404(cid)
        tid = body.table_id
        if tid is None:
            tid = store.add_table(body.name.strip() or None, body.seats)
        else:
            table_or_404(tid)
        store.set_zone(cid, tid, body.polygon)
        engine.reload()
        return {"table_id": tid}

    @app.delete("/api/cameras/{cid}/zones/{tid}")
    def delete_zone(cid: int, tid: int):
        store.delete_zone(cid, tid)
        engine.reload()
        return {"ok": True}

    @app.patch("/api/tables/{tid}")
    def edit_table(tid: int, body: TableIn):
        table_or_404(tid)
        store.run("UPDATE tables SET name=?, seats=? WHERE id=?", body.name.strip(), body.seats, tid)
        engine.reload()
        return {"ok": True}

    @app.post("/api/tables/{tid}/{action}")
    def act(tid: int, action: Literal["ordered", "served", "undo", "clear"]):
        table_or_404(tid)
        if not engine.act(tid, action):
            raise HTTPException(409, "حالة الترابيزة اتغيرت")
        return {"ok": True}

    # staff -----------------------------------------------------------------
    @app.post("/api/staff")
    def add_staff(body: Click):
        running(body.camera_id)
        sample = engine.sample_staff(body.camera_id, body.x, body.y)
        if sample is None:
            raise HTTPException(404, "مفيش شخص واضح في المكان ده. اضغط على جسم الويتر")
        store.save_settings({"staff_colors": (store.settings()["staff_colors"] + [sample])[-12:]})
        engine.reload()
        return {"color": sample["color"]}

    @app.delete("/api/staff/{index}")
    def delete_staff(index: int):
        colors = store.settings()["staff_colors"]
        if not 0 <= index < len(colors):
            raise HTTPException(404, "اللون مش موجود")
        colors.pop(index)
        store.save_settings({"staff_colors": colors})
        engine.reload()
        return {"ok": True}

    # alerts, reports, settings ----------------------------------------------
    @app.get("/api/alerts")
    def alerts():
        return store.all("SELECT * FROM alerts ORDER BY ts DESC LIMIT 200")

    @app.post("/api/alerts/{aid}/ack")
    def ack(aid: int):
        store.run("UPDATE alerts SET ack_at=? WHERE id=? AND ack_at IS NULL", time.time(), aid)
        return {"ok": True}

    @app.get("/api/report")
    def report(start: float, end: float):
        return store.report(start, end)

    @app.get("/api/report.csv")
    def report_csv(start: float, end: float):
        def when(ts):
            return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ts)) if ts else ""

        def safe(text):    # a name like "=1+1" must not run as a formula in Excel
            return "'" + text if text[:1] in "=+-@" else text

        out = io.StringIO()
        w = csv.writer(out)
        w.writerow(["الترابيزة", "قعدوا", "الطلب", "الأكل", "مشيوا", "الأفراد", "انتظار الطلب (دقيقة)",
                    "مدة القعدة (دقيقة)", "اتأخرنا", "اتصححت يدوي"])
        for r in store.all("SELECT * FROM sessions WHERE seated_at>=? AND seated_at<? ORDER BY seated_at", start, end):
            gap = lambda k: round((r[k] - r["seated_at"]) / 60, 1) if r[k] else ""
            w.writerow([safe(r["table_name"]), when(r["seated_at"]), when(r["order_at"]), when(r["served_at"]),
                        when(r["left_at"]), r["guests_max"], gap("order_at"), gap("left_at"),
                        "نعم" if r["late"] else "", "نعم" if r["corrected"] else ""])
        return Response(out.getvalue().encode("utf-8-sig"), media_type="text/csv",
                        headers={"Content-Disposition": 'attachment; filename="milex-report.csv"'})

    @app.get("/api/tables/{tid}/visits")
    def visits(tid: int):
        table_or_404(tid)
        return store.all("SELECT * FROM sessions WHERE table_id=? AND left_at IS NOT NULL"
                         " ORDER BY seated_at DESC LIMIT 5", tid)

    @app.put("/api/settings")
    def save(body: SettingsIn):
        store.save_settings(body.model_dump(exclude_none=True))
        engine.reload()
        return {"ok": True}

    @app.post("/api/notify/test")
    def notify_test():
        result = send(store.settings(), {"type": "test", "text": "رسالة تجربة من MilEx Vision", "ts": time.time()})
        if not result:
            raise HTTPException(409, "احفظ بيانات Telegram أو Webhook الأول")
        return result

    @app.get("/api/state")
    def state():
        return engine.state()

    @app.websocket("/ws")
    async def ws(sock: WebSocket):
        origin = sock.headers.get("origin")
        if not allowed(sock.cookies) or origin and urlsplit(origin).netloc != sock.headers.get("host"):
            await sock.close(4401)
            return
        await sock.accept()
        try:
            while True:
                await sock.send_json(await asyncio.to_thread(engine.state))
                await asyncio.sleep(0.5)
        except (WebSocketDisconnect, RuntimeError):
            pass

    @app.get("/")
    def index():
        return FileResponse(WEB / "index.html")

    app.mount("/", StaticFiles(directory=WEB), name="web")
    return app
