# ruff: noqa: E501
"""v0.11 roundabout: fit-to-map circle fit (mocked Overpass), the /api/fit_roundabout endpoint, rotary flyover in the engines."""

from __future__ import annotations

import math

import pytest
from fastapi.testclient import TestClient

from imvt import api, osm
from imvt.engine import analytic, sumo
from imvt.models import Approach, Control, Movement, Scenario
from tests.test_sumo import ARMS, SPLIT, needs_sumo, root

LAT0, LON0 = 10.0, 20.0
M_LAT = math.pi * osm.EARTH_RADIUS_M / 180.0


def _ll(x: float, y: float) -> tuple[float, float]:
    """Local metres (east, north) from the fixture origin to lat/lon."""
    return LAT0 + y / M_LAT, LON0 + x / (M_LAT * math.cos(math.radians(LAT0)))


def _ring_nodes(cx: float, cy: float, r: float, first_id: int, n: int = 24, noise: float = 0.0) -> list[dict]:
    out = []
    for i in range(n):
        t = 2 * math.pi * i / n
        rr = r + (noise if i % 2 else -noise)
        lat, lon = _ll(cx + rr * math.cos(t), cy + rr * math.sin(t))
        out.append({"type": "node", "id": first_id + i, "lat": lat, "lon": lon})
    return out


def overpass(ring=(15.0, -10.0, 18.0), bridge=True, junction="roundabout", lanes=None, split=False, far_ring=False) -> dict:
    """Overpass-shaped JSON: a ring (optionally split into two ways), two roads touching it and a bridge road over it."""
    cx, cy, r = ring
    nodes = _ring_nodes(cx, cy, r, 1000, noise=0.2)
    ids = [n["id"] for n in nodes]
    tags = {"highway": "primary", "junction": junction}
    if lanes:
        tags["lanes"] = str(lanes)
    ways = []
    if split:
        ways.append({"type": "way", "id": 1, "nodes": ids[:13], "tags": tags})
        ways.append({"type": "way", "id": 2, "nodes": ids[12:] + [ids[0]], "tags": tags})
    else:
        ways.append({"type": "way", "id": 1, "nodes": [*ids, ids[0]], "tags": tags})
    # a plain road ending on the ring
    la, lo = _ll(cx + r + 80, cy)
    nodes.append({"type": "node", "id": 2000, "lat": la, "lon": lo})
    ways.append({"type": "way", "id": 3, "nodes": [2000, ids[0]], "tags": {"highway": "secondary"}})
    if bridge:  # a bridge passing straight over the ring's middle
        for k, (x, y) in enumerate([(cx - r - 40, cy + 2), (cx + r + 40, cy + 2)]):
            la, lo = _ll(x, y)
            nodes.append({"type": "node", "id": 3000 + k, "lat": la, "lon": lo})
        ways.append({"type": "way", "id": 4, "nodes": [3000, 3001], "tags": {"highway": "primary", "bridge": "yes", "layer": "1"}})
    if far_ring:
        for n in nodes:
            n["lat"] += 0.01  # about 1.1 km north
    return {"elements": nodes + ways}


def test_fit_circle_centre_and_diameter():
    res = osm.fit_roundabout(overpass(), LAT0, LON0)
    assert res["found"]
    la, lo = _ll(15.0, -10.0)
    assert abs(res["lat"] - la) * M_LAT < 0.5 and abs(res["lon"] - lo) * M_LAT * math.cos(math.radians(LAT0)) < 0.5
    assert res["fitted_radius_m"] == pytest.approx(18.0, abs=0.3)
    # the OSM line is the carriageway centre: add half a lane (3.5 m / 2) for one lane -> outer diameter ~ 2 * (18 + 1.75)
    assert res["diameter_m"] == pytest.approx(39.5, abs=0.8)
    assert res["lanes"] == 1 and res["ways"] == [1]


def test_lanes_tag_widens_the_outer_edge():
    one = osm.fit_roundabout(overpass(lanes=1), LAT0, LON0)["diameter_m"]
    two = osm.fit_roundabout(overpass(lanes=2), LAT0, LON0)["diameter_m"]
    assert two - one == pytest.approx(3.5, abs=0.2)


def test_ring_split_in_two_ways_and_circular_tag():
    a = osm.fit_roundabout(overpass(split=True, junction="circular"), LAT0, LON0)
    assert a["found"] and a["ways"] == [1, 2]
    assert a["fitted_radius_m"] == pytest.approx(18.0, abs=0.3)


def test_bridge_over_the_ring_is_reported():
    assert osm.fit_roundabout(overpass(bridge=True), LAT0, LON0)["bridge_detected"] is True
    res = osm.fit_roundabout(overpass(bridge=True), LAT0, LON0)
    assert res["bridge_ways"] == [4]
    assert osm.fit_roundabout(overpass(bridge=False), LAT0, LON0)["bridge_detected"] is False


def test_layer_one_way_counts_and_a_distant_bridge_does_not():
    raw = overpass(bridge=False)
    nodes = [e for e in raw["elements"] if e["type"] == "node"]
    la, lo = _ll(-300, 200)
    nodes += [{"type": "node", "id": 9001, "lat": la, "lon": lo}, {"type": "node", "id": 9002, "lat": la, "lon": lo + 0.001}]
    ways = [e for e in raw["elements"] if e["type"] == "way"]
    ways.append({"type": "way", "id": 9, "nodes": [9001, 9002], "tags": {"highway": "primary", "layer": "1"}})
    assert osm.fit_roundabout({"elements": nodes + ways}, LAT0, LON0)["bridge_detected"] is False
    # the same layer-1 way through the ring
    la1, lo1 = _ll(-30, -10)
    la2, lo2 = _ll(60, -10)
    nodes[-2:] = [{"type": "node", "id": 9001, "lat": la1, "lon": lo1}, {"type": "node", "id": 9002, "lat": la2, "lon": lo2}]
    assert osm.fit_roundabout({"elements": nodes + ways}, LAT0, LON0)["bridge_detected"] is True


def test_tunnel_or_ground_road_is_not_a_flyover():
    raw = overpass(bridge=False)
    la1, lo1 = _ll(-30, -10)
    la2, lo2 = _ll(60, -10)
    raw["elements"] += [
        {"type": "node", "id": 9001, "lat": la1, "lon": lo1}, {"type": "node", "id": 9002, "lat": la2, "lon": lo2},
        {"type": "way", "id": 9, "nodes": [9001, 9002], "tags": {"highway": "primary", "layer": "-1", "tunnel": "yes"}},
    ]
    assert osm.fit_roundabout(raw, LAT0, LON0)["bridge_detected"] is False


def test_no_ring_or_too_far():
    assert osm.fit_roundabout({"elements": []}, LAT0, LON0) == {"found": False}
    assert osm.fit_roundabout(overpass(far_ring=True), LAT0, LON0) == {"found": False}
    only_road = {"elements": [e for e in overpass()["elements"] if e.get("id") not in (1,) and e["type"] != "way" or e.get("id") in (3, 4)]}
    assert osm.fit_roundabout(only_road, LAT0, LON0) == {"found": False}


def test_a_long_curved_road_tagged_as_ring_is_rejected():
    # half a circle of 400 m radius is not a roundabout
    nodes = []
    for i in range(12):
        t = math.pi * i / 11
        la, lo = _ll(400 * math.cos(t), 400 * math.sin(t))
        nodes.append({"type": "node", "id": 100 + i, "lat": la, "lon": lo})
    way = {"type": "way", "id": 1, "nodes": [n["id"] for n in nodes], "tags": {"highway": "primary", "junction": "roundabout"}}
    assert osm.fit_roundabout({"elements": [*nodes, way]}, LAT0, LON0) == {"found": False}


@pytest.fixture
def client():
    with TestClient(api.create_app()) as c:
        yield c


def test_endpoint_found_with_bridge(client, monkeypatch):
    seen = {}

    async def fake(lat, lon, radius_m=120, **kw):
        seen["args"] = (lat, lon, radius_m)
        return overpass()

    monkeypatch.setattr(osm, "fetch_osm", fake)
    r = client.get("/api/fit_roundabout", params={"lat": LAT0, "lon": LON0})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["found"] is True and body["bridge_detected"] is True and body["bridge_ways"] == [4]
    assert 38 < body["diameter_m"] < 41
    assert seen["args"][2] >= 200  # fetches wide enough for a ring 150 m away plus its own size


def test_endpoint_not_found_and_unavailable(client, monkeypatch):
    async def none(lat, lon, radius_m=120, **kw):
        return {"elements": []}

    monkeypatch.setattr(osm, "fetch_osm", none)
    r = client.get("/api/fit_roundabout", params={"lat": LAT0, "lon": LON0})
    assert r.status_code == 200 and r.json()["found"] is False

    async def down(lat, lon, radius_m=120, **kw):
        raise osm.MapServerUnavailable("down")

    monkeypatch.setattr(osm, "fetch_osm", down)
    r = client.get("/api/fit_roundabout", params={"lat": LAT0, "lon": LON0})
    assert r.status_code == 503 and r.json()["code"] == "map_server_unavailable"
    assert client.get("/api/fit_roundabout", params={"lat": 99, "lon": 0}).status_code == 422


# --------------------------------------------------------------------------- rotary flyover in the engines


def rotary(grade: str | None = None, vol: float = 500.0) -> Scenario:
    approaches = [Approach(id=i, bearing_deg=b, lanes=2, exit_lanes=2, grade_sep=grade if (grade and i == "W") else "none")
                  for i, b in ARMS]
    movements = [Movement(from_approach=i, turn=t, volume_vph=vol * f) for i, _ in ARMS for t, f in SPLIT]
    return Scenario(approaches=approaches, movements=movements,
                    control=Control(type="roundabout", inscribed_diameter_m=40, circulating_lanes=2))


def test_analytic_rotary_flyover_leaves_the_ring_flows():
    base = analytic.evaluate(rotary())
    fly = analytic.evaluate(rotary("flyover"))
    mv = {(m.from_approach, m.turn): m for m in fly.movements}
    assert mv[("W", "through")].grade_separated is True
    assert any("Rotary flyover: W:through" in n for n in fly.notes)
    # the circulating flow past N (entry downstream of W) no longer includes W's through traffic
    b = {(m.from_approach, m.turn): m for m in base.movements}
    n_through = ("N", "through")
    assert mv[n_through].capacity_pcu >= b[n_through].capacity_pcu - 1e-6
    # exactly one other entry saw W's through traffic circulate past it, and its entry capacity went up
    gained = [k for k in b if k[0] != "W" and mv[k].capacity_pcu > b[k].capacity_pcu + 1e-6]
    assert gained and all(k[0] == gained[0][0] for k in gained)


def test_analytic_flyover_road_keeps_the_outer_lane_at_grade():
    base = analytic.evaluate(rotary())
    fly = analytic.evaluate(rotary("flyover"))
    total = lambda r: sum(m.capacity_pcu for m in r.movements if m.from_approach == "W" and not m.grade_separated)  # noqa: E731
    assert total(fly) < total(base)  # one of the two entry lanes is on the deck, the other serves the at-grade turns


def test_sumo_deck_edge_files(tmp_path):
    f = sumo.build_files(rotary("flyover"), tmp_path)
    edges = {e.get("id"): e for e in root(f["edg"]).findall("edge")}
    deck = [e for e in edges if e.startswith("deck_")]
    assert deck == ["deck_W_E"] or deck == ["deck_W_N"] or len(deck) == 1
    e = edges[deck[0]]
    assert e.get("from") == "n_W" and e.get("to") in ("n_E", "n_N", "n_S")
    assert e.get("numLanes") == "1" and e.get("shape")
    routes = root(f["rou"]).findall("flow")
    deck_flows = [fl for fl in routes if fl.get("from") == deck[0]]
    assert deck_flows and all(fl.get("to") == deck[0] for fl in deck_flows)
    # the ring's own flows no longer contain W:through, so the at-grade routes do not use the deck
    assert not any(fl.get("id", "").startswith("m") and fl.get("from") == deck[0] for fl in routes)
    # no deck without a flyover
    f2 = sumo.build_files(rotary(), tmp_path / "plain")
    assert not [e for e in root(f2["edg"]).findall("edge") if e.get("id", "").startswith("deck_")]


@needs_sumo
def test_sumo_rotary_flyover_runs_and_the_deck_carries_traffic():
    res = sumo.evaluate(rotary("flyover"), sim_seconds=300, seed=1)
    gs = [m for m in res.movements if m.grade_separated]
    assert [(m.from_approach, m.turn) for m in gs] == [("W", "through")]
    assert res.avg_delay_s > 0
