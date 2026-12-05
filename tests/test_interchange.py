"""Big junctions: adaptive clustering, flyovers, service roads, attach offsets, fallback, nearby roads."""

from __future__ import annotations

import copy
import json
import math
from pathlib import Path

import pytest

from imvt import osm
from imvt.models import Scenario

FIXTURES = Path(__file__).parent / "fixtures"
LAT0, LON0 = 10.0, 20.0  # arbitrary; the interchange fixture is synthetic


def load(name: str) -> dict:
    return json.loads((FIXTURES / f"{name}.json").read_text())


@pytest.fixture(scope="module")
def doc() -> dict:
    return load("interchange")


@pytest.fixture(scope="module")
def sc(doc) -> Scenario:
    return osm.extract_junction(doc, LAT0, LON0)


def mains(sc):
    return [a for a in sc.approaches if a.role == "main"]


def services(sc):
    return [a for a in sc.approaches if a.role == "service"]


# ------------------------------------------------------------------ adaptive clustering


def test_cluster_chains_candidates_out_to_about_150_m(doc):
    net = osm._parse_network(doc)
    seed = min(net.candidates, key=lambda n: osm.haversine_m(LAT0, LON0, *net.coords[n]))
    cluster = osm._grow_cluster(net, seed)
    span = max(osm.haversine_m(*net.coords[a], *net.coords[b]) for a in cluster for b in cluster)
    assert len(cluster) == len(net.candidates)  # every junction node of the interchange
    assert 130 <= span <= 220
    assert max(osm.haversine_m(*net.coords[seed], *net.coords[n]) for n in cluster) > 60  # beyond the old limit


def test_cluster_stops_at_180_m_from_the_seed():
    # a chain of T junctions every 25 m along a street: the cluster must stop growing at 180 m
    elements, nid = [], 0
    spine = []
    for k in range(20):
        lat = LAT0 + k * 25 / 111195.0
        spine.append(nid := nid + 1)
        elements.append({"type": "node", "id": nid, "lat": lat, "lon": LON0})
    elements.append({"type": "way", "id": 1, "nodes": spine, "tags": {"highway": "secondary", "name": "Main Street"}})
    for k, n in enumerate(spine[1:-1], start=1):
        stub = 100 + k
        elements.append({"type": "node", "id": stub, "lat": LAT0 + k * 25 / 111195.0, "lon": LON0 + 0.0004})
        elements.append({"type": "way", "id": stub, "nodes": [n, stub], "tags": {"highway": "residential"}})
    net = osm._parse_network({"elements": elements})
    seed = spine[1]
    cluster = osm._grow_cluster(net, seed)
    assert 1 < len(cluster) < len(net.candidates)
    assert max(osm.haversine_m(*net.coords[seed], *net.coords[n]) for n in cluster) <= osm.CLUSTER_MAX_FROM_SEED_M


def test_existing_two_junction_fixture_still_splits():
    d = load("two_junctions")
    assert len(osm.list_junctions(d, 12.9716, 77.5946, radius_m=500)) == 2


# ------------------------------------------------------------------ flyovers and service roads


def test_interchange_has_at_most_12_roads(sc):
    assert len(sc.approaches) == 12
    assert len(osm.extract_junction(load("interchange"), LAT0, LON0).approaches) <= osm.MAX_ROADS


def test_four_main_roads_two_per_flyover_axis(sc):
    m = mains(sc)
    assert sorted(round(a.bearing_deg) for a in m) == [0, 90, 180, 270]
    assert all(a.flyover for a in m)
    assert {a.name for a in m} == {"Arterial 1", "Arterial 2"}
    assert sc.junction_name == "Arterial 1 × Arterial 2"


def test_service_roads_point_at_their_main_road(sc):
    ids = {a.id: a for a in sc.approaches}
    sv = services(sc)
    assert len(sv) == 8
    for a in sv:
        main = ids[a.service_of]
        assert main.role == "main" and main.flyover
        assert abs((a.bearing_deg - main.bearing_deg + 180) % 360 - 180) < 10
        assert not a.flyover
    # service roads on both sides of every main road
    for main in mains(sc):
        assert len([a for a in sv if a.service_of == main.id]) == 2


def test_service_roads_names_and_one_way(sc):
    by_name = {}
    for a in services(sc):
        by_name.setdefault(a.name, []).append(a)
    assert set(by_name) == {"Service Road 1", "Service Road 2", "Service Road 3", "Service Road 4"}
    one_way = by_name["Service Road 2"]  # oneway=yes northbound: enters at the south arm, exits at the north arm
    assert sorted((a.lanes, a.exit_lanes) for a in one_way) == [(0, 1), (1, 0)]
    assert any(a.exit_only for a in one_way)


def test_flyover_through_movements_are_grade_separated_and_turns_use_service_road(sc):
    ids = {a.id for a in mains(sc)}
    for m in sc.movements:
        if m.from_approach not in ids:
            continue
        if m.turn == "through":
            assert m.grade_separated and m.allowed
        else:
            assert not m.allowed and m.volume_vph == 0
    service_moves = [m for m in sc.movements if m.from_approach not in ids]
    assert service_moves and all(m.allowed for m in service_moves)


def test_scenario_round_trips_and_evaluates(sc):
    from imvt import engine

    again = Scenario.model_validate_json(sc.model_dump_json())
    assert again == sc
    assert engine.evaluate(sc).avg_delay_s >= 0


def test_unmatched_bridge_is_not_a_flyover_road(doc):
    net = osm._parse_network(doc)
    seed = min(net.candidates, key=lambda n: osm.haversine_m(LAT0, LON0, *net.coords[n]))
    cluster = osm._grow_cluster(net, seed)
    c_lat = sum(net.coords[n][0] for n in cluster) / len(cluster)
    c_lon = sum(net.coords[n][1] for n in cluster) / len(cluster)
    corridors = osm._flyover_corridors(net, cluster, c_lat, c_lon)
    bearings = sorted(round(c.bearing) % 180 for c in corridors)
    assert len(bearings) == 3  # N-S, E-W and the diagonal each form a corridor...
    assert any(40 <= b <= 50 for b in bearings)
    # ...but no arm is marked service or flyover because of the diagonal alone
    assert sum(a.flyover for a in osm.extract_junction(doc, LAT0, LON0).approaches) == 4


def test_without_bridge_tags_the_parallel_roads_are_plain_arms(doc):
    plain = copy.deepcopy(doc)
    for el in plain["elements"]:
        tags = el.get("tags", {})
        for key in ("bridge", "layer"):
            tags.pop(key, None)
    out = osm.extract_junction(plain, LAT0, LON0)
    assert not any(a.flyover for a in out.approaches)
    assert not services(out)
    assert len(out.approaches) < 12  # parallel roads merge into the main arms as before


@pytest.mark.parametrize(
    ("tags", "expected"),
    [
        ({"bridge": "yes"}, True),
        ({"bridge": "viaduct"}, True),
        ({"tunnel": "yes"}, True),
        ({"layer": "1"}, True),
        ({"layer": "-1"}, True),
        ({"layer": "0"}, False),
        ({"bridge": "no"}, False),
        ({}, False),
    ],
)
def test_grade_separated_tags(tags, expected):
    assert osm._is_grade_separated_way(tags) is expected


def test_service_needs_a_main_road_at_the_same_end():
    # two carriageways of a wide divided road must not be mistaken for service roads
    arms = [
        osm._Arm(bearing=0, inbound=1, outbound=0, name="", rank=4, target=(0, 0), paths=[[(0, 0), (-12, 60)]]),
        osm._Arm(bearing=0, inbound=0, outbound=1, name="", rank=4, target=(0, 0), paths=[[(0, 0), (12, 60)]]),
    ]
    osm._classify_service_arms(arms, [osm._Corridor(bearing=0.0, lines=[((0.0, 0.0), 0.0)])])
    assert [a.role for a in arms] == ["main", "main"]


def test_limit_arms_drops_least_important_class():
    ranks = [4] * 6 + [8] * 4 + [10] * 4
    arms = [osm._Arm(bearing=i * 30.0, inbound=1, outbound=1, name="", rank=r) for i, r in enumerate(ranks)]
    kept = osm._limit_arms(arms)
    assert len(kept) == 12
    assert sorted(a.rank for a in kept).count(10) == 2
    assert [a.rank for a in kept].count(4) == 6


# ------------------------------------------------------------------ attach offsets


def test_far_mouths_get_attach_offsets(sc):
    for a in sc.approaches:
        x, y = a.attach_offset_m
        assert 60 <= math.hypot(x, y) <= 80  # the interchange arms leave the cluster 70-75 m out
    # a main road's mouth lies on its own bearing
    n = next(a for a in mains(sc) if round(a.bearing_deg) == 0)
    assert n.attach_offset_m == (0.0, 70.0)
    side = next(a for a in services(sc) if a.service_of == n.id)
    assert abs(abs(side.attach_offset_m[0]) - 20) < 1.0


def test_near_mouths_have_no_offset():
    sc = osm.extract_junction(load("cross_4way"), 12.9716, 77.5946)
    assert all(a.attach_offset_m == (0.0, 0.0) for a in sc.approaches)
    assert all(a.role == "main" and a.service_of is None and not a.flyover for a in sc.approaches)


# ------------------------------------------------------------------ fallback and nearby roads


def test_fallback_template_follows_nearest_ways():
    d = load("cross_4way")
    sc = osm.fallback_scenario(d, 12.9716, 77.5946)
    assert 2 <= len(sc.approaches) <= 4
    assert (sc.lat, sc.lon) == (12.9716, 77.5946)
    assert sorted(round(a.bearing_deg) for a in sc.approaches) == [0, 90, 180, 270]
    assert sc.movements and all(m.volume_source == "estimated" for m in sc.movements)
    assert {a.name for a in sc.approaches} <= {"Main Street", "Cross Road A", ""}


def test_fallback_with_a_single_street_has_two_arms():
    sc = osm.fallback_scenario(load("no_junction"), 12.9716, 77.5946)
    assert len(sc.approaches) in (2, 4)
    assert sc.control.type == "signal"


def test_fallback_without_any_road_is_the_blank_template():
    sc = osm.fallback_scenario({"elements": []}, 5.0, 6.0)
    assert len(sc.approaches) == 4 and (sc.lat, sc.lon) == (5.0, 6.0)


def test_nearby_roads_geojson(doc):
    gj = osm.nearby_roads(doc, LAT0, LON0, 200)
    assert gj["type"] == "FeatureCollection"
    feats = gj["features"]
    assert feats and all(f["geometry"]["type"] == "LineString" for f in feats)
    props = [f["properties"] for f in feats]
    assert {"highway", "bridge", "tunnel", "name", "oneway", "layer"} <= set(props[0])
    assert sum(p["bridge"] for p in props) == 3
    assert any(p["oneway"] for p in props)
    lon, lat = feats[0]["geometry"]["coordinates"][0]
    assert 9.9 < lat < 10.1 and 19.9 < lon < 20.1  # [lon, lat] order


def test_nearby_roads_radius_filters(doc):
    near = osm.nearby_roads(doc, LAT0, LON0, 10)["features"]
    far = osm.nearby_roads(doc, LAT0, LON0, 400)["features"]
    assert 0 < len(near) < len(far)
