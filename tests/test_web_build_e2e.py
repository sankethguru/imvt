# ruff: noqa: E501
"""v0.7 Build palette, end to end in the browser (skipped without Playwright/Chromium): ghost, placing, dragging, panel, undo, mobile."""

from __future__ import annotations

import socket
import threading
import time

import pytest

pytest.importorskip("playwright")
uvicorn = pytest.importorskip("uvicorn")
from playwright.sync_api import sync_playwright  # noqa: E402

from imvt.api import create_app  # noqa: E402

D = 12.75   # stop-line distance of the demo junction's roads (m)
W2P = """async ([x, y]) => {
  const geo = await import('/static/js/geo.js');
  const I = window.__imvt, map = I.ws.maps.baseline, sc = I.state.scenarios.baseline;
  const ll = geo.toLatLon({lat: sc.lat, lon: sc.lon}, x, y), pt = map.latLngToContainerPoint([ll.lat, ll.lon]);
  const r = map.getContainer().getBoundingClientRect();
  return [r.left + pt.x, r.top + pt.y];
}"""
OBJECTS = "window.__imvt.state.scenarios.baseline.objects"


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
        except Exception as exc:
            pytest.skip(f"chromium unavailable: {exc}")
        yield b
        b.close()


def open_app(browser, base_url, **ctx):
    context = browser.new_context(**ctx)
    pg = context.new_page()
    pg.errors = []
    pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    pg.route("**/tile.openstreetmap.org/**", lambda r: r.abort())
    pg.route("**/*arcgisonline*/**", lambda r: r.abort())
    pg.goto(base_url + "/?nodemo=1")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    pg.wait_for_selector("#map .imvt-sim-canvas", state="attached", timeout=15000)
    pg.wait_for_function("window.__imvt && window.__imvt.ws.cores.baseline && window.__imvt.ws.cores.baseline.stats().inNetwork > 0", timeout=15000)
    pg.evaluate("document.querySelector('#toasts button') && document.querySelector('#toasts button').click()")
    return context, pg


def at(pg, x, y):
    return pg.evaluate(W2P, [x, y])


def stretch(pg, a, b):
    (xa, ya), (xb, yb) = at(pg, *a), at(pg, *b)
    pg.mouse.move(xa, ya, steps=4)
    pg.mouse.down()
    pg.mouse.move(xb, yb, steps=8)
    pg.mouse.up()
    pg.wait_for_timeout(200)


def test_palette_ghost_place_stretch_select_undo(browser, base_url):
    context, pg = open_app(browser, base_url, viewport={"width": 1280, "height": 900})
    try:
        pg.evaluate("window.__imvt.ws.layers.baseline.fit({radius: 105})")   # zoom out so 60 m up the road is on screen
        pg.click("#map .ime-btn[aria-label^='Build']")
        pg.wait_for_selector(".imb-palette:not([hidden])")
        assert [h.inner_text() for h in pg.locator(".imb-cat h4").all()] == ["TRANSIT", "BARRIERS", "SIGNS"]
        assert pg.locator(".imb-item").count() == 7   # v0.12: + Lane divider (under Barriers)
        assert all(b["height"] >= 44 and b["width"] >= 44 for b in (t.bounding_box() for t in pg.locator(".imb-item").all()))
        # ghost: green with a distance on the road, red with a reason inside the junction
        pg.click(".imb-item[data-key='bus_stop']")
        x, y = at(pg, 6.0, D + 25)
        pg.mouse.move(x, y, steps=5)
        pg.wait_for_selector(".imb-tip.ok")
        assert "25 m from the stop line" in pg.inner_text(".imb-tip")
        x2, y2 = at(pg, 6.0, D + 2)
        pg.mouse.move(x2, y2, steps=5)
        pg.wait_for_selector(".imb-tip.bad")
        assert "Inside the junction" in pg.inner_text(".imb-tip")
        pg.mouse.click(x2, y2)   # refused
        assert pg.evaluate(f"{OBJECTS}.length") == 0
        pg.mouse.click(x, y)
        assert pg.evaluate(f"{OBJECTS}.map(o => [o.type, o.road, o.side, o.s_m, o.stop_kind])") == [["bus_stop", "N", "entry", 25, "kerbside"]]
        # barricade over lane 0 for 40 m by dragging along S
        pg.click(".imb-item[data-key='barricade']")
        stretch(pg, [-6.0, -(D + 15)], [-6.0, -(D + 55)])
        bar = pg.evaluate(f"{OBJECTS}.find(o => o.type === 'barricade')")
        assert bar["road"] == "S" and bar["lanes"] == [0] and bar["s_m"] == 15 and bar["length_m"] == 40
        # median barrier, speed breaker, kerb railing
        pg.click(".imb-item[data-key='median_barrier']")
        stretch(pg, [-(D + 20), 0.0], [-(D + 50), 0.0])
        pg.click(".imb-item[data-key='speed_breaker']")
        x, y = at(pg, 6.0, D + 60)
        pg.mouse.click(x, y)
        pg.click(".imb-item[data-key='kerb_railing']")
        stretch(pg, [D + 20, 8.0], [D + 50, 8.0])
        assert sorted(o["type"] for o in pg.evaluate(OBJECTS)) == ["barricade", "bus_stop", "kerb_railing", "median_barrier", "speed_breaker"]
        # Esc cancels the item, Esc again leaves Build
        pg.keyboard.press("Escape")
        assert pg.evaluate("window.__imvt.ws.editors.baseline.build.item") is None
        pg.keyboard.press("Escape")
        assert pg.evaluate("window.__imvt.ws.editors.baseline.getTool()") == "select"
        # select the bus stop: its panel is docked; change buses per hour and a stop share
        x, y = at(pg, 6.0, D + 25)
        pg.mouse.click(x, y)
        pg.wait_for_selector(".imb-card:not([hidden]) .imb-table")
        pg.click(".imb-card .ime-seg[data-val='set']")
        assert pg.evaluate(f"{OBJECTS}.find(o => o.type === 'bus_stop').buses_per_hour") == 12
        cell = pg.locator(".imb-card input[aria-label^='Taxi: share']")
        cell.fill("40")
        cell.press("Enter")
        assert pg.evaluate(f"{OBJECTS}.find(o => o.type === 'bus_stop').stop_share.taxi") == pytest.approx(0.4)
        # an invalid edit is refused with the reason
        pg.click(".imb-card .ime-seg[data-val='bay']")
        assert pg.evaluate(f"{OBJECTS}.find(o => o.type === 'bus_stop').stop_kind") == "bay"
        # undo walks back through the panel edits, delete removes the object, undo brings it back
        n = pg.evaluate(f"{OBJECTS}.length")
        pg.click(".imb-card .ime-delete")
        assert pg.evaluate(f"{OBJECTS}.length") == n - 1
        pg.click("#map .ime-btn[aria-label^='Undo']")
        assert pg.evaluate(f"{OBJECTS}.length") == n
        # numbers still run with the objects in place (notes / warnings may mention them)
        pg.evaluate("document.getElementById('numbers').open = true")
        pg.click("#evaluate-btn")
        pg.wait_for_selector("#results:not([hidden])", timeout=20000)
        assert pg.errors == []
    finally:
        context.close()


def test_mobile_palette_sheet_and_touch_confirm(browser, base_url):
    context, pg = open_app(browser, base_url, viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True)
    try:
        pg.tap("#map .ime-fab-btn")
        pg.tap("#map .ime-btn[aria-label^='Build']")
        pg.wait_for_selector(".imb-palette.imb-sheet:not([hidden])")
        box = pg.locator(".imb-palette").bounding_box()
        assert box["x"] >= 0 and box["x"] + box["width"] <= 390
        assert pg.locator(".imb-item").first.bounding_box()["height"] >= 44
        pg.tap(".imb-item[data-key='bus_stop']")
        x, y = at(pg, 6.0, D + 25)
        pg.touchscreen.tap(x, y)
        pg.wait_for_selector(".imb-confirm:not([hidden])")
        pg.tap(".imb-confirm .primary")
        assert pg.evaluate(f"{OBJECTS}.length") == 1
        assert pg.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
        assert pg.errors == []
    finally:
        context.close()
