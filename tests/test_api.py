"""HTTP API tests. Network and engine calls are monkeypatched."""

import subprocess

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from imvt import __version__, api, osm
from imvt import engine as engine_pkg
from imvt.engine import sumo
from imvt.models import (
    Approach,
    ApproachResult,
    Comparison,
    Control,
    Movement,
    MovementRef,
    Placement,
    Results,
    Scenario,
    SignalPhase,
)

MAPS_URL = "https://www.google.com/maps/@12.97,77.59,17z"


def _simple_scenario(name: str = "Baseline", through: float = 400.0) -> Scenario:
    approaches = [
        Approach(id="N", bearing_deg=0),
        Approach(id="E", bearing_deg=90),
        Approach(id="S", bearing_deg=180),
        Approach(id="W", bearing_deg=270),
    ]
    movements = [Movement(from_approach=a.id, turn="through", volume_vph=through) for a in approaches]
    control = Control(
        type="signal",
        phases=[
            SignalPhase(
                name="NS",
                green_s=30,
                movements=[
                    MovementRef(from_approach="N", turn="through"),
                    MovementRef(from_approach="S", turn="through"),
                ],
            ),
            SignalPhase(
                name="EW",
                green_s=30,
                movements=[
                    MovementRef(from_approach="E", turn="through"),
                    MovementRef(from_approach="W", turn="through"),
                ],
            ),
        ],
    )
    return Scenario(name=name, approaches=approaches, movements=movements, control=control)


def _results(name: str = "Baseline", avg_delay: float = 12.0) -> Results:
    return Results(
        scenario_name=name,
        engine="analytic",
        movements=[],
        approaches=[ApproachResult(approach="N", volume_vph=400, delay_s=avg_delay, v_c=0.5, queue_m=10, los="B")],
        avg_delay_s=avg_delay,
        total_delay_veh_h=1.3,
        throughput_vph=1200,
        worst_v_c=0.5,
        los="B",
    )


@pytest.fixture
def client(monkeypatch):
    monkeypatch.delenv("IMVT_CORS_ORIGINS", raising=False)
    with TestClient(api.create_app()) as c:
        yield c


def _fake_sumo(monkeypatch, available: bool) -> None:
    monkeypatch.setattr(sumo, "is_available", lambda: available)


# --- app construction and static files -------------------------------------------------


def test_module_level_app_is_fastapi():
    assert isinstance(api.app, FastAPI)


def test_root_serves_html(client):
    resp = client.get("/")
    assert resp.status_code == 200
    assert "text/html" in resp.headers["content-type"]
    assert "<html" in resp.text.lower()


def test_root_placeholder_when_index_missing(monkeypatch, tmp_path):
    monkeypatch.setattr(api, "WEB_DIR", tmp_path)
    with TestClient(api.create_app()) as c:
        resp = c.get("/")
    assert resp.status_code == 200
    assert "IMVT" in resp.text


def test_static_files_mounted(monkeypatch, tmp_path):
    (tmp_path / "hello.txt").write_text("hi there", encoding="utf-8")
    monkeypatch.setattr(api, "WEB_DIR", tmp_path)
    with TestClient(api.create_app()) as c:
        assert c.get("/static/hello.txt").text == "hi there"
        assert c.get("/static/missing.txt").status_code == 404


# --- health ---------------------------------------------------------------------------


def test_health_ok(client, monkeypatch):
    _fake_sumo(monkeypatch, False)
    monkeypatch.delenv("IMVT_IMAGERY_URL", raising=False)
    resp = client.get("/api/health")
    assert resp.status_code == 200
    assert resp.json() == {
        "status": "ok",
        "version": __version__,
        "sumo": False,
        "sumo_version": None,
        "imagery_url": api.DEFAULT_IMAGERY_URL,
    }


def test_health_imagery_url_default_is_esri(client, monkeypatch):
    monkeypatch.delenv("IMVT_IMAGERY_URL", raising=False)
    url = client.get("/api/health").json()["imagery_url"]
    assert url == "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"


def test_health_imagery_url_from_env(client, monkeypatch):
    monkeypatch.setenv("IMVT_IMAGERY_URL", "https://tiles.example.org/{z}/{x}/{y}.png")
    assert client.get("/api/health").json()["imagery_url"] == "https://tiles.example.org/{z}/{x}/{y}.png"


@pytest.mark.parametrize("value", ["off", "OFF", " off "])
def test_health_imagery_url_off_is_null(client, monkeypatch, value):
    monkeypatch.setenv("IMVT_IMAGERY_URL", value)
    assert client.get("/api/health").json()["imagery_url"] is None


def test_health_imagery_url_empty_env_uses_default(client, monkeypatch):
    monkeypatch.setenv("IMVT_IMAGERY_URL", "  ")
    assert client.get("/api/health").json()["imagery_url"] == api.DEFAULT_IMAGERY_URL


def test_health_reports_sumo_available(client, monkeypatch):
    _fake_sumo(monkeypatch, True)
    monkeypatch.setattr(api, "sumo_version", lambda: "1.18.0")
    body = client.get("/api/health").json()
    assert body["sumo"] is True
    assert body["sumo_version"] == "1.18.0"


def test_health_sumo_version_null_when_missing(client, monkeypatch):
    _fake_sumo(monkeypatch, False)
    assert client.get("/api/health").json()["sumo_version"] is None


def test_sumo_version_parses_and_caches(monkeypatch):
    calls = []

    def fake_run(cmd, **kwargs):
        calls.append(cmd)
        return subprocess.CompletedProcess(cmd, 0, stdout="Eclipse SUMO sumo Version 1.18.0\n Build features: ...\n")

    _fake_sumo(monkeypatch, True)
    monkeypatch.setattr(sumo, "_find_binary", lambda name: "/fake/sumo")
    monkeypatch.setattr(api.subprocess, "run", fake_run)
    api._read_sumo_version.cache_clear()
    assert api.sumo_version() == "1.18.0"
    assert api.sumo_version() == "1.18.0"
    assert len(calls) == 1
    api._read_sumo_version.cache_clear()


def test_sumo_version_none_when_binary_fails(monkeypatch):
    def boom(cmd, **kwargs):
        raise OSError("nope")

    _fake_sumo(monkeypatch, True)
    monkeypatch.setattr(sumo, "_find_binary", lambda name: "/fake/sumo")
    monkeypatch.setattr(api.subprocess, "run", boom)
    api._read_sumo_version.cache_clear()
    assert api.sumo_version() is None
    api._read_sumo_version.cache_clear()


# --- locate ---------------------------------------------------------------------------


def test_locate_plain_coordinates(client):
    resp = client.post("/api/locate", json={"text": "12.9716, 77.5946"})
    assert resp.status_code == 200
    assert resp.json() == {"lat": 12.9716, "lon": 77.5946}


def test_locate_short_link_is_resolved(client, monkeypatch):
    calls = []

    async def fake_resolve(url, client=None):
        calls.append(url)
        return MAPS_URL

    monkeypatch.setattr(api.linkparse, "resolve_short_link", fake_resolve)
    resp = client.post("/api/locate", json={"text": "check this https://maps.app.goo.gl/AbC123 thanks"})
    assert resp.status_code == 200
    assert resp.json()["lat"] == pytest.approx(12.97)
    assert calls == ["https://maps.app.goo.gl/AbC123"]


def test_locate_short_link_network_failure_is_502(client, monkeypatch):
    async def boom(url, client=None):
        raise httpx.ConnectError("no route")

    monkeypatch.setattr(api.linkparse, "resolve_short_link", boom)
    resp = client.post("/api/locate", json={"text": "https://maps.app.goo.gl/AbC123"})
    assert resp.status_code == 502


def test_locate_parse_failure_is_422_with_message(client):
    resp = client.post("/api/locate", json={"text": "just some words"})
    assert resp.status_code == 422
    assert resp.json()["detail"]


def test_locate_empty_text_is_422(client):
    assert client.post("/api/locate", json={"text": ""}).status_code == 422


# --- junction -------------------------------------------------------------------------


def test_junction_ok(client, monkeypatch):
    async def fake_fetch(lat, lon, radius_m=120, client=None):
        return {"elements": []}

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    monkeypatch.setattr(osm, "extract_junction", lambda data, lat, lon: _simple_scenario("OSM"))
    resp = client.get("/api/junction", params={"lat": 12.97, "lon": 77.59})
    assert resp.status_code == 200
    body = resp.json()
    assert body["name"] == "OSM"
    assert len(body["approaches"]) == 4


def test_junction_404_when_no_junction(client, monkeypatch):
    async def fake_fetch(lat, lon, radius_m=120, client=None):
        return {"elements": []}

    def no_junction(data, lat, lon):
        raise LookupError("no junction")

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    monkeypatch.setattr(osm, "extract_junction", no_junction)
    assert client.get("/api/junction", params={"lat": 1.0, "lon": 2.0}).status_code == 404


def test_junction_503_on_overpass_failure(client, monkeypatch):
    async def fake_fetch(lat, lon, radius_m=120, client=None):
        raise httpx.ReadTimeout("slow")

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    resp = client.get("/api/junction", params={"lat": 1.0, "lon": 2.0})
    assert resp.status_code == 503
    assert resp.json()["code"] == "map_server_unavailable"
    assert resp.json()["detail"]


def test_junction_validates_query(client):
    assert client.get("/api/junction", params={"lat": 95, "lon": 2}).status_code == 422
    assert client.get("/api/junction", params={"lat": 1, "lon": 2, "radius_m": 1}).status_code == 422
    assert client.get("/api/junction", params={"lat": 1}).status_code == 422


def test_junction_cache_avoids_repeat_fetch(client, monkeypatch):
    calls = []

    async def fake_fetch(lat, lon, radius_m=120, client=None):
        calls.append((lat, lon, radius_m))
        return {"elements": []}

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    monkeypatch.setattr(osm, "extract_junction", lambda data, lat, lon: _simple_scenario())

    assert client.get("/api/junction", params={"lat": 12.971601, "lon": 77.594601}).status_code == 200
    # Same point after rounding to 4 dp, same radius: served from cache.
    assert client.get("/api/junction", params={"lat": 12.971599, "lon": 77.594599}).status_code == 200
    assert len(calls) == 1
    # Different radius is a different key.
    assert client.get("/api/junction", params={"lat": 12.971601, "lon": 77.594601, "radius_m": 200}).status_code == 200
    assert len(calls) == 2


def test_junction_cache_expires_after_ttl(client, monkeypatch):
    calls = []

    async def fake_fetch(lat, lon, radius_m=120, client=None):
        calls.append(1)
        return {"elements": []}

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    monkeypatch.setattr(osm, "extract_junction", lambda data, lat, lon: _simple_scenario())
    now = [1000.0]
    client.app.state.junction_cache.clock = lambda: now[0]

    params = {"lat": 3.0, "lon": 4.0}
    assert client.get("/api/junction", params=params).status_code == 200
    now[0] += api.JUNCTION_CACHE_TTL_S - 1
    assert client.get("/api/junction", params=params).status_code == 200
    assert len(calls) == 1
    now[0] += 2
    assert client.get("/api/junction", params=params).status_code == 200
    assert len(calls) == 2


# --- template -------------------------------------------------------------------------


def test_template_passes_arms_through(client, monkeypatch):
    seen = []

    def fake_blank(arms=4):
        seen.append(arms)
        ids = ["N", "E", "S", "W", "SW"][:arms]
        return Scenario(
            name="Template",
            approaches=[Approach(id=i, bearing_deg=(k * 360 / arms)) for k, i in enumerate(ids)],
        )

    monkeypatch.setattr(osm, "blank_junction", fake_blank)
    assert client.get("/api/template").status_code == 200
    resp = client.get("/api/template", params={"arms": 3})
    assert resp.status_code == 200
    assert len(resp.json()["approaches"]) == 3
    assert client.get("/api/template", params={"arms": 5}).status_code == 200
    assert seen == [4, 3, 5]


@pytest.mark.parametrize("arms", [2, 6, 0])
def test_template_rejects_bad_arms(client, arms):
    assert client.get("/api/template", params={"arms": arms}).status_code == 422


# --- evaluate -------------------------------------------------------------------------


def test_evaluate_ok_and_passes_engine(client, monkeypatch):
    seen = []

    def fake_eval(scenario, engine="analytic"):
        seen.append((scenario.name, engine))
        return _results(scenario.name)

    monkeypatch.setattr(engine_pkg, "evaluate", fake_eval)
    resp = client.post("/api/evaluate", json={"scenario": _simple_scenario("Base").model_dump(mode="json")})
    assert resp.status_code == 200
    assert resp.json()["scenario_name"] == "Base"
    assert seen == [("Base", "analytic")]


def test_evaluate_value_error_is_422(client, monkeypatch):
    def fake_eval(scenario, engine="analytic"):
        raise ValueError("movement N through not served by any phase")

    monkeypatch.setattr(engine_pkg, "evaluate", fake_eval)
    resp = client.post("/api/evaluate", json={"scenario": _simple_scenario().model_dump(mode="json")})
    assert resp.status_code == 422
    assert "not served by any phase" in resp.json()["detail"]


def test_evaluate_sumo_unavailable_is_400(client, monkeypatch):
    _fake_sumo(monkeypatch, False)
    called = []
    monkeypatch.setattr(engine_pkg, "evaluate", lambda *a, **k: called.append(1))
    resp = client.post(
        "/api/evaluate",
        json={"scenario": _simple_scenario().model_dump(mode="json"), "engine": "sumo"},
    )
    assert resp.status_code == 400
    assert called == []


def test_evaluate_sumo_available_uses_sumo(client, monkeypatch):
    _fake_sumo(monkeypatch, True)
    seen = []

    def fake_eval(scenario, engine="analytic"):
        seen.append(engine)
        return _results()

    monkeypatch.setattr(engine_pkg, "evaluate", fake_eval)
    resp = client.post(
        "/api/evaluate",
        json={"scenario": _simple_scenario().model_dump(mode="json"), "engine": "sumo"},
    )
    assert resp.status_code == 200
    assert seen == ["sumo"]


def test_evaluate_rejects_invalid_scenario(client):
    bad = {"name": "x", "approaches": [{"id": "N", "bearing_deg": 0}]}
    assert client.post("/api/evaluate", json={"scenario": bad}).status_code == 422


def test_evaluate_rejects_unknown_engine(client):
    body = {"scenario": _simple_scenario().model_dump(mode="json"), "engine": "vissim"}
    assert client.post("/api/evaluate", json=body).status_code == 422


# --- compare --------------------------------------------------------------------------


def test_compare_ok(client, monkeypatch):
    def fake_compare(baseline, proposed, engine="analytic"):
        return Comparison(
            baseline=_results(baseline.name, 20.0),
            proposed=_results(proposed.name, 10.0),
            delta_avg_delay_s=-10.0,
            delta_avg_delay_pct=-50.0,
            delta_total_delay_veh_h=-0.5,
            delta_worst_v_c=0.0,
            summary="Average delay falls by 10.0 s.",
        )

    monkeypatch.setattr(engine_pkg, "compare", fake_compare)
    body = {
        "baseline": _simple_scenario("Base").model_dump(mode="json"),
        "proposed": _simple_scenario("Prop").model_dump(mode="json"),
    }
    resp = client.post("/api/compare", json=body)
    assert resp.status_code == 200
    data = resp.json()
    assert data["delta_avg_delay_pct"] == -50.0
    assert data["proposed"]["scenario_name"] == "Prop"


def test_compare_value_error_is_422(client, monkeypatch):
    def fake_compare(baseline, proposed, engine="analytic"):
        raise ValueError("bad control")

    monkeypatch.setattr(engine_pkg, "compare", fake_compare)
    body = {
        "baseline": _simple_scenario().model_dump(mode="json"),
        "proposed": _simple_scenario().model_dump(mode="json"),
    }
    resp = client.post("/api/compare", json=body)
    assert resp.status_code == 422
    assert resp.json()["detail"] == "bad control"


def test_compare_sumo_unavailable_is_400(client, monkeypatch):
    _fake_sumo(monkeypatch, False)
    body = {
        "baseline": _simple_scenario().model_dump(mode="json"),
        "proposed": _simple_scenario().model_dump(mode="json"),
        "engine": "sumo",
    }
    assert client.post("/api/compare", json=body).status_code == 400


def test_compare_requires_both_scenarios(client):
    assert client.post("/api/compare", json={"baseline": _simple_scenario().model_dump(mode="json")}).status_code == 422


# --- CORS -----------------------------------------------------------------------------


def test_cors_off_by_default(client):
    resp = client.get("/api/health", headers={"Origin": "http://evil.test"})
    assert "access-control-allow-origin" not in resp.headers


def test_cors_enabled_from_env(monkeypatch):
    monkeypatch.setenv("IMVT_CORS_ORIGINS", "http://a.test, http://b.test")
    with TestClient(api.create_app()) as c:
        resp = c.options(
            "/api/health",
            headers={"Origin": "http://b.test", "Access-Control-Request-Method": "GET"},
        )
        assert resp.headers.get("access-control-allow-origin") == "http://b.test"
        other = c.get("/api/health", headers={"Origin": "http://c.test"})
        assert "access-control-allow-origin" not in other.headers


# --- integration: real analytic engine (requires imvt.engine) --------------------------


def _volumed(name: str, volume: float, lanes: int | None = None) -> Scenario:
    base = osm.blank_junction(4)
    scen = osm.default_scenario(base.approaches, name=name)
    movements = [m.model_copy(update={"volume_vph": volume}) for m in scen.movements]
    approaches = scen.approaches
    if lanes is not None:
        approaches = [a.model_copy(update={"lanes": lanes}) for a in approaches]
    return scen.model_copy(update={"movements": movements, "approaches": approaches})


def test_integration_compare_more_lanes_reduces_delay(client):
    baseline = _volumed("Baseline", 500, lanes=1)
    proposed = _volumed("Proposed", 500, lanes=3)
    body = {
        "baseline": baseline.model_dump(mode="json"),
        "proposed": proposed.model_dump(mode="json"),
        "engine": "analytic",
    }
    resp = client.post("/api/compare", json=body)
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["baseline"]["engine"] == "analytic"
    assert data["baseline"]["avg_delay_s"] > 0
    assert data["delta_avg_delay_s"] == pytest.approx(
        data["proposed"]["avg_delay_s"] - data["baseline"]["avg_delay_s"]
    )
    assert data["delta_avg_delay_s"] < 0
    assert data["delta_avg_delay_pct"] is not None and data["delta_avg_delay_pct"] < 0
    assert isinstance(data["summary"], str) and data["summary"]


def test_integration_evaluate_auto_timing_reports_signal(client):
    scen = _volumed("Auto", 300)
    scen = scen.model_copy(update={"control": scen.control.model_copy(update={"auto_timing": True})})
    resp = client.post("/api/evaluate", json={"scenario": scen.model_dump(mode="json"), "engine": "analytic"})
    assert resp.status_code == 200, resp.text
    timing = resp.json()["signal_timing"]
    assert timing is not None
    assert 40 <= timing["cycle_s"] <= 180
    assert len(timing["greens_s"]) == len(scen.control.phases)


def test_integration_oversaturated_stays_json_safe(client):
    scen = _volumed("Jam", 5000)
    resp = client.post("/api/evaluate", json={"scenario": scen.model_dump(mode="json"), "engine": "analytic"})
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["los"] == "F"
    assert data["worst_v_c"] <= 9.99
    assert data["avg_delay_s"] <= 3600


# --- follow-up: junction 404 detail and size guard -------------------------------------


def test_junction_404_passes_lookup_message(client, monkeypatch):
    async def fake_fetch(lat, lon, radius_m=120, client=None):
        return {"elements": []}

    def no_junction(data, lat, lon):
        raise LookupError("no junction within 80 m of the point")

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    monkeypatch.setattr(osm, "extract_junction", no_junction)
    resp = client.get("/api/junction", params={"lat": 1.0, "lon": 2.0})
    assert resp.status_code == 404
    assert resp.json()["detail"] == "no junction within 80 m of the point"


def _wide_scenario(approaches: int) -> Scenario:
    ids = [f"A{i}" for i in range(approaches)]
    build = Scenario if approaches <= 12 else Scenario.model_construct
    return build(
        name="Wide",
        approaches=[Approach(id=i, bearing_deg=(k * 360 / approaches) % 360) for k, i in enumerate(ids)],
        control=Control(type="uncontrolled"),
    )


def test_evaluate_rejects_too_many_approaches(client, monkeypatch):
    called = []
    monkeypatch.setattr(engine_pkg, "evaluate", lambda *a, **k: called.append(1))
    body = {"scenario": _wide_scenario(13).model_dump(mode="json")}
    resp = client.post("/api/evaluate", json=body)
    assert resp.status_code == 422
    assert called == []


def test_approach_guard_triggers_above_12():
    # The Scenario validator also stops at 12 roads; test the API guard itself.
    scen = Scenario.model_construct(name="x", approaches=_wide_scenario(12).approaches * 2, movements=[])
    with pytest.raises(api.HTTPException) as exc:
        api._check_size(scen, "scenario")
    assert exc.value.status_code == 422
    assert "at most 12 approaches" in exc.value.detail


def test_movement_guard_triggers_above_48(monkeypatch):
    # The Scenario validator enforces unique (approach, turn) pairs, so 12 approaches can hold at most
    # 48 movements and the 48-movement rule cannot be reached through the endpoint. Test the guard itself.
    movements = [Movement.model_construct(from_approach="A0", turn="left", volume_vph=1, allowed=True)] * 49
    scen = Scenario.model_construct(name="x", approaches=_wide_scenario(8).approaches, movements=movements)
    with pytest.raises(api.HTTPException) as exc:
        api._check_size(scen, "scenario")
    assert exc.value.status_code == 422
    assert "at most 48 movements" in exc.value.detail


def test_evaluate_accepts_all_32_movements_on_8_approaches(client, monkeypatch):
    monkeypatch.setattr(engine_pkg, "evaluate", lambda scenario, engine="analytic": _results(scenario.name))
    scen = _wide_scenario(8)
    turns = ["left", "through", "right", "u_turn"]
    movements = [Movement(from_approach=a.id, turn=t) for a in scen.approaches for t in turns]
    scen = scen.model_copy(update={"movements": movements})
    assert len(scen.movements) == 32
    resp = client.post("/api/evaluate", json={"scenario": scen.model_dump(mode="json")})
    assert resp.status_code == 200, resp.text


def test_evaluate_accepts_limit_sizes(client, monkeypatch):
    monkeypatch.setattr(engine_pkg, "evaluate", lambda scenario, engine="analytic": _results(scenario.name))
    assert client.post("/api/evaluate", json={"scenario": _wide_scenario(8).model_dump(mode="json")}).status_code == 200


def test_compare_rejects_oversized_proposed(client, monkeypatch):
    called = []
    monkeypatch.setattr(engine_pkg, "compare", lambda *a, **k: called.append(1))
    body = {
        "baseline": _simple_scenario().model_dump(mode="json"),
        "proposed": _wide_scenario(13).model_dump(mode="json"),
    }
    resp = client.post("/api/compare", json=body)
    assert resp.status_code == 422
    assert called == []


def _with_objects(scen: Scenario, n: int) -> dict:
    objs = [Placement(id=f"o{i}", type="speed_breaker", road="N", s_m=10 + i * 5) for i in range(n)]
    return scen.model_copy(update={"objects": objs}).model_dump(mode="json")


def test_evaluate_and_compare_accept_objects(client):
    base = _volumed("Base", 300)
    stop = Placement(id="b1", type="bus_stop", road="N", s_m=25)
    prop = base.model_copy(update={"objects": [stop], "name": "With stop"})
    resp = client.post("/api/evaluate", json={"scenario": prop.model_dump(mode="json")})
    assert resp.status_code == 200, resp.text
    assert any("Kerbside bus stop on N" in n for n in resp.json()["notes"])
    resp = client.post(
        "/api/compare", json={"baseline": base.model_dump(mode="json"), "proposed": prop.model_dump(mode="json")}
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["baseline"]["notes"] == [] and data["proposed"]["notes"]
    assert data["delta_avg_delay_s"] > 0


def test_object_limit_is_40(client, monkeypatch):
    called = []
    monkeypatch.setattr(engine_pkg, "evaluate", lambda scenario, engine="analytic": called.append(1) or _results("x"))
    base = _simple_scenario()
    assert client.post("/api/evaluate", json={"scenario": _with_objects(base, 40)}).status_code == 200
    resp = client.post("/api/evaluate", json={"scenario": _with_objects(base, 41)})
    assert resp.status_code == 422 and "at most 40 built objects" in resp.json()["detail"]
    called.clear()
    body = {"baseline": _with_objects(base, 41), "proposed": _with_objects(base, 1)}
    assert client.post("/api/compare", json=body).status_code == 422
    body = {"baseline": _with_objects(base, 1), "proposed": _with_objects(base, 41)}
    assert client.post("/api/compare", json=body).status_code == 422
    assert called == []


def test_object_on_unknown_road_is_422(client):
    body = _simple_scenario().model_dump(mode="json")
    body["objects"] = [{"id": "x", "type": "bus_stop", "road": "Z"}]
    assert client.post("/api/evaluate", json={"scenario": body}).status_code == 422


@pytest.mark.skipif(not sumo.is_available(), reason="SUMO not installed")
def test_evaluate_with_objects_on_sumo(client):
    scen = _volumed("Sumo", 200)
    scen = scen.model_copy(update={"objects": [Placement(id="b1", type="bus_stop", road="N", s_m=40)]})
    resp = client.post("/api/evaluate", json={"scenario": scen.model_dump(mode="json"), "engine": "sumo"})
    assert resp.status_code == 200, resp.text
    assert any("Bus stop b1 on N" in n for n in resp.json()["notes"])


# --- junctions (candidates) ------------------------------------------------------------


def _fixture(name: str) -> dict:
    import json
    from pathlib import Path

    return json.loads((Path(__file__).parent / "fixtures" / f"{name}.json").read_text())


def test_junctions_returns_candidates_nearest_first(client, monkeypatch):
    calls = []

    async def fake_fetch(lat, lon, radius_m=120, client=None):
        calls.append(radius_m)
        return _fixture("two_junctions")

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    resp = client.get("/api/junctions", params={"lat": 12.9716, "lon": 77.5946, "radius_m": 400})
    assert resp.status_code == 200
    body = resp.json()
    assert calls == [400]
    assert [b["name"] for b in body] == ["Arterial 2 × First Cross", "Arterial 2 × Second Cross"]
    assert body[0]["distance_m"] < body[1]["distance_m"]
    assert set(body[0]) == {"lat", "lon", "arms", "name", "distance_m"}
    assert body[0]["arms"] == 4


def test_junctions_default_radius_150_and_empty_list(client, monkeypatch):
    calls = []

    async def fake_fetch(lat, lon, radius_m=120, client=None):
        calls.append(radius_m)
        return _fixture("no_junction")

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    resp = client.get("/api/junctions", params={"lat": 1.0, "lon": 2.0})
    assert resp.status_code == 200
    assert resp.json() == []
    assert calls == [150]


def test_junctions_limited_to_five(client, monkeypatch):
    async def fake_fetch(lat, lon, radius_m=120, client=None):
        return _copies_doc(_fixture("cross_4way"), 7, 100.0)

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    resp = client.get("/api/junctions", params={"lat": 12.9716, "lon": 77.5946, "radius_m": 500})
    assert resp.status_code == 200
    assert len(resp.json()) == 5  # six copies lie within 500 m; only five are returned


def test_junctions_overpass_failure_is_503(client, monkeypatch):
    async def fake_fetch(lat, lon, radius_m=120, client=None):
        raise httpx.ReadTimeout("slow")

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    assert client.get("/api/junctions", params={"lat": 1.0, "lon": 2.0}).status_code == 503


def test_junctions_validates_radius(client):
    assert client.get("/api/junctions", params={"lat": 1, "lon": 2, "radius_m": 1}).status_code == 422
    assert client.get("/api/junctions", params={"lat": 1, "lon": 2, "radius_m": 900}).status_code == 422


def _copies_doc(doc, n, spacing_m):
    """``n`` copies of a fixture stacked northward every ``spacing_m`` metres, ids offset."""
    out = {"elements": []}
    for k in range(n):
        dlat = k * spacing_m / 111320.0
        off = 10000 * (k + 1)
        for el in doc["elements"]:
            el = dict(el)
            el["id"] = el["id"] + off
            if el["type"] == "node":
                el["lat"] = el["lat"] + dlat
            else:
                el["nodes"] = [n_id + off for n_id in el["nodes"]]
            out["elements"].append(el)
    return out


# --- v0.5: reliability, fallback, nearby roads ---------------------------------------------


def test_junction_503_when_every_map_server_fails(client, monkeypatch):
    async def fake_fetch(lat, lon, radius_m=120, client=None):
        raise osm.MapServerUnavailable(osm.MAP_SERVER_UNAVAILABLE_MSG)

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    for path in ("/api/junction", "/api/junctions", "/api/nearby_roads"):
        resp = client.get(path, params={"lat": 1.0, "lon": 2.0})
        assert resp.status_code == 503, path
        assert resp.json() == {"detail": osm.MAP_SERVER_UNAVAILABLE_MSG, "code": "map_server_unavailable"}


def test_junction_fetches_at_least_200_m_for_big_junctions(client, monkeypatch):
    calls = []

    async def fake_fetch(lat, lon, radius_m=120, client=None):
        calls.append(radius_m)
        return _fixture("cross_4way")

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    assert client.get("/api/junction", params={"lat": 12.9716, "lon": 77.5946}).status_code == 200
    assert calls == [200]


def test_junction_404_no_junction_has_code_and_fallback(client, monkeypatch):
    async def fake_fetch(lat, lon, radius_m=120, client=None):
        return _fixture("no_junction")

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    resp = client.get("/api/junction", params={"lat": 12.9716, "lon": 77.5946})
    assert resp.status_code == 404
    body = resp.json()
    assert body["code"] == "no_junction" and body["detail"]
    fallback = Scenario.model_validate(body["fallback"])
    assert 2 <= len(fallback.approaches) <= 4
    assert fallback.movements
    assert (fallback.lat, fallback.lon) == (12.9716, 77.5946)


def test_junction_404_with_no_roads_falls_back_to_blank_template(client, monkeypatch):
    async def fake_fetch(lat, lon, radius_m=120, client=None):
        return {"elements": []}

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    body = client.get("/api/junction", params={"lat": 1.0, "lon": 2.0}).json()
    assert body["code"] == "no_junction"
    assert len(body["fallback"]["approaches"]) == 4


def test_junction_interchange_end_to_end(client, monkeypatch):
    async def fake_fetch(lat, lon, radius_m=120, client=None):
        return _fixture("interchange")

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    resp = client.get("/api/junction", params={"lat": 10.0, "lon": 20.0})
    assert resp.status_code == 200
    roads = resp.json()["approaches"]
    assert len(roads) == 12
    assert sum(a["role"] == "service" for a in roads) == 8
    assert sum(a["flyover"] for a in roads) == 4
    assert all("attach_offset_m" in a for a in roads)


def test_nearby_roads_geojson(client, monkeypatch):
    seen = []

    async def fake_fetch(lat, lon, radius_m=120, client=None):
        seen.append(radius_m)
        return _fixture("interchange")

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    resp = client.get("/api/nearby_roads", params={"lat": 10.0, "lon": 20.0})
    assert resp.status_code == 200
    body = resp.json()
    assert seen == [200]  # default radius
    assert body["type"] == "FeatureCollection"
    assert all(f["geometry"]["type"] == "LineString" for f in body["features"])
    assert any(f["properties"]["bridge"] for f in body["features"])
    assert {f["properties"]["highway"] for f in body["features"]} >= {"primary", "tertiary"}


def test_nearby_roads_validates_query(client):
    assert client.get("/api/nearby_roads", params={"lat": 95, "lon": 2}).status_code == 422
    assert client.get("/api/nearby_roads", params={"lat": 1, "lon": 2, "radius_m": 5}).status_code == 422


def test_nearby_roads_uses_disk_cache(client, monkeypatch, tmp_path):
    import httpx as _httpx

    calls = []

    def handler(request):
        calls.append(1)
        return _httpx.Response(200, json=_fixture("interchange"))

    real = _httpx.AsyncClient
    transport = _httpx.MockTransport(handler)
    monkeypatch.setattr(osm.httpx, "AsyncClient", lambda *a, **k: real(*a, **{**k, "transport": transport}))
    for _ in range(2):
        assert client.get("/api/nearby_roads", params={"lat": 10.0, "lon": 20.0}).status_code == 200
    assert len(calls) == 1
    assert list((tmp_path / "overpass-cache").glob("osm_*.json"))
