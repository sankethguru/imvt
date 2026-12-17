# ruff: noqa: E501
"""v0.17.2 one level control in the road card: "Level at this junction" (grade_sep), the ramp rows in a collapsed disclosure, the
"Also put <road> on the flyover?" prompt, the deck drawn over the junction, and Undo / Redo of every road-card edit (skipped without Playwright/Chromium)."""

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


SC = "window.__imvt.state.networks.baseline.junctions[0].scenario"
CARD = ".ime-card:not([hidden])"
UNDO = ".ime-toolbar [data-tip='Undo']"
REDO = ".ime-toolbar [data-tip='Redo']"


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
    pg.wait_for_function("window.__imvt && window.__imvt.ws.cores.baseline", timeout=15000)
    pg.click("#new-btn")
    pg.click("#blank4-btn")
    pg.wait_for_selector("#confirm-dlg[open], #fresh-dlg[open]")
    if pg.locator("#fresh-dlg[open]").count():
        pg.click("#fresh-save")
    else:
        pg.click("#confirm-ok")
    pg.wait_for_function("window.__imvt.ws.cores.baseline.geometry.arms.length === 4", timeout=8000)
    pg.wait_for_selector(".ime-toolbar [data-tip='Undo']", timeout=8000)
    yield pg
    pg.close()


def grade(pg, arm):
    return pg.evaluate(f"{SC}.approaches.find((a) => a.id === '{arm}').grade_sep")


def levels(pg, arm):
    return pg.evaluate(f"(() => {{ const a = {SC}.approaches.find((x) => x.id === '{arm}'); return [a.level, a.level_to]; }})()")


def select(pg, arm):
    pg.evaluate(f"window.__imvt.ws.editors.baseline.select('{arm}')")
    pg.wait_for_selector(CARD)


def test_one_level_row_and_ramp_rows_hidden_until_disclosure_opened(page):
    select(page, "N")
    assert page.locator(f"{CARD} [aria-label='Level at this junction']").is_visible()
    assert page.locator(f"{CARD} [aria-label='Through lanes']").count() == 0
    # the level control is first, the ramp rows are inside a closed disclosure
    assert page.evaluate("document.querySelector('.ime-card .ime-ramp').open") is False
    assert not page.locator(f"{CARD} [aria-label='Starts at (junction end)']").is_visible()
    assert not page.locator(f"{CARD} [aria-label='Ends at (far end)']").is_visible()
    assert page.locator(f"{CARD} .ime-level").count() == 2
    page.locator(f"{CARD} .ime-ramp > summary").click()
    assert page.locator(f"{CARD} [aria-label='Starts at (junction end)']").is_visible()
    page.locator(f"{CARD} [aria-label='Ends at (far end)'] [data-val='flyover']").click()
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').level_to === 'flyover'")
    # a road that already has a ramp opens the disclosure by itself
    select(page, "E")
    assert page.evaluate("document.querySelector('.ime-card .ime-ramp').open") is False
    select(page, "N")
    assert page.evaluate("document.querySelector('.ime-card .ime-ramp').open") is True
    assert not page.errors


def test_flyover_prompt_puts_opposite_road_on_it_and_undo_reverts_both(page):
    select(page, "N")
    page.locator(f"{CARD} .ime-grade [data-val='flyover']").click()
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').grade_sep === 'flyover'")
    ask = page.locator(f"{CARD} .ime-grade-ask")
    assert ask.is_visible()
    assert "Also put" in ask.inner_text() and "flyover" in ask.inner_text()
    assert levels(page, "N") == ["ground", None], "the main road itself stays level: only its through lanes go over"
    page.locator(f"{CARD} [data-action='grade-partner-yes']").click()
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'S').grade_sep === 'flyover'")
    assert grade(page, "E") == "none" and grade(page, "W") == "none"
    assert not page.locator(f"{CARD} .ime-grade-ask").is_visible()
    # a flyover deck is drawn over the junction, and it runs from N to S
    page.wait_for_selector(".imvt-gs.imvt-lv-deck", state="attached", timeout=5000)
    assert page.locator(".imvt-gs.imvt-lv-shadow").count() >= 1
    # one Undo reverts both roads; Redo brings both back
    page.locator(UNDO).dispatch_event("click")
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').grade_sep === 'none' && {SC}.approaches.find((a) => a.id === 'S').grade_sep === 'none'")
    assert page.locator(".imvt-gs.imvt-lv-deck").count() == 0
    assert not page.locator(REDO).is_disabled()
    page.locator(REDO).dispatch_event("click")
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').grade_sep === 'flyover' && {SC}.approaches.find((a) => a.id === 'S').grade_sep === 'flyover'")
    assert not page.errors


def test_prompt_no_leaves_the_opposite_road_alone(page):
    select(page, "N")
    page.locator(f"{CARD} .ime-grade [data-val='flyover']").click()
    page.locator(f"{CARD} [data-action='grade-partner-no']").click()
    assert not page.locator(f"{CARD} .ime-grade-ask").is_visible()
    assert grade(page, "N") == "flyover" and grade(page, "S") == "none"
    assert not page.errors


def test_level_edits_undo_and_redo_from_the_buttons_and_the_keyboard(page):
    select(page, "N")
    page.locator(f"{CARD} .ime-ramp > summary").click()
    page.locator(f"{CARD} [aria-label='Starts at (junction end)'] [data-val='flyover']").click()
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').level === 'flyover'")
    assert not page.locator(UNDO).is_disabled()
    page.locator(UNDO).dispatch_event("click")                      # toolbar Undo
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').level === 'ground'")
    assert not page.locator(REDO).is_disabled()
    page.locator(REDO).dispatch_event("click")
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').level === 'flyover'")
    # Ctrl+Z with the focus still on a button of the road card (the card sits outside the map)
    page.locator(f"{CARD} [aria-label='Ends at (far end)'] [data-val='underpass']").click()
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').level_to === 'underpass'")
    page.keyboard.press("Control+z")
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').level_to === 'ground'")
    page.keyboard.press("Control+Shift+z")
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').level_to === 'underpass'")
    # grade_sep too
    page.locator(f"{CARD} .ime-grade [data-val='underpass']").click()
    page.locator(f"{CARD} [data-action='grade-partner-no']").click()
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').grade_sep === 'underpass'")
    page.keyboard.press("Control+z")
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').grade_sep === 'none'")
    assert not page.errors


def test_through_traffic_on_a_flyover_rides_the_flyover_pane(page):
    select(page, "N")
    page.locator(f"{CARD} .ime-grade [data-val='flyover']").click()
    page.locator(f"{CARD} [data-action='grade-partner-yes']").click()
    page.wait_for_selector(".imvt-gs.imvt-lv-deck", state="attached", timeout=5000)
    # the flyover vehicle canvas lives in its own pane above the deck pane and the ground traffic
    zs = page.evaluate("Object.fromEntries(['imvt-sim', 'imvt-deck', 'imvt-sim-fly'].map((n) => [n, +window.__imvt.ws.maps.baseline.getPane(n).style.zIndex]))")
    assert zs["imvt-sim"] < zs["imvt-deck"] < zs["imvt-sim-fly"]
    page.wait_for_function("window.__imvt.ws.cores.baseline.stats().inNetwork > 0", timeout=15000)
    assert page.locator("#map .leaflet-imvt-sim-fly-pane canvas").count() == 1
    assert not page.errors
