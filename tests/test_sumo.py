"""Tests for the SUMO engine: XML generation always runs; the end-to-end run needs SUMO."""

from __future__ import annotations

import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

from imvt.engine import sumo
from imvt.models import (
    Approach,
    Control,
    Movement,
    MovementRef,
    Placement,
    Scenario,
    SignalPhase,
)

ARMS = [("N", 0), ("E", 90), ("S", 180), ("W", 270)]
SPLIT = [("left", 0.2), ("through", 0.6), ("right", 0.2)]


def make(control_type="signal", vol=400.0, **kw) -> Scenario:
    approaches = [Approach(id=i, bearing_deg=b, lanes=2, exit_lanes=2) for i, b in ARMS]
    movements = [
        Movement(from_approach=i, turn=t, volume_vph=vol * f) for i, _ in ARMS for t, f in SPLIT
    ]
    phases = [
        SignalPhase(
            name=name,
            green_s=30,
            movements=[MovementRef(from_approach=i, turn=t) for i in arms for t, _ in SPLIT],
        )
        for name, arms in (("NS", "NS"), ("EW", "EW"))
    ]
    return Scenario(
        approaches=approaches,
        movements=movements,
        control=Control(type=control_type, phases=phases, amber_s=3, all_red_s=2),
        **kw,
    )


def root(path: Path) -> ET.Element:
    return ET.parse(path).getroot()


def test_files_written_and_counts(tmp_path):
    f = sumo.build_files(make(), tmp_path)
    for key in ("nod", "edg", "con", "tll", "rou", "sumocfg"):
        assert f[key].exists(), key
    nodes = root(f["nod"]).findall("node")
    assert len(nodes) == 5  # centre + 4 arms
    centre = next(n for n in nodes if n.get("id") == "C")
    assert centre.get("type") == "traffic_light"
    edges = {e.get("id"): e for e in root(f["edg"]).findall("edge")}
    assert len(edges) == 8
    assert edges["in_N"].get("numLanes") == "2"
    assert edges["in_N"].get("from") == "n_N" and edges["in_N"].get("to") == "C"
    assert edges["out_N"].get("from") == "C"


def test_edge_lane_counts_follow_approach():
    sc = make()
    sc.approaches[0].lanes = 3
    sc.approaches[0].exit_lanes = 1
    sc.approaches[1].exit_only = True
    sc.approaches[1].lanes = 0
    sc.movements = [m for m in sc.movements if m.from_approach != "E"]
    import tempfile

    with tempfile.TemporaryDirectory() as d:
        f = sumo.build_files(sc, Path(d))
        edges = {e.get("id"): e.get("numLanes") for e in root(f["edg"]).findall("edge")}
    assert edges["in_N"] == "3" and edges["out_N"] == "1"
    assert "in_E" not in edges and "out_E" in edges


def test_banned_and_grade_separated_have_no_connections(tmp_path):
    sc = make()
    for m in sc.movements:
        if m.from_approach == "N" and m.turn == "right":
            m.allowed = False
        if m.from_approach == "S" and m.turn == "through":
            m.grade_separated = True
    f = sumo.build_files(sc, tmp_path)
    cons = root(f["con"]).findall("connection")
    pairs = {(c.get("from"), c.get("to")) for c in cons}
    assert ("in_N", "out_W") not in pairs  # N right -> W banned
    assert ("in_S", "out_N") not in pairs  # S through -> N flyover
    assert ("in_N", "out_S") in pairs
    # flows for those movements are absent too
    flows = root(f["rou"]).findall("flow")
    fp = {(x.get("from"), x.get("to")) for x in flows}
    assert ("in_N", "out_W") not in fp and ("in_S", "out_N") not in fp


def test_flows_sum_to_volumes(tmp_path):
    sc = make(vol=500.0)
    f = sumo.build_files(sc, tmp_path)
    total: dict[tuple[str, str], float] = {}
    for x in root(f["rou"]).findall("flow"):
        k = (x.get("from"), x.get("to"))
        total[k] = total.get(k, 0.0) + float(x.get("vehsPerHour"))
    assert total[("in_N", "out_S")] == pytest.approx(300.0, rel=1e-6)
    assert total[("in_N", "out_E")] == pytest.approx(100.0, rel=1e-6)
    assert sum(total.values()) == pytest.approx(500.0 * 4, rel=1e-6)


def test_vtypes_for_mix(tmp_path):
    f = sumo.build_files(make(), tmp_path)
    vt = {v.get("id"): v for v in root(f["rou"]).findall("vType")}
    assert set(vt) == {"two_wheeler", "auto", "car", "taxi", "bus", "truck", "bicycle"}
    assert vt["taxi"].get("vClass") == "passenger" and vt["taxi"].get("length") == "4.3"
    assert vt["taxi"].get("color") and vt["taxi"].get("color") != vt["car"].get("color")
    assert vt["two_wheeler"].get("vClass") == "motorcycle"
    assert vt["car"].get("vClass") == "passenger"
    assert vt["bus"].get("vClass") == "bus" and vt["truck"].get("vClass") == "truck"
    assert vt["bicycle"].get("vClass") == "bicycle"
    assert float(vt["two_wheeler"].get("length")) < float(vt["car"].get("length"))


def test_vtypes_only_for_nonzero_mix(tmp_path):
    sc = make(vehicle_mix={"car": 0.5, "two_wheeler": 0.5})
    f = sumo.build_files(sc, tmp_path)
    assert {v.get("id") for v in root(f["rou"]).findall("vType")} == {"car", "two_wheeler"}


def test_tllogic_phases(tmp_path):
    f = sumo.build_files(make(), tmp_path)
    logic = root(f["tll"]).find("tlLogic")
    assert logic is not None and logic.get("type") == "static"
    phases = logic.findall("phase")
    # 2 phases x (green, amber, all-red)
    assert [float(p.get("duration")) for p in phases] == [30, 3, 2, 30, 3, 2]
    n = len(phases[0].get("state"))
    assert n == len(root(f["con"]).findall("connection"))
    assert all(len(p.get("state")) == n for p in phases)
    assert "G" in phases[0].get("state") and "y" in phases[1].get("state")
    assert set(phases[2].get("state")) == {"r"}
    # opposing phases never green together
    assert not any(a == "G" and b == "G" for a, b in zip(phases[0].get("state"), phases[3].get("state"), strict=True))


def test_no_allred_no_amber_skips_phases(tmp_path):
    sc = make()
    sc.control.amber_s = 0
    sc.control.all_red_s = 0
    f = sumo.build_files(sc, tmp_path)
    assert len(root(f["tll"]).find("tlLogic").findall("phase")) == 2


def test_unserved_movement_raises(tmp_path):
    sc = make()
    sc.control.phases = sc.control.phases[:1]
    with pytest.raises(ValueError, match="not served"):
        sumo.build_files(sc, tmp_path)


def test_free_left_is_a_permissive_connection_without_slip_edge(tmp_path):
    sc = make()
    sc.approaches[0].free_left = True
    f = sumo.build_files(sc, tmp_path)
    cons = root(f["con"]).findall("connection")
    free = [c for c in cons if c.get("from") == "in_N" and c.get("to") == "out_E"]
    assert len(free) == 1 and free[0].get("pass") is None  # it yields to conflicting streams
    assert all(c.get("pass") is None for c in cons)
    idx = int(free[0].get("linkIndex"))
    for p in root(f["tll"]).find("tlLogic").findall("phase"):
        assert p.get("state")[idx] == "g"  # permissive green in every phase (green, amber, all-red)
    # exactly the normal edges: in_/out_ per road, nothing extra for a slip road
    assert {e.get("id") for e in root(f["edg"]).findall("edge")} == {f"{d}_{a}" for d in ("in", "out") for a in "NESW"}
    # the kerbside lane (SUMO lane 1 of 2) is shared with through traffic, so through traffic can block the left
    n_lanes = {(c.get("from"), c.get("to")): c.get("fromLane") for c in cons}
    assert n_lanes[("in_N", "out_E")] == "1"
    assert any(c.get("from") == "in_N" and c.get("to") == "out_S" and c.get("fromLane") == "1" for c in cons)
    assert any("no slip road" in n for n in sumo._layout(sc).notes)


def test_kerb_lane_left_only_connects_only_to_the_left(tmp_path):
    for free in (True, False):
        sc = make()
        sc.approaches[0].kerb_lane_left_only = True
        sc.approaches[0].free_left = free
        f = sumo.build_files(sc, tmp_path / str(free))
        from_n = [c for c in root(f["con"]).findall("connection") if c.get("from") == "in_N"]
        kerb = [c for c in from_n if c.get("fromLane") == "1"]
        assert {c.get("to") for c in kerb} == {"out_E"}, free  # left only (E is N's left turn)
        assert {c.get("to") for c in from_n if c.get("fromLane") == "0"} == {"out_S", "out_W"}
        assert any("only to the left turn" in n for n in sumo._layout(sc).notes)


def test_road_speed_limit_is_the_edge_speed(tmp_path):
    sc = make()
    sc.approaches[0].speed_kmh = 80
    sc.approaches[1].speed_kmh = 20
    f = sumo.build_files(sc, tmp_path)
    edges = {e.get("id"): float(e.get("speed")) for e in root(f["edg"]).findall("edge")}
    assert edges["in_N"] == pytest.approx(80 / 3.6, abs=1e-3) and edges["out_N"] == pytest.approx(80 / 3.6, abs=1e-3)
    assert edges["in_E"] == pytest.approx(20 / 3.6, abs=1e-3)
    assert edges["in_S"] == pytest.approx(40 / 3.6, abs=1e-3)  # the default limit
    vt = {v.get("id"): float(v.get("maxSpeed")) for v in root(f["rou"]).findall("vType")}
    assert vt["car"] == pytest.approx(120 / 3.6, abs=0.01) and vt["two_wheeler"] == pytest.approx(25.0)
    assert vt["auto"] == pytest.approx(50 / 3.6, abs=0.01) and vt["bus"] == pytest.approx(80 / 3.6, abs=0.01)
    assert vt["truck"] == pytest.approx(70 / 3.6, abs=0.01) and vt["bicycle"] < 6


def test_uncontrolled_and_roundabout_nodes(tmp_path):
    f = sumo.build_files(make("uncontrolled"), tmp_path / "u")
    assert root(f["nod"]).find("node[@id='C']").get("type") == "right_before_left"
    assert root(f["tll"]).find("tlLogic") is None
    assert all(c.get("tl") is None for c in root(f["con"]).findall("connection"))
    f = sumo.build_files(make("roundabout"), tmp_path / "r")
    # v0.13: a real ring (no centre node): one ring node per road and a <roundabout> element
    assert root(f["nod"]).find("node[@id='C']") is None
    ring_nodes = {n.get("id") for n in root(f["nod"]).findall("node") if n.get("id", "").startswith("R_")}
    assert ring_nodes == {"R_N", "R_E", "R_S", "R_W"}
    assert root(f["edg"]).find("roundabout") is not None


def test_sumocfg_has_seed_and_resolution(tmp_path):
    f = sumo.build_files(make(), tmp_path, sim_seconds=600, seed=7)
    cfg = root(f["sumocfg"])
    assert cfg.find("random_number/seed").get("value") == "7"
    assert cfg.find("processing/lateral-resolution").get("value") == "0.8"
    assert cfg.find("time/end").get("value") == "600"


def test_evaluate_without_sumo_raises(monkeypatch):
    monkeypatch.setattr(sumo, "is_available", lambda: False)
    with pytest.raises(RuntimeError):
        sumo.evaluate(make())


def test_is_available_uses_sumo_home(monkeypatch, tmp_path):
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.setenv("SUMO_HOME", str(tmp_path / "nope"))
    assert sumo.is_available() is False
    (tmp_path / "bin").mkdir()
    for n in ("sumo", "netconvert"):
        p = tmp_path / "bin" / n
        p.write_text("#!/bin/sh\n")
        p.chmod(0o755)
    monkeypatch.setenv("SUMO_HOME", str(tmp_path))
    assert sumo.is_available() is True


needs_sumo = pytest.mark.skipif(not sumo.is_available(), reason="SUMO not installed")


@needs_sumo
def test_end_to_end_signal():
    sc = make(vol=400.0)
    for m in sc.movements:
        if m.from_approach == "S" and m.turn == "through":
            m.grade_separated = True
    res = sumo.evaluate(sc, sim_seconds=900, seed=1)
    assert res.engine == "sumo"
    assert res.signal_timing is not None and res.signal_timing.cycle_s == pytest.approx(70)
    assert res.avg_delay_s > 0 and res.throughput_vph > 0
    simulated = [m for m in res.movements if not m.grade_separated]
    assert all(m.delay_s > 0 for m in simulated)
    gs = [m for m in res.movements if m.grade_separated]
    assert len(gs) == 1 and gs[0].delay_s == 5.0
    assert {a.approach for a in res.approaches} == {"N", "E", "S", "W"}
    # deterministic for a given seed
    again = sumo.evaluate(sc, sim_seconds=900, seed=1)
    assert again.avg_delay_s == pytest.approx(res.avg_delay_s)


@needs_sumo
@pytest.mark.parametrize("ctype", ["uncontrolled", "roundabout"])
def test_end_to_end_unsignalised(ctype):
    res = sumo.evaluate(make(ctype, vol=150.0), sim_seconds=600, seed=3)
    assert res.engine == "sumo" and res.signal_timing is None
    assert res.warnings and res.throughput_vph > 0


CURVED_N = [(0.0, 50.0), (60.62, 85.0)]  # 60 degree bend 50 m out, arm end 120 m along the way


def test_curved_arm_edge_shape_and_node(tmp_path):
    sc = make()
    sc.approaches[0].shape = list(CURVED_N)  # N arm
    f = sumo.build_files(sc, tmp_path)
    edges = {e.get("id"): e for e in root(f["edg"]).findall("edge")}
    assert edges["out_N"].get("shape") == "0.000,0.000 0.000,50.000 60.620,85.000"
    assert edges["in_N"].get("shape") == "60.620,85.000 0.000,50.000 0.000,0.000"
    assert "shape" not in edges["out_E"].attrib and "shape" not in edges["in_E"].attrib
    nodes = {n.get("id"): n for n in root(f["nod"]).findall("node")}
    assert (float(nodes["n_N"].get("x")), float(nodes["n_N"].get("y"))) == pytest.approx((60.62, 85.0))
    assert (float(nodes["n_E"].get("x")), float(nodes["n_E"].get("y"))) == pytest.approx((120.0, 0.0), abs=1e-6)


def test_straight_scenario_has_no_shape_attributes(tmp_path):
    f = sumo.build_files(make(), tmp_path)
    for e in root(f["edg"]).findall("edge"):
        assert "shape" not in e.attrib


@needs_sumo
def test_end_to_end_curved_arm():
    sc = make(vol=300.0)
    sc.approaches[0].shape = list(CURVED_N)
    res = sumo.evaluate(sc, sim_seconds=900, seed=5)
    assert res.engine == "sumo"
    assert res.throughput_vph > 0 and res.avg_delay_s >= 0
    assert {a.approach for a in res.approaches} == {"N", "E", "S", "W"}
    assert not any("shape" in w.lower() for w in res.warnings)


# ---------------------------------------------------------------------------
# built objects (v0.7)
# ---------------------------------------------------------------------------
def stop_obj(**kw) -> Placement:
    return Placement(**{"id": "b1", "type": "bus_stop", "road": "N", "s_m": 40, **kw})


def n_delay(res) -> float:
    return next(a.delay_s for a in res.approaches if a.approach == "N")


def mean_n_delay(objects, seeds=(1, 2, 3), vol=450.0, **kw) -> float:
    vals = []
    for seed in seeds:
        sc = make(vol=vol)
        sc.objects = objects
        vals.append(n_delay(sumo.evaluate(sc, sim_seconds=900, seed=seed, **kw)))
    return sum(vals) / len(vals)


def test_kerbside_stop_files_and_stopping_flows(tmp_path):
    sc = make(vol=500.0)
    sc.objects = [stop_obj(s_m=25, buses_per_hour=40)]
    f = sumo.build_files(sc, tmp_path)
    bs = root(f["add"]).findall("busStop")
    assert len(bs) == 1 and bs[0].get("id") == "bs_b1"
    assert bs[0].get("lane") == "in_N_1"  # kerbside = left-most lane (left-hand traffic)
    assert float(bs[0].get("endPos")) == -25.0  # 25 m before the end of the lane (the junction mouth)
    assert root(f["sumocfg"]).find("input/additional-files") is not None
    flows = root(f["rou"]).findall("flow")
    from_n = [x for x in flows if x.get("from") == "in_N"]
    stopping = [x for x in from_n if x.find("stop") is not None]
    assert stopping and all(x.find("stop").get("busStop") == "bs_b1" for x in stopping)
    assert all(x.find("stop") is None for x in flows if x.get("from") != "in_N")

    def rate(cls, stops):
        return sum(
            float(x.get("vehsPerHour")) for x in from_n
            if x.get("type") == cls and (x.find("stop") is not None) == stops
        )

    # buses: 40 explicit buses/h, share 1.0 -> all stop, dwell 30 s, none run past
    assert rate("bus", True) == pytest.approx(40.0) and rate("bus", False) == pytest.approx(0.0)
    assert {x.find("stop").get("duration") for x in stopping if x.get("type") == "bus"} == {"30"}
    # cars: 500 veh/h x 0.21 = 105 car/h; 5% stop, dwell 20 s
    assert rate("car", True) == pytest.approx(105 * 0.05) and rate("car", False) == pytest.approx(105 * 0.95)
    # the same vehicles in total, stopping or not
    assert rate("car", True) + rate("car", False) == pytest.approx(105.0)


def test_bay_stop_widens_road_and_uses_extra_lane(tmp_path):
    sc = make()
    sc.objects = [stop_obj(s_m=40, stop_kind="bay")]
    f = sumo.build_files(sc, tmp_path)
    edges = {e.get("id"): e for e in root(f["edg"]).findall("edge")}
    wide = [e for e in edges.values() if e.get("id").startswith("in_N") and e.get("numLanes") == "3"]
    assert len(wide) == 1
    bs = root(f["add"]).find("busStop")
    assert bs.get("lane") == f"{wide[0].get('id')}_2"  # the extra kerbside lane
    # flows start on the far segment and end on the centre edge's exit
    flows = [x for x in root(f["rou"]).findall("flow") if x.get("from").startswith("in_N")]
    assert {x.get("from") for x in flows} == {"in_N_u2"}
    assert edges["in_N"].get("numLanes") == "2"


def test_lane_closure_splits_the_edge_and_disallows_lanes(tmp_path):
    sc = make()
    sc.objects = [Placement(id="c1", type="barricade", road="N", s_m=30, length_m=60, lanes=[0])]
    f = sumo.build_files(sc, tmp_path)
    edges = {e.get("id"): e for e in root(f["edg"]).findall("edge")}
    assert {"in_N", "in_N_u1", "in_N_u2", "out_N", "out_N_u1", "out_N_u2"} <= set(edges)
    closed = [e for e in edges.values() if e.find("lane") is not None]
    assert [e.get("id") for e in closed] == ["in_N_u1"]  # only the entry segment 30-90 m out
    lane = closed[0].find("lane")
    assert lane.get("disallow") == "all" and lane.get("index") == "1"  # kerbside = SUMO lane n - 1
    nodes = {n.get("id"): n for n in root(f["nod"]).findall("node")}
    assert float(nodes["x_N_1"].get("y")) == pytest.approx(30 + sumo.MOUTH_M)
    assert float(nodes["x_N_2"].get("y")) == pytest.approx(90 + sumo.MOUTH_M)
    # flows run over the whole chain
    fl = {(x.get("from"), x.get("to")) for x in root(f["rou"]).findall("flow") if x.get("from").startswith("in_N")}
    assert {a for a, _ in fl} == {"in_N_u2"}


def test_speed_breaker_is_an_edge_segment_speed(tmp_path):
    sc = make()
    sc.objects = [Placement(id="s1", type="speed_breaker", road="N", s_m=40, speed_kmh=18)]
    f = sumo.build_files(sc, tmp_path)
    edges = {e.get("id"): e for e in root(f["edg"]).findall("edge")}
    slow = [e for e in edges.values() if float(e.get("speed")) < 10.0]
    assert [e.get("id") for e in slow] == ["in_N_u1"] and float(slow[0].get("speed")) == pytest.approx(5.0)
    nodes = {n.get("id"): n for n in root(f["nod"]).findall("node")}
    assert float(nodes["x_N_2"].get("y")) - float(nodes["x_N_1"].get("y")) == pytest.approx(20.0)  # +-10 m


def test_median_barrier_removes_connections(tmp_path):
    sc = make()
    sc.objects = [Placement(id="m1", type="median_barrier", road="N", s_m=30, length_m=50)]
    f = sumo.build_files(sc, tmp_path)
    pairs = {(c.get("from"), c.get("to")) for c in root(f["con"]).findall("connection")}
    assert ("in_N", "out_W") not in pairs  # N right-turn
    assert ("in_E", "out_N") not in pairs  # E right-turn into N, across the median
    assert {("in_N", "out_S"), ("in_N", "out_E"), ("in_S", "out_N"), ("in_W", "out_S")} <= pairs
    fp = {(x.get("from"), x.get("to")) for x in root(f["rou"]).findall("flow")}
    assert ("in_N", "out_W") not in fp and ("in_E", "out_N") not in fp


def test_kerb_railing_changes_nothing(tmp_path):
    base = sumo.build_files(make(), tmp_path / "a")
    sc = make()
    sc.objects = [Placement(id="k1", type="kerb_railing", road="N", s_m=20, length_m=30)]
    with_obj = sumo.build_files(sc, tmp_path / "b")
    for key in ("edg", "con", "rou", "nod"):
        assert base[key].read_text() == with_obj[key].read_text()


def test_curved_arm_with_closure_slices_the_shape(tmp_path):
    sc = make()
    sc.approaches[0].shape = list(CURVED_N)
    sc.objects = [Placement(id="c1", type="barricade", road="N", s_m=60, length_m=30, lanes=[0])]
    f = sumo.build_files(sc, tmp_path)
    edges = {e.get("id"): e for e in root(f["edg"]).findall("edge")}
    assert all(edges[k].get("shape") for k in ("in_N", "in_N_u1", "in_N_u2"))
    # the pieces join end to end
    first = edges["in_N_u2"].get("shape").split()
    mid = edges["in_N_u1"].get("shape").split()
    assert first[-1] == mid[0]


@needs_sumo
def test_e2e_kerbside_stop_stops_vehicles_and_adds_delay():
    base = mean_n_delay([])
    stop = [stop_obj(buses_per_hour=60)]
    kerb = mean_n_delay(stop)
    assert kerb > base + 5
    sc = make(vol=450.0)
    sc.objects = stop
    res = sumo.evaluate(sc, sim_seconds=900, seed=1)
    note = next(n for n in res.notes if n.startswith("Bus stop b1 on N:"))
    stopped = int(note.split(":")[1].split()[0])
    # 60 buses/h + about 7 other stopping vehicles/h: roughly 15 buses plus a handful in 900 s
    assert 15 <= stopped <= 40
    assert any("Kerbside bus stop on N (40 m from the stop line)" in n for n in res.notes)


@needs_sumo
def test_e2e_bay_blocks_less_than_kerbside_but_not_nothing():
    seeds = (1, 2, 3, 4, 5, 6)  # the bay/kerb gap is a few seconds, so average more seeds than the other tests
    base = mean_n_delay([], seeds=seeds)
    kerb = mean_n_delay([stop_obj(buses_per_hour=60)], seeds=seeds)
    bay = mean_n_delay([stop_obj(buses_per_hour=60, stop_kind="bay")], seeds=seeds)
    assert base + 3 < bay < kerb


@needs_sumo
def test_e2e_lane_closure_on_split_segment_adds_delay():
    base = mean_n_delay([])
    closed = mean_n_delay([Placement(id="c1", type="barricade", road="N", s_m=30, length_m=60, lanes=[0])])
    assert closed > base + 5


@needs_sumo
def test_e2e_speed_breaker_adds_delay():
    base = mean_n_delay([])
    slow = mean_n_delay([Placement(id="s1", type="speed_breaker", road="N", s_m=40, speed_kmh=15)])
    assert slow > base + 3


@needs_sumo
def test_e2e_median_barrier_bans_turns():
    sc = make(vol=300.0)
    sc.objects = [Placement(id="m1", type="median_barrier", road="N", s_m=30, length_m=50)]
    res = sumo.evaluate(sc, sim_seconds=600, seed=1)
    turns = {(m.from_approach, m.turn) for m in res.movements}
    assert ("N", "right") not in turns and ("E", "right") not in turns
    assert sum("blocked by median barrier" in w for w in res.warnings) == 2
    assert any("Median barrier on N" in n for n in res.notes)
    assert res.throughput_vph > 0


@needs_sumo
def test_e2e_exit_side_stop_and_taxi_flows_run():
    sc = make(vol=300.0)
    sc.objects = [stop_obj(road="S", side="exit", s_m=30)]
    res = sumo.evaluate(sc, sim_seconds=600, seed=2)
    assert res.engine == "sumo" and res.throughput_vph > 0
    assert any(n.startswith("Bus stop b1 on S:") for n in res.notes)
