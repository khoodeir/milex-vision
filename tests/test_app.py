"""End to end: simulated two-camera restaurant through the real engine and API."""

import numpy as np
import pytest
from fastapi.testclient import TestClient

import simulator as demo
from milex.app import create_app
from milex.engine import Engine
from milex.store import Store
from milex.tables import Observation


class NoSource:
    status, error, loops = "live", "", 0

    def __init__(self, *_):
        pass

    def stop(self):
        pass

    def latest(self):
        return 0, 0, None


@pytest.fixture
def store(monkeypatch):
    monkeypatch.setattr("milex.engine.Source", NoSource)
    s = Store(":memory:")
    demo.seed(s)
    # Simulated people have no faces, notepads or plates to look at, so visits stand in for them here.
    s.save_settings({"trust_visits": True})
    return s


def simulate(engine, seconds, start=0.0, step=0.4, watch=None):
    cams = {c.cfg["url"]: (c, demo.Demo(c.cfg["url"])) for c in engine.cameras.values()}
    n = 0
    t = start
    while t < start + seconds:
        n += 1
        now = demo.EPOCH + t
        for cam, sim in cams.values():
            frame, dets = sim.render(now)
            engine.ingest(cam, n, now, frame, *dets)
        engine.tick(now)
        if watch:
            watch(t, engine)
        t += step


@pytest.mark.parametrize("seed", [1, 4])
def test_restaurant_story(store, tmp_path, monkeypatch, seed):
    monkeypatch.setattr(demo, "EPOCH", 1.7e9 + seed * 997.123)   # also fixes the random noise
    engine = Engine(store, tmp_path)
    worst = []

    def watch(t, e):
        phases = [e.tables[i].phase for i in e.tables]
        worst.append(len(phases))
        for i, table in enumerate(e.tables.values()):
            assert table.guests <= demo.GUESTS[i], "guests were counted twice"

    simulate(engine, 205, watch=watch)
    engine._save_progress()
    assert set(worst) == {6}, "8 zones in 2 cameras must stay 6 tables"
    rows = {r["table_name"]: r for r in store.all("SELECT * FROM sessions")}
    assert set(rows) == {str(i) for i in range(1, 7)}
    for i in range(6):
        row = rows[str(i + 1)]
        real_seat = demo.EPOCH + demo.STARTS[i] + 5
        assert abs(row["seated_at"] - real_seat) < 5
        assert row["guests_max"] == demo.GUESTS[i]
        wait = row["order_at"] - row["seated_at"]
        assert abs(wait - (demo.ORDER[i])) < 9
    assert [n for n, r in rows.items() if r["late"]] == ["5"]
    alerts = store.all("SELECT * FROM alerts")
    assert alerts[0]["type"] == "order_late" and alerts[0]["ack_at"], "closes itself once ordered"
    assert rows["1"]["served_at"] and rows["1"]["left_at"]


@pytest.mark.parametrize("calibrated", [True, False])
def test_every_person_is_counted_once(store, tmp_path, monkeypatch, calibrated):
    monkeypatch.setattr(demo, "EPOCH", 1.7e9)
    if not calibrated:
        store.run("UPDATE cameras SET calibration=NULL")
    engine = Engine(store, tmp_path)
    simulate(engine, 104)
    monkeypatch.setattr("milex.engine.time.time", lambda: demo.EPOCH + 104)
    kpi = engine.state()["kpi"]
    assert (kpi["tables"], kpi["busy"], kpi["free"]) == (6, 5, 1)
    if calibrated:
        assert abs(kpi["guests"] - sum(demo.GUESTS[:5])) <= 1
        assert kpi["staff"] == 2
    else:                       # best single view: may miss people, never invents them
        assert 11 <= kpi["guests"] <= sum(demo.GUESTS[:5])


def test_new_zone_links_to_table_known_by_other_camera(store, tmp_path):
    ids = {t["name"]: t["id"] for t in store.tables()}
    a, b = store.cameras()
    engine = Engine(store, tmp_path)
    cam = demo.Camera("b")
    for i in (1, 4):
        store.run("DELETE FROM zones WHERE camera_id=? AND table_id=?", b["id"], ids[str(i + 1)])
        engine.reload()
        assert engine.match_table(b["id"], cam.zone(i)) == ids[str(i + 1)]
    # Table 3 is only visible to camera b, so it must not be glued to anything.
    store.run("DELETE FROM zones WHERE camera_id=? AND table_id=?", b["id"], ids["3"])
    engine.reload()
    assert engine.match_table(b["id"], cam.zone(2)) is None


def test_offline_cameras_freeze_tables(store, tmp_path):
    engine = Engine(store, tmp_path)
    simulate(engine, 20)
    before = engine.tables[1].phase
    for i in range(200):
        engine.tick(demo.EPOCH + 40 + i)
    assert engine.tables[1].phase == before == "waiting"
    assert 1 in engine.blind


def test_restart_keeps_sessions(store, tmp_path):
    engine = Engine(store, tmp_path)
    simulate(engine, 20)
    engine._save_progress()
    again = Engine(store, tmp_path)
    assert again.tables[1].phase == "waiting"
    assert again.tables[1].seated_at == engine.tables[1].seated_at
    assert len(store.open_sessions()) == 1


@pytest.fixture
def client(store, tmp_path):
    with TestClient(create_app(store, tmp_path)) as c:
        yield c


def test_api_hides_credentials(client, store):
    r = client.post("/api/cameras", json={"name": "x", "kind": "ip", "brand": "dahua",
                                          "host": "10.0.0.2", "user": "admin", "password": "s3cret"})
    assert r.status_code == 200
    client.put("/api/settings", json={"telegram_token": "123:abcSECRET"})
    text = client.get("/api/config").text + client.get("/api/state").text
    assert "s3cret" not in text and "abcSECRET" not in text
    assert "s3cret" in store.cameras()[-1]["url"]


def test_api_rejects_bad_input(client):
    post = lambda **k: client.post("/api/cameras", json={"name": "x", **k}).status_code
    assert post(kind="ip", url="file:///etc/passwd") == 422
    assert post(kind="usb", url="abc") == 422
    assert post(kind="demo", url="a") == 422
    assert client.post("/api/cameras/1/zones", json={"polygon": [[0, 0], [2, 0], [0, 1]]}).status_code == 422
    assert client.post("/api/alerts/1/ack", headers={"origin": "http://evil.test"}).status_code == 403
    assert client.get("/api/state", headers={"host": "evil.test"}).status_code == 400


def test_zone_and_table_lifecycle(client, store):
    poly = [[0.1, 0.1], [0.2, 0.1], [0.2, 0.2]]
    tid = client.post("/api/cameras/1/zones", json={"polygon": poly}).json()["table_id"]
    assert store.tables()[-1]["name"] == "7"
    assert client.post("/api/cameras/2/zones", json={"polygon": poly, "table_id": tid}).status_code == 200
    client.delete(f"/api/cameras/1/zones/{tid}")
    assert any(t["id"] == tid for t in store.tables()), "still visible from camera 2"
    client.delete(f"/api/cameras/2/zones/{tid}")
    assert not any(t["id"] == tid for t in store.tables())
    assert client.post(f"/api/tables/{tid}/ordered").status_code == 404
    assert client.post("/api/tables/1/ordered").status_code == 409


def test_password(store, tmp_path):
    with TestClient(create_app(store, tmp_path, "long-password")) as c:
        assert c.get("/api/state").status_code == 401
        assert c.get("/api/cameras/1/frame.jpg").status_code == 401
        assert c.post("/api/login", json={"password": "nope"}).status_code == 401
        assert c.post("/api/login", json={"password": "long-password"}).status_code == 200
        assert c.get("/api/state").status_code == 200


def test_camera_quality_hints(store, tmp_path):
    engine = Engine(store, tmp_path)
    cam = engine.cameras[1]
    dark = np.full((360, 640, 3), 10, np.uint8)
    assert "ضلمة" in engine._quality(cam, dark)[0]
    assert not engine._quality(cam, demo.Demo("a").render(demo.EPOCH + 5)[0])


def test_corrections_and_csv(client, store):
    engine = client.app.state.engine
    with engine.lock:
        for i in range(30):
            engine._handle(e) if (e := next(iter(engine.tables[1].update(
                1000 + i, Observation(2), engine.rules())), None)) else None
    store.run("UPDATE tables SET name='=1+1' WHERE id=1")
    store.run("UPDATE sessions SET table_name='=1+1'")
    assert store.report(0, 5000)["untouched"] == 1
    assert client.post("/api/tables/1/ordered").status_code == 200
    assert store.report(0, 5000)["untouched"] == 0
    text = client.get("/api/report.csv?start=0&end=5000").content.decode("utf-8-sig")
    assert "'=1+1" in text and len(text.strip().splitlines()) == 2
    client.post("/api/tables/1/clear")
    assert len(client.get("/api/tables/1/visits").json()) == 1


def test_report(store):
    store.run("INSERT INTO sessions(table_id,table_name,seated_at,order_at,left_at,guests_max,late)"
              " VALUES(1,'1',1000,1120,2800,3,0)")
    r = store.report(0, 5000)
    assert (r["sessions"], r["guests"], r["avg_wait"], r["avg_stay"]) == (1, 3, 120, 1800)
    assert sum(r["hours"]) == 1 and np.isclose(r["tables"][0]["avg_wait"], 120)
    assert store.report(5000, 6000)["avg_wait"] is None


# ---------------------------------------------------------------- evidence
def seat(engine, tid=1, start=1000.0, seconds=30, **seen):
    for i in range(int(seconds * 2)):
        for e in engine.tables[tid].update(start + i / 2, Observation(2, **seen), engine.rules()):
            engine._handle(e, start + i / 2)
    return start + seconds


def test_moments_are_answered_and_undone(client, store):
    engine = client.app.state.engine
    store.save_settings({"trust_visits": False})
    engine.settings = store.settings()
    with engine.lock:
        now = seat(engine, seconds=30)
        now = seat(engine, start=now, seconds=12, staff=True)
        seat(engine, start=now, seconds=8)
    question = client.get("/api/moments").json()[0]
    assert question["type"] == "ask_order" and engine.tables[1].phase == "waiting"
    assert client.post(f"/api/moments/{question['id']}/yes").status_code == 200
    assert engine.tables[1].phase == "ordered"
    order = client.get("/api/moments").json()[0]
    assert order["type"] == "ordered" and order["how"] == "answer"
    client.post(f"/api/moments/{order['id']}/no")
    assert engine.tables[1].phase == "waiting"
    assert store.report(0, 9e9)["checked"] == 1 and store.report(0, 9e9)["right"] == 0
    assert client.post("/api/moments/999/yes").status_code == 404
    assert client.get("/api/moments/999.jpg").status_code == 404


def test_every_event_keeps_a_picture_and_old_pictures_go(store, tmp_path):
    engine = Engine(store, tmp_path)
    simulate(engine, 40)
    rows = store.all("SELECT * FROM moments WHERE type IN ('seated','ordered')")
    assert rows and all(r["photo"][:2] == b"\xff\xd8" for r in rows)
    store.forget_photos(demo.EPOCH + 20 * 86400)
    assert not store.all("SELECT 1 FROM moments WHERE photo IS NOT NULL")


def test_upload_stays_in_its_folder(store, tmp_path):
    with TestClient(create_app(store, tmp_path, videos=tmp_path / "videos")) as c:
        r = c.post("/api/videos?name=../../evil%20فيديو.mp4", content=b"abc")
        path = tmp_path.joinpath("videos").resolve()
        assert r.status_code == 200 and str(path) in r.json()["path"]
        assert [f.read_bytes() for f in path.iterdir()] == [b"abc"]
        assert c.post("/api/videos?name=run.exe", content=b"abc").status_code == 422


def test_check_then_add_a_whole_recorder(client, store):
    from rtsp_server import FakeCamera
    with FakeCamera({f"/cam/realmonitor?channel={n}&": n for n in (1, 2, 3)}) as cam:
        login = {"host": "127.0.0.1", "port": cam.port, "user": "admin", "password": "p@ss:1"}
        got = client.post("/api/check", json=login).json()
        assert got["brand"] == "dahua" and [c["channel"] for c in got["channels"]] == [1, 2, 3]
        assert all(c["photo"].startswith("data:image/jpeg") for c in got["channels"])
        assert "p@ss" not in str(got)
        bad = client.post("/api/check", json={**login, "password": "x"}).json()
        assert bad["channels"] == [] and "الباسورد" in bad["error"]
        many = [{"channel": n, "name": f"c{n}", "area": "الصالة"} for n in (1, 3)]
        ids = client.post("/api/cameras/many", json={**login, "brand": "dahua", "channels": many}).json()["ids"]
        assert len(ids) == 2 and "channel=3" in store.cameras()[-1]["url"]


def test_a_repeated_recording_is_a_new_visit(store, tmp_path):
    engine = Engine(store, tmp_path)
    simulate(engine, 20)
    assert engine.tables[1].phase == "waiting"
    engine._start_over(engine.cameras[1])
    assert engine.tables[1].phase == "empty" and not store.open_sessions()
