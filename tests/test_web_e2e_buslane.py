# ruff: noqa: E501
"""v0.10 bus lane end to end (skipped without Playwright/Chromium): road panel section, red lane on the map, draggable
blue handles, the sim keeping other traffic out, and the "Avg delay" tiles for buses and other traffic."""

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


def arm_state(pg, road, key="bus_lane"):
    return pg.evaluate(f"window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === {json.dumps(road)})[{json.dumps(key)}]")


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
    pg.close()


def three_lanes_with_bus_lane(pg, road="W"):
    select_road(pg, road)
    pg.click(".ime-card .ime-step[aria-label='Lanes in: more']")
    pg.locator('.ime-card [data-field="bus_lane"]').check(force=True)
    pg.wait_for_function(f"window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === '{road}').bus_lane !== null")


# canvas pixels close to the bus red (#B23A33) on the sim layer
RED_PIXELS = """() => { let n = 0; for (const c of document.querySelectorAll('#map canvas')) { const x = c.getContext('2d'); if (!x) continue;
  const d = x.getImageData(0, 0, c.width, c.height).data; for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - 178) < 22 && Math.abs(d[i + 1] - 58) < 22 && Math.abs(d[i + 2] - 51) < 22 && d[i + 3] > 200) n++; } return n; }"""


def test_bus_lane_section_is_disabled_with_a_reason_on_a_one_lane_road(page):
    select_road(page, "W")
    page.click(".ime-card .ime-step[aria-label='Lanes in: fewer']")
    box = page.locator(".ime-card .bus-card")
    assert box.is_visible()
    assert page.locator('.ime-card [data-field="bus_lane"]').is_disabled()
    assert "at least 2 entry lanes" in box.inner_text()
    assert arm_state(page, "W") is None


def test_bus_lane_on_draws_a_red_lane_and_two_handles_and_the_fields_round_trip(page):
    three_lanes_with_bus_lane(page)
    assert arm_state(page, "W") == {"start_m": None, "end_m": 30, "compliance": 0.7}
    card = page.locator(".ime-card .bus-card")
    assert "Kerbside lane · buses only · same signals as everyone" in card.inner_text()
    assert "Obeyed by other traffic" in card.inner_text() and "70%" in card.inner_text()
    assert "About 3 in 10 other vehicles drive in it anyway" in card.inner_text()
    page.wait_for_timeout(400)
    assert page.locator("path.bus-lane-fill").count() == 1  # the editor layer paints the lane red
    assert page.evaluate(RED_PIXELS) > 200  # and so does the sim canvas
    assert page.locator(".bus-handle").count() == 2
    # part of the road, typed distances
    card.get_by_role("button", name="Part of the road").click()
    assert arm_state(page, "W")["start_m"] == 120  # the road is 120 m long: 290 clamps to the road
    page.locator('.ime-card [data-field="bus_start_m"]').fill("100")
    page.locator('.ime-card [data-field="bus_start_m"]').evaluate("e => e.dispatchEvent(new Event('change', { bubbles: true }))")
    page.locator('.ime-card [data-field="bus_end_m"]').fill("40")
    page.locator('.ime-card [data-field="bus_end_m"]').evaluate("e => e.dispatchEvent(new Event('change', { bubbles: true }))")
    assert arm_state(page, "W") == {"start_m": 100, "end_m": 40, "compliance": 0.7}
    assert "The last 40 m stay open" in card.inner_text()
    # compliance slider
    page.locator('.ime-card [data-field="bus_compliance"]').fill("100")
    assert arm_state(page, "W")["compliance"] == 1
    assert "Other vehicles keep out" in card.inner_text()
    # reselecting shows what is stored; whole road again; off clears it
    select_road(page, "N")
    select_road(page, "W")
    assert page.locator('.ime-card [data-field="bus_start_m"]').input_value() == "100"
    page.locator(".ime-card .bus-card").get_by_role("button", name="Whole road").click()
    assert arm_state(page, "W")["start_m"] is None
    page.locator('.ime-card [data-field="bus_lane"]').uncheck(force=True)
    page.wait_for_function("window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'W').bus_lane === null")
    assert page.locator(".bus-handle").count() == 0
    assert page.locator("path.bus-lane-fill").count() == 0
    assert page.errors == []


def test_bus_lane_handles_drag_along_the_road_and_arrow_keys_nudge_one_metre(page):
    three_lanes_with_bus_lane(page)
    page.locator(".ime-card .bus-card").get_by_role("button", name="Part of the road").click()
    page.wait_for_timeout(300)
    end = page.locator('.bus-handle[data-which="end"]')
    start0 = arm_state(page, "W")
    box = end.bounding_box()
    cx, cy = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
    # W runs west-east on screen: the stop line is to the right of the road; dragging left moves the end further from the junction
    page.mouse.move(cx, cy)
    page.mouse.down()
    page.mouse.move(cx - 25, cy, steps=6)
    page.mouse.move(cx - 50, cy, steps=6)
    page.mouse.up()
    page.wait_for_timeout(300)
    moved = arm_state(page, "W")
    assert moved["end_m"] > start0["end_m"], (start0, moved)
    assert float(moved["end_m"]).is_integer()  # 1 m snap
    # keyboard: focus the start handle, arrows nudge 1 m (towards the far end with Right / Up)
    start = page.locator('.bus-handle[data-which="start"]')
    before = arm_state(page, "W")["start_m"]
    start.focus()
    page.keyboard.press("ArrowLeft")
    page.keyboard.press("ArrowLeft")
    page.keyboard.press("ArrowRight")
    assert arm_state(page, "W")["start_m"] == before - 1
    assert page.evaluate("document.activeElement.classList.contains('bus-handle')")  # focus stays on the handle
    # the road itself was not turned by the arrow keys
    assert arm_state(page, "W", "bearing_deg") == 270
    assert page.errors == []


def test_sim_keeps_other_traffic_out_of_the_bus_lane_and_the_strip_shows_bus_and_other_delay(page):
    three_lanes_with_bus_lane(page)
    page.locator('.ime-card [data-field="bus_compliance"]').fill("100")
    page.wait_for_timeout(900)  # the sim rebuilds (debounced) after an edit
    page.evaluate("window.__imvt.ws.cores.baseline.advance(420)")
    stray = page.evaluate("""() => { const c = window.__imvt.ws.cores.baseline; let n = 0, buses = 0;
      for (const v of c.sim.vehicles) { if (v.from !== 'W' || v.region !== 0) continue; const d = v.m.stopS - v.s;
        if (v.type === 'bus') { if (v.lane === 0) buses++; } else if (v.lane === 0 && d > 30) n++; } return { n, buses }; }""")
    assert stray["n"] == 0
    page.wait_for_selector("#metrics-baseline .bus-tile:not([hidden])")
    assert "AVG DELAY · BUSES" in page.inner_text("#metrics-baseline").upper().replace("\n", " ")
    assert "AVG DELAY · OTHER TRAFFIC" in page.inner_text("#metrics-baseline").upper().replace("\n", " ")
    page.wait_for_function("window.__imvt.ws.cores.baseline.stats().busCount > 0")
    st = page.evaluate("window.__imvt.ws.cores.baseline.stats()")
    assert st["bus_delay_s"] is not None and st["other_delay_s"] is not None
    page.wait_for_function("document.querySelector('#metrics-baseline [data-v=\"bd\"]').textContent !== '\u2013'")
    assert page.errors == []


def test_numbers_panel_lists_bus_and_other_delay(page):
    three_lanes_with_bus_lane(page)
    page.evaluate("document.getElementById('numbers').open = true")
    page.locator("#numbers button", has_text="Run").first.click()
    page.wait_for_selector("#results:not([hidden]) .cards", timeout=15000)
    titles = page.locator("#results .card h4").all_inner_texts()
    titles = [t.upper() for t in titles]
    assert "AVG DELAY · BUSES" in titles and "AVG DELAY · OTHER TRAFFIC" in titles
    assert page.errors == []
