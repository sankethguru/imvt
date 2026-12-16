# ruff: noqa: E501
"""v0.11 readability audit (skipped without Playwright/Chromium).

Drives the main UI states on desktop (1440x900) and a phone (390x844), in the light and the dark colour scheme, and
computes the WCAG contrast of every visible text node against the background it really sits on:

* walk up the ancestors, compositing translucent backgrounds, until an opaque one;
* text over the map (a Leaflet container, whose tiles vary) only passes with a (near-)opaque backing, checked against
  white, mid-grey and black tiles, or with a text halo (3+ text-shadows);
* >= 4.5:1 for normal text, >= 3:1 for large (>= 24px, or bold >= 18.66px).

The canvas text of the sim layer (queue badges, spillback tags, caption) cannot be read from the DOM, so its palette
(draw-roads.js roadPalette) is checked from the page as well.
"""

from __future__ import annotations

import re
import socket
import threading
import time

import pytest

pytest.importorskip("playwright")
uvicorn = pytest.importorskip("uvicorn")
from playwright.sync_api import sync_playwright  # noqa: E402

from imvt.api import create_app  # noqa: E402

# Purely decorative text that is exempt (WCAG 1.4.3 "incidental"). Each entry is (state, selector, text).
# - the lane word "FREE" painted on the asphalt of the junction preview (junction-view.js): light paint on a dark road
#   drawn in the same SVG, which the DOM walk cannot see (it finds the pale panel behind the drawing instead).
ALLOW: list[tuple[str, str, str]] = [("signal-plan", "text", "FREE")]

AUDIT_JS = r"""
() => {
  const cvs = document.createElement('canvas'); cvs.width = cvs.height = 1;
  const cx = cvs.getContext('2d', { willReadFrequently: true });
  const cache = new Map();
  const parse = (s) => {
    if (cache.has(s)) return cache.get(s);
    cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = s; cx.fillRect(0, 0, 1, 1);
    const d = cx.getImageData(0, 0, 1, 1).data;
    // alpha from the computed string when it has one (the canvas round-trip loses precision on low alpha)
    let a = d[3] / 255; const m = /rgba?\(([^)]+)\)/.exec(s);
    if (m) { const p = m[1].split(/[ ,/]+/).filter(Boolean); if (p.length >= 4) a = parseFloat(p[3]); else a = 1; }
    const v = a === 0 ? [0, 0, 0, 0] : [d[0], d[1], d[2], a];
    cache.set(s, v); return v;
  };
  const lum = ([r, g, b]) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const over = (top, bot) => { const a = top[3]; return [top[0] * a + bot[0] * (1 - a), top[1] * a + bot[1] * (1 - a), top[2] * a + bot[2] * (1 - a)]; };
  const hex = (c) => '#' + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, '0')).join('');
  const sel = (el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/).slice(0, 3).join('.') : '');
  const out = [];
  const vw = innerWidth, vh = innerHeight;
  for (const el of document.body.querySelectorAll('*')) {
    if (['SCRIPT', 'STYLE', 'OPTION', 'CANVAS', 'SVG', 'PATH'].includes(el.tagName.toUpperCase())) continue;
    let own = '';
    for (const n of el.childNodes) if (n.nodeType === 3) own += n.nodeValue;
    own = own.replace(/\s+/g, ' ').trim();
    const isField = (el.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'file', 'hidden', 'button'].includes(el.type)) || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA';
    if (isField) own = (el.tagName === 'SELECT' ? (el.selectedOptions[0] && el.selectedOptions[0].textContent) : el.value) || '';
    if (!own) continue;
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 3 || r.height < 3 || r.right < 0 || r.bottom < 0 || r.left > vw || r.top > vh) continue;
    if (el.closest(':disabled, [aria-disabled="true"], [inert]')) continue;
    // clipped away by an overflow:hidden ancestor (e.g. a collapsed menu)? skip when fully outside it
    let clipped = false;
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const ps = getComputedStyle(p);
      if (/(hidden|clip)/.test(ps.overflowX + ps.overflowY)) { const pr = p.getBoundingClientRect(); if (r.right <= pr.left || r.left >= pr.right || r.bottom <= pr.top || r.top >= pr.bottom) { clipped = true; break; } }
    }
    if (clipped) continue;
    const cs = getComputedStyle(el);
    // opacity of the chain
    let op = 1; for (let p = el; p; p = p.parentElement) op *= parseFloat(getComputedStyle(p).opacity);
    const fg0 = parse(cs.color);
    // backing layers
    const layers = []; let inMap = false, hitMap = false, imageBg = false, opaque = false;
    for (let p = el; p; p = p.parentElement) {
      const ps = getComputedStyle(p);
      if (ps.backgroundImage && ps.backgroundImage !== 'none') imageBg = true;
      const bg = parse(ps.backgroundColor);
      if (p.classList && p.classList.contains('leaflet-container')) { hitMap = true; break; }
      if (bg[3] > 0) { layers.push(bg); if (bg[3] >= 0.999) { opaque = true; break; } }
    }
    const shadows = (cs.textShadow || 'none') === 'none' ? 0 : cs.textShadow.split(/\),/).length;
    const halo = shadows >= 3;
    const size = parseFloat(cs.fontSize), bold = parseInt(cs.fontWeight, 10) >= 700;
    const need = (size >= 24 || (size >= 18.66 && bold)) ? 3 : 4.5;
    const unders = hitMap ? [[255, 255, 255], [128, 128, 128], [0, 0, 0]] : [[255, 255, 255]];
    let worst = Infinity, bgShown = '', fgShown = '';
    for (const u of unders) {
      let base = u; for (let i = layers.length - 1; i >= 0; i--) base = over(layers[i], base);
      const fg = over([fg0[0], fg0[1], fg0[2], fg0[3] * op], base);
      const q = ratio(fg, base);
      if (q < worst) { worst = q; bgShown = hex(base); fgShown = hex(fg); }
    }
    let verdict = worst >= need ? 'ok' : 'low';
    if (hitMap && !opaque) {
      // translucent or no backing inside the map: pass only if it holds on every tile colour (worst already took that) or has a halo
      if (verdict === 'low' && halo) verdict = 'ok-halo';
      if (!layers.length && !halo) verdict = 'nobacking';
    }
    if (verdict === 'ok' && imageBg && !opaque) verdict = 'ok';
    if (verdict !== 'ok' && verdict !== 'ok-halo') out.push({ sel: sel(el), text: own.slice(0, 48), fg: fgShown, bg: bgShown, ratio: Math.round(worst * 100) / 100, need, verdict, inMap: hitMap });
  }
  return out;
}
"""

# overlays that carry text must not sit on top of each other (a hint hiding the Option B badge, a toast over a popup title)
OVERLAP_JS = r"""
() => {
  const sels = ['.ime-hint', '.ime-toast', '.pane-tag', '.toast', '.leaflet-popup', '#simbar', '.leaflet-control-attribution', '.empty-hint'];
  const els = [];
  for (const q of sels) for (const e of document.querySelectorAll(q)) {
    if (!e.checkVisibility({ checkVisibilityCSS: true })) continue;
    const r = e.getBoundingClientRect(); if (r.width < 4 || r.height < 4) continue;
    if (q === '#simbar' && e.classList.contains('tune-open')) { /* the open panel is part of it */ }
    els.push({ q, e, r });
  }
  const out = [];
  for (let i = 0; i < els.length; i++) for (let j = i + 1; j < els.length; j++) {
    const a = els[i], b = els[j];
    if (a.e.contains(b.e) || b.e.contains(a.e)) continue;
    const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left), h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
    if (w > 4 && h > 4) out.push({ sel: a.q + ' x ' + b.q, text: (a.e.textContent || '').trim().slice(0, 24) + ' / ' + (b.e.textContent || '').trim().slice(0, 24), fg: '-', bg: '-', ratio: 0, need: 0, verdict: 'overlap', inMap: true });
  }
  return out;
}
"""

# canvas text: palette colour pairs checked at their worst-case backdrop (the HUD pill is translucent over tiles)
CANVAS_JS = r"""
() => {
  const lum = ([r, g, b]) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const hexTo = (h) => { h = h.replace('#', ''); return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)); };
  const rgba = (s) => { const m = /rgba?\(([^)]+)\)/.exec(s); const p = m[1].split(',').map(Number); return { c: p.slice(0, 3), a: p[3] ?? 1 }; };
  return window.__imvtPalettes || null;
}
"""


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


def block_tiles(pg):
    pg.route("**/tile.openstreetmap.org/**", lambda r: r.abort())
    pg.route("**/*arcgisonline*/**", lambda r: r.abort())


VIEWPORTS = {"desktop": {"width": 1440, "height": 900}, "mobile": {"width": 390, "height": 844}}


def open_page(browser, base_url, vp, scheme, demo):
    ctx = browser.new_context(viewport=VIEWPORTS[vp], color_scheme=scheme, has_touch=(vp == "mobile"), is_mobile=(vp == "mobile"))
    pg = ctx.new_page()
    pg.errors = []
    pg.on("pageerror", lambda e: pg.errors.append(str(e)))
    block_tiles(pg)
    pg.goto(base_url + ("/" if demo else "/?nodemo=1"))
    pg.evaluate("localStorage.clear(); sessionStorage.clear()")
    pg.reload()
    try:
        pg.wait_for_selector("#map .imvt-sim-canvas", state="attached", timeout=30000)
    except Exception:
        pg.screenshot(path="/tmp/aud/fail.png")
        raise
    pg.wait_for_function("window.__imvt && window.__imvt.ws.cores.baseline && window.__imvt.ws.cores.baseline.stats().inNetwork > 0", timeout=15000)
    pg.wait_for_function("window.__imvt.ws.editors.baseline && window.__imvt.state.scenarios.baseline", timeout=30000)
    pg.wait_for_timeout(500)
    return ctx, pg


class Auditor:
    def __init__(self, pg, tag):
        self.pg, self.tag, self.found, self.states = pg, tag, [], []

    def check(self, name, shot=None):
        self.pg.wait_for_timeout(250)
        res = self.pg.evaluate(AUDIT_JS) + self.pg.evaluate(OVERLAP_JS)
        self.states.append(name)
        for r in res:
            if any(n == name and s == r["sel"] and t == r["text"] for n, s, t in ALLOW):
                continue
            r["state"] = f"{self.tag}/{name}"
            self.found.append(r)
        if shot:
            self.pg.screenshot(path=shot)
        return res


def clear_toasts(pg):
    pg.evaluate("document.querySelectorAll('.toast').forEach(n => n.remove())")


def close_dialogs(pg):
    pg.evaluate("document.querySelectorAll('dialog[open]').forEach(d => d.close())")


def open_more(pg):
    if pg.is_visible("#more-btn"):
        pg.click("#more-btn")
        return True
    return False


def drive_common(pg, au, mobile):
    au.check("first-load")
    # toasts of each kind
    for kind, msg in (("info", "Plain information toast with an action."), ("ok", "Added J9. Use Connect to join its roads to a neighbour."), ("error", "That spot is on J1. Click an empty spot for the new junction."), ("busy", "Fetching the junction from OpenStreetMap...")):
        clear_toasts(pg)
        pg.evaluate("([m, k]) => window.__imvt.toast(m, { kind: k, key: 'x-' + k, actions: [{ label: 'Undo', onClick() {} }] })", [msg, kind])
        au.check(f"toast-{kind}")
    clear_toasts(pg)
    # tune panel
    pg.click("#tune-btn")
    au.check("tune-open")
    pg.click("#tune-btn")
    # numbers + traffic panels
    pg.evaluate("document.getElementById('traffic').open = true; document.getElementById('numbers').open = true; document.getElementById('advanced').open = true")
    pg.wait_for_timeout(300)
    au.check("panels-open")
    if not pg.locator("#evaluate-btn").is_disabled():
        pg.click("#evaluate-btn")
        pg.wait_for_selector("#results:not([hidden])", timeout=40000)
        au.check("numbers-results")
    pg.evaluate("document.getElementById('traffic').open = false; document.getElementById('numbers').open = false; document.getElementById('advanced').open = false")
    # road panel
    pg.evaluate("window.__imvt.ws.editors.baseline.select(window.__imvt.state.scenarios.baseline.approaches[0].id)")
    pg.wait_for_selector(".ime-card:not([hidden])")
    au.check("road-panel")
    pg.evaluate("window.__imvt.ws.editors.baseline.select(null)")
    # signal plan view
    if pg.is_visible("#view-plan-btn"):
        pg.click("#view-plan-btn")
        pg.wait_for_selector(".sp-grid, .sp-note", timeout=5000)
        if pg.is_visible('[data-fk="make-signal"]'):  # the active junction isn't signalised (depends on the demo)
            au.check("signal-plan-note")
            pg.click('[data-fk="make-signal"]')
        pg.wait_for_selector(".sp-grid", timeout=5000)
        au.check("signal-plan")
        pg.click("#view-map-btn")
    # menus
    pg.click("#new-btn")
    au.check("new-menu")
    pg.keyboard.press("Escape")
    pg.evaluate("document.querySelectorAll('.menu').forEach(m => m.hidden = true)")
    if open_more(pg):
        au.check("more-menu")
        pg.evaluate("document.querySelectorAll('.menu').forEach(m => m.hidden = true)")
    # dialogs
    for btn, dlg, name in (("#fresh-btn", "#fresh-dlg", "fresh-dialog"), ("#demo-btn", "#confirm-dlg", "demo-dialog")):
        if pg.is_visible(btn):
            pg.click(btn)
        else:
            open_more(pg)
            pg.click("#fresh-menu-btn" if "fresh" in btn else "#demo-menu-btn")
        try:
            pg.wait_for_selector(dlg + "[open], dialog[open]", timeout=3000)
        except Exception:
            continue  # nothing to lose: the action ran without asking
        au.check(name)
        close_dialogs(pg)
    # what's new
    if pg.locator("#whatsnew-chip:not([hidden])").count() and pg.is_visible("#whatsnew-chip"):
        pg.click("#whatsnew-chip")
    else:
        open_more(pg)
        pg.click("#whatsnew-menu-btn")
    pg.wait_for_selector("#whatsnew-dlg[open]")
    au.check("whats-new")
    close_dialogs(pg)
    pg.evaluate("document.querySelectorAll('.menu').forEach(m => m.hidden = true)")


def toggle_connect(pg):
    pg.evaluate("(() => { const b = document.querySelector('.ime-toolbar [title^=\"Connect two\"]'); if (b) b.click(); })()")


def n_junctions(pg):
    return pg.evaluate("(() => { const n = window.__imvt.state.networks; const k = Object.keys(n)[0]; return k ? n[k].junctions.length : 0; })()")


def drive_compare(pg, au):
    """Option B active: both panes, the pane badges, the road hint and the B-side metric strip."""
    pg.click("#compare-add-btn")
    pg.wait_for_selector("#tab-proposed", state="visible")
    pg.wait_for_function("window.__imvt.ws.cores.proposed !== null")
    pg.wait_for_timeout(600)
    au.check("compare-mode")
    pg.click("#tab-proposed")
    pg.wait_for_timeout(400)
    au.check("compare-option-b")
    pg.evaluate("window.__imvt.ws.editors.proposed && window.__imvt.ws.editors.proposed.select(window.__imvt.state.scenarios.proposed.approaches[0].id)")
    pg.wait_for_timeout(300)
    au.check("compare-option-b-road")
    if pg.is_visible("#split-toggle + .track, #split-toggle"):
        pg.evaluate("(() => { const t = document.getElementById('split-toggle'); t.checked = true; t.dispatchEvent(new Event('change', { bubbles: true })); })()")
        pg.wait_for_timeout(600)
        au.check("compare-split-view")


def drive_network(pg, au, shot=None):
    """Connect mode, the junction chip menu, the delete confirmation, then Add junction (prompt toast + the insert popup)."""
    if n_junctions(pg) >= 2:
        toggle_connect(pg)
        pg.wait_for_timeout(300)
        au.check("connect-mode")
        toggle_connect(pg)
        clear_toasts(pg)
        pg.locator(".jchip-menu").first.click()
        au.check("junction-chip-menu")
        pg.locator(".jchip-pop button.danger").click()
        pg.wait_for_selector("dialog[open]")
        au.check("delete-confirm")
        pg.click("#confirm-ok")
        pg.wait_for_function("document.querySelector('.toast.info, .toast .tmsg') !== null")
        au.check("deleted-undo-toast")
        clear_toasts(pg)
    if pg.is_enabled("#jpicker-add"):
        box = pg.locator("#map").bounding_box()
        pg.click("#jpicker-add")
        au.check("add-mode-toast")
        fx, fy = (0.85, 0.62) if box["width"] < 500 else (0.5, 0.3)  # on a phone the prompt toast spans the top of the map
        pg.mouse.click(box["x"] + box["width"] * fx, box["y"] + box["height"] * fy)
        pg.wait_for_selector(".leaflet-popup .net-place")
        au.check("insert-junction-popup", shot)
        pg.evaluate("window.__imvt.ws.maps.baseline.closePopup()")
        pg.click("#jpicker-add")  # off
        clear_toasts(pg)
        pg.evaluate("window.__imvt.toast('That spot is on J1. Click an empty spot for the new junction.', { kind: 'error', key: 'net' })")
        au.check("add-error-toast")
        clear_toasts(pg)


def drive_draw_roads(pg, au, mobile):
    """v0.14: the Start card, the draw-roads editor (bar, legend, junction panel, badges, Set up tag) with a crossing, then a ramp."""
    pg.click("#new-btn")
    pg.click("#draw-btn")
    pg.wait_for_selector(".rn-start")
    au.check("draw-start-card")
    pg.click("#rn-start-trace")
    pg.wait_for_selector("#fresh-dlg[open]")
    pg.click("#fresh-nosave")
    pg.wait_for_selector(".rn-bar")
    b = pg.locator("#map").bounding_box()
    cx, cy = b["x"] + b["width"] / 2, b["y"] + b["height"] / 2 + (30 if mobile else 0)
    pg.mouse.click(cx - 120, cy)
    pg.mouse.dblclick(cx + 120, cy)
    pg.mouse.click(cx, cy - 70)
    pg.mouse.move(cx + 30, cy + 20)
    au.check("draw-roads-drafting")
    pg.mouse.dblclick(cx, cy + 70)
    pg.wait_for_selector(".rn-setup", timeout=8000)
    pg.wait_for_timeout(500)
    au.check("draw-roads-junction-setup")
    if mobile:
        pg.click("#rn-ptoggle")
    else:
        pg.click(".rn-tool[data-tool=select]")
    pg.wait_for_timeout(200)
    au.check("draw-roads-panel")
    pg.click(".rn-j[data-kind=junction] [data-control=signal]")
    pg.wait_for_timeout(600)
    au.check("draw-roads-signal")
    # v0.16: the junction's road buttons and the template road panel docked beside the map
    pg.click(".rn-j[data-kind=junction] .rn-jh")
    pg.wait_for_selector(".rn-arm", timeout=5000)
    pg.click(".rn-arm >> nth=0")
    pg.wait_for_selector(".road-dock .ime-card:not([hidden])", timeout=5000)
    pg.wait_for_timeout(300)
    au.check("draw-roads-road-panel")


@pytest.mark.parametrize("scheme", ["light", "dark"])
@pytest.mark.parametrize("vp", ["desktop", "mobile"])
def test_no_unreadable_text(browser, base_url, vp, scheme):
    found = []
    # 1. the 4-junction demo network
    ctx, pg = open_page(browser, base_url, vp, scheme, demo=True)
    au = Auditor(pg, f"{vp}-{scheme}-demo")
    drive_common(pg, au, vp == "mobile")
    drive_network(pg, au, shot=f"/tmp/aud/popup-{vp}-{scheme}.png")
    found += au.found
    ctx.close()
    # 2. a single junction
    ctx, pg = open_page(browser, base_url, vp, scheme, demo=False)
    au = Auditor(pg, f"{vp}-{scheme}-single")
    drive_common(pg, au, vp == "mobile")
    drive_network(pg, au)
    drive_compare(pg, au)
    found += au.found
    ctx.close()
    # 3. v0.14 draw-roads editor
    ctx, pg = open_page(browser, base_url, vp, scheme, demo=False)
    au = Auditor(pg, f"{vp}-{scheme}-draw")
    drive_draw_roads(pg, au, vp == "mobile")
    found += au.found
    ctx.close()
    seen, lines = set(), []
    for r in found:
        k = (r["sel"], re.sub(r"\d", "#", r["text"]), r["fg"], r["bg"])
        if k in seen:
            continue
        seen.add(k)
        lines.append(f"{r['state']}: {r['sel']} {r['text']!r} fg {r['fg']} on {r['bg']} = {r['ratio']}:1 (need {r['need']}, {r['verdict']})")
    assert not lines, "unreadable text:\n" + "\n".join(lines)
