# ruff: noqa: E501
"""v0.17 unified editor: the pen makes junctions, road levels, flyover decks, Levels key (skipped without Playwright/Chromium)."""

from __future__ import annotations

import socket
import threading
import time

import pytest

pytest.importorskip("playwright")
uvicorn = pytest.importorskip("uvicorn")
from playwright.sync_api import sync_playwright  # noqa: E402

from imvt.api import create_app  # noqa: E402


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


def settle(pg):
    """Wait until the page has laid out and painted (two animation frames) and Leaflet is no longer animating: state, not a fixed timeout."""
    pg.wait_for_function("() => !document.querySelector('#map .leaflet-zoom-anim') && !window.__imvt.ws.maps.baseline._animatingZoom")
    pg.evaluate("() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))")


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
    pg.wait_for_function("window.__imvt && window.__imvt.ws.cores.baseline", timeout=15000)
    # New menu -> Blank 4-arm junction (the dialog that offers to save the current work: Save is its default)
    pg.click("#new-btn")
    pg.click("#blank4-btn")
    pg.wait_for_selector("#confirm-dlg[open], #fresh-dlg[open]")
    if pg.locator("#fresh-dlg[open]").count():
        pg.click("#fresh-save")
    else:
        pg.click("#confirm-ok")
    pg.wait_for_function("window.__imvt.ws.cores.baseline.geometry.arms.length === 4", timeout=8000)
    pg.wait_for_selector(".ime-toolbar [data-tip='Draw road']", timeout=8000)
    # the map opens zoomed in on the junction: zoom out so the outer ends of the roads are on screen
    z0 = pg.evaluate("window.__imvt.ws.maps.baseline.getZoom()")
    pg.evaluate("window.__imvt.ws.maps.baseline.setZoom(window.__imvt.ws.maps.baseline.getZoom() - 3, { animate: false })")
    pg.wait_for_function(f"window.__imvt.ws.maps.baseline.getZoom() === {z0 - 3}")
    settle(pg)
    yield pg
    pg.close()


SC = "window.__imvt.state.networks.baseline.junctions[0].scenario"
NET = "window.__imvt.state.networks.baseline"


def px(pg, east_m, north_m):
    """Screen position of a point `east_m` / `north_m` metres from the first junction's centre."""
    return pg.evaluate(
        """([e, n]) => { const I = window.__imvt, map = I.ws.maps.baseline, sc = SC_EXPR;
          const lat = sc.lat + n / 111000, lon = sc.lon + e / (111320 * Math.cos(sc.lat * Math.PI / 180));
          const p = map.latLngToContainerPoint([lat, lon]); const r = map.getContainer().getBoundingClientRect();
          return [r.left + p.x, r.top + p.y]; }""".replace("SC_EXPR", SC),
        [east_m, north_m],
    )


def end_px(pg, arm):
    return pg.evaluate(
        """(arm) => { const I = window.__imvt, map = I.ws.maps.baseline, sc = SC_EXPR;
          const e = I.NE.armEnd(sc, arm); const p = map.latLngToContainerPoint([e.lat, e.lon]); const r = map.getContainer().getBoundingClientRect();
          return [r.left + p.x, r.top + p.y]; }""".replace("SC_EXPR", SC),
        arm,
    )


def n_junctions(pg):
    return pg.evaluate(f"{NET}.junctions.length")


def pen_on(pg):
    pg.click(".ime-toolbar [data-tip='Draw road']")
    pg.wait_for_function("document.querySelector('#map').classList.contains('net-tool-pen')")
    pg.evaluate("document.querySelectorAll('#toasts .toast').forEach((t) => t.remove())")   # toasts sit over the top of the map


def test_pen_bar_shows_levels_only_in_pen_mode(page):
    assert page.locator("#pen-bar").is_hidden()
    pen_on(page)
    assert page.locator("#pen-bar").is_visible()
    assert page.locator("#pen-start-level option").count() == 5
    assert page.locator("#pen-end-level").input_value() == "ground"


def test_pen_crossing_an_arm_makes_a_junction(page):
    assert n_junctions(page) == 1
    pen_on(page)
    x0, y0 = px(page, 115, -75)
    page.mouse.click(x0, y0)            # starts in empty space: an open end
    x1, y1 = px(page, 115, 75)
    page.mouse.move(x1, y1 - 10)
    page.mouse.dblclick(x1, y1)
    page.wait_for_function(f"{NET}.junctions.length === 2", timeout=6000)
    j2 = page.evaluate(f"{NET}.junctions[1].scenario")
    assert len(j2["approaches"]) == 4
    assert j2["control"]["type"] == "signal" and j2["control"]["auto_timing"] is True
    assert page.evaluate(f"{NET}.links.length") == 1
    page.locator(".ime-toolbar [data-tip='Undo']").dispatch_event("click")
    page.wait_for_function(f"{NET}.junctions.length === 1", timeout=5000)
    assert not page.errors


def test_flyover_road_across_a_ground_road_makes_no_junction_and_draws_a_deck(page):
    # the road panel: select N and raise its far end to Flyover (a ramp from the junction)
    page.evaluate("window.__imvt.ws.editors.baseline.select('N')")
    page.wait_for_selector(".ime-card:not([hidden]) .ime-ramp")
    page.locator(".ime-card .ime-ramp > summary").click()   # v0.17.2: the ramp rows sit in a disclosure
    page.locator(".ime-card [aria-label='Ends at (far end)'] [data-val='flyover']").click()
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').level_to === 'flyover'", timeout=4000)
    page.evaluate("window.__imvt.ws.editors.baseline.select(null)")
    pen_on(page)
    page.select_option("#pen-start-level", "flyover")
    page.select_option("#pen-end-level", "flyover")
    x, y = end_px(page, "N")
    page.mouse.click(x, y)                                     # extend N, then swing round across the ground road W
    for e, n in [(-60, 150), (-118, 90)]:
        page.mouse.click(*px(page, e, n))
    page.mouse.dblclick(*px(page, -118, -90))
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').shape.length >= 3", timeout=6000)
    assert n_junctions(page) == 1, "a flyover never makes a junction with a ground road"
    assert page.evaluate(f"{SC}.approaches.find((a) => a.id === 'N').level_to") == "flyover"
    page.wait_for_selector(".imvt-lv-grad", state="attached", timeout=5000)   # N is a ramp: a gradient between the two levels
    assert page.locator(".imvt-lv-grad").count() >= 1
    # a whole flyover road gets a deck over the ground traffic
    page.evaluate("window.__imvt.ws.editors.baseline.select('E')")
    page.wait_for_selector(".ime-card:not([hidden]) .ime-ramp")
    page.locator(".ime-card .ime-ramp > summary").click()
    page.locator(".ime-card [aria-label='Starts at (junction end)'] [data-val='flyover']").click()
    page.locator(".ime-card [aria-label='Ends at (far end)'] [data-val='flyover']").click()
    page.wait_for_selector(".imvt-lv-deck", state="attached", timeout=5000)
    assert page.locator(".imvt-lv-shadow").count() >= 1
    assert not page.errors


def test_levels_key_does_not_overlap_the_play_button(page):
    page.wait_for_selector("#lv-btn")
    page.click("#lv-btn")
    assert page.locator("#lv-body").is_visible()
    for vp in [{"width": 1280, "height": 900}, {"width": 820, "height": 700}]:
        page.set_viewport_size(vp)
        page.wait_for_function(f"window.innerWidth === {vp['width']}")
        settle(page)
        play = page.locator("#play-btn").bounding_box()
        for sel in ("#lv-btn", "#lv-body"):
            b = page.locator(sel).bounding_box()
            sep = b["x"] + b["width"] <= play["x"] or play["x"] + play["width"] <= b["x"] or b["y"] + b["height"] <= play["y"] or play["y"] + play["height"] <= b["y"]
            assert sep, (vp, sel, b, play)
    # the tracing guide makes the map faint
    page.click("#lv-guide-on")
    assert float(page.evaluate("getComputedStyle(document.querySelector('#map .leaflet-tile-pane')).opacity")) < 0.9
    assert not page.errors
