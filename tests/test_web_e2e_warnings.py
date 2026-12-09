# ruff: noqa: E501
"""v0.13 dropped-demand warnings end to end (skipped without Playwright/Chromium): a network with a turn whose destination road
has no outgoing lanes shows the amber "!" badge on that junction's chip, an amber note with the plain-words warning under its
results, and a toast once after the first evaluation of an imported network."""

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
from imvt.models import Approach, Control, Movement, NetJunction, Network, Scenario  # noqa: E402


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


def confirm_ok(pg):
    pg.wait_for_selector("#confirm-dlg[open], #fresh-dlg[open]")
    if pg.locator("#fresh-dlg[open]").count():
        pg.click("#fresh-save")
    else:
        pg.click("#confirm-ok")


def two_junction_network() -> dict:
    """J1: a clean 4-arm roundabout. J2: a T where road E has no outgoing lanes but N:left (turning towards E) has demand."""
    r_arms = [Approach(id=i, bearing_deg=b, lanes=2, exit_lanes=2) for i, b in (("N", 0), ("E", 90), ("S", 180), ("W", 270))]
    r_mv = [Movement(from_approach=a.id, turn=t, volume_vph=v) for a in r_arms for t, v in (("left", 60), ("through", 200), ("right", 60))]
    j1 = Scenario(name="Option", approaches=r_arms, movements=r_mv, control=Control(type="roundabout", inscribed_diameter_m=50), lat=13.0, lon=77.6)
    t_arms = [Approach(id="N", bearing_deg=0, lanes=2, exit_lanes=2), Approach(id="E", bearing_deg=90, lanes=2, exit_lanes=0), Approach(id="W", bearing_deg=270, lanes=2, exit_lanes=2)]
    t_mv = [Movement(from_approach="N", turn="right", volume_vph=300), Movement(from_approach="N", turn="left", volume_vph=454)]
    j2 = Scenario(name="Option", approaches=t_arms, movements=t_mv, control=Control(type="roundabout", inscribed_diameter_m=40), lat=13.01, lon=77.61)
    net = Network(
        name="Warn", junctions=[NetJunction(id="J1", scenario=j1), NetJunction(id="J2", scenario=j2)],
        links=[], inflows={f"J1:{i}": 260.0 for i in "NESW"} | {"J2:N": 754.0},
        turns={"J2:N": {"left": 60, "through": 0, "right": 40, "u_turn": 0}},
    )
    return {"version": 2, "baseline": json.loads(net.model_dump_json()), "proposed": None}


@pytest.fixture()
def page(browser, base_url, tmp_path):
    pg = browser.new_page(viewport={"width": 1440, "height": 900})
    pg.errors = []
    pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/?nodemo=1")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    wait_sim(pg)
    path = tmp_path / "warn.json"
    path.write_text(json.dumps(two_junction_network()))
    pg.set_input_files("#import-file", str(path))
    confirm_ok(pg)
    pg.wait_for_function("window.__imvt.state.networks.baseline.junctions.length === 2")
    yield pg
    pg.close()


def evaluate(pg):
    pg.evaluate("document.getElementById('numbers').open = true")
    pg.click("#evaluate-btn")
    pg.wait_for_selector("#results:not([hidden]) .rj-picker", timeout=20000)


def test_badge_on_the_junction_chip_and_note_under_the_results(page):
    assert page.locator(".jchip-warn").count() == 0  # nothing evaluated yet
    evaluate(page)
    badge = page.locator("#jpicker .jchip-warn")
    assert badge.count() == 1 and badge.get_attribute("data-warn-jid") == "J2"
    assert "J2" in badge.get_attribute("aria-label") and "nowhere to go" in badge.get_attribute("aria-label")
    assert badge.inner_text() == "!"
    # the result picker marks J2 too; J1 is clean and has no note
    assert page.locator(".rj-picker .jchip-warn").count() == 1
    assert page.locator("#results .dropped-note").count() == 0
    page.click("button.rj[data-rj='J2']")
    note = page.locator("#results .dropped-note")
    assert note.count() == 1
    text = note.inner_text()
    assert "about 452 veh/h turning left from road N have nowhere to go" in text  # 60 % of 754 veh/h
    assert "have nowhere to go" in text and "road E has no outgoing lanes" in text
    assert "Give road E outgoing lanes or set that turn to 0." in text
    page.click("button.rj[data-rj='J1']")
    assert page.locator("#results .dropped-note").count() == 0
    assert page.errors == []


def test_toast_once_after_the_first_evaluation_of_an_import(page):
    evaluate(page)
    toast = page.locator("#toasts .toast[data-key='dropped']")
    assert toast.count() == 1 and "J2" in toast.inner_text()
    toast.locator("button.tx").click()
    page.click("#evaluate-btn")
    page.wait_for_function("document.querySelector('#toasts [data-key=status]') && document.querySelector('#toasts [data-key=status]').innerText.includes('Numbers ready')")
    assert page.locator("#toasts .toast[data-key='dropped']").count() == 0  # not repeated on the next run
    assert page.locator("#jpicker .jchip-warn").count() == 1  # the badge stays
    assert page.errors == []


def test_fixing_the_road_clears_the_badge(page):
    evaluate(page)
    assert page.locator("#jpicker .jchip-warn").count() == 1
    page.evaluate(
        """() => { const n = window.__imvt.state.networks.baseline; const j = n.junctions.find((x) => x.id === 'J2');
        j.scenario.approaches.find((a) => a.id === 'E').exit_lanes = 2; }"""
    )
    page.click("#evaluate-btn")
    page.wait_for_function("document.querySelectorAll('#jpicker .jchip-warn').length === 0", timeout=20000)
    assert page.locator("#results .dropped-note").count() == 0
    assert page.errors == []


def test_toast_names_the_option_when_comparing(browser, base_url, tmp_path):
    data = two_junction_network()
    fixed = json.loads(json.dumps(data["baseline"]))
    for j in fixed["junctions"]:
        for a in j["scenario"]["approaches"]:
            a["exit_lanes"] = 2
    data["proposed"] = fixed  # Option B has no dropped demand, Option A (J2) does
    pg = browser.new_page(viewport={"width": 1440, "height": 900})
    pg.errors = []
    pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + "/?nodemo=1")
    pg.evaluate("localStorage.clear()")
    pg.reload()
    wait_sim(pg)
    path = tmp_path / "cmp.json"
    path.write_text(json.dumps(data))
    pg.set_input_files("#import-file", str(path))
    confirm_ok(pg)
    pg.wait_for_function("window.__imvt.state.compare === true")
    pg.evaluate("document.getElementById('numbers').open = true")
    pg.click("#compare-btn")
    pg.wait_for_selector("#toasts .toast[data-key='dropped']", timeout=20000)
    text = pg.locator("#toasts .toast[data-key='dropped']").inner_text()
    assert "Option A: J2" in text and "Option B" not in text
    assert pg.locator("#jpicker .jchip-warn").count() == 1  # chips show the active option (A)
    pg.click("#tab-proposed")
    pg.wait_for_function("document.querySelectorAll('#jpicker .jchip-warn').length === 0")
    assert pg.errors == []
    pg.close()
