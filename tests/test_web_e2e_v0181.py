# ruff: noqa: E501
"""v0.18.1: pen from a merge / split point, ramps near junctions, no box at a merge point (skipped without Playwright/Chromium)."""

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
    pg.wait_for_function(f"window.__imvt.ws.maps.baseline.getZoom() === {z0 - 3}", timeout=60000)
    pg.evaluate("() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))")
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



def tool_on(pg, tip, cls="net-tool-pen"):
    pg.click(f".ime-toolbar [data-tip='{tip}']")
    pg.wait_for_function(f"document.querySelector('#map').classList.contains('{cls}')")
    pg.evaluate("document.querySelectorAll('#toasts .toast').forEach((t) => t.remove())")   # toasts sit over the top of the map


def real_junctions(pg):
    return pg.evaluate(f"{NET}.junctions.filter((j) => j.kind !== 'road').length")




def px_ll(pg, lat, lon):
    return pg.evaluate(
        """([lat, lon]) => { const map = window.__imvt.ws.maps.baseline; const p = map.latLngToContainerPoint([lat, lon]); const r = map.getContainer().getBoundingClientRect(); return [r.left + p.x, r.top + p.y]; }""",
        [lat, lon],
    )


def flyover_and_ramp(pg):
    tool_on(pg, "Flyover")
    pg.mouse.click(*px(pg, -260, -40))
    pg.mouse.dblclick(*px(pg, 260, -40))
    pg.wait_for_function(f"{NET}.junctions.some((j) => j.kind === 'road')", timeout=6000)
    tool_on(pg, "Ramp")
    for e, n in [(112, 3), (160, 10), (200, -10)]:
        pg.mouse.click(*px(pg, e, n))
    pg.mouse.click(*px(pg, 215, -40))                  # lands on the flyover from its north (left kerb) side: finishes
    pg.wait_for_function(f"{NET}.junctions.filter((j) => j.kind === 'merge').length === 1", timeout=6000)


def test_pen_from_a_merge_point_adds_an_arm_to_it(page):
    flyover_and_ramp(page)
    n0 = n_junctions(page)
    arms0 = page.evaluate(f"{NET}.junctions.find((j) => j.kind === 'merge').scenario.approaches.length")
    lat, lon = page.evaluate(f"(() => {{ const j = {NET}.junctions.find((x) => x.kind === 'merge'); return [j.scenario.lat, j.scenario.lon]; }})()")
    cx, cy = px_ll(page, lat, lon)
    pen_on(page)
    page.mouse.click(cx + 14, cy)                       # a little off the centre, on the road
    page.mouse.click(cx + 20, cy + 40)
    page.mouse.dblclick(cx + 30, cy + 90)
    page.wait_for_function(f"{NET}.junctions.find((j) => j.kind === 'merge').scenario.approaches.length === {arms0 + 1}", timeout=6000)
    assert n_junctions(page) == n0, "no junction was made by cutting the flyover"
    assert not page.evaluate("[...document.querySelectorAll('#toasts .toast')].some((t) => /at least \\d+ m/.test(t.textContent))")
    assert not page.errors


def test_ramp_starting_near_a_junction_is_an_arm_of_that_junction(page):
    tool_on(page, "Flyover")
    page.mouse.click(*px(page, -260, -40))
    page.mouse.dblclick(*px(page, 260, -40))
    page.wait_for_function(f"{NET}.junctions.some((j) => j.kind === 'road')", timeout=6000)
    tool_on(page, "Ramp")
    for e, n in [(50, 3), (100, 50), (170, 50)]:
        page.mouse.click(*px(page, e, n))
    page.mouse.click(*px(page, 200, -40))
    page.wait_for_function(f"{NET}.junctions.filter((j) => j.kind === 'merge').length === 1", timeout=6000)
    assert page.evaluate(f"{NET}.junctions.filter((j) => j.kind === 'split').length") == 0, "no split junction: the ramp leaves J1"
    assert page.evaluate(f"{SC}.approaches.some((a) => a.lanes === 0 && a.exit_lanes === 1 && a.level_to === 'flyover')")
    assert not page.evaluate("[...document.querySelectorAll('#toasts .toast')].some((t) => /Too close/.test(t.textContent))")
    assert not page.errors


def test_merge_point_has_no_box_and_the_merge_lane_field(page):
    flyover_and_ramp(page)
    page.click("#play-btn")
    page.wait_for_function("(() => { const c = window.__imvt.ws.cores.baseline; return !!c.sim && Object.values(c.sim.sims).some((s) => s.vehicles.length > 0); })()", timeout=20000)
    assert page.evaluate("(() => { const c = window.__imvt.ws.cores.baseline; const j = c.network.junctions.find((x) => x.kind === 'merge'); return !!c.geometries[j.id].rampPoint; })()")
    assert not page.errors
