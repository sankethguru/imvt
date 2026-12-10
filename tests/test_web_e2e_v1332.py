# ruff: noqa: E501
"""v0.13.2 end to end (skipped without Playwright/Chromium): roads up to 2,000 m, and no flicker between detailed vehicles and plain blocks."""

from __future__ import annotations

import json
import socket
import threading
import time

import pytest

pytest.importorskip("playwright")
uvicorn = pytest.importorskip("uvicorn")
from playwright.sync_api import sync_playwright  # noqa: E402

from imvt.api import create_app  # noqa: E402

SC = "window.__imvt.state.scenarios.baseline"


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
    pg = browser.new_page(viewport={"width": 1280, "height": 900})
    pg.errors = []
    pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    pg.route("**/tile.openstreetmap.org/**", lambda r: r.abort())
    pg.route("**/*arcgisonline*/**", lambda r: r.abort())
    pg.goto(base_url + "/?nodemo=1")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    pg.wait_for_selector("#map .imvt-sim-canvas", state="attached", timeout=15000)
    pg.wait_for_function(
        "window.__imvt && window.__imvt.ws.cores.baseline && window.__imvt.ws.cores.baseline.stats().inNetwork > 0", timeout=15000
    )
    yield pg
    pg.close()


def select_road(pg, road):
    pg.evaluate(f"window.__imvt.ws.editors.baseline.select({json.dumps(road)})")
    pg.wait_for_selector(".ime-card:not([hidden])")


def type_length(pg, text):
    box = pg.locator(".ime-card .ime-length")
    box.fill(text)
    box.dispatch_event("change")


def length_of(pg, road):
    return pg.evaluate(f"{SC}.approaches.find(a => a.id === {json.dumps(road)}).length_m")


def test_typed_length_1500_sticks_and_2500_clamps_to_2000(page):
    select_road(page, "N")
    type_length(page, "1500")
    assert length_of(page, "N") == 1500
    assert page.locator(".ime-card .ime-length").input_value() == "1500"
    type_length(page, "2500")
    assert length_of(page, "N") == 2000
    assert page.locator(".ime-card .ime-length").input_value() == "2000"
    # the advanced table accepts it too
    page.evaluate("document.getElementById('advanced').open = true")
    page.wait_for_selector("#editor table")
    field = page.locator("#editor input[aria-label*='Drawn arm length in metres, approach N']")
    assert field.get_attribute("max") == "2000"
    assert page.errors == []


def test_long_roads_draw_at_any_zoom_and_have_traffic_near_the_junction(page):
    for road in ("N", "E", "S", "W"):
        select_road(page, road)
        type_length(page, "1500")
    page.wait_for_function(f"{SC}.approaches.every(a => a.length_m === 1500)")
    page.wait_for_function("window.__imvt.ws.cores.baseline.geometry.arms.every(a => a.length > 1400)", timeout=8000)
    page.wait_for_timeout(600)
    # the rebuilt sim is warmed up for the drive time of a 1.5 km road, so traffic is already close to the junction
    near = page.evaluate("window.__imvt.ws.cores.baseline.sim.vehicles.filter(v => Math.hypot(v.x, v.y) < 150).length")
    assert near >= 5, f"{near} vehicles near the junction after the rebuild"
    # drawing the static layer (long dashed markings) stays cheap at every zoom
    worst = page.evaluate(
        """() => { const ws = window.__imvt.ws, l = ws.layers.baseline, map = ws.maps.baseline; let worst = 0;
          for (const z of [19, 16, 14, 12]) { map.setZoom(z, { animate: false });
            for (let i = 0; i < 6; i++) { const t0 = performance.now(); l.setAsphaltOpacity(0.5 + (i % 2) * 0.1); worst = Math.max(worst, performance.now() - t0); } }
          return worst; }"""
    )
    assert worst < 400, f"a redraw took {worst:.0f} ms"
    # Zoom to junction still centres on the junction at the close zoom
    page.click("#zoomj-btn") if page.locator("#zoomj-btn").is_visible() else page.click("#zoomj-map-btn")
    page.wait_for_timeout(300)
    assert page.evaluate("window.__imvt.ws.maps.baseline.getZoom()") >= 17
    assert page.errors == []


LOD_SAMPLER = """async (secs) => {
  const DR = await import('/static/js/draw-roads.js');
  DR.lodTrace.reset();
  const modes = []; let prev = { calls: 0, blocks: 0 }; const t0 = performance.now();
  await new Promise((res) => { const f = () => { const T = DR.lodTrace, dc = T.calls - prev.calls, db = T.blocks - prev.blocks;
      if (dc) modes.push(db / dc > 0.5 ? 1 : 0); prev = { calls: T.calls, blocks: T.blocks };
      if (performance.now() - t0 < secs * 1000) requestAnimationFrame(f); else res(); }; requestAnimationFrame(f); });
  let switches = 0; for (let i = 1; i < modes.length; i++) if (modes[i] !== modes[i - 1]) switches++;
  return { frames: modes.length, blocks: modes.reduce((a, b) => a + b, 0), switches };
}"""


def test_vehicles_do_not_flicker_between_detail_and_blocks_on_a_slow_machine(page):
    """The old rule measured the cost of the mode it was in: blocks are cheap, so it went back to detail, got slow, and flipped again
    (about 0.8 switches a second under a 20x CPU slow-down). The governor keeps one mode while nothing changes."""
    cdp = page.context.new_cdp_session(page)
    cdp.send("Emulation.setCPUThrottlingRate", {"rate": 20})
    page.evaluate("(() => { const c = window.__imvt.ws.cores.baseline; c.setDemand(3); c.setSpeed(5); c.play(); })()")
    page.wait_for_timeout(8000)
    r = page.evaluate(LOD_SAMPLER, 12)
    cdp.send("Emulation.setCPUThrottlingRate", {"rate": 1})
    assert r["frames"] > 20, r
    assert r["switches"] <= 2, f"vehicle drawing switched mode {r['switches']} times in 12 s: {r}"
    assert page.errors == []
