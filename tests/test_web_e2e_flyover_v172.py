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


def set_grade(pg, arm, mode):
    """v0.18: the road card no longer offers grade_sep; this loads an older file's setting (through lanes over / under the junction)."""
    pg.evaluate(
        """async ([arm, mode]) => { const E = await import('/static/js/scenario-edit.js'); const I = window.__imvt; const j = I.state.networks.baseline.junctions[0];
          j.scenario = E.setGradeSep(j.scenario, arm, mode); I.networkChanged('baseline'); }""",
        [arm, mode],
    )
    pg.wait_for_function(f"{SC}.approaches.find((a) => a.id === '{arm}').grade_sep === '{mode}'")


def select(pg, arm):
    pg.evaluate(f"window.__imvt.ws.editors.baseline.select('{arm}')")
    pg.wait_for_selector(CARD)


def test_no_level_at_this_junction_control_and_ramp_rows_hidden_until_disclosure_opened(page):
    select(page, "N")
    assert page.locator(f"{CARD} [aria-label='Level at this junction']").count() == 0
    assert page.locator(f"{CARD} .ime-grade, {CARD} .ime-grade-ask").count() == 0
    assert page.locator(f"{CARD} .ime-grade-note").is_hidden(), "no note on a road without grade_sep"
    assert page.evaluate("document.querySelector('.ime-card .ime-ramp').open") is False
    assert not page.locator(f"{CARD} [aria-label='Starts at (junction end)']").is_visible()
    assert not page.locator(f"{CARD} [aria-label='Ends at (far end)']").is_visible()
    assert page.locator(f"{CARD} .ime-level").count() == 2
    page.locator(f"{CARD} .ime-ramp > summary").click()
    assert page.locator(f"{CARD} [aria-label='Starts at (junction end)']").is_visible()
    assert page.locator(f"{CARD} [aria-label='Starts at (junction end)'] [data-val]").count() == 5
    page.locator(f"{CARD} [aria-label='Ends at (far end)'] [data-val='flyover']").click()
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').level_to === 'flyover'")
    # a road that already has a ramp opens the disclosure by itself
    select(page, "E")
    assert page.evaluate("document.querySelector('.ime-card .ime-ramp').open") is False
    select(page, "N")
    assert page.evaluate("document.querySelector('.ime-card .ime-ramp').open") is True
    assert not page.errors


def test_old_grade_sep_shows_a_note_with_remove_and_undo_reverts(page):
    set_grade(page, "N", "flyover")
    set_grade(page, "S", "flyover")
    select(page, "N")
    note = page.locator(f"{CARD} .ime-grade-note")
    assert note.is_visible() and "older file" in note.inner_text()
    assert levels(page, "N") == ["ground", None], "the main road itself stays level: only its through lanes go over"
    # the old flyover deck is still drawn over the junction, and it runs from N to S
    page.wait_for_selector(".imvt-gs.imvt-lv-deck", state="attached", timeout=5000)
    assert page.locator(".imvt-gs.imvt-lv-shadow").count() >= 1
    page.locator(f"{CARD} [data-action='grade-remove']").click()
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').grade_sep === 'none'")
    assert grade(page, "S") == "flyover"
    assert not page.locator(f"{CARD} .ime-grade-note").is_visible()
    page.locator(UNDO).dispatch_event("click")
    page.wait_for_function(f"{SC}.approaches.find((a) => a.id === 'N').grade_sep === 'flyover'")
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
    assert not page.errors


def test_through_traffic_on_a_flyover_rides_the_flyover_pane(page):
    set_grade(page, "N", "flyover")
    set_grade(page, "S", "flyover")
    page.wait_for_selector(".imvt-gs.imvt-lv-deck", state="attached", timeout=5000)
    # the flyover vehicle canvas lives in its own pane above the deck pane and the ground traffic
    zs = page.evaluate("Object.fromEntries(['imvt-sim', 'imvt-deck', 'imvt-sim-fly'].map((n) => [n, +window.__imvt.ws.maps.baseline.getPane(n).style.zIndex]))")
    assert zs["imvt-sim"] < zs["imvt-deck"] < zs["imvt-sim-fly"]
    page.wait_for_function("window.__imvt.ws.cores.baseline.stats().inNetwork > 0", timeout=15000)
    assert page.locator("#map .leaflet-imvt-sim-fly-pane canvas").count() == 1
    assert not page.errors
