# ruff: noqa: E501
"""End-to-end browser test of the static frontend (skipped without Playwright/Chromium).

v0.3: the map is the workspace. The demo junction loads by itself and its vehicles animate on the map without pressing
Compare; roads are edited on the map; the tables live under "Advanced table editor"; numbers under "Numbers".
"""

from __future__ import annotations

import json
import socket
import struct
import threading
import time
import zlib
from urllib.parse import parse_qs, urlparse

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
    """Tiles are unreachable in the sandbox (and in CI): abort them so the map shows its blueprint background."""
    pg.route("**/tile.openstreetmap.org/**", lambda r: r.abort())
    pg.route("**/*arcgisonline*/**", lambda r: r.abort())


def wait_sim(pg, timeout=15000):
    """The demo junction loads by itself; wait for the sim layer canvas and traffic on the road."""
    pg.wait_for_selector("#map .imvt-sim-canvas", state="attached", timeout=timeout)
    pg.wait_for_function(
        "window.__imvt && window.__imvt.ws.cores.baseline && window.__imvt.ws.cores.baseline.stats().inNetwork > 0",
        timeout=timeout,
    )


# hash of a canvas' pixels (sampled) so we can tell whether it changed between two moments
CANVAS_HASH = """(sel) => { const c = document.querySelector(sel); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
  let h = 0; for (let i = 0; i < d.length; i += 97) h = (h * 31 + d[i]) | 0; return h; }"""


def canvas_changes(pg, sel, wait_ms=1200):
    a = pg.evaluate(CANVAS_HASH, sel)
    pg.wait_for_timeout(wait_ms)
    return a != pg.evaluate(CANVAS_HASH, sel)


def open_advanced(pg):
    pg.evaluate("document.getElementById('advanced').open = true")
    pg.wait_for_selector("#editor table")


def n_arms(pg, design="baseline"):
    return pg.evaluate(f"window.__imvt.ws.cores.{design}.geometry.arms.length")


def wait_arms(pg, n, design="baseline"):
    pg.wait_for_function(f"window.__imvt.ws.cores.{design}.geometry.arms.length === {n}", timeout=5000)


def select_road(pg, road, pane="baseline"):
    pg.evaluate(f"window.__imvt.ws.editors.{pane}.select({json.dumps(road)})")
    pg.wait_for_selector(".ime-card:not([hidden])")


@pytest.fixture()
def page(browser, base_url):
    pg = browser.new_page(viewport={"width": 1280, "height": 900})
    pg.errors = []
    pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    wait_sim(pg)
    yield pg
    pg.close()


def _fill_volumes(page):
    inputs = page.locator("#editor input[aria-label*='Volume']:not([disabled])")
    n = inputs.count()
    assert n > 0
    for i in range(n):
        inputs.nth(i).fill(str([200, 600, 150][i % 3]))
    return n


def _png_bytes(w=64, h=48):
    """A tiny valid RGB PNG (a gradient), built without PIL."""
    raw = b"".join(b"\x00" + bytes(v for x in range(w) for v in (x * 4 % 256, y * 5 % 256, 128)) for y in range(h))

    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


# ---------------------------------------------------------------- the hero: vehicles animate on the map


def test_demo_junction_animates_without_compare(page, tmp_path):
    assert page.locator("#results").is_hidden()  # Compare was never pressed
    assert canvas_changes(page, "#map .imvt-sim-canvas"), "vehicles did not move on the map"
    box = page.locator("#map").bounding_box()
    assert box["height"] >= 0.6 * 900 - 8, f"map is {box['height']}px tall"
    assert box["width"] > 1100  # full width
    assert page.locator("#metrics-baseline .m-tile").count() == 4
    assert int(page.locator("#metrics-baseline [data-v=q]").inner_text()) >= 0
    # pause / play from the bar
    page.click("#play-btn")
    assert not canvas_changes(page, "#map .imvt-sim-canvas", 600)
    page.click("#play-btn")
    assert canvas_changes(page, "#map .imvt-sim-canvas")
    page.screenshot(path="/tmp/v03-workspace-1280.png")
    assert page.errors == []


def test_sim_bar_controls(page):
    page.click("#simbar [data-speed='5']")
    assert page.evaluate("window.__imvt.ws.cores.baseline.clock.speed") == 5
    page.locator("#demand-range").fill("1.5")
    assert page.evaluate("window.__imvt.ws.cores.baseline.clock.demand") == 1.5
    page.locator("#tw-range").fill("30")
    assert abs(page.evaluate("window.__imvt.ws.cores.baseline.sim.getTwoWheelerShare()") - 0.3) < 1e-9
    page.locator("#opacity-range").fill("0.5")
    assert page.evaluate("window.__imvt.ws.layers.baseline.getAsphaltOpacity()") == 0.5
    assert page.errors == []


def test_lane_discipline_presets_and_split(page):
    """v0.4: Strict / Moderate / Chaotic per design, stored in the scenario, applied live (no sim rebuild) and A and B can differ."""
    page.evaluate("document.getElementById('simbar').classList.add('tune-open')")
    rebuilds = page.evaluate("window.__imvt.ws.cores.baseline.rebuilds")
    page.locator("#ld-range-baseline").fill("0.5")
    assert page.evaluate("window.__imvt.state.scenarios.baseline.lane_discipline") == 0.5
    assert page.evaluate("window.__imvt.ws.cores.baseline.sim.getLaneDiscipline()") == 0.5
    page.click('.ld-row[data-design="baseline"] [data-ld="1"]')
    assert page.evaluate("window.__imvt.ws.cores.baseline.sim.getLaneDiscipline()") == 1
    assert page.evaluate("window.__imvt.ws.cores.baseline.rebuilds") == rebuilds, "lane discipline must not rebuild the sim"
    page.check("#split-toggle", force=True)
    page.wait_for_selector("#map-b .imvt-sim-canvas", state="attached")
    assert page.locator('.ld-row[data-design="proposed"]').is_visible()
    page.click('.ld-row[data-design="proposed"] [data-ld="0"]')
    assert page.evaluate("window.__imvt.state.scenarios.proposed.lane_discipline") == 0
    assert page.evaluate("window.__imvt.ws.cores.proposed.sim.getLaneDiscipline()") == 0
    assert page.evaluate("window.__imvt.ws.cores.baseline.sim.getLaneDiscipline()") == 1, "Design A is unchanged"
    page.click("#simbar [data-speed='10']")
    assert canvas_changes(page, "#map .imvt-sim-canvas")
    assert canvas_changes(page, "#map-b .imvt-sim-canvas")
    # both designs keep flowing and the chaotic one spreads vehicles across the carriageway
    page.wait_for_timeout(3000)
    st = page.evaluate("window.__imvt.ws.cores.proposed.stats().exited")
    assert st > 0
    page.screenshot(path="/tmp/v04-chaos-split-e2e.png")
    assert page.errors == []


@pytest.mark.parametrize("arms", [4, 3])
def test_blank_template_compare(page, arms, tmp_path):
    page.click(f"#blank{arms}-btn")
    page.wait_for_function(f"window.__imvt.ws.cores.baseline.geometry.arms.length === {arms}")
    open_advanced(page)
    # leaflet is vendored, not loaded from a CDN
    assert page.evaluate("typeof L") == "object"
    free_left = page.locator("#editor input[aria-label*='Free left']")
    assert free_left.count() >= arms - 1
    assert free_left.first.is_visible()
    box = free_left.first.bounding_box()
    wrap = page.locator("#editor .table-wrap").first.bounding_box()
    assert box["x"] + box["width"] <= wrap["x"] + wrap["width"] + 1  # not clipped
    assert page.locator("#editor input[aria-label*='Volume'][disabled]").count() > 0
    _fill_volumes(page)
    page.click("#copy-btn")
    page.click("#tab-proposed")
    page.check("#editor input[aria-label*='Auto timing']")
    page.click("#compare-btn")
    page.wait_for_selector("#results:not([hidden])", timeout=15000)
    assert page.locator("#numbers").evaluate("e => e.open")
    assert "LOS" in page.inner_text("#results")
    assert page.locator("#results .card").count() == 5
    assert page.locator("#status.error").count() == 0
    assert page.locator("#rtab-sim").count() == 0  # the map is the sim: no Live simulation tab
    page.screenshot(path=str(tmp_path / f"results-{arms}.png"), full_page=True)
    assert page.errors == []


def test_estimated_volumes_badge_links_to_table(page):
    badge = page.locator("#est-badge")
    assert badge.is_visible() and "Estimated volumes" in badge.inner_text()
    assert not page.locator("#advanced").evaluate("e => e.open")
    badge.click()
    assert page.locator("#advanced").evaluate("e => e.open")
    page.wait_for_selector("#volumes")
    assert page.locator("#editor .src-badge.est").count() > 0
    # entering a count turns that row into a counted volume
    first = page.locator("#editor input[aria-label*='Volume']:not([disabled])").first
    first.fill("333")
    assert page.evaluate("window.__imvt.state.scenarios.baseline.movements.filter(m => m.volume_source === 'counted').length") == 1
    assert page.errors == []


# ---------------------------------------------------------------- editing on the map updates the sim


def test_delete_road_on_map_updates_sim(page):
    assert n_arms(page) == 4
    select_road(page, "N")
    page.click(".ime-delete")
    wait_arms(page, 3)
    assert page.evaluate("window.__imvt.state.scenarios.baseline.approaches.map(a => a.id).join('')") == "ESW"
    assert page.evaluate("window.__imvt.state.scenarios.baseline.movements.every(m => m.from_approach !== 'N')")
    assert canvas_changes(page, "#map .imvt-sim-canvas"), "sim stopped after deleting a road"
    # autosaved and propagated to the table editor
    saved = page.evaluate("JSON.parse(localStorage.getItem('imvt.state.v1')).scenarios.baseline.approaches.length")
    assert saved == 3
    open_advanced(page)
    assert page.locator("#editor table").first.locator("tbody tr").count() == 3
    assert page.errors == []
    page.screenshot(path="/tmp/v03-after-delete-1280.png")


def test_add_road_on_map(page):
    page.evaluate("window.__imvt.ws.editors.baseline.setTool('add')")
    box = page.locator("#map").bounding_box()
    # the junction is centred on the map: click up-right of it to add a road at ~45 degrees
    page.mouse.click(box["x"] + box["width"] / 2 + 150, box["y"] + box["height"] / 2 - 150)
    wait_arms(page, 5)
    ids = page.evaluate("window.__imvt.state.scenarios.baseline.approaches.map(a => a.id)")
    assert "NE" in ids
    # new road got movements with (estimated) volumes and a phase
    mv = page.evaluate("window.__imvt.state.scenarios.baseline.movements.filter(m => m.from_approach === 'NE')")
    assert len(mv) >= 2 and all(m["volume_vph"] > 0 for m in mv)
    assert canvas_changes(page, "#map .imvt-sim-canvas")
    assert page.errors == []


def test_divider_three_metres(page):
    select_road(page, "E")
    v0 = page.evaluate("window.__imvt.ws.cores.baseline.geomVersion")
    page.click(".ime-seg[data-val='3']")
    page.wait_for_function(f"window.__imvt.ws.cores.baseline.geomVersion > {v0}", timeout=5000)
    assert page.evaluate("window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'E').median_m") == 3
    assert page.evaluate("Array.isArray(window.__imvt.ws.cores.baseline.geometry.arms.find(a => a.id === 'E').median)")
    assert canvas_changes(page, "#map .imvt-sim-canvas")
    open_advanced(page)
    assert page.locator("#editor input[aria-label*='Median'][aria-label*='approach E']").input_value() == "3"
    assert page.errors == []


def test_table_edit_reaches_map_and_sim(page):
    open_advanced(page)
    v0 = page.evaluate("window.__imvt.ws.cores.baseline.geomVersion")
    page.locator("#editor input[aria-label='Entry lanes, approach N']").fill("3")
    page.wait_for_function(f"window.__imvt.ws.cores.baseline.geomVersion > {v0}", timeout=5000)
    assert page.evaluate("window.__imvt.ws.cores.baseline.geometry.arms.find(a => a.id === 'N').entry.length") == 3
    assert page.errors == []


def test_map_edit_reaches_table(page):
    open_advanced(page)
    select_road(page, "S")
    page.click(".ime-stepper >> nth=0 >> button >> nth=1")  # lanes in: +
    page.wait_for_function("window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'S').lanes === 3")
    assert page.locator("#editor input[aria-label='Entry lanes, approach S']").input_value() == "3"
    assert page.errors == []


def test_stale_banner_after_edit(page):
    page.click("#compare-btn")
    page.wait_for_selector("#results:not([hidden])", timeout=15000)
    assert page.locator("#stale-banner").is_hidden()
    select_road(page, "N")
    page.click(".ime-delete")  # a map edit
    page.wait_for_selector("#stale-banner:not([hidden])")
    assert page.locator("#results .card").count() == 5  # results kept
    assert page.errors == []


# ---------------------------------------------------------------- designs, split view, headline


def test_split_view_two_canvases_animate(page):
    assert page.locator(".imvt-sim-canvas").count() == 1
    page.check("#split-toggle", force=True)
    page.wait_for_selector("#map-b .imvt-sim-canvas", state="attached")
    assert page.locator(".imvt-sim-canvas").count() == 2
    assert page.locator("#pane-proposed").is_visible()
    assert canvas_changes(page, "#map .imvt-sim-canvas")
    assert canvas_changes(page, "#map-b .imvt-sim-canvas")
    # one clock, synchronised views
    assert page.evaluate("window.__imvt.ws.cores.baseline.clock === window.__imvt.ws.cores.proposed.clock")
    page.evaluate("window.__imvt.ws.maps.baseline.panBy([60, 20], {animate: false})")
    same = page.evaluate("""(() => { const a = window.__imvt.ws.maps.baseline, b = window.__imvt.ws.maps.proposed;
        return Math.abs(a.getCenter().lat - b.getCenter().lat) < 1e-9 && Math.abs(a.getCenter().lng - b.getCenter().lng) < 1e-9 && a.getZoom() === b.getZoom(); })()""")
    assert same, "split maps are not synced"
    page.screenshot(path="/tmp/v03-split-1280.png")
    # editing Design B on the right map changes only Design B
    select_road(page, "N", pane="proposed")
    page.locator("#map-b").locator("xpath=.//*[contains(@class,'ime-delete')]").click()
    wait_arms(page, 3, "proposed")
    assert n_arms(page, "baseline") == 4
    assert page.evaluate("window.__imvt.state.active") == "proposed"
    page.uncheck("#split-toggle", force=True)
    assert page.locator("#pane-proposed").is_hidden()
    assert page.errors == []


def test_b_vs_a_headline(page):
    page.click("#tab-proposed")
    assert "same as Design A" in page.inner_text("#headline")  # identical designs
    select_road(page, "N")
    page.click(".ime-delete")  # Design B loses its north road
    wait_arms(page, 3, "proposed")
    assert n_arms(page, "baseline") == 4
    page.click("#simbar [data-speed='10']")
    page.wait_for_function("document.querySelector('#headline .hl-t').textContent.startsWith('Design B:')", timeout=25000)
    text = page.inner_text("#headline .hl-t")
    assert "queues" in text or "delay" in text
    assert page.errors == []


def test_design_tabs_switch_the_map(page):
    page.click("#tab-proposed")
    assert page.evaluate("window.__imvt.ws.layers.baseline.core === window.__imvt.ws.cores.proposed")
    assert "Design B" in page.inner_text("#metrics-baseline")
    page.click("#tab-baseline")
    assert page.evaluate("window.__imvt.ws.layers.baseline.core === window.__imvt.ws.cores.baseline")
    assert canvas_changes(page, "#map .imvt-sim-canvas")
    assert page.errors == []


def test_my_image_overlay(page, tmp_path):
    png = tmp_path / "plan.png"
    png.write_bytes(_png_bytes())
    page.locator("input[type=file][accept='image/png,image/jpeg']").first.set_input_files(str(png))
    page.wait_for_selector("#map img.ime-img", state="attached")
    assert page.locator(".ime-imgctl").is_visible()
    assert page.locator("#map img.ime-img").evaluate("i => i.naturalWidth") == 64
    # the sim canvas sits above the image so vehicles stay visible over it
    z = page.evaluate("""(() => { const z = (s) => +getComputedStyle(document.querySelector(s)).zIndex;
        return [z('.leaflet-imvt-image-pane'), z('.leaflet-imvt-sim-pane')]; })()""")
    assert z[0] < z[1], z
    assert canvas_changes(page, "#map .imvt-sim-canvas")
    page.screenshot(path="/tmp/v03-image-1280.png")
    assert page.errors == []


# ---------------------------------------------------------------- existing behaviour kept


def test_preview_updates_and_phase_stepper(page):
    open_advanced(page)
    page.wait_for_selector("#junction-preview svg")
    svg = page.locator("#junction-preview svg")
    assert svg.locator("path").count() > 50
    before = page.inner_html("#junction-preview svg")
    page.locator("#editor input[aria-label='Entry lanes, approach N']").fill("4")
    page.wait_for_timeout(200)
    assert page.inner_html("#junction-preview svg") != before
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


def _setup_compared(page):
    open_advanced(page)
    _fill_volumes(page)
    page.click("#copy-btn")
    page.click("#tab-proposed")
    page.check("#editor input[aria-label*='Flyover or underpass, N Through']")
    page.check("#editor input[aria-label*='Auto timing']")
    page.click("#compare-btn")
    page.wait_for_selector("#results:not([hidden])", timeout=15000)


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
    # the flyover shows up on the animated map too
    assert page.evaluate("window.__imvt.ws.cores.proposed.geometry.movements.some(m => m.gradeSeparated)")
    assert page.errors == []


def test_find_junction_offers_candidates(page):
    tpl = page.request.get(page.url + "api/template?arms=3").json()
    tpl["junction_name"] = "Nearest junction"
    tpl["lat"], tpl["lon"] = 12.9341, 77.6101
    cands = [
        {"lat": 12.9341, "lon": 77.6101, "arms": 3, "name": "Nearest junction", "distance_m": 4.0},
        {"lat": 12.9349, "lon": 77.6105, "arms": 4, "name": "Other junction", "distance_m": 96.0},
    ]
    seen = []
    def junction(route):
        # like the real endpoint: the scenario is centred on the requested point
        q = parse_qs(urlparse(route.request.url).query)
        seen.append(route.request.url)
        route.fulfill(json={**tpl, "lat": float(q["lat"][0]), "lon": float(q["lon"][0])})

    page.route("**/api/junction?*", junction)
    page.route("**/api/junctions?*", lambda r: r.fulfill(json=cands))
    page.fill("#locate-input", "12.9341, 77.6101")
    page.click("#locate-btn")
    page.click("#find-btn")
    page.wait_for_selector("#candidates:not([hidden])")
    assert "Not this one? Pick another" in page.inner_text("#candidates")
    assert page.locator("#candidates button").count() == 2
    assert page.locator("#candidates button[disabled]").count() == 1  # the one already shown
    wait_arms(page, 3)
    page.locator("#candidates button:not([disabled])").click()
    page.wait_for_function("window.__imvt.state.pin.lat === 12.9349")
    assert len(seen) == 2
    assert page.errors == []


def test_find_junction_without_candidates_endpoint(page):
    tpl = page.request.get(page.url + "api/template?arms=4").json()
    page.route("**/api/junction?*", lambda r: r.fulfill(json=tpl))
    page.route("**/api/junctions?*", lambda r: r.fulfill(status=404, json={"detail": "nope"}))
    page.fill("#locate-input", "12.93, 77.61")
    page.click("#locate-btn")
    page.click("#find-btn")
    page.wait_for_function("window.__imvt.state.pin.lat === 12.93")
    assert page.locator("#candidates").is_hidden()
    assert page.errors == []


def test_import_export_and_autosave(page, tmp_path):
    with page.expect_download() as dl:
        page.click("#export-btn")
    path = tmp_path / "x.json"
    dl.value.save_as(str(path))
    data = json.loads(path.read_text())
    assert len(data["baseline"]["approaches"]) == 4 and data["proposed"]["name"]
    data["baseline"]["approaches"] = data["baseline"]["approaches"][:3]
    data["baseline"]["movements"] = [m for m in data["baseline"]["movements"] if m["from_approach"] != "W"]
    data["baseline"]["control"]["phases"] = []
    path.write_text(json.dumps(data))
    page.set_input_files("#import-file", str(path))
    wait_arms(page, 3)
    page.reload()
    wait_sim(page)
    assert n_arms(page) == 3  # autosave restored the imported junction
    assert page.errors == []


def test_clear_saved_data(page):
    page.click("#reset-btn")
    page.wait_for_function("window.__imvt.ws.cores.baseline === null")
    assert page.locator("#empty-hint").is_visible()
    assert page.errors == []


# ---------------------------------------------------------------- mobile


def test_mobile_layout(browser, base_url):
    pg = browser.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2)
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    wait_sim(pg)
    assert pg.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
    m = pg.locator("#map").bounding_box()
    assert m["width"] > 330 and m["height"] >= 0.5 * 844
    assert m["y"] < 500  # the map is near the top, not below a wall of controls
    bar = pg.locator("#simbar").bounding_box()
    assert bar["x"] >= 0 and bar["x"] + bar["width"] <= 390 + 1
    assert canvas_changes(pg, "#map .imvt-sim-canvas")
    pg.screenshot(path="/tmp/v03-workspace-390.png")
    # Split view stacks the two maps
    pg.check("#split-toggle", force=True)
    pg.wait_for_selector("#map-b .imvt-sim-canvas", state="attached")
    a, b = pg.locator("#pane-baseline").bounding_box(), pg.locator("#pane-proposed").bounding_box()
    assert b["y"] >= a["y"] + a["height"] - 2, "panes are not stacked"
    assert abs(a["x"] - b["x"]) < 2
    assert pg.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
    assert canvas_changes(pg, "#map-b .imvt-sim-canvas")
    pg.screenshot(path="/tmp/v03-split-390.png", full_page=False)
    assert errors == []
    pg.close()


def test_mobile_results_tabs(browser, base_url):
    pg = browser.new_page(viewport={"width": 390, "height": 844})
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    wait_sim(pg)
    _setup_compared(pg)
    for tab in ("flow", "junction"):
        pg.click(f"#rtab-{tab}")
        pg.wait_for_timeout(500)
    assert pg.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
    assert errors == []
    pg.close()


# ---------------------------------------------------------------- real endpoints (no route mocks)


def test_real_template_endpoint_estimated_volumes_animate(page):
    page.click("#blank3-btn")
    page.wait_for_function("window.__imvt.ws.cores.baseline.geometry.arms.length === 3")
    server = page.request.get(page.url + "api/template?arms=3").json()
    got = page.evaluate("window.__imvt.state.scenarios.baseline.movements")
    assert [m["volume_vph"] for m in got] == [m["volume_vph"] for m in server["movements"]]  # nothing filled in client-side
    assert all(m["volume_source"] == "estimated" and m["volume_vph"] > 0 for m in got)
    page.wait_for_function("window.__imvt.ws.cores.baseline.stats().inNetwork > 0")
    assert canvas_changes(page, "#map .imvt-sim-canvas")
    assert page.errors == []


def test_real_junction_endpoints_with_osm_fixture(page, monkeypatch):
    from pathlib import Path

    from imvt import osm

    doc = json.loads((Path(__file__).parent / "fixtures" / "two_junctions.json").read_text())

    async def fake_fetch(lat, lon, radius_m=120, client=None):
        return doc

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    page.fill("#locate-input", "12.9716, 77.5946")
    page.click("#locate-btn")
    page.click("#find-btn")
    page.wait_for_selector("#candidates:not([hidden])")
    assert page.locator("#candidates button").count() == 2
    assert "Hosur Road" in page.inner_text("#candidates")
    page.wait_for_function("window.__imvt.state.scenarios.baseline.junction_name.includes('Hosur')")
    assert page.evaluate("window.__imvt.state.scenarios.baseline.movements.every(m => m.volume_source === 'estimated' && m.volume_vph > 0)")
    page.wait_for_function("window.__imvt.ws.cores.baseline.stats().inNetwork > 0")
    assert canvas_changes(page, "#map .imvt-sim-canvas")
    page.locator("#candidates button:not([disabled])").click()
    page.wait_for_function("window.__imvt.state.scenarios.baseline.junction_name.includes('Second')")
    assert page.errors == []


def test_my_image_overlay_mirrored_in_split_view(page, tmp_path):
    png = tmp_path / "plan.png"
    png.write_bytes(_png_bytes())
    page.locator("input[type=file][accept='image/png,image/jpeg']").first.set_input_files(str(png))
    page.wait_for_selector("#map img.ime-img", state="attached")
    page.check("#split-toggle", force=True)
    page.wait_for_selector("#map-b img.ime-img", state="attached")
    # transform changes on one map reach the other
    page.locator("#map .ime-imgctl input[aria-label='Opacity']").fill("0.35")
    page.wait_for_function("document.querySelector('#map-b img.ime-img').style.opacity === '0.35'")
    page.locator("#map-b .ime-imgctl input[aria-label='Rotation']").fill("30")
    page.wait_for_function("document.querySelector('#map img.ime-img').style.transform === 'rotate(30deg)'")
    # removing it removes both
    page.locator("#map .ime-imgctl button[aria-label='Remove image']").click()
    page.wait_for_function("!document.querySelector('#map-b img.ime-img') && !document.querySelector('#map img.ime-img')")
    assert page.errors == []


def test_mobile_edit_fab_and_road_stays_above_sheet(browser, base_url):
    pg = browser.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2)
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    wait_sim(pg)
    tb = pg.locator("#map .ime-toolbar[role=toolbar]")
    assert tb.locator(".ime-fab-btn").is_visible()
    assert tb.locator("button[title='Add a road: click the map where it should point']").is_hidden()
    box = tb.bounding_box()
    assert box["width"] < 120 and box["height"] < 64, box  # a single FAB, not a wall of buttons
    pg.screenshot(path="/tmp/v03-fab-390.png")
    tb.locator(".ime-fab-btn").click()
    assert tb.locator("button[title='Add a road: click the map where it should point']").is_visible()
    tb.locator(".ime-fab-btn").click()
    assert tb.locator("button[title='Add a road: click the map where it should point']").is_hidden()
    # select the south road: it must end up above the bottom sheet
    pg.evaluate("window.__imvt.ws.editors.baseline.select('S')")
    pg.wait_for_selector(".ime-card.ime-sheet:not([hidden])")
    y = pg.evaluate("""(() => { const m = window.__imvt.ws.maps.baseline, g = window.__imvt.ws.cores.baseline.geometry, sc = window.__imvt.state.scenarios.baseline;
        const a = g.arms.find(x => x.id === 'S'); const s = a.stopDist + 30;
        const pt = m.latLngToContainerPoint([sc.lat + (a.u[1] * s) / 111132, sc.lon + (a.u[0] * s) / (111412 * Math.cos(sc.lat * Math.PI / 180))]);
        const card = document.querySelector('.ime-card').getBoundingClientRect(), mb = m.getContainer().getBoundingClientRect();
        return { y: pt.y + mb.top, cardTop: card.top }; })()""")
    assert y["y"] < y["cardTop"] - 8, y
    pg.screenshot(path="/tmp/v03-sheet-390.png")
    assert errors == []
    pg.close()
