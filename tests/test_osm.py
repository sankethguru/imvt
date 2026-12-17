"""Tests for imvt.osm using hand-written Overpass-style fixtures (no network)."""

from __future__ import annotations

import asyncio
import json
import math
from pathlib import Path

import httpx
import pytest
from pydantic import ValidationError

from imvt import __version__, osm
from imvt.engine.geometry import destination
from imvt.models import Approach, Scenario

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
    assert arms["N"].name == "Main Street" and arms["E"].name == "Cross Road A"
    assert arms["N"].bearing_deg == pytest.approx(0, abs=1) or arms["N"].bearing_deg > 359
    assert arms["E"].bearing_deg == pytest.approx(90, abs=1)
    assert sc.junction_name == "Main Street × Cross Road A"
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
    assert sc.junction_name == "Arterial 1 × Cross Road A"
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
    assert sc.control.type == "uncontrolled" and sc.control.phases == []  # no traffic_signals node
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
    assert first.junction_name == "Arterial 2 × First Cross"
    assert second.junction_name == "Arterial 2 × Second Cross"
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
    assert "service" not in q.replace('["highway"="service"]["bus"="yes"]', "")  # only bus=yes service ways (bays)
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


def test_fetch_osm_http_error_becomes_map_server_unavailable():
    async def run():
        transport = httpx.MockTransport(lambda r: httpx.Response(429, text="busy"))
        async with httpx.AsyncClient(transport=transport) as client:
            await osm.fetch_osm(LAT0, LON0, client=client)

    with pytest.raises(osm.MapServerUnavailable):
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
    assert seen["timeout"] == osm.REQUEST_TIMEOUT_S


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
    assert all(m.allowed and not m.grade_separated for m in sc.movements)
    assert all(m.volume_vph > 0 and m.volume_source == "estimated" for m in sc.movements)
    assert not any(m.turn == "u_turn" for m in sc.movements)
    # no traffic_signals node in these fixtures: uncontrolled, no phases
    assert sc.control.type == "uncontrolled"
    assert sc.control.phases == []


def test_signalised_fixture_gets_split_phases():
    sc = osm.extract_junction(load("signals_4way"), LAT0, LON0)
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


def test_blank_junction_estimated_secondary_volumes():
    sc = osm.blank_junction(4)
    # 2 entry lanes x 450 veh/h per lane (secondary), split 60/20/20
    assert all(m.volume_source == "estimated" for m in sc.movements)
    for m in sc.movements:
        expected = {"through": 540.0, "left": 180.0, "right": 180.0}[m.turn]
        assert m.volume_vph == pytest.approx(expected)
    assert sc.control.type == "signal"
    assert len(sc.control.phases) == 4


# ------------------------------------------------------------------ estimated volumes


def _approach_total(sc, aid: str) -> float:
    return sum(m.volume_vph for m in sc.movements if m.from_approach == aid)


@pytest.mark.parametrize(("highway", "vph"), list(osm.LANE_VPH_BY_CLASS.items()))
def test_estimated_volumes_per_class(highway, vph):
    doc = load("cross_4way")
    for el in doc["elements"]:
        # only the two road ways; the footway must stay non-drivable
        if el["type"] == "way" and el["tags"]["highway"] in ("primary", "secondary"):
            el["tags"] = {"highway": highway, "name": el["tags"].get("name", ""), "lanes": "4", "oneway": "no"}
    sc = osm.extract_junction(doc, LAT0, LON0)
    assert len(sc.approaches) == 4
    # cross_4way has 4 lanes two-way: 2 entry lanes per arm
    for a in sc.approaches:
        assert _approach_total(sc, a.id) == pytest.approx(2 * vph)
    through = [m for m in sc.movements if m.turn == "through"]
    left = [m for m in sc.movements if m.turn == "left"]
    assert all(m.volume_vph == pytest.approx(1.2 * vph) for m in through)
    assert all(m.volume_vph == pytest.approx(0.4 * vph) for m in left)


def test_link_class_uses_parent_volume():
    assert osm._lane_vph("primary_link") == osm._lane_vph("primary") == 600
    assert osm._lane_vph("residential") == 150
    assert osm._lane_vph("unknown_thing") == osm.DEFAULT_LANE_VPH


def test_missing_turns_renormalise_split():
    sc = osm.extract_junction(load("t_junction"), LAT0, LON0)
    # N stem has no through movement: left and right share the whole approach 50/50
    n_left = next(m for m in sc.movements if (m.from_approach, m.turn) == ("N", "left"))
    n_right = next(m for m in sc.movements if (m.from_approach, m.turn) == ("N", "right"))
    assert n_left.volume_vph == pytest.approx(75)  # 1 lane x 150 veh/h
    assert n_right.volume_vph == pytest.approx(75)


# ------------------------------------------------------------------ medians


def test_divided_fixtures_have_median():
    arterial = by_id(osm.extract_junction(load("divided_arterial"), LAT0, LON0))
    # carriageways 20 m apart; half-widths (2+3) lanes x 3.5 / 2 = 8.75 m
    assert arterial["N"].median_m == pytest.approx(11.2, abs=0.1)
    assert arterial["S"].median_m == pytest.approx(11.2, abs=0.1)
    assert arterial["E"].median_m == 0  # Cross Road A is a single way
    wide = by_id(osm.extract_junction(load("wide_divided"), LAT0, LON0))
    assert wide["N"].median_m > 0 and wide["S"].median_m > 0
    assert wide["E"].median_m == 0 and wide["W"].median_m == 0


def test_undivided_fixture_has_no_median():
    sc = osm.extract_junction(load("cross_4way"), LAT0, LON0)
    assert all(a.median_m == 0 for a in sc.approaches)


def test_divider_tag_numeric_sets_median():
    doc = load("cross_4way")
    for el in doc["elements"]:
        if el["type"] == "way" and el["id"] == 1001:
            el["tags"]["divider"] = "3"
    arms = by_id(osm.extract_junction(doc, LAT0, LON0))
    assert arms["N"].median_m == 3 and arms["S"].median_m == 3
    assert arms["E"].median_m == 0 and arms["W"].median_m == 0


def test_divider_tag_is_clamped_to_30():
    doc = load("cross_4way")
    for el in doc["elements"]:
        if el["type"] == "way" and el["id"] == 1001:
            el["tags"]["divider"] = "45 m"
    assert by_id(osm.extract_junction(doc, LAT0, LON0))["N"].median_m == 30


def test_dual_carriageway_flag_without_geometry_uses_default():
    doc = load("cross_4way")
    for el in doc["elements"]:
        if el["type"] == "way" and el["id"] == 1001:
            el["tags"]["dual_carriageway"] = "yes"
    assert by_id(osm.extract_junction(doc, LAT0, LON0))["N"].median_m == osm.DEFAULT_DIVIDER_M


def test_dual_carriageway_flag_does_not_override_geometry():
    doc = load("divided_arterial")
    for el in doc["elements"]:
        if el["type"] == "way":
            el["tags"]["dual_carriageway"] = "yes"
    assert by_id(osm.extract_junction(doc, LAT0, LON0))["N"].median_m == pytest.approx(11.2, abs=0.1)


def test_divider_no_tag_suppresses_geometry():
    doc = load("divided_arterial")
    for el in doc["elements"]:
        if el["type"] == "way":
            el["tags"]["divider"] = "no"
    arms = by_id(osm.extract_junction(doc, LAT0, LON0))
    assert arms["N"].median_m == 0 and arms["S"].median_m == 0


def test_pair_further_than_40m_is_not_a_dual_carriageway():
    near = osm._Arm(bearing=0, inbound=2, outbound=0, name="", rank=0, way=1, target=(12.9716, 77.5946))
    far = osm._Arm(bearing=0, inbound=3, outbound=0, name="", rank=0, way=2, target=(12.9716, 77.5946 + 50 / 108500))
    centre = (12.9716, 77.5946)
    assert osm._geometric_median([near, far], 0.0, centre) == 0
    far.target = (12.9716, 77.5946 + 20 / 108500)  # ~20 m apart, 2 + 3 lanes
    assert osm._geometric_median([near, far], 0.0, centre) == pytest.approx(20 - 5 * 3.5 / 2, abs=0.2)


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


# ------------------------------------------------------------------ candidate junctions


def _copies(doc: dict, n: int, spacing_m: float) -> dict:
    """``n`` copies of a fixture laid out north along a line, ids offset so they do not clash."""
    out = {"elements": []}
    for k in range(n):
        dlat = k * spacing_m / M_PER_DEG_LAT
        off = 10000 * (k + 1)
        for el in doc["elements"]:
            el = json.loads(json.dumps(el))
            el["id"] = el["id"] + off
            if el["type"] == "node":
                el["lat"] = el["lat"] + dlat
            else:
                el["nodes"] = [n_id + off for n_id in el["nodes"]]
            out["elements"].append(el)
    return out


def test_list_junctions_two_junctions_sorted_by_distance():
    doc = load("two_junctions")
    found = osm.list_junctions(doc, LAT0, LON0, radius_m=400)
    assert [c.name for c in found] == ["Arterial 2 × First Cross", "Arterial 2 × Second Cross"]
    assert found[0].distance_m < found[1].distance_m
    assert all(c.arms == 4 for c in found)
    assert found[0].lat == pytest.approx(LAT0, abs=2e-6)


def test_list_junctions_radius_filters():
    doc = load("two_junctions")
    found = osm.list_junctions(doc, LAT0, LON0, radius_m=150)
    assert [c.name for c in found] == ["Arterial 2 × First Cross"]


def test_list_junctions_empty_when_none():
    assert osm.list_junctions(load("no_junction"), LAT0, LON0) == []
    assert osm.list_junctions({"elements": []}, LAT0, LON0) == []


def test_list_junctions_limit_is_five_by_default():
    doc = _copies(load("cross_4way"), 7, 200.0)
    found = osm.list_junctions(doc, LAT0, LON0, radius_m=2000)
    assert len(found) == 5
    assert osm.JUNCTION_OPTIONS_LIMIT == 5
    dists = [c.distance_m for c in found]
    assert dists == sorted(dists)
    assert dists[0] == pytest.approx(0, abs=1) and dists[-1] == pytest.approx(800, abs=2)


def test_list_junctions_centre_matches_extract():
    doc = load("two_junctions")
    lat2 = LAT0 + 300 / M_PER_DEG_LAT
    found = osm.list_junctions(doc, LAT0, LON0, radius_m=400)
    second = osm.extract_junction(doc, lat2, LON0)
    assert found[1].lat == pytest.approx(second.lat, abs=1e-9)
    assert found[1].lon == pytest.approx(second.lon, abs=1e-9)


# ------------------------------------------------------------------ new fields are plain data


def test_new_fields_round_trip_through_analytic_engine(tmp_path, capsys):
    from imvt.cli import main
    from imvt.models import Results

    sc = osm.extract_junction(load("divided_arterial"), LAT0, LON0)
    sc.movements[0].volume_source = "counted"
    sc.movements[0].volume_vph = 480
    path = tmp_path / "scenario.json"
    path.write_text(sc.model_dump_json(), encoding="utf-8")
    assert main(["evaluate", str(path), "--json"]) == 0
    results = Results.model_validate_json(capsys.readouterr().out)
    assert results.throughput_vph > 0


# ------------------------------------------------------------------ arm shape (v0.4)


def test_curved_arm_shape_follows_the_way():
    sc = osm.extract_junction(load("curved_arm"), LAT0, LON0)
    n = by_id(sc)["N"]
    # bend node 50 m out (north), arm end 70 m further on at bearing 60
    assert [c for p in n.shape for c in p] == pytest.approx([0.0, 50.0, 60.62, 85.0], abs=0.5)
    assert osm._polyline_length([(0.0, 0.0), *n.shape]) == pytest.approx(120.0, abs=1.0)
    assert len(n.shape) <= 12
    # bearing_deg is the direction of the first segment
    assert n.bearing_deg == pytest.approx(osm._shape_bearing(n.shape), abs=0.1)
    assert n.bearing_deg == pytest.approx(0.0, abs=0.1)


def test_straight_arms_have_empty_shape():
    arms = by_id(osm.extract_junction(load("curved_arm"), LAT0, LON0))
    assert all(arms[a].shape == [] for a in ("E", "S", "W"))
    for name in ("cross_4way", "t_junction", "divided_arterial", "oneway_arm", "wide_divided"):
        sc = osm.extract_junction(load(name), LAT0, LON0)
        assert all(a.shape == [] for a in sc.approaches), name


def test_kinked_arm_is_reanchored_on_its_bearing():
    # the first node is 18 m out at 30 deg, but the arm bearing (50 m point) is about 10 deg
    sc = osm.extract_junction(load("kinked_arm"), LAT0, LON0)
    n = by_id(sc)["N"]
    assert 0 < n.bearing_deg < 15
    assert 2 <= len(n.shape) <= 12
    assert osm._shape_bearing(n.shape) == pytest.approx(n.bearing_deg, abs=1.0)
    # the 15 m anchor sits on the arm bearing; the rest of the curve is kept
    assert math.hypot(*n.shape[0]) == pytest.approx(15.0, abs=0.1)
    assert n.shape[0][0] > 0 and n.shape[0][1] > 0


def test_arm_shape_is_simplified_to_at_most_12_points():
    # wiggly centreline, 120 m long, 1 m sampled
    path = [(0.0, 0.0)] + [(s, 6.0 * math.sin(s / 5.0)) for s in range(1, 121)]
    shape = osm._arm_shape([path])
    assert 2 <= len(shape) <= 12
    assert shape[-1] == pytest.approx((120.0, 6.0 * math.sin(24.0)), abs=0.5)


def test_arm_shape_straight_path_is_empty():
    path = [(0.0, 0.0)] + [(0.0, float(s)) for s in range(1, 121)]
    assert osm._arm_shape([path]) == []


def test_merged_carriageways_give_the_mean_centreline():
    # 50 m straight north, then 70 m at bearing 60; each carriageway is offset 4 m east or west
    centre = [(0.0, 0.0)] + [(0.0, float(s)) for s in range(1, 51)]
    centre += [(70.0 * math.sin(math.radians(60)) * t / 70.0, 50.0 + 70.0 * math.cos(math.radians(60)) * t / 70.0)
               for t in range(1, 71)]
    west = [(0.0, 0.0)] + [(x - 4.0, y) for x, y in centre[1:]]
    east = [(0.0, 0.0)] + [(x + 4.0, y) for x, y in centre[1:]]
    shape = osm._arm_shape([west, east])
    assert shape[0] == pytest.approx((0.0, 50.0), abs=0.5)
    assert shape[-1] == pytest.approx((60.62, 85.0), abs=0.5)


def test_shape_validator_rejects_too_many_points_and_far_points():
    ok = [(0.0, float(i)) for i in range(1, 201)]   # v0.18: up to 200 points (was 20)
    assert len(Approach(id="N", bearing_deg=0, shape=ok).shape) == 200
    with pytest.raises(ValidationError):
        Approach(id="N", bearing_deg=0, shape=[(0.0, float(i)) for i in range(1, 202)])
    with pytest.raises(ValueError):
        Scenario(approaches=[Approach(id="N", bearing_deg=0, shape=[(0.0, 2001.0)]), Approach(id="E", bearing_deg=90)])
    with pytest.raises(ValueError):
        Scenario(approaches=[Approach(id="N", bearing_deg=0, shape=[(-2100.0, 0.0)]), Approach(id="E", bearing_deg=90)])


def test_analytic_results_ignore_shape():
    from imvt.engine import analytic

    curved = osm.extract_junction(load("curved_arm"), LAT0, LON0)
    straight = curved.model_copy(deep=True)
    for a in straight.approaches:
        a.shape = []
        a.bearing_deg = by_id(curved)[a.id].bearing_deg
    assert analytic.evaluate(curved).model_dump() == analytic.evaluate(straight).model_dump()


# ------------------------------------------------------------------ bus stops (v0.7)


def _ll(x: float, y: float) -> tuple[float, float]:
    """lat/lon of a point x metres east and y metres north of the junction centre."""
    return LAT0 + y / M_PER_DEG_LAT, LON0 + x / (M_PER_DEG_LAT * math.cos(math.radians(LAT0)))


def _bus_fixture() -> dict:
    """The 4-way cross plus synthetic bus stop nodes (generic, arbitrary positions)."""
    data = load("cross_4way")
    els = data["elements"]

    def node(i, x, y, **tags):
        lat, lon = _ll(x, y)
        els.append({"type": "node", "id": i, "lat": lat, "lon": lon, **({"tags": tags} if tags else {})})

    node(100, 5, 40, highway="bus_stop")  # N arm, east of the centreline: entry side (left of inbound traffic)
    node(101, -5, 60, highway="bus_stop")  # N arm, west: exit side
    node(102, 50, -5, highway="bus_stop")  # E arm, south: entry side
    node(103, -4, -70, highway="bus_stop", bus_bay="yes")  # S arm, west: entry side, tagged bay
    node(104, -80, 3, public_transport="platform")  # W arm, north: entry side, bay by a parallel service way
    node(105, 5, 43, public_transport="platform")  # beside stop 100 on the same arm and side: dropped
    node(106, 30, 30, highway="bus_stop")  # 30 m from any arm: ignored
    node(107, 5, 400, highway="bus_stop")  # beyond the arm: ignored
    node(110, -70, 8)
    node(111, -90, 8)
    els.append({"type": "way", "id": 2001, "nodes": [110, 111], "tags": {"highway": "service", "bus": "yes"}})
    return data


def test_bus_stops_land_on_the_right_arm_side_and_kind():
    sc = osm.extract_junction(_bus_fixture(), LAT0, LON0)
    stops = {(o.road, o.side): o for o in sc.objects}
    assert all(o.type == "bus_stop" for o in sc.objects)
    assert set(stops) == {("N", "entry"), ("N", "exit"), ("E", "entry"), ("S", "entry"), ("W", "entry")}
    assert len(sc.objects) == 5  # the platform beside stop 100 and the two far nodes are dropped
    assert stops[("N", "entry")].s_m == pytest.approx(40, abs=2)
    assert stops[("N", "exit")].s_m == pytest.approx(60, abs=2)
    assert stops[("E", "entry")].s_m == pytest.approx(50, abs=2)
    assert stops[("S", "entry")].s_m == pytest.approx(70, abs=2)
    assert stops[("W", "entry")].s_m == pytest.approx(80, abs=2)
    kinds = {k: o.stop_kind for k, o in stops.items()}
    assert kinds[("S", "entry")] == "bay"  # bus_bay tag
    assert kinds[("W", "entry")] == "bay"  # parallel highway=service + bus=yes way
    assert kinds[("N", "entry")] == kinds[("N", "exit")] == kinds[("E", "entry")] == "kerbside"
    assert len({o.id for o in sc.objects}) == 5
    assert all(o.buses_per_hour is None for o in sc.objects)


def test_service_way_far_or_not_parallel_is_not_a_bay():
    data = _bus_fixture()
    for el in data["elements"]:
        if el["id"] in (110, 111):  # move the service way 40 m away from the W arm
            el["lat"] = el["lat"] + 40 / M_PER_DEG_LAT
    sc = osm.extract_junction(data, LAT0, LON0)
    assert next(o for o in sc.objects if o.road == "W").stop_kind == "kerbside"


def test_no_bus_stops_means_no_objects():
    assert osm.extract_junction(load("cross_4way"), LAT0, LON0).objects == []


def test_bus_stop_import_runs_through_the_analytic_engine():
    from imvt.engine import analytic

    sc = osm.extract_junction(_bus_fixture(), LAT0, LON0)
    res = analytic.evaluate(sc)
    assert any("bus stop" in n.lower() or "bus bay" in n.lower() for n in res.notes)


def test_overpass_query_asks_for_bus_stops():
    q = osm.overpass_query(LAT0, LON0, 150)
    assert '"highway"="bus_stop"' in q and '"public_transport"="platform"' in q and '"bus"="yes"' in q
