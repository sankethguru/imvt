# ruff: noqa: E501
"""v0.13 roundabouts: 3-4 lane entries and circulating lanes in the analytic engine, the SUMO ring, dropped demand warnings."""

from __future__ import annotations

import math
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

from imvt import network as netmod
from imvt.engine import analytic, sumo
from imvt.models import Approach, Control, Movement, Scenario
from tests.netfix import junction, single
from tests.test_sumo import needs_sumo, root

ONE = analytic.RB_ONE_LANE
TWO = analytic.RB_TWO_LANE


def v12_capacity(entry_lanes: int, circ_lanes: int, v_c: float) -> float:
    """The v0.12 formula (entry lanes capped at 2), kept here as the parity reference."""
    n = min(entry_lanes, circ_lanes, 2)
    if n <= 0:
        return 0.0
    if n == 1:
        return ONE[0] * math.exp(-ONE[1] * v_c)
    return sum(a * math.exp(-b * v_c) for a, b in TWO)


@pytest.mark.parametrize("entry", [0, 1, 2])
@pytest.mark.parametrize("circ", [1, 2])
@pytest.mark.parametrize("diameter", [20.0, 40.0, 130.0])
@pytest.mark.parametrize("v_c", [0.0, 250.0, 900.0, 2400.0])
def test_one_and_two_lane_numbers_are_unchanged(entry, circ, diameter, v_c):
    cap, n = analytic.roundabout_entry_capacity(entry, circ, v_c, diameter)
    assert cap == pytest.approx(v12_capacity(entry, circ, v_c), rel=1e-12)
    assert n == min(entry, circ, 2)


def test_two_entry_lanes_with_many_circulating_lanes_see_less_conflict():
    base, _ = analytic.roundabout_entry_capacity(2, 2, 1500.0, 40.0)
    c3, _ = analytic.roundabout_entry_capacity(2, 3, 1500.0, 40.0)
    c4, _ = analytic.roundabout_entry_capacity(2, 4, 1500.0, 40.0)
    assert base < c3 < c4  # the same flow spread over more lanes conflicts less with each entry lane


@pytest.mark.parametrize("v_c", [0.0, 500.0, 1500.0])
def test_extra_entry_lanes_add_capacity_monotonically(v_c):
    caps = [analytic.roundabout_entry_capacity(n, 4, v_c, 130.0)[0] for n in (1, 2, 3, 4)]
    assert caps == sorted(caps) and len(set(caps)) == 4
    # a third lane adds less than the second, a fourth less than the third (utilisation factors)
    assert caps[3] - caps[2] < caps[2] - caps[1] < caps[1] - caps[0]


def test_entry_lanes_are_limited_by_the_circulating_lanes():
    assert analytic.roundabout_entry_capacity(4, 2, 500.0, 40.0)[1] == 2
    assert analytic.roundabout_entry_capacity(4, 3, 500.0, 40.0)[1] == 3
    assert analytic.roundabout_entry_capacity(4, 4, 500.0, 40.0)[1] == 4


def test_capacity_falls_with_circulating_flow():
    caps = [analytic.roundabout_entry_capacity(4, 4, v, 130.0)[0] for v in (0, 500, 1000, 2000, 4000)]
    assert caps == sorted(caps, reverse=True)


def test_diameter_credit_is_mild_bounded_and_only_for_multilane():
    ref = analytic.roundabout_entry_capacity(3, 3, 800.0, analytic.RB_DIAMETER_REF_M)[0]
    prev = ref
    for d in (60, 80, 100, 110, 150, 200):
        cap = analytic.roundabout_entry_capacity(3, 3, 800.0, d)[0]
        assert cap >= prev - 1e-9
        assert cap <= ref * (1 + analytic.RB_DIAMETER_CREDIT_MAX) + 1e-9
        prev = cap
    assert prev == pytest.approx(ref * (1 + analytic.RB_DIAMETER_CREDIT_MAX))  # saturates, never more than +8 %
    small = analytic.roundabout_entry_capacity(3, 3, 800.0, 30.0)[0]
    assert small == pytest.approx(ref)  # no penalty below the reference either
    assert analytic.RB_DIAMETER_CREDIT_MAX <= 0.1


def roundabout(entry_lanes: int, circ: int, diameter: float, vol: float = 600.0) -> Scenario:
    arms = [Approach(id=i, bearing_deg=b, lanes=entry_lanes, exit_lanes=entry_lanes) for i, b in (("N", 0), ("E", 90), ("S", 180), ("W", 270))]
    mv = [Movement(from_approach=a.id, turn=t, volume_vph=vol * f) for a in arms for t, f in (("left", 0.2), ("through", 0.6), ("right", 0.2))]
    return Scenario(approaches=arms, movements=mv, control=Control(type="roundabout", inscribed_diameter_m=diameter, circulating_lanes=circ))


def test_engine_uses_the_new_capacity_and_gains_with_lanes():
    delays = []
    for n in (2, 3, 4):
        r = analytic.evaluate(roundabout(n, n, 100.0, vol=1500.0))
        delays.append(r.avg_delay_s)
    assert delays == sorted(delays, reverse=True) and delays[0] > delays[2]


def test_engine_two_lane_result_is_independent_of_diameter():
    a = analytic.evaluate(roundabout(2, 2, 40.0)).avg_delay_s
    b = analytic.evaluate(roundabout(2, 2, 160.0)).avg_delay_s
    assert a == pytest.approx(b)


# ------------------------------------------------------------------------------------------------ dropped demand
def t_junction(exit_e: int = 0) -> Scenario:
    arms = [
        Approach(id="N", bearing_deg=0, lanes=2, exit_lanes=2),
        Approach(id="E", bearing_deg=90, lanes=2, exit_lanes=exit_e),
        Approach(id="W", bearing_deg=270, lanes=2, exit_lanes=2),
    ]
    mv = [Movement(from_approach="N", turn="right", volume_vph=300), Movement(from_approach="N", turn="left", volume_vph=454)]
    return Scenario(approaches=arms, movements=mv, control=Control(type="roundabout"))


def test_engine_warns_when_the_destination_road_has_no_outgoing_lanes():
    sc = t_junction(exit_e=0)
    # N left goes east; E has no outgoing lanes
    res = analytic.evaluate(sc)
    msgs = [w for w in res.warnings if "nowhere to go" in w]
    assert len(msgs) == 1
    assert "454 veh/h turning left from road N" in msgs[0] and "road E has no outgoing lanes" in msgs[0]
    assert "Give road E outgoing lanes or set that turn to 0." in msgs[0]


def test_no_warning_when_the_road_has_lanes_or_no_volume():
    assert not [w for w in analytic.evaluate(t_junction(exit_e=2)).warnings if "nowhere to go" in w]
    sc = t_junction(exit_e=0)
    sc.movements[1].volume_vph = 0  # the left turn has no volume
    assert not [w for w in analytic.evaluate(sc).warnings if "nowhere to go" in w]


def test_warning_when_no_road_leaves_that_way():
    sc = t_junction(exit_e=2)
    sc.movements.append(Movement(from_approach="N", turn="through", volume_vph=200))  # nothing to the south
    msgs = [w for w in analytic.evaluate(sc).warnings if "nowhere to go" in w]
    assert any("200 veh/h going straight on from road N" in m and "no road leaves in that direction" in m for m in msgs)


def test_network_warns_for_a_turn_percentage_with_no_destination():
    net = single(t_junction(exit_e=0))
    net.inflows = {"J1:N": 800.0, "J1:W": 300.0}
    net.turns = {"J1:N": {"left": 50, "through": 0, "right": 50}}
    res = netmod.evaluate_network(net)
    msgs = [w for w in res.warnings if "nowhere to go" in w]
    assert any(w.startswith("J1: about 400 veh/h turning left from road N") and "road E has no outgoing lanes" in w for w in msgs)


def test_network_without_dropped_turns_has_no_such_warning():
    net = single(roundabout(2, 2, 40.0))
    net.inflows = {f"J1:{i}": 300.0 for i in "NESW"}
    assert not [w for w in netmod.evaluate_network(net).warnings if "nowhere to go" in w]


# ------------------------------------------------------------------------------------------------ SUMO ring
def test_ring_xml_has_roundabout_element_ring_edges_and_lanes(tmp_path: Path):
    f = sumo.build_files(roundabout(3, 3, 80.0), tmp_path)
    nodes = {n.get("id"): n for n in root(f["nod"]).findall("node")}
    assert "C" not in nodes and {"R_N", "R_E", "R_S", "R_W"} <= set(nodes)
    edges = {e.get("id"): e for e in root(f["edg"]).findall("edge")}
    rb = root(f["edg"]).find("roundabout")
    assert rb is not None and rb.get("edges").split() == ["ring_N", "ring_E", "ring_S", "ring_W"]
    assert all(edges[e].get("numLanes") == "3" for e in ("ring_N", "ring_E", "ring_S", "ring_W"))
    # clockwise: each ring edge leaves its own node for the next road's node
    assert (edges["ring_N"].get("from"), edges["ring_N"].get("to")) == ("R_N", "R_E")
    assert (edges["ring_W"].get("from"), edges["ring_W"].get("to")) == ("R_W", "R_N")
    # the arms meet the ring, not a centre node
    assert edges["in_N"].get("to") == "R_N" and edges["out_N"].get("from") == "R_N"
    # ring radius: inscribed radius minus half the circulating lanes' width
    x, y = float(nodes["R_N"].get("x")), float(nodes["R_N"].get("y"))
    assert math.hypot(x, y) == pytest.approx(80 / 2 - 3 * 3.5 / 2, abs=0.01)


def test_ring_connections_enter_circulate_and_exit(tmp_path: Path):
    f = sumo.build_files(roundabout(3, 3, 80.0), tmp_path)
    cons = [c.attrib for c in root(f["con"]).findall("connection")]
    entries = [c for c in cons if c["from"] == "in_N"]
    assert entries and all(c["to"] == "ring_N" for c in entries)
    assert {c["fromLane"] for c in entries} == {"0", "1", "2"}  # every entry lane reaches the ring
    assert {c["toLane"] for c in entries} == {"0", "1", "2"}  # and the entries use every ring lane
    assert {(c["fromLane"], c["toLane"]) for c in cons if c["from"] == "ring_W" and c["to"] == "ring_N"} == {("0", "0"), ("1", "1"), ("2", "2")}
    assert any(c["from"] == "ring_W" and c["to"] == "out_N" for c in cons)
    assert not any(c["from"] == "in_N" and c["to"].startswith("out_") for c in cons)  # nothing crosses a centre


def test_ring_keeps_rotary_flyover_deck(tmp_path: Path):
    sc = roundabout(4, 4, 130.0)
    sc.approaches[0].grade_sep = "flyover"
    for m in sc.movements:
        if m.from_approach == "N" and m.turn == "through":
            m.grade_separated = True
    f = sumo.build_files(sc, tmp_path)
    edges = {e.get("id"): e for e in root(f["edg"]).findall("edge")}
    assert "deck_N_S" in edges and edges["deck_N_S"].get("from") == "n_N" and edges["deck_N_S"].get("to") == "n_S"
    assert "ring_N" in edges


def test_objects_are_measured_from_the_ring_node(tmp_path: Path):
    from imvt.models import Placement

    sc = roundabout(2, 2, 100.0)
    sc.objects = [Placement(id="B1", type="barricade", road="N", side="entry", s_m=30, length_m=10, lanes=[0])]
    f = sumo.build_files(sc, tmp_path)
    nodes = {n.get("id"): n for n in root(f["nod"]).findall("node")}
    radius = 100 / 2 - 2 * 3.5 / 2
    assert float(nodes["x_N_1"].get("y")) == pytest.approx(radius + 30, abs=0.1)


def test_roundabout_with_one_usable_road_falls_back_to_a_priority_node(tmp_path: Path):
    sc = Scenario(
        approaches=[Approach(id="N", bearing_deg=0, lanes=2, exit_lanes=2), Approach(id="S", bearing_deg=180, lanes=0, exit_lanes=0)],
        movements=[Movement(from_approach="N", turn="u_turn", volume_vph=100)],
        control=Control(type="roundabout"),
    )
    f = sumo.build_files(sc, tmp_path)
    assert root(f["nod"]).find("node[@id='C']").get("type") == "priority"
    assert root(f["edg"]).find("roundabout") is None


def test_network_ring_nodes_are_prefixed_and_routes_go_round(tmp_path: Path):
    j = junction("J1", lanes=2)
    j.scenario.control = Control(type="roundabout", circulating_lanes=2, inscribed_diameter_m=60)
    net = single()
    net.junctions = [j]
    net.inflows = {"J1:N": 600.0, "J1:S": 300.0}
    net.turns = {"J1:N": {"left": 0, "through": 100, "right": 0}, "J1:S": {"left": 0, "through": 0, "right": 100}}
    solved = netmod.solve_volumes(net)
    f = sumo.build_network_files(solved, tmp_path)
    nodes = {n.get("id") for n in root(f["nod"]).findall("node")}
    assert {"J1_R_N", "J1_R_E", "J1_R_S", "J1_R_W"} <= nodes and "J1_C" not in nodes
    routes = [r.get("edges").split() for r in root(f["rou"]).findall("route")]
    assert any(r[0] == "J1_in_N" and r[-1] == "J1_out_S" and "J1_ring_N" in r and "J1_ring_E" in r for r in routes)
    assert root(f["edg"]).find("roundabout").get("edges").startswith("J1_ring_")


@needs_sumo
def test_ring_runs_in_sumo_and_serves_every_entry(tmp_path: Path):
    res = sumo.evaluate(roundabout(3, 3, 90.0, vol=300.0), sim_seconds=600, seed=2)
    assert res.engine == "sumo" and res.throughput_vph > 0
    assert any("real ring" in n for n in res.notes)
    assert not any("priority node" in w for w in res.warnings)
    assert all(a.volume_vph > 0 for a in res.approaches)
    assert res.avg_delay_s < 120.0  # light load on a 3-lane ring: no gridlock


@needs_sumo
def test_ring_vehicles_give_way_to_the_ring(tmp_path: Path):
    """netconvert marks the entry links as yielding (minor) and the ring links as major."""
    f = sumo.build_files(roundabout(2, 2, 60.0), tmp_path)
    import subprocess

    subprocess.run(
        ["netconvert", "--node-files", f["nod"].name, "--edge-files", f["edg"].name, "--connection-files", f["con"].name,
         "--output-file", f["net"].name, "--lefthand", "true", "--no-warnings", "true", "--no-turnarounds", "true"],
        cwd=tmp_path, check=True, capture_output=True,
    )
    net = ET.parse(f["net"]).getroot()
    ring = [c for c in net.findall("connection") if c.get("from", "").startswith("ring_") and c.get("to", "").startswith("ring_")]
    entry = [c for c in net.findall("connection") if c.get("from", "").startswith("in_")]
    assert ring and all(c.get("state") == "M" for c in ring)
    assert entry and all(c.get("state") == "m" for c in entry)


@needs_sumo
def test_network_with_a_ring_runs_and_reports_the_dropped_turn():
    j = junction("J1", lanes=2)
    j.scenario.control = Control(type="roundabout", circulating_lanes=2, inscribed_diameter_m=60)
    j.scenario.approaches[1].exit_lanes = 0  # E: nothing leaves that way
    net = single()
    net.junctions = [j]
    net.inflows = {"J1:N": 400.0, "J1:S": 300.0, "J1:W": 300.0}
    net.turns = {"J1:N": {"left": 50, "through": 50, "right": 0}, "J1:S": {"left": 0, "through": 60, "right": 40}, "J1:W": {"left": 0, "through": 60, "right": 40}}
    res = netmod.evaluate_network(net, engine="sumo")
    assert res.engine == "sumo" and res.throughput_vph > 0
    assert any("nowhere to go" in w for w in res.warnings)
    assert any("real ring" in n for n in res.junctions["J1"].notes)
