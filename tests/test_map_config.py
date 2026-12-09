"""Map-source configuration (/api/config), Vercel analytics injection and attribution wiring."""

import pytest
from fastapi.testclient import TestClient

from imvt.api import create_app

ENV = ["VERCEL", "IMVT_ANALYTICS", "IMVT_TILE_URL", "IMVT_TILE_ATTRIBUTION", "IMVT_IMAGERY", "IMVT_IMAGERY_URL",
       "IMVT_IMAGERY_ATTRIBUTION"]


@pytest.fixture()
def client(monkeypatch):
    for k in ENV:
        monkeypatch.delenv(k, raising=False)
    return TestClient(create_app())


def test_config_defaults_are_null(client):
    cfg = client.get("/api/config").json()
    assert cfg["tile_url"] is None and cfg["imagery_url"] is None and cfg["imagery"] == "on"


def test_env_overrides_reach_config(client, monkeypatch):
    monkeypatch.setenv("IMVT_TILE_URL", "https://tiles.example.org/{z}/{x}/{y}.png")
    monkeypatch.setenv("IMVT_TILE_ATTRIBUTION", "Tiles by Example")
    monkeypatch.setenv("IMVT_IMAGERY_URL", "https://img.example.org/{z}/{y}/{x}")
    monkeypatch.setenv("IMVT_IMAGERY_ATTRIBUTION", "Imagery by Example")
    cfg = client.get("/api/config").json()
    assert cfg["tile_url"] == "https://tiles.example.org/{z}/{x}/{y}.png"
    assert cfg["tile_attribution"] == "Tiles by Example"
    assert cfg["imagery_url"] == "https://img.example.org/{z}/{y}/{x}"
    assert cfg["imagery_attribution"] == "Imagery by Example"
    assert client.get("/api/health").json()["imagery_url"] == "https://img.example.org/{z}/{y}/{x}"


def test_imagery_off(client, monkeypatch):
    monkeypatch.setenv("IMVT_IMAGERY", "off")
    assert client.get("/api/config").json()["imagery"] == "off"
    assert client.get("/api/health").json()["imagery_url"] is None


def test_analytics_absent_by_default(client):
    assert "/_vercel/insights/script.js" not in client.get("/").text


def test_analytics_present_on_vercel(client, monkeypatch):
    monkeypatch.setenv("VERCEL", "1")
    r = client.get("/")
    assert r.status_code == 200
    assert r.text.count("/_vercel/insights/script.js") == 1
    assert r.text.index("insights/script.js") < r.text.index("</head>")
    assert "window.va" in r.text


def test_analytics_opt_out(client, monkeypatch):
    monkeypatch.setenv("VERCEL", "1")
    monkeypatch.setenv("IMVT_ANALYTICS", "off")
    assert "/_vercel/insights/script.js" not in client.get("/").text
