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


def test_demo_file_shape(doc):
    assert doc["version"] == 2 and doc["proposed"] is None
    net = doc["baseline"]
    assert [j["id"] for j in net["junctions"]] == ["J1", "J2", "J3", "J4"]
    assert len(net["links"]) == 3
    assert [j["scenario"]["junction_name"] for j in net["junctions"]] == [f"Demo junction {i}" for i in range(1, 5)]


def test_demo_validates_with_the_models(doc):
    net = Network.model_validate(doc["baseline"])
    for j in net.junctions:
        Scenario.model_validate(j.scenario.model_dump())
        assert j.scenario.pcu_factors["taxi"] == 1.0
    # J2's north road no longer ends with a point that doubles back
    n_arm = next(a for a in net.junctions[1].scenario.approaches if a.id == "N")
    assert len(n_arm.shape) == 3


def test_demo_is_served_as_static(client):
    r = client.get("/static/demo/demo-network.json")
    assert r.status_code == 200 and r.json() == json.loads(DEMO.read_text())


def test_demo_runs_through_the_network_endpoints(client, doc):
    r = client.post("/api/network/evaluate", json={"network": doc["baseline"]})
    assert r.status_code == 200, r.text
    assert set(r.json()["junctions"]) == {"J1", "J2", "J3", "J4"}
    r = client.post("/api/network/solve", json={"network": doc["baseline"]})
    assert r.status_code == 200, r.text
    assert r.json()["converged"]
