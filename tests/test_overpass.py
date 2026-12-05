"""Overpass fetching: servers, retries, backoff, overall timeout and the on-disk cache."""

from __future__ import annotations

import asyncio
import json
import os
import time

import httpx
import pytest

from imvt import osm

LAT, LON = 10.0, 20.0
OK = {"elements": [{"type": "node", "id": 1, "lat": LAT, "lon": LON}]}
URLS = ["https://a.example/api/interpreter", "https://b.example/api/interpreter"]


class FakeClock:
    """Replaces osm._sleep / osm._monotonic so backoff costs no real time."""

    def __init__(self, monkeypatch):
        self.now = 0.0
        self.sleeps: list[float] = []
        monkeypatch.setattr(osm, "_monotonic", lambda: self.now)
        monkeypatch.setattr(osm, "_sleep", self.sleep)

    async def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


def run_fetch(handler, **kwargs):
    async def go():
        transport = httpx.MockTransport(handler)
        async with httpx.AsyncClient(transport=transport) as client:
            return await osm.fetch_osm(LAT, LON, 120, client=client, urls=kwargs.pop("urls", URLS), **kwargs)

    return asyncio.run(go())


# ------------------------------------------------------------------ servers


def test_default_server_list_is_the_documented_public_instances(monkeypatch):
    monkeypatch.delenv("IMVT_OVERPASS_URL", raising=False)
    assert osm.overpass_urls() == [
        "https://overpass-api.de/api/interpreter",
        "https://overpass.kumi.systems/api/interpreter",
    ]


def test_env_accepts_comma_separated_list(monkeypatch):
    monkeypatch.setenv("IMVT_OVERPASS_URL", " https://one.example/api , https://two.example/api,, ")
    assert osm.overpass_urls() == ["https://one.example/api", "https://two.example/api"]


# ------------------------------------------------------------------ retry, backoff, failover


def test_retries_with_backoff_then_succeeds(monkeypatch):
    clock = FakeClock(monkeypatch)
    codes = iter([429, 503, 200])

    def handler(request):
        code = next(codes)
        return httpx.Response(code, json=OK) if code == 200 else httpx.Response(code, text="busy")

    assert run_fetch(handler, cache=False) == OK
    assert clock.sleeps == [0.5, 1.0]


def test_backoff_sequence_then_failover_to_next_server(monkeypatch):
    clock = FakeClock(monkeypatch)
    hosts = []

    def handler(request):
        hosts.append(request.url.host)
        if request.url.host == "a.example":
            return httpx.Response(504, text="gateway timeout")
        return httpx.Response(200, json=OK)

    assert run_fetch(handler, cache=False) == OK
    assert hosts == ["a.example"] * 4 + ["b.example"]
    assert clock.sleeps == [0.5, 1.0, 2.0]


def test_timeouts_are_retried_and_failover(monkeypatch):
    FakeClock(monkeypatch)
    calls = []

    def handler(request):
        calls.append(request.url.host)
        if request.url.host == "a.example":
            raise httpx.ReadTimeout("slow", request=request)
        return httpx.Response(200, json=OK)

    assert run_fetch(handler, cache=False) == OK
    assert calls.count("a.example") == 4


def test_client_error_is_not_retried(monkeypatch):
    clock = FakeClock(monkeypatch)
    calls = []

    def handler(request):
        calls.append(request.url.host)
        if request.url.host == "a.example":
            return httpx.Response(400, text="bad query")
        return httpx.Response(200, json=OK)

    assert run_fetch(handler, cache=False) == OK
    assert calls == ["a.example", "b.example"]
    assert clock.sleeps == []


def test_runtime_error_remark_counts_as_a_failure(monkeypatch):
    FakeClock(monkeypatch)
    answers = iter([{"elements": [], "remark": "runtime error: Query timed out"}, OK])

    def handler(request):
        return httpx.Response(200, json=next(answers))

    assert run_fetch(handler, cache=False) == OK


def test_all_servers_failing_raises_map_server_unavailable(monkeypatch):
    clock = FakeClock(monkeypatch)
    with pytest.raises(osm.MapServerUnavailable) as exc:
        run_fetch(lambda r: httpx.Response(503, text="down"), cache=False)
    assert "try again" in str(exc.value).lower()
    assert clock.sleeps == [0.5, 1.0, 2.0] * 2


def test_overall_timeout_stops_further_attempts(monkeypatch):
    clock = FakeClock(monkeypatch)
    calls = []

    def handler(request):
        calls.append(1)
        clock.now += 20.0  # every request is slow
        return httpx.Response(503, text="down")

    with pytest.raises(osm.MapServerUnavailable):
        run_fetch(handler, cache=False, overall_timeout_s=45.0)
    assert clock.now <= 45.0 + 20.0
    assert len(calls) <= 3


def test_garbage_body_moves_to_next_server(monkeypatch):
    FakeClock(monkeypatch)

    def handler(request):
        if request.url.host == "a.example":
            return httpx.Response(200, text="<html>not json</html>")
        return httpx.Response(200, json=OK)

    assert run_fetch(handler, cache=False) == OK


# ------------------------------------------------------------------ cache


def test_fetch_uses_cache_dir_and_skips_network_on_hit(monkeypatch, tmp_path):
    FakeClock(monkeypatch)
    monkeypatch.setenv("IMVT_CACHE_DIR", str(tmp_path))
    calls = []

    def handler(request):
        calls.append(1)
        return httpx.Response(200, json=OK)

    assert run_fetch(handler) == OK
    assert run_fetch(handler) == OK
    assert len(calls) == 1
    assert len(list(tmp_path.glob("osm_*.json"))) == 1


def test_cache_key_rounds_lat_lon_and_includes_radius(tmp_path):
    cache = osm.OverpassCache(tmp_path)
    assert cache.path(10.00001, 20.00002, 120) == cache.path(10.0, 20.0, 120)
    assert cache.path(10.0, 20.0, 120) != cache.path(10.0, 20.0, 200)
    assert cache.path(10.0, 20.0, 120) != cache.path(10.001, 20.0, 120)


def test_cache_entry_expires_after_ttl(tmp_path):
    now = [1000.0]
    cache = osm.OverpassCache(tmp_path, ttl_s=7 * 86400, clock=lambda: now[0])
    cache.put(LAT, LON, 120, OK)
    now[0] += 7 * 86400 - 1
    assert cache.get(LAT, LON, 120) == OK
    now[0] += 2
    assert cache.get(LAT, LON, 120) is None
    assert not cache.path(LAT, LON, 120).exists()  # expired entries are removed


def test_cache_default_ttl_is_seven_days_and_cap_200_mb():
    assert osm.CACHE_TTL_S == 7 * 24 * 3600
    assert osm.CACHE_MAX_BYTES == 200 * 1024 * 1024


def test_cache_prunes_least_recently_used_over_the_size_cap(tmp_path):
    payload = {"elements": [], "pad": "x" * 1000}
    cache = osm.OverpassCache(tmp_path, max_bytes=3500)
    for i in range(3):
        cache.put(LAT + i * 0.01, LON, 120, payload)
        os.utime(cache.path(LAT + i * 0.01, LON, 120), (1000 + i, 1000 + i))
    assert cache.get(LAT, LON, 120) == payload  # touching entry 0 makes it the most recently used
    cache.put(LAT + 0.03, LON, 120, payload)  # over the cap: the oldest by mtime (entry 1) goes
    remaining = {p.name for p in tmp_path.glob("osm_*.json")}
    assert cache.path(LAT + 0.01, LON, 120).name not in remaining
    assert cache.path(LAT, LON, 120).name in remaining
    assert cache.path(LAT + 0.03, LON, 120).name in remaining
    assert sum(p.stat().st_size for p in tmp_path.glob("osm_*.json")) <= 3500


def test_corrupt_cache_file_is_ignored(tmp_path):
    cache = osm.OverpassCache(tmp_path)
    cache.path(LAT, LON, 120).write_text("{not json")
    assert cache.get(LAT, LON, 120) is None


def test_cache_dir_env(monkeypatch, tmp_path):
    monkeypatch.setenv("IMVT_CACHE_DIR", str(tmp_path / "x"))
    cache = osm.default_cache()
    assert cache is not None and cache.root == tmp_path / "x"
    monkeypatch.setenv("IMVT_CACHE_DIR", "off")
    assert osm.default_cache() is None
    monkeypatch.delenv("IMVT_CACHE_DIR")
    cache = osm.default_cache()
    assert cache is not None and cache.root.parts[-2:] == (".cache", "imvt")


def test_failed_fetch_is_not_cached(monkeypatch, tmp_path):
    FakeClock(monkeypatch)
    monkeypatch.setenv("IMVT_CACHE_DIR", str(tmp_path))
    with pytest.raises(osm.MapServerUnavailable):
        run_fetch(lambda r: httpx.Response(500, text="x"))
    assert list(tmp_path.glob("osm_*.json")) == []


def test_cache_file_is_plain_json(tmp_path):
    cache = osm.OverpassCache(tmp_path, clock=lambda: time.time())
    cache.put(LAT, LON, 120, OK)
    doc = json.loads(cache.path(LAT, LON, 120).read_text())
    assert doc["data"] == OK and "fetched_at" in doc
