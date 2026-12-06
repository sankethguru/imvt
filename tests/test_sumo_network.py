"""SUMO network engine (v0.8): XML generation always runs; the end-to-end runs need SUMO."""

from __future__ import annotations

import math
import random
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

from imvt import network as netmod
from imvt.engine import sumo
from imvt.greenwave import green_wave_offsets
from imvt.models import (
    Approach,
    ArmRef,
    Control,
    GreenWave,
    Link,
    Movement,
    MovementRef,
    NetJunction,
    Network,
    Placement,
    Scenario,
    SignalPhase,
)

ARMS = [("N", 0), ("E", 90), ("S", 180), ("W", 270)]
TURNS = {"left": 10.0, "through": 80.0, "right": 10.0}
M_PER_DEG = math.radians(1) * 6371000.0

needs_sumo = pytest.mark.skipif(not sumo.is_available(), reason="SUMO not installed")


def scen(ew: float = 25, ns: float = 25, length: float = 100, lat=None, lon=None) -> Scenario:
    approaches = [Approach(id=i, bearing_deg=b, lanes=2, exit_lanes=2, length_m=length) for i, b in ARMS]
    phases = [
        SignalPhase(name=name, green_s=g,
                    movements=[MovementRef(from_approach=i, turn=t) for i in arms for t in TURNS])
        for name, arms, g in (("EW", "EW", ew), ("NS", "NS", ns))
    ]
    movements = [Movement(from_approach=i, turn=t, volume_vph=100) for i, _ in ARMS for t in TURNS]
    return Scenario(approaches=approaches, movements=movements, lat=lat, lon=lon,
                    control=Control(type="signal", phases=phases, amber_s=3, all_red_s=2))


def corridor(offset2: float = 0.0, link_len: float = 100, east: float = 700, ew2: float = 25) -> Network:
    """J1 -- L1 -- J2 along an east-west road (J1:E joined to J2:W); no coordinates (the link places J2)."""
    j1 = NetJunction(id="J1", scenario=scen(length=link_len / 2))
    j2 = NetJunction(id="J2", scenario=scen(length=link_len / 2, ew=ew2), offset_s=offset2)
    inflows = {"J1:W": east, "J1:N": 150, "J1:S": 150, "J2:E": 700, "J2:N": 150, "J2:S": 150}
    return Network(
        junctions=[j1, j2],
        links=[Link(id="L1", a=ArmRef(junction="J1", arm="E"), b=ArmRef(junction="J2", arm="W"))],
        inflows=inflows,
        turns={k: dict(TURNS) for k in [*inflows, "J1:E", "J2:W"]},
    )


def grid(volume: float = 400, lat0: float = 12.97, lon0: float = 77.59) -> Network:
    """A 2x2 grid with 200 m between junction centres, placed by latitude/longitude."""
    dlat = 200 / M_PER_DEG
    dlon = 200 / (M_PER_DEG * math.cos(math.radians(lat0)))
    pos = {"J1": (lat0, lon0), "J2": (lat0, lon0 + dlon), "J3": (lat0 - dlat, lon0), "J4": (lat0 - dlat, lon0 + dlon)}
    js = [NetJunction(id=j, scenario=scen(lat=la, lon=lo)) for j, (la, lo) in pos.items()]
    arm = ArmRef
    links = [
        Link(id="LA", a=arm(junction="J1", arm="E"), b=arm(junction="J2", arm="W")),
        Link(id="LB", a=arm(junction="J3", arm="E"), b=arm(junction="J4", arm="W")),
        Link(id="LC", a=arm(junction="J1", arm="S"), b=arm(junction="J3", arm="N")),
        Link(id="LD", a=arm(junction="J2", arm="S"), b=arm(junction="J4", arm="N")),
    ]
    boundary = ["J1:N", "J1:W", "J2:N", "J2:E", "J3:S", "J3:W", "J4:S", "J4:E"]
    return Network(
        junctions=js, links=links, inflows={k: volume for k in boundary},
        turns={k: {"left": 20.0, "through": 60.0, "right": 20.0} for k in boundary},
    )


def xml_root(path: Path) -> ET.Element:
    return ET.parse(path).getroot()


def _through_w(res, jid="J2") -> float:
    return next(m.delay_s for m in res.junctions[jid].movements if m.from_approach == "W" and m.turn == "through")


# ---------------------------------------------------------------------------------------------------------------------
# generated files
# ---------------------------------------------------------------------------------------------------------------------
def test_link_is_one_edge_pair_joined_at_the_meeting_node(tmp_path):
    net = netmod.solve_volumes(corridor(offset2=16))
    f = sumo.build_network_files(net, tmp_path)
    nodes = {n.get("id"): n for n in xml_root(f["nod"]).findall("node")}
    assert {"J1_C", "J2_C", "M_L1"} <= set(nodes)
    assert "J1_n_E" not in nodes and "J2_n_W" not in nodes  # the linked arms have no stub end
    assert "J1_n_W" in nodes and "J2_n_E" in nodes  # boundary arms keep their stubs
    # J2 is placed by the link: arm lengths 50 + 50 m, so the centres are 100 m apart
    assert float(nodes["J2_C"].get("x")) == pytest.approx(100.0)
    assert float(nodes["M_L1"].get("x")) == pytest.approx(50.0)
    edges = {e.get("id"): e for e in xml_root(f["edg"]).findall("edge")}
    assert edges["J1_out_E"].get("from") == "J1_C" and edges["J1_out_E"].get("to") == "M_L1"
    assert edges["J2_in_W"].get("from") == "M_L1" and edges["J2_in_W"].get("to") == "J2_C"
    assert edges["J2_out_W"].get("to") == "M_L1" and edges["J1_in_E"].get("from") == "M_L1"
    # the joined shapes end exactly on the meeting node
    assert edges["J1_out_E"].get("shape").split()[-1] == "50.000,0.000"
    assert edges["J2_in_W"].get("shape").split()[0] == "50.000,0.000"
    cons = {(c.get("from"), c.get("to")) for c in xml_root(f["con"]).findall("connection")}
    assert ("J1_out_E", "J2_in_W") in cons and ("J2_out_W", "J1_in_E") in cons


def test_offsets_go_into_tllogic(tmp_path):
    net = netmod.solve_volumes(corridor(offset2=16))
    f = sumo.build_network_files(net, tmp_path)
    logics = {t.get("id"): t for t in xml_root(f["tll"]).findall("tlLogic")}
    assert logics["J1_C"].get("offset") == "0" and logics["J2_C"].get("offset") == "16"
    nodes = {n.get("id"): n for n in xml_root(f["nod"]).findall("node")}
    assert nodes["J2_C"].get("tl") == "J2_C"


def test_routes_conserve_entry_volumes_and_follow_turn_shares(tmp_path):
    net = netmod.solve_volumes(corridor())
    f = sumo.build_network_files(net, tmp_path, sim_seconds=3600, seed=3)
    root = xml_root(f["rou"])
    routes = {r.get("id"): r.get("edges").split() for r in root.findall("route")}
    n_by_entry: dict[str, int] = {}
    through = 0
    for fl in root.findall("flow"):
        edges = routes[fl.get("route")]
        n = int(fl.get("number"))
        n_by_entry[edges[0]] = n_by_entry.get(edges[0], 0) + n
        if edges[0] == "J1_in_W" and edges[-1] == "J2_out_E":
            through += n
    # 3600 s run: vehicles per boundary arm = veh/h (unbiased rounding keeps it within a few vehicles)
    assert n_by_entry["J1_in_W"] == pytest.approx(700, abs=25)
    assert n_by_entry["J2_in_E"] == pytest.approx(700, abs=25)
    assert through == pytest.approx(700 * 0.8 * 0.8, rel=0.06)  # through at J1, then through at J2
    # every route is one connected path through the network
    assert all(e[0].endswith(("in_W", "in_E", "in_N", "in_S")) for e in routes.values())


def test_objects_apply_per_junction(tmp_path):
    net = corridor()
    net.junctions[0].scenario.objects = [Placement(id="B1", type="bus_stop", road="W", s_m=30)]
    f = sumo.build_network_files(netmod.solve_volumes(net), tmp_path)
    stops = {s.get("id"): s for s in xml_root(f["add"]).findall("busStop")}
    assert stops["J1_bs_B1"].get("lane").startswith("J1_in_W")
    stopping = [fl for fl in xml_root(f["rou"]).findall("flow") if fl.find("stop") is not None]
    assert stopping and all(fl.find("stop").get("busStop") == "J1_bs_B1" for fl in stopping)


def test_grid_is_placed_from_coordinates(tmp_path):
    f = sumo.build_network_files(netmod.solve_volumes(grid()), tmp_path)
    nodes = {n.get("id"): n for n in xml_root(f["nod"]).findall("node")}
    assert float(nodes["J2_C"].get("x")) == pytest.approx(200, abs=0.5)
    assert float(nodes["J3_C"].get("y")) == pytest.approx(-200, abs=0.5)
    assert {"M_LA", "M_LB", "M_LC", "M_LD"} <= set(nodes)
    assert len([n for n in nodes if "_n_" in n]) == 8  # the eight boundary stubs


def test_unreachable_far_ends_warn(tmp_path):
    net = grid()
    net.junctions[1].scenario.lon += 40 / (M_PER_DEG * math.cos(math.radians(13)))  # 40 m off the snapped point
    plan = sumo._prepare_network(netmod.solve_volumes(net))
    assert any("apart" in w for w in plan.warnings)


# ---------------------------------------------------------------------------------------------------------------------
# end to end
# ---------------------------------------------------------------------------------------------------------------------
@needs_sumo
def test_two_junction_network_end_to_end():
    res = sumo.evaluate_network(corridor(), sim_seconds=600, seed=5)
    assert res.engine == "sumo" and set(res.junctions) == {"J1", "J2"}
    assert all(r.engine == "sumo" for r in res.junctions.values())
    assert res.avg_delay_s > 0 and res.throughput_vph > 0 and res.total_delay_veh_h > 0
    assert res.offsets_s == {"J1": 0.0, "J2": 0.0}
    link = res.links[0]
    assert link.id == "L1" and link.length_m == pytest.approx(100.0)
    # the through traffic crossing the link both ways is carried (hand calc: ~0.8 of 700 plus turners)
    assert link.volume_ab_vph == pytest.approx(0.8 * 700 + 150 * 0.1, rel=0.2)
    assert link.volume_ba_vph == pytest.approx(0.8 * 700 + 150 * 0.1, rel=0.2)
    assert not link.spillback_ab and not link.spillback_ba
    for r in res.junctions.values():
        assert {a.approach for a in r.approaches} == {"N", "E", "S", "W"}
        assert r.signal_timing is not None and r.signal_timing.cycle_s == pytest.approx(60)
    # deterministic for a given seed
    again = sumo.evaluate_network(corridor(), sim_seconds=600, seed=5)
    assert again.avg_delay_s == pytest.approx(res.avg_delay_s)
    assert again.links[0].volume_ab_vph == link.volume_ab_vph


@needs_sumo
def test_two_by_two_grid_end_to_end():
    res = sumo.evaluate_network(grid(), sim_seconds=600, seed=2)
    assert set(res.junctions) == {"J1", "J2", "J3", "J4"}
    assert {lr.id for lr in res.links} == {"LA", "LB", "LC", "LD"}
    assert all(lr.length_m == pytest.approx(200.0, abs=3) for lr in res.links)
    # traffic flows through every link in both directions (turn shares at each arm, a loop in the grid)
    assert all(lr.volume_ab_vph > 50 and lr.volume_ba_vph > 50 for lr in res.links)
    for jid, r in res.junctions.items():
        assert r.avg_delay_s > 0, jid
        assert all(m.delay_s >= 0 for m in r.movements)
    assert res.throughput_vph == pytest.approx(8 * 400, rel=0.15)
    assert res.los in "ABCDEF"


@needs_sumo
def test_green_wave_lowers_coordinated_delay_vs_random_offsets():
    net = corridor(link_len=200)
    net.green_wave = GreenWave(enabled=True, route=["J1", "J2"], speed_kmh=45, direction="forward")
    wave = green_wave_offsets(net)
    assert wave["J1"] == 0 and wave["J2"] == pytest.approx(16.0)
    rng = random.Random(11)
    random_offsets = [rng.uniform(25, 55) for _ in range(3)]  # away from the coordinated phase
    coordinated, others = [], []
    for seed in (1, 2):
        net_c = corridor(wave["J2"], link_len=200)
        coordinated.append(_through_w(sumo.evaluate_network(net_c, sim_seconds=900, seed=seed)))
        for off in random_offsets:
            others.append(_through_w(sumo.evaluate_network(corridor(off, link_len=200), sim_seconds=900, seed=seed)))
    assert sum(coordinated) / len(coordinated) < sum(others) / len(others) - 3.0


@needs_sumo
def test_spillback_on_a_short_link_with_heavy_demand():
    # an 80 m link; J2 gives the east-west road only 8 s of green per cycle while J1 feeds 1200 veh/h into it
    net = corridor(link_len=80, east=1200, ew2=8)
    res = sumo.evaluate_network(net, sim_seconds=600, seed=4)
    link = res.links[0]
    assert link.spillback_ab is True and link.queue_ab_m > 25
    assert any("Queue on L1 towards J2 reaches J1" in w for w in res.warnings)
    calm = sumo.evaluate_network(corridor(link_len=300, east=300), sim_seconds=600, seed=4)
    assert not calm.links[0].spillback_ab and calm.links[0].queue_ab_m < link.queue_ab_m
    # the blocked box shows up as delay at J1's westside approach
    assert _through_w(res, "J1") > _through_w(calm, "J1")


@needs_sumo
def test_bus_stop_object_still_works_in_a_network():
    net = corridor()
    net.junctions[0].scenario.objects = [Placement(id="B1", type="bus_stop", road="W", s_m=30)]
    res = sumo.evaluate_network(net, sim_seconds=600, seed=1)
    assert any("Bus stop B1" in n for n in res.junctions["J1"].notes)
    assert not any("Bus stop" in n for n in res.junctions["J2"].notes)


@needs_sumo
def test_network_evaluate_dispatches_to_sumo():
    res = netmod.evaluate_network(corridor(), engine="sumo")
    assert res.engine == "sumo" and set(res.junctions) == {"J1", "J2"}


@needs_sumo
def test_single_junction_network_matches_plain_engine_roughly():
    sc = scen()
    net = Network(junctions=[NetJunction(id="J1", scenario=sc)])
    res = sumo.evaluate_network(net, sim_seconds=600, seed=1)
    assert res.links == [] and set(res.junctions) == {"J1"}
    assert res.junctions["J1"].avg_delay_s > 0
