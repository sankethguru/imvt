"""The app must start the way Vercel runs it: no SUMO, a read-only home, only /tmp writable."""

import importlib
import os
import stat
import sys

from fastapi.testclient import TestClient


def test_app_starts_without_sumo_and_with_read_only_home(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    home.chmod(stat.S_IRUSR | stat.S_IXUSR)
    try:
        monkeypatch.setenv("HOME", str(home))
        monkeypatch.setenv("VERCEL", "1")
        monkeypatch.delenv("IMVT_CACHE_DIR", raising=False)
        monkeypatch.setenv("PATH", "/nonexistent")  # no sumo / netconvert on PATH
        monkeypatch.delenv("SUMO_HOME", raising=False)
        for name in [m for m in sys.modules if m == "imvt.api" or m.startswith("imvt.engine.sumo")]:
            del sys.modules[name]
        api = importlib.import_module("imvt.api")
        client = TestClient(api.create_app())
        r = client.get("/api/health")
        assert r.status_code == 200
        assert r.json()["sumo"] is False
        assert client.get("/").status_code == 200
        assert client.get("/static/js/app.js").status_code == 200
    finally:
        home.chmod(stat.S_IRWXU)


def test_vercel_cache_dir_is_tmp(monkeypatch):
    import tempfile

    from imvt import osm

    monkeypatch.setenv("VERCEL", "1")
    monkeypatch.delenv("IMVT_CACHE_DIR", raising=False)
    cache = osm.default_cache()
    assert cache is not None
    assert str(cache.root).startswith(tempfile.gettempdir())
    assert os.access(tempfile.gettempdir(), os.W_OK)
