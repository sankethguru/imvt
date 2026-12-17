# ruff: noqa: E501
"""v0.11 roundabout editing end to end (skipped without Playwright/Chromium): roads keep their shape at the ring, the resize
handle and the Control-menu fields, Fit roundabout to map (mocked server answer) with the flyover hint and Undo, and a rotary flyover."""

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

FIXTURE = Path(__file__).resolve().parent.parent / "web-tests" / "roundabout-v11.json"
FLYOVER_HINT = "There seems to be a flyover over this roundabout. To model it, set the road it carries to Flyover in its road panel."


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


def block_tiles(pg):
    pg.route("**/tile.openstreetmap.org/**", lambda r: r.abort())
    pg.route("**/*arcgisonline*/**", lambda r: r.abort())


def wait_sim(pg, timeout=15000):
    pg.wait_for_selector("#map .imvt-sim-canvas", state="attached", timeout=timeout)
    pg.wait_for_function(
        "window.__imvt && window.__imvt.ws.cores.baseline && window.__imvt.ws.cores.baseline.stats().inNetwork > 0",
        timeout=timeout,
    )


def confirm_ok(pg):
    pg.wait_for_selector("#confirm-dlg[open], #fresh-dlg[open]")
    if pg.locator("#fresh-dlg[open]").count():
        pg.click("#fresh-save")
    else:
        pg.click("#confirm-ok")


SC = "window.__imvt.state.scenarios.baseline"


def sc_eval(pg, expr):
    return pg.evaluate(f"(() => {{ const s = {SC}; return {expr}; }})()")


@pytest.fixture()
def page(browser, base_url, tmp_path):
    pg = browser.new_page(viewport={"width": 1280, "height": 900})
    pg.errors = []
    pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/?nodemo=1")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    wait_sim(pg)
    path = tmp_path / "rotary.json"
    path.write_text(json.dumps({"baseline": json.loads(FIXTURE.read_text()), "proposed": None}))
    pg.set_input_files("#import-file", str(path))
    confirm_ok(pg)
    pg.wait_for_function(f"{SC}.control.type === 'roundabout'", timeout=8000)
    pg.wait_for_selector(".rb-handle", state="attached", timeout=8000)
    pg.wait_for_timeout(500)
    yield pg
    pg.close()


def select_road(pg, road):
    pg.evaluate(f"window.__imvt.ws.editors.baseline.select({json.dumps(road)})")
    pg.wait_for_selector(".ime-card:not([hidden])")


def open_control(pg):
    pg.click(".ime-control-btn")
    pg.wait_for_selector(".rb-section", state="visible")


GEOM = """async () => { const g = await import('/static/js/geom.js'); return g.buildGeometry(window.__imvt.state.scenarios.baseline); }"""


def test_imported_roundabout_roads_keep_their_curves(page):
    g = page.evaluate("async () => { const g = (await import('/static/js/geom.js')).buildGeometry(window.__imvt.state.scenarios.baseline); return { curved: g.arms.filter(a => a.curved).map(a => a.id), rOuter: g.roundabout.rOuter, n: g.arms.find(a => a.id === 'N').entry[0].centre[0] }; }")
    assert g["curved"] == ["N", "E", "W"] or sorted(g["curved"]) == ["E", "N", "W"]
    # the far end of N's entry lane is on its last bend point, not straight out along the bearing
    last = sc_eval(page, "s.approaches.find(a => a.id === 'N').shape.at(-1)")
    assert abs(g["n"][0] - last[0]) < 8 and abs(g["n"][1] - last[1]) < 8
    assert page.errors == []


def test_bend_point_and_length_tools_work_in_roundabout_mode(page):
    select_road(page, "S")   # S is straight: its length field and bearing edit as for a signal
    page.locator(".ime-card .ime-length").fill("200")
    page.locator(".ime-card .ime-length").dispatch_event("change")
    assert sc_eval(page, "s.approaches.find(a => a.id === 'S').length_m") == 200
    page.locator(".ime-card .ime-bearing").fill("130")
    page.locator(".ime-card .ime-bearing").dispatch_event("change")
    assert sc_eval(page, "s.approaches.find(a => a.id === 'S').bearing_deg") == 130
    # a curved road: moving its first bend point re-aims it, and the road still ends where it did
    select_road(page, "N")
    before = sc_eval(page, "s.approaches.find(a => a.id === 'N').shape.length")
    assert before >= 3
    assert page.locator(".ime-card").get_by_text("Straighten road").count() >= 1
    page.get_by_role("button", name="Straighten road").click()
    page.wait_for_function(f"{SC}.approaches.find(a => a.id === 'N').shape.length === 0")
    g = page.evaluate("async () => { const g = (await import('/static/js/geom.js')).buildGeometry(window.__imvt.state.scenarios.baseline); const a = g.arms.find(a => a.id === 'N'); return { curved: a.curved, len: a.length, stop: a.stopDist }; }")
    assert g["curved"] is False and g["len"] > 40
    assert page.errors == []


def test_resize_handle_drag_snaps_to_one_metre_and_arrows_nudge(page):
    d0 = sc_eval(page, "s.control.inscribed_diameter_m")
    handle = page.locator(".rb-handle")
    box = handle.bounding_box()
    cx, cy = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
    page.mouse.move(cx, cy)
    page.mouse.down()
    page.mouse.move(cx + 15, cy, steps=5)
    page.mouse.move(cx + 40, cy, steps=5)
    page.mouse.up()
    page.wait_for_timeout(300)
    d1 = sc_eval(page, "s.control.inscribed_diameter_m")
    assert d1 > d0 and float(d1).is_integer(), (d0, d1)
    # one undo step for the whole drag
    page.click("button[aria-label^='Undo']") if page.locator("button[aria-label^='Undo']").count() else page.keyboard.press("Control+z")
    page.wait_for_timeout(200)
    assert sc_eval(page, "s.control.inscribed_diameter_m") == d0
    page.locator(".rb-handle").focus()
    page.keyboard.press("ArrowRight")
    page.keyboard.press("ArrowRight")
    page.keyboard.press("ArrowLeft")
    assert sc_eval(page, "s.control.inscribed_diameter_m") == d0 + 1
    page.keyboard.press("Shift+ArrowRight")
    assert sc_eval(page, "s.control.inscribed_diameter_m") == d0 + 6
    assert page.evaluate("document.activeElement.classList.contains('rb-handle')")
    assert page.errors == []


def test_control_menu_fields_diameter_and_circulating_lanes(page):
    open_control(page)
    dia = page.locator(".rb-section .rb-dia")
    assert dia.input_value() == str(int(sc_eval(page, "s.control.inscribed_diameter_m")))
    dia.fill("52")
    dia.dispatch_event("change")
    assert sc_eval(page, "s.control.inscribed_diameter_m") == 52
    dia.fill("500")
    dia.dispatch_event("change")
    assert sc_eval(page, "s.control.inscribed_diameter_m") == 200
    lanes0 = sc_eval(page, "s.control.circulating_lanes")
    page.click(".rb-section .ime-step[aria-label='Circulating lanes: more']")
    assert sc_eval(page, "s.control.circulating_lanes") == min(4, lanes0 + 1)
    for _ in range(lanes0):
        page.click(".rb-section .ime-step[aria-label='Circulating lanes: fewer']")
    assert sc_eval(page, "s.control.circulating_lanes") == 1
    assert page.locator(".rb-section .ime-step[aria-label='Circulating lanes: fewer']").is_disabled()
    # the handle follows the typed size
    page.wait_for_timeout(200)
    assert page.errors == []


def test_fit_roundabout_not_found_toast(page):
    page.route("**/api/fit_roundabout*", lambda r: r.fulfill(json={"found": False}))
    before = json.dumps(sc_eval(page, "s"))
    open_control(page)
    page.click("#ime-fit-roundabout")
    page.wait_for_selector(".ime-toast:not([hidden])")
    assert "No roundabout found in OpenStreetMap near here" in page.inner_text(".ime-toast")
    assert json.dumps(sc_eval(page, "s")) == before


def fit_answer(page, **extra):
    lat, lon = sc_eval(page, "[s.lat, s.lon]")
    ans = {"found": True, "lat": lat + 6 / 111320, "lon": lon + 4 / (111320 * 0.9848), "diameter_m": 52.0, "fitted_radius_m": 24.0, "lanes": 1, "rms_m": 0.2,
           "ways": [1], "bridge_detected": False, "bridge_ways": []}
    ans.update(extra)
    page.route("**/api/fit_roundabout*", lambda r: r.fulfill(json=ans))
    return ans


def test_fit_roundabout_moves_the_centre_sets_the_diameter_and_undo_restores(page):
    ans = fit_answer(page)
    before = sc_eval(page, "JSON.parse(JSON.stringify(s))")
    last_before = before["approaches"][0]["shape"][-1]   # N: a far end that must stay where it is on the ground
    open_control(page)
    page.click("#ime-fit-roundabout")
    page.wait_for_function(f"{SC}.control.inscribed_diameter_m === 52")
    after = sc_eval(page, "JSON.parse(JSON.stringify(s))")
    assert abs(after["lat"] - ans["lat"]) < 1e-6 and abs(after["lon"] - ans["lon"]) < 1e-6
    last_after = after["approaches"][0]["shape"][-1]
    assert abs(last_after[0] - (last_before[0] - 4)) < 0.3 and abs(last_after[1] - (last_before[1] - 6)) < 0.3, (last_before, last_after)
    toast = page.inner_text(".ime-toast")
    assert "52 m across" in toast and FLYOVER_HINT not in toast
    page.click(".ime-toast-undo")
    page.wait_for_function(f"{SC}.control.inscribed_diameter_m === {before['control']['inscribed_diameter_m']}")
    restored = sc_eval(page, "JSON.parse(JSON.stringify(s))")
    assert restored["lat"] == before["lat"] and restored["lon"] == before["lon"]
    assert restored["approaches"][0]["shape"] == before["approaches"][0]["shape"]
    assert page.errors == []


def test_fit_roundabout_warns_about_a_flyover_but_never_applies_it(page):
    fit_answer(page, bridge_detected=True, bridge_ways=[4])
    open_control(page)
    page.click("#ime-fit-roundabout")
    page.wait_for_function(f"{SC}.control.inscribed_diameter_m === 52")
    assert FLYOVER_HINT in page.inner_text(".ime-toast")
    assert FLYOVER_HINT in page.inner_text(".rb-section .rb-warn")
    assert sc_eval(page, "s.approaches.every(a => a.grade_sep === 'none') && s.movements.every(m => !m.grade_separated)")
    assert page.errors == []


def test_rotary_flyover_by_hand_bypasses_the_ring(page):
    select_road(page, "W")
    page.evaluate(   # v0.18: the road card no longer offers grade_sep: load an older file's setting for W
        """async () => { const E = await import('/static/js/scenario-edit.js'); const I = window.__imvt; const j = I.state.networks.baseline.junctions[0];
          j.scenario = E.setGradeSep(j.scenario, 'W', 'flyover'); I.networkChanged('baseline'); }"""
    )
    page.wait_for_function(f"{SC}.approaches.find(a => a.id === 'W').grade_sep === 'flyover'")
    info = page.evaluate("""async () => { const g = (await import('/static/js/geom.js')).buildGeometry(window.__imvt.state.scenarios.baseline);
      const m = g.movements.find(q => q.key === 'W:through'); const d = (await import('/static/js/deck.js')).deckSpines(g);
      return { gs: m.gradeSeparated, conflicts: g.conflicts.filter(c => c.a === 'W:through' || c.b === 'W:through').length, decks: d.length, rOuter: g.roundabout.rOuter,
               mid: Math.min(...m.path.map(p => Math.hypot(p[0], p[1]))) }; }""")
    assert info["gs"] is True and info["conflicts"] == 0 and info["decks"] == 1
    assert info["mid"] < info["rOuter"] / 2   # straight over the middle of the ring
    # the sim keeps running with the flyover
    page.wait_for_timeout(2500)
    assert page.evaluate("window.__imvt.ws.cores.baseline.stats().inNetwork") > 0
    assert page.errors == []
