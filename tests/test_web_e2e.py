"""End-to-end browser test of the static frontend (skipped without Playwright/Chromium)."""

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
        except Exception as exc:  # chromium not installed / cannot launch
            pytest.skip(f"chromium unavailable: {exc}")
        yield b
        b.close()


@pytest.fixture()
def page(browser, base_url):
    pg = browser.new_page(viewport={"width": 1280, "height": 1800})
    pg.errors = []
    pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    pg.route("**/tile.openstreetmap.org/**", lambda r: r.abort())
    pg.goto(base_url + "/")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    yield pg
    pg.close()


def _fill_volumes(page):
    inputs = page.locator("#editor input[aria-label*='Volume']:not([disabled])")
    n = inputs.count()
    assert n > 0
    for i in range(n):
        inputs.nth(i).fill(str([200, 600, 150][i % 3]))
    return n


@pytest.mark.parametrize("arms", [4, 3])
def test_blank_template_compare(page, arms, tmp_path):
    page.click(f"#blank{arms}-btn")
    page.wait_for_selector("#editor table")
    # leaflet is vendored, not loaded from a CDN
    assert page.evaluate("typeof L") == "object"
    # free-left control exists in approaches table
    free_left = page.locator("#editor input[aria-label*='Free left']")
    assert free_left.count() >= arms - 1
    assert free_left.first.is_visible()
    box = free_left.first.bounding_box()
    wrap = page.locator("#editor .table-wrap").first.bounding_box()
    assert box["x"] + box["width"] <= wrap["x"] + wrap["width"] + 1  # not clipped
    assert page.locator("#map-panel").bounding_box()["y"] < 200
    # disallowed movements have really disabled volume inputs
    assert page.locator("#editor input[aria-label*='Volume'][disabled]").count() > 0
    _fill_volumes(page)
    page.click("#copy-btn")
    page.click("#tab-proposed")
    page.check("#editor input[aria-label*='Auto timing']")
    page.click("#compare-btn")
    page.wait_for_selector("#results:not([hidden])", timeout=15000)
    text = page.inner_text("#results")
    assert "LOS" in text
    assert page.locator("#results .card").count() == 5
    assert page.locator("#status.error").count() == 0
    page.screenshot(path=str(tmp_path / f"results-{arms}.png"), full_page=True)
    if arms == 4:
        page.screenshot(path="/tmp/imvt-results.png", full_page=True)
    assert page.errors == []


def test_mobile_layout(browser, base_url):
    pg = browser.new_page(viewport={"width": 390, "height": 844})
    pg.route("**/tile.openstreetmap.org/**", lambda r: r.abort())
    pg.goto(base_url + "/")
    pg.click("#blank4-btn")
    pg.wait_for_selector("#editor table")
    assert pg.locator("#map-panel").bounding_box()["y"] < pg.locator("#editor-panel").bounding_box()["y"]
    assert pg.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
    pg.screenshot(path="/tmp/imvt-mobile.png", full_page=True)
    pg.close()


def _setup_compared(page):
    page.click("#blank4-btn")
    page.wait_for_selector("#editor table")
    _fill_volumes(page)
    page.click("#copy-btn")
    page.click("#tab-proposed")
    page.check("#editor input[aria-label*='Flyover or underpass, N Through']")
    page.check("#editor input[aria-label*='Auto timing']")
    page.click("#compare-btn")
    page.wait_for_selector("#results:not([hidden])", timeout=15000)


def test_preview_updates_and_phase_stepper(page):
    page.click("#blank4-btn")
    page.wait_for_selector("#junction-preview svg")
    svg = page.locator("#junction-preview svg")
    assert svg.locator("path").count() > 50
    before = page.inner_html("#junction-preview svg")
    # more lanes on N changes the drawing
    page.locator("#editor input[aria-label='Entry lanes, approach N']").fill("4")
    page.wait_for_timeout(200)
    assert page.inner_html("#junction-preview svg") != before
    # stepper
    label = page.locator(".stepper-label")
    first = label.inner_text()
    assert first.startswith("Phase 1/")
    drawing = page.inner_html("#junction-preview svg")
    page.click("button[aria-label='Next phase']")
    assert label.inner_text().startswith("Phase 2/")
    assert page.inner_html("#junction-preview svg") != drawing
    page.click("button[aria-label='Previous phase']")
    assert label.inner_text() == first
    assert page.errors == []


def test_results_tabs_render(page):
    _setup_compared(page)
    for tab, sel in (("flow", "#rpanel-flow svg"), ("junction", "#rpanel-junction svg.jv")):
        page.click(f"#rtab-{tab}")
        page.wait_for_selector(sel, timeout=10000)
        assert page.locator(sel).count() >= 2
        assert page.locator(f"#rpanel-{tab}").is_visible()
        assert page.locator(f"{sel} >> nth=0").inner_html().strip() != ""
    assert page.locator("#rpanel-junction svg.jv .jv-flyover").count() >= 1
    assert page.locator("#rpanel-summary").is_hidden()
    page.click("#rtab-summary")
    assert page.locator("#rpanel-summary").is_visible()
    assert page.errors == []


def test_live_simulation_animates(page):
    _setup_compared(page)
    page.click("#rtab-sim")
    page.wait_for_selector("#rpanel-sim canvas", timeout=10000)
    assert page.locator("#rpanel-sim canvas").count() >= 2
    snap = "(() => { const c = document.querySelector('#rpanel-sim canvas'); return c.toDataURL(); })()"
    a = page.evaluate(snap)
    page.wait_for_timeout(1500)
    b = page.evaluate(snap)
    assert a != b, "canvas did not change while playing"
    # leaving the tab pauses; re-opening a new comparison destroys the old views
    page.click("#rtab-summary")
    page.click("#compare-btn")
    page.wait_for_timeout(500)
    assert page.errors == []


def test_mobile_results_tabs(browser, base_url):
    pg = browser.new_page(viewport={"width": 390, "height": 844})
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    pg.route("**/tile.openstreetmap.org/**", lambda r: r.abort())
    pg.goto(base_url + "/")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    _setup_compared(pg)
    for tab in ("flow", "junction", "sim"):
        pg.click(f"#rtab-{tab}")
        pg.wait_for_timeout(500)
    assert pg.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
    assert errors == []
    pg.close()


def test_stale_banner_after_edit(page):
    _setup_compared(page)
    assert page.locator("#stale-banner").is_hidden()
    page.locator("#editor input[aria-label='Entry lanes, approach N']").fill("3")
    page.wait_for_selector("#stale-banner:not([hidden])")
    assert page.locator("#results .card").count() == 5  # results kept
    assert page.errors == []


def test_map_panel_does_not_cover_results(page):
    _setup_compared(page)
    page.locator("#results").scroll_into_view_if_needed()
    for y in (0, 400, 900, 1500):
        page.evaluate(f"window.scrollTo(0, document.querySelector('#results').offsetTop + {y})")
        page.wait_for_timeout(100)
        m = page.locator("#map-panel").bounding_box()
        r = page.locator("#results").bounding_box()
        overlap = not (m["y"] + m["height"] <= r["y"] + 1 or r["y"] + r["height"] <= m["y"] + 1
                       or m["x"] + m["width"] <= r["x"] + 1 or r["x"] + r["width"] <= m["x"] + 1)
        assert not overlap, f"map panel overlaps results at offset {y}"
    assert page.errors == []
