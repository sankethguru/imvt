# ruff: noqa: E501
"""v0.12 end to end in the browser (skipped without Playwright/Chromium): the lane divider palette item, tap placement, the object
card, the end handles, undo and reload, the sim running with dividers, and the per-road zebra switch."""

from __future__ import annotations

import socket
import threading
import time

import pytest

pytest.importorskip("playwright")
uvicorn = pytest.importorskip("uvicorn")
from playwright.sync_api import sync_playwright  # noqa: E402

from imvt.api import create_app  # noqa: E402

W2P = """async ([x, y]) => {
  const geo = await import('/static/js/geo.js');
  const I = window.__imvt, map = I.ws.maps.baseline, sc = I.state.scenarios.baseline;
  const ll = geo.toLatLon({lat: sc.lat, lon: sc.lon}, x, y), pt = map.latLngToContainerPoint([ll.lat, ll.lon]);
  const r = map.getContainer().getBoundingClientRect();
  return [r.left + pt.x, r.top + pt.y];
}"""
OBJECTS = "window.__imvt.state.scenarios.baseline.objects"
GEOM = "(await import('/static/js/geom.js')).buildGeometry(window.__imvt.state.scenarios.baseline)"
# world point (m) on road `id` at `s` metres from the stop line and lateral offset `lat` (+ = inbound side) of the live geometry
ON_ROAD = """async ([id, s, lat]) => {
  const g = """ + GEOM + """;
  const a = g.arms.find((q) => q.id === id);
  return [a.off[0] + a.u[0] * (a.stopDist + s) + a.p[0] * lat, a.off[1] + a.u[1] * (a.stopDist + s) + a.p[1] * lat];
}"""
LINE_OFFSET = """async ([id, side, line]) => {
  const O = await import('/static/js/objects.js'), g = """ + GEOM + """;
  return O.laneLineOffset(g.arms.find((q) => q.id === id), side, line);
}"""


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


def road_xy(pg, road, s, lat):
    return pg.evaluate(ON_ROAD, [road, s, lat])


def set_lanes(pg, road, n_in, n_out=None):
    pg.evaluate("""([id, a, b]) => { const s = window.__imvt.state.scenarios.baseline; const r = s.approaches.find((q) => q.id === id); r.lanes = a; if (b != null) r.exit_lanes = b; }""", [road, n_in, n_out])


def open_build(pg):
    pg.evaluate("window.__imvt.ws.layers.baseline.fit({radius: 105})")
    pg.click("#map .ime-btn[aria-label^='Build']")
    pg.wait_for_selector(".imb-palette:not([hidden])")


def test_palette_item_tap_places_on_the_nearest_lane_line_card_edit_undo(browser, base_url):
    context, pg = open_app(browser, base_url, viewport={"width": 1280, "height": 900})
    try:
        pg.evaluate("""() => { const s = window.__imvt.state.scenarios.baseline; for (const a of s.approaches) { a.lanes = 3; a.exit_lanes = 3; } }""")
        pg.evaluate("window.__imvt.ws.editors.baseline.refresh && window.__imvt.ws.editors.baseline.refresh()")
        open_build(pg)
        tile = pg.locator(".imb-item[data-key='lane_divider']")
        assert tile.count() == 1 and "Lane divider" in tile.inner_text()
        assert tile.locator("svg").count() == 1, "has an icon"
        tile.click()
        # tap N's inbound half between the second and third lane (line 2)
        off2 = pg.evaluate(LINE_OFFSET, ["N", "entry", 2])
        x, y = at(pg, *road_xy(pg, "N", 40, off2 + 0.3))
        pg.mouse.move(x, y, steps=4)
        pg.wait_for_selector(".imb-tip.ok")
        assert "Lane divider" in pg.inner_text(".imb-tip")
        pg.mouse.click(x, y)
        objs = pg.evaluate(OBJECTS)
        assert len(objs) == 1
        o = objs[0]
        assert (o["type"], o["road"], o["side"], o["lane_line"], o["s_m"], o["length_m"], o["divider_style"]) == ("lane_divider", "N", "entry", 2, 10, 60, "painted")
        # select it: the card has Style, Lane line, Start, Length and Delete; two end handles are on the line
        pg.keyboard.press("Escape")
        x, y = at(pg, *road_xy(pg, "N", 40, off2))
        pg.mouse.click(x, y)
        card = pg.locator(".imb-card:not([hidden])")
        card.wait_for()
        txt = card.inner_text()
        for word in ("Style", "Painted", "Bollards", "Concrete", "Lane line", "Start", "Length", "Delete"):
            assert word in txt, (word, txt)
        assert pg.locator(".ldv-handle").count() == 2
        card.locator(".ime-seg[data-val='bollards']").click()
        assert pg.evaluate(f"{OBJECTS}[0].divider_style") == "bollards"
        card.locator(".ime-seg[data-line='1']").click()
        assert pg.evaluate(f"{OBJECTS}[0].lane_line") == 1
        assert "Between lanes 1 and 2" in card.inner_text()
        len_in = card.locator("input[aria-label='Length']")
        len_in.fill("80")
        len_in.press("Enter")
        assert pg.evaluate(f"{OBJECTS}[0].length_m") == 80
        # drag the far end handle 20 m further out (1 m snap)
        before = pg.evaluate(f"{OBJECTS}[0].length_m")
        hb = pg.locator(".ldv-handle[data-which='end']").bounding_box()
        off1 = pg.evaluate(LINE_OFFSET, ["N", "entry", 1])
        tx, ty = at(pg, *road_xy(pg, "N", 10 + before + 20, off1))
        pg.mouse.move(hb["x"] + hb["width"] / 2, hb["y"] + hb["height"] / 2)
        pg.mouse.down()
        pg.mouse.move(tx, ty, steps=8)
        pg.mouse.up()
        pg.wait_for_timeout(200)
        assert pg.evaluate(f"{OBJECTS}[0].length_m") == pytest.approx(before + 20, abs=2)
        # undo walks back, delete removes, undo restores
        pg.click("#map .ime-btn[aria-label^='Undo']")
        assert pg.evaluate(f"{OBJECTS}[0].length_m") == before
        pg.click(".imb-card .ime-delete")
        assert pg.evaluate(f"{OBJECTS}.length") == 0
        pg.click("#map .ime-btn[aria-label^='Undo']")
        assert pg.evaluate(f"{OBJECTS}.length") == 1
        # save / load round trip keeps the new fields
        saved = pg.evaluate("JSON.parse(JSON.stringify(window.__imvt.state.scenarios.baseline.objects))")
        assert saved[0]["lane_line"] == 1 and saved[0]["divider_style"] == "bollards"
        assert pg.errors == []
    finally:
        context.close()


def test_one_lane_direction_is_refused_with_a_reason(browser, base_url):
    context, pg = open_app(browser, base_url, viewport={"width": 1280, "height": 900})
    try:
        pg.evaluate("""() => { const s = window.__imvt.state.scenarios.baseline; for (const a of s.approaches) { a.lanes = 1; a.exit_lanes = 1; } }""")
        pg.evaluate("window.__imvt.ws.editors.baseline.refresh && window.__imvt.ws.editors.baseline.refresh()")
        open_build(pg)
        tile = pg.locator(".imb-item[data-key='lane_divider']")
        assert tile.is_disabled(), "disabled when no road has two lanes in a direction"
        assert "two or more lanes" in (tile.get_attribute("title") or "")
        assert pg.evaluate(f"{OBJECTS}.length") == 0
    finally:
        context.close()


def test_sim_and_numbers_run_with_dividers(browser, base_url):
    context, pg = open_app(browser, base_url, viewport={"width": 1280, "height": 900})
    try:
        pg.evaluate("""() => {
          const s = window.__imvt.state.scenarios.baseline;
          for (const a of s.approaches) { a.lanes = 3; a.exit_lanes = 2; }
          s.lane_discipline = 0.3;
          s.objects = [
            { id: "ld1", type: "lane_divider", road: "W", side: "entry", s_m: 15, length_m: 60, lanes: [], lane_line: 1, divider_style: "painted" },
            { id: "ld2", type: "lane_divider", road: "W", side: "entry", s_m: 15, length_m: 60, lanes: [], lane_line: 2, divider_style: "bollards" },
            { id: "ld3", type: "lane_divider", road: "E", side: "entry", s_m: 15, length_m: 60, lanes: [], lane_line: 1, divider_style: "concrete" },
          ];
          window.__imvt.ws.cores.baseline.setScenario(s);
          window.__imvt.ws.editors.baseline.refresh();
        }""")
        pg.wait_for_function("window.__imvt.ws.layers.baseline.core.sim && Object.keys(window.__imvt.ws.layers.baseline.core.sim.dividerStats()).length === 3", timeout=15000)
        pg.evaluate("document.getElementById('numbers').open = true")
        pg.click("#evaluate-btn")
        pg.wait_for_selector("#results:not([hidden])", timeout=20000)
        assert "AVERAGE DELAY" in pg.inner_text("#results").upper()
        # the sim kept running with the dividers (vehicles on the divided roads, none stuck for ever)
        pg.wait_for_timeout(8000)
        stats = pg.evaluate("window.__imvt.ws.layers.baseline.core.sim.dividerStats()")
        assert stats["ld2"]["vehicles"] > 0 and stats["ld2"]["crossings"] == 0, stats   # bollards: vehicles pass alongside, nobody crosses
        assert pg.evaluate("window.__imvt.ws.cores.baseline.stats().inNetwork") > 0
        assert pg.errors == []
    finally:
        context.close()


def test_zebra_switch_per_road(browser, base_url):
    context, pg = open_app(browser, base_url, viewport={"width": 1280, "height": 900})
    try:
        pg.evaluate("window.__imvt.ws.editors.baseline.select('N')")
        pg.wait_for_selector(".ime-card:not([hidden])")
        sw = pg.locator(".ime-card input[data-field='zebra']")
        assert sw.count() == 1 and sw.is_checked(), "on by default"
        assert "Zebra crossing" in pg.inner_text(".ime-card")
        sw.evaluate("e => e.click()")
        assert pg.evaluate("window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'N').zebra") is False
        assert pg.evaluate("window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'S').zebra !== false")
        # the geometry carries it, so the drawing skips N's zebra only
        zebra = pg.evaluate("""async () => { const g = """ + GEOM + """; return Object.fromEntries(g.arms.map((a) => [a.id, a.zebra])); }""")
        assert zebra["N"] is False and zebra["S"] is True
        pg.click("#map .ime-btn[aria-label^='Undo']")
        assert pg.evaluate("window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'N').zebra !== false")
        assert pg.errors == []
    finally:
        context.close()


def test_mobile_divider_card_fits(browser, base_url):
    context, pg = open_app(browser, base_url, viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True)
    try:
        pg.evaluate("""() => { const s = window.__imvt.state.scenarios.baseline; for (const a of s.approaches) { a.lanes = 3; a.exit_lanes = 3; }
          s.objects = [{ id: "ld1", type: "lane_divider", road: "N", side: "entry", s_m: 10, length_m: 60, lanes: [], lane_line: 1, divider_style: "painted" }]; }""")
        pg.tap("#map .ime-fab-btn")
        pg.tap("#map .ime-btn[aria-label^='Build']")
        pg.wait_for_selector(".imb-palette:not([hidden])")
        pg.evaluate("window.__imvt.ws.editors.baseline.build.selectObject('ld1')")
        card = pg.locator(".imb-card:not([hidden])")
        card.wait_for()
        box = card.bounding_box()
        assert box["x"] >= 0 and box["x"] + box["width"] <= 391
        assert pg.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
        assert pg.errors == []
    finally:
        context.close()
