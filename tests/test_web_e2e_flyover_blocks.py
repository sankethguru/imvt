# ruff: noqa: E501
"""v0.18 flyover building blocks: Flyover block, Ramp block, merge / split points, Connect returns to Select, long drawn roads (skipped without Playwright/Chromium)."""

from __future__ import annotations

import math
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
    pg.evaluate("window.__imvt.ws.maps.baseline.setZoom(window.__imvt.ws.maps.baseline.getZoom() - 3, { animate: false })")
    pg.wait_for_timeout(300)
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


def test_flyovers_section_and_levels_key(page):
    assert page.locator(".ime-toolbar .ime-sec", has_text="Flyovers").count() == 1
    assert page.locator(".ime-toolbar [data-tip='Flyover']").count() == 1 and page.locator(".ime-toolbar [data-tip='Ramp']").count() == 1
    assert page.locator("#fly-bar").is_hidden()
    tool_on(page, "Flyover")
    assert page.locator("#fly-bar").is_visible()
    assert page.locator("#fly-level option").count() == 4
    page.click("#lv-btn")
    body = page.locator("#lv-body").inner_text()
    for t in ("Ground", "Flyover 1", "Flyover 2", "Underpass 1", "Underpass 2", "Ramp", "Merge point", "Split point"):
        assert t in body, t
    assert not page.errors


def test_flyover_across_the_junction_makes_no_junction_and_carries_vehicles(page):
    tool_on(page, "Flyover")
    page.select_option("#fly-level", "flyover")
    page.mouse.click(*px(page, -260, 40))
    page.mouse.click(*px(page, 0, 40))
    page.mouse.dblclick(*px(page, 260, 40))
    page.wait_for_function(f"{NET}.junctions.some((j) => j.kind === 'road')", timeout=6000)
    assert real_junctions(page) == 1, "a flyover never makes a junction with roads at another level"
    assert page.evaluate(f"{NET}.junctions.find((j) => j.kind === 'road').scenario.approaches.every((a) => a.level === 'flyover')")
    assert page.evaluate(f"{SC}.approaches.every((a) => !a.grade_sep || a.grade_sep === 'none')"), "junction through traffic stays at ground"
    assert page.locator("#map .net-tool-pen, #map.net-tool-pen").count() == 0, "the tool is released after drawing"
    page.click("#play-btn")
    page.wait_for_function(
        "(() => { const c = window.__imvt.ws.cores.baseline; const j = c.network.junctions.find((x) => x.kind === 'road'); return !!c.sim && c.sim.sims[j.id].vehicles.length > 0; })()",
        timeout=20000,
    )
    assert page.locator(".imvt-deck-f1, .leaflet-imvt-deck-f1-pane").count() >= 1
    assert not page.errors


def test_ramp_from_arm_e_to_the_flyover_makes_merge_and_split_points(page):
    tool_on(page, "Flyover")
    page.mouse.click(*px(page, -260, 40))
    page.mouse.dblclick(*px(page, 260, 40))
    page.wait_for_function(f"{NET}.junctions.some((j) => j.kind === 'road')", timeout=6000)
    tool_on(page, "Ramp")
    assert page.locator("#ramp-bar").is_visible()
    for e, n in [(112, -3), (170, -10), (230, 20)]:
        page.mouse.click(*px(page, e, n))
    page.mouse.click(*px(page, 250, 40))               # lands on the flyover: finishes
    page.wait_for_function(f"{NET}.junctions.filter((j) => j.kind === 'merge').length === 1", timeout=6000)
    assert page.evaluate(f"{NET}.junctions.filter((j) => j.kind === 'split').length") == 1
    assert page.locator(".net-chip.net-accent.net-chip-merge").count() == 1
    assert page.locator(".net-chip.net-accent.net-chip-split").count() == 1
    assert page.locator(".net-chip-merge").inner_text() == "M1"
    assert page.evaluate(f"{NET}.junctions.find((j) => j.kind === 'merge').scenario.control.type") == "uncontrolled"
    assert not page.errors


def test_connect_returns_to_select_after_a_link(page):
    # a crossing road makes J2 linked to J1; free ends of both can then be connected
    tool_on(page, "Draw road")
    page.mouse.click(*px(page, 115, -75))
    page.mouse.dblclick(*px(page, 115, 75))
    page.wait_for_function(f"{NET}.junctions.length === 2", timeout=6000)
    page.evaluate("document.querySelectorAll('#toasts .toast').forEach((t) => t.remove())")
    page.click(".ime-toolbar [data-tip='Connect']")
    page.wait_for_function("document.querySelector('#map').classList.contains('net-tool-connect')")
    assert page.locator(".ime-toolbar [data-tip='Select']").get_attribute("aria-pressed") == "false", "only the active tool is highlighted"
    assert page.locator(".ime-toolbar [data-tip='Connect']").get_attribute("aria-pressed") == "true"
    free = page.evaluate(
        """() => { const net = window.__imvt.state.networks.baseline; const linked = new Set(net.links.flatMap((l) => [l.a.junction + ':' + l.a.arm, l.b.junction + ':' + l.b.arm]));
          return net.junctions.flatMap((j) => j.scenario.approaches.map((a) => j.id + ':' + a.id)).filter((k) => !linked.has(k)); }"""
    )
    a = next(k for k in free if k.startswith("J1:"))
    b = next(k for k in free if k.startswith("J2:"))
    page.locator(f".net-end[data-end='{a}']").click()
    page.locator(f".net-end[data-end='{b}']").click()
    page.wait_for_function(f"{NET}.links.length === 2", timeout=6000)
    page.wait_for_function("!document.querySelector('#map').classList.contains('net-tool-connect')")
    assert page.locator(".ime-toolbar [data-tip='Select']").get_attribute("aria-pressed") == "true"
    assert page.locator(".ime-toolbar [data-tip='Connect']").get_attribute("aria-pressed") == "false"
    assert not page.errors


def test_a_sixty_point_drawn_road_does_not_error(page):
    page.evaluate("window.__imvt.ws.maps.baseline.setZoom(window.__imvt.ws.maps.baseline.getZoom() + 1, { animate: false })")   # clicks a few px apart would count as a double-click
    page.wait_for_timeout(300)
    tool_on(page, "Draw road")
    pts = [(-250 + i * 8.4, -178 + 10 * math.sin(i / 4)) for i in range(60)]
    for x, y in pts[:-1]:
        page.mouse.click(*px(page, x, y))
    page.mouse.dblclick(*px(page, *pts[-1]))
    page.wait_for_function(f"{NET}.junctions.some((j) => j.kind === 'road')", timeout=8000)
    assert page.locator("#toasts .toast.error, #toasts .toast[data-kind='error']").count() == 0
    assert page.evaluate(f"Math.max(...{NET}.junctions.flatMap((j) => j.scenario.approaches.map((a) => (a.shape || []).length)))") <= 200
    assert not page.errors
