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
    assert set(vt) == {"two_wheeler", "auto", "car", "bus", "truck", "bicycle"}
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


def test_free_left_connection_passes(tmp_path):
    sc = make()
    sc.approaches[0].free_left = True
    f = sumo.build_files(sc, tmp_path)
    free = [c for c in root(f["con"]).findall("connection") if c.get("pass") == "true"]
    assert len(free) == 1 and free[0].get("from") == "in_N" and free[0].get("to") == "out_E"
    idx = int(free[0].get("linkIndex"))
    for p in root(f["tll"]).find("tlLogic").findall("phase"):
        assert p.get("state")[idx] == "g"


def test_uncontrolled_and_roundabout_nodes(tmp_path):
    f = sumo.build_files(make("uncontrolled"), tmp_path / "u")
    assert root(f["nod"]).find("node[@id='C']").get("type") == "right_before_left"
    assert root(f["tll"]).find("tlLogic") is None
    assert all(c.get("tl") is None for c in root(f["con"]).findall("connection"))
    f = sumo.build_files(make("roundabout"), tmp_path / "r")
    assert root(f["nod"]).find("node[@id='C']").get("type") == "priority"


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
    assert (float(nodes["n_E"].get("x")), float(nodes["n_E"].get("y"))) == pytest.approx((200.0, 0.0), abs=1e-6)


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
