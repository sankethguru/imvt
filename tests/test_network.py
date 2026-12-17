"""Network solver, capacity capping, spillback, progression factor (v0.8). Hand-computed expectations inline."""

import pytest
from netfix import corridor, grid_2x2, junction, single

from imvt import engine as engine_pkg
from imvt import greenwave, network
from imvt.engine import analytic
from imvt.models import ArmRef, Link, Movement, NetJunction, Network


def only_inflows(n: Network, **flows: float) -> None:
    """Zero every boundary arm's entry volume (a missing inflow keeps the junction's own volume), then set some."""
    linked = {f"{e.junction}:{e.arm}" for lk in n.links for e in (lk.a, lk.b)}
    n.inflows = {
        f"{j.id}:{a.id}": 0.0 for j in n.junctions for a in j.scenario.approaches if f"{j.id}:{a.id}" not in linked
    }
    for k, v in flows.items():
        n.inflows[k.replace("_", ":")] = v


def add_u_turns(n: Network, *keys: str) -> None:
    """U-turn movements are not in the default junction; add them on the given arms ("J1:E")."""
    for key in keys:
        jid, arm = key.split(":")
        sc = next(j.scenario for j in n.junctions if j.id == jid)
        sc.movements.append(Movement(from_approach=arm, turn="u_turn", volume_vph=0.0))


def test_single_junction_network_reproduces_scenario():
    n = single()
    base = engine_pkg.evaluate(n.junctions[0].scenario)
    res = network.evaluate_network(n)
    r = res.junctions["J1"]
    assert r.avg_delay_s == pytest.approx(base.avg_delay_s, rel=1e-9)
    assert r.throughput_vph == pytest.approx(base.throughput_vph, rel=1e-9)
    assert res.links == []


def test_two_junction_volumes_by_hand():
    # J1:W 1000 veh/h through -> link L1 carries 1000 -> J2:W splits 50% through / 50% left.
    # left from W (bearing 270) goes to N (270 + 90 = 0 deg), through to E.
    n = corridor(2)
    only_inflows(n, J1_W=1000.0)
    n.turns = {"J1:W": {"through": 100}, "J2:W": {"through": 50, "left": 50}}
    flow = network.solve_flows(n)
    assert flow.arrivals[("J2", "W")] == pytest.approx(1000.0, abs=0.05)
    assert flow.demand[("J2", "W", "through")] == pytest.approx(500.0, abs=0.05)
    assert flow.demand[("J2", "W", "left")] == pytest.approx(500.0, abs=0.05)
    assert flow.exits[("J2", "E")] == pytest.approx(500.0, abs=0.05)
    assert flow.exits[("J2", "N")] == pytest.approx(500.0, abs=0.05)
    solved = network.solve_volumes(n)
    vols = {(m.from_approach, m.turn): m.volume_vph for m in solved.junctions[1].scenario.movements}
    assert vols[("W", "through")] == pytest.approx(500.0, abs=0.05)
    assert vols[("W", "left")] == pytest.approx(500.0, abs=0.05)
    assert flow.boundary_in == 1000.0


def test_loop_fixed_point_by_hand():
    # J1:E sends 40% back east (U-turn), J2:W sends 50% back west (U-turn), rest through.
    # A(J2:W) = 1000 + 0.4 A(J1:E); A(J1:E) = 0.5 A(J2:W)  =>  A(J2:W) = 1000 / (1 - 0.2) = 1250, A(J1:E) = 625.
    n = corridor(2)
    only_inflows(n, J1_W=1000.0)
    add_u_turns(n, "J1:E", "J2:W")
    n.turns = {"J1:W": {"through": 100}, "J1:E": {"u_turn": 40, "through": 60}, "J2:W": {"u_turn": 50, "through": 50}}
    flow = network.solve_flows(n)
    assert flow.converged and flow.iterations > 2
    assert flow.arrivals[("J2", "W")] == pytest.approx(1250.0, abs=0.1)
    assert flow.arrivals[("J1", "E")] == pytest.approx(625.0, abs=0.1)
    assert abs(flow.conservation_error) < 0.1


def test_grid_converges_and_conserves():
    n = grid_2x2(500.0)
    flow = network.solve_flows(n)
    assert flow.converged
    assert flow.boundary_in == pytest.approx(4000.0)  # 8 boundary arms x 500
    assert flow.boundary_out + flow.lost == pytest.approx(4000.0, abs=0.5)
    assert flow.lost == pytest.approx(0.0, abs=0.5)
    # link volumes are the exit flows of the upstream arm
    res = network.evaluate_network(n)
    assert res.throughput_vph == pytest.approx(4000.0, rel=0.01)
    for lk in res.links:
        assert lk.volume_ab_vph > 0 and lk.volume_ba_vph > 0
        assert lk.length_m == 300.0


def test_missing_turns_default_to_current_shares_then_60_20_20():
    n = single()
    n.turns = {}
    sc = n.junctions[0].scenario
    for m in sc.movements:
        m.volume_vph = 0.0
    n.inflows = {"J1:N": 1000.0}
    flow = network.solve_flows(n)
    assert flow.demand[("J1", "N", "through")] == pytest.approx(600.0)
    assert flow.demand[("J1", "N", "left")] == pytest.approx(200.0)
    assert flow.demand[("J1", "N", "right")] == pytest.approx(200.0)


def test_turns_normalised_over_allowed_movements():
    n = single()
    for m in n.junctions[0].scenario.movements:
        if m.from_approach == "N" and m.turn == "right":
            m.allowed = False
    n.inflows = {"J1:N": 900.0}
    n.turns = {"J1:N": {"left": 20, "through": 60, "right": 20}}  # right is not allowed -> 25 / 75
    flow = network.solve_flows(n)
    assert flow.demand[("J1", "N", "left")] == pytest.approx(225.0)
    assert flow.demand[("J1", "N", "through")] == pytest.approx(675.0)


def test_non_convergence_warns():
    n = corridor(2)
    only_inflows(n, J1_W=100.0)
    add_u_turns(n, "J1:E", "J2:W")
    n.turns = {"J1:W": {"through": 100}, "J1:E": {"u_turn": 100}, "J2:W": {"u_turn": 100}}
    flow = network.solve_flows(n)
    assert not flow.converged
    assert "did not converge" in flow.warnings[0]


def test_capacity_capping_feeds_downstream():
    n = corridor(2)
    j1 = n.junctions[0].scenario
    for a in j1.approaches:
        a.lanes = 1
        a.exit_lanes = 1
    only_inflows(n, J1_W=2000.0)
    n.turns = {"J1:W": {"through": 100}, "J2:W": {"through": 100}}
    res = network.evaluate_network(n)
    m = next(x for x in res.junctions["J1"].movements if x.from_approach == "W" and x.turn == "through")
    pcu = j1.mean_pcu_per_vehicle()
    served = m.capacity_pcu / pcu  # veh/h
    assert served < 2000.0 and m.v_c > 1
    assert res.links[0].volume_ab_vph == pytest.approx(served, rel=0.01)
    assert res.throughput_vph == pytest.approx(served, rel=0.02)


def _spill_network(length_each: float = 40.0) -> Network:
    n = corridor(2, spacing_m=2 * length_each)
    for j in n.junctions:
        for a in j.scenario.approaches:
            a.lanes = 1
            a.exit_lanes = 1
    n.junctions[1].scenario.control.phases[1].green_s = 8
    n.junctions[1].scenario.control.phases[0].green_s = 60
    only_inflows(n, J1_W=800.0)
    n.turns = {"J1:W": {"through": 100}, "J2:W": {"through": 100}}
    return n


def test_spillback_detected_and_caps_upstream():
    n = _spill_network()
    res = network.evaluate_network(n)
    lk = res.links[0]
    assert lk.length_m == 80.0 and lk.spillback_ab and not lk.spillback_ba
    assert lk.queue_ab_m > lk.length_m - 10.0
    assert "Queue on L1 towards J2 reaches J1: J1's eastbound exits are blocked" in res.warnings
    # upstream capacity into the link is cut
    free = analytic.evaluate(network.solve_volumes(n).junctions[0].scenario)
    cap_free = next(m.capacity_pcu for m in free.movements if m.from_approach == "W" and m.turn == "through")
    cap_now = next(
        m.capacity_pcu for m in res.junctions["J1"].movements if (m.from_approach, m.turn) == ("W", "through")
    )
    assert cap_now < 0.5 * cap_free


def test_no_spillback_on_long_link_or_light_demand():
    n = _spill_network(length_each=200.0)
    only_inflows(n, J1_W=100.0)
    res = network.evaluate_network(n)
    assert not any(lk.spillback_ab or lk.spillback_ba for lk in res.links)
    assert not any("reaches" in w for w in res.warnings)


def test_progression_factor_values():
    # PF = (1 - P) fPA / (1 - g/C), P = min(1, 1.333 g/C), fPA = 1.15 (arrival type 4)
    assert analytic.progression_factor(0.5, 4) == pytest.approx(0.3335 * 1.15 / 0.5)  # 0.76705
    assert analytic.progression_factor(0.5, 4) == pytest.approx(0.76705, abs=1e-5)
    assert analytic.progression_factor(0.4, 4) == pytest.approx(0.4668 * 1.15 / 0.6)  # 0.89470
    assert analytic.progression_factor(0.3, 4) == pytest.approx(0.6001 * 1.15 / 0.7)  # 0.98588
    assert analytic.progression_factor(0.1, 4) == 1.0  # raw formula 1.107, capped at 1
    for gc in (0.1, 0.3, 0.5, 0.8):
        assert analytic.progression_factor(gc, 3) == pytest.approx(1.0)


def test_progression_lowers_uniform_delay_exactly_by_pf():
    sc = junction("J1", 40, 40).scenario
    for m in sc.movements:
        m.volume_vph = 300.0
    base = analytic.evaluate(sc)
    coord = analytic.evaluate(sc, progression={("W", "through")})
    b = next(m for m in base.movements if (m.from_approach, m.turn) == ("W", "through"))
    c = next(m for m in coord.movements if (m.from_approach, m.turn) == ("W", "through"))
    # g = 40 + 3 - 2 = 41 s, C = 90 s: g/C = 0.45556, PF = (1 - 0.60724) x 1.15 / 0.54444 = 0.82961
    gc = 41.0 / 90.0
    pf = (1 - 1.333 * gc) * 1.15 / (1 - gc)
    assert pf == pytest.approx(0.8296, abs=1e-4)
    d1 = 0.5 * 90 * (1 - gc) ** 2 / (1 - min(1.0, b.v_c) * gc)
    assert b.delay_s - c.delay_s == pytest.approx(d1 * (1 - pf), rel=1e-6)
    other = next(m for m in coord.movements if (m.from_approach, m.turn) == ("E", "through"))
    assert other.delay_s == next(m for m in base.movements if (m.from_approach, m.turn) == ("E", "through")).delay_s


def test_green_wave_lowers_corridor_delay_and_is_off_when_misaligned():
    n = corridor(3)
    plain = network.evaluate_network(n)
    waved, plan = greenwave.apply_green_wave(n)
    res = network.evaluate_network(waved)
    assert res.avg_delay_s < plain.avg_delay_s
    assert res.offsets_s == {"J1": 0.0, "J2": 36.0, "J3": 72.0}
    assert any("arrival type 4" in x for x in res.notes)
    # enabled but offsets wrecked: no progression, a warning says so
    bad = waved.model_copy(deep=True)
    bad.junctions[1].offset_s = 10.0
    bad.junctions[2].offset_s = 50.0
    r2 = network.evaluate_network(bad)
    assert r2.avg_delay_s == pytest.approx(plain.avg_delay_s)
    assert any("off the green wave" in w for w in r2.warnings)


def test_different_cycles_disable_progression():
    n = corridor(2)
    n.junctions[1].scenario.control.phases[0].green_s = 20
    n.green_wave.enabled = True
    res = network.evaluate_network(n)
    assert any("different cycles" in w for w in res.warnings)


def test_compare_networks_green_wave():
    base = corridor(3)
    prop, _ = greenwave.apply_green_wave(base)
    comp = network.compare_networks(base, prop)
    assert comp.delta_avg_delay_s < 0 and comp.delta_total_delay_veh_h < 0
    assert "cuts average delay" in comp.summary


def test_unserved_movement_error_names_junction():
    n = single()
    n.junctions[0].scenario.control.phases.pop()
    with pytest.raises(ValueError, match="J1:"):
        network.evaluate_network(n)


def test_link_geometry_helpers():
    n = corridor(2, spacing_m=300)
    assert network.link_length_m(n, n.links[0]) == 300.0
    assert network.link_between(n, "J2", "J1")[1:] == ("W", "E")
    assert network.heading_word(90) == "eastbound" and network.heading_word(359) == "northbound"
    assert Link(id="x", a=ArmRef(junction="J1", arm="E"), b=ArmRef(junction="J2", arm="W")).a.key() == "J1:E"


def test_approach_level_to_defaults_and_normalises():
    """v0.17: `level_to` is optional; equal to `level` it is dropped (a plain road), different it is a ramp."""
    from imvt.models import Approach

    a = Approach(id="N", bearing_deg=0)
    assert a.level == "ground" and a.level_to is None
    assert Approach(id="N", bearing_deg=0, level="flyover", level_to="flyover").level_to is None
    ramp = Approach(id="N", bearing_deg=0, level="ground", level_to="flyover")
    assert ramp.level_to == "flyover"


def _road_junction(jid: str = "R1", lanes: int = 2):
    """A 2-arm uncontrolled pseudo-junction (a road without a junction on it): W <-> E, level flyover."""
    from imvt import osm

    sc = osm.blank_junction(4).model_copy(deep=True)
    sc.approaches = [a for a in sc.approaches if a.id in ("E", "W")]
    for a in sc.approaches:
        a.lanes = lanes
        a.exit_lanes = lanes
        a.level = "flyover"
        a.zebra = False
        a.length_m = 300
    sc.movements = [m for m in sc.movements if m.from_approach in ("E", "W") and m.turn == "through"]
    for m in sc.movements:
        m.volume_vph = 900
    sc.control.type = "uncontrolled"
    sc.control.phases = []
    return NetJunction(id=jid, scenario=sc, kind="road")


def test_road_pseudo_junction_has_near_zero_delay_and_does_not_count_toward_the_cap():
    from imvt.models import MAX_NETWORK_ENTRIES, MAX_NETWORK_JUNCTIONS

    net = Network(junctions=[_road_junction("R1")], inflows={"R1:W": 900, "R1:E": 900})
    assert net.junctions[0].kind == "road"
    res = network.evaluate_network(net)
    assert res.junctions["R1"].avg_delay_s < 1.0
    # 16 junctions + 8 roads is valid, a 17th junction is not
    js = [NetJunction(id=f"J{i}", scenario=_road_junction().scenario) for i in range(1, MAX_NETWORK_JUNCTIONS + 1)]
    rs = [_road_junction(f"R{i}") for i in range(1, MAX_NETWORK_ENTRIES - MAX_NETWORK_JUNCTIONS + 1)]
    Network(junctions=js + rs)
    with pytest.raises(ValueError):
        Network(junctions=[*js, NetJunction(id="J17", scenario=_road_junction().scenario)])
    with pytest.raises(ValueError):
        Network(junctions=[*js[:2], *[_road_junction(f"R{i}") for i in range(1, 24)]])


def test_road_pseudo_junction_exports_to_sumo(tmp_path):
    from imvt.engine import sumo

    net = Network(junctions=[_road_junction("R1")], inflows={"R1:W": 900, "R1:E": 900})
    files = sumo.build_network_files(network.solve_volumes(net), tmp_path)
    assert files["edg"].exists() and files["rou"].exists()


def test_v018_levels_shape_cap_and_merge_split_junctions():
    """v0.18: second levels parse, shapes hold 200 points, merge / split junctions carry a label."""
    from imvt.models import Approach

    for lv in ("flyover2", "underpass2", "flyover", "underpass"):
        assert Approach(id="N", bearing_deg=0, level=lv).level == lv
    assert Approach(id="N", bearing_deg=0, level="ground", level_to="flyover2").level_to == "flyover2"
    with pytest.raises(ValueError):
        Approach(id="N", bearing_deg=0, level="flyover3")
    pts = [(0.0, 40.0 + i) for i in range(200)]
    assert len(Approach(id="N", bearing_deg=0, shape=pts).shape) == 200
    with pytest.raises(ValueError):
        Approach(id="N", bearing_deg=0, shape=[*pts, (0.0, 300.0)])
    j = _road_junction("J1")
    m = NetJunction(id="J2", scenario=j.scenario, kind="merge", label="M1")
    s = NetJunction(id="J3", scenario=j.scenario, kind="split", label="S1")
    assert (m.kind, m.label, s.kind, s.label) == ("merge", "M1", "split", "S1")
    assert NetJunction(id="J4", scenario=j.scenario).label is None


def test_flyover2_road_runs_in_the_analytic_engine():
    j = _road_junction("R1")
    for a in j.scenario.approaches:
        a.level = "flyover2"
    net = Network(junctions=[j], inflows={"R1:W": 900, "R1:E": 900})
    assert network.evaluate_network(net).junctions["R1"].avg_delay_s < 1.0


def _ramp_point(
    kind: str,
    ramp_lanes: int = 1,
    host_lanes: int = 2,
    out_lanes: int | None = None,
    host_vph: float = 1200,
    ramp_vph: float = 600,
):
    """A merge / split point as a 3-arm scenario: host W <-> E (travel east), one-way ramp arm (bearing 270 / 90)."""
    from imvt import osm
    from imvt.models import Approach

    sc = osm.blank_junction(4).model_copy(deep=True)
    sc.approaches = [a for a in sc.approaches if a.id in ("E", "W")]
    for a in sc.approaches:
        a.lanes = host_lanes
        a.exit_lanes = host_lanes if a.id == "W" or out_lanes is None else out_lanes
        a.length_m = 300
    if kind == "merge":
        sc.approaches.append(
            Approach(id="R", bearing_deg=270, lanes=ramp_lanes, exit_lanes=0, length_m=200, attach_offset_m=(0, 8))
        )
    else:
        sc.approaches.append(
            Approach(id="R", bearing_deg=90, lanes=0, exit_lanes=ramp_lanes, length_m=200, attach_offset_m=(0, 8))
        )
    sc.movements = [m for m in sc.movements if m.turn == "through" and m.from_approach in ("E", "W")]
    from imvt.models import Movement

    if kind == "merge":
        sc.movements.append(Movement(from_approach="R", turn="through", volume_vph=ramp_vph))
    for m in sc.movements:
        if m.from_approach == "W":
            m.volume_vph = host_vph
        elif m.from_approach == "E":
            m.volume_vph = 400
    sc.control.type = "uncontrolled"
    sc.control.phases = []
    return sc


def test_v0181_merge_point_is_rated_by_merge_capacity_not_give_way():
    sc = _ramp_point("merge")
    plain = analytic.evaluate(sc)
    merged = analytic.evaluate(sc, ramp_kind="merge")
    r = next(m for m in merged.movements if m.from_approach == "R")
    h = next(m for m in merged.movements if m.from_approach == "W")
    assert any("Merge point" in n for n in merged.notes)
    # a ramp lane merging into the kerb lane of a 1200 PCU/h, 2-lane road: capacity 1800 e^(-600/1800) = 1290 PCU/h
    assert r.v_c < 0.8 and r.delay_s < 15
    assert h.delay_s < 3.0
    assert plain.avg_delay_s > merged.avg_delay_s, "give-way gap acceptance over-states the delay of a merge"
    assert not any("crude gap-acceptance" in w for w in merged.warnings)


def test_v0181_merge_with_room_has_no_merge_and_overload_costs_delay():
    free = analytic.evaluate(_ramp_point("merge", out_lanes=3), ramp_kind="merge")
    assert any("nothing merges" in n for n in free.notes)
    assert next(m for m in free.movements if m.from_approach == "R").delay_s < 2
    heavy = analytic.evaluate(_ramp_point("merge", host_vph=2400, ramp_vph=1800), ramp_kind="merge")
    r = next(m for m in heavy.movements if m.from_approach == "R")
    assert r.v_c > 1 and r.delay_s > 60, "ramp + host flows exceed the lanes after the merge"


def test_v0181_split_point_and_network_evaluation_use_the_ramp_kind():
    res = analytic.evaluate(_ramp_point("split", ramp_vph=0), ramp_kind="split")
    assert any("Split point" in n for n in res.notes)
    j = NetJunction(id="M1", scenario=_ramp_point("merge"), kind="merge", label="M1", accel_m=180)
    assert j.accel_m == 180
    with pytest.raises(ValueError):
        NetJunction(id="M2", scenario=_ramp_point("merge"), kind="merge", accel_m=20)
    net = Network(junctions=[j], inflows={"M1:W": 1200, "M1:E": 400, "M1:R": 600})
    out = network.evaluate_network(net)
    assert any("Merge point" in n for n in out.junctions["M1"].notes)


def test_v0181_minimum_road_length_is_15_m():
    from imvt.models import Approach

    assert Approach(id="N", bearing_deg=0, length_m=15).length_m == 15
    with pytest.raises(ValueError):
        Approach(id="N", bearing_deg=0, length_m=14)
