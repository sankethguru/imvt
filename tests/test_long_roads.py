"""v0.13.2: roads up to 2,000 m (so a link between two junctions can be ~4 km)."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from imvt import network as netmod
from imvt.engine import analytic, sumo
from imvt.models import Approach, BusLane, LaneChange, Placement
from tests import netfix

needs_sumo = pytest.mark.skipif(not sumo.is_available(), reason="SUMO not installed")


def conflict_free(warnings: list[str]) -> list[str]:
    return [w for w in warnings if "Conflicting greens" not in w]


# ------------------------------------------------------------------ model limits
def test_models_accept_2000_m_and_reject_2001():
    assert Approach(id="N", bearing_deg=0, length_m=2000).length_m == 2000
    with pytest.raises(ValidationError):
        Approach(id="N", bearing_deg=0, length_m=2001)
    with pytest.raises(ValidationError):
        Approach(id="N", bearing_deg=0, length_m=39)
    assert LaneChange(s_m=2000, direction="in", lanes=3).s_m == 2000
    with pytest.raises(ValidationError):
        LaneChange(s_m=2001, direction="in", lanes=3)
    assert BusLane(start_m=2000).start_m == 2000
    with pytest.raises(ValidationError):
        BusLane(start_m=2001)
    p = Placement(id="b1", type="barricade", road="N", s_m=2000, length_m=2000)
    assert (p.s_m, p.length_m) == (2000, 2000)
    for kw in ({"s_m": 2001}, {"length_m": 2001}):
        with pytest.raises(ValidationError):
            Placement(id="b1", type="barricade", road="N", **kw)


# ------------------------------------------------------------------ analytic
def test_long_arm_features_stay_correct_at_2_km():
    sc = netfix.junction("J1", arm_len=2000.0).scenario
    north = next(a for a in sc.approaches if a.id == "N")
    north.lane_changes = [LaneChange(s_m=1800, direction="in", lanes=1)]
    north.bus_lane = BusLane(start_m=1500, end_m=30)
    res = analytic.evaluate(sc)
    assert res.avg_delay_s > 0
    far, near = analytic.bus_stretch(north)
    assert near == 30 and far <= 1500
    # a bus lane for the whole road ends at the road length (2 km), limited to where two or more lanes exist
    north.bus_lane = BusLane(start_m=None, end_m=30)
    far, _ = analytic.bus_stretch(north)
    assert far <= 2000


def test_link_travel_time_and_storage_use_the_real_length():
    long_net = netfix.corridor(2, spacing_m=4000.0)
    res = netmod.evaluate_network(long_net, engine="analytic")
    link = res.links[0]
    assert link.length_m == pytest.approx(4000.0)
    assert netmod.link_travel_s(long_net, long_net.links[0]) == pytest.approx(4000.0 / (30.0 / 3.6), rel=0.5)
    assert not link.spillback_ab and not link.spillback_ba, "4 km of storage does not fill at ordinary demand"
    assert not any("Queue on L1" in w for w in conflict_free(res.warnings))


def test_a_short_link_spills_back_where_a_long_one_does_not():
    def run(spacing: float) -> netmod.NetworkResults:
        net = netfix.corridor(2, spacing_m=spacing, inflow=1400)
        # J2 gives the east-west road almost no green, so the link between them fills up
        ew = next(p for p in net.junctions[1].scenario.control.phases if p.name == "E-W")
        ew.green_s = 6
        return netmod.evaluate_network(net, engine="analytic")

    short, long = run(100.0), run(4000.0)
    assert short.links[0].spillback_ab or short.links[0].spillback_ba
    assert not long.links[0].spillback_ab and not long.links[0].spillback_ba


# ------------------------------------------------------------------ SUMO
@needs_sumo
def test_sumo_builds_and_runs_a_4_km_link():
    net = netfix.corridor(2, spacing_m=4000.0, inflow=500)
    res = sumo.evaluate_network(net, sim_seconds=900, seed=3)
    assert res.engine == "sumo" and res.links[0].length_m == pytest.approx(4000.0)
    assert res.throughput_vph > 0
    assert any("Long roads" in w for w in res.warnings), "a 900 s run is too short for a 4 km link: say so"
    longer = sumo.evaluate_network(net, sim_seconds=2400, seed=3)
    assert not any("Long roads" in w for w in longer.warnings)
    assert longer.links[0].volume_ab_vph > res.links[0].volume_ab_vph


@needs_sumo
def test_sumo_single_junction_with_2_km_arms_and_no_warning_on_normal_roads():
    sc = netfix.junction("J1", arm_len=2000.0).scenario
    res = sumo.evaluate(sc, sim_seconds=600, seed=1)
    assert res.avg_delay_s > 0 and res.throughput_vph > 0
    assert any("Long roads" in w for w in res.warnings)
    normal = sumo.evaluate(netfix.junction("J1", arm_len=150.0).scenario, sim_seconds=600, seed=1)
    assert not any("Long roads" in w for w in normal.warnings)


def test_curved_road_shape_may_reach_2_km():
    import pytest

    from imvt.models import Approach, Scenario

    def scen(pt):
        arms = [Approach(id="N", bearing_deg=0, length_m=1900, shape=[[0, 600], pt]),
                Approach(id="S", bearing_deg=180)]
        return Scenario(approaches=arms)

    assert tuple(scen([0, 1900]).approaches[0].shape[-1]) == (0, 1900)
    with pytest.raises(ValueError):
        scen([0, 2001])
