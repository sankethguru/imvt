"""The bundled demo network (imvt/web/demo/demo-network.json): it must validate and run through the engine unchanged."""

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from imvt import api
from imvt.models import Network, Scenario

DEMO = Path(api.__file__).parent / "web" / "demo" / "demo-network.json"


@pytest.fixture(scope="module")
def client():
    return TestClient(api.create_app())


@pytest.fixture(scope="module")
def doc():
    return json.loads(DEMO.read_text())


def designs(doc):
    return [doc[k] for k in ("baseline", "proposed") if doc.get(k)]


def test_demo_file_shape(doc):
    # the demo is the maintainer's choice and may change: only check it is a version-2 network file
    assert doc["version"] == 2
    for net in designs(doc):
        assert 1 <= len(net["junctions"]) <= 4
        assert all(j["id"] for j in net["junctions"])


def test_demo_validates_with_the_models(doc):
    for d in designs(doc):
        net = Network.model_validate(d)
        for j in net.junctions:
            Scenario.model_validate(j.scenario.model_dump())


def test_demo_is_served_as_static(client):
    r = client.get("/static/demo/demo-network.json")
    assert r.status_code == 200 and r.json() == json.loads(DEMO.read_text())


def test_demo_runs_through_the_network_endpoints(client, doc):
    for d in designs(doc):
        r = client.post("/api/network/evaluate", json={"network": d})
        assert r.status_code == 200, r.text
        assert set(r.json()["junctions"]) == {j["id"] for j in d["junctions"]}
        r = client.post("/api/network/solve", json={"network": d})
        assert r.status_code == 200, r.text
