# ruff: noqa: E501
"""v0.14 draw-roads editor end to end (skipped without Playwright/Chromium)."""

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
    pg.click(".rn-seg[aria-label=Level] [data-v=flyover]")
    road(pg, (cx - 150, cy - 130), (cx + 150, cy + 130))
    assert pg.evaluate("window.__imvt.state.drawing.roads.length") == 3
    assert n_junctions(pg) == 1
    assert not pg.errors


def test_ramp_creates_merge_and_diverge(pg):
    start_blank(pg)
    cx, cy = centre(pg)
    road(pg, (cx - 260, cy + 60), (cx + 260, cy + 60))             # ground road
    pg.click(".rn-seg[aria-label=Level] [data-v=flyover]")
    road(pg, (cx - 80, cy - 120), (cx - 80, cy + 150))             # flyover road crossing it (no junction)
    pg.click(".rn-tool[data-tool=ramp]")
    pg.click(".rn-seg[aria-label=Level] [data-v=ground]")
    road(pg, (cx + 80, cy + 60), (cx - 80, cy + 20), mid=None)
    pg.wait_for_timeout(400)
    ramp = pg.evaluate("window.__imvt.state.drawing.roads.filter((r) => r.level_to).length")
    assert ramp == 1
    assert pg.evaluate("window.__imvt.state.drawing.roads.length") == 3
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
    assert len(data["drawing"]["roads"]) == 2
    pg.click("#fresh-btn")
    pg.wait_for_selector("#fresh-dlg[open]")
    pg.click("#fresh-nosave")
    pg.wait_for_selector(".rn-bar", state="detached")
    pg.set_input_files("#import-file", path)
    pg.wait_for_selector(".rn-bar", timeout=15000)
    assert pg.evaluate("window.__imvt.state.drawing.roads.length") == 2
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
    grey = pg.evaluate("[...document.querySelectorAll('.leaflet-rn-ground-pane path, .leaflet-rn-under-pane path')].filter((p) => Number(p.getAttribute('stroke-opacity')) > 0.01).length")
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
