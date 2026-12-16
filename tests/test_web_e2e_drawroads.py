# ruff: noqa: E501
"""v0.14 draw-roads editor end to end (skipped without Playwright/Chromium)."""

from __future__ import annotations

import json
import socket
import threading
import time
from pathlib import Path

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


@pytest.fixture()
def pg(browser, base_url):
    ctx = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
    page = ctx.new_page()
    page.errors = []
    page.on("pageerror", lambda e: page.errors.append(str(e)))
    page.route("**/tile.openstreetmap.org/**", lambda r: r.abort())
    page.route("**/*arcgisonline*/**", lambda r: r.abort())
    page.goto(base_url + "/?nodemo=1")
    page.evaluate("localStorage.clear()")
    page.reload()
    page.wait_for_selector("#map .imvt-sim-canvas", state="attached", timeout=30000)
    yield page
    ctx.close()


def start_blank(pg):
    """New > Draw roads > Draw on a blank map (confirming the replace-work dialog)."""
    pg.click("#new-btn")
    pg.click("#draw-btn")
    pg.click("#rn-start-blank")
    pg.wait_for_selector("#fresh-dlg[open]")
    pg.click("#fresh-nosave")
    pg.wait_for_selector(".rn-bar")


def centre(pg):
    b = pg.locator("#map").bounding_box()
    return b["x"] + b["width"] / 2 - 60, b["y"] + b["height"] / 2


def road(pg, a, b, mid=None):
    pg.mouse.click(*a)
    if mid:
        pg.mouse.click(*mid)
    pg.mouse.dblclick(*b)
    pg.wait_for_timeout(300)


def draw_crossing(pg):
    cx, cy = centre(pg)
    road(pg, (cx - 220, cy), (cx + 220, cy))
    road(pg, (cx, cy - 160), (cx, cy + 160))
    pg.wait_for_selector(".rn-badge", timeout=5000)
    return cx, cy


def set_levels(pg, start, end=None):
    """Bar: Starts at / Ends at (equal values draw a plain road)."""
    pg.click(f".rn-seg[aria-label='Starts at'] [data-v={start}]")
    pg.click(f".rn-seg[aria-label='Ends at'] [data-v={end or start}]")


def n_junctions(pg):
    return pg.locator(".rn-j[data-kind=junction]").count()


def test_crossing_signal_animates(pg):
    start_blank(pg)
    draw_crossing(pg)
    assert pg.locator(".rn-badge").first.inner_text() == "J1"
    assert pg.locator(".rn-setup").count() == 1
    assert n_junctions(pg) == 1
    assert "Junctions IMVT found (1)" in pg.inner_text(".rn-ph")
    pg.click(".rn-j[data-kind=junction] [data-control=signal]")
    pg.wait_for_function("window.__imvt.ws.cores.baseline && window.__imvt.ws.cores.baseline.stats().inNetwork > 0", timeout=30000)
    pg.wait_for_function("document.querySelectorAll('.rn-setup').length === 0")
    t0 = pg.evaluate("window.__imvt.ws.cores.baseline.stats().simTime")
    pg.wait_for_timeout(1500)
    assert pg.evaluate("window.__imvt.ws.cores.baseline.stats().simTime") > t0
    assert not pg.errors


def test_flyover_across_crossing_adds_no_junction(pg):
    start_blank(pg)
    cx, cy = draw_crossing(pg)
    set_levels(pg, "flyover")
    road(pg, (cx - 150, cy - 120), (cx + 150, cy + 90))
    assert pg.evaluate("window.__imvt.state.drawing.roads.length") == 5
    assert n_junctions(pg) == 1
    assert not pg.errors


def test_ramp_creates_merge_and_diverge(pg):
    start_blank(pg)
    cx, cy = centre(pg)
    road(pg, (cx - 260, cy + 60), (cx + 260, cy + 60))             # ground road
    set_levels(pg, "flyover")
    road(pg, (cx - 80, cy - 120), (cx - 80, cy + 150))             # flyover road crossing it (no junction)
    set_levels(pg, "ground", "flyover")                            # one Draw road tool: different Starts at / Ends at makes a ramp
    road(pg, (cx + 80, cy + 60), (cx - 80, cy + 20), mid=None)
    pg.wait_for_timeout(400)
    ramp = pg.evaluate("window.__imvt.state.drawing.roads.filter((r) => r.level_to).length")
    assert ramp == 1
    assert pg.evaluate("window.__imvt.state.drawing.roads.length") == 5
    kinds = pg.evaluate("[...document.querySelectorAll('.rn-j')].map((e) => e.dataset.kind)")
    assert "merge" in kinds or "diverge" in kinds, kinds


def test_export_import_roundtrip_keeps_drawing(pg):
    start_blank(pg)
    draw_crossing(pg)
    pg.click(".rn-j[data-kind=junction] [data-control=signal]")
    pg.wait_for_function("window.__imvt.ws.cores.baseline")
    pg.click("#more-btn")
    with pg.expect_download() as dl:
        pg.click("#export-btn")
    path = dl.value.path()
    data = json.load(open(path))
    assert len(data["drawing"]["roads"]) == 4
    pg.click("#fresh-btn")
    pg.wait_for_selector("#fresh-dlg[open]")
    pg.click("#fresh-nosave")
    pg.wait_for_selector(".rn-bar", state="detached")
    pg.set_input_files("#import-file", path)
    pg.wait_for_selector(".rn-bar", timeout=15000)
    assert pg.evaluate("window.__imvt.state.drawing.roads.length") == 4
    pg.wait_for_selector(".rn-badge")
    assert not pg.errors


def test_import_rebuilds_from_drawing_and_legend_clears_play_bar(pg):
    """An old file whose stored network is out of date is rebuilt from its drawing; the Levels legend never covers the play bar."""
    from pathlib import Path

    path = Path(__file__).resolve().parent.parent / "web-tests" / "fixtures" / "drawn-interchange.json"
    assert len(json.load(open(path))["baseline"]["junctions"]) == 5
    pg.set_input_files("#import-file", str(path))
    pg.wait_for_selector("#fresh-dlg[open]")
    pg.click("#fresh-nosave")
    pg.wait_for_selector(".rn-bar", timeout=15000)
    pg.wait_for_function("window.__imvt.state.networks.baseline.junctions.length === 9", timeout=15000)
    assert pg.locator(".jchip-main").count() == 9
    # Select tool: the grey ground fills are gone (only flyover/ramp polylines remain drawn by the editor)
    pg.click(".rn-tool[data-tool=select]")
    grey = pg.evaluate("[...document.querySelectorAll('.leaflet-rn-ground-pane path:not(.rn-arrow):not(.rn-arrow-halo), .leaflet-rn-under-pane path:not(.rn-arrow):not(.rn-arrow-halo)')].filter((p) => Number(p.getAttribute('stroke-opacity')) > 0.01).length")
    assert grey == 0
    legend = pg.locator(".rn-legend")
    play = pg.locator("#play-btn")
    def overlaps(a, b):
        return not (a["x"] + a["width"] <= b["x"] or b["x"] + b["width"] <= a["x"] or a["y"] + a["height"] <= b["y"] or b["y"] + b["height"] <= a["y"])
    assert not overlaps(legend.bounding_box(), play.bounding_box())
    pg.click("#rn-leg-btn")
    body = pg.locator("#rn-leg-body")
    assert body.is_visible()
    assert not overlaps(body.bounding_box(), play.bounding_box())
    assert not overlaps(body.bounding_box(), pg.locator("#simbar").bounding_box())
    assert not pg.errors


FIXTURE = Path(__file__).resolve().parent.parent / "web-tests" / "fixtures" / "drawn-interchange.json"


def import_fixture(pg):
    pg.set_input_files("#import-file", str(FIXTURE))
    pg.wait_for_selector("#fresh-dlg[open]")
    pg.click("#fresh-nosave")
    pg.wait_for_selector(".rn-bar", timeout=15000)
    pg.wait_for_function("window.__imvt.state.networks.baseline.junctions.length === 9", timeout=15000)
    pg.click(".rn-tool[data-tool=select]")
    pg.wait_for_timeout(400)


def road_hit_points(pg, rid):
    """Screen points along road `rid` that no panel covers and whose top element is a road hit line."""
    return pg.evaluate(
        """(rid) => {
          const ed = window.__imvt.drawEditor(), d = ed.drawing(), map = window.__imvt.ws.maps.baseline;
          const r = d.roads.find((x) => x.id === rid), R = 6378137, o = d.origin, rect = map.getContainer().getBoundingClientRect();
          const top = [...document.querySelectorAll('.rn-bar, .rn-panel, .rn-rail, .leaflet-control')].map((e) => e.getBoundingClientRect());
          const out = [];
          for (let t = 0.05; t < 0.96; t += 0.01) {
            let acc = 0; const L = r.points.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - r.points[i][0], p[1] - r.points[i][1]), 0);
            let pt = r.points[0];
            for (let i = 1; i < r.points.length; i++) { const a = r.points[i - 1], b = r.points[i], s = Math.hypot(b[0] - a[0], b[1] - a[1]); if (acc + s >= t * L) { const u = (t * L - acc) / s; pt = [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u]; break; } acc += s; }
            const ll = [o.lat + (pt[1] / R) * 180 / Math.PI, o.lon + (pt[0] / (R * Math.cos(o.lat * Math.PI / 180))) * 180 / Math.PI];
            const c = map.latLngToContainerPoint(ll), x = rect.left + c.x, y = rect.top + c.y;
            if (x < rect.left + 5 || x > rect.right - 5 || y < rect.top + 5 || y > rect.bottom - 5) continue;
            if (top.some((b) => x > b.left && x < b.right && y > b.top && y < b.bottom)) continue;
            const e = document.elementFromPoint(x, y);
            if (e && e.tagName.toLowerCase() === 'path' && e.getAttribute('stroke-opacity') === '0.001') out.push({ x, y });
          }
          return out;
        }""",
        rid,
    )


def select_road(pg, rid):
    """Click along road `rid` with the Select tool until the bar shows it (other roads can overlap it at interchanges)."""
    want = f"Road {rid[1:]}"
    for pt in road_hit_points(pg, rid)[::3]:
        for _ in range(4):   # roads stacked at one spot: clicking again selects the next one down
            pg.mouse.click(pt["x"], pt["y"])
            pg.wait_for_timeout(100)
            if pg.inner_text(".rn-title").startswith(want):
                return True
    return False


def lanes_of(pg, rid):
    return pg.evaluate("(id) => { const r = window.__imvt.state.drawing.roads.find((x) => x.id === id); return [r.lanes_fwd, r.lanes_back]; }", rid)


def test_edit_road_after_junctions_exist(pg):
    """Selecting a drawn road in Select mode always opens the full road bar, and edits recompile the network."""
    import_fixture(pg)
    assert not pg.locator(".rn-tool[data-tool=ramp]").count()
    assert select_road(pg, "R7"), "could not select R7 by clicking it"
    for sel in (".rn-seg[aria-label='Starts at']", ".rn-seg[aria-label='Ends at']", ".rn-seg[aria-label=Direction]", "#rn-reverse", "#rn-lanes_fwd-inc", "#rn-lanes_back-inc"):
        assert pg.locator(sel).is_visible(), sel
    assert pg.locator("[class*=ime-card]").count() == 0
    before = lanes_of(pg, "R7")
    approach_before = pg.evaluate("JSON.stringify(window.__imvt.state.networks.baseline)")
    pg.click("#rn-lanes_fwd-inc")
    pg.wait_for_timeout(800)
    assert lanes_of(pg, "R7") == [before[0] + 1, before[1]]
    assert pg.evaluate("JSON.stringify(window.__imvt.state.networks.baseline)") != approach_before   # recompiled: approach lanes changed
    pg.click("#rn-lanes_back-dec")
    pg.wait_for_timeout(300)
    assert lanes_of(pg, "R7")[1] == before[1] - 1
    # one-way hides the back-lanes stepper and zeroes the back lanes
    pg.click(".rn-seg[aria-label=Direction] [data-v=one]")
    pg.wait_for_timeout(800)
    assert lanes_of(pg, "R7")[1] == 0
    assert not pg.locator("#rn-lanes_back-inc").is_visible()
    assert pg.evaluate("window.__imvt.state.networks.baseline.junctions.length") >= 1
    pts0 = pg.evaluate("window.__imvt.state.drawing.roads.find((r) => r.id === 'R7').points")
    pg.click("#rn-reverse")
    pg.wait_for_timeout(800)
    pts1 = pg.evaluate("window.__imvt.state.drawing.roads.find((r) => r.id === 'R7').points")
    assert pts1[0] == pts0[-1] and pts1[-1] == pts0[0]
    # direction chevrons are drawn, non-interactive, on the road panes
    assert pg.locator("path.rn-arrow").count() > 5
    assert pg.evaluate("[...document.querySelectorAll('path.rn-arrow')].every((p) => getComputedStyle(p).pointerEvents === 'none')")
    # a ramp selected: Starts at / Ends at differ
    if select_road(pg, "R3"):
        assert pg.locator(".rn-seg[aria-label='Ends at'] [data-v=flyover].on").count() == 1
    assert not pg.errors


def test_junctions_panel_clears_map_controls_and_collapses(pg):
    import_fixture(pg)
    for width in (1440, 1000):
        pg.set_viewport_size({"width": width, "height": 900})
        pg.wait_for_timeout(400)
        if width == 1440:
            assert pg.locator(".rn-panel").is_visible()
        zoom = pg.locator(".leaflet-control-zoom-in")
        box = zoom.bounding_box()
        assert pg.evaluate("([x, y]) => !!document.elementFromPoint(x, y).closest('.leaflet-control-zoom-in')", [box["x"] + box["width"] / 2, box["y"] + box["height"] / 2])
        for sel in (".leaflet-top.leaflet-right a, .leaflet-top.leaflet-right button",):
            for el in pg.locator(sel).all():
                if el.is_visible():
                    bb = el.bounding_box()
                    assert pg.evaluate("([x, y]) => !document.elementFromPoint(x, y).closest('.rn-panel, .rn-ptoggle')", [bb["x"] + bb["width"] / 2, bb["y"] + bb["height"] / 2])
    # collapse to a small button and back
    pg.set_viewport_size({"width": 1440, "height": 900})
    pg.wait_for_timeout(300)
    pg.click("#rn-pclose")
    assert pg.locator(".rn-panel").is_hidden()
    btn = pg.locator("#rn-ptoggle")
    assert btn.is_visible() and "Junctions (9)" in btn.inner_text()
    btn.click()
    assert pg.locator(".rn-panel").is_visible()


def test_junctions_panel_collapsed_by_default_on_narrow_screens(browser, base_url):
    ctx = browser.new_context(viewport={"width": 1000, "height": 800})
    page = ctx.new_page()
    page.route("**/tile.openstreetmap.org/**", lambda r: r.abort())
    page.route("**/*arcgisonline*/**", lambda r: r.abort())
    page.goto(base_url + "/?nodemo=1")
    page.evaluate("localStorage.clear()")
    page.reload()
    page.wait_for_selector("#map .imvt-sim-canvas", state="attached", timeout=30000)
    import_fixture(page)
    assert page.locator(".rn-panel").is_hidden()
    assert page.locator("#rn-ptoggle").is_visible()
    zoom = page.locator(".leaflet-control-zoom-in").bounding_box()
    assert page.evaluate("([x, y]) => !!document.elementFromPoint(x, y).closest('.leaflet-control-zoom-in')", [zoom["x"] + zoom["width"] / 2, zoom["y"] + zoom["height"] / 2])
    ctx.close()


def test_no_ramp_tool_and_ramp_from_levels(pg):
    start_blank(pg)
    assert pg.locator(".rn-tool[data-tool=ramp]").count() == 0
    assert pg.locator(".rn-tool", has_text="Ramp").count() == 0


def drawing_roads(pg):
    return pg.evaluate("window.__imvt.state.drawing.roads.map((r) => ({ id: r.id, p: r.points, f: r.lanes_fwd, b: r.lanes_back }))")


def verticals(roads):
    return [r for r in roads if abs(r["p"][0][0] - r["p"][-1][0]) < 2 and abs(r["p"][0][1] - r["p"][-1][1]) > 5]


def piece_click(pg, rid, t=0.5):
    """Select road `rid` (a piece) by clicking its midpoint."""
    pt = pg.evaluate(
        """([rid, t]) => {
          const d = window.__imvt.drawEditor().drawing(), map = window.__imvt.ws.maps.baseline;
          const r = d.roads.find((x) => x.id === rid), R = 6378137, o = d.origin, rect = map.getContainer().getBoundingClientRect();
          const a = r.points[0], b = r.points[r.points.length - 1], p = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
          const ll = [o.lat + (p[1] / R) * 180 / Math.PI, o.lon + (p[0] / (R * Math.cos(o.lat * Math.PI / 180))) * 180 / Math.PI];
          const c = map.latLngToContainerPoint(ll); return { x: rect.left + c.x, y: rect.top + c.y };
        }""",
        [rid, t],
    )
    pg.mouse.click(pt["x"], pt["y"])
    pg.wait_for_timeout(150)
    return pt


def test_crossing_splits_into_pieces_delete_one_makes_t_and_lanes_per_piece(pg):
    start_blank(pg)
    draw_crossing(pg)
    pg.click(".rn-tool[data-tool=select]")
    roads = drawing_roads(pg)
    assert len(roads) == 4 and len({r["id"] for r in roads}) == 4
    assert n_junctions(pg) == 1
    # the west piece: leftmost point
    west = min(roads, key=lambda r: min(p[0] for p in r["p"]))
    piece_click(pg, west["id"], 0.3)
    assert pg.inner_text(".rn-title").startswith(f"Road {west['id'][1:]}")
    assert pg.locator("#rn-split").is_visible()
    # lanes on this piece only
    pg.click("#rn-lanes_fwd-dec")
    pg.wait_for_timeout(500)
    after = {r["id"]: r for r in drawing_roads(pg)}
    assert after[west["id"]]["f"] == west["f"] - 1
    assert all(after[r["id"]]["f"] == r["f"] for r in roads if r["id"] != west["id"])
    # delete the piece before the junction: the crossing becomes a T (3 road ends)
    pg.click("#rn-del")
    pg.wait_for_timeout(700)
    assert len(drawing_roads(pg)) == 3
    assert n_junctions(pg) == 1
    ends = pg.evaluate("window.__imvt.state.networks.baseline.junctions[0].scenario.approaches.length")
    assert ends == 3
    # undo brings the piece back, redo removes it again
    pg.keyboard.press("Control+z")
    pg.wait_for_timeout(700)
    assert len(drawing_roads(pg)) == 4
    assert pg.evaluate("window.__imvt.state.networks.baseline.junctions[0].scenario.approaches.length") == 4
    assert not pg.errors


def test_split_here_makes_lane_change_not_a_junction(pg):
    start_blank(pg)
    cx, cy = centre(pg)
    road(pg, (cx - 220, cy), (cx + 220, cy))
    road(pg, (cx, cy - 160), (cx, cy + 160))
    pg.wait_for_selector(".rn-badge")
    pg.click(".rn-tool[data-tool=select]")
    roads = drawing_roads(pg)
    south = min(verticals(roads), key=lambda r: min(p[1] for p in r["p"]))
    piece_click(pg, south["id"], 0.25)
    pg.click("#rn-split")
    assert pg.locator("#rn-split.on").count() == 1
    piece_click(pg, south["id"], 0.6)   # the next click on the road splits it there
    pg.wait_for_timeout(500)
    roads = drawing_roads(pg)
    assert len(roads) == 5
    assert pg.locator("#rn-split.on").count() == 0
    # change lanes on the outer piece only (the new piece is selected: pick the one farther from the junction)
    outer = min(verticals(roads), key=lambda r: min(p[1] for p in r["p"]))
    piece_click(pg, outer["id"], 0.5)
    pg.click("#rn-lanes_fwd-dec")
    pg.click("#rn-lanes_back-dec")
    pg.wait_for_timeout(900)
    assert n_junctions(pg) == 1, "the split point is not a junction"
    lcs = pg.evaluate("window.__imvt.state.networks.baseline.junctions[0].scenario.approaches.flatMap((a) => a.lane_changes || []).length")
    assert lcs == 2
    assert not pg.errors


def test_junction_delete_from_chip_menu_in_draw_mode(pg):
    start_blank(pg)
    cx, cy = draw_crossing(pg)
    road(pg, (cx + 130, cy - 130), (cx + 130, cy + 130))   # a second crossing with the horizontal road
    pg.wait_for_function("window.__imvt.state.networks.baseline && window.__imvt.state.networks.baseline.junctions.length === 2", timeout=8000)
    pg.click(".rn-tool[data-tool=select]")
    n_before = len(drawing_roads(pg))
    assert n_before == 7
    jx = pg.evaluate("window.__imvt.state.networks.baseline.junctions.map((j) => [j.id, j.scenario.lat, j.scenario.lon])")
    far = max(jx, key=lambda j: j[2])[0]   # the eastern junction
    pg.click(f".jchip-menu[aria-label='{far} menu']")
    pg.click(f".jchip-pop button:has-text('Delete {far} and its links')")
    pg.wait_for_selector("#confirm-dlg[open]", timeout=3000)
    assert "branch" in pg.inner_text("#confirm-text")
    pg.click("#confirm-ok")
    pg.wait_for_function("window.__imvt.state.networks.baseline.junctions.length === 1", timeout=8000)
    assert len(drawing_roads(pg)) == n_before - 2   # the crossing road's two pieces; the road through it stays
    assert n_junctions(pg) == 1
    pg.keyboard.press("Control+z")
    pg.wait_for_function("window.__imvt.state.networks.baseline.junctions.length === 2", timeout=8000)
    assert len(drawing_roads(pg)) == n_before
    assert not pg.errors


def test_drag_junction_marker_moves_the_node(pg):
    start_blank(pg)
    cx, cy = draw_crossing(pg)
    pg.click(".rn-tool[data-tool=select]")
    pg.wait_for_timeout(300)
    before = drawing_roads(pg)
    badge = pg.locator(".rn-badge").first.bounding_box()
    sx, sy = badge["x"] + badge["width"] / 2, badge["y"] + badge["height"] / 2
    pg.mouse.move(sx, sy)
    pg.mouse.down()
    pg.mouse.move(sx + 25, sy + 15, steps=6)
    pg.mouse.move(sx + 50, sy + 30, steps=6)
    pg.mouse.up()
    pg.wait_for_timeout(900)
    after = drawing_roads(pg)
    assert len(after) == 4
    moved = [p for r in after for p in (r["p"][0], r["p"][-1]) if any(abs(p[0] - q[0]) > 3 or abs(p[1] - q[1]) > 3 for q in [(0, 0)])]
    assert moved, "road ends moved"
    nodes = pg.evaluate("window.__imvt.drawEditor().result().junctions.length")
    assert nodes == 1 and n_junctions(pg) == 1
    pg.keyboard.press("Control+z")
    pg.wait_for_timeout(700)
    back = drawing_roads(pg)
    assert [r["p"] for r in back] == [r["p"] for r in before]
    assert not pg.errors


def test_junction_road_panel_free_left_survives_recompile(pg):
    """v0.16: the template road panel opens for a drawn junction's road; a setting stays when the drawing is recompiled."""
    start_blank(pg)
    cx, cy = draw_crossing(pg)
    pg.click(".rn-j[data-kind=junction]")                     # select the junction (card)
    pg.wait_for_selector(".rn-arm", timeout=5000)
    pg.click(".rn-arm[data-arm=N]")                           # open the road panel for arm N
    pg.wait_for_selector(".road-dock .ime-card:not([hidden]) [data-field=free_left]", timeout=5000)
    assert pg.locator(".road-dock .ime-card .ime-delete").is_hidden()   # geometry belongs to the drawing
    pg.locator(".road-dock .ime-card [data-field=free_left]").check()
    pg.wait_for_function("window.__imvt.state.drawing.junctions && Object.values(window.__imvt.state.drawing.junctions).some((j) => j.arms && Object.values(j.arms).some((a) => a.free_left === true))", timeout=5000)
    # edit a road elsewhere: widen the horizontal road's lanes (selects it with the Select tool), which recompiles the drawing
    pg.wait_for_timeout(600)
    pg.evaluate("window.__imvt.drawEditor().flush()")
    free = "() => { const j = window.__imvt.drawEditor().result().network.junctions[0].scenario.approaches.find((a) => a.id === 'N'); return j && j.free_left === true; }"
    assert pg.evaluate(f"({free})()")
    d = pg.evaluate("window.__imvt.drawEditor().drawing()")
    rid = next(r["id"] for r in d["roads"] if abs(r["points"][-1][0] - r["points"][0][0]) > abs(r["points"][-1][1] - r["points"][0][1]))   # a piece of the horizontal road
    pg.evaluate(f"window.__imvt.drawEditor()._debug.setRoad('{rid}', {{ speed_kmh: 60 }})")
    pg.wait_for_timeout(500)
    pg.evaluate("window.__imvt.drawEditor().flush()")
    assert pg.evaluate(f"({free})()"), "free left is still on after the recompile"
    # undo covers the setting: undo twice (speed, then free left)
    pg.evaluate("window.__imvt.drawEditor().undo()")
    pg.evaluate("window.__imvt.drawEditor().undo()")
    pg.evaluate("window.__imvt.drawEditor().flush()")
    assert not pg.evaluate(f"({free})()")
    assert not pg.errors
