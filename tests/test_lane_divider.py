# ruff: noqa: E501
"""v0.12 lane dividers: model, analytic penalty + note, and the SUMO per-lane changeLeft/changeRight (skipped without SUMO)."""

from __future__ import annotations

import subprocess
import tempfile
import xml.etree.ElementTree as ET
from collections import defaultdict
from pathlib import Path

import pytest
from pydantic import ValidationError

from imvt.engine import analytic, sumo
from imvt.models import DEFAULT_PCU_FACTORS, DEFAULT_VEHICLE_MIX, Approach, LaneChange, Placement, Scenario
from tests.test_analytic import make
from tests.test_sumo import needs_sumo


def divider(**kw) -> Placement:
    return Placement(**{"id": "ld1", "type": "lane_divider", "road": "W", "side": "entry", "s_m": 20, "length_m": 80,
                        "lane_line": 1, "divider_style": "concrete", **kw})


def scen(objs, lanes=3, disc=1.0, v=500.0, mixed=False, **kw) -> Scenario:
    vols = {(i, t): v * f for i in "NSEW" for t, f in (("left", 0.15), ("through", 0.7), ("right", 0.15))}
    sc = make(vols=vols, lanes=lanes, **kw)
    upd = {"objects": objs, "lane_discipline": disc}
    if mixed:  # the default Indian mix: two-wheelers drift between lanes in SUMO's sublane model
        upd |= {"vehicle_mix": dict(DEFAULT_VEHICLE_MIX), "pcu_factors": dict(DEFAULT_PCU_FACTORS)}
    return sc.model_copy(update=upd)


# ----------------------------------------------------------------------------- model
def test_placement_defaults_and_round_trip():
    p = Placement(id="ld", type="lane_divider", road="W", side="entry", s_m=10, length_m=60)
    assert p.lane_line == 1 and p.divider_style == "painted"
    assert Placement.model_validate_json(divider(divider_style="bollards", lane_line=2).model_dump_json()).divider_style == "bollards"
    with pytest.raises(ValidationError):
        divider(divider_style="gold")
    with pytest.raises(ValidationError):
        divider(lane_line=0)
    assert Approach(id="N", bearing_deg=0, lanes=2).zebra is True
    assert Approach(id="N", bearing_deg=0, lanes=2, zebra=False).zebra is False


# ----------------------------------------------------------------------------- analytic
def f_obj(sc: Scenario, road: str = "W") -> float:
    movs, warnings = analytic._build(sc)
    analytic._apply_objects(sc, movs, warnings)
    return min(m.f_obj for m in movs if m.from_id == road and m.kind == "main")


def test_hard_divider_near_the_stop_line_applies_flu_09_and_a_note():
    sc = scen([divider(divider_style="concrete")])
    assert f_obj(sc) == pytest.approx(0.9)
    assert f_obj(sc, "N") == pytest.approx(1.0)
    r = analytic.evaluate(sc)
    assert any("Lane divider (concrete) on W between lanes 1 and 2" in n and "fLU = 0.90" in n for n in r.notes), r.notes
    assert f_obj(scen([divider(divider_style="bollards")])) == pytest.approx(0.9)


def test_painted_penalty_scales_with_lane_discipline():
    assert f_obj(scen([divider(divider_style="painted")], disc=1.0)) == pytest.approx(0.9)
    assert f_obj(scen([divider(divider_style="painted")], disc=0.5)) == pytest.approx(0.95)
    assert f_obj(scen([divider(divider_style="painted")], disc=0.0)) == pytest.approx(1.0)
    r = analytic.evaluate(scen([divider(divider_style="painted")], disc=0.5))
    assert any("advisory" in n and "0.50" in n for n in r.notes), r.notes


def test_delay_is_higher_with_a_hard_divider_and_unchanged_far_away_or_on_exit():
    base = analytic.evaluate(scen([], v=700))
    hard = analytic.evaluate(scen([divider()], v=700))
    assert hard.avg_delay_s > base.avg_delay_s
    far = analytic.evaluate(scen([divider(s_m=90, length_m=60)], v=700))
    assert far.avg_delay_s == pytest.approx(base.avg_delay_s)
    assert any("more than 60 m" in n for n in far.notes)
    ex = analytic.evaluate(scen([divider(side="exit")], v=700))
    assert ex.avg_delay_s == pytest.approx(base.avg_delay_s)
    assert any("exit side" in n for n in ex.notes)


def test_divider_is_clipped_to_where_both_lanes_exist_and_one_lane_is_ignored():
    sc = scen([divider(lane_line=1, s_m=20, length_m=160)], lanes=3, approaches_kw={"W": {"lane_changes": [LaneChange(s_m=80, direction="in", lanes=2, taper_m=20)]}})
    a = next(a for a in sc.approaches if a.id == "W")
    runs = analytic.divider_runs(a, "entry", 1, 20, 180)
    assert len(runs) == 1 and 55 < runs[0][1] < 80, runs
    assert analytic.divider_runs(a, "entry", 2, 20, 180) == [(20, 180)]
    r = analytic.evaluate(sc)
    assert any("shortened to where both lanes exist" in n for n in r.notes), r.notes
    one = analytic.evaluate(scen([divider()], lanes=1))
    assert any("fewer than two lanes" in n for n in one.notes)


# ----------------------------------------------------------------------------- SUMO files
def edges_of(sc: Scenario) -> dict[str, ET.Element]:
    with tempfile.TemporaryDirectory() as d:
        files = sumo.build_files(sc, Path(d), sim_seconds=60)
        return {e.get("id"): e for e in ET.parse(files["edg"]).getroot()}


def rou_types(sc: Scenario) -> dict[str, str]:
    with tempfile.TemporaryDirectory() as d:
        files = sumo.build_files(sc, Path(d), sim_seconds=60)
        return {t.get("id"): t.get("vClass") for t in ET.parse(files["rou"]).getroot().iter("vType")}


@needs_sumo
def test_sumo_concrete_sets_change_attributes_on_the_two_lanes_and_splits_the_edge():
    edges = edges_of(scen([divider(lane_line=1, s_m=30, length_m=60)]))
    inner = edges["in_W_u1"]   # 30..90 m: between the two cuts
    lanes = {ln.get("index"): ln for ln in inner.iter("lane")}
    # 3 lanes: kerb-lane indices 0,1,2 are SUMO 2,1,0; line 1 is between kerb lanes 0|1 = SUMO lanes 2 and 1
    # (the network is built with --lefthand, where SUMO reads changeLeft as "towards the lower lane index")
    assert lanes["1"].get("changeRight") == "authority" and lanes["2"].get("changeLeft") == "authority"
    assert "changeLeft" not in lanes["1"].attrib and "changeRight" not in lanes["2"].attrib
    for other in ("in_W", "in_W_u2"):
        assert not any(ln.get("changeLeft") or ln.get("changeRight") for ln in edges[other].iter("lane")), other
    assert not any(ln.get("changeLeft") or ln.get("changeRight") for ln in edges["in_N"].iter("lane"))


@needs_sumo
def test_sumo_line_two_uses_the_other_lane_pair():
    edges = edges_of(scen([divider(lane_line=2, s_m=30, length_m=60, divider_style="bollards")]))
    lanes = {ln.get("index"): ln for ln in edges["in_W_u1"].iter("lane")}
    assert lanes["0"].get("changeRight") == "authority" and lanes["1"].get("changeLeft") == "authority"


@needs_sumo
def test_sumo_painted_uses_two_vtypes_by_lane_discipline():
    sc = scen([divider(divider_style="painted", s_m=30, length_m=60)], disc=0.7)
    edges = edges_of(sc)
    lanes = {ln.get("index"): ln for ln in edges["in_W_u1"].iter("lane")}
    assert lanes["1"].get("changeRight") == "custom1" and lanes["2"].get("changeLeft") == "custom1"
    types = rou_types(sc)
    assert types["car_pd"] == "custom1" and types["car"] == "passenger" and "bus_pd" not in types
    with tempfile.TemporaryDirectory() as d:
        files = sumo.build_files(sc, Path(d), sim_seconds=60)
        flows = [f for f in ET.parse(files["rou"]).getroot().iter("flow") if f.get("id", "").endswith("_car_pd") or f.get("type") == "car_pd"]
        rate = {"pd": 0.0, "all": 0.0}
        for f in ET.parse(files["rou"]).getroot().iter("flow"):
            if f.get("from") == "in_W" or (f.get("from") or "").startswith("in_W"):
                if f.get("type", "").startswith("car"):
                    rate["all"] += float(f.get("vehsPerHour"))
                    if f.get("type") == "car_pd":
                        rate["pd"] += float(f.get("vehsPerHour"))
    assert flows and rate["pd"] / rate["all"] == pytest.approx(0.3, abs=0.01)


@needs_sumo
def test_sumo_with_discipline_one_has_no_ignorers_and_notes_say_so():
    sc = scen([divider(divider_style="painted", s_m=30, length_m=60)], disc=1.0)
    assert "car_pd" not in rou_types(sc)
    notes = sumo._layout(sc).notes
    assert any("Lane divider (painted) on W" in n and "advisory" in n for n in notes), notes


@needs_sumo
def test_sumo_a_divider_on_a_merging_lane_is_not_marked_where_the_lane_ends():
    sc = scen([divider(lane_line=1, s_m=10, length_m=170)], approaches_kw={"W": {"lane_changes": [LaneChange(s_m=100, direction="in", lanes=2, taper_m=30)]}})
    edges = edges_of(sc)
    marked = [k for k, e in edges.items() if k.startswith("in_W") and any(ln.get("changeLeft") or ln.get("changeRight") for ln in e.iter("lane"))]
    far = [k for k in edges if k.startswith("in_W")]
    assert marked and len(marked) < len(far), (marked, far)


# ----------------------------------------------------------------------------- SUMO run
def run_changes(sc: Scenario, secs: int = 600) -> dict[str, int]:
    """Lane-id changes (per edge) of every vehicle in a SUMO run, from the lane-change output."""
    d = Path(tempfile.mkdtemp(prefix="imvt-div-"))
    f = sumo.build_files(sc, d, sim_seconds=secs)
    nc = ["netconvert", "--node-files", f["nod"].name, "--edge-files", f["edg"].name, "--connection-files", f["con"].name,
          "--tllogic-files", f["tll"].name, "--output-file", f["net"].name, "--lefthand", "true", "--no-warnings", "true",
          "--no-turnarounds", "true"]
    subprocess.run(nc, cwd=d, check=True, capture_output=True)
    sumo._remap_tl_states(f["net"], sumo._tl_orders({"C": ("", sumo._plan(sc)[1])}))
    subprocess.run(["sumo", "-c", f["sumocfg"].name, "--lanechange-output", "lc.xml", "--no-step-log", "true", "--no-warnings",
                    "true", "--seed", "7"], cwd=d, check=True, capture_output=True)
    out: dict[str, int] = defaultdict(int)
    for _ev, el in ET.iterparse(d / "lc.xml", events=("end",)):
        if el.tag == "change":
            out[(el.get("from") or "").rsplit("_", 1)[0]] += 1
        el.clear()
    return out


def on_road(changes: dict[str, int], prefix: str) -> int:
    return sum(n for e, n in changes.items() if e.startswith(prefix))


@needs_sumo
def test_sumo_a_concrete_divider_stops_lane_changes_across_it():
    # (SUMO's vehicles change lane mostly on the exit roads of this layout: two-wheelers drift between the two lanes)
    base = run_changes(scen([], lanes=3, v=500, mixed=True))
    conc = run_changes(scen([divider(road="E", side="exit", lane_line=1, s_m=4, length_m=120)], lanes=3, v=500, mixed=True))
    assert on_road(base, "out_E") > 20, base
    assert on_road(conc, "out_E_u") == 0, conc   # the divided edges: nobody changes
    assert on_road(conc, "out_E") < 0.3 * on_road(base, "out_E"), (base, conc)
    assert on_road(conc, "out_N") > 10, "the other roads are untouched"


@needs_sumo
def test_sumo_painted_is_advisory_by_lane_discipline():
    objs = [divider(road="E", side="exit", lane_line=1, s_m=4, length_m=120, divider_style="painted")]
    kept = run_changes(scen(objs, lanes=3, v=500, mixed=True, disc=1.0))
    ignored = run_changes(scen(objs, lanes=3, v=500, mixed=True, disc=0.0))
    some = run_changes(scen(objs, lanes=3, v=500, mixed=True, disc=0.5))
    assert on_road(kept, "out_E_u") == 0, kept
    assert on_road(ignored, "out_E") > 8, ignored
    assert on_road(kept, "out_E") < on_road(some, "out_E") < on_road(ignored, "out_E")


@needs_sumo
def test_sumo_network_files_carry_the_dividers_and_the_painted_vtypes(tmp_path):
    from tests.netfix import corridor

    net = corridor()
    sc = net.junctions[0].scenario
    for a in sc.approaches:
        a.lanes = 3
        a.exit_lanes = 3
    sc.lane_discipline = 0.6
    sc.objects = [divider(road="N", lane_line=1, s_m=30, length_m=60, divider_style="painted"),
                  divider(id="ld2", road="N", lane_line=2, s_m=30, length_m=60, divider_style="concrete")]
    files = sumo.build_network_files(net, tmp_path, sim_seconds=120)
    lanes = [(e.get("id"), ln.get("index"), ln.get("changeLeft"), ln.get("changeRight")) for e in ET.parse(files["edg"]).getroot().iter("edge") for ln in e.iter("lane")]
    assert any(k[0].endswith("in_N_u1") and "custom1" in k[2:] for k in lanes), lanes
    assert any(k[0].endswith("in_N_u1") and "authority" in k[2:] for k in lanes), lanes
    types = {t.get("id"): t.get("vClass") for t in ET.parse(files["rou"]).getroot().iter("vType")}
    assert types.get("car_pd") == "custom1"
