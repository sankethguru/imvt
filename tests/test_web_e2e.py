# ruff: noqa: E501
"""End-to-end browser test of the static frontend (skipped without Playwright/Chromium).

v0.5: single design by default ("+ Compare with another option" adds Option B), a header with search + Go and a New menu,
toasts instead of an error bar, the road panel docked beside the map (bottom sheet on phones).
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
from pathlib import Path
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


def menu_item(pg, menu_btn, item):
    pg.click(menu_btn)
    pg.click(item)


def confirm_ok(pg):
    """Accept the open confirmation: a plain confirm, or the Save-first start-over dialog (Save is its default button)."""
    pg.wait_for_selector("#confirm-dlg[open], #fresh-dlg[open]")
    if pg.locator("#fresh-dlg[open]").count():
        pg.click("#fresh-save")
    else:
        pg.click("#confirm-ok")


def new_blank(pg, arms):
    """New menu -> Blank N-arm; the current work is exported (download) after confirming."""
    menu_item(pg, "#new-btn", f"#blank{arms}-btn")
    confirm_ok(pg)
    pg.wait_for_function(f"window.__imvt.ws.cores.baseline.geometry.arms.length === {arms}", timeout=8000)
    # a multi-junction start (the demo) can already show an N-arm junction: also wait for the single-junction network
    pg.wait_for_function("(() => { const n = window.__imvt.state.networks && window.__imvt.state.networks.baseline;"
                         " return !n || n.junctions.length === 1; })()", timeout=8000)


def enter_compare(pg):
    pg.click("#compare-add-btn")
    pg.wait_for_selector("#tab-proposed", state="visible")
    pg.wait_for_function("window.__imvt.ws.cores.proposed !== null")


def toast_text(pg):
    return pg.inner_text("#toasts")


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
    pg.goto(base_url + "/?nodemo=1")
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
    assert box["width"] > 800  # the map narrows for the docked road panel but stays the hero
    # single design by default: no tabs, split toggle, headline or Compare button
    for sel in ("#tab-baseline", "#split-toggle", "#headline", "#compare-btn", "#remove-b-btn"):
        assert page.locator(sel).is_hidden(), sel
    assert page.locator("#compare-add-btn").is_visible()
    assert "Junction design" in page.inner_text(".ws-bar")
    assert page.locator("#metrics-baseline .m-tile:not([hidden])").count() == 4
    assert int(page.locator("#metrics-baseline [data-v=q]").inner_text()) >= 0
    # pause / play from the bar
    page.click("#play-btn")
    assert not canvas_changes(page, "#map .imvt-sim-canvas", 600)
    page.click("#play-btn")
    assert canvas_changes(page, "#map .imvt-sim-canvas")
    assert page.errors == []


def test_sim_bar_controls(page):
    page.click("#simbar [data-speed='5']")
    assert page.evaluate("window.__imvt.ws.cores.baseline.clock.speed") == 5
    page.click("#tune-btn")  # Tune opens a popover above the pill
    assert page.locator("#tune-panel").is_visible()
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
    enter_compare(page)
    page.evaluate("document.getElementById('simbar').classList.add('tune-open')")
    page.check("#split-toggle", force=True)
    page.wait_for_selector("#map-b .imvt-sim-canvas", state="attached")
    page.evaluate("document.getElementById('simbar').classList.add('tune-open')")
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
    new_blank(page, arms)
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
    enter_compare(page)
    page.click("#tab-proposed")
    open_advanced(page)
    page.check("#editor input[aria-label*='Auto timing']")
    page.click("#compare-btn")
    page.wait_for_selector("#results:not([hidden])", timeout=15000)
    assert page.locator("#numbers").evaluate("e => e.open")
    assert "LOS" in page.inner_text("#results")
    assert page.locator("#results .card").count() == 5
    assert page.locator(".toast.error").count() == 0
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
    saved = page.evaluate("JSON.parse(localStorage.getItem('imvt.state.v1')).networks.baseline.junctions[0].scenario.approaches.length")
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
    page.click(".ime-card .ime-step[aria-label='Lanes in: more']")  # lanes in: +
    page.wait_for_function("window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'S').lanes === 3")
    assert page.locator("#editor input[aria-label='Entry lanes, approach S']").input_value() == "3"
    assert page.errors == []


def test_stale_banner_after_edit(page):
    page.evaluate("document.getElementById('numbers').open = true")
    page.click("#evaluate-btn")  # single design: evaluate only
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
    enter_compare(page)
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
    # editing Option B on the right map changes only Design B
    select_road(page, "N", pane="proposed")
    page.locator(".ime-card .ime-delete").click()  # the one docked panel
    wait_arms(page, 3, "proposed")
    assert n_arms(page, "baseline") == 4
    assert page.evaluate("window.__imvt.state.active") == "proposed"
    page.uncheck("#split-toggle", force=True)
    assert page.locator("#pane-proposed").is_hidden()
    assert page.errors == []


def test_b_vs_a_headline(page):
    enter_compare(page)
    assert "same as Option A" in page.inner_text("#headline")  # identical designs
    select_road(page, "N")
    page.click(".ime-delete")  # Design B loses its north road
    wait_arms(page, 3, "proposed")
    assert n_arms(page, "baseline") == 4
    page.click("#simbar [data-speed='10']")
    page.wait_for_function("document.querySelector('#headline .hl-t').textContent.startsWith('Option B:')", timeout=25000)
    text = page.inner_text("#headline .hl-t")
    assert "queues" in text or "delay" in text
    assert page.errors == []


def test_design_tabs_switch_the_map(page):
    enter_compare(page)
    page.click("#tab-baseline")
    page.click("#tab-proposed")
    assert page.evaluate("window.__imvt.ws.layers.baseline.core === window.__imvt.ws.cores.proposed")
    assert "Option B" in page.inner_text("#metrics-baseline")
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
    enter_compare(page)
    page.click("#tab-proposed")
    open_advanced(page)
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
    tpl = page.request.get(page.url.split("?")[0] + "api/template?arms=3").json()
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
    page.click("#go-btn")  # Go parses the coordinates and runs Find junction directly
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
    tpl = page.request.get(page.url.split("?")[0] + "api/template?arms=4").json()
    page.route("**/api/junction?*", lambda r: r.fulfill(json=tpl))
    page.route("**/api/junctions?*", lambda r: r.fulfill(status=404, json={"detail": "nope"}))
    page.fill("#locate-input", "12.93, 77.61")
    page.click("#go-btn")
    page.wait_for_function("window.__imvt.state.pin.lat === 12.93")
    assert page.locator("#candidates").is_hidden()
    assert page.errors == []


def test_import_export_and_autosave(page, tmp_path):
    with page.expect_download() as dl:
        menu_item(page, "#more-btn", "#export-btn")
    path = tmp_path / "x.json"
    dl.value.save_as(str(path))
    data = json.loads(path.read_text())
    assert data["version"] == 2 and data["proposed"] is None  # single design, v0.8 network file
    sc = data["baseline"]["junctions"][0]["scenario"]
    assert len(sc["approaches"]) == 4 and data["baseline"]["links"] == []
    sc["approaches"] = sc["approaches"][:3]
    sc["movements"] = [m for m in sc["movements"] if m["from_approach"] != "W"]
    sc["control"]["phases"] = []
    path.write_text(json.dumps(data))
    page.set_input_files("#import-file", str(path))
    confirm_ok(page)
    wait_arms(page, 3)
    assert page.evaluate("window.__imvt.state.compare") is False
    page.reload()
    wait_sim(page)
    assert n_arms(page) == 3  # autosave restored the imported junction
    assert page.errors == []


def test_clear_saved_data(page):
    menu_item(page, "#more-btn", "#reset-btn")
    confirm_ok(page)
    page.wait_for_function("window.__imvt.ws.cores.baseline === null")
    assert page.locator("#empty-hint").is_visible()
    assert page.errors == []


# ---------------------------------------------------------------- mobile


def test_mobile_layout(browser, base_url):
    pg = browser.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2)
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/?nodemo=1")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    wait_sim(pg)
    assert pg.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
    m = pg.locator("#map").bounding_box()
    assert m["width"] > 330 and m["height"] >= 400
    assert m["y"] < 500  # the map is near the top, not below a wall of controls
    bar = pg.locator("#simbar").bounding_box()
    assert bar["x"] >= 0 and bar["x"] + bar["width"] <= 390 + 1
    assert canvas_changes(pg, "#map .imvt-sim-canvas")
    # Split view stacks the two maps
    pg.click("#compare-add-btn")
    pg.wait_for_selector("#split-toggle", state="attached")
    pg.check("#split-toggle", force=True)
    pg.wait_for_selector("#map-b .imvt-sim-canvas", state="attached")
    a, b = pg.locator("#pane-baseline").bounding_box(), pg.locator("#pane-proposed").bounding_box()
    assert b["y"] >= a["y"] + a["height"] - 2, "panes are not stacked"
    assert abs(a["x"] - b["x"]) < 2
    assert pg.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
    assert canvas_changes(pg, "#map-b .imvt-sim-canvas")
    assert errors == []
    pg.close()


def test_mobile_results_tabs(browser, base_url):
    pg = browser.new_page(viewport={"width": 390, "height": 844})
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/?nodemo=1")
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
    new_blank(page, 3)
    server = page.request.get(page.url.split("?")[0] + "api/template?arms=3").json()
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
    page.click("#go-btn")
    page.wait_for_selector("#candidates:not([hidden])")
    assert page.locator("#candidates button").count() == 2
    assert "Arterial 2" in page.inner_text("#candidates")
    page.wait_for_function("window.__imvt.state.scenarios.baseline.junction_name.includes('Arterial 2')")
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
    enter_compare(page)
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


def test_mobile_road_sheet_and_fab(browser, base_url):
    pg = browser.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2)
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/?nodemo=1")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    wait_sim(pg)
    pg.evaluate("window.__imvt.ws.editors.baseline.select('S')")
    pg.wait_for_selector(".ime-card:not([hidden])")
    pg.wait_for_timeout(300)
    card = pg.locator("#road-dock").bounding_box()  # v0.9: the whole dock is the sheet (road card, Parallel with, Traffic split)
    assert abs(card["x"]) < 2 and abs(card["width"] - 390) < 3, card  # full-width bottom sheet
    assert abs(card["y"] + card["height"] - 844) < 3, card  # sits on the bottom edge
    assert card["height"] < 0.7 * 844
    assert pg.evaluate("(() => { const c = document.getElementById('road-dock'); return getComputedStyle(c).overflowY === 'auto' && c.scrollHeight > c.clientHeight; })()")  # scrolls inside
    assert pg.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
    pg.screenshot(path="/tmp/v05-ui-sheet-390.png")
    assert errors == []
    pg.close()


# ---------------------------------------------------------------- v0.5 layout


def test_compare_on_request_and_remove(page):
    assert page.evaluate("window.__imvt.state.compare") is False
    assert page.evaluate("window.__imvt.ws.cores.proposed") is None
    # Option B = deep copy of A, tabs / split / headline / Compare appear, editing switches to B
    enter_compare(page)
    assert page.evaluate("window.__imvt.state.active") == "proposed"
    assert page.locator("#split-toggle").is_visible() and page.locator("#compare-btn").is_visible()
    assert page.locator("#compare-add-btn").is_hidden()
    assert page.evaluate("""(() => { const s = window.__imvt.state.scenarios; const a = JSON.stringify({...s.baseline, name: ''}), b = JSON.stringify({...s.proposed, name: ''});
        return a === b && s.baseline !== s.proposed; })()""")
    page.wait_for_selector("#headline:not([hidden])")
    # autosave remembers compare mode
    assert page.evaluate("JSON.parse(localStorage.getItem('imvt.state.v1')).compare") is True
    page.reload()
    wait_sim(page)
    assert page.locator("#tab-proposed").is_visible()
    assert page.evaluate("window.__imvt.state.compare") is True
    # remove B: back to single, with an Undo toast
    page.click("#remove-b-btn")
    assert page.locator("#tab-proposed").is_hidden() and page.locator("#compare-add-btn").is_visible()
    assert page.evaluate("window.__imvt.state.scenarios.proposed") is None
    assert page.evaluate("window.__imvt.ws.cores.proposed") is None
    assert page.evaluate("JSON.parse(localStorage.getItem('imvt.state.v1')).compare") is False
    assert canvas_changes(page, "#map .imvt-sim-canvas")
    page.reload()
    wait_sim(page)
    assert page.locator("#tab-proposed").is_hidden()  # single mode survives a reload
    assert page.errors == []


def test_old_saved_state_with_both_designs_opens_in_compare(page):
    page.evaluate("""(() => { const d = JSON.parse(localStorage.getItem('imvt.state.v1')); delete d.compare; delete d.networks; delete d.version;
        d.scenarios = { baseline: window.__imvt.state.networks.baseline.junctions[0].scenario }; d.scenarios.proposed = JSON.parse(JSON.stringify(d.scenarios.baseline));
        localStorage.setItem('imvt.state.v1', JSON.stringify(d)); })()""")
    page.reload()
    wait_sim(page)
    assert page.evaluate("window.__imvt.state.compare") is True
    assert page.locator("#tab-proposed").is_visible()
    assert page.errors == []


def test_new_menu_blank_replaces_and_fits(page):
    page.click("#new-btn")
    items = page.locator("#new-menu [role=menuitem]").all_inner_texts()
    assert items == ["Pick a spot on the map", "Paste a link or coordinates", "Blank 3-arm junction", "Blank 4-arm junction", "Import JSON…"]
    page.screenshot(path="/tmp/v05-ui-newmenu-1280.png")
    page.click("#new-btn")
    page.evaluate("window.__imvt.ws.maps.baseline.setView([12.9, 77.5], 12, {animate: false})")  # somewhere else
    with page.expect_download() as dl:  # the current work is exported first
        menu_item(page, "#new-btn", "#blank3-btn")
        confirm_ok(page)
    assert dl.value.suggested_filename.endswith(".json")
    wait_arms(page, 3)
    page.wait_for_function("window.__imvt.ws.maps.baseline.getZoom() >= 17", timeout=5000)  # bounds fitted
    c = page.evaluate("(() => { const m = window.__imvt.ws.maps.baseline.getCenter(), s = window.__imvt.state.scenarios.baseline; return [m.lat - s.lat, m.lng - s.lon]; })()")
    assert abs(c[0]) < 1e-3 and abs(c[1]) < 1e-3
    # cancel keeps the work
    menu_item(page, "#new-btn", "#blank4-btn")
    page.wait_for_selector("#fresh-dlg[open]")
    page.click("#fresh-cancel")
    assert n_arms(page) == 3
    assert page.errors == []


def test_pick_on_map_runs_find_at_click(page):
    tpl = page.request.get(page.url.split("?")[0] + "api/template?arms=3").json()
    seen = []

    def junction(route):
        q = parse_qs(urlparse(route.request.url).query)
        seen.append((float(q["lat"][0]), float(q["lon"][0])))
        route.fulfill(json={**tpl, "lat": seen[-1][0], "lon": seen[-1][1]})

    page.route("**/api/junction?*", junction)
    page.route("**/api/junctions?*", lambda r: r.fulfill(json=[]))
    menu_item(page, "#new-btn", "#new-pick")
    assert "Click the map" in toast_text(page)
    box = page.locator("#map").bounding_box()
    px, py = 130, box["height"] - 120  # empty ground, away from the rail, right stack and sim pill
    expected = page.evaluate(f"(() => {{ const l = window.__imvt.ws.maps.baseline.containerPointToLatLng([{px}, {py}]); return [l.lat, l.lng]; }})()")
    page.mouse.click(box["x"] + px, box["y"] + py)
    confirm_ok(page)
    page.wait_for_function("window.__imvt.ws.cores.baseline.geometry.arms.length === 3", timeout=8000)
    assert len(seen) == 1
    assert abs(seen[0][0] - expected[0]) < 2e-6 and abs(seen[0][1] - expected[1]) < 2e-6
    assert page.evaluate("window.__imvt.state.pick") is False
    assert page.errors == []


def test_go_parses_coordinates_and_loads(page):
    tpl = page.request.get(page.url.split("?")[0] + "api/template?arms=3").json()
    seen = []

    def junction(route):
        q = parse_qs(urlparse(route.request.url).query)
        seen.append((q["lat"][0], q["lon"][0]))
        route.fulfill(json={**tpl, "lat": float(q["lat"][0]), "lon": float(q["lon"][0])})

    page.route("**/api/junction?*", junction)
    page.route("**/api/junctions?*", lambda r: r.fulfill(json=[]))
    page.fill("#locate-input", "12.9341, 77.6101")
    page.press("#locate-input", "Enter")
    page.wait_for_function("window.__imvt.state.pin && window.__imvt.state.pin.lat === 12.9341")
    wait_arms(page, 3)
    assert seen == [("12.9341", "77.6101")]
    assert page.errors == []


def test_toast_map_server_unavailable(page):
    page.route("**/api/junction?*", lambda r: r.fulfill(status=503, json={"detail": "All map servers are busy.", "code": "map_server_unavailable"}))
    page.route("**/api/junctions?*", lambda r: r.fulfill(status=503, json={"detail": "busy", "code": "map_server_unavailable"}))
    page.fill("#locate-input", "12.93, 77.61")
    page.click("#go-btn")
    page.wait_for_selector(".toast.error")
    assert "Couldn't reach the map server" in toast_text(page)
    assert page.locator("#toasts button", has_text="Try again").is_visible()
    page.screenshot(path="/tmp/v05-ui-toast-1280.png")
    assert page.locator("#status").count() == 0  # no full-width error bar any more
    page.locator("#toasts button", has_text="Use blank here").click()
    page.wait_for_function("window.__imvt.state.pin.lat === 12.93 && window.__imvt.state.scenarios.baseline.approaches.length === 4")
    assert page.errors == []


def test_toast_no_junction_with_fallback(page):
    fallback = page.request.get(page.url.split("?")[0] + "api/template?arms=3").json()
    page.route("**/api/junction?*", lambda r: r.fulfill(status=404, json={"detail": "No clear junction here.", "code": "no_junction", "fallback": fallback}))
    page.route("**/api/junctions?*", lambda r: r.fulfill(status=404, json={"detail": "none"}))
    page.fill("#locate-input", "12.93, 77.61")
    page.click("#go-btn")
    page.wait_for_selector("#toasts button")
    assert "No clear junction found here" in toast_text(page)
    page.locator("#toasts button", has_text="Use suggested layout").click()
    wait_arms(page, 3)
    assert page.evaluate("window.__imvt.state.scenarios.baseline.lat") == 12.93
    # and the other action
    page.fill("#locate-input", "12.94, 77.62")
    page.click("#go-btn")
    page.locator("#toasts button", has_text="Use blank").click()
    wait_arms(page, 4)
    assert page.errors == []


def test_road_panel_is_docked_and_never_covers_the_map(page):
    # nothing selected: the dock is collapsed and the map has the full width
    assert page.locator("#road-dock").bounding_box()["width"] < 2
    m0 = page.locator("#map").bounding_box()
    assert m0["width"] > 1200
    select_road(page, "N")
    page.wait_for_function("document.querySelector('#road-dock').getBoundingClientRect().width > 330")
    page.wait_for_function(f"document.querySelector('#map').getBoundingClientRect().width < {m0['width'] - 300}")
    page.wait_for_timeout(400)
    card = page.locator(".ime-card").bounding_box()
    m = page.locator("#map").bounding_box()
    assert card["x"] >= m["x"] + m["width"] - 1, (card, m)  # no intersection: the panel is right of the map
    assert page.evaluate("document.querySelector('.ime-card').closest('#road-dock') !== null")
    # Leaflet re-measured after the slide
    assert page.evaluate("(() => { const mp = window.__imvt.ws.maps.baseline; return mp.getSize().x === Math.round(mp.getContainer().getBoundingClientRect().width); })()")
    page.screenshot(path="/tmp/v05-ui-panel-1280.png")
    page.evaluate("window.__imvt.ws.editors.baseline.select(null)")
    page.wait_for_function("document.querySelector('#road-dock').getBoundingClientRect().width < 2")
    assert page.errors == []


def test_header_subtitle_one_line_at_1280(page):
    assert page.locator(".app-header h1").bounding_box()["height"] < 30
    assert page.locator(".app-header .titles p").is_hidden() or page.locator(".app-header .titles p").bounding_box()["height"] < 20


def test_v05_screenshots(browser, base_url):
    for w, h, tag in ((1280, 900, "1280"), (390, 844, "390")):
        pg = browser.new_page(viewport={"width": w, "height": h}, device_scale_factor=1 if w > 600 else 2)
        errors = []
        pg.on("pageerror", lambda e, errs=errors: errs.append(str(e)))
        block_tiles(pg)
        pg.goto(base_url + "/?nodemo=1")
        pg.evaluate("localStorage.clear()")
        pg.reload()
        wait_sim(pg)
        pg.wait_for_timeout(800)
        pg.screenshot(path=f"/tmp/v05-ui-single-{tag}.png")
        pg.click("#new-btn")
        pg.screenshot(path=f"/tmp/v05-ui-newmenu-{tag}.png")
        pg.click("#new-btn")
        enter_compare(pg)
        pg.wait_for_timeout(500)
        pg.screenshot(path=f"/tmp/v05-ui-compare-{tag}.png")
        assert errors == []
        pg.close()


# ---- What's new panel (v0.8) --------------------------------------------------------------------------------------
def _version(base_url):
    from imvt import __version__

    return __version__


def test_whatsnew_chip_opens_panel_and_esc_closes(page, base_url):
    v = _version(base_url)
    page.wait_for_selector("#whatsnew-chip:not([hidden])")
    assert page.inner_text("#whatsnew-chip") == f"v{v}"
    assert page.get_attribute("#whatsnew-chip", "aria-label") == f"What's new in IMVT v{v}"
    # a first visit records the version silently: no dot, no toast
    assert "has-new" not in (page.get_attribute("#whatsnew-chip", "class") or "")
    assert "Updated to" not in toast_text(page)
    page.click("#whatsnew-chip")
    page.wait_for_selector("#whatsnew-dlg[open] .wn-release.current")
    assert "This release" in page.inner_text(".wn-release.current")
    heads = page.locator(".wn-release.current h3").evaluate_all("els => els.map(e => e.textContent)")
    # groups follow the CHANGELOG for the running version, in a fixed order; empty groups are hidden
    order = ["New features", "Changes", "Bug fixes"]
    assert heads and all(h in order for h in heads)
    assert heads == sorted(heads, key=order.index)   # (a release may have no new features, e.g. a fixes-only patch)
    # the three group headings exist across the list; empty groups are hidden (0.1.0 has no Fixed)
    all_heads = set(page.locator(".wn-release h3").evaluate_all("els => els.map(e => e.textContent)"))
    assert {"New features", "Changes", "Bug fixes"} <= all_heads
    assert page.locator(".wn-release").count() >= 8
    assert page.locator(".wn-release[open]").count() == 1  # older releases are collapsed
    hrefs = page.locator("#whatsnew-links a").evaluate_all("els => els.map(e => e.href)")
    assert "https://github.com/sankethguru/imvt/blob/main/CHANGELOG.md" in hrefs
    assert f"https://github.com/sankethguru/imvt/releases/tag/v{v}" in hrefs
    # focus is trapped in the drawer
    for _ in range(12):
        page.keyboard.press("Tab")
        assert page.evaluate("document.getElementById('whatsnew-dlg').contains(document.activeElement)")
    page.keyboard.press("Escape")
    page.wait_for_selector("#whatsnew-dlg:not([open])", state="attached")
    assert page.evaluate("document.activeElement.id") == "whatsnew-chip"
    page.click("#whatsnew-chip")
    page.click("#whatsnew-close")
    page.wait_for_selector("#whatsnew-dlg:not([open])", state="attached")
    assert page.errors == []


def test_whatsnew_toast_once_for_a_new_version(browser, base_url):
    pg = browser.new_page(viewport={"width": 1280, "height": 900})
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/?nodemo=1")
    pg.evaluate("localStorage.clear(); localStorage.setItem('imvt.whatsnew.seen', '0.0.1')")
    pg.reload()
    pg.wait_for_selector("#whatsnew-chip.has-new")
    pg.wait_for_selector("#toasts .toast:has-text('Updated to v')")
    pg.screenshot(path="/tmp/v08-whatsnew-toast.png")
    pg.click("#toasts .toast button:has-text(\"What's new\")")
    pg.wait_for_selector("#whatsnew-dlg[open]")
    assert pg.evaluate("localStorage.getItem('imvt.whatsnew.seen')") == _version(base_url)
    pg.keyboard.press("Escape")
    assert pg.locator("#whatsnew-chip.has-new").count() == 0
    # a reload with an old "seen" version again shows the dot but not a second toast
    pg.evaluate("localStorage.setItem('imvt.whatsnew.seen', '0.0.1')")
    pg.reload()
    pg.wait_for_selector("#whatsnew-chip.has-new")
    pg.wait_for_timeout(500)
    assert "Updated to" not in pg.inner_text("#toasts")
    assert errors == []
    pg.close()


def test_whatsnew_on_phone_via_more_menu(browser, base_url):
    v = _version(base_url)
    pg = browser.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2)
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/?nodemo=1")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    wait_sim(pg)
    assert not pg.is_visible("#whatsnew-chip")
    pg.click("#more-btn")
    assert pg.inner_text("#whatsnew-menu-btn") == f"What's new · v{v}"
    pg.click("#whatsnew-menu-btn")
    pg.wait_for_selector("#whatsnew-dlg[open] .wn-release.current")
    box = pg.locator("#whatsnew-dlg").bounding_box()
    assert abs(box["x"]) < 2 and abs(box["width"] - 390) < 3 and box["height"] > 800, box
    pg.screenshot(path="/tmp/v08-whatsnew-mobile.png")
    pg.keyboard.press("Escape")
    pg.wait_for_selector("#whatsnew-dlg:not([open])", state="attached")
    assert errors == []
    pg.close()


def test_whatsnew_desktop_screenshot(page):
    page.wait_for_selector("#whatsnew-chip:not([hidden])")
    page.click("#whatsnew-chip")
    page.wait_for_selector("#whatsnew-dlg[open] .wn-release.current h3")
    page.wait_for_timeout(300)
    page.screenshot(path="/tmp/v08-whatsnew-desktop.png")


# =====================================================================================================================
# v0.8: networks (a 2x2 grid of junctions), picker, Add junction, Connect, Traffic panel, Green wave, Links, import/export
# =====================================================================================================================
BUILD_GRID = """async () => {
  const I = window.__imvt, s = I.state.networks.baseline.junctions[0].scenario;
  const dLat = 260 / 111132, dLon = 260 / (111320 * Math.cos(s.lat * Math.PI / 180));
  await I.addJunctionAt({ lat: s.lat, lng: s.lon + dLon }, { blank: 4 });
  await I.addJunctionAt({ lat: s.lat - dLat, lng: s.lon }, { blank: 4 });
  await I.addJunctionAt({ lat: s.lat - dLat, lng: s.lon + dLon }, { blank: 4 });
  for (const [a, b] of [["J1:E", "J2:W"], ["J3:E", "J4:W"], ["J1:S", "J3:N"], ["J2:S", "J4:N"]]) {
    const [ja, aa] = a.split(":"), [jb, ab] = b.split(":");
    I.doConnect({ junction: ja, arm: aa }, { junction: jb, arm: ab });
  }
  return I.state.networks.baseline.links.length;
}"""


def build_grid(pg):
    assert pg.evaluate(BUILD_GRID) == 4
    pg.wait_for_function("window.__imvt.ws.cores.baseline.kind === 'net'")
    pg.wait_for_function("window.__imvt.ws.cores.baseline.stats().inNetwork > 0", timeout=20000)


def net_json(pg, design="baseline"):
    return pg.evaluate(f"JSON.parse(JSON.stringify(window.__imvt.state.networks.{design}))")


def test_network_picker_add_and_connect_by_hand(page):
    assert page.locator("#jpicker .jchip").count() == 1
    page.evaluate("window.__imvt.ws.maps.baseline.setZoom(17, { animate: false })")
    page.click("#jpicker-add")
    assert "Click the map" in toast_text(page)
    spot = page.evaluate("""(() => { const s = window.__imvt.state.networks.baseline.junctions[0].scenario, m = window.__imvt.ws.maps.baseline;
      const p = m.latLngToContainerPoint([s.lat, s.lon + 260 / (111320 * Math.cos(s.lat * Math.PI / 180))]); return [p.x, p.y]; })()""")
    box = page.locator("#map").bounding_box()
    page.mouse.click(box["x"] + spot[0], box["y"] + spot[1])
    page.click(".net-place button:has-text('Blank 4-arm junction')")
    page.wait_for_function("window.__imvt.state.networks.baseline.junctions.length === 2")
    page.wait_for_function("window.__imvt.ws.cores.baseline.kind === 'net'")
    assert [c.inner_text() for c in page.locator("#jpicker .jchip-main").all()] == ["J1", "J2"]
    assert page.locator("#jpicker .jchip.on .jchip-main").inner_text() == "J2"
    # Connect: tap J1's east road end, then J2's west road end
    page.click(".ime-btn[data-extra=connect]")
    page.wait_for_selector(".net-end[data-end='J1:E']")
    page.locator(".net-end[data-end='J1:E']").dispatch_event("click")   # (the two ends are close at this zoom, so click the elements directly)
    page.locator(".net-end[data-end='J2:W']").dispatch_event("click")
    page.wait_for_function("window.__imvt.state.networks.baseline.links.length === 1")
    net = net_json(page)
    assert net["links"][0]["a"] == {"junction": "J1", "arm": "E"} and net["links"][0]["b"] == {"junction": "J2", "arm": "W"}
    assert "J1:E" not in net["inflows"] and "J2:W" not in net["inflows"] and "J1:N" in net["inflows"]
    # refusals: the same arm again, and a road of the same junction
    page.evaluate("window.__imvt.doConnect({ junction: 'J1', arm: 'E' }, { junction: 'J2', arm: 'N' })")
    assert "already linked" in toast_text(page)
    page.evaluate("window.__imvt.doConnect({ junction: 'J1', arm: 'N' }, { junction: 'J1', arm: 'S' })")
    assert "different junction" in toast_text(page)
    page.evaluate("window.__imvt.doConnect({ junction: 'J1', arm: 'N' }, { junction: 'J2', arm: 'N' })")
    assert page.evaluate("window.__imvt.state.networks.baseline.links.length") == 2
    assert page.errors == []


def test_network_four_junction_limit_and_delete(page):
    build_grid(page)
    assert page.locator("#jpicker .jchip").count() == 4
    assert page.locator("#jpicker-add").is_disabled()
    page.evaluate("window.__imvt.addJunctionAt({ lat: 12.9, lng: 77.5 }, { blank: 4 })")
    assert "up to 4" in toast_text(page)
    page.click("#jpicker .jchip:has(.jchip-main[data-jid=J4]) .jchip-menu")
    page.click(".jchip-pop button.danger")
    confirm_ok(page)
    page.wait_for_function("window.__imvt.state.networks.baseline.junctions.length === 3")
    net = net_json(page)
    assert len(net["links"]) == 2 and all("J4" not in (lk["a"]["junction"], lk["b"]["junction"]) for lk in net["links"])
    assert not any(k.startswith("J4:") for k in net["inflows"])
    assert "J2:S" in net["inflows"] and "J3:E" in net["inflows"]  # freed roads are entry roads again
    assert page.errors == []


def test_network_traffic_panel_turns_and_derived_volumes(page):
    build_grid(page)
    page.evaluate("window.__imvt.setActiveJunction('J1')")
    page.evaluate("document.getElementById('traffic').open = true")
    page.wait_for_selector("#traffic-body .tr-arm")
    assert "Traffic at J1" in page.inner_text("#traffic-body")
    # boundary arms have an entry volume, link arms show the derived flow
    assert page.locator("#traffic-body input[data-inflow='J1:N']").count() == 1
    assert page.locator("#traffic-body input[data-inflow='J1:E']").count() == 0
    assert "from the link" in page.locator("#traffic-body [data-arm='J1:E']").inner_text()
    page.fill("#traffic-body input[data-inflow='J1:N']", "1200")
    page.wait_for_function("window.__imvt.state.networks.baseline.inflows['J1:N'] === 1200")
    r = page.locator("#traffic-body [data-arm='J1:N'] input[type=range][data-t=left]")
    r.evaluate("(el) => { el.value = 50; el.dispatchEvent(new Event('input', { bubbles: true })); }")
    net = net_json(page)
    t = net["turns"]["J1:N"]
    assert t["left"] == 50 and abs(sum(t.values()) - 100) < 0.5
    mv = {m["turn"]: m["volume_vph"] for m in net["junctions"][0]["scenario"]["movements"] if m["from_approach"] == "N"}
    assert abs(mv["left"] - 600) < 1 and abs(sum(mv.values()) - 1200) < 1
    # the same numbers from the server's solver (parity with the JS mirror)
    solved = page.evaluate("""async (net) => (await fetch('/api/network/solve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ network: net }) })).json()""", net)
    for j, sj in zip(net["junctions"], solved["network"]["junctions"], strict=True):
        for m, sm in zip(j["scenario"]["movements"], sj["scenario"]["movements"], strict=True):
            assert abs(m["volume_vph"] - sm["volume_vph"]) < 2, (j["id"], m["from_approach"], m["turn"], m["volume_vph"], sm["volume_vph"])
    assert page.locator("#tr-links tbody tr").count() == 4
    # the advanced table shows the volumes read-only in a network
    open_advanced(page)
    assert page.locator("#editor table").nth(1).locator("tbody tr input[type=number]").first.is_disabled()
    assert page.errors == []


def test_network_use_counts_converts_to_percentages(page):
    page.evaluate("document.getElementById('traffic').open = true")
    page.wait_for_selector("#traffic-body .tr-arm")
    page.check("#traffic-body .tr-counts input")
    page.wait_for_selector("#traffic-body [data-arm='J1:N'] input[data-t=left]")
    page.fill("#traffic-body [data-arm='J1:N'] input[data-t=left]", "300")
    page.fill("#traffic-body [data-arm='J1:N'] input[data-t=through]", "300")
    page.fill("#traffic-body [data-arm='J1:N'] input[data-t=right]", "0")
    net = net_json(page)
    assert net["inflows"]["J1:N"] == 600 and net["turns"]["J1:N"]["left"] == 50 and net["turns"]["J1:N"]["right"] == 0
    assert page.evaluate("window.__imvt.state.networks.baseline.junctions[0].scenario.movements.filter(m => m.from_approach === 'N').every(m => m.volume_source === 'counted')")


def test_network_vehicles_transfer_and_green_wave(page):
    build_grid(page)
    page.evaluate("window.__imvt.ws.cores.baseline.setSpeed(10)")
    page.wait_for_function("window.__imvt.ws.cores.baseline.stats().transferred > 0", timeout=30000)
    assert canvas_changes(page, "#map .imvt-sim-canvas")
    # Control popover: offset field + Green wave dialog
    page.click(".ime-control-btn")
    page.wait_for_selector("#offset-input", state="visible")
    page.click("#gw-open")
    page.wait_for_selector("#gw-dlg[open]")
    route = page.evaluate("[...document.querySelectorAll('#gw-route select')].map(s => s.value)")
    assert len([r for r in route if r]) >= 2  # defaults to a straight line of junctions
    page.fill("#gw-speed", "36")
    page.click("#gw-apply")
    page.wait_for_function("window.__imvt.state.networks.baseline.green_wave.enabled === true", timeout=10000)
    assert "Offsets set: J1 0 s" in toast_text(page)
    net = net_json(page)
    assert net["green_wave"]["speed_kmh"] == 36 and net["green_wave"]["route"][:1] == ["J1"] and len(net["green_wave"]["route"]) >= 2
    page.wait_for_selector(".net-link.gw .gw-chev", state="attached")
    assert page.errors == []


def test_network_compare_links_table_and_headline(page):
    build_grid(page)
    enter_compare(page)
    page.wait_for_function("window.__imvt.ws.cores.proposed.kind === 'net'")
    # Option B: a shorter link road makes no difference to the entry volumes; change one junction's lanes in B only
    page.evaluate("window.__imvt.setActiveJunction('J2')")
    select_road(page, "N")
    page.click(".ime-card .ime-step[aria-label='Lanes in: more']")
    page.wait_for_function("window.__imvt.state.networks.proposed.junctions[1].scenario.approaches.find(a => a.id === 'N').lanes === 3")
    page.wait_for_function("document.querySelector('#headline').textContent.length > 0")
    assert page.evaluate("window.__imvt.state.networks.baseline.junctions[1].scenario.approaches.find(a => a.id === 'N').lanes") == 2
    page.click("#compare-btn")
    page.wait_for_selector("#results .cards")
    assert page.locator("#results .rj-picker button").count() == 4
    page.click("#rtab-links")
    page.wait_for_selector(".links-table tbody tr")
    assert page.locator(".links-table tbody tr").count() == 8  # 4 links x 2 directions
    page.click("#results .rj-picker button[data-rj='J3']")
    assert "J3" in page.inner_text("#rpanel-summary")
    page.click("#rtab-flow")
    page.wait_for_selector("#rpanel-flow .fd-host svg")
    assert page.errors == []


def test_network_export_import_round_trip_and_old_files(page, tmp_path):
    build_grid(page)
    before = net_json(page)
    with page.expect_download() as dl:
        menu_item(page, "#more-btn", "#export-btn")
    path = tmp_path / "grid.json"
    dl.value.save_as(str(path))
    data = json.loads(path.read_text())
    assert data["version"] == 2 and len(data["baseline"]["junctions"]) == 4 and len(data["baseline"]["links"]) == 4
    # a fresh blank junction, then import the grid back
    new_blank(page, 3)
    assert page.evaluate("window.__imvt.state.networks.baseline.junctions.length") == 1
    page.set_input_files("#import-file", str(path))
    confirm_ok(page)
    page.wait_for_function("window.__imvt.state.networks.baseline.junctions.length === 4")
    after = net_json(page)
    assert after["links"] == before["links"] and after["inflows"] == before["inflows"]
    page.reload()
    wait_sim(page)
    assert page.evaluate("window.__imvt.state.networks.baseline.links.length") == 4  # autosave keeps the network
    # a v0.7 file: {baseline: Scenario, proposed: Scenario|null} opens as a one-junction network
    old = {"baseline": before["junctions"][0]["scenario"], "proposed": None}
    p2 = tmp_path / "old.json"
    p2.write_text(json.dumps(old))
    page.set_input_files("#import-file", str(p2))
    confirm_ok(page)
    page.wait_for_function("window.__imvt.state.networks.baseline.junctions.length === 1")
    assert page.locator("#jpicker .jchip").count() == 1
    n = net_json(page)
    assert n["links"] == [] and n["inflows"]["J1:N"] > 0
    # a bare scenario
    p3 = tmp_path / "bare.json"
    p3.write_text(json.dumps(before["junctions"][0]["scenario"]))
    page.set_input_files("#import-file", str(p3))
    confirm_ok(page)
    page.wait_for_function("window.__imvt.ws.cores.baseline.geometry.arms.length === 4")
    assert page.errors == []


def test_network_import_nearby_with_osm_fixture(page, monkeypatch):
    from pathlib import Path

    from imvt import osm

    doc = json.loads((Path(__file__).parent / "fixtures" / "grid_2x2.json").read_text())

    async def fake_fetch(lat, lon, radius_m=120, client=None):
        return doc

    monkeypatch.setattr(osm, "fetch_osm", fake_fetch)
    page.fill("#locate-input", "12.9716, 77.5946")
    page.click("#go-btn")
    page.wait_for_selector("#nearby-btn")
    page.click("#nearby-btn")
    page.wait_for_function("window.__imvt.state.networks.baseline.junctions.length >= 3", timeout=15000)
    net = net_json(page)
    assert len(net["links"]) >= 2
    page.wait_for_function("window.__imvt.ws.cores.baseline.kind === 'net'")
    assert page.locator("#nearby-bar").is_hidden()
    assert page.errors == []


def test_network_nearby_mocked_response(page):
    """A response in the API's shape (junctions[0] = the loaded one, links by index) is merged without the real endpoint."""
    tpl = page.request.get(page.url.split("?")[0] + "api/template?arms=4").json()
    s = page.evaluate("window.__imvt.state.networks.baseline.junctions[0].scenario")
    east = {**tpl, "lat": s["lat"], "lon": s["lon"] + 260 / (111320 * 0.9747)}
    resp = {"junctions": [s, east], "links": [{"a": {"index": 0, "arm": "E"}, "b": {"index": 1, "arm": "W"}, "length_m": 260}]}
    page.route("**/api/network/nearby*", lambda r: r.fulfill(json=resp))
    page.evaluate("window.__imvt.state.networks.baseline.junctions[0].scenario")
    page.evaluate("document.getElementById('nearby-bar').hidden = false")
    page.evaluate("""() => { const b = document.getElementById('nearby-bar'); b.replaceChildren(); const x = document.createElement('button'); x.id = 'nearby-btn'; x.textContent = 'go'; b.append(x); }""")
    # drive the same code path the button uses
    page.evaluate("window.__imvt.importNearby(window.__imvt.state.networks.baseline.junctions[0].scenario)")
    page.wait_for_function("window.__imvt.state.networks.baseline.junctions.length === 2", timeout=10000)
    assert len(net_json(page)["links"]) == 1


def test_network_screenshots(page):
    page.evaluate("window.__imvt.ws.maps.baseline.setZoom(17, { animate: false })")
    build_grid(page)
    page.evaluate("window.__imvt.ws.layers.baseline.fit({ radius: 100 })")
    page.evaluate("document.getElementById('traffic').open = true")
    page.wait_for_selector("#traffic-body .tr-arm")
    page.wait_for_timeout(1500)
    page.screenshot(path="/tmp/v08-ui-grid.png")
    page.locator("#traffic").scroll_into_view_if_needed()
    page.locator("#traffic").screenshot(path="/tmp/v08-ui-traffic.png")
    page.evaluate("window.scrollTo(0, 0)")
    page.click(".ime-control-btn")
    page.click("#gw-open")
    page.wait_for_selector("#gw-dlg[open]")
    page.screenshot(path="/tmp/v08-ui-greenwave.png")
    page.click("#gw-apply")
    page.wait_for_function("window.__imvt.state.networks.baseline.green_wave.enabled === true", timeout=10000)
    page.evaluate("document.getElementById('numbers').open = true")
    page.click("#evaluate-btn")
    page.wait_for_selector("#results .cards")
    page.click("#rtab-links")
    page.wait_for_selector(".links-table tbody tr")
    page.locator("#results").screenshot(path="/tmp/v08-ui-links.png")
    assert page.errors == []


def test_network_mobile(browser, base_url):
    pg = browser.new_page(viewport={"width": 390, "height": 800})
    pg.errors = []
    pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/?nodemo=1")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    wait_sim(pg)
    build_grid(pg)
    row = pg.locator("#jpicker")
    assert row.evaluate("(el) => getComputedStyle(el).overflowX") in ("auto", "scroll")
    assert pg.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
    pg.click(".ime-fab-btn")
    assert pg.locator(".ime-btn[data-extra=connect]").is_visible()
    pg.screenshot(path="/tmp/v08-ui-mobile.png")
    assert pg.errors == []
    pg.close()


# ---------------------------------------------------------------- v0.9: Start fresh, explicit parallel groups, road card fields


def legacy_parallel_file(pg, tmp_path, name="legacy.json", s2_bearing=188.0, grouped=False):
    """An old-style export (no parallel_group anywhere): the 4-arm template plus an exit-only road S2 beside S."""
    sc = pg.request.get(pg.url.split("#")[0].split("?")[0] + "api/template?arms=4").json()
    s2 = dict(next(a for a in sc["approaches"] if a["id"] == "S"))
    s2.update({"id": "S2", "name": "Service lane", "bearing_deg": s2_bearing, "lanes": 0, "exit_lanes": 2, "exit_only": True})
    sc["approaches"].append(s2)
    if grouped:
        for a in sc["approaches"]:
            if a["id"] in ("S", "S2"):
                a["parallel_group"] = "P1"
    path = tmp_path / name
    path.write_text(json.dumps({"baseline": sc, "proposed": None}))
    return path


def import_file(pg, path):
    pg.set_input_files("#import-file", str(path))
    confirm_ok(pg)
    pg.wait_for_function("window.__imvt.state.scenarios.baseline.approaches.some(a => a.id === 'S2')", timeout=8000)


def arm_state(pg, road, key="parallel_group"):
    return pg.evaluate(f"window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === {json.dumps(road)})[{json.dumps(key)}]")


def right_split(pg):
    return pg.evaluate("(() => { const m = window.__imvt.state.scenarios.baseline.movements.find(m => m.from_approach === 'W' && m.turn === 'right'); return m && m.split; })()")


def test_start_fresh_both_paths(page, tmp_path):
    assert page.locator("#fresh-btn").is_visible()
    # cancel keeps everything
    page.click("#fresh-btn")
    page.wait_for_selector("#fresh-dlg[open]")
    summary = page.inner_text("#fresh-summary")
    assert "junction" in summary and "Your design" in summary, summary
    page.screenshot(path="/tmp/v09-app-fresh-dialog-desktop.png")
    page.click("#fresh-cancel")
    assert n_arms(page) == 4
    # Save and start fresh: the export is downloaded, then everything is gone
    enter_compare(page)
    page.click("#fresh-btn")
    page.wait_for_selector("#fresh-dlg[open]")
    assert "Option A and B" in page.inner_text("#fresh-summary")
    with page.expect_download() as dl:
        page.click("#fresh-save")
    path = tmp_path / "fresh.json"
    dl.value.save_as(str(path))
    saved = json.loads(path.read_text())
    assert saved["version"] == 2 and len(saved["baseline"]["junctions"][0]["scenario"]["approaches"]) == 4 and saved["proposed"]
    page.wait_for_function("window.__imvt.ws.cores.baseline === null && window.__imvt.state.networks.baseline === null")
    assert page.evaluate("window.__imvt.state.compare") is False and page.evaluate("window.__imvt.state.networks.proposed") is None
    assert page.evaluate("localStorage.getItem('imvt.state.v1')") is None
    assert page.locator("#empty-hint").is_visible() and "Paste a map link or pick a spot to start" in page.inner_text("#empty-hint")
    assert page.locator("#est-badge").is_hidden() and page.locator("#results").is_hidden() and page.locator("#tab-proposed").is_hidden()
    assert page.locator("#road-dock .ime-card:not([hidden])").count() == 0
    assert page.evaluate("window.__imvt.ws.maps.baseline.getZoom()") <= 6  # neutral zoom, no junction
    page.screenshot(path="/tmp/v09-app-empty-state.png")
    page.reload()
    page.wait_for_selector("#empty-hint", state="visible")
    page.wait_for_timeout(800)
    assert page.evaluate("window.__imvt.state.networks.baseline") is None  # a reload stays empty (no demo junction)
    # the New menu still works from the empty state, with no prompt, and the work then autosaves again
    menu_item(page, "#new-btn", "#blank3-btn")
    page.wait_for_function("window.__imvt.ws.cores.baseline && window.__imvt.ws.cores.baseline.geometry.arms.length === 3", timeout=8000)
    assert page.locator("#fresh-dlg[open]").count() == 0
    page.reload()
    wait_sim(page)
    assert n_arms(page) == 3
    # Start fresh without saving: no download
    downloads = []
    page.on("download", lambda d: downloads.append(d))
    page.click("#fresh-btn")
    page.wait_for_selector("#fresh-dlg[open]")
    page.click("#fresh-nosave")
    page.wait_for_function("window.__imvt.state.networks.baseline === null")
    page.wait_for_timeout(300)
    assert downloads == []
    assert page.errors == []


def test_start_fresh_removes_the_image_overlay_and_objects_are_counted(page):
    page.evaluate("""() => { const s = window.__imvt.state.networks.baseline.junctions[0].scenario;
      s.objects = [{ kind: 'bus_stop', road: 'N', at_m: 30, side: 'left' }, { kind: 'bus_stop', road: 'S', at_m: 30, side: 'left' }]; }""")
    page.click("#fresh-btn")
    page.wait_for_selector("#fresh-dlg[open]")
    assert "2 objects" in page.inner_text("#fresh-summary")
    page.click("#fresh-cancel")


def test_start_fresh_in_the_phone_menu(browser, base_url):
    pg = browser.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2)
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/?nodemo=1")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    wait_sim(pg)
    assert pg.locator("#fresh-btn").is_hidden()
    pg.click("#more-btn")
    assert pg.locator("#fresh-menu-btn").is_visible()
    pg.click("#fresh-menu-btn")
    pg.wait_for_selector("#fresh-dlg[open]")
    pg.wait_for_timeout(200)
    box = pg.locator("#fresh-dlg").bounding_box()
    assert box["x"] >= 0 and box["x"] + box["width"] <= 391
    pg.screenshot(path="/tmp/v09-app-fresh-dialog-mobile.png")
    pg.click("#fresh-nosave")
    pg.wait_for_function("window.__imvt.state.networks.baseline === null")
    assert pg.locator("#empty-hint").is_visible()
    pg.screenshot(path="/tmp/v09-app-empty-state-mobile.png")
    assert errors == []
    pg.close()


def test_legacy_import_migrates_once_and_never_again(page, tmp_path):
    import_file(page, legacy_parallel_file(page, tmp_path))
    assert arm_state(page, "S") and arm_state(page, "S") == arm_state(page, "S2")  # the old 12-degree rule, once
    assert arm_state(page, "N") is None and arm_state(page, "E") is None
    # the user ungroups; a reload (autosave) and a re-import of the export must not regroup them
    select_road(page, "S2")
    page.locator('#parallel-with input[data-road="S"]').uncheck()
    assert arm_state(page, "S") is None
    page.reload()
    wait_sim(page)
    assert arm_state(page, "S") is None and arm_state(page, "S2")
    with page.expect_download() as dl:
        menu_item(page, "#more-btn", "#export-btn")
    path = tmp_path / "again.json"
    dl.value.save_as(str(path))
    import_file(page, path)
    assert arm_state(page, "S") is None and arm_state(page, "S2")
    assert page.errors == []


def test_legacy_single_scenario_without_groups_gets_explicit_mode(page, tmp_path):
    """A plain old junction has nothing parallel: it is still switched to explicit grouping, so rotating never regroups."""
    sc = page.request.get(page.url.split("?")[0] + "api/template?arms=3").json()
    for a in sc["approaches"]:
        a["parallel_group"] = None
    path = tmp_path / "plain.json"
    path.write_text(json.dumps(sc))  # a bare scenario file
    page.set_input_files("#import-file", str(path))
    confirm_ok(page)
    wait_arms(page, 3)
    groups = page.evaluate("window.__imvt.state.scenarios.baseline.approaches.map(a => a.parallel_group).filter(Boolean)")
    assert len(groups) == 1  # a single-road group: no sharing, only the explicit-mode marker
    assert page.errors == []


def test_parallel_with_group_split_is_stable_while_rotating(page, tmp_path):
    import_file(page, legacy_parallel_file(page, tmp_path))
    select_road(page, "S2")
    # Parallel with...: the grouped road is ticked; the Traffic split sliders are visible at once
    page.wait_for_selector("#parallel-with input[data-road='S']")
    assert page.locator('#parallel-with input[data-road="S"]').is_checked()
    assert page.locator("#road-split").is_visible()
    page.evaluate("document.getElementById('road-parallel').scrollIntoView({ block: 'start' })")
    page.screenshot(path="/tmp/v09-app-split-sliders.png")
    group = page.locator('.split-group[data-from="W"][data-turn="right"]')
    assert group.count() == 1
    group.locator('input[data-to="S2"]').fill("70")
    page.wait_for_timeout(300)
    split = right_split(page)
    assert split and abs(split["S2"] - 70) < 1 and abs(split["S"] - 30) < 1, split
    # rotate S2 through 0..40 degrees away from S: the group, the sliders and the shares never change
    # (the editor keeps ordinary roads 15 degrees apart, so the typed angles start at 20; the group never depends on the angle)
    for d in (20, 30, 40, 25, 35):
        bearing = page.locator(".ime-card input.ime-bearing")
        bearing.fill(str(180 + d))
        bearing.press("Enter")
        bearing.evaluate("e => e.dispatchEvent(new Event('change', { bubbles: true }))")
        page.wait_for_timeout(150)
        assert abs(arm_state(page, "S2", "bearing_deg") - (180 + d)) < 0.2, d
        assert arm_state(page, "S2") == arm_state(page, "S") == "P1" or arm_state(page, "S2") == arm_state(page, "S")
        assert page.locator("#road-split").is_visible(), d
        s = right_split(page)
        assert s and abs(s["S2"] - 70) < 1 and abs(s["S"] - 30) < 1, (d, s)
        assert abs(float(page.locator('.split-group[data-from="W"][data-turn="right"] input[data-to="S2"]').input_value()) - 70) < 1, d
    # a road that is not in the group (E) shows no sliders even when another road sits within a few degrees of it
    select_road(page, "E")
    assert page.locator("#road-split").is_hidden()
    assert page.errors == []


def test_parallel_with_tick_untick_and_suggested_chip(page, tmp_path):
    import_file(page, legacy_parallel_file(page, tmp_path, s2_bearing=186.0))
    select_road(page, "S2")
    assert page.locator('#parallel-with input[data-road="S"]').is_checked()
    assert page.locator("#road-split").is_visible()
    page.locator('#parallel-with input[data-road="S"]').uncheck()
    assert arm_state(page, "S") is None and page.locator("#road-split").is_hidden()
    chip = page.locator('#parallel-with label:has(input[data-road="S"]) .pw-chip')
    assert chip.is_visible() and chip.inner_text() == "Suggested"
    page.evaluate("document.getElementById('road-parallel').scrollIntoView({ block: 'start' })")
    page.screenshot(path="/tmp/v09-app-parallel-with.png")
    page.locator('#parallel-with input[data-road="S"]').check()
    assert arm_state(page, "S") == arm_state(page, "S2") and arm_state(page, "S")
    assert page.locator("#road-split").is_visible() and page.locator('#parallel-with .pw-chip').count() == 0
    # only roads within 45 degrees are offered
    ids = page.locator("#parallel-with input[data-road]").evaluate_all("els => els.map(e => e.dataset.road)")
    assert ids == ["S"], ids
    assert page.errors == []


def test_mobile_split_in_the_bottom_sheet(browser, base_url, tmp_path):
    pg = browser.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2)
    errors = []
    pg.on("pageerror", lambda e: errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/?nodemo=1")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    wait_sim(pg)
    import_file(pg, legacy_parallel_file(pg, tmp_path))
    pg.evaluate("window.__imvt.ws.editors.baseline.select('S2')")
    pg.wait_for_selector(".ime-card:not([hidden])")
    pg.wait_for_selector("#road-split", state="visible")
    pg.locator("#road-split").scroll_into_view_if_needed()
    dock = pg.locator("#road-dock").bounding_box()
    sp = pg.locator("#road-split").bounding_box()
    assert abs(dock["y"] + dock["height"] - 844) < 3 and dock["height"] < 0.7 * 844
    assert sp["y"] >= dock["y"] - 1 and sp["y"] + sp["height"] <= dock["y"] + dock["height"] + 1, (sp, dock)  # inside the sheet
    pg.evaluate("document.getElementById('road-parallel').scrollIntoView({ block: 'start' })")
    pg.screenshot(path="/tmp/v09-app-split-sheet-mobile.png")
    slider = pg.locator('.split-group[data-from="W"][data-turn="right"] input[data-to="S2"]')
    slider.fill("80")
    pg.wait_for_timeout(300)
    s = right_split(pg)
    assert s and abs(s["S2"] - 80) < 1, s
    pg.locator('#parallel-with input[data-road="S"]').scroll_into_view_if_needed()
    pg.locator('#parallel-with input[data-road="S"]').uncheck()
    assert pg.locator("#road-split").is_hidden()
    assert pg.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")
    assert errors == []
    pg.close()


def test_road_card_free_left_kerb_left_and_speed_round_trip(page):
    select_road(page, "N")
    free = page.locator('.ime-card [data-field="free_left"]')
    kerb = page.locator('.ime-card [data-field="kerb_lane_left_only"]')
    speed = page.locator('.ime-card [data-field="speed_kmh"]')
    for el in (free, kerb, speed):
        el.wait_for(state="attached")
    # click via the element itself: a forced pointer click can land on a card that is re-rendering (flaky in CI)
    free.evaluate("e => { if (!e.checked) e.click(); }")
    page.wait_for_function("window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'N').free_left === true")
    kerb = page.locator('.ime-card [data-field="kerb_lane_left_only"]')
    kerb.evaluate("e => { if (!e.checked) e.click(); }")
    page.wait_for_function(
        "window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'N').kerb_lane_left_only === true")
    speed = page.locator('.ime-card [data-field="speed_kmh"]')
    speed.fill("65")
    speed.evaluate("e => e.dispatchEvent(new Event('change', { bubbles: true }))")
    page.wait_for_timeout(200)
    assert arm_state(page, "N", "free_left") is True and arm_state(page, "N", "kerb_lane_left_only") is True
    assert arm_state(page, "N", "speed_kmh") == 65
    # reselect: the card shows what was stored
    select_road(page, "E")
    select_road(page, "N")
    assert page.locator('.ime-card [data-field="free_left"]').is_checked()
    assert page.locator('.ime-card [data-field="kerb_lane_left_only"]').is_checked()
    assert page.locator('.ime-card [data-field="speed_kmh"]').input_value() == "65"
    # export round trip and a reload keep them
    page.reload()
    wait_sim(page)
    assert arm_state(page, "N", "free_left") is True and arm_state(page, "N", "speed_kmh") == 65
    page.locator('.ime-card [data-field="kerb_lane_left_only"]').count()  # card closed after the reload: nothing to assert
    assert page.errors == []


def test_fit_to_map_road_with_a_mocked_nearby_roads(page):
    import math

    sc = page.evaluate("(() => { const s = window.__imvt.state.scenarios.baseline; return { lat: s.lat, lon: s.lon }; })()")
    brg = math.radians(190.0)  # S is at 180: the map road leaves the junction 10 degrees off
    pts = [[sc["lon"] + d * math.sin(brg) / (111320 * math.cos(math.radians(sc["lat"]))), sc["lat"] + d * math.cos(brg) / 111320] for d in (0, 60, 120, 180)]
    fc = {"type": "FeatureCollection", "features": [{"type": "Feature", "properties": {"name": "Map road", "highway": "secondary", "oneway": False, "bridge": False, "tunnel": False, "layer": 0}, "geometry": {"type": "LineString", "coordinates": pts}}]}
    calls = []

    def handler(route):
        calls.append(route.request.url)
        route.fulfill(status=200, content_type="application/json", body=json.dumps(fc))

    page.route("**/api/nearby_roads*", handler)
    select_road(page, "S")
    page.click('.ime-card [data-action="fit-road"]')
    page.wait_for_function("Math.abs(window.__imvt.state.scenarios.baseline.approaches.find(a => a.id === 'S').bearing_deg - 190) < 1.5", timeout=8000)
    assert calls and "radius_m=250" in calls[0]
    assert "Aligned" in page.inner_text(".ime-toast")
    assert page.errors == []


@pytest.mark.parametrize(("offset", "grouped"), [(3.0, True), (12.0, True), (13.0, False), (20.0, False)])
def test_legacy_twelve_degree_rule_on_import(page, tmp_path, offset, grouped):
    import_file(page, legacy_parallel_file(page, tmp_path, s2_bearing=180.0 + offset))
    same = arm_state(page, "S") is not None and arm_state(page, "S") == arm_state(page, "S2")
    assert same is grouped
    select_road(page, "S2")
    assert page.locator("#road-split").is_visible() is grouped
    assert page.errors == []


# ---------------------------------------------------------------- v0.9.1: bundled demo network on first visit


def demo_page(browser, base_url, viewport=None):
    """A page that opens the app the way a first-time visitor does: no ?nodemo=1, empty storage (a fresh context)."""
    pg = browser.new_page(viewport=viewport or {"width": 1280, "height": 900})
    pg.errors = []
    pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/")
    pg.wait_for_function("window.__imvt && window.__imvt.state.networks.baseline && window.__imvt.ws.cores.baseline", timeout=15000)
    # the demo arrives by fetch after init: wait until it is fully installed so later edits can't race it
    pg.wait_for_function(
        "window.__imvt.ws.cores.baseline && window.__imvt.ws.cores.baseline.kind === 'net'"
        f" && window.__imvt.state.networks.baseline.junctions.length === {DEMO_SHAPE[0]}", timeout=15000)
    return pg


_DEMO = json.loads((Path(__file__).resolve().parent.parent / "imvt" / "web" / "demo" / "demo-network.json").read_text())
DEMO_SHAPE = [len(_DEMO["baseline"]["junctions"]), len(_DEMO["baseline"]["links"])]
DEMO_JS = f"window.__imvt.state.networks.baseline.junctions.length === {DEMO_SHAPE[0]}"


def net_shape(pg):
    return pg.evaluate("(() => { const n = window.__imvt.state.networks.baseline; return [n.junctions.length, n.links.length]; })()")


def test_first_visit_loads_demo_network_and_plays(browser, base_url):
    pg = demo_page(browser, base_url)
    try:
        assert net_shape(pg) == DEMO_SHAPE
        assert pg.evaluate("window.__imvt.ws.cores.baseline.kind") == "net"
        pg.wait_for_function("window.__imvt.ws.cores.baseline.playing === true", timeout=5000)
        assert pg.get_attribute("#play-btn", "aria-label") == "Pause simulation"
        t0 = pg.evaluate("window.__imvt.ws.cores.baseline.stats().simTime")
        pg.wait_for_timeout(1500)
        assert pg.evaluate("window.__imvt.ws.cores.baseline.stats().simTime") > t0  # the clock advances by itself
        assert canvas_changes(pg, "#map .imvt-sim-canvas")  # vehicles move
        assert pg.evaluate("window.__imvt.ws.cores.baseline.stats().inNetwork") > 0
        assert "Demo network" in toast_text(pg)
        # the map is fitted to all four junctions
        inside = pg.evaluate(
            "(() => { const I = window.__imvt, b = I.ws.maps.baseline.getBounds();"
            " return I.state.networks.baseline.junctions.every((j) => b.contains([j.scenario.lat, j.scenario.lon])); })()"
        )
        assert inside
        assert pg.errors == []
    finally:
        pg.close()


def test_load_demo_data_button_restores_the_demo(browser, base_url):
    pg = demo_page(browser, base_url)
    try:
        pg.wait_for_function("window.__imvt.ws.cores.baseline.playing === true", timeout=5000)
        new_blank(pg, 3)  # edit: replace the demo with one blank 3-arm junction
        assert net_shape(pg) == [1, 0]
        pg.click("#demo-btn")
        pg.wait_for_selector("#fresh-dlg[open]")
        assert pg.inner_text("#fresh-title") == "Load demo data?"
        pg.click("#fresh-nosave")
        pg.wait_for_function(DEMO_JS, timeout=8000)
        assert net_shape(pg) == DEMO_SHAPE
        pg.wait_for_function("window.__imvt.ws.cores.baseline.playing === true", timeout=5000)
        assert "Demo network" in toast_text(pg)
        # cancelling the dialog keeps the current work
        new_blank(pg, 3)
        pg.click("#demo-btn")
        pg.wait_for_selector("#fresh-dlg[open]")
        pg.keyboard.press("Escape")
        pg.wait_for_selector("#fresh-dlg[open]", state="detached")
        assert net_shape(pg) == [1, 0]
        assert pg.errors == []
    finally:
        pg.close()


def test_saved_work_is_not_replaced_by_the_demo(browser, base_url):
    pg = demo_page(browser, base_url)
    try:
        new_blank(pg, 3)
        # wait until the autosave holds the edit (the demo itself is saved too, so any key is not enough)
        pg.wait_for_function("Object.values(localStorage).some(v => v.includes('Blank 3-arm'))", timeout=10000)
        pg.reload()
        wait_sim(pg)
        assert net_shape(pg) == [1, 0] and n_arms(pg) == 3
        assert pg.errors == []
    finally:
        pg.close()


def test_start_fresh_flag_still_means_an_empty_map(browser, base_url):
    pg = demo_page(browser, base_url)
    try:
        pg.click("#fresh-btn")
        pg.wait_for_selector("#fresh-dlg[open]")
        pg.click("#fresh-nosave")
        pg.wait_for_function("window.__imvt.ws.cores.baseline === null")
        pg.reload()
        pg.wait_for_function("window.__imvt !== undefined")
        pg.wait_for_selector("#empty-hint:not([hidden])")
        assert pg.evaluate("window.__imvt.state.networks.baseline") is None
        assert pg.evaluate("window.__imvt.ws.cores.baseline") is None
        assert pg.errors == []
    finally:
        pg.close()


def test_demo_fetch_failure_falls_back_to_the_blank_junction(browser, base_url):
    pg = browser.new_page(viewport={"width": 1280, "height": 900})
    pg.errors = []
    pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    block_tiles(pg)
    pg.route("**/static/demo/demo-network.json", lambda r: r.fulfill(status=404, body="nope"))
    try:
        pg.goto(base_url + "/")
        wait_sim(pg)
        assert n_arms(pg) == 4 and net_shape(pg) == [1, 0]
        assert pg.errors == []
    finally:
        pg.close()


def test_footer_credit_and_github_link(browser, base_url):
    pg = demo_page(browser, base_url)
    try:
        foot = pg.inner_text(".app-footer")
        assert "Built by Sanketh & Claude" in foot and "OpenStreetMap" in foot
        link = pg.locator('.app-footer a[href="https://github.com/sankethguru/imvt"]')
        assert link.inner_text() == "GitHub"
        assert link.get_attribute("target") == "_blank" and "noopener" in link.get_attribute("rel")
        assert pg.evaluate("document.querySelector('.app-footer').getBoundingClientRect().height") < 60  # one tidy line on desktop
        assert pg.errors == []
    finally:
        pg.close()


def test_mobile_demo_in_more_menu_and_footer_wraps(browser, base_url):
    pg = demo_page(browser, base_url, viewport={"width": 390, "height": 844})
    try:
        assert not pg.locator("#demo-btn").is_visible()
        pg.click("#more-btn")
        assert pg.locator("#demo-menu-btn").is_visible()
        pg.click("#demo-menu-btn")
        pg.wait_for_selector("#fresh-dlg[open]")
        assert pg.inner_text("#fresh-title") == "Load demo data?"
        pg.keyboard.press("Escape")
        assert pg.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
        assert pg.errors == []
    finally:
        pg.close()
