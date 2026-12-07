"""v0.9 free left (no slip road): merge capacity, kerb-lane blocking and the left-only kerb lane. Hand-computed.

Base scenario (tests.test_analytic.make): 4 arms, 2 entry lanes each, cars only (1 PCU each), N/S/E/W left 100,
through 400, right 100 veh/h, two phases of 30 s green + 3 s amber + 2 s all-red (cycle 70 s),
effective green 30 + 3 - 2 = 31 s, so the red ratio is 1 - 31/70 = 39/70 = 0.55714.
"""

from __future__ import annotations

import math

import pytest

from imvt.engine import analytic
from imvt.models import Control
from tests.test_analytic import make, mv, two_phase

C0 = 1800 * math.exp(-500 / 1800)  # 1363.4 PCU/h: v_conf on N's left = W through 400 + S right 100 = 500
RED = 39 / 70


def free_n(**kw):
    return make(approaches_kw={"N": {"free_left": True, **kw}})


def test_merge_capacity_formula():
    assert analytic.merge_capacity(0) == 1800
    assert analytic.merge_capacity(1800) == pytest.approx(1800 / math.e)
    assert C0 == pytest.approx(1363.44, abs=0.01)


def test_free_left_merge_capacity_and_blocking_hand_computed():
    res = analytic.evaluate(free_n())
    left = mv(res, "N", "left")
    # kerb lane flow: N's other movements 400 + 100 = 500 over 2 lanes = 250 PCU/h in the kerb lane + 100 left
    # non-left share = 250 / 350 = 5/7; p_block = 5/7 x 39/70 = 195/490 = 0.39796
    p = (250 / 350) * RED
    assert p == pytest.approx(0.39796, abs=1e-5)
    assert left.capacity_pcu == pytest.approx(C0 * (1 - p))  # = 820.8 PCU/h
    assert left.capacity_pcu == pytest.approx(820.8, abs=0.1)
    assert left.v_c == pytest.approx(100 / left.capacity_pcu)
    assert left.v_c == pytest.approx(0.1218, abs=1e-4)
    assert left.queue_m >= 0
    # the other movements keep the pre-0.9 lane sharing: through gets 2 x 400/500 = 1.6 lanes
    assert mv(res, "N", "through").capacity_pcu == pytest.approx(525 * 3.5 * 1.6 * 31 / 70)
    assert any("Free left on N is blocked by through traffic in the kerbside lane about 40% of the time" == n
               for n in res.notes)
    assert any(n.startswith("Free left on N gives way to 500 PCU/h entering E: merge capacity 1363 PCU/h")
               for n in res.notes)


def test_blocking_follows_the_through_red_ratio():
    # a longer NS green (60 s): effective green 61 s of a 100 s cycle (60 + 5 + 30 + 5), red = 39/100
    sc = make(approaches_kw={"N": {"free_left": True}}, control=two_phase(60, 30))
    cycle = (60 + 5) + (30 + 5)
    red = 1 - (60 + 3 - 2) / cycle
    res = analytic.evaluate(sc)
    assert mv(res, "N", "left").capacity_pcu == pytest.approx(C0 * (1 - (250 / 350) * red))


def test_no_blocking_with_a_left_only_kerb_lane():
    res = analytic.evaluate(free_n(kerb_lane_left_only=True))
    left = mv(res, "N", "left")
    assert left.capacity_pcu == pytest.approx(C0)  # no p_block
    assert not any("blocked by through" in n for n in res.notes)
    assert any("own kerbside lane (left turns only)" in n for n in res.notes)
    # the other movements lose the kerb lane: 1 lane shared 400 : 100 (through 0.8, right 0.2)
    assert mv(res, "N", "through").capacity_pcu == pytest.approx(525 * 3.5 * 0.8 * 31 / 70)
    assert mv(res, "N", "right").capacity_pcu == pytest.approx(525 * 3.5 * 0.85 * 0.2 * 31 / 70)
    base = analytic.evaluate(free_n())
    assert mv(res, "N", "left").delay_s < mv(base, "N", "left").delay_s
    assert mv(res, "N", "through").v_c > mv(base, "N", "through").v_c


def test_kerb_lane_left_only_without_free_left_is_a_dedicated_signalised_lane():
    sc = make(approaches_kw={"N": {"kerb_lane_left_only": True}})
    res = analytic.evaluate(sc)
    # left: own lane, share 1: 525 x 3.5 x 0.90 x 1 x 31/70 = 732.4 (the shared 2-lane group gave 2 x 100/600 lanes)
    assert mv(res, "N", "left").capacity_pcu == pytest.approx(525 * 3.5 * 0.90 * 1.0 * 31 / 70)
    assert mv(res, "N", "through").capacity_pcu == pytest.approx(525 * 3.5 * 0.8 * 31 / 70)
    assert any("Kerbside lane on N is reserved for left turns" in n and "remaining 1 entry lane" in n
               for n in res.notes)
    base = analytic.evaluate(make())
    assert mv(res, "N", "left").capacity_pcu > mv(base, "N", "left").capacity_pcu


def test_single_entry_lane_ignores_left_only():
    sc = make(lanes=1, approaches_kw={"N": {"kerb_lane_left_only": True}})
    res = analytic.evaluate(sc)
    base = analytic.evaluate(make(lanes=1))
    assert mv(res, "N", "through").capacity_pcu == pytest.approx(mv(base, "N", "through").capacity_pcu)
    assert any("marked left only but the road has 1 entry lane" in n for n in res.notes)


def test_no_conflict_means_full_merge_capacity_and_no_blocking_without_other_flow():
    vols = {(i, t): 0 for i in "NESW" for t in ("left", "through", "right")}
    vols[("N", "left")] = 200
    res = analytic.evaluate(make(vols=vols, approaches_kw={"N": {"free_left": True}}))
    assert mv(res, "N", "left").capacity_pcu == pytest.approx(1800)


def test_roundabout_and_uncontrolled_have_no_red_to_block_with():
    for kind in ("uncontrolled", "roundabout"):
        sc = free_n()
        sc.control = Control(type=kind)
        left = mv(analytic.evaluate(sc), "N", "left")
        assert left.capacity_pcu == pytest.approx(C0), kind


def test_conflict_flow_grows_with_the_cross_traffic():
    low = analytic.evaluate(make(vols={("W", "through"): 100}, approaches_kw={"N": {"free_left": True}}))
    high = analytic.evaluate(make(vols={("W", "through"): 1000}, approaches_kw={"N": {"free_left": True}}))
    assert mv(low, "N", "left").capacity_pcu > mv(high, "N", "left").capacity_pcu
    # v_conf = 1000 + 100 = 1100 -> c0 = 1800 exp(-1100/1800)
    p = (250 / 350) * RED
    assert mv(high, "N", "left").capacity_pcu == pytest.approx(1800 * math.exp(-1100 / 1800) * (1 - p))


def test_results_are_json_safe_at_very_high_volume():
    sc = make(vols={(i, t): 15000 / 3 for i in "NS" for t in ("left", "through", "right")},
              approaches_kw={"N": {"free_left": True, "lanes": 6, "exit_lanes": 6}})
    res = analytic.evaluate(sc)
    res.model_dump_json()  # must not raise
    assert all(math.isfinite(m.delay_s) and math.isfinite(m.v_c) for m in res.movements)
