"""Network API, CLI and OSM nearby tests (v0.8). Map fetches are monkeypatched; no network access."""

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from netfix import corridor, grid_2x2, single

from imvt import api, cli, osm

FIXTURES = Path(__file__).parent / "fixtures"
LAT0, LON0 = 12.9716, 77.5946


@pytest.fixture
def client(monkeypatch):
    monkeypatch.delenv("IMVT_CORS_ORIGINS", raising=False)
    return TestClient(api.create_app())


def _body(n, **extra):
    return {"network": n.model_dump(mode="json"), **extra}


def test_evaluate(client):
    r = client.post("/api/network/evaluate", json=_body(grid_2x2()))
    assert r.status_code == 200
    d = r.json()
    assert set(d["junctions"]) == {"J1", "J2", "J3", "J4"} and len(d["links"]) == 4
    assert d["engine"] == "analytic" and d["throughput_vph"] == pytest.approx(4000, rel=0.01)


def test_compare(client):
    n = corridor(2)
    dump = n.model_dump(mode="json")
    r = client.post("/api/network/compare", json={"baseline": dump, "proposed": dump})
    assert r.status_code == 200 and r.json()["delta_avg_delay_s"] == pytest.approx(0)


def test_solve(client):
    r = client.post("/api/network/solve", json=_body(grid_2x2()))
    d = r.json()
    assert r.status_code == 200 and d["converged"] and d["boundary_in_vph"] == 4000
    assert d["boundary_out_vph"] == pytest.approx(4000, abs=0.5)
    assert {lk["id"] for lk in d["links"]} == {"L1", "L2", "L3", "L4"} and d["links"][0]["length_m"] == 300
    vols = [m["volume_vph"] for m in d["network"]["junctions"][0]["scenario"]["movements"]]
    assert sum(vols) > 0


def test_greenwave(client):
    n = corridor(3)
    r = client.post("/api/network/greenwave", json=_body(n))
    d = r.json()
    assert r.status_code == 200
    assert d["offsets_s"] == {"J1": 0, "J2": 36, "J3": 72} and d["cycle_s"] == 90
    assert d["network"]["green_wave"]["enabled"] is True
    assert [j["offset_s"] for j in d["network"]["junctions"]] == [0, 36, 72]


def test_greenwave_bad_route_is_422(client):
    n = corridor(3)
    n.green_wave.route = ["J1"]
    assert client.post("/api/network/greenwave", json=_body(n)).status_code == 422


def test_guards(client):
    n = corridor(2)
    body = _body(n)
    body["network"]["junctions"][0]["scenario"]["objects"] = [
        {"id": f"o{i}", "type": "speed_breaker", "road": "N"} for i in range(41)
    ]
    r = client.post("/api/network/evaluate", json=body)
    assert r.status_code == 422 and "at most 40 built objects" in r.json()["detail"]
    many = _body(grid_2x2())
    many["network"]["junctions"] += [
        json.loads(json.dumps(many["network"]["junctions"][0])) | {"id": f"J{i}"} for i in range(5, 18)
    ]
    assert client.post("/api/network/evaluate", json=many).status_code == 422
    assert client.post("/api/network/evaluate", json=_body(n, engine="sumo")).status_code in (200, 400)


def test_single_junction_apis_unchanged(client):
    sc = single().junctions[0].scenario
    r = client.post("/api/evaluate", json={"scenario": sc.model_dump(mode="json")})
    assert r.status_code == 200 and r.json()["engine"] == "analytic"
    assert set(r.json()) >= {"movements", "approaches", "avg_delay_s", "signal_timing"}


def test_nearby_endpoint(client, monkeypatch):
    raw = json.loads((FIXTURES / "grid_2x2.json").read_text())
    seen = {}

    async def fake(lat, lon, radius_m=120, **kw):
        seen["radius"] = radius_m
        return raw

    monkeypatch.setattr(osm, "fetch_osm", fake)
    r = client.get("/api/network/nearby", params={"lat": LAT0, "lon": LON0})
    d = r.json()
    assert r.status_code == 200
    assert len(d["junctions"]) == 4 and len(d["links"]) == 4
    first = d["links"][0]
    assert first["a"] == {"index": 0, "arm": "E"} and first["b"] == {"index": 1, "arm": "W"}
    assert first["length_m"] == pytest.approx(250, abs=2) and first["a_length_m"] == pytest.approx(125, abs=1)
    assert first["meeting_point"]["lon"] > LON0
    seen.clear()
    client.get("/api/network/nearby", params={"lat": LAT0, "lon": LON0})
    assert not seen  # cached
    r1 = client.get("/api/network/nearby", params={"lat": LAT0, "lon": LON0, "max": 1})
    assert len(r1.json()["junctions"]) == 2


def test_nearby_no_junction_404_and_unavailable_503(client, monkeypatch):
    async def empty(lat, lon, radius_m=120, **kw):
        return {"elements": []}

    monkeypatch.setattr(osm, "fetch_osm", empty)
    r = client.get("/api/network/nearby", params={"lat": 1, "lon": 2})
    assert r.status_code == 404 and r.json()["code"] == "no_junction"

    async def down(lat, lon, radius_m=120, **kw):
        raise osm.MapServerUnavailable("down")

    monkeypatch.setattr(osm, "fetch_osm", down)
    assert client.get("/api/network/nearby", params={"lat": 1, "lon": 2}).status_code == 503


# ------------------------------------------------------------------ OSM nearby (synthetic 2x2 grid, 250 m spacing)
def test_osm_nearby_grid():
    raw = json.loads((FIXTURES / "grid_2x2.json").read_text())
    res = osm.nearby_junctions(raw, LAT0, LON0)
    names = [s.junction_name for s in res.junctions]
    assert names[0] == "Alpha Street × First Avenue" and len(names) == 4
    pairs = {(lk.a_index, lk.a_arm, lk.b_index, lk.b_arm) for lk in res.links}
    assert pairs == {(0, "E", 1, "W"), (0, "N", 2, "S"), (1, "N", 3, "S"), (2, "E", 3, "W")}
    for lk in res.links:
        assert lk.length_m == pytest.approx(250, abs=2)
        assert lk.a_length_m + lk.b_length_m == pytest.approx(lk.length_m, abs=0.2)
    arm = {a.id: a for a in res.junctions[0].approaches}["E"]
    assert arm.length_m == pytest.approx(125, abs=1)


def test_osm_nearby_radius_and_limit():
    raw = json.loads((FIXTURES / "grid_2x2.json").read_text())
    short = osm.nearby_junctions(raw, LAT0, LON0, radius_m=200)
    assert len(short.junctions) == 1 and short.links == []  # neighbours are 250 m away
    one = osm.nearby_junctions(raw, LAT0, LON0, limit=1)
    assert len(one.junctions) == 2 and len(one.links) == 1
    with pytest.raises(LookupError):
        osm.nearby_junctions({"elements": []}, LAT0, LON0)


# ------------------------------------------------------------------ CLI
def test_cli_network_file(tmp_path, capsys):
    p = tmp_path / "net.json"
    p.write_text(grid_2x2().model_dump_json())
    assert cli.main(["evaluate", str(p)]) == 0
    out = capsys.readouterr().out
    assert "Network: Grid" in out and "Links:" in out and "J4" in out
    assert cli.main(["evaluate", str(p), "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["engine"] == "analytic"
    assert cli.main(["compare", str(p), str(p)]) == 0
    assert "avg delay" in capsys.readouterr().out


def test_cli_single_scenario_still_works_and_mixed_compare_rejected(tmp_path, capsys):
    s = tmp_path / "s.json"
    s.write_text(single().junctions[0].scenario.model_dump_json())
    n = tmp_path / "n.json"
    n.write_text(corridor(2).model_dump_json())
    assert cli.main(["evaluate", str(s)]) == 0
    assert "Scenario:" in capsys.readouterr().out
    assert cli.main(["compare", str(s), str(n)]) == 2
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps({"junctions": [{"id": "J1"}]}))
    assert cli.main(["evaluate", str(bad)]) == 2
