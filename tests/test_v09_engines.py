"""v0.9 engines: OSM maxspeed and parallel groups, speed-based travel times, high-volume API guards."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from imvt import api, greenwave, network, osm
from imvt.engine.geometry import destinations
from imvt.models import Approach, Scenario
from tests.netfix import corridor

FIXTURES = Path(__file__).parent / "fixtures"
LAT0, LON0 = 12.9716, 77.5946


def load(name: str) -> dict:
    return json.loads((FIXTURES / f"{name}.json").read_text())


# ------------------------------------------------------------------ OSM maxspeed
@pytest.mark.parametrize(
    ("tag", "want"),
    [
        ("50", 50), ("50 km/h", 50), (" 60 kmh ", 60), ("30 mph", 48), ("25 mph", 40), ("70 mph", 113),
        ("50;70", 50), ("40,5", 40), ("5", 10), ("200", 120),  # clamped to the model's 10-120 km/h
        ("none", None), ("signals", None), ("walk", None), ("", None), (None, None), ("IN:urban", None),
    ],
)
def test_parse_maxspeed(tag, want):
    assert osm.parse_maxspeed(tag) == want


def test_default_speed_by_class():
    got = {h: osm.default_speed_kmh(h) for h in
           ("motorway", "trunk", "primary", "secondary", "tertiary", "residential", "unclassified", "primary_link")}
    assert got == {"motorway": 100, "trunk": 80, "primary": 60, "secondary": 50, "tertiary": 40,
                   "residential": 40, "unclassified": 40, "primary_link": 40}


def test_way_speed_prefers_the_tag_then_directional_tags_then_class():
    assert osm.way_speed_kmh({"highway": "primary", "maxspeed": "45"}) == 45
    assert osm.way_speed_kmh({"highway": "primary", "maxspeed:forward": "50", "maxspeed:backward": "40"}) == 40
    assert osm.way_speed_kmh({"highway": "primary", "maxspeed": "none"}) == 60
    assert osm.way_speed_kmh({"highway": "residential"}) == 40


def test_import_reads_maxspeed_and_falls_back_to_class_defaults():
    doc = load("cross_4way")
    sc = osm.extract_junction(doc, LAT0, LON0)
    speeds = {a.id: a.speed_kmh for a in sc.approaches}
    assert speeds == {"N": 60, "S": 60, "E": 50, "W": 50}  # primary Main Street, secondary Cross Road A
    for el in doc["elements"]:
        tags = el.get("tags") or {}
        if el["type"] == "way" and tags.get("highway") == "primary":
            tags["maxspeed"] = "30 mph"
        if el["type"] == "way" and tags.get("highway") == "secondary":
            tags["maxspeed"] = "80"
    sc = osm.extract_junction(doc, LAT0, LON0)
    speeds = {a.id: a.speed_kmh for a in sc.approaches}
    assert speeds == {"N": 48, "S": 48, "E": 80, "W": 80}


def test_nearby_roads_reports_the_speed_limit():
    doc = load("cross_4way")
    feats = osm.nearby_roads(doc, LAT0, LON0)["features"]
    by_class = {f["properties"]["highway"]: f["properties"]["maxspeed_kmh"] for f in feats}
    assert by_class["primary"] == 60 and by_class["secondary"] == 50


# ------------------------------------------------------------------ OSM groups
def test_import_assigns_groups_for_service_roads_and_parallel_roads():
    sc = osm.extract_junction(load("interchange"), 10.0, 20.0)
    groups = {a.id: a.parallel_group for a in sc.approaches}
    assert all(g is not None for g in groups.values())
    for a in sc.approaches:
        if a.role == "service":
            assert groups[a.id] == groups[a.service_of]  # a service road shares its main road's group
    # one group per direction (N, E, S, W): the main road with its service roads
    assert len(set(groups.values())) == 4
    # a movement's destinations are all in one group (the main road's, with its service roads)
    for a in sc.approaches:
        for turn in ("left", "through", "right"):
            dests = destinations(sc, a.id, turn)
            assert len({groups[t] for t, _ in dests}) <= 1, (a.id, turn)


def test_plain_crossing_gets_no_groups_and_stays_automatic():
    sc = osm.extract_junction(load("cross_4way"), LAT0, LON0)
    assert all(a.parallel_group is None for a in sc.approaches)


def test_roads_within_12_degrees_are_grouped_on_import():
    sc = osm.blank_junction(4)
    arms = [a.model_copy() for a in sc.approaches] + [Approach(id="NP", bearing_deg=8, lanes=2, exit_lanes=1)]
    from imvt.engine.geometry import assign_legacy_groups

    out = assign_legacy_groups(Scenario(approaches=arms))
    assert {a.id: a.parallel_group for a in out.approaches if a.parallel_group} == {"N": "P1", "NP": "P1"}


# ------------------------------------------------------------------ speeds in travel times
def test_link_speed_and_travel_time():
    n = corridor(2, spacing_m=300.0)
    link = n.links[0]
    assert network.link_speed_kmh(n, link) == 40.0  # the default limit
    assert network.link_travel_s(n, link) == pytest.approx(300.0 / (40 / 3.6))  # 27 s
    for a in n.junctions[1].scenario.approaches:
        if a.id == "W":
            a.speed_kmh = 25
    assert network.link_speed_kmh(n, link) == 25.0  # the slower arm governs
    assert network.link_travel_s(n, link) == pytest.approx(300.0 / (25 / 3.6))  # 43.2 s


def test_green_wave_suggests_the_route_speed_limit_and_warns_when_faster():
    n = corridor(3, spacing_m=300.0)
    n.green_wave.speed_kmh = 40.0
    plan = greenwave.green_wave_plan(n)
    assert plan.suggested_speed_kmh == 40.0
    assert not any("above" in w for w in plan.warnings)
    for j in n.junctions:
        for a in j.scenario.approaches:
            if a.id in ("E", "W"):
                a.speed_kmh = 50
    n.junctions[1].scenario.approaches[1].speed_kmh = 30  # one E/W arm on the second junction is slower
    n.green_wave.speed_kmh = 50.0
    plan = greenwave.green_wave_plan(n)
    slowest = min(network.link_speed_kmh(n, lk) for lk in n.links)
    assert plan.suggested_speed_kmh == slowest
    if slowest + 5 < 50:
        assert any("above" in w for w in plan.warnings)
    assert plan.as_dict()["suggested_speed_kmh"] == slowest


# ------------------------------------------------------------------ API guards
@pytest.fixture
def client(monkeypatch):
    monkeypatch.delenv("IMVT_CORS_ORIGINS", raising=False)
    with TestClient(api.create_app()) as c:
        yield c


def _scenario(vph: float) -> Scenario:
    sc = osm.blank_junction(4)
    sc.movements[0].volume_vph = vph
    return sc


def test_volume_up_to_30000_is_accepted_and_json_safe(client):
    for vph in (15000.0, 30000.0):
        resp = client.post("/api/evaluate", json={"scenario": _scenario(vph).model_dump(mode="json")})
        assert resp.status_code == 200, resp.text
        json.dumps(resp.json(), allow_nan=False)  # no NaN or Infinity


def test_volume_above_30000_is_rejected(client):
    resp = client.post("/api/evaluate", json={"scenario": _scenario(30001.0).model_dump(mode="json")})
    assert resp.status_code == 422
    assert "30000 veh/h per movement" in resp.json()["detail"]
    resp = client.post(
        "/api/compare",
        json={"baseline": _scenario(100.0).model_dump(mode="json"),
              "proposed": _scenario(40000.0).model_dump(mode="json")},
    )
    assert resp.status_code == 422 and "proposed" in resp.json()["detail"]


def test_network_inflow_above_30000_is_rejected(client):
    n = corridor(2)
    n.inflows["J1:W"] = 35000.0
    resp = client.post("/api/network/solve", json={"network": n.model_dump(mode="json")})
    assert resp.status_code == 422 and "J1:W" in resp.json()["detail"]


def test_greenwave_endpoint_returns_the_suggested_speed(client):
    n = corridor(3)
    resp = client.post("/api/network/greenwave", json={"network": n.model_dump(mode="json")})
    assert resp.status_code == 200, resp.text
    assert resp.json()["suggested_speed_kmh"] == 40.0


def test_a_free_left_scenario_round_trips_through_the_api(client):
    sc = osm.blank_junction(4)
    sc.approaches[0].free_left = True
    sc.approaches[0].kerb_lane_left_only = True
    sc.approaches[0].speed_kmh = 80
    sc.approaches[1].parallel_group = "G1"
    resp = client.post("/api/evaluate", json={"scenario": sc.model_dump(mode="json")})
    assert resp.status_code == 200, resp.text
    assert any("Free left on N" in n for n in resp.json()["notes"])
