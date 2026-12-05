"""Tests for imvt.osm using hand-written Overpass-style fixtures (no network)."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import httpx
import pytest

from imvt import __version__, osm
from imvt.engine.geometry import destination
from imvt.models import Scenario

FIXTURES = Path(__file__).parent / "fixtures"
LAT0, LON0 = 12.9716, 77.5946
M_PER_DEG_LAT = 111320.0


def load(name: str) -> dict:
    return json.loads((FIXTURES / f"{name}.json").read_text())


def by_id(sc: Scenario) -> dict:
    return {a.id: a for a in sc.approaches}


# ------------------------------------------------------------------ helpers


def test_bearing_and_haversine():
    assert osm.bearing_deg(0, 0, 1, 0) == pytest.approx(0, abs=1e-6)
    assert osm.bearing_deg(0, 0, 0, 1) == pytest.approx(90, abs=1e-6)
    assert osm.bearing_deg(0, 0, -1, 0) == pytest.approx(180, abs=1e-6)
    assert osm.bearing_deg(0, 0, 0, -1) == pytest.approx(270, abs=1e-6)
    assert osm.haversine_m(0, 0, 1, 0) == pytest.approx(111195, rel=1e-3)


def test_compass_label():
    assert [osm.compass_label(b) for b in (0, 44, 90, 200, 359)] == ["N", "NE", "E", "S", "N"]


# ------------------------------------------------------------------ extraction


def test_cross_4way():
    sc = osm.extract_junction(load("cross_4way"), LAT0, LON0)
    assert isinstance(sc, Scenario)
    arms = by_id(sc)
    assert set(arms) == {"N", "E", "S", "W"}
    for a in arms.values():
        assert a.lanes == 2 and a.exit_lanes == 2 and not a.exit_only
    assert arms["N"].name == "MG Road" and arms["E"].name == "Brigade Road"
    assert arms["N"].bearing_deg == pytest.approx(0, abs=1) or arms["N"].bearing_deg > 359
    assert arms["E"].bearing_deg == pytest.approx(90, abs=1)
    assert sc.junction_name == "MG Road × Brigade Road"
    assert sc.lat == pytest.approx(LAT0, abs=1e-5)
    assert len(sc.movements) == 12  # footway ignored, 3 turns x 4 arms


def test_t_junction():
    sc = osm.extract_junction(load("t_junction"), LAT0, LON0)
    arms = by_id(sc)
    assert set(arms) == {"N", "E", "W"}
    assert arms["N"].lanes == 1 and arms["N"].exit_lanes == 1  # residential default
    assert arms["E"].lanes == 2 and arms["W"].lanes == 2
    assert sc.junction_name == "Main Road × Side Street"
    # no through movement from the stem, no left/right... from E: through W, right N
    keys = {(m.from_approach, m.turn) for m in sc.movements}
    assert ("N", "through") not in keys
    assert ("N", "left") in keys and ("N", "right") in keys
    assert ("E", "through") in keys and ("E", "right") in keys and ("E", "left") not in keys


def test_divided_arterial_is_one_junction():
    sc = osm.extract_junction(load("divided_arterial"), LAT0, LON0)
    arms = by_id(sc)
    assert set(arms) == {"N", "E", "S", "W"}
    # SB carriageway has 3 lanes (enters at N, leaves at S); NB has 2 (enters at S, leaves at N)
    assert (arms["N"].lanes, arms["N"].exit_lanes) == (3, 2)
    assert (arms["S"].lanes, arms["S"].exit_lanes) == (2, 3)
    assert (arms["E"].lanes, arms["E"].exit_lanes) == (2, 2)
    assert (arms["W"].lanes, arms["W"].exit_lanes) == (2, 2)
    assert not any(a.exit_only for a in arms.values())
    assert sc.junction_name == "Outer Ring Road × Brigade Road"
    # the junction centre is midway between the two carriageways
    assert sc.lon == pytest.approx(LON0, abs=1e-6)


def test_oneway_outbound_arm_is_exit_only():
    sc = osm.extract_junction(load("oneway_arm"), LAT0, LON0)
    arms = by_id(sc)
    assert set(arms) == {"N", "E", "S", "W"}
    assert arms["E"].exit_only is True
    assert arms["E"].lanes == 0
    assert arms["E"].exit_lanes == 2
    assert not arms["N"].exit_only
    assert not any(m.from_approach == "E" for m in sc.movements)
    assert [p.name for p in sc.control.phases] == ["N approach", "S approach", "W approach"]
    # exit-only arm is still a valid destination
    assert any(m.from_approach == "W" and m.turn == "through" for m in sc.movements)


def test_no_junction_raises():
    with pytest.raises(LookupError):
        osm.extract_junction(load("no_junction"), LAT0, LON0)


def test_empty_document_raises():
    with pytest.raises(LookupError):
        osm.extract_junction({"elements": []}, LAT0, LON0)
    with pytest.raises(LookupError):
        osm.extract_junction({}, LAT0, LON0)


def test_two_junctions_picks_nearest():
    doc = load("two_junctions")
    lat2 = LAT0 + 300 / M_PER_DEG_LAT
    first = osm.extract_junction(doc, LAT0 + 40 / M_PER_DEG_LAT, LON0)
    second = osm.extract_junction(doc, LAT0 + 260 / M_PER_DEG_LAT, LON0)
    assert first.lat == pytest.approx(LAT0, abs=2e-6)
    assert second.lat == pytest.approx(lat2, abs=2e-6)
    assert first.junction_name == "Hosur Road × First Cross"
    assert second.junction_name == "Hosur Road × Second Cross"
    assert set(by_id(first)) == {"N", "E", "S", "W"}


def test_missing_tags_are_tolerated():
    doc = load("cross_4way")
    for el in doc["elements"]:
        if el["type"] == "way":
            el["tags"] = {"highway": "residential"}
    sc = osm.extract_junction(doc, LAT0, LON0)
    assert sc.junction_name == ""
    assert all(a.lanes == 1 and a.exit_lanes == 1 and a.name == "" for a in sc.approaches)


def test_lane_tag_parsing():
    assert osm._directional_lanes({"highway": "primary", "lanes": "3"}, 0) == (2, 2)
    assert osm._directional_lanes({"highway": "primary", "lanes:forward": "3", "lanes:backward": "1"}, 0) == (3, 1)
    assert osm._directional_lanes({"highway": "primary", "lanes": "5", "lanes:forward": "3"}, 0) == (3, 2)
    assert osm._directional_lanes({"highway": "primary"}, 0) == (2, 2)
    assert osm._directional_lanes({"highway": "residential"}, 0) == (1, 1)
    assert osm._directional_lanes({"highway": "primary", "lanes": "2"}, 1) == (2, 0)
    assert osm._directional_lanes({"highway": "primary", "lanes": "2"}, -1) == (0, 2)
    assert osm._directional_lanes({"highway": "primary", "lanes": "2;3"}, 1) == (2, 0)
    assert osm._oneway({"highway": "motorway"}) == 1
    assert osm._oneway({"highway": "motorway", "oneway": "no"}) == 0
    assert osm._oneway({"highway": "primary", "oneway": "-1"}) == -1


def test_duplicate_compass_ids_are_suffixed():
    # 5 arms at 0, 20+..., two arms fall in the NE sector (45 deg apart-ish but > 25 deg merge)
    assert osm._unique_ids([0, 40, 50, 90]) == ["N", "NE", "NE2", "E"]


# ------------------------------------------------------------------ overpass


def test_overpass_query_contents():
    q = osm.overpass_query(LAT0, LON0, 150)
    assert "[out:json]" in q
    assert "around:150,12.971600,77.594600" in q
    assert "highway" in q and "primary" in q and "residential_link" not in q
    assert "trunk_link" in q
    assert "service" not in q
    assert q.rstrip().endswith("out body;")
    assert "around:120," in osm.overpass_query(LAT0, LON0)


def test_fetch_osm_with_mock_transport():
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["method"] = request.method
        seen["ua"] = request.headers.get("user-agent")
        seen["body"] = request.content.decode()
        seen["url"] = str(request.url)
        return httpx.Response(200, json=load("cross_4way"))

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await osm.fetch_osm(LAT0, LON0, 100, client=client)

    data = asyncio.run(run())
    assert seen["method"] == "POST"
    assert seen["ua"] == f"IMVT/{__version__}"
    assert seen["body"].startswith("data=")
    assert "around%3A100" in seen["body"]
    assert seen["url"] == osm.OVERPASS_URL
    assert osm.extract_junction(data, LAT0, LON0).approaches


def test_fetch_osm_http_error_propagates():
    async def run():
        transport = httpx.MockTransport(lambda r: httpx.Response(429, text="busy"))
        async with httpx.AsyncClient(transport=transport) as client:
            await osm.fetch_osm(LAT0, LON0, client=client)

    with pytest.raises(httpx.HTTPStatusError):
        asyncio.run(run())


def test_fetch_osm_default_client(monkeypatch):
    seen = {}
    real = httpx.AsyncClient

    def factory(*args, **kwargs):
        def handler(request):
            seen["ua"] = request.headers["user-agent"]
            return httpx.Response(200, json={"elements": []})

        kwargs["transport"] = httpx.MockTransport(handler)
        seen["timeout"] = kwargs.get("timeout")
        return real(*args, **kwargs)

    monkeypatch.setattr(osm.httpx, "AsyncClient", factory)
    assert asyncio.run(osm.fetch_osm(LAT0, LON0)) == {"elements": []}
    assert seen["ua"] == f"IMVT/{__version__}"
    assert seen["timeout"] == 30


# ------------------------------------------------------------------ default / blank scenarios


@pytest.mark.parametrize("fixture", ["cross_4way", "t_junction", "divided_arterial", "oneway_arm", "two_junctions"])
def test_default_scenario_structure(fixture):
    sc = osm.extract_junction(load(fixture), LAT0, LON0)
    Scenario.model_validate(sc.model_dump())
    probe = Scenario(approaches=sc.approaches)
    expected = {
        (a.id, t)
        for a in sc.approaches
        if not a.exit_only
        for t in ("left", "through", "right")
        if destination(probe, a.id, t) is not None
    }
    assert {(m.from_approach, m.turn) for m in sc.movements} == expected
    assert all(m.volume_vph == 0 and m.allowed and not m.grade_separated for m in sc.movements)
    assert not any(m.turn == "u_turn" for m in sc.movements)
    live = [a for a in sc.approaches if not a.exit_only]
    assert sc.control.type == "signal"
    assert len(sc.control.phases) == len(live)
    for phase, a in zip(sc.control.phases, live, strict=True):
        assert phase.green_s == 30
        assert {r.from_approach for r in phase.movements} == {a.id}
        assert {r.turn for r in phase.movements} == {m.turn for m in sc.movements if m.from_approach == a.id}


def test_default_scenario_arguments():
    base = osm.blank_junction(4)
    sc = osm.default_scenario(base.approaches, name="Proposed", lat=1.5, lon=2.5, junction_name="X × Y")
    assert (sc.name, sc.lat, sc.lon, sc.junction_name) == ("Proposed", 1.5, 2.5, "X × Y")


@pytest.mark.parametrize(
    ("arms", "ids", "moves"),
    [(3, ["N", "E", "W"], 6), (4, ["N", "E", "S", "W"], 12), (5, None, None)],
)
def test_blank_junction(arms, ids, moves):
    sc = osm.blank_junction(arms)
    Scenario.model_validate(sc.model_dump())
    assert len(sc.approaches) == arms
    assert len({a.id for a in sc.approaches}) == arms
    if ids:
        assert [a.id for a in sc.approaches] == ids
        assert len(sc.movements) == moves
    assert len(sc.control.phases) == arms
    assert all(not a.exit_only and a.lanes == 2 for a in sc.approaches)
    assert sc.movements


def test_blank_junction_default_and_invalid():
    assert len(osm.blank_junction().approaches) == 4
    with pytest.raises(ValueError):
        osm.blank_junction(2)


# ------------------------------------------------------------------ review fixes


def test_arm_bearing_uses_point_50m_along_kinked_approach():
    # First node is 18 m out at bearing 30 deg, then the road runs north (overall ~5-11 deg).
    sc = osm.extract_junction(load("kinked_arm"), LAT0, LON0)
    n = by_id(sc)["N"]
    assert abs(n.bearing_deg - 30) > 15  # not the naive first-node bearing
    assert 0 < n.bearing_deg < 15
    assert set(by_id(sc)) == {"N", "E", "S", "W"}


def test_chained_clustering_collapses_wide_divided_junction():
    sc = osm.extract_junction(load("wide_divided"), LAT0, LON0)
    arms = by_id(sc)
    assert set(arms) == {"N", "E", "S", "W"}
    # four carriageways (2+1 northbound, 1+2 southbound) merged into one arm each way
    assert (arms["N"].lanes, arms["N"].exit_lanes) == (3, 3)
    assert (arms["S"].lanes, arms["S"].exit_lanes) == (3, 3)
    assert (arms["E"].lanes, arms["E"].exit_lanes) == (1, 1)
    assert sc.junction_name == "Wide Avenue × Cross Street"


def test_max_selection_distance():
    doc = load("two_junctions")
    with pytest.raises(LookupError, match="no junction within 80 m"):
        osm.extract_junction(doc, LAT0 + 150 / M_PER_DEG_LAT, LON0)  # 150 m from both
    osm.extract_junction(doc, LAT0 + 70 / M_PER_DEG_LAT, LON0)  # 70 m from J1: accepted


def test_roundabout_fixture():
    import warnings

    with warnings.catch_warnings():
        warnings.simplefilter("error")
        sc = osm.extract_junction(load("roundabout"), LAT0, LON0)
    Scenario.model_validate(sc.model_dump())
    assert sc.control.type == "roundabout"
    assert sc.control.phases == []
    assert sc.control.circulating_lanes == 2
    assert sc.control.inscribed_diameter_m == pytest.approx(30, abs=1)
    assert set(by_id(sc)) == {"N", "E", "S", "W"}  # spokes only, ring not turned into arms
    assert len(sc.movements) == 12
    assert sc.lat == pytest.approx(LAT0, abs=1e-5)
    assert sc.junction_name == "Spoke 0 × Spoke 180" or sc.junction_name.startswith("Spoke")
