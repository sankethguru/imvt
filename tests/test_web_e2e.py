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
    pg.route("**/*.tile.openstreetmap.org/**", lambda r: r.abort())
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
    pg.route("**/*.tile.openstreetmap.org/**", lambda r: r.abort())
    pg.goto(base_url + "/")
    pg.click("#blank4-btn")
    pg.wait_for_selector("#editor table")
    assert pg.locator("#map-panel").bounding_box()["y"] < pg.locator("#editor-panel").bounding_box()["y"]
    assert pg.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
    pg.screenshot(path="/tmp/imvt-mobile.png", full_page=True)
    pg.close()
