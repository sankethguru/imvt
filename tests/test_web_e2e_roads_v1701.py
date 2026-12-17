# ruff: noqa: E501
"""v0.17.1: roads without junctions, old Draw roads files converted, Draw roads retired (skipped without Playwright/Chromium)."""

from __future__ import annotations

import json
import socket
import threading
import time
from pathlib import Path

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


FIXTURE = Path(__file__).resolve().parent.parent / "web-tests" / "fixtures" / "drawn-interchange.json"
SC = "window.__imvt.state.networks.baseline.junctions[0].scenario"
NET = "window.__imvt.state.networks.baseline"
STORE = "imvt.state.v1"


def px(pg, east_m, north_m):
    """Screen position of a point `east_m` / `north_m` metres from the first junction's centre."""
    return pg.evaluate(
        """([e, n]) => { const I = window.__imvt, map = I.ws.maps.baseline, sc = SC_EXPR;
          const lat = sc.lat + n / 111000, lon = sc.lon + e / (111320 * Math.cos(sc.lat * Math.PI / 180));
          const p = map.latLngToContainerPoint([lat, lon]); const r = map.getContainer().getBoundingClientRect();
          return [r.left + p.x, r.top + p.y]; }""".replace("SC_EXPR", SC),
        [east_m, north_m],
    )


def pen_on(pg):
    pg.click(".ime-toolbar [data-tip='Draw road']")
    pg.wait_for_function("document.querySelector('#map').classList.contains('net-tool-pen')")
    pg.evaluate("document.querySelectorAll('#toasts .toast').forEach((t) => t.remove())")


def import_fixture(pg):
    pg.set_input_files("#import-file", str(FIXTURE))
    pg.wait_for_selector("#fresh-dlg[open], #confirm-dlg[open]", timeout=8000)
    if pg.locator("#fresh-dlg[open]").count():
        pg.click("#fresh-nosave")
    else:
        pg.click("#confirm-ok")
    pg.wait_for_function(f"{NET}.junctions.length === 9", timeout=15000)


def test_new_menu_and_start_screen_have_no_draw_roads(page):
    page.click("#new-btn")
    items = page.locator("#new-menu [role=menuitem]").all_inner_texts()
    assert "Draw roads…" not in items and "Draw roads" not in " ".join(items)
    assert page.locator("#draw-btn").count() == 0 and page.locator("#empty-draw").count() == 0
    assert page.evaluate("typeof window.__imvt.drawEditor") == "undefined"
    assert not page.errors


def test_lone_flyover_road_carries_traffic_without_a_junction_chip(page):
    chips = page.locator(".jchip-main").count()
    assert chips == 1
    pen_on(page)
    page.select_option("#pen-start-level", "flyover")
    page.select_option("#pen-end-level", "flyover")
    page.mouse.click(*px(page, -110, 230))            # empty space: nothing of J1 is here
    page.mouse.click(*px(page, 0, 250))
    page.mouse.dblclick(*px(page, 110, 230))
    page.wait_for_function(f"{NET}.junctions.length === 2", timeout=6000)
    j = page.evaluate(f"{NET}.junctions[1]")
    assert j["kind"] == "road" and j["id"].startswith("R")
    assert {a["level"] for a in j["scenario"]["approaches"]} == {"flyover"}
    assert page.locator(".jchip-main").count() == chips, "a road is not a junction chip"
    assert page.locator(".net-chip").count() == 0
    # the simulation runs it: vehicles on the road, drawn on the flyover pane, entry volumes at both ends
    page.wait_for_function("window.__imvt.ws.cores.baseline && window.__imvt.ws.cores.baseline.sim", timeout=8000)
    page.evaluate("window.__imvt.ws.cores.baseline.play && window.__imvt.ws.cores.baseline.play()")
    page.wait_for_function(f"(() => {{ const s = window.__imvt.ws.cores.baseline.sim.sims['{j['id']}']; return !!s && s.vehicles.length > 0; }})()", timeout=20000)
    assert page.evaluate(f"Object.keys({NET}.inflows).filter((k) => k.startsWith('{j['id']}:')).length") == 2
    # v0.18: a road that sits on one level is drawn as a real road on its own deck canvas (flyover 1 pane), not as a plain deck line
    page.wait_for_selector(".leaflet-imvt-deck-f1-pane canvas", state="attached", timeout=5000)
    # the analytic engine: almost no delay
    res = page.evaluate(f"fetch('/api/network/evaluate', {{ method: 'POST', headers: {{ 'Content-Type': 'application/json' }}, body: JSON.stringify({{ network: {NET}, engine: 'analytic' }}) }}).then((r) => r.json())")
    delay = res["junctions"][j["id"]]["avg_delay_s"]
    assert delay < 1.0, delay
    assert not page.errors


def test_old_draw_roads_file_converts_to_junctions_once(page):
    import_fixture(page)
    assert page.evaluate("window.__imvt.state.drawing") is None
    assert page.locator(".jchip-main").count() == 9
    assert page.locator(".rn-bar, .rn-rail, .rn-legend, .rn-start").count() == 0
    page.wait_for_selector("#toasts .toast >> text=Converted your drawn roads to the junction editor", timeout=5000)
    assert page.evaluate(f"{NET}.junctions.every((j) => !j.kind)")
    saved = json.loads(page.evaluate(f"localStorage.getItem('{STORE}')"))
    assert "drawing" not in saved
    # exporting no longer writes a drawing, and the file reopens unchanged
    page.click("#more-btn")
    with page.expect_download() as dl:
        page.click("#export-btn")
    data = json.load(open(dl.value.path()))
    assert "drawing" not in data and len(data["baseline"]["junctions"]) == 9
    assert not page.errors


def test_saved_session_with_a_drawing_is_converted_on_load(page):
    fx = json.load(open(FIXTURE))
    session = {"version": 2, "networks": {"baseline": fx["baseline"], "proposed": None}, "activeJ": "J1", "active": "baseline", "drawing": fx["drawing"], "drawGuide": {"on": True, "opacity": 0.4}}
    page.evaluate("([k, v]) => localStorage.setItem(k, v)", [STORE, json.dumps(session)])
    page.reload()
    page.wait_for_function(f"window.__imvt && {NET}.junctions.length === 9", timeout=20000)
    page.wait_for_selector("#toasts .toast >> text=Converted your drawn roads", timeout=5000)
    assert page.evaluate("window.__imvt.state.drawing") is None
    saved = json.loads(page.evaluate(f"localStorage.getItem('{STORE}')"))
    assert "drawing" not in saved and len(saved["networks"]["baseline"]["junctions"]) == 9
    page.reload()                                     # converted once: no second toast
    page.wait_for_function(f"window.__imvt && {NET}.junctions.length === 9", timeout=20000)
    assert page.locator("#toasts .toast >> text=Converted your drawn roads").count() == 0
    assert not page.errors
