# ruff: noqa: E501
"""v0.10 bus lane: model validation, analytic effect (bus delay down, other delay up), notes, bus stops, SUMO lane permissions."""

from __future__ import annotations

import subprocess
import tempfile
import xml.etree.ElementTree as ET
from collections import Counter
from pathlib import Path

import pytest
from pydantic import ValidationError

from imvt import network as netmod
from imvt.engine import analytic, sumo
from imvt.models import (
    DEFAULT_PCU_FACTORS,
    DEFAULT_VEHICLE_MIX,
    Approach,
    BusLane,
    Control,
    Placement,
    Scenario,
)
from tests.netfix import corridor
from tests.test_analytic import make, mv
from tests.test_sumo import needs_sumo

MIX = {**DEFAULT_VEHICLE_MIX, "bus": 0.08, "car": 0.17}


def busy(v: float = 2200.0, lane: dict | None = None, roads: str = "NSEW", lanes: int = 3, **kw) -> Scenario:
    """Symmetric 4-arm signal junction with buses (8 %); ``lane`` = BusLane fields for every road in ``roads``."""
    vols = {(i, t): v * f for i in "NSEW" for t, f in (("left", 0.15), ("through", 0.7), ("right", 0.15))}
    approaches_kw = {i: {"bus_lane": BusLane(**lane)} for i in roads} if lane is not None else {}
    sc = make(vols=vols, lanes=lanes, approaches_kw=approaches_kw, **kw)
    return sc.model_copy(update={"vehicle_mix": dict(MIX), "pcu_factors": dict(DEFAULT_PCU_FACTORS)})


# ----------------------------------------------------------------------------- model
def test_bus_lane_defaults_and_validation():
    bl = BusLane()
    assert bl.start_m is None and bl.end_m == 30 and bl.compliance == 0.7
    assert BusLane(start_m=40, end_m=30).start_m == 40  # exactly 10 m long
    with pytest.raises(ValidationError):
        BusLane(start_m=39, end_m=30)
    with pytest.raises(ValidationError):
        BusLane(compliance=1.2)
    with pytest.raises(ValidationError):
        BusLane(start_m=2001)
    with pytest.raises(ValidationError):
        Approach(id="N", bearing_deg=0, lanes=1, bus_lane=BusLane())
    a = Approach(id="N", bearing_deg=0, lanes=2, bus_lane=BusLane(start_m=290))
    assert Approach.model_validate_json(a.model_dump_json()).bus_lane == a.bus_lane


# ----------------------------------------------------------------------------- analytic
def test_bus_lane_cuts_bus_delay_and_raises_other_delay():
    base = analytic.evaluate(busy())
    lane = analytic.evaluate(busy(lane={"compliance": 1.0}))
    assert base.bus_delay_s == pytest.approx(base.other_delay_s)  # without a bus lane buses share everyone's delay
    assert lane.bus_delay_s < base.bus_delay_s
    assert lane.other_delay_s > base.other_delay_s
    # a bus lane with lower compliance is a weaker version of the same thing
    half = analytic.evaluate(busy(lane={"compliance": 0.5}))
    assert lane.bus_delay_s < half.bus_delay_s
    assert half.other_delay_s < lane.other_delay_s  # (buses leave the general lanes, so the others do not lose much at 50 %)


@pytest.mark.parametrize("lanes", [2, 3])
@pytest.mark.parametrize("through", [500, 900])
def test_default_bus_lane_with_the_default_mix_helps_buses_and_costs_others(lanes, through):
    mix = {**DEFAULT_VEHICLE_MIX}  # 4 % buses
    vols = {(i, t): through * f for i in "NSEW" for t, f in (("left", 0.2), ("through", 1.0), ("right", 0.2))}

    def run(bl):
        sc = make(lanes=lanes, vols=vols, approaches_kw={i: {"bus_lane": bl} for i in "NSEW"} if bl else {})
        return analytic.evaluate(sc.model_copy(update={"vehicle_mix": mix, "pcu_factors": dict(DEFAULT_PCU_FACTORS)}))

    base, lane = run(None), run(BusLane())
    assert lane.bus_delay_s < base.bus_delay_s
    assert lane.other_delay_s > base.other_delay_s


def test_bus_lane_only_on_one_road_only_changes_that_road():
    base = analytic.evaluate(busy())
    lane = analytic.evaluate(busy(lane={"compliance": 1.0}, roads="W"))
    for road in "NSE":
        assert mv(lane, road, "through").delay_s == pytest.approx(mv(base, road, "through").delay_s)
    assert mv(lane, "W", "through").delay_s > mv(base, "W", "through").delay_s
    assert any(n.startswith("Road W: bus lane over") and "other traffic has 2 lanes there" in n for n in lane.notes)
    assert not any("Road N: bus lane" in n for n in lane.notes)


def test_bus_lane_note_and_stretch():
    sc = busy(lane={"start_m": 290, "end_m": 30, "compliance": 0.7}, roads="W")
    sc = sc.model_copy(update={"approaches": [a.model_copy(update={"length_m": 300}) for a in sc.approaches]})
    res = analytic.evaluate(sc)
    note = next(n for n in res.notes if n.startswith("Road W: bus lane"))
    assert "over 260 m" in note and "2.3 lanes" in note and "30% of other vehicles" in note
    whole = analytic.evaluate(busy(lane={"compliance": 1.0}, roads="W"))
    assert any("bus lane over 90 m" in n for n in whole.notes)  # arm length 120 m minus the 30 m setback


def test_no_buses_no_bus_delay_but_the_lane_still_costs_other_traffic():
    sc = busy(lane={"compliance": 1.0})
    sc = sc.model_copy(update={"vehicle_mix": {"car": 0.8, "two_wheeler": 0.2}, "pcu_factors": {"car": 1.0, "two_wheeler": 0.5}})
    res = analytic.evaluate(sc)
    assert res.bus_delay_s is None and res.other_delay_s is None
    base = analytic.evaluate(sc.model_copy(update={"approaches": [a.model_copy(update={"bus_lane": None}) for a in sc.approaches]}))
    assert res.avg_delay_s > base.avg_delay_s  # the general traffic lost a lane


def test_bus_lane_is_ignored_with_a_note_without_signals():
    sc = busy(lane={"compliance": 1.0}, roads="W")
    sc = sc.model_copy(update={"control": Control(type="uncontrolled")})
    res = analytic.evaluate(sc)
    assert any("signalised junctions only" in n for n in res.notes)
    base = analytic.evaluate(sc.model_copy(update={"approaches": [a.model_copy(update={"bus_lane": None}) for a in sc.approaches]}))
    assert res.avg_delay_s == pytest.approx(base.avg_delay_s)


def test_bus_lane_with_a_left_only_kerb_lane_is_ignored():
    sc = busy(lane={"compliance": 1.0}, roads="W")
    sc = sc.model_copy(update={"approaches": [a.model_copy(update={"kerb_lane_left_only": a.id == "W"}) for a in sc.approaches]})
    res = analytic.evaluate(sc)
    assert any("reserved for left turns, so the bus lane is ignored" in n for n in res.notes)


def stop_scenario(lane: bool) -> Scenario:
    sc = busy(v=1400.0, lane={"compliance": 1.0} if lane else None, roads="W", lanes=2)
    stop = Placement(id="bs1", type="bus_stop", road="W", side="entry", s_m=40, stop_kind="kerbside",
                     stop_share={"bus": 1.0, "auto": 0.2, "car": 0.05}, dwell_s={"bus": 30})
    return sc.model_copy(update={"objects": [stop]})


def test_bus_stop_inside_the_bus_lane_no_longer_blocks_other_traffic():
    base = analytic.evaluate(stop_scenario(False))
    lane = analytic.evaluate(stop_scenario(True))
    assert any("inside the bus lane" in n for n in lane.notes)
    assert not any("reduces W's capacity" in n for n in lane.notes)
    assert any("reduces W's capacity" in n for n in base.notes)
    # the general lanes lose no capacity to the stop: same movement capacity as the same bus lane without the stop
    no_stop = analytic.evaluate(stop_scenario(True).model_copy(update={"objects": []}))
    assert mv(lane, "W", "through").capacity_pcu == pytest.approx(mv(no_stop, "W", "through").capacity_pcu)
    assert mv(base, "W", "through").capacity_pcu < mv(analytic.evaluate(stop_scenario(False).model_copy(
        update={"objects": []})), "W", "through").capacity_pcu


def test_bus_delay_includes_stop_blockage_of_the_lane():
    sc = stop_scenario(True)
    res = analytic.evaluate(sc)
    no_stop = analytic.evaluate(sc.model_copy(update={"objects": []}))
    assert res.bus_delay_s >= no_stop.bus_delay_s


def test_network_totals_carry_bus_and_other_delay():
    net = corridor()
    for j in net.junctions:
        sc = j.scenario
        sc.vehicle_mix = dict(MIX)
        for a in sc.approaches:
            a.lanes = 3
            a.exit_lanes = 3
        sc.approaches[0].bus_lane = BusLane(compliance=1.0)
    res = netmod.evaluate_network(net)
    assert res.bus_delay_s is not None and res.other_delay_s is not None
    assert all(r.bus_delay_s is not None for r in res.junctions.values())
    assert min(r.bus_delay_s for r in res.junctions.values()) <= res.bus_delay_s <= max(
        r.bus_delay_s for r in res.junctions.values())


# ----------------------------------------------------------------------------- SUMO
def sumo_scenario(lane: dict | None, v: float = 300.0) -> Scenario:
    return busy(v=v, lane=lane)


@needs_sumo
def test_sumo_files_make_the_kerbside_lane_bus_only_and_split_the_flows(tmp_path):
    sc = sumo_scenario({"start_m": 100, "end_m": 30, "compliance": 0.7})
    files = sumo.build_files(sc, tmp_path, sim_seconds=300)
    edg = ET.parse(files["edg"]).getroot()
    lanes = [(e.get("id"), ln.get("index"), ln.get("allow")) for e in edg.iter("edge") for ln in e.iter("lane")]
    # arm length 120 m, mouth 10 m: the stretch 30-100 m is its own edge segment; kerbside = left-most lane (index 2 of 3)
    assert [x for x in lanes if x[0].startswith("in_W")] == [("in_W_u1", "2", "bus")]
    assert len([x for x in lanes if x[2] == "bus"]) == 4  # one per road
    rou = ET.parse(files["rou"]).getroot()
    types = {t.get("id"): t.get("vClass") for t in rou.iter("vType")}
    assert types["car_ig"] == "bus" and types["car"] == "passenger" and "bus_ig" not in types
    flows = {f.get("id"): float(f.get("vehsPerHour")) for f in rou.iter("flow")}
    obey = sum(v for k, v in flows.items() if k.startswith("m") and "_car" in k and not k.endswith("_ig"))
    ignore = sum(v for k, v in flows.items() if "_car" in k and k.endswith("_ig"))
    assert ignore / (obey + ignore) == pytest.approx(0.3, abs=1e-6)
    notes = sumo._layout(sc).notes
    assert any("Bus lane on W" in n and "30% of other vehicles" in n for n in notes)


@needs_sumo
def test_sumo_links_let_buses_go_straight_on_from_the_bus_lane_and_left_turners_use_the_next_lane():
    sc = sumo_scenario({"compliance": 1.0}, v=300)
    _keep, links, _w = sumo._plan(sc)
    w = [lk for lk in links if lk.from_id == "W"]
    assert {lk.from_lane for lk in w if lk.turn == "through"} == {1, 2}
    assert {lk.from_lane for lk in w if lk.turn == "left"} == {1, 2}
    assert {lk.from_lane for lk in w if lk.turn == "right"} == {0}


def _run_with_fcd(sc: Scenario, secs: int = 900) -> tuple[Path, Counter]:
    d = Path(tempfile.mkdtemp(prefix="imvt-bus-"))
    f = sumo.build_files(sc, d, sim_seconds=secs)
    nc = ["netconvert", "--node-files", f["nod"].name, "--edge-files", f["edg"].name, "--connection-files",
          f["con"].name, "--tllogic-files", f["tll"].name, "--output-file", f["net"].name, "--lefthand", "true",
          "--no-warnings", "true", "--no-turnarounds", "true"]
    subprocess.run(nc, cwd=d, check=True, capture_output=True)
    links = sumo._plan(sc)[1]
    sumo._remap_tl_states(f["net"], sumo._tl_orders({"C": ("", links)}))
    subprocess.run(["sumo", "-c", f["sumocfg"].name, "--fcd-output", "fcd.xml", "--no-step-log", "true",
                    "--no-warnings", "true", "--seed", "7"], cwd=d, check=True, capture_output=True)
    use: Counter = Counter()
    for _ev, el in ET.iterparse(d / "fcd.xml", events=("end",)):
        if el.tag == "vehicle":
            lane = el.get("lane", "")
            use[(el.get("type"), lane.rsplit("_", 1)[0], lane.rsplit("_", 1)[1])] += 1
        el.clear()
    return d, use


@needs_sumo
def test_sumo_only_buses_and_ignorers_drive_in_the_bus_lane_stretch():
    sc = sumo_scenario({"start_m": 100, "end_m": 30, "compliance": 1.0})
    _d, use = _run_with_fcd(sc)
    in_stretch = {(t, ln) for (t, edge, ln), n in use.items() if edge.endswith("_u1") and edge.startswith("in_") and ln == "2" and n}
    assert in_stretch == {("bus", "2")}, in_stretch  # compliance 1: nobody else in the bus lane over its stretch
    setback = {t for (t, edge, ln), n in use.items() if edge in {"in_N", "in_W", "in_S", "in_E"} and ln == "2" and n}
    assert len(setback) > 1  # in the setback everyone may use the kerbside lane (to turn left)
    sc0 = sumo_scenario({"start_m": 100, "end_m": 30, "compliance": 0.0})
    _d, use0 = _run_with_fcd(sc0)
    assert any(t != "bus" and edge.endswith("_u1") and ln == "2" for (t, edge, ln) in use0)


@needs_sumo
def test_sumo_reports_bus_and_other_delay_and_the_lane_helps_buses():
    base = sumo.evaluate(sumo_scenario(None), sim_seconds=1800, seed=3)
    lane = sumo.evaluate(sumo_scenario({"compliance": 1.0}), sim_seconds=1800, seed=3)
    assert base.bus_delay_s is not None and base.other_delay_s is not None
    assert lane.bus_delay_s is not None and lane.other_delay_s is not None
    assert lane.bus_delay_s < base.bus_delay_s
    assert any("Bus lane on" in n for n in lane.notes)
