# ruff: noqa: E501
"""End-to-end tests of the v0.10 signal plan editor (skipped without Playwright/Chromium)."""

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


def wait_sim(pg, timeout=15000):
    pg.wait_for_selector("#map .imvt-sim-canvas", state="attached", timeout=timeout)
    pg.wait_for_function(
        "window.__imvt && window.__imvt.ws.cores.baseline && window.__imvt.ws.cores.baseline.stats().inNetwork > 0", timeout=timeout
    )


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
    wait_sim(pg)
    yield pg
    pg.close()


def open_plan(pg):
    pg.click("#view-plan-btn")
    pg.wait_for_selector(".sp-grid")


def scenario(pg):
    return pg.evaluate("JSON.parse(JSON.stringify(window.__imvt.state.scenarios.baseline))")


def test_view_switch_swaps_map_and_plan(page):
    assert page.is_visible("#map")
    open_plan(page)
    assert not page.is_visible("#map")
    assert page.get_attribute("#view-plan-btn", "aria-pressed") == "true"
    page.click("#view-map-btn")
    assert page.is_visible("#map")
    assert not page.is_visible("#signal-plan")


def test_grid_has_a_button_per_cell_with_aria_labels(page):
    open_plan(page)
    sc = scenario(page)
    n_phases = len(sc["control"]["phases"])
    cells = page.locator("button.sp-cell")
    assert cells.count() >= n_phases * 8
    label = cells.first.get_attribute("aria-label")
    assert ", phase 1: " in label and label.split(": ")[-1].split(",")[0] in ("green", "red")
    assert page.locator(".sp-grid th[scope=col] input[type=number]").count() == n_phases


def test_toggle_cell_updates_scenario_preview_and_browser_sim(page):
    open_plan(page)
    sc = scenario(page)
    phase0 = {(m["from_approach"], m["turn"]) for m in sc["control"]["phases"][0]["movements"]}
    # a through movement that is red in phase 1
    target = next((a["id"], "through") for a in sc["approaches"] if (a["id"], "through") not in phase0)
    key = f"{target[0]}:through"
    btn = page.locator(f'button[data-fk="cell:{key}:0"]')
    assert btn.get_attribute("aria-pressed") == "false"
    btn.click()
    assert page.locator(f'button[data-fk="cell:{key}:0"]').get_attribute("aria-pressed") == "true"
    sc2 = scenario(page)
    assert {"from_approach": target[0], "turn": "through"} in sc2["control"]["phases"][0]["movements"]
    # the browser sim now shows green for that movement during phase 1
    page.evaluate("window.__imvt.ws.cores.baseline.flush()")
    seen = page.evaluate(
        """(key) => { const sim = window.__imvt.ws.cores.baseline.sim; let green = false;
          for (let i = 0; i < 4000 && !green; i++) { sim.step(0.25); if (sim.phaseIndex() === 0 && sim.phaseInfo().sub === 'green' && sim.signalState(key) === 'green') green = true; }
          return green; }""",
        key,
    )
    assert seen
    # the signal head lamp in the preview shows the same
    assert page.locator(f'[data-fk="lamp:{target[0]}:through"].green').count() == 1
    # undo restores the plan
    page.click('[data-fk="undo"]')
    assert {"from_approach": target[0], "turn": "through"} not in scenario(page)["control"]["phases"][0]["movements"]


def test_lamp_click_toggles_the_same_cell(page):
    open_plan(page)
    lamp = page.locator('.sp-lamp[role=button]').first
    key = lamp.get_attribute("data-fk").split("lamp:")[1]
    before = page.locator(f'button[data-fk="cell:{key}:0"]').get_attribute("aria-pressed")
    lamp.dispatch_event("click")
    after = page.locator(f'button[data-fk="cell:{key}:0"]').get_attribute("aria-pressed")
    assert before != after


def test_conflict_warning_outlines_cells_and_never_blocks(page):
    open_plan(page)
    # make two crossing straights green together in phase 1
    for road in ("N", "E"):
        btn = page.locator(f'button[data-fk="cell:{road}:through:0"]')
        if btn.get_attribute("aria-pressed") == "false":
            btn.click()
    assert page.locator(".sp-warn:not([hidden])").count() == 1
    assert "cross each other" in page.inner_text(".sp-warn")
    assert page.locator("button.sp-cell.conflict").count() >= 2
    # a warning only: the analytic engine still runs and repeats it in the numbers
    page.evaluate("document.getElementById('numbers').open = true")
    page.click("#evaluate-btn")
    page.wait_for_selector("#results:not([hidden])", timeout=15000)
    assert "Conflicting greens" in page.inner_text("#results")


def test_phase_menu_add_copy_move_delete_and_presets(page):
    open_plan(page)
    n0 = len(scenario(page)["control"]["phases"])
    page.click(".sp-add")
    assert len(scenario(page)["control"]["phases"]) == n0 + 1
    page.click('[data-fk="menu:0"]')
    page.click('[data-fk="mi:0:copy"]')
    assert len(scenario(page)["control"]["phases"]) == n0 + 2
    page.click('[data-fk="menu:1"]')
    page.click('[data-fk="mi:1:delete"]')
    assert len(scenario(page)["control"]["phases"]) == n0 + 1
    page.fill('[data-fk="green:0"]', "47")
    page.press('[data-fk="green:0"]', "Enter")
    assert scenario(page)["control"]["phases"][0]["green_s"] == 47
    page.select_option("#sp-preset", "opposite")
    page.click("#confirm-ok")
    page.wait_for_function("window.__imvt.state.scenarios.baseline.control.phases.length === 2")
    assert not page.errors


def test_non_signal_junction_shows_a_note_and_switch_button(page):
    page.evaluate("(() => { const sc = window.__imvt.state.scenarios.baseline; sc.control.type = 'roundabout'; })()")
    page.click("#view-plan-btn")
    page.wait_for_selector(".sp-note")
    page.click('[data-fk="make-signal"]')
    page.wait_for_selector(".sp-grid")
    assert scenario(page)["control"]["type"] == "signal"
    assert scenario(page)["control"]["phases"]


def test_advanced_editor_links_to_the_signal_plan(page):
    page.evaluate("document.getElementById('advanced').open = true")
    page.wait_for_selector("#edit-in-signal-plan")
    assert page.locator(".phase-moves").count() == 0
    page.click("#edit-in-signal-plan")
    page.wait_for_selector(".sp-grid")


def test_mobile_grid_scrolls_and_targets_are_big(browser, base_url):
    pg = browser.new_page(viewport={"width": 390, "height": 844})
    pg.route("**/tile.openstreetmap.org/**", lambda r: r.abort())
    pg.route("**/*arcgisonline*/**", lambda r: r.abort())
    pg.goto(base_url + "/?nodemo=1")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    wait_sim(pg)
    open_plan(pg)
    box = pg.locator("button.sp-cell").first.bounding_box()
    assert box["height"] >= 44
    assert pg.evaluate("(() => { const w = document.querySelector('.sp-grid-wrap'); return w.scrollWidth > w.clientWidth; })()")
    assert pg.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
    pg.close()
