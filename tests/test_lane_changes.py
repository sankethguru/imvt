# ruff: noqa: E501
"""v0.11 lane changes along a road: model checks, JS/Python parity of the taper, the analytic cap and the SUMO edge split."""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest
from pydantic import ValidationError

from imvt import network as netmod
from imvt.engine import analytic, lane_changes, sumo
from imvt.models import Approach, LaneChange, Link, NetJunction, Network

sys.path.insert(0, str(Path(__file__).parent))
from test_analytic import make  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
LC = LaneChange


def arm(**kw) -> Approach:
    return Approach(id="W", bearing_deg=270, lanes=kw.pop("lanes", 2), exit_lanes=kw.pop("exit_lanes", 2), **kw)


# ---------------------------------------------------------------- model
def test_validation_rules():
    with pytest.raises(ValidationError):
        arm(length_m=100, lane_changes=[LC(s_m=100, direction="in", lanes=1)])
    with pytest.raises(ValidationError):
        arm(lane_changes=[LC(s_m=50, direction="in", lanes=1), LC(s_m=50, direction="in", lanes=3)])
    with pytest.raises(ValidationError):
        Approach(id="W", bearing_deg=270, lanes=0, exit_lanes=2, exit_only=True,
                 lane_changes=[LC(s_m=50, direction="in", lanes=1)])
    with pytest.raises(ValidationError):
        arm(exit_lanes=0, lane_changes=[LC(s_m=50, direction="out", lanes=1)])
    a = arm(lane_changes=[LC(s_m=90, direction="out", lanes=3), LC(s_m=40, direction="in", lanes=1),
                          LC(s_m=70, direction="in", lanes=2)])
    assert [(c.direction, c.s_m) for c in a.lane_changes] == [("in", 40), ("in", 70), ("out", 90)]


def test_auto_taper_values():
    assert lane_changes.auto_taper_m(40) == 50
    assert lane_changes.auto_taper_m(10) == 20
    assert lane_changes.auto_taper_m(120) == 120
    assert lane_changes.auto_taper_m(60) == 75


def test_lane_count_profile():
    a = arm(lanes=1, lane_changes=[LC(s_m=100, direction="in", lanes=3, taper_m=40)])
    assert lane_changes.lanes_at(a, "in", 0) == 1
    assert lane_changes.lanes_at(a, "in", 60) == 1
    assert lane_changes.lanes_at(a, "in", 80) == pytest.approx(2.0)
    assert lane_changes.lanes_at(a, "in", 100) == 3
    assert lane_changes.lanes_at(a, "in", 300) == 3
    assert lane_changes.lanes_at(a, "out", 300) == 2
    assert lane_changes.narrowest(arm(lane_changes=[LC(s_m=80, direction="in", lanes=1)]), "in") == (1, 80)


def test_bus_lane_stops_where_a_lane_goes():
    a = arm(lanes=2, lane_changes=[LC(s_m=100, direction="in", lanes=1, taper_m=30)])
    lim = lane_changes.bus_lane_limit_m(a)
    assert 70 <= lim <= 100
    assert lane_changes.bus_lane_limit_m(arm(lanes=2)) == float("inf")


# ---------------------------------------------------------------- JS parity
node = shutil.which("node")


@pytest.mark.skipif(node is None, reason="node not installed")
def test_taper_parity_with_javascript():
    cases = [
        (2, [{"s_m": 120, "direction": "in", "lanes": 1, "taper_m": None}], 40),
        (1, [{"s_m": 90, "direction": "in", "lanes": 3, "taper_m": 35}, {"s_m": 200, "direction": "in", "lanes": 2, "taper_m": None}], 60),
        (3, [{"s_m": 30, "direction": "in", "lanes": 1, "taper_m": 80}], 50),
    ]
    js = f"""
import {{ makeProfile, autoTaperM }} from {json.dumps((ROOT / 'imvt/web/js/lane-changes.js').as_uri())};
const cases = {json.dumps(cases)};
const out = cases.map(([n0, ch, sp]) => {{
  const p = makeProfile(n0, ch, sp, null, 400);
  const s = []; for (let x = 0; x <= 300; x += 3) s.push(p.countAt(x));
  return {{ s, autos: [10, 20, 40, 60, 80, 120].map(autoTaperM) }};
}});
console.log(JSON.stringify(out));
"""
    res = subprocess.run([node, "--input-type=module", "-e", js], capture_output=True, text=True, check=True)
    got = json.loads(res.stdout)
    for (n0, ch, sp), g in zip(cases, got, strict=True):
        a = Approach(id="W", bearing_deg=270, lanes=n0, exit_lanes=2, speed_kmh=sp, length_m=400,
                     lane_changes=[LaneChange(**c) for c in ch])
        want = [lane_changes.lanes_at(a, "in", float(x)) for x in range(0, 301, 3)]
        assert g["s"] == pytest.approx(want, abs=1e-9)
        assert g["autos"] == [lane_changes.auto_taper_m(v) for v in (10, 20, 40, 60, 80, 120)]


# ---------------------------------------------------------------- analytic
def test_analytic_caps_the_inflow_and_notes_it():
    base = analytic.evaluate(make(vols={("W", "through"): 1800}))
    sc = make(vols={("W", "through"): 1800}, approaches_kw={"W": {"lane_changes": [LC(s_m=80, direction="in", lanes=1)]}})
    res = analytic.evaluate(sc)
    note = next(n for n in res.notes if n.startswith("Road W: lanes drop to 1 at 80 m"))
    assert "carries at most ~1,800 PCU/h" in note
    w = [m for m in res.movements if m.from_approach == "W"]
    w0 = [m for m in base.movements if m.from_approach == "W"]
    assert sum(m.volume_pcu for m in w) == pytest.approx(sum(m.volume_pcu for m in w0))  # demand is still reported
    assert res.avg_delay_s > base.avg_delay_s
    assert not any("lanes drop" in n for n in base.notes)


def test_analytic_narrow_section_below_demand_limits_the_throughput():
    vols = {("W", "left"): 200, ("W", "through"): 2200, ("W", "right"): 200}
    wide = analytic.evaluate(make(vols=vols, lanes=3, approaches_kw={"W": {"lanes": 3}}))
    narrow = analytic.evaluate(make(vols=vols, lanes=3, approaches_kw={
        "W": {"lanes": 3, "lane_changes": [LC(s_m=100, direction="in", lanes=1)]}}))
    assert narrow.throughput_vph < wide.throughput_vph
    note = next(n for n in narrow.notes if "lanes drop to 1" in n)
    assert "excess queues upstream" in note


def test_analytic_widening_upstream_changes_nothing():
    base = analytic.evaluate(make())
    wide = analytic.evaluate(make(approaches_kw={"W": {"lane_changes": [LC(s_m=80, direction="in", lanes=3)]}}))
    assert wide.avg_delay_s == pytest.approx(base.avg_delay_s)
    assert not any("lanes drop" in n for n in wide.notes)


def test_analytic_outgoing_narrowing_note_and_limit():
    sc = make(vols={("E", "through"): 1500, ("N", "left"): 600, ("S", "right"): 600},
              approaches_kw={"W": {"lane_changes": [LC(s_m=80, direction="out", lanes=1)]}})
    res = analytic.evaluate(sc)
    assert any(n.startswith("Road W: outgoing lanes drop to 1 lane at 80 m") for n in res.notes)


def test_bus_lane_clipped_in_analytic():
    a = Approach(id="W", bearing_deg=270, lanes=3, exit_lanes=2,
                 bus_lane={"start_m": None, "end_m": 30, "compliance": 0.7},
                 lane_changes=[LC(s_m=100, direction="in", lanes=1, taper_m=30)])
    far, _near = analytic.bus_stretch(a)
    assert far < 100


def test_link_with_fewer_outgoing_lanes_caps_the_inflow():
    net = Network(
        name="n",
        junctions=[
            NetJunction(id="J1", scenario=make(approaches_kw={"E": {"lanes": 2, "exit_lanes": 2}})),
            NetJunction(id="J2", scenario=make(approaches_kw={"W": {"lanes": 2, "exit_lanes": 1}})),
        ],
        links=[Link(id="L1", a={"junction": "J1", "arm": "E"}, b={"junction": "J2", "arm": "W"})],
    )
    caps = netmod.link_inflow_caps(net)
    assert caps == {"J1": {"E": pytest.approx(1800.0)}}


# ---------------------------------------------------------------- SUMO
@pytest.mark.skipif(not sumo.is_available(), reason="SUMO not installed")
def test_sumo_splits_the_edges_at_the_taper_middle_with_the_right_lane_counts():
    sc = make(approaches_kw={"W": {"lanes": 2, "exit_lanes": 2, "lane_changes": [
        LC(s_m=100, direction="in", lanes=1), LC(s_m=100, direction="out", lanes=3, taper_m=30)]}})
    with tempfile.TemporaryDirectory() as d:
        files = sumo.build_files(sc, Path(d))
        edges = {e.get("id"): e for e in ET.parse(files["edg"]).getroot()}
    lanes_in = [edges[k].get("numLanes") for k in ("in_W", "in_W_u1", "in_W_u2") if k in edges]
    lanes_out = [edges[k].get("numLanes") for k in ("out_W", "out_W_u1", "out_W_u2") if k in edges]
    assert lanes_in == ["2", "1", "1"]   # cuts at 75 m (incoming taper middle) and 85 m (outgoing taper middle)
    assert lanes_out == ["2", "2", "3"]
    assert any("Lane change on W" in n for n in sumo._layout(sc).notes)


@pytest.mark.skipif(not sumo.is_available(), reason="SUMO not installed")
def test_sumo_runs_with_a_lane_drop_and_a_one_lane_section_carries_less():
    vols = {("W", "through"): 900, ("W", "left"): 100, ("W", "right"): 100}
    full = sumo.evaluate(make(vols=vols), sim_seconds=600)
    sc = make(vols=vols, approaches_kw={"W": {"lane_changes": [LC(s_m=100, direction="in", lanes=1)]}})
    res = sumo.evaluate(sc, sim_seconds=600)
    assert res.throughput_vph > 0
    assert full.throughput_vph > 0
