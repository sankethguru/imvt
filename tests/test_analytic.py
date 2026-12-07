"""Hand-computed checks for the analytic engine."""

from __future__ import annotations

import json
import math

import pytest

from imvt import engine
from imvt.engine import analytic, geometry
from imvt.models import (
    Approach,
    Control,
    Movement,
    MovementRef,
    Scenario,
    SignalPhase,
)

CARS = {"car": 1.0}  # 1 PCU per vehicle keeps hand arithmetic simple
BEAR = {"N": 0, "E": 90, "S": 180, "W": 270}


def make(
    vols=None,
    control=None,
    lanes=2,
    approaches_kw=None,
    turns=("left", "through", "right"),
    **kw,
) -> Scenario:
    """Symmetric 4-arm junction; vols maps (approach, turn) -> veh/h."""
    vols = vols or {}
    approaches_kw = approaches_kw or {}
    apps = [
        Approach(id=i, bearing_deg=b, **{"lanes": lanes, **approaches_kw.get(i, {})}) for i, b in BEAR.items()
    ]
    default = {"left": 100, "through": 400, "right": 100}
    movs = [
        Movement(from_approach=i, turn=t, volume_vph=vols.get((i, t), default[t]))
        for i in BEAR
        for t in turns
    ]
    if control is None:
        control = two_phase()
    return Scenario(
        approaches=apps, movements=movs, control=control, vehicle_mix=CARS, pcu_factors={"car": 1.0}, **kw
    )


def two_phase(g_ns=30.0, g_ew=30.0, **kw) -> Control:
    def refs(ids):
        return [MovementRef(from_approach=i, turn=t) for i in ids for t in ("left", "through", "right")]

    return Control(
        type="signal",
        phases=[
            SignalPhase(name="NS", green_s=g_ns, movements=refs("NS")),
            SignalPhase(name="EW", green_s=g_ew, movements=refs("EW")),
        ],
        amber_s=3,
        all_red_s=2,
        **kw,
    )


def mv(res, a, t):
    return next(m for m in res.movements if m.from_approach == a and m.turn == t)


# ---------------------------------------------------------------- numeric
def test_symmetric_signal_hand_computed():
    res = analytic.evaluate(make())
    cycle = 2 * (30 + 3 + 2)
    g = 30 + 3 - 2
    sat = 525 * 3.5
    V = 600.0
    T = 0.25
    for turn, f in (("through", 1.0), ("left", 0.9), ("right", 0.85)):
        v = {"through": 400, "left": 100, "right": 100}[turn]
        share = 2 * v / V
        c = sat * f * share * g / cycle
        x = v / c
        d1 = 0.5 * cycle * (1 - g / cycle) ** 2 / (1 - min(1, x) * g / cycle)
        d2 = 900 * T * ((x - 1) + math.sqrt((x - 1) ** 2 + 8 * 0.5 * 1 * x / (c * T)))
        r = mv(res, "N", turn)
        assert r.capacity_pcu == pytest.approx(c, rel=1e-9)
        assert r.v_c == pytest.approx(x, rel=1e-9)
        assert r.delay_s == pytest.approx(d1 + d2, rel=1e-9)
        assert r.queue_m == pytest.approx(v * (d1 + d2) / 3600 * 6.0 / max(share, 1), rel=1e-9)
    assert res.signal_timing.cycle_s == cycle
    assert res.signal_timing.greens_s == [30, 30]
    # symmetric: every approach has the same delay, overall = approach delay
    assert res.avg_delay_s == pytest.approx(res.approaches[0].delay_s)
    assert res.los in "ABCDEF"


def test_pcu_conversion_uses_mix():
    s = make()
    s.vehicle_mix = {"two_wheeler": 1.0}
    s.pcu_factors = {"two_wheeler": 0.5}
    r = analytic.evaluate(s)
    assert mv(r, "N", "through").volume_pcu == pytest.approx(200)


# ---------------------------------------------------------------- LOS
@pytest.mark.parametrize(
    "delay,exp",
    [(10, "A"), (10.01, "B"), (20, "B"), (35, "C"), (55, "D"), (80, "E"), (80.01, "F")],
)
def test_los_signal_boundaries(delay, exp):
    assert analytic._los(delay, 0.5, analytic.LOS_SIGNAL) == exp


@pytest.mark.parametrize(
    "delay,exp", [(10, "A"), (15, "B"), (25, "C"), (35, "D"), (50, "E"), (50.1, "F")]
)
def test_los_unsignalized_boundaries(delay, exp):
    assert analytic._los(delay, 0.5, analytic.LOS_UNSIG) == exp


def test_oversaturated_is_F():
    s = make(vols={("N", "through"): 3000})
    r = analytic.evaluate(s)
    m = mv(r, "N", "through")
    assert m.v_c > 1
    assert m.los == "F"
    assert any("oversaturated" in w for w in r.warnings)


# ---------------------------------------------------------------- design edits
def test_banned_turn_removed():
    s = make()
    for m in s.movements:
        if m.from_approach == "N" and m.turn == "right":
            m.allowed = False
    r = analytic.evaluate(s)
    assert not any(m.from_approach == "N" and m.turn == "right" for m in r.movements)
    # remaining N movements split the lanes over V=500
    assert mv(r, "N", "through").capacity_pcu == pytest.approx(
        525 * 3.5 * (2 * 400 / 500) * 31 / 70
    )


def test_adding_lane_lowers_vc():
    base = analytic.evaluate(make(lanes=2))
    more = analytic.evaluate(make(lanes=3))
    assert mv(more, "N", "through").v_c < mv(base, "N", "through").v_c
    assert more.worst_v_c < base.worst_v_c


def test_free_left_reduces_left_delay():
    base = analytic.evaluate(make())
    s = make(approaches_kw={"N": {"free_left": True}})
    r = analytic.evaluate(s)
    left = mv(r, "N", "left")
    # merge capacity 1800 exp(-500/1800) = 1363.4 (v_conf = W through 400 + S right 100), blocking p = 5/7 x 39/70
    # = 0.398, so c = 1363.4 x 0.602 = 820.8 PCU/h (details in tests/test_free_left.py)
    assert left.capacity_pcu == pytest.approx(820.8, abs=0.1)
    assert left.delay_s < mv(base, "N", "left").delay_s
    # through movement now gets all lanes: V = 500
    assert mv(r, "N", "through").capacity_pcu == pytest.approx(525 * 3.5 * (2 * 400 / 500) * 31 / 70)
    assert r.avg_delay_s < base.avg_delay_s


def test_grade_separate_heaviest_through():
    vols = {("N", "through"): 900, ("S", "through"): 300}
    base = analytic.evaluate(make(vols=vols))
    s = make(vols=vols)
    heavy = next(m for m in s.movements if (m.from_approach, m.turn) == ("N", "through"))
    heavy.grade_separated = True
    r = analytic.evaluate(s)
    g = mv(r, "N", "through")
    assert g.grade_separated and g.delay_s == 5 and g.capacity_pcu == 3600 and g.los == "A"
    assert r.avg_delay_s < base.avg_delay_s


# ---------------------------------------------------------------- timing
def test_auto_timing_reduces_delay_and_cycle_bounds():
    vols = {("N", "through"): 700, ("S", "through"): 700, ("E", "through"): 150, ("W", "through"): 150}
    bad = make(vols=vols, control=two_phase(g_ns=10, g_ew=80))
    auto = make(vols=vols, control=two_phase(g_ns=10, g_ew=80, auto_timing=True))
    rb, ra = analytic.evaluate(bad), analytic.evaluate(auto)
    assert 40 <= ra.signal_timing.cycle_s <= 180
    assert ra.avg_delay_s < rb.avg_delay_s
    # NS has the larger critical ratio, so gets more green
    g = ra.signal_timing.greens_s
    assert g[0] > g[1] >= 7
    wt = analytic.webster_timing(bad)
    assert wt.greens_s == pytest.approx(g)
    assert wt.cycle_s == pytest.approx(ra.signal_timing.cycle_s)


def test_webster_hand_computed():
    s = make()
    # y per phase: V/(S*lanes*f)? use movement ratios v/(S f share): through 400/(1837.5*1*1.3333)
    y_t = 400 / (525 * 3.5 * (2 * 400 / 600))
    y_l = 100 / (525 * 3.5 * 0.9 * (2 * 100 / 600))
    y_r = 100 / (525 * 3.5 * 0.85 * (2 * 100 / 600))
    y = max(y_t, y_l, y_r)
    big_l = 2 * (2 + 2)
    c0 = max(40, (1.5 * big_l + 5) / (1 - 2 * y))
    t = analytic.webster_timing(s)
    assert t.cycle_s == pytest.approx(c0)
    # symmetric phases: equal greens; green = eff + 2 - amber
    assert t.greens_s[0] == pytest.approx((c0 - big_l) / 2 + 2 - 3)


def test_webster_saturated_caps_cycle():
    s = make(vols={(a, "through"): 3000 for a in BEAR}, control=two_phase(auto_timing=True))
    r = analytic.evaluate(s)
    assert r.signal_timing.cycle_s == pytest.approx(180)
    assert any("Y=" in w for w in r.warnings)


def test_unserved_movement_raises():
    s = make()
    s.control.phases[1].movements = s.control.phases[1].movements[:-1]  # drop W right
    with pytest.raises(ValueError, match="not served by any phase"):
        analytic.evaluate(s)


# ---------------------------------------------------------------- roundabout
def _rb(lanes=1, circ=1):
    return make(lanes=lanes, control=Control(type="roundabout", circulating_lanes=circ))


def test_roundabout_uses_passes_in_front_of():
    s = _rb()
    r = analytic.evaluate(s)
    for entry in "NESW":
        v_c = sum(
            m.volume_vph
            for m in s.movements
            if m.from_approach != entry
            and geometry.passes_in_front_of(
                s, m.from_approach, geometry.destination(s, m.from_approach, m.turn), entry
            )
        )
        cap = 1380 * math.exp(-1.02e-3 * v_c)
        x = 600 / cap
        t = mv(r, entry, "through")
        assert t.v_c == pytest.approx(x)
        assert t.capacity_pcu == pytest.approx(cap * 400 / 600)
        tt = 3600 / cap
        d = tt + 900 * 0.25 * ((x - 1) + math.sqrt((x - 1) ** 2 + tt * x / (450 * 0.25))) + 5 * min(x, 1)
        assert t.delay_s == pytest.approx(d)


def test_roundabout_geometry_is_what_drives_circulating_flow(monkeypatch):
    monkeypatch.setattr(analytic.geometry, "passes_in_front_of", lambda *a, **k: False)
    r = analytic.evaluate(_rb())
    assert mv(r, "N", "through").capacity_pcu == pytest.approx(1380 * 400 / 600)


def test_roundabout_two_lane_formula():
    s = _rb(lanes=2, circ=2)
    r = analytic.evaluate(s)
    n = mv(r, "N", "through")
    assert n.capacity_pcu > 0
    # circulating_lanes=1 forces the 1-lane formula even with 2 entry lanes
    r1 = analytic.evaluate(_rb(lanes=2, circ=1))
    assert mv(r1, "N", "through").capacity_pcu < n.capacity_pcu


# ---------------------------------------------------------------- uncontrolled
def test_uncontrolled_crude_with_warning():
    s = make(control=Control(type="uncontrolled"))
    r = analytic.evaluate(s)
    v_c = 0.5 * 1800
    cap = 1200 * math.exp(-1.1e-3 * v_c) * 2
    assert mv(r, "N", "through").v_c == pytest.approx(600 / cap)
    assert any("crude" in w for w in r.warnings)


# ---------------------------------------------------------------- safety
@pytest.mark.parametrize("ctype", ["signal", "roundabout", "uncontrolled"])
def test_zero_volume_json_safe(ctype):
    ctl = two_phase() if ctype == "signal" else Control(type=ctype)
    s = make(vols={(a, t): 0 for a in BEAR for t in ("left", "through", "right")}, control=ctl)
    r = analytic.evaluate(s)
    assert r.avg_delay_s == 0 and r.worst_v_c == 0 and r.los == "A"
    text = r.model_dump_json()
    json.loads(text)
    json.dumps(r.model_dump(), allow_nan=False)
    assert all(m.los == "A" and m.delay_s == 0 for m in r.movements)


def test_no_lanes_is_capped_not_inf():
    s = make(approaches_kw={"N": {"lanes": 0}})
    r = analytic.evaluate(s)
    m = mv(r, "N", "through")
    assert m.v_c == 9.99 and m.delay_s == 3600 and m.los == "F"
    json.dumps(r.model_dump(), allow_nan=False)


def test_missing_destination_warns():
    s = Scenario(
        approaches=[
            Approach(id="N", bearing_deg=0),
            Approach(id="E", bearing_deg=90),
            Approach(id="W", bearing_deg=270),
        ],
        movements=[Movement(from_approach="E", turn="through", volume_vph=100)],
        control=Control(
            type="signal",
            phases=[SignalPhase(green_s=30, movements=[MovementRef(from_approach="E", turn="through")])],
        ),
    )
    r = analytic.evaluate(s)
    assert r.movements[0].to_approach == "W"
    s.movements.append(Movement(from_approach="N", turn="through", volume_vph=10))
    r = analytic.evaluate(s)
    assert not any(m.from_approach == "N" and m.turn == "through" and m.to_approach is None for m in r.movements)


# ---------------------------------------------------------------- engine package
def test_compare_deltas_and_summary():
    vols = {("N", "through"): 700, ("S", "through"): 700}
    base = make(control=two_phase(g_ns=10, g_ew=80), vols=vols)
    prop = make(control=two_phase(g_ns=10, g_ew=80, auto_timing=True), vols=vols)
    c = engine.compare(base, prop)
    assert c.delta_avg_delay_s == pytest.approx(c.proposed.avg_delay_s - c.baseline.avg_delay_s)
    assert c.delta_avg_delay_s < 0
    assert c.delta_avg_delay_pct == pytest.approx(100 * c.delta_avg_delay_s / c.baseline.avg_delay_s)
    assert c.delta_total_delay_veh_h == pytest.approx(
        c.proposed.total_delay_veh_h - c.baseline.total_delay_veh_h
    )
    assert c.delta_worst_v_c == pytest.approx(c.proposed.worst_v_c - c.baseline.worst_v_c)
    assert "cuts average delay from" in c.summary and "−" in c.summary and "LOS" in c.summary


def test_compare_zero_baseline_pct_none_and_worse():
    zero = make(vols={(a, t): 0 for a in BEAR for t in ("left", "through", "right")})
    c = engine.compare(zero, make())
    assert c.delta_avg_delay_pct is None
    assert c.delta_avg_delay_s > 0
    assert "raises average delay" in c.summary
    assert "worsens A" in c.summary


def test_summary_text_format():
    c = engine.compare(make(), make())
    assert "unchanged" in c.summary and "LOS stays" in c.summary


def test_dispatcher_unknown_engine():
    with pytest.raises(ValueError):
        engine.evaluate(make(), engine="bogus")  # type: ignore[arg-type]
    assert engine.evaluate(make()).engine == "analytic"


# ---------------------------------------------------------------- v0.5 flyover semantics
def test_flyover_approach_through_is_grade_separated_like_the_flag():
    vols = {("N", "through"): 900, ("S", "through"): 300}
    flagged = make(vols=vols)
    next(m for m in flagged.movements if (m.from_approach, m.turn) == ("N", "through")).grade_separated = True
    viaroad = make(vols=vols)
    next(a for a in viaroad.approaches if a.id == "N").flyover = True
    a, b = analytic.evaluate(flagged), analytic.evaluate(viaroad)
    g = mv(b, "N", "through")
    assert g.grade_separated and g.delay_s == 5 and g.capacity_pcu == 3600 and g.los == "A"
    assert b.avg_delay_s == pytest.approx(a.avg_delay_s)


def test_flyover_road_with_service_roads_routes_turns_to_service_road():
    apps = [
        Approach(id="N", bearing_deg=0, flyover=True),
        Approach(id="S", bearing_deg=180, flyover=True),
        Approach(id="E", bearing_deg=90),
        Approach(id="W", bearing_deg=270),
        Approach(
            id="Nw", bearing_deg=0, role="service", service_of="N", lanes=1, exit_lanes=1, attach_offset_m=(-11, 0)
        ),
    ]
    movs = [
        Movement(from_approach="W", turn="left", volume_vph=300),
        Movement(from_approach="N", turn="through", volume_vph=500),
    ]
    sc = Scenario(approaches=apps, movements=movs, control=Control(type="uncontrolled"), vehicle_mix=CARS,
                  pcu_factors={"car": 1.0})
    res = analytic.evaluate(sc)
    assert mv(res, "W", "left").to_approach == "Nw"
    thr = mv(res, "N", "through")
    assert thr.to_approach == "S" and thr.grade_separated
