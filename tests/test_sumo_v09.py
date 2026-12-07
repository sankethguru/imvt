"""v0.9 SUMO: signal state order, free left (permissive, no slip edge), left-only kerb lane, speed limits, 15,000/h."""

from __future__ import annotations

import statistics
import subprocess
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

from imvt.engine import sumo
from imvt.models import Approach, Control, Movement, MovementRef, Scenario, SignalPhase
from tests.test_sumo import make, needs_sumo, root

TURNS = ("left", "through", "right")


def highway(n_vph: float = 15000.0, only_ns: bool = False, limit: float = 80.0, ns_green: float = 60.0) -> Scenario:
    """4-arm signal: N and S main roads (6 entry + 6 exit lanes, 400 m) at ``n_vph`` per direction, E and W 3 lanes
    at 2,000 veh/h; the default two-wheeler-heavy mix."""
    main = [Approach(id=i, bearing_deg=b, lanes=6, exit_lanes=6, speed_kmh=limit, length_m=400)
            for i, b in (("N", 0), ("S", 180))]
    cross = [Approach(id=i, bearing_deg=b, lanes=3, exit_lanes=3, speed_kmh=60, length_m=400)
             for i, b in (("E", 90), ("W", 270))]
    if only_ns:  # N and S through only, one phase that is almost always green
        movs = [Movement(from_approach=i, turn="through", volume_vph=n_vph) for i in "NS"]
        phases = [SignalPhase(name="NS", green_s=ns_green,
                              movements=[MovementRef(from_approach=i, turn="through") for i in "NS"])]
        return Scenario(approaches=main, movements=movs, control=Control(type="signal", phases=phases))
    movs = [Movement(from_approach=i, turn=t, volume_vph=n_vph * f)
            for i in "NS" for t, f in (("left", 0.07), ("through", 0.86), ("right", 0.07))]
    movs += [Movement(from_approach=i, turn=t, volume_vph=2000 * f)
             for i in "EW" for t, f in (("left", 0.1), ("through", 0.8), ("right", 0.1))]
    phases = [SignalPhase(name=name, green_s=g, movements=[MovementRef(from_approach=i, turn=t) for i in arms
                                                           for t in TURNS])
              for name, arms, g in (("NS", "NS", ns_green), ("EW", "EW", 25.0))]
    return Scenario(approaches=main + cross, movements=movs, control=Control(type="signal", phases=phases))


def build_net(sc: Scenario, tmp: Path) -> ET.Element:
    """Write the files, run netconvert and the state re-ordering like ``sumo.evaluate``, return the net root."""
    f = sumo.build_files(sc, tmp)
    _keep, links, _w = sumo._plan(sc)
    subprocess.run(
        ["netconvert", "--node-files", f["nod"].name, "--edge-files", f["edg"].name,
         "--connection-files", f["con"].name, "--output-file", f["net"].name, "--lefthand", "true",
         "--no-warnings", "true", "--tllogic-files", f["tll"].name, "--no-turnarounds", "true"],
        cwd=tmp, check=True, capture_output=True)
    sumo._remap_tl_states(f["net"], sumo._tl_orders({"C": ("", links)}))
    return root(f["net"])


@needs_sumo
def test_signal_states_follow_the_links_netconvert_numbered(tmp_path):
    # netconvert ignores the connections' linkIndex; the phase states must still switch the right links
    net = build_net(make(), tmp_path)
    phases = [p.get("state") for p in net.find("tlLogic").findall("phase")]
    conns = [c for c in net.findall("connection") if c.get("tl")]
    green = phases[0]  # NS phase
    on = {c.get("from")[3:] for c in conns if green[int(c.get("linkIndex"))] in "Gg"}
    off = {c.get("from")[3:] for c in conns if green[int(c.get("linkIndex"))] not in "Gg"}
    assert on == {"N", "S"} and off == {"E", "W"}
    # ... and the second phase serves E and W only
    on2 = {c.get("from")[3:] for c in conns if phases[3][int(c.get("linkIndex"))] in "Gg"}
    assert on2 == {"E", "W"}


@needs_sumo
def test_free_left_state_is_permissive_green_on_the_right_link(tmp_path):
    sc = make()
    sc.approaches[0].free_left = True
    net = build_net(sc, tmp_path)
    conns = [c for c in net.findall("connection") if c.get("tl")]
    free = next(c for c in conns if c.get("from") == "in_N" and c.get("to") == "out_E")
    for p in net.find("tlLogic").findall("phase"):
        assert p.get("state")[int(free.get("linkIndex"))] == "g"
    # no other link is permanently green: in the EW phase every N, S link is red
    ew = net.find("tlLogic").findall("phase")[3].get("state")
    others = [c for c in conns if c.get("from") in ("in_N", "in_S") and c is not free]
    assert all(ew[int(c.get("linkIndex"))] == "r" for c in others)
    # the net has no extra edge for a slip road
    ids = {e.get("id") for e in net.findall("edge") if e.get("function") != "internal"}
    assert ids == {f"{d}_{a}" for d in ("in", "out") for a in "NESW"}


def left_delay(seeds=(1, 2, 3), **kw) -> float:
    """N's left-turn delay with a long red for NS (15 s green of a 100 s cycle), 300 veh/h per movement group."""
    vals = []
    for seed in seeds:
        sc = make(vol=300.0)
        sc.control.phases[0].green_s, sc.control.phases[1].green_s = 15, 60
        for k, v in kw.items():
            setattr(sc.approaches[0], k, v)
        res = sumo.evaluate(sc, sim_seconds=900, seed=seed)
        vals.append(next(m.delay_s for m in res.movements if (m.from_approach, m.turn) == ("N", "left")))
    return sum(vals) / len(vals)


@needs_sumo
def test_e2e_free_left_does_not_wait_for_the_signal():
    # measured with SUMO 1.18, seeds 1-3: signalised 82 s, free left (shared kerb lane) 38 s, free + left-only 13 s
    signalised = left_delay()
    free = left_delay(free_left=True)
    free_lane = left_delay(free_left=True, kerb_lane_left_only=True)
    assert free < 0.75 * signalised
    assert free_lane < free  # no through vehicle ahead in the kerb lane to block it
    assert free_lane < 0.4 * signalised


@needs_sumo
def test_e2e_kerb_lane_left_only_with_a_signalised_left_runs():
    res = sumo.evaluate(_left_only(), sim_seconds=300, seed=3)
    assert any("only to the left turn" in n for n in res.notes)
    assert all(m.delay_s >= 0 for m in res.movements)


def _left_only() -> Scenario:
    sc = make(vol=300.0)
    sc.approaches[0].kerb_lane_left_only = True
    return sc


def trip_speeds(sc: Scenario, sim_seconds: int = 300) -> list[tuple[str, float]]:
    """(vType, mean trip speed in m/s) of every completed trip, read from the tripinfo SUMO wrote."""
    rows: list[tuple[str, float]] = []
    orig = sumo._parse_tripinfo

    def spy(path):
        for el in ET.parse(path).getroot():
            rows.append((el.get("vType", ""), float(el.get("routeLength")) / max(float(el.get("duration")), 1e-6)))
        return orig(path)

    sumo._parse_tripinfo = spy
    try:
        sumo.evaluate(sc, sim_seconds=sim_seconds)
    finally:
        sumo._parse_tripinfo = orig
    return rows


def free_flow(limit: float) -> Scenario:
    sc = highway(600.0, only_ns=True, limit=limit, ns_green=180)
    return sc


@needs_sumo
def test_e2e_speed_limit_is_used():
    cars = {}
    for limit in (40, 80, 100):
        rows = trip_speeds(free_flow(limit))
        v = sorted(x * 3.6 for t, x in rows if t == "car")
        assert len(v) >= 15
        cars[limit] = statistics.median(v)
        assert cars[limit] == pytest.approx(limit, rel=0.12), limit  # drive at about the limit
        assert v[int(0.95 * len(v))] <= 1.2 * limit  # +-10 % personal variation (normal), so a little more at p95
        bikes = sorted(x * 3.6 for t, x in rows if t == "two_wheeler")
        assert bikes[-1] <= 90.5  # the two-wheeler type cap
    assert cars[80] / cars[40] == pytest.approx(2.0, rel=0.15)


def test_flows_insert_at_max_speed_on_the_best_lane(tmp_path):
    f = sumo.build_files(highway(), tmp_path, sim_seconds=300)
    flows = root(f["rou"]).findall("flow")
    assert flows and all(x.get("departLane") == "best" and x.get("departSpeed") == "max" for x in flows)
    n_total = sum(float(x.get("vehsPerHour")) for x in flows if x.get("from") == "in_N")
    assert n_total == pytest.approx(15000.0)
    assert {e.get("id"): float(e.get("speed")) for e in root(f["edg"]).findall("edge")}["in_N"] == \
        pytest.approx(80 / 3.6, abs=1e-3)


@needs_sumo
def test_e2e_15000_vph_highway_completes():
    """6-lane N and S at 15,000 veh/h each (the near-continuous green case): inserts and clears about 80 % in 300 s.

    Measured with SUMO 1.18 (seed 42): N through served about 12,100 veh/h of 15,000 (v/c 1.24 counts the vehicles
    still in the 190 m arm at 300 s), delay about 18 s, 2 s of wall time.
    """
    res = sumo.evaluate(highway(15000.0, only_ns=True, ns_green=180), sim_seconds=300)
    res.model_dump_json()
    for m in res.movements:
        assert m.volume_vph == 15000.0
        served = m.volume_vph / m.v_c
        assert served >= 10000.0, (m.from_approach, served)  # at least two thirds got through
        assert 1.0 <= m.v_c <= 1.5
        assert 0 < m.delay_s < 60
    assert res.throughput_vph > 20000


@needs_sumo
def test_e2e_15000_vph_four_arm_signal_with_cross_traffic_completes():
    """The full target scenario: N and S at 15,000 veh/h, E and W at 2,000, 6/6 and 3/3 lanes, 80 km/h, 300 s.

    The signal (100 s NS green, 25 s EW) cannot pass 15,000 veh/h, so the arms back up and v/c is high; the point is
    that it inserts, runs (about 15 s of wall time) and reports finite numbers. Measured: N through served about
    1,500 veh/h in the first 300 s (including the start-up queue), S through about 2,900.
    """
    res = sumo.evaluate(highway(ns_green=100.0), sim_seconds=300)
    res.model_dump_json()
    assert len(res.movements) == 12
    assert all(m.delay_s >= 0 and m.v_c <= 9.99 for m in res.movements)
    assert sum(m.volume_vph for m in res.movements) == pytest.approx(34000.0)
    for m in res.movements:
        if m.from_approach in "NS" and m.turn == "through":
            assert m.volume_vph / m.v_c >= 500, (m.from_approach, m.v_c)


def test_arm_length_follows_length_m(tmp_path):
    sc = make()
    sc.approaches[0].length_m = 400
    sc.approaches[1].length_m = 40  # below the 60 m minimum
    f = sumo.build_files(sc, tmp_path)
    nodes = {n.get("id"): n for n in root(f["nod"]).findall("node")}
    assert float(nodes["n_N"].get("y")) == pytest.approx(400.0)
    assert float(nodes["n_E"].get("x")) == pytest.approx(60.0)
    assert float(nodes["n_S"].get("y")) == pytest.approx(-120.0)  # default 120 m
    lay = sumo._layout(sc)
    seg = lay.chains[("N", "in")][0]
    assert seg.hi == pytest.approx(390.0)  # 400 m less the 10 m mouth
