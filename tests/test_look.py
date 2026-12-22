"""Rules around the second model, with made-up answers. tests/measure.py checks it on real footage."""

import numpy as np

from milex import look
from milex.dishes import Dishes

near = lambda rows: (v := look.PROMPTS[rows].mean(0)) / np.linalg.norm(v)
box = lambda x, y, w=30, h=30: np.array([x, y, x + w, y + h], float)


def test_descriptions_are_complete_and_tell_things_apart():
    assert look.PROMPTS.shape == (41, 768)
    assert look.staff_odds(near(look.STAFF)) > 1 > -1 > look.staff_odds(near(look.GUEST))
    assert look.writing_margin(near(look.WRITE)) > look.WRITING > look.writing_margin(near(look.CARRY))
    assert look.dish_kind(near(look.FOOD)) == "food" and look.dish_kind(near(look.DRINK)) == "drink"
    assert look.dish_kind(near(look.CLUTTER)) == ""


def test_clicks_teach_who_is_who():
    me, other = near(look.PROMPTS.shape[0] and look.STAFF), near(look.GUEST)
    assert look.taught_odds(me, [{"look": me.tolist()}]) > 1
    assert look.taught_odds(me, [{"look": me.tolist(), "guest": True}]) < -1
    assert look.taught_odds(me, [{"look": None}]) == 0
    assert look.taught_odds(other, [{"look": me.tolist()}, {"look": other.tolist(), "guest": True}]) < 0


def test_only_dishes_a_waiter_puts_down_count():
    d, cup, plate = Dishes(), box(100, 100), box(300, 100, 80, 40)
    for t in range(5):
        d.update(t, [cup], None)
    for t in range(5, 11):
        d.update(t, [cup, plate, box(500 + t * 60, 50)], (5, t))
        if dish := d.unsure(t):
            dish.compare("") if dish.kind else dish.vote("food", t)
    assert d.arrived("food").first == 5
    assert sum(bool(i.kind) for i in d.items) == 1, "neither the old cup nor the moving tray"


def test_one_wrong_look_does_not_make_a_dish():
    d = Dishes()
    for t in range(8):
        d.update(t, [box(100, 100)], (0, t))
        if dish := d.unsure(t):
            dish.vote("food" if t == 2 else "", t)
    assert d.arrived("food") is None


def test_a_dish_hidden_for_a_while_is_not_new():
    d = Dishes()
    for t in range(5):
        d.update(t, [box(100, 100)], (0, t))
    d.update(60, [], None)
    d.update(90, [box(102, 101)], (80, 90))
    assert len(d.items) == 1 and d.items[0].first == 0


def test_food_from_before_the_visit_did_not_arrive_now():
    d = Dishes()
    for t in range(9):
        d.update(t, [box(100, 100)], (0, t))
        if dish := d.unsure(t):
            dish.compare("food") if dish.kind else dish.vote("food", t)
    assert d.items[0].kind == "food" and d.arrived("food") is None


def test_the_waiter_may_be_recognised_after_the_plate_is_down():
    d = Dishes()
    for t in range(8):
        d.update(t, [box(100, 100)] if t >= 3 else [], (1, t) if t >= 5 else None)
        if dish := d.unsure(t):
            dish.compare("") if dish.kind else dish.vote("food", t)
    assert d.arrived("food").first == 3
