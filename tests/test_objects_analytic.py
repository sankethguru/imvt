"""Analytic engine: effects of built objects (bus stops, barricades, median barriers, speed breakers)."""

from __future__ import annotations

import pytest

from imvt.engine import analytic
from imvt.models import Control, Movement, Placement, Scenario
from tests.test_analytic import make, mv

# 20% buses (1 PCU each, to keep the arithmetic in vehicles), the rest cars. North carries 100 + 400 + 100 = 600 veh/h.
MIX = dict(vehicle_mix={"car": 0.8, "bus": 0.2}, pcu_factors={"car": 1.0, "bus": 1.0})


def scenario(objects, **kw) -> Scenario:
    sc = make(**kw)
    sc.vehicle_mix, sc.pcu_factors = MIX["vehicle_mix"], MIX["pcu_factors"]
    sc.objects = objects
    return sc


def cap_ratio(res, base, a, t):
    return mv(res, a, t).capacity_pcu / mv(base, a, t).capacity_pcu


def test_bus_blockage_factor_hand_computed():
    # N: 600 veh/h; 20% buses = 120 buses/h, all stop (share 1.0)  -> 120
    #    80% cars = 480 cars/h, 5% of them stop (share 0.05)       ->  24
    # N_B = 144 stops/h; N = 2 lanes
    # f_bb = (N - 14.4 N_B / 3600) / N = (2 - 14.4 * 144 / 3600) / 2 = (2 - 0.576) / 2 = 0.712
    stop = Placement(id="b1", type="bus_stop", road="N", s_m=25, stop_share={"bus": 1.0, "car": 0.05})
    base = analytic.evaluate(scenario([]))
    res = analytic.evaluate(scenario([stop]))
    for turn in ("left", "through", "right"):
        assert cap_ratio(res, base, "N", turn) == pytest.approx(0.712, abs=1e-9)
        assert mv(res, "N", turn).delay_s > mv(base, "N", turn).delay_s
    assert cap_ratio(res, base, "E", "through") == pytest.approx(1.0)
    assert any("Kerbside bus stop on N (25 m from the stop line) reduces N's capacity by 29%" == n for n in res.notes)
    assert analytic.bus_blockage_factor(2, 144) == pytest.approx(0.712)


def test_bus_blockage_explicit_buses_per_hour_and_cap():
    # 250 buses/h explicit + 24 cars/h = 274 -> capped at the HCM maximum 250: f = (2 - 14.4 * 250 / 3600) / 2 = 0.5
    share = {"bus": 1.0, "car": 0.05}
    stop = Placement(id="b1", type="bus_stop", road="N", s_m=25, buses_per_hour=250, stop_share=share)
    base = analytic.evaluate(scenario([]))
    res = analytic.evaluate(scenario([stop]))
    assert cap_ratio(res, base, "N", "through") == pytest.approx(0.5)


def test_far_stop_and_bay():
    base = analytic.evaluate(scenario([]))
    far = Placement(id="b1", type="bus_stop", road="N", s_m=90)
    res = analytic.evaluate(scenario([far]))
    assert cap_ratio(res, base, "N", "through") == pytest.approx(1.0)
    bay = Placement(id="b2", type="bus_stop", road="N", s_m=25, stop_kind="bay")
    res = analytic.evaluate(scenario([bay]))
    assert cap_ratio(res, base, "N", "through") == pytest.approx(0.98)  # merge friction 2%


def test_exit_side_stop_cuts_movements_into_that_exit():
    # into S: N through 400 + E left 100 + W right 100 = 600 veh/h -> same N_B = 144, f = 0.712
    stop = Placement(id="b1", type="bus_stop", road="S", side="exit", s_m=30, stop_share={"bus": 1.0, "car": 0.05})
    base = analytic.evaluate(scenario([]))
    res = analytic.evaluate(scenario([stop]))
    for a, t in (("N", "through"), ("E", "left"), ("W", "right")):
        assert cap_ratio(res, base, a, t) == pytest.approx(0.712)
    assert cap_ratio(res, base, "N", "left") == pytest.approx(1.0)
    assert cap_ratio(res, base, "S", "through") == pytest.approx(1.0)


def test_lane_closure_within_60m_removes_effective_lanes():
    # 3 entry lanes, lane 0 closed 20-60 m before the stop line: effective lanes 2 -> capacity x 2/3
    bar = Placement(id="c1", type="barricade", road="N", s_m=20, length_m=40, lanes=[0])
    base = analytic.evaluate(scenario([], lanes=3))
    res = analytic.evaluate(scenario([bar], lanes=3))
    assert cap_ratio(res, base, "N", "through") == pytest.approx(2 / 3)
    assert mv(res, "N", "through").delay_s > mv(base, "N", "through").delay_s
    assert any("leaving 2 entry lanes" in n for n in res.notes)


def test_lane_closure_beyond_60m_is_a_bottleneck_check():
    vols = {("N", "left"): 300, ("N", "through"): 1500, ("N", "right"): 300}  # 2100 veh/h, 1 PCU each
    # 3 lanes, 2 closed 100 m upstream: 1 open lane = 1900 PCU/h < 2100 -> flow capped to 1900
    bar = Placement(id="c1", type="barricade", road="N", s_m=100, length_m=40, lanes=[0, 1])
    res = analytic.evaluate(scenario([bar], lanes=3, vols=vols))
    thr_n = sum(m.volume_vph for m in res.movements if m.from_approach == "N")
    assert thr_n == pytest.approx(1900.0)
    assert mv(res, "N", "through").volume_vph == pytest.approx(1500 * 1900 / 2100)
    assert any("bottleneck" in w for w in res.warnings)
    # a lighter flow fits through one lane: no change and no warning
    res2 = analytic.evaluate(scenario([bar], lanes=3))
    assert mv(res2, "N", "through").volume_vph == pytest.approx(400)
    assert not any("bottleneck" in w for w in res2.warnings)


def test_median_barrier_bans_with_warnings():
    # a barrier on N blocks N's right turns and U-turns, and E's right turn (E right -> N, across the median)
    bar = Placement(id="m1", type="median_barrier", road="N", s_m=30, length_m=60)
    res = analytic.evaluate(scenario([bar]))
    turns = {(m.from_approach, m.turn) for m in res.movements}
    assert ("N", "right") not in turns and ("E", "right") not in turns
    assert {("N", "left"), ("N", "through"), ("S", "right"), ("W", "right")} <= turns
    assert sum("blocked by median barrier" in w for w in res.warnings) == 2
    assert any("Median barrier on N" in n for n in res.notes)
    # u-turns from N are blocked as well
    sc = scenario([bar])
    sc.movements.append(Movement(from_approach="N", turn="u_turn", volume_vph=50))
    res = analytic.evaluate(sc)
    assert ("N", "u_turn") not in {(m.from_approach, m.turn) for m in res.movements}
    assert any("N:u_turn blocked by median barrier" in w for w in res.warnings)


def test_speed_breaker_delay():
    # L/v_b - L/v_road + 2 s; the road's speed limit (default 40 km/h) is the free speed:
    # 20/(15/3.6) - 20/(40/3.6) + 2 = 4.8 - 1.8 + 2 = 5.0 s on every N movement
    assert analytic.breaker_delay_s(15, 40) == pytest.approx(5.0)
    assert analytic.breaker_delay_s(15, 50) == pytest.approx(5.36)  # 4.8 - 1.44 + 2
    assert analytic.breaker_delay_s(15, 80) == pytest.approx(4.8 - 0.9 + 2)  # faster road, bigger drop: 5.9 s
    assert analytic.breaker_delay_s(30, 20) == 0.0
    brk = Placement(id="s1", type="speed_breaker", road="N", s_m=40, speed_kmh=15)
    base = analytic.evaluate(scenario([]))
    res = analytic.evaluate(scenario([brk]))
    for t in ("left", "through", "right"):
        assert mv(res, "N", t).delay_s - mv(base, "N", t).delay_s == pytest.approx(5.0)
    fast = scenario([brk])
    fast.approaches[0].speed_kmh = 80
    res80 = analytic.evaluate(fast)
    assert mv(res80, "N", "through").delay_s - mv(base, "N", "through").delay_s == pytest.approx(5.9)
    assert mv(res, "E", "through").delay_s == pytest.approx(mv(base, "E", "through").delay_s)
    assert any("Speed breaker on N" in n for n in res.notes)


def test_kerb_railing_has_no_effect():
    base = analytic.evaluate(scenario([]))
    res = analytic.evaluate(scenario([Placement(id="k1", type="kerb_railing", road="N", s_m=10, length_m=30)]))
    assert res.avg_delay_s == pytest.approx(base.avg_delay_s) and res.notes == []


def test_bus_stop_cuts_roundabout_entry_capacity():
    stop = Placement(id="b1", type="bus_stop", road="N", s_m=25, stop_share={"bus": 1.0, "car": 0.05})
    ctl = Control(type="roundabout", circulating_lanes=2)
    base = analytic.evaluate(scenario([], control=ctl))
    res = analytic.evaluate(scenario([stop], control=ctl))
    assert cap_ratio(res, base, "N", "through") == pytest.approx(0.712)


def test_objects_with_auto_timing_run():
    stop = Placement(id="b1", type="bus_stop", road="N", s_m=25)
    sc = scenario([stop])
    sc.control.auto_timing = True
    assert analytic.evaluate(sc).signal_timing is not None
    assert analytic.webster_timing(sc).cycle_s > 0
