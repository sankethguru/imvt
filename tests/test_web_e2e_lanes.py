# ruff: noqa: E501
"""v0.11 lane changes end to end (skipped without Playwright/Chromium): the road panel section, the map handles, drag and
arrow keys, and the sim running with a lane drop."""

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


def select_road(pg, road, pane="baseline"):
    pg.evaluate(f"window.__imvt.ws.editors.{pane}.select({json.dumps(road)})")
    pg.wait_for_selector(".ime-card:not([hidden])")


def changes(pg, road="W"):
    return pg.evaluate(f"window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === {json.dumps(road)}).lane_changes || []")


@pytest.fixture()
def page(browser, base_url):
    pg = browser.new_page(viewport={"width": 1280, "height": 900})
    pg.errors = []
    pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/?nodemo=1")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    wait_sim(pg)
    yield pg
    assert pg.errors == []
    pg.close()


def test_section_adds_edits_and_removes_changes_and_says_it_in_words(page):
    select_road(page, "W")
    card = page.locator(".ime-card .lc-card")
    assert card.is_visible() and "Lane changes" in card.inner_text()
    page.click(".ime-card [data-action='add-in']")
    page.wait_for_function("(window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'W').lane_changes || []).length === 1")
    c = changes(page)[0]
    assert c["direction"] == "in" and c["taper_m"] is None and c["lanes"] == 1
    row = card.locator(".lc-row[data-dir='in'] .lc-sum").first
    text = row.inner_text()
    assert text.startswith("Incoming") and "at the junction" in text and "taper Auto (50 m)" in text
    assert page.locator(".ime-card [data-action='add-out']").is_enabled()
    # distance and custom taper round-trip
    page.fill(".ime-card .lc-row [data-field='lc_s']", "70")
    page.keyboard.press("Tab")
    page.wait_for_function("window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'W').lane_changes[0].s_m === 70")
    page.click(".ime-card .lc-custom")
    page.wait_for_function("window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'W').lane_changes[0].taper_m !== null")
    page.click(".ime-card .lc-del")
    page.wait_for_function("(window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'W').lane_changes || []).length === 0")


def test_add_is_disabled_with_a_reason_for_a_direction_without_lanes(page):
    select_road(page, "W")
    assert page.locator(".ime-card [data-action='add-out']").is_enabled()
    for _ in range(4):
        btn = page.locator(".ime-card .ime-step[aria-label='Lanes out: fewer']")
        if btn.is_enabled():
            btn.click()
            page.wait_for_timeout(150)
    assert page.locator(".ime-card [data-action='add-out']").is_disabled()
    assert "no exit lanes" in page.locator(".ime-card .lc-card").inner_text()
    assert page.locator(".ime-card [data-action='add-in']").is_enabled()


def test_handles_are_on_the_map_and_arrow_keys_move_a_change_by_one_metre(page):
    select_road(page, "W")
    page.click(".ime-card [data-action='add-in']")
    page.wait_for_selector(".lc-handle")
    s0 = changes(page)[0]["s_m"]
    page.focus(".lc-handle")
    page.keyboard.press("ArrowRight")
    page.wait_for_function(f"window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'W').lane_changes[0].s_m === {s0 + 1}")
    page.keyboard.press("ArrowLeft")
    page.keyboard.press("ArrowLeft")
    page.wait_for_function(f"window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'W').lane_changes[0].s_m === {s0 - 1}")


def test_dragging_a_handle_moves_the_change_along_the_road(page):
    select_road(page, "W")
    page.click(".ime-card [data-action='add-in']")
    page.wait_for_selector(".lc-handle")
    page.fill(".ime-card .lc-row [data-field='lc_s']", "30")   # near the junction, clear of the toolbar on the left of the map
    page.keyboard.press("Tab")
    page.wait_for_function("window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'W').lane_changes[0].s_m === 30")
    s0 = changes(page)[0]["s_m"]
    box = page.locator(".lc-handle").first.bounding_box()
    x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x - 60, y, steps=10)
    page.mouse.up()
    page.wait_for_function(f"window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'W').lane_changes[0].s_m !== {s0}")


def test_a_lane_drop_runs_in_the_sim_and_the_table_shows_the_count(page):
    select_road(page, "W")
    page.click(".ime-card [data-action='add-in']")
    page.wait_for_function("(window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'W').lane_changes || []).length === 1")
    page.wait_for_timeout(1500)
    assert page.evaluate("window.__imvt.ws.cores.baseline.stats().inNetwork") >= 0
    page.evaluate("document.getElementById('advanced').open = true")
    page.wait_for_selector("#editor table")
    assert "1 in" in page.locator("#editor td.lc-count").first.inner_text() or page.locator("#editor td.lc-count", has_text="1 in").count() >= 1
