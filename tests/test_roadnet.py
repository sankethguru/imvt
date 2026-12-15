"""A network compiled from drawn roads (web-tests/roadnet-interchange.network.json, written by roadnet.test.mjs)."""

import json
from pathlib import Path

from fastapi.testclient import TestClient

from imvt import api
from imvt.models import Network

FIXTURE = Path(__file__).parent.parent / "web-tests" / "roadnet-interchange.network.json"


def test_compiled_interchange_validates_and_evaluates():
    doc = json.loads(FIXTURE.read_text())
    net = Network.model_validate(doc)
    assert len(net.junctions) == 7 and len(net.links) == 8
    r = TestClient(api.create_app()).post("/api/network/evaluate", json={"network": doc})
    assert r.status_code == 200, r.text
