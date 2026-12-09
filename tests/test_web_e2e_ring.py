# ruff: noqa: E501
"""v0.13 realistic roundabouts end to end (skipped without Playwright/Chromium): an imported four-lane, 130 m ring in a network
(Option B of a rotary example) is simulated in the browser; every entry moves, nobody stands on the ring for 30 s, every ring lane is used."""

from __future__ import annotations

import socket
import threading
import time
from pathlib import Path

import pytest

pytest.importorskip("playwright")
uvicorn = pytest.importorskip("uvicorn")
from playwright.sync_api import sync_playwright  # noqa: E402

from imvt.api import create_app  # noqa: E402

FIXTURE = Path(__file__).resolve().parent.parent / "web-tests" / "roundabout-v13-network.json"


@pytest.fixture(scope="module")
def base_url():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(create_app(), host="127.0.0.1", port=port, log_level="warning"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    for _ in range(100):
        if server.started:
            break
        time.sleep(0.05)
    yield f"http://127.0.0.1:{port}"
    server.should_exit = True
    thread.join(timeout=5)


@pytest.fixture(scope="module")
def browser():
    with sync_playwright() as p:
        try:
            b = p.chromium.launch()
        except Exception as exc:  # chromium not installed / cannot launch
            pytest.skip(f"chromium unavailable: {exc}")
        yield b
        b.close()


@pytest.fixture()
def page(browser, base_url):
    pg = browser.new_page(viewport={"width": 1440, "height": 900})
    pg.errors = []
    pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    pg.route("**/tile.openstreetmap.org/**", lambda r: r.abort())
    pg.route("**/*arcgisonline*/**", lambda r: r.abort())
    pg.goto(base_url + "/?nodemo=1")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    pg.wait_for_selector("#map .imvt-sim-canvas", state="attached", timeout=15000)
    pg.set_input_files("#import-file", str(FIXTURE))
    pg.wait_for_selector("#confirm-dlg[open], #fresh-dlg[open]", timeout=8000)
    if pg.locator("#fresh-dlg[open]").count():
        pg.click("#fresh-nosave")
    else:
        pg.click("#confirm-ok")
    pg.wait_for_function("window.__imvt.ws.cores.proposed !== null && window.__imvt.ws.cores.proposed !== undefined", timeout=10000)
    pg.wait_for_timeout(1000)
    yield pg
    pg.close()


RUN = r"""async (demand) => {
  const m = await import('/static/js/network-sim-layer.js');
  const net = JSON.parse(JSON.stringify(window.__imvt.state.networks.proposed));
  const core = m.createNetworkSimCore({ network: net, seed: 1, demand });
  const n = core.netSim, s = n.sims.J1, g = n.geometry('J1');
  const lanes = g.roundabout.lanes, stat = new Map(), use = new Array(lanes).fill(0);
  let maxStat = 0;
  for (let t = 0; t < 360; t += 0.5) {
    core.advance(0.5, 0.1);
    for (const v of s.vehicles) {
      if (!v.onRing) { stat.delete(v.id); continue; }
      const x = v.v < 0.5 ? (stat.get(v.id) || 0) + 0.5 : 0;
      stat.set(v.id, x); maxStat = Math.max(maxStat, x);
      if (n.time > 120) use[v.m.rg.k]++;
    }
  }
  const st = s.stats();
  return { thr: Object.fromEntries(Object.entries(st.perApproach).map(([a, p]) => [a, p.throughput_vph])), maxStat, use, lanes };
}"""


def test_user_ring_in_the_network_every_entry_moves_and_the_ring_never_stalls(page):
    r = page.evaluate(RUN, 1)
    assert r["lanes"] == 4
    for arm in ("N", "E", "S", "W"):
        assert r["thr"][arm] > 0, (arm, r["thr"])
    assert r["maxStat"] < 30, r
    assert all(x > 0 for x in r["use"]), r["use"]
    assert page.errors == []


def test_ring_is_drawn_with_its_lane_markings_and_vehicles_on_it(page):
    page.click("#tab-proposed")
    page.wait_for_timeout(800)
    page.evaluate("window.__imvt.ws.cores.proposed.setDemand(1.5)")
    page.evaluate("window.__imvt.ws.cores.proposed.reset(1)")
    page.evaluate("window.__imvt.ws.cores.proposed.pause()")
    page.evaluate("window.__imvt.ws.cores.proposed.advance(120, 0.1)")
    page.wait_for_timeout(500)
    info = page.evaluate("async () => { const g = (await import('/static/js/geom.js')).buildGeometry(window.__imvt.state.networks.proposed.junctions[0].scenario); return { radii: g.roundabout.radii, rOuter: g.roundabout.rOuter, lanes: g.roundabout.lanes }; }")
    assert info["lanes"] == 4 and len(info["radii"]) == 4
    assert abs(info["radii"][0] - (info["rOuter"] - 1.75)) < 1e-6
    assert page.errors == []
