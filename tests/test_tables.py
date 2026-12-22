from dataclasses import replace

from milex.tables import EATING, EMPTY, ORDERED, WAITING, Observation, Rules, Table

R = Rules(seat_confirm=10, empty_confirm=45, order_visit=8, serve_visit=3, serve_gap=60,
          order_late=300, food_late=600)
TRUST = replace(R, trust_visits=True)


class Clock:
    def __init__(self, rules=R):
        self.table, self.t, self.events, self.rules = Table(1), 0.0, [], rules

    def run(self, seconds, guests=0, staff=False, writing=False, food=None, drink=None, step=0.5):
        for _ in range(int(seconds / step)):
            self.t += step
            self.events += self.table.update(
                self.t, Observation(guests, staff, writing, food, drink), self.rules)
        return self

    def kinds(self):
        return [e["type"] for e in self.events]


def test_passer_by_does_not_occupy():
    c = Clock().run(6, guests=1).run(20)
    assert c.table.phase == EMPTY and not c.events


def test_seated_time_starts_at_arrival():
    c = Clock().run(5).run(12, guests=2)
    assert c.table.phase == WAITING
    assert c.table.seated_at == 5.5


def test_full_visit():
    c = Clock().run(60, guests=2).run(10, guests=2, staff=True, writing=True).run(20, guests=2)
    assert c.table.phase == ORDERED and c.table.order_source == "writing"
    c.run(5, guests=2, staff=True).run(5, guests=2, food=93.0)
    assert c.table.phase == EATING and c.table.served_at == 93.0
    c.run(300, guests=2, food=93.0).run(50)
    assert c.table.phase == EMPTY
    assert c.kinds() == ["seated", "ordered", "served", "left"]
    assert c.events[-1]["at"] == 400 and c.events[-1]["guests_max"] == 2


def test_a_visit_without_proof_asks_instead_of_guessing():
    c = Clock().run(30, guests=2).run(12, guests=2, staff=True).run(10, guests=2)
    assert c.table.phase == WAITING and c.kinds() == ["seated", "ask_order"]
    c.table.mark_ordered(c.t)
    c.run(90, guests=2).run(6, guests=2, staff=True).run(10, guests=2)
    assert c.table.phase == ORDERED and c.kinds()[-1] == "ask_food"


def test_visits_count_when_the_owner_trusts_them():
    c = Clock(TRUST).run(30, guests=2).run(10, guests=2, staff=True).run(100, guests=2)
    assert c.table.phase == ORDERED and c.table.order_source == "visit"
    assert Clock.kinds(c.run(5, guests=2, staff=True))[-1] == "served"


def test_a_glance_at_the_notepad_is_not_an_order():
    c = Clock().run(30, guests=2).run(4, guests=2, staff=True).run(1.5, guests=2, staff=True, writing=True)
    assert c.table.phase == WAITING


def test_food_proves_an_order_nobody_saw():
    c = Clock().run(30, guests=2).run(3, guests=2, food=29.0)
    assert c.table.phase == EATING and c.table.order_source == "food"


def test_dishes_from_before_the_order_are_not_the_food():
    c = Clock().run(30, guests=2).run(5, guests=2, staff=True, writing=True).run(20, guests=2, food=20.0)
    assert c.table.phase == ORDERED


def test_drinks_are_noted_without_ending_the_wait():
    c = Clock().run(30, guests=2).run(5, guests=2, staff=True, writing=True).run(20, guests=2, drink=33.0)
    c.run(20, guests=2, drink=60.0)
    assert c.table.phase == ORDERED and c.kinds().count("drinks") == 1


def test_rejected_food_does_not_come_back():
    c = Clock().run(30, guests=2).run(5, guests=2, staff=True, writing=True).run(5, guests=2, food=36.0)
    assert c.table.phase == EATING
    c.table.undo_served()
    c.run(20, guests=2, food=36.0)
    assert c.table.phase == ORDERED
    c.run(5, guests=2, food=55.0)
    assert c.table.phase == EATING


def test_waiter_walking_past_is_not_an_order():
    c = Clock().run(30, guests=2).run(3, guests=2, staff=True).run(20, guests=2)
    assert c.table.phase == WAITING


def test_one_long_visit_is_not_both_order_and_food():
    c = Clock(TRUST).run(20, guests=2).run(120, guests=2, staff=True)
    assert c.table.phase == ORDERED


def test_late_order_alerts_twice_only():
    c = Clock().run(1200, guests=2)
    late = [e for e in c.events if e["type"] == "order_late"]
    assert [e["level"] for e in late] == [1, 2]
    assert late[0]["waited"] == 300


def test_food_late_alerts_once():
    c = Clock(TRUST).run(20, guests=2).run(10, guests=2, staff=True).run(1000, guests=2)
    assert c.kinds().count("food_late") == 1


def test_short_occlusion_keeps_session():
    c = Clock().run(60, guests=2).run(30).run(10, guests=2)
    assert c.table.phase == WAITING and c.kinds() == ["seated"]


def test_camera_outage_does_not_empty_the_table():
    c = Clock().run(60, guests=2)
    c.t += 3600                        # no updates at all while the camera is down
    c.run(5).run(5, guests=2)
    assert "left" not in c.kinds()


def test_manual_undo_goes_back_to_waiting():
    c = Clock(TRUST).run(20, guests=2).run(10, guests=2, staff=True)
    c.table.undo_order()
    c.run(5, guests=2, staff=True)     # same visit must not re-trigger
    assert c.table.phase == WAITING


def test_person_brushing_past_is_not_counted():
    c = Clock().run(30, guests=2).run(2, guests=3).run(10, guests=2)
    assert c.table.guests == 2 and c.table.guests_max == 2
    c.run(10, guests=3)
    assert c.table.guests_max == 3
