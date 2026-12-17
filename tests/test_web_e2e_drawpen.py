# ruff: noqa: E501
"""v0.15.2 "Draw road" pen tool of the junction editor, end to end (skipped without Playwright/Chromium)."""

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


def arm_len(pg, arm):
    return pg.evaluate(f"{SC}.approaches.find((a) => a.id === {arm!r}).length_m")


def n_arms(pg):
    return pg.evaluate(f"{SC}.approaches.length")


def end_px(pg, arm):
    """Screen position of the outer end of a road (arm=None: the junction centre)."""
    return pg.evaluate(
        """(arm) => { const I = window.__imvt, map = I.ws.maps.baseline, sc = SC_EXPR;
          const e = arm ? I.NE.armEnd(sc, arm) : { lat: sc.lat, lon: sc.lon };
          const p = map.latLngToContainerPoint([e.lat, e.lon]); const r = map.getContainer().getBoundingClientRect();
          return [r.left + p.x, r.top + p.y]; }""".replace("SC_EXPR", SC),
        arm,
    )


def pen_on(pg):
    pg.click(".ime-toolbar [data-tip='Draw road']")
    pg.wait_for_function("document.querySelector('#map').classList.contains('net-tool-pen')")
    pg.evaluate("document.querySelectorAll('#toasts .toast').forEach((t) => t.remove())")   # toasts sit over the top of the map


def test_pen_button_has_pen_tooltip(page):
    b = page.locator(".ime-toolbar [data-tip='Draw road']")
    assert b.get_attribute("title") == "Draw road: start at a road end or a junction, click to add points, double-click to finish"
    assert page.locator(".ime-toolbar [data-tip='Draw road'] svg").count() == 1


def test_draw_from_road_end_extends_it_and_undo_redo(page):
    before = arm_len(page, "N")
    pen_on(page)
    x, y = end_px(page, "N")
    page.mouse.click(x, y)
    page.mouse.move(x + 10, y - 30)
    assert page.locator(".net-pen-line").count() == 1   # the preview line
    page.mouse.click(x + 15, y - 50)
    page.mouse.dblclick(x + 50, y - 120)
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').length_m > {before} + 30", timeout=8000)
    after = arm_len(page, "N")
    assert after > before + 30, (before, after)
    assert page.evaluate(f"{SC}.approaches.find((a) => a.id === 'N').shape.length") >= 2
    assert n_arms(page) == 4
    # the pen leaves the mode and selects the road, so Flyover / Underpass are in the road panel
    assert not page.evaluate("document.querySelector('#map').classList.contains('net-tool-pen')")
    page.wait_for_selector(".ime-card:not([hidden])")
    # undo / redo cover the draw
    page.locator(".ime-toolbar [data-tip='Undo']").dispatch_event("click")
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').length_m === {before}", timeout=5000)
    page.locator(".ime-toolbar [data-tip='Redo']").dispatch_event("click")
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').length_m === {after}", timeout=5000)
    assert not page.errors


def test_draw_from_centre_adds_a_road(page):
    pen_on(page)
    x, y = end_px(page, None)
    page.mouse.click(x, y)
    # 45 degrees (north-east) is free on a 4-arm junction
    page.mouse.click(x + 60, y - 60)
    page.mouse.dblclick(x + 140, y - 140)
    page.wait_for_function(f"{SC}.approaches.length === 5", timeout=5000)
    assert n_arms(page) == 5
    page.locator(".ime-toolbar [data-tip='Undo']").dispatch_event("click")
    page.wait_for_function(f"{SC}.approaches.length === 4", timeout=5000)
    assert not page.errors


def test_start_in_empty_space_with_nothing_to_join_is_a_road_of_its_own(page):
    # v0.17.1: a road that meets nothing is a road without a junction (a 2-arm pseudo-junction): J1 is unchanged, no new junction chip
    pen_on(page)
    x, y = end_px(page, None)
    page.mouse.click(x + 200, y - 120)
    page.mouse.dblclick(x + 560, y - 300)
    page.wait_for_function("window.__imvt.state.networks.baseline.junctions.length === 2", timeout=4000)
    assert page.evaluate("window.__imvt.state.networks.baseline.junctions[1].kind") == "road"
    assert n_arms(page) == 4
