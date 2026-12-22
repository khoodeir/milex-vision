import numpy as np

from milex.fusion import merge_people, merge_tables
from milex.geometry import floor_matrix, overlap, polygon_overlap, to_floor
from milex.sources import brand_url, mask
from milex.staff import signature, similarity
from milex.tables import Observation
from milex.tracker import Tracker


def test_same_table_in_two_cameras_is_counted_once():
    m = merge_tables([{1: Observation(3), 2: Observation(1)}, {1: Observation(2, True, 4)}])
    assert m[1] == Observation(3, True, 4) and len(m) == 2


def test_people_merge_only_across_cameras():
    p = lambda cam, x: {"camera": cam, "x": x, "y": 1, "staff": False}
    assert len(merge_people([p(1, 1.0), p(2, 1.3)])) == 1
    assert len(merge_people([p(1, 1.0), p(1, 1.3)])) == 2
    assert len(merge_people([p(1, 1.0), p(2, 4.0)])) == 2


def test_homography_round_trip():
    m = floor_matrix({"image": [(0, 0), (1, 0), (1, 1), (0, 1)], "floor": [(0, 0), (10, 0), (10, 5), (0, 5)]})
    assert np.allclose(to_floor(m, (0.5, 0.5)), (5, 2.5))
    line = {"image": [(0, 0), (.1, .1), (.2, .2), (.3, .3)], "floor": [(0, 0), (1, 1), (2, 2), (3, 3)]}
    assert floor_matrix(line) is None


def test_overlaps():
    sq = [(0, 0), (10, 0), (10, 10), (0, 10)]
    assert overlap((1, 1, 9, 9), sq) == 1
    assert overlap((20, 20, 30, 30), sq) == 0
    assert polygon_overlap(sq, [(5, 0), (15, 0), (15, 10), (5, 10)]) == 0.5


def test_tracker_keeps_ids_at_low_frame_rate():
    tr = Tracker()
    ids = set()
    for i in range(12):   # walking 0.3 body heights per frame at 2 fps, plus a seated guest
        boxes = [[i * 30, 0, i * 30 + 40, 100], [600, 300, 660, 400]]
        ids |= {t.id for t in tr.update(boxes, [0.9, 0.9], i * 0.5)}
    assert ids == {1, 2}


def test_weak_detection_keeps_but_never_starts_a_track():
    tr = Tracker()
    box = [[0, 0, 40, 100]]
    assert not tr.update(box, [0.2], 0) and not tr.update(box, [0.2], 1)
    tr.update(box, [0.9], 2)
    assert not tr.update(box, [0.2], 2.5), "needs three sightings"
    assert len(tr.update(box, [0.2], 3)) == 1


def test_doubtful_detection_is_never_counted():
    tr = Tracker()
    box = np.array([[10.0, 10, 60, 160]])
    for i in range(10):
        assert not tr.update(box, np.array([0.45]), i * 0.5)


def test_uniform_matching():
    def person(bgr):
        img = np.zeros((100, 50, 3), np.uint8)
        img[:] = bgr
        return signature(img, (0, 0, 50, 100))
    navy = person((110, 60, 20))
    assert similarity(navy, person((120, 66, 24))) > 0.9
    assert similarity(navy, person((40, 40, 200))) < 0.3
    assert similarity(person((20, 20, 20)), person((240, 240, 240))) < 0.3


def test_urls():
    u = brand_url("hikvision", "192.168.1.5", "admin", "p@ss/1", 2)
    assert u == "rtsp://admin:p%40ss%2F1@192.168.1.5:554/Streaming/Channels/202"
    assert mask(u) == "rtsp://***@192.168.1.5:554/Streaming/Channels/202"
    assert "secret" not in mask("http://cam/video?user=a&password=secret&ch=1")
