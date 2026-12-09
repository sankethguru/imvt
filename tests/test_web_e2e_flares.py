# ruff: noqa: E501
"""v0.12 flares and corner radius end to end (skipped without Playwright/Chromium): the Entry / Exit flare rows and the Corner row of the road
panel (stored as lane changes / corner_radius_m), the automatic +1 lane flare when the control is switched to a roundabout (one Undo step, a toast),
and 44 px touch targets on a phone."""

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

TOAST = "Added a 1-lane entry flare on each road — change it in the road panel."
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


def block_tiles(pg):
    pg.route("**/tile.openstreetmap.org/**", lambda r: r.abort())
    pg.route("**/*arcgisonline*/**", lambda r: r.abort())


def wait_sim(pg, timeout=15000):
    pg.wait_for_selector("#map .imvt-sim-canvas", state="attached", timeout=timeout)
    pg.wait_for_function(
        "window.__imvt && window.__imvt.ws.cores.baseline && window.__imvt.ws.cores.baseline.stats().inNetwork > 0",
        timeout=timeout,
    )


def open_page(browser, base_url, width=1280, height=900):
    pg = browser.new_page(viewport={"width": width, "height": height})
    pg.errors = []
    pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/?nodemo=1")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    wait_sim(pg)
    return pg


@pytest.fixture()
def page(browser, base_url):
    pg = open_page(browser, base_url)
    yield pg
    pg.close()


def sc_eval(pg, expr):
    return pg.evaluate(f"(() => {{ const s = {SC}; return {expr}; }})()")


def arm(pg, road, field):
    return sc_eval(pg, f"s.approaches.find(a => a.id === {json.dumps(road)}).{field}")


def select_road(pg, road):
    pg.evaluate(f"window.__imvt.ws.editors.baseline.select({json.dumps(road)})")
    pg.wait_for_selector(".ime-card:not([hidden])")
    pg.wait_for_selector(".fl-card [data-side='entry']")


def undo(pg):
    pg.click("button[aria-label^='Undo']")
    pg.wait_for_timeout(150)


def first_road(pg):
    return sc_eval(pg, "s.approaches[0].id")


def test_entry_flare_row_edits_lanes_and_the_lane_change(page):
    road = first_road(page)
    select_road(page, road)
    lanes0 = arm(page, road, "lanes")
    row = page.locator(".fl-card [data-side='entry']")
    assert row.locator(".fl-extra").inner_text() == "None"
    assert row.locator(".fl-len").is_disabled(), "no flare: length is greyed out"
    row.locator(".fl-plus").click()
    assert arm(page, road, "lanes") == lanes0 + 1
    changes = arm(page, road, "lane_changes")
    assert [(c["direction"], c["s_m"], c["lanes"]) for c in changes] == [("in", 30, lanes0)]
    assert row.locator(".fl-extra").inner_text() == "+1 lane"
    # the Lane changes section lists the same change
    assert page.locator(".lc-card .lc-row[data-dir='in']").count() == 1
    row.locator(".fl-len").fill("60")
    row.locator(".fl-len").dispatch_event("change")
    assert arm(page, road, "lane_changes")[0]["s_m"] == 60
    row.locator(".fl-plus").click()
    assert arm(page, road, "lanes") == lanes0 + 2 and row.locator(".fl-extra").inner_text() == "+2 lanes"
    row.locator(".fl-minus").click()
    row.locator(".fl-minus").click()
    assert arm(page, road, "lanes") == lanes0 and arm(page, road, "lane_changes") == []
    assert row.locator(".fl-minus").is_disabled()
    assert page.errors == []


def test_exit_flare_row_and_undo(page):
    road = first_road(page)
    select_road(page, road)
    exit0 = arm(page, road, "exit_lanes")
    row = page.locator(".fl-card [data-side='exit']")
    row.locator(".fl-plus").click()
    assert arm(page, road, "exit_lanes") == exit0 + 1
    assert [(c["direction"], c["lanes"]) for c in arm(page, road, "lane_changes")] == [("out", exit0)]
    undo(page)
    assert arm(page, road, "exit_lanes") == exit0 and arm(page, road, "lane_changes") == []
    assert page.errors == []


def test_flare_follows_a_lane_change_made_in_the_lane_changes_section(page):
    road = first_road(page)
    select_road(page, road)
    page.locator(".lc-card .lc-add[data-action='add-in']").click()   # a new change one lane fewer than the road has
    row = page.locator(".fl-card [data-side='entry']")
    assert row.locator(".fl-extra").inner_text() == "+1 lane"
    assert row.locator(".fl-len").input_value() == str(int(arm(page, road, "lane_changes")[0]["s_m"]))


def test_corner_row_presets_custom_and_auto(page):
    road = first_road(page)
    select_road(page, road)
    corner = page.locator(".fl-card [data-row='corner']")
    assert corner.locator(".ime-seg[aria-pressed='true']").inner_text() == "Auto"
    assert corner.locator(".fl-corner-custom").is_hidden()
    for name, metres in (("Sharp", 6), ("Normal", 12), ("Smooth", 25)):
        corner.get_by_role("button", name=name, exact=True).click()
        assert arm(page, road, "corner_radius_m") == metres
        assert corner.locator(".ime-seg[aria-pressed='true']").inner_text() == name
    corner.get_by_role("button", name="Custom", exact=True).click()
    assert corner.locator(".fl-corner-custom").is_visible()
    corner.locator(".fl-corner-num").fill("18.5")
    corner.locator(".fl-corner-num").dispatch_event("change")
    assert arm(page, road, "corner_radius_m") == 18.5
    assert corner.locator(".ime-seg[aria-pressed='true']").inner_text() == "Custom"
    corner.locator(".fl-corner-num").fill("99")
    corner.locator(".fl-corner-num").dispatch_event("change")
    assert arm(page, road, "corner_radius_m") == 50
    corner.get_by_role("button", name="Auto", exact=True).click()
    assert arm(page, road, "corner_radius_m") is None
    # the kerb corner is drawn with the radius: the geometry's tangent length follows it
    corner.get_by_role("button", name="Smooth", exact=True).click()
    t = page.evaluate("async () => { const g = (await import('/static/js/geom.js')).buildGeometry(window.__imvt.state.scenarios.baseline); return g.arms[0].cornerR; }")
    assert t == 25
    assert page.errors == []


def switch_control(pg, name):
    pg.click(".ime-control-btn")
    pg.click(f".ime-pop-item:has-text('{name}')")
    pg.wait_for_timeout(200)


def test_switching_to_roundabout_adds_one_flare_per_road_with_a_toast_and_one_undo(page):
    arms0 = sc_eval(page, "s.approaches.map(a => [a.id, a.lanes, a.lane_changes.length])")
    switch_control(page, "Roundabout")
    assert sc_eval(page, "s.control.type") == "roundabout"
    arms1 = sc_eval(page, "s.approaches.map(a => [a.id, a.lanes, a.lane_changes.map(c => [c.direction, c.s_m, c.lanes])])")
    for (rid, lanes, n), (rid1, lanes1, changes) in zip(arms0, arms1, strict=True):
        assert rid == rid1
        if lanes > 0 and lanes < 8 and n == 0:
            assert lanes1 == lanes + 1 and changes == [["in", 30, lanes]], (rid, lanes1, changes)
    assert TOAST in page.inner_text(".ime-toast")
    undo(page)
    assert sc_eval(page, "s.control.type") != "roundabout"
    assert sc_eval(page, "s.approaches.map(a => [a.id, a.lanes, a.lane_changes.length])") == arms0, "one Undo restores the control and every flare"
    assert page.errors == []


def test_import_of_a_roundabout_adds_no_flares(page, tmp_path):
    sc = sc_eval(page, "s")
    sc["control"] = {**sc["control"], "type": "roundabout", "inscribed_diameter_m": 40, "circulating_lanes": 2}
    lanes0 = [a["lanes"] for a in sc["approaches"]]
    path = tmp_path / "ring.json"
    path.write_text(json.dumps({"baseline": {"version": 2, "junctions": [{"id": "J1", "scenario": sc}], "links": []}, "proposed": None}))
    page.set_input_files("#import-file", str(path))
    page.wait_for_selector("#confirm-dlg[open], #fresh-dlg[open]")
    page.click("#fresh-save") if page.locator("#fresh-dlg[open]").count() else page.click("#confirm-ok")
    page.wait_for_function(f"{SC}.control.type === 'roundabout'", timeout=8000)
    assert sc_eval(page, "s.approaches.map(a => a.lanes)") == lanes0
    assert sc_eval(page, "s.approaches.every(a => !a.lane_changes.length)")
    assert TOAST not in (page.inner_text(".ime-toast") if page.locator(".ime-toast:not([hidden])").count() else "")


def test_smooth_roundabout_draws_and_runs_without_errors(page):
    switch_control(page, "Roundabout")
    road = first_road(page)
    select_road(page, road)
    corner = page.locator(".fl-card [data-row='corner']")
    corner.get_by_role("button", name="Smooth", exact=True).click()
    for rid in sc_eval(page, "s.approaches.map(a => a.id)"):
        select_road(page, rid)
        page.locator(".fl-card [data-row='corner']").get_by_role("button", name="Smooth", exact=True).click()
    page.wait_for_timeout(2500)
    g = page.evaluate("async () => { const g = (await import('/static/js/geom.js')).buildGeometry(window.__imvt.state.scenarios.baseline); return g.arms.map(a => [a.cornerR, !!a.fillets.plus, a.stopDist - g.roundabout.rOuter]); }")
    assert all(c == 25 and ok and 5 < d <= 14.01 for c, ok, d in g), g
    assert page.evaluate("window.__imvt.ws.cores.baseline.stats().inNetwork") > 0
    assert page.errors == []


def test_touch_targets_are_44px_on_a_phone(browser, base_url):
    pg = open_page(browser, base_url, 390, 844)
    try:
        road = first_road(pg)
        pg.evaluate(f"window.__imvt.ws.editors.baseline.select({json.dumps(road)})")
        pg.wait_for_selector(".fl-card [data-side='entry']")
        pg.locator(".fl-card").scroll_into_view_if_needed()
        pg.get_by_role("button", name="Custom", exact=True).first.click()
        boxes = pg.evaluate("""() => [...document.querySelectorAll('.fl-card button, .fl-card input')].filter(e => e.offsetParent !== null)
            .map(e => { const r = e.getBoundingClientRect(); return [e.className, Math.round(r.width), Math.round(r.height)]; })""")
        assert boxes
        small = [b for b in boxes if b[1] < 44 or b[2] < 44]
        assert not small, small
        fits = pg.evaluate("""() => { const c = document.querySelector('.fl-card'); return c.scrollWidth <= c.clientWidth + 1; }""")
        assert fits, "the rows do not overflow sideways"
        assert pg.errors == []
    finally:
        pg.close()
