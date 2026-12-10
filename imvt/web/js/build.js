// Build palette for IMVT: pick an item (bus stop, bus bay, barricade, median barrier, kerb railing, speed breaker), see a ghost that
// snaps to the road under the cursor (green = placeable, red + reason = not), click to place (drag along the road to stretch
// barriers). Placed objects are selected by clicking them, dragged along the road, edited in a docked panel and deleted.
//
// createBuildTool(opts) is created by map-editor.js and shares its history (every change goes through opts.commit).
//   opts: { L, map, container, getScenario, getGeometry, getOrigin, commit(next, rejectMsg) -> bool, toast(msg),
//           cardParent, getTool, requestTool(name), deselectRoad() }
//   api:  { open(), close(), isOpen(), pickItem(key), cancelItem(), item, selectObject(id), selectedId, clearSelection(),
//           deleteSelected(), refresh(), onKey(ev) -> bool, onToolChange(tool), paletteEl, cardEl, destroy() }
import { toLatLon, toXY } from "./geo.js";
import { drawObjects, makeTransform } from "./draw-roads.js";
import * as O from "./objects.js";
import * as E from "./scenario-edit.js";
import { VEHICLE_LABELS } from "./logic.js";

/* ------------------------------------------------------------------ small DOM helpers */
function h(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") e.className = v;
    else if (k === "text") e.textContent = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? "" : String(v));
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return e;
}
/** Parse a constant SVG string (our own icons only) into an element. */
function svgEl(markup, size) {
  const t = document.createElement("template");
  t.innerHTML = markup.trim();
  const s = t.content.firstElementChild;
  if (size) { s.setAttribute("width", size); s.setAttribute("height", size); }
  s.setAttribute("aria-hidden", "true"); s.setAttribute("focusable", "false");
  return s;
}
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const fmtM = (v) => `${Math.round(v * 10) / 10}`;

/* ------------------------------------------------------------------ icons (inline SVG, 32x32) */
const SV = (inner) => `<svg viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg" fill="none">${inner}</svg>`;
const KERB = '<path d="M2 24.5h28" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" opacity=".55"/>';
export const ICON = {
  bus_stop: SV(`${KERB}<rect x="4" y="7" width="17" height="4.6" rx="1.8" fill="#1f6f8b"/><rect x="5.6" y="11.6" width="2" height="9.4" rx=".6" fill="currentColor" opacity=".7"/><rect x="17.4" y="11.6" width="2" height="9.4" rx=".6" fill="currentColor" opacity=".7"/><rect x="8" y="12.4" width="9" height="6.6" rx="1" fill="#4db3d3" opacity=".55"/><rect x="9.6" y="17.6" width="5.8" height="1.4" rx=".6" fill="#1f6f8b"/><rect x="26" y="12.5" width="1.6" height="9" rx=".6" fill="currentColor" opacity=".7"/><circle cx="26.8" cy="9.4" r="4.4" fill="#1d5fd0"/><rect x="24.5" y="7.6" width="4.6" height="3.4" rx=".9" fill="#fff"/><rect x="25.1" y="9.6" width="3.4" height=".9" fill="#1d5fd0"/>`),
  bus_bay: SV(`<path d="M2 25h5l3-4.8h12l3 4.8h5" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" opacity=".55"/><rect x="9" y="12.2" width="14" height="7" rx="1.2" fill="none" stroke="#f5c400" stroke-width="1.8" stroke-dasharray="3 2"/><rect x="10.4" y="13.6" width="11.2" height="3.4" rx="1" fill="#f5c400" opacity=".8"/><rect x="9.4" y="5" width="13.2" height="3.8" rx="1.6" fill="#1f6f8b"/><rect x="10.6" y="8.8" width="1.6" height="2.4" fill="currentColor" opacity=".7"/><rect x="19.8" y="8.8" width="1.6" height="2.4" fill="currentColor" opacity=".7"/>`),
  barricade: SV(`<defs><pattern id="ib" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="3" height="6" fill="#ff7a1a"/><rect x="3" width="3" height="6" fill="#fff"/></pattern></defs><rect x="3" y="11" width="26" height="6.6" rx="1.4" fill="url(#ib)" stroke="#c4540a" stroke-width="1.1"/><path d="M6 17.6v6M26 17.6v6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" opacity=".6"/><path d="M7 28l2.4-6.4 2.4 6.4z" fill="#ff7a1a"/><path d="M20.2 28l2.4-6.4 2.4 6.4z" fill="#ff7a1a"/><rect x="7.6" y="25.4" width="3.6" height="1.2" fill="#fff"/><rect x="20.8" y="25.4" width="3.6" height="1.2" fill="#fff"/>`),
  median_barrier: SV(`<rect x="2" y="10" width="28" height="12" rx="3" fill="currentColor" opacity=".12"/><path d="M3 16h26" stroke="#6f7885" stroke-width="5" stroke-linecap="round"/><path d="M3 16h26" stroke="#c4ccd6" stroke-width="2.2" stroke-linecap="round"/><g fill="#eef2f6" stroke="#4a525d" stroke-width="1.1"><circle cx="6" cy="16" r="1.9"/><circle cx="12.7" cy="16" r="1.9"/><circle cx="19.3" cy="16" r="1.9"/><circle cx="26" cy="16" r="1.9"/></g>`),
  kerb_railing: SV(`${KERB}<path d="M3 15h26" stroke="#c9d1da" stroke-width="2" stroke-linecap="round"/><path d="M3 19h26" stroke="#c9d1da" stroke-width="1.2" stroke-linecap="round" opacity=".7"/><g stroke="currentColor" stroke-width="2" stroke-linecap="round" opacity=".75"><path d="M5 12.5v9M12 12.5v9M19 12.5v9M26 12.5v9"/></g>`),
  speed_breaker: SV(`<rect x="3" y="9" width="26" height="14" rx="2.4" fill="currentColor" opacity=".12"/><g stroke-linecap="butt"><path d="M7 21l4.5-8 4.5 8" stroke="#f5c400" stroke-width="3.2" stroke-linejoin="miter"/><path d="M14.8 21l4.5-8 4.5 8" stroke="#f5c400" stroke-width="3.2" stroke-linejoin="miter"/><path d="M11 21l4.5-8 4.5 8" stroke="currentColor" stroke-width="1.6" stroke-linejoin="miter" opacity=".8"/></g>`),
  lane_divider: SV(`<rect x="2" y="6" width="28" height="20" rx="2.6" fill="#59626f"/><path d="M3.6 8.6h24.8M3.6 23.4h24.8" stroke="#fff" stroke-width="1" opacity=".75"/><path d="M3 16h26" stroke="#fff" stroke-width="2.2"/><path d="M6.5 12.2h5M20.5 19.8h5" stroke="#f5c400" stroke-width="1.6" stroke-linecap="round" opacity=".9"/>`),
  build: SV(`<path d="M5 26l9-9" stroke="currentColor" stroke-width="3" stroke-linecap="round"/><path d="M13 9.2a5.4 5.4 0 017.5-1.9l-3.3 3.3 1.8 3.5 3.5 1.8 3.3-3.3a5.4 5.4 0 01-7.4 7.6" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>`),
  close: SV('<path d="M8 8l16 16M24 8L8 24" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/>'),
  trash: SV('<path d="M6 9h20M13 9V6h6v3M9 9l1 17h12l1-17M13.5 14v8M18.5 14v8" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'),
  minus: SV('<path d="M8 16h16" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/>'),
  plus: SV('<path d="M16 8v16M8 16h16" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/>'),
};
export const buildIcon = (key, size = 28) => svgEl(ICON[key] || ICON.build, size);

const CLASS_ORDER = ["bus", "auto", "taxi", "car", "two_wheeler"];
const HINT = {
  bus_stop: "Click a road's kerb to place the stop. Esc to cancel.",
  bus_bay: "Click a road's kerb to place the bay (needs 30 m of straight kerb). Esc to cancel.",
  barricade: "Click for a short closure or drag along the road to set its length. Esc to cancel.",
  median_barrier: "Drag along the road's median. Esc to cancel.",
  kerb_railing: "Drag along the kerb. Esc to cancel.",
  speed_breaker: "Click the road where the hump goes. Esc to cancel.",
  lane_divider: "Tap a lane line (the road needs two lanes in that direction) or drag along it. Esc to cancel.",
};

export function createBuildTool(opts) {
  const { L, map, container } = opts;
  const scenario = () => opts.getScenario();
  const geom = () => opts.getGeometry();
  const origin = () => opts.getOrigin();
  const toast = (m) => opts.toast && opts.toast(m);
  let open = false;
  let item = null;                 // active palette item (+ laneCount)
  let laneCount = 1;
  let selectedId = null;
  let hoverId = null;
  let target = null;               // { obj, ok, reason, point } latest snap result under the cursor
  let view = null;                 // eased copy of target.obj for drawing
  let pending = null;              // touch: ghost waiting for the Place button
  let press = null;                // pointer gesture in progress
  let pulseState = null;           // { obj, t0 }
  let raf = 0, destroyed = false;
  let lastPointer = null;

  /* ---------------------------------------------------------------- overlay canvas */
  const PANE = "imvt-build";
  const pane = map.getPane(PANE) || map.createPane(PANE);
  pane.style.zIndex = 440; pane.style.pointerEvents = "none";
  const canvas = h("canvas", { class: "imb-canvas", "aria-hidden": "true" });
  canvas.style.cssText = "position:absolute;left:0;top:0;pointer-events:none;";
  pane.appendChild(canvas);
  const ctx = canvas.getContext("2d");

  function transform() {
    const size = map.getSize();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const og = origin();
    const p0 = map.latLngToContainerPoint([og.lat, og.lon]);
    const e = toLatLon(og, 100, 0);
    const p1 = map.latLngToContainerPoint([e.lat, e.lon]);
    const cssScale = Math.hypot(p1.x - p0.x, p1.y - p0.y) / 100;
    const tf = makeTransform({ width: Math.round(size.x * dpr), height: Math.round(size.y * dpr), dpr, scale: cssScale * dpr });
    tf.ox = p0.x * dpr; tf.oy = p0.y * dpr; tf.cssW = size.x; tf.cssH = size.y;
    return tf;
  }
  function draw(now = performance.now()) {
    raf = 0;
    if (destroyed || !map._loaded) return;
    const tf = transform();
    if (!(tf.scale > 0) || tf.width < 2) return;
    if (canvas.width !== tf.width || canvas.height !== tf.height) { canvas.width = tf.width; canvas.height = tf.height; }
    canvas.style.width = `${tf.cssW}px`; canvas.style.height = `${tf.cssH}px`;
    L.DomUtil.setPosition(canvas, map.containerPointToLayerPoint([0, 0]));
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const g = geom();
    if (!g) return;
    let animating = false;
    // ease the ghost toward the snapped target so it glides along the road
    if (target && target.obj) {
      if (view && view.road === target.obj.road && view.side === target.obj.side && view.type === target.obj.type && view.id === target.obj.id) {
        const dS = target.obj.s_m - view.s_m, dL = (target.obj.length_m || 0) - (view.length_m || 0);
        if (Math.abs(dS) > 0.03 || Math.abs(dL) > 0.03) {
          const k = 0.38;
          view = { ...target.obj, s_m: view.s_m + dS * k, length_m: (view.length_m || 0) + dL * k };
          animating = true;
        } else view = { ...target.obj };
      } else view = { ...target.obj };
    } else view = null;
    const sc = scenario() || {};
    const mode = "map";
    if (view) drawObjects(ctx, g, { objects: [view] }, { tf, mode, ghost: { ok: !!target.ok } });
    const sel = selectedId && E.getObject(sc, selectedId);
    if (sel) {
      if (press && press.kind === "move" && press.moved) drawObjects(ctx, g, { objects: [sel] }, { tf, mode, outlineOnly: true, selectedId, alpha: 0.35 });
      else drawObjects(ctx, g, { objects: [sel] }, { tf, mode, outlineOnly: true, selectedId });
    }
    if (hoverId && hoverId !== selectedId) { const ho = E.getObject(sc, hoverId); if (ho) drawObjects(ctx, g, { objects: [ho] }, { tf, mode, outlineOnly: true, hoverId }); }
    if (pulseState) {
      const age = (now - pulseState.t0) / 650;
      if (age >= 1) pulseState = null;
      else { drawObjects(ctx, g, { objects: [pulseState.obj] }, { tf, mode, outlineOnly: true, ghost: { ok: true }, alpha: 1 - age }); animating = true; }
    }
    if (animating) schedule();
  }
  const schedule = () => { if (!raf && !destroyed) raf = requestAnimationFrame(draw); };
  const redraw = () => schedule();
  const onZoomAnim = () => { canvas.style.opacity = "0"; };
  const onZoomEnd = () => { canvas.style.opacity = ""; schedule(); };
  map.on("move zoom viewreset resize moveend", redraw);
  map.on("zoomanim", onZoomAnim); map.on("zoomend", onZoomEnd);

  /* ---------------------------------------------------------------- palette */
  const sheetQuery = () => container.clientWidth < 640 || window.innerWidth < 640;
  const palette = h("div", { class: "imb-palette", role: "dialog", "aria-label": "Build", hidden: true });
  const tiles = new Map();
  const lanesVal = h("output", { class: "imb-lanes-val", text: "1" });
  const optsRow = h("div", { class: "imb-opts", hidden: true },
    h("span", { class: "imb-opt-lbl", text: "Lanes closed" }),
    h("div", { class: "imb-stepper" },
      h("button", { type: "button", class: "ime-step", "aria-label": "Close fewer lanes", onclick: () => setLaneCount(laneCount - 1) }, buildIcon("minus", 18)),
      lanesVal,
      h("button", { type: "button", class: "ime-step", "aria-label": "Close more lanes", onclick: () => setLaneCount(laneCount + 1) }, buildIcon("plus", 18))));
  const status = h("div", { class: "imb-status", role: "status" });
  const cats = O.CATALOGUE.map((c) => h("section", { class: "imb-cat" },
    h("h4", { text: c.cat }),
    h("div", { class: "imb-grid", role: "group", "aria-label": c.cat },
      c.items.map((it) => {
        const b = h("button", { type: "button", class: "imb-item", "aria-pressed": "false", title: it.hint, "data-key": it.key, onclick: () => (item && item.key === it.key ? cancelItem() : pickItem(it.key)) },
          buildIcon(it.key, 34), h("span", { class: "imb-name", text: it.name }));
        tiles.set(it.key, b);
        return b;
      }))));
  palette.append(
    h("div", { class: "imb-head" }, h("span", { class: "imb-title" }, buildIcon("build", 20), h("strong", { text: "Build" })),
      h("button", { type: "button", class: "ime-x", "aria-label": "Close the Build palette", title: "Close", onclick: () => opts.requestTool("select") }, buildIcon("close", 18))),
    h("div", { class: "imb-body" }, ...cats), optsRow, status);
  L.DomEvent.disableClickPropagation(palette);
  L.DomEvent.disableScrollPropagation(palette);
  container.append(palette);

  function setLaneCount(n) {
    const max = Math.max(1, Math.max(...(geom() ? geom().arms.map((a) => Math.max(a.nEntry, a.nExit)) : [2])) - 1);
    laneCount = clamp(n, 1, max);
    lanesVal.textContent = String(laneCount);
    if (item) item = { ...item, laneCount };
    if (lastPointer) updateTarget(lastPointer);
  }
  function setStatus() {
    status.textContent = item ? (HINT[item.key] || "") : "Pick an item, then click the road. Click a placed object to edit it.";
    status.classList.toggle("on", !!item);
  }
  function pickItem(key) {
    const it = O.itemByKey(key);
    if (!it) return;
    if (opts.getTool() !== "build") opts.requestTool("build");
    clearSelection();
    item = { ...it, laneCount };
    for (const [k, b] of tiles) b.setAttribute("aria-pressed", String(k === key));
    optsRow.hidden = it.type !== "barricade";
    lanesVal.textContent = String(laneCount);
    target = null; view = null; pending = null; hideConfirm();
    container.classList.add("imb-placing");
    setStatus(); updateTip(); schedule();
  }
  function cancelItem() {
    item = null; target = null; view = null; pending = null; press = null; hideConfirm();
    for (const b of tiles.values()) b.setAttribute("aria-pressed", "false");
    optsRow.hidden = true;
    container.classList.remove("imb-placing");
    enableDrag();
    setStatus(); updateTip(); schedule();
  }
  /** The lane divider needs a direction with two or more lanes somewhere. */
  function updateTiles() {
    const t = tiles.get("lane_divider"), g = geom();
    if (!t) return;
    const ok = !g || g.arms.some((a) => a.nEntry >= 2 || a.nExit >= 2);
    t.disabled = !ok;
    t.title = ok ? O.itemByKey("lane_divider").hint : "Needs a road with two or more lanes in one direction";
    if (!ok && item && item.key === "lane_divider") cancelItem();
  }
  function showPalette() {
    updateTiles();
    palette.hidden = !(open && !selectedId);
    palette.classList.toggle("imb-sheet", sheetQuery());
  }

  /* ---------------------------------------------------------------- floating tip + touch confirm */
  const tip = h("div", { class: "imb-tip", hidden: true, role: "status" });
  container.append(tip);
  function updateTip() {
    if (!item || !lastPointer || !target || lastPointer.touch) { tip.hidden = true; return; }
    const ok = target.ok;
    const obj = target.obj;
    let msg;
    if (!ok) msg = target.reason || "Cannot place here";
    else if (obj) msg = O.isStretch(obj.type) ? `${O.objectName(obj)} · ${fmtM(obj.s_m)} to ${fmtM(obj.s_m + obj.length_m)} m` : `${O.objectName(obj)} · ${fmtM(obj.s_m)} m from the stop line`;
    else msg = "";
    tip.textContent = msg;
    tip.className = `imb-tip ${ok ? "ok" : "bad"}`;
    tip.hidden = !msg;
    const r = container.getBoundingClientRect();
    const x = lastPointer.cx - r.left, y = lastPointer.cy - r.top;
    const w = tip.offsetWidth || 120;
    tip.style.left = `${clamp(x + 16, 8, Math.max(8, container.clientWidth - w - 8))}px`;
    tip.style.top = `${clamp(y + 20, 8, Math.max(8, container.clientHeight - 40))}px`;
  }
  const confirmEl = h("div", { class: "imb-confirm", hidden: true, role: "group", "aria-label": "Place the object" },
    h("span", { class: "imb-confirm-text" }),
    h("button", { type: "button", class: "imb-btn primary", onclick: () => { if (pending) { const p = pending; pending = null; hideConfirm(); placeObject(p.obj); } } }, "Place"),
    h("button", { type: "button", class: "imb-btn", onclick: () => { pending = null; target = null; view = null; hideConfirm(); schedule(); } }, "Cancel"));
  L.DomEvent.disableClickPropagation(confirmEl);
  container.append(confirmEl);
  function showConfirm() {
    if (!pending) return hideConfirm();
    confirmEl.querySelector(".imb-confirm-text").textContent = pending.ok ? `${O.objectName(pending.obj)} here?` : pending.reason;
    confirmEl.querySelector(".primary").disabled = !pending.ok;
    confirmEl.hidden = false;
  }
  function hideConfirm() { confirmEl.hidden = true; }

  /* ---------------------------------------------------------------- placing */
  function placeObject(obj) {
    const sc = scenario();
    const v = O.canPlace(sc, geom(), obj);
    if (!v.ok) { toast(v.reason); return false; }
    const fresh = { ...obj, id: O.nextObjectId(sc, obj.id.replace(/\d+$/, "")) };
    if (!opts.commit(E.addObject(sc, fresh), "Cannot add more objects.")) return false;
    pulseState = { obj: fresh, t0: performance.now() };
    target = null; view = null; schedule();
    return true;
  }

  /* ---------------------------------------------------------------- pointer handling */
  const IGNORE = ".ime-toolbar, .imb-palette, .ime-card, .ime-menu, .imb-confirm, .leaflet-control, .ime-hint, .ime-toast, .ime-imgctl, .ldv-handle";
  const world = (ev) => {
    const r = container.getBoundingClientRect();
    const ll = map.containerPointToLatLng(L.point(ev.clientX - r.left, ev.clientY - r.top));
    return toXY(origin(), ll.lat, ll.lng);
  };
  const pressing = () => !!(press && press.kind === "stretch");
  const selectMode = () => opts.getTool() === "select" || (opts.getTool() === "build" && !item);
  function enableDrag() { try { map.dragging.enable(); } catch { /* map gone */ } }
  function disableDrag() { try { map.dragging.disable(); } catch { /* map gone */ } }

  function updateTarget(p) {
    if (!item || !geom()) { target = null; return; }
    const [x, y] = p.xy;
    if (press && press.kind === "stretch") {
      const r = O.stretchObject(scenario(), geom(), press.base, press.xy[0], press.xy[1], x, y, { drag: true });
      target = { obj: r.obj, ok: r.ok, reason: r.reason, point: p.xy, snap: press.snap };
    } else {
      const r = O.snapPlacement(scenario(), geom(), { ...item, laneCount }, x, y);
      target = r;
    }
    updateTip(); schedule();
  }
  function pointerInfo(ev) { return { xy: world(ev), cx: ev.clientX, cy: ev.clientY, touch: ev.pointerType === "touch" }; }

  function onMove(ev) {
    if (open && item && !(ev.target.closest && ev.target.closest(IGNORE))) {
      lastPointer = pointerInfo(ev);
      if (!(lastPointer.touch && !press && !pending)) updateTarget(lastPointer);
      return;
    }
    if (item) { tip.hidden = true; return; }
    if (selectMode() && !press && ev.buttons === 0 && !(ev.target.closest && ev.target.closest(IGNORE)) && geom()) {
      const o = O.hitObject(geom(), scenario(), ...world(ev), 0.6);
      const id = o ? o.id : null;
      if (id !== hoverId) { hoverId = id; container.classList.toggle("imb-hit", !!id); schedule(); }
    }
  }
  function onLeave() { if (item && !pending && !press) { target = null; view = null; tip.hidden = true; schedule(); } if (hoverId) { hoverId = null; container.classList.remove("imb-hit"); schedule(); } }

  function onDown(ev) {
    if (ev.button != null && ev.button > 0) return;
    if (ev.target.closest && ev.target.closest(IGNORE)) return;
    if (!geom()) return;
    const info = pointerInfo(ev);
    if (open && item) {
      lastPointer = info;
      const snap = O.snapPlacement(scenario(), geom(), { ...item, laneCount }, info.xy[0], info.xy[1]);
      if (O.isStretch(item.type) && snap.obj) {
        // click-drag along the road
        press = { kind: "stretch", xy: info.xy, base: snap.obj, snap: snap.snap, pointerId: ev.pointerId, cx: ev.clientX, cy: ev.clientY, moved: false };
        pending = null; hideConfirm();
        disableDrag(); swallow = true;
        ev.preventDefault(); ev.stopPropagation();
        target = snap; updateTip(); schedule();
        window.addEventListener("pointermove", onStretchMove); window.addEventListener("pointerup", onStretchUp, { once: true }); window.addEventListener("pointercancel", onStretchCancel, { once: true });
        return;
      }
      // point items: place on release unless the pointer travelled (a map pan)
      press = { kind: "tap", xy: info.xy, cx: ev.clientX, cy: ev.clientY, touch: info.touch, snap };
      if (info.touch) { target = snap; schedule(); }
      window.addEventListener("pointerup", onTapUp, { once: true }); window.addEventListener("pointercancel", () => { press = null; }, { once: true });
      return;
    }
    if (selectMode()) {
      const o = O.hitObject(geom(), scenario(), info.xy[0], info.xy[1], 0.6);
      if (!o) { return; }
      // pick the object up: click selects, a drag moves it along the road
      selectObject(o.id);
      const shape = O.placementShape(geom(), o);
      const arm = geom().arms.find((a) => a.id === o.road);
      const r = arm ? O.projectToRoad(arm, info.xy[0], info.xy[1]) : { s: o.s_m };
      press = { kind: "move", id: o.id, cx: ev.clientX, cy: ev.clientY, grab: r.s - o.s_m, moved: false, base: o, shape };
      swallow = true;
      disableDrag();
      ev.preventDefault(); ev.stopPropagation();
      window.addEventListener("pointermove", onObjMove); window.addEventListener("pointerup", onObjUp, { once: true }); window.addEventListener("pointercancel", onObjCancel, { once: true });
    }
  }
  let swallow = false;
  const stopIfSwallow = (ev) => { if (swallow) { ev.stopPropagation(); } };
  const clearSwallow = () => setTimeout(() => { swallow = false; }, 0);   // the click that follows the pointer-up comes first
  function onClickCapture(ev) { if (swallow && !(ev.target.closest && ev.target.closest(IGNORE))) { ev.stopPropagation(); ev.preventDefault(); swallow = false; } }

  function onTapUp(ev) {
    const p = press; press = null;
    if (!p || p.kind !== "tap" || !open || !item) return;
    if (Math.hypot(ev.clientX - p.cx, ev.clientY - p.cy) > 8) return;   // it was a pan
    const info = pointerInfo(ev);
    const snap = O.snapPlacement(scenario(), geom(), { ...item, laneCount }, info.xy[0], info.xy[1]);
    if (!snap.obj) { if (!info.touch) toast(snap.reason); return; }
    if (info.touch) { pending = snap; target = snap; lastPointer = info; showConfirm(); updateTip(); schedule(); return; }
    if (!snap.ok) { toast(snap.reason); return; }
    placeObject(snap.obj);
    lastPointer = info; updateTarget(info);
  }
  function onStretchMove(ev) {
    if (!press || press.kind !== "stretch") return;
    if (Math.hypot(ev.clientX - press.cx, ev.clientY - press.cy) > 4) press.moved = true;
    lastPointer = pointerInfo(ev);
    updateTarget(lastPointer);
  }
  function onStretchUp(ev) {
    window.removeEventListener("pointermove", onStretchMove);
    const p = press; press = null; enableDrag(); clearSwallow();
    if (!p) return;
    const info = pointerInfo(ev);
    let res;
    if (!p.moved) { const snap = O.snapPlacement(scenario(), geom(), { ...item, laneCount }, p.xy[0], p.xy[1]); res = snap; }   // plain click: default length
    else res = O.stretchObject(scenario(), geom(), p.base, p.xy[0], p.xy[1], info.xy[0], info.xy[1], { drag: true });
    if (res.obj && res.ok) placeObject(res.obj); else if (res.reason) toast(res.reason);
    lastPointer = info; target = null; view = null; updateTarget(info);
  }
  function onStretchCancel() { window.removeEventListener("pointermove", onStretchMove); press = null; enableDrag(); clearSwallow(); target = null; view = null; schedule(); }

  function onObjMove(ev) {
    if (!press || press.kind !== "move") return;
    if (!press.moved && Math.hypot(ev.clientX - press.cx, ev.clientY - press.cy) < 5) return;
    press.moved = true;
    const [x, y] = world(ev);
    const r = O.moveAlong(scenario(), geom(), press.base, x, y, press.grab);
    target = { obj: { ...r.obj, id: press.base.id }, ok: r.ok, reason: r.reason, point: [x, y] };
    lastPointer = pointerInfo(ev);
    schedule();
    tip.textContent = r.ok ? `${fmtM(r.obj.s_m)} m from the stop line` : r.reason; tip.className = `imb-tip ${r.ok ? "ok" : "bad"}`; tip.hidden = false;
    const rect = container.getBoundingClientRect();
    tip.style.left = `${clamp(ev.clientX - rect.left + 16, 8, container.clientWidth - 150)}px`; tip.style.top = `${clamp(ev.clientY - rect.top + 20, 8, container.clientHeight - 40)}px`;
  }
  function onObjUp() {
    window.removeEventListener("pointermove", onObjMove);
    const p = press; press = null; enableDrag(); tip.hidden = true; clearSwallow();
    const t = target; target = null; view = null;
    if (p && p.moved && t) {
      if (t.ok) { if (t.obj.s_m !== p.base.s_m) opts.commit(E.moveObject(scenario(), p.id, t.obj.s_m)); }
      else toast(t.reason);
    }
    schedule();
  }
  function onObjCancel() { window.removeEventListener("pointermove", onObjMove); press = null; target = null; view = null; enableDrag(); tip.hidden = true; clearSwallow(); schedule(); }

  container.addEventListener("pointermove", onMove);
  container.addEventListener("pointerleave", onLeave);
  container.addEventListener("pointerdown", onDown, true);
  for (const t of ["mousedown", "touchstart"]) container.addEventListener(t, stopIfSwallow, true);
  container.addEventListener("click", onClickCapture, true);

  /* ---------------------------------------------------------------- object panel */
  const cardEl = h("div", { class: "imb-card", role: "dialog", "aria-label": "Object settings", hidden: true });
  (opts.cardParent || container).append(cardEl);
  if (opts.cardParent) cardEl.classList.add("ime-embedded");
  L.DomEvent.disableClickPropagation(cardEl);
  L.DomEvent.disableScrollPropagation(cardEl);
  let ui = {};

  /** Apply `patch` to the selected object when the result is valid; otherwise explain and put the controls back. */
  function edit(patch) {
    const sc = scenario(), cur = E.getObject(sc, selectedId);
    if (!cur) return;
    const merged = { ...cur, ...patch };
    const v = O.canPlace(sc, geom(), merged, { ignoreId: cur.id });
    if (!v.ok) { toast(v.reason); syncCard(); return; }
    opts.commit(E.updateObject(sc, cur.id, patch));
  }
  const numField = (label, get, min, max, step, onSet, unit = "") => {
    const input = h("input", { type: "number", class: "ime-num", min, max, step, "aria-label": label, onchange: () => onSet(Number(input.value)) });
    const minus = h("button", { type: "button", class: "ime-step", "aria-label": `${label}: less`, onclick: () => onSet(get() - step) }, buildIcon("minus", 18));
    const plus = h("button", { type: "button", class: "ime-step", "aria-label": `${label}: more`, onclick: () => onSet(get() + step) }, buildIcon("plus", 18));
    const row = h("div", { class: "ime-row" }, h("span", { class: "ime-lbl", text: unit ? `${label} (${unit})` : label }), h("div", { class: "ime-stepper" }, minus, input, plus));
    return { row, input, minus, plus, set(v) { if (document.activeElement !== input) input.value = String(fmtM(v)); minus.disabled = v <= min + 1e-9; plus.disabled = v >= max - 1e-9; } };
  };
  const segRow = (label, options, onPick) => {
    const btns = options.map(([val, text]) => h("button", { type: "button", class: "ime-seg", "data-val": val, "aria-pressed": "false", onclick: () => onPick(val), text }));
    return { row: h("div", { class: "ime-row col" }, h("span", { class: "ime-lbl", text: label }), h("div", { class: "ime-segs", role: "group", "aria-label": label }, btns)), btns,
      set(v) { for (const b of btns) b.setAttribute("aria-pressed", String(b.dataset.val === String(v))); } };
  };

  function buildCard(o) {
    ui = { type: o.type };
    const arm = () => (geom() ? geom().arms.find((a) => a.id === o.road) : null);
    const cur = () => E.getObject(scenario(), o.id) || o;
    const nl = (side) => { const a = scenario().approaches.find((x) => x.id === o.road); return a ? (side === "exit" ? a.exit_lanes : (a.exit_only ? 0 : a.lanes)) : 0; };
    ui.title = h("strong", { class: "imb-card-title" });
    ui.sub = h("div", { class: "ime-sub" });
    ui.note = h("div", { class: "ime-note imb-bad", hidden: true });
    const rows = [];
    if (o.type !== "median_barrier") {
      ui.side = segRow("Side of the road", [["entry", "Inbound"], ["exit", "Outbound"]], (v) => {
        const c = cur(), patch = { side: v };
        if (c.type === "barricade") patch.lanes = [0];
        if (c.type === "lane_divider") patch.lane_line = clamp(c.lane_line || 1, 1, Math.max(1, nl(v) - 1));
        edit(patch);
      });
      rows.push(ui.side.row);
    }
    if (o.type === "bus_stop") {
      ui.kind = segRow("Type", [["kerbside", "Kerbside"], ["bay", "Bus bay"]], (v) => edit({ stop_kind: v }));
      rows.push(ui.kind.row);
    }
    if (o.type === "lane_divider") {   // v0.12: style, lane line, start, length
      ui.dstyle = segRow("Style", O.DIVIDER_STYLES.map((k) => [k, O.DIVIDER_STYLE_NAMES[k]]), (v) => edit({ divider_style: v }));
      ui.dstyleHelp = h("div", { class: "ime-sub imb-dv-help" });
      ui.lline = h("div", { class: "ime-segs", role: "group", "aria-label": "Lane line" });
      ui.llineHelp = h("div", { class: "ime-sub imb-dv-help" });
      rows.push(ui.dstyle.row, ui.dstyleHelp, h("div", { class: "ime-row col" }, h("span", { class: "ime-lbl", text: "Lane line (lanes numbered from the kerb)" }), ui.lline, ui.llineHelp));
      ui.pos = numField("Start", () => cur().s_m, O.MIN_S, 2000, 1, (v) => edit({ s_m: clamp(Math.round(v), O.MIN_S, 2000) }), "m");
    } else ui.pos = numField("Distance from the stop line", () => cur().s_m, 0, 2000, 5, (v) => edit({ s_m: clamp(Math.round(v), 0, 2000) }), "m");
    rows.push(ui.pos.row);
    if (O.isStretch(o.type)) {
      const lstep = o.type === "lane_divider" ? 1 : 5;
      ui.len = numField("Length", () => cur().length_m, O.MIN_STRETCH, 2000, lstep, (v) => edit({ length_m: clamp(Math.round(v), O.MIN_STRETCH, 2000) }), "m");
      rows.push(ui.len.row);
    }
    if (o.type === "barricade") {
      ui.lanesN = numField("Lanes closed", () => cur().lanes.length, 1, 7, 1, (v) => {
        const side = cur().side, n = nl(side);
        const k = clamp(Math.round(v), 1, Math.max(1, n - 1));
        edit({ lanes: Array.from({ length: k }, (_, i) => i) });
      });
      rows.push(ui.lanesN.row);
      ui.laneBtns = h("div", { class: "ime-segs", role: "group", "aria-label": "Which lanes" });
      rows.push(h("div", { class: "ime-row col" }, h("span", { class: "ime-lbl", text: "Which lanes (starting at the kerb)" }), ui.laneBtns));
    }
    if (o.type === "speed_breaker") {
      ui.speed = numField("Vehicle speed over the hump", () => cur().speed_kmh ?? 15, 5, 60, 5, (v) => edit({ speed_kmh: clamp(Math.round(v), 5, 60) }), "km/h");
      rows.push(ui.speed.row);
    }
    if (o.type === "bus_stop") {
      ui.bph = segRow("Buses per hour", [["auto", "From the road's traffic"], ["set", "Set a number"]], (v) => edit({ buses_per_hour: v === "auto" ? null : 12 }));
      ui.bphNum = numField("Buses per hour", () => cur().buses_per_hour ?? 0, 0, 600, 2, (v) => edit({ buses_per_hour: clamp(v, 0, 600) }), "per hour");
      rows.push(ui.bph.row, ui.bphNum.row);
      ui.tbl = h("table", { class: "imb-table" },
        h("thead", {}, h("tr", {}, h("th", { text: "Who stops" }), h("th", { text: "Stop %" }), h("th", { text: "Dwell s" }))),
        h("tbody", {}, CLASS_ORDER.map((cls) => {
          const sh = h("input", { type: "number", class: "ime-num imb-cell", min: 0, max: 100, step: 1, "aria-label": `${VEHICLE_LABELS[cls] || cls}: share that stops, percent`, "data-cls": cls,
            onchange: () => edit({ stop_share: { [cls]: clamp(Number(sh.value), 0, 100) / 100 } }) });
          const dw = h("input", { type: "number", class: "ime-num imb-cell", min: 0, max: 600, step: 5, "aria-label": `${VEHICLE_LABELS[cls] || cls}: time stopped, seconds`, "data-cls": cls,
            onchange: () => edit({ dwell_s: { [cls]: clamp(Number(dw.value), 0, 600) } }) });
          (ui.cells = ui.cells || {})[cls] = { sh, dw };
          return h("tr", {}, h("td", { text: VEHICLE_LABELS[cls] || cls }), h("td", {}, sh), h("td", {}, dw));
        })));
      rows.push(h("div", { class: "ime-row col" }, h("span", { class: "ime-lbl", text: "Stopping behaviour" }), ui.tbl));
    }
    if (o.type === "lane_divider") rows.push(ui.clipNote = h("div", { class: "ime-note imb-dv-clip", hidden: true }));
    ui.del = h("button", { type: "button", class: "ime-delete", onclick: deleteSelected }, buildIcon("trash", 18), h("span", { text: `Delete ${O.objectName(o).toLowerCase()}` }));
    cardEl.replaceChildren(
      h("div", { class: "ime-card-head" }, ui.iconWrap = h("span", { class: "imb-card-icon" }, buildIcon(o.type === "bus_stop" && o.stop_kind === "bay" ? "bus_bay" : o.type, 30)), h("div", { class: "imb-card-ttl" }, ui.title, ui.sub),
        h("button", { type: "button", class: "ime-x", "aria-label": "Close object panel", onclick: () => clearSelection() }, buildIcon("close", 18))),
      ui.note, ...rows, ui.del);
    ui.arm = arm;
    cardEl.hidden = false;
  }

  function syncCard() {
    const o = E.getObject(scenario(), selectedId);
    if (!o) return;
    if (!ui.type || ui.type !== o.type) buildCard(o);
    ui.title.textContent = O.objectName(o);
    const iconKey = o.type === "bus_stop" && o.stop_kind === "bay" ? "bus_bay" : o.type;
    if (ui.iconWrap && ui.iconWrap.dataset.k !== iconKey) { ui.iconWrap.dataset.k = iconKey; ui.iconWrap.replaceChildren(buildIcon(iconKey, 30)); }
    const g = geom();
    ui.sub.textContent = `${o.road}${o.type === "median_barrier" ? "" : o.side === "exit" ? ", outbound" : ", inbound"} · ${fmtM(o.s_m)}${O.isStretch(o.type) ? ` to ${fmtM(o.s_m + o.length_m)}` : ""} m from the stop line`;
    const v = g ? O.canPlace(scenario(), g, o, { ignoreId: o.id }) : { ok: true };
    ui.note.hidden = v.ok; ui.note.textContent = v.ok ? "" : `Not valid here: ${v.reason}.`;
    ui.pos.set(o.s_m);
    if (ui.side) ui.side.set(o.side);
    if (ui.kind) { ui.kind.set(o.stop_kind || "kerbside"); }
    if (ui.len) ui.len.set(o.length_m);
    if (ui.dstyle) syncDivider(o);
    if (ui.speed) ui.speed.set(o.speed_kmh ?? 15);
    if (ui.lanesN) {
      const a = scenario().approaches.find((x) => x.id === o.road);
      const n = a ? (o.side === "exit" ? a.exit_lanes : (a.exit_only ? 0 : a.lanes)) : 0;
      ui.lanesN.set(o.lanes.length); ui.lanesN.plus.disabled = o.lanes.length >= n - 1;
      ui.laneBtns.replaceChildren(...Array.from({ length: n }, (_, i) => h("button", { type: "button", class: "ime-seg", "aria-pressed": String(o.lanes.includes(i)), title: i === 0 ? "Kerbside lane" : `Lane ${i + 1} from the kerb`,
        onclick: () => { const set = new Set(o.lanes); if (set.has(i)) set.delete(i); else set.add(i); edit({ lanes: [...set].sort((x, y) => x - y) }); } }, i === 0 ? "Kerb" : `Lane ${i + 1}`)));
    }
    if (ui.bph) {
      const auto = o.buses_per_hour == null;
      ui.bph.set(auto ? "auto" : "set");
      ui.bphNum.row.hidden = auto; if (!auto) ui.bphNum.set(o.buses_per_hour);
      for (const cls of CLASS_ORDER) {
        const c = ui.cells[cls];
        if (document.activeElement !== c.sh) c.sh.value = String(Math.round((o.stop_share?.[cls] ?? 0) * 100));
        if (document.activeElement !== c.dw) c.dw.value = String(Math.round(o.dwell_s?.[cls] ?? 0));
      }
    }
  }

  const DV_HELP = {
    painted: "Advisory: each driver keeps to it with a chance equal to the lane discipline.",
    bollards: "Posts that nobody drives across: no lane changes over its length.",
    concrete: "A raised strip that nobody crosses: no lane changes over its length.",
  };
  function syncDivider(o) {
    const a = scenario().approaches.find((x) => x.id === o.road);
    const n = a ? (o.side === "exit" ? a.exit_lanes : (a.exit_only ? 0 : a.lanes)) : 0;
    ui.dstyle.set(o.divider_style || "painted");
    ui.dstyleHelp.textContent = DV_HELP[o.divider_style || "painted"];
    const line = o.lane_line || 1;
    ui.lline.replaceChildren(...Array.from({ length: Math.max(0, n - 1) }, (_, i) => h("button", { type: "button", class: "ime-seg", "data-line": String(i + 1), "aria-pressed": String(line === i + 1),
      "aria-label": `Between lanes ${i + 1} and ${i + 2}`, title: `Between lanes ${i + 1} and ${i + 2}`, onclick: () => edit({ lane_line: i + 1 }) }, `${i + 1} | ${i + 2}`)));
    ui.llineHelp.textContent = n >= 2 ? `Between lanes ${line} and ${line + 1}${line === 1 ? " (lane 1 is the kerbside lane)" : ""}` : "This direction has only one lane";
    const sh = geom() ? O.placementShape(geom(), o) : null;
    const clipped = !!(sh && sh.clipped);
    ui.clipNote.hidden = !clipped;
    ui.clipNote.textContent = clipped ? "Shortened: it only exists where both lanes exist (a lane change ends one of them)." : "";
    placeHandles(o, sh);
  }

  /* ---- lane divider end handles (v0.12): two draggable dots on the line, 1 m snap ---- */
  const handleLayer = L.layerGroup().addTo(map);
  const handles = new Map();   // "start" | "end" -> marker
  let handleDrag = null;
  const handleIcon = (which) => L.divIcon({ className: "ime-end-wrap", iconSize: [44, 44], iconAnchor: [22, 22],
    html: `<div class="ldv-handle" data-which="${which}" tabindex="0" role="slider" aria-label="Lane divider ${which === "start" ? "start (distance from the stop line)" : "end"}" title="Drag along the line. Arrow keys nudge 1 m when focused."><span></span></div>` });
  function dividerEnds(o) {
    const arm = geom() && geom().arms.find((q) => q.id === o.road);
    if (!arm) return null;
    const sh = O.placementShape(geom(), o);
    if (!sh || sh.path.length < 2) return null;
    return { arm, a: sh.path[0], b: sh.path[sh.path.length - 1] };   // path runs outward: first = start (near the stop line)
  }
  /** The divider that results from putting end `which` at s metres from the stop line (1 m snap, 5 m minimum, inside the road). */
  function dividerWith(o, which, s) {
    const arm = geom() && geom().arms.find((q) => q.id === o.road);
    const end = o.s_m + o.length_m;
    s = Math.round(s);
    if (which === "start") { const ns = clamp(s, O.MIN_S, end - O.MIN_STRETCH); return { ...o, s_m: ns, length_m: end - ns }; }
    const ne = clamp(s, o.s_m + O.MIN_STRETCH, Math.min(arm ? arm.length : 2000, o.s_m + O.MAX_STRETCH));
    return { ...o, length_m: ne - o.s_m };
  }
  function placeHandles(o, sh) {
    if (!o || o.type !== "lane_divider") return clearHandles();
    const ends = dividerEnds(o);
    if (!ends) return clearHandles();
    for (const which of ["start", "end"]) {
      let m = handles.get(which);
      if (!m) {
        m = L.marker([0, 0], { draggable: true, keyboard: false, autoPan: false, zIndexOffset: 960, icon: handleIcon(which) });
        wireHandle(m, which);
        handles.set(which, m); handleLayer.addLayer(m);
      }
      if (handleDrag && handleDrag.which === which) continue;
      const p = which === "start" ? ends.a : ends.b, ll = toLatLon(origin(), p[0], p[1]);
      m.setLatLng([ll.lat, ll.lng ?? ll.lon]);
      const hd = m.getElement && m.getElement() && m.getElement().querySelector(".ldv-handle");
      if (hd) { hd.setAttribute("aria-valuenow", String(Math.round(which === "start" ? o.s_m : o.s_m + o.length_m))); hd.setAttribute("aria-valuemin", "0"); hd.setAttribute("aria-valuemax", String(Math.round(ends.arm.length))); }
    }
    void sh;
  }
  function clearHandles() { handleLayer.clearLayers(); handles.clear(); handleDrag = null; }
  function wireHandle(marker, which) {
    const tip = L.tooltip({ permanent: true, direction: "top", offset: [0, -22], className: "ime-tip" });
    const say = (o) => tip.setContent(which === "start" ? `Starts ${fmtM(o.s_m)} m from the stop line` : `Ends ${fmtM(o.s_m + o.length_m)} m from the stop line`);
    marker.on("dragstart", () => {
      const o = E.getObject(scenario(), selectedId);
      if (!o) return;
      handleDrag = { which, base: o, next: o, ok: true, reason: "" };
      marker.bindTooltip(tip).openTooltip(); say(o);
    });
    marker.on("drag", () => {
      if (!handleDrag) return;
      const o = handleDrag.base, arm = geom().arms.find((q) => q.id === o.road);
      if (!arm) return;
      const pos = marker.getLatLng(), [x, y] = toXY(origin(), pos.lat, pos.lng);
      const next = dividerWith(o, which, O.projectToRoad(arm, x, y).s);
      const v = O.canPlace(scenario(), geom(), next, { ignoreId: o.id });
      handleDrag.next = next; handleDrag.ok = v.ok; handleDrag.reason = v.reason;
      target = { obj: { ...next }, ok: v.ok, reason: v.reason, point: [x, y] }; view = { ...next };
      const sh = O.placementShape(geom(), next), p = sh && (which === "start" ? sh.path[0] : sh.path[sh.path.length - 1]);
      if (p) { const ll = toLatLon(origin(), p[0], p[1]); marker.setLatLng([ll.lat, ll.lng ?? ll.lon]); }
      say(next); schedule();
    });
    marker.on("dragend", () => {
      const d = handleDrag; handleDrag = null;
      marker.unbindTooltip(); target = null; view = null;
      if (d && d.ok) opts.commit(E.updateObject(scenario(), d.base.id, { s_m: d.next.s_m, length_m: d.next.length_m }));
      else if (d && d.reason) toast(d.reason);
      const o = E.getObject(scenario(), selectedId); if (o) placeHandles(o);
      schedule();
    });
    marker.on("add", () => {
      const hd = marker.getElement() && marker.getElement().querySelector(".ldv-handle");
      if (!hd) return;
      hd.addEventListener("keydown", (e) => {
        const step = e.shiftKey ? 5 : 1;
        const d = e.key === "ArrowRight" || e.key === "ArrowUp" ? step : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -step : 0;
        if (!d) return;
        e.preventDefault(); e.stopPropagation();
        const o = E.getObject(scenario(), selectedId);
        if (!o) return;
        const next = dividerWith(o, which, (which === "start" ? o.s_m : o.s_m + o.length_m) + d);
        const v = O.canPlace(scenario(), geom(), next, { ignoreId: o.id });
        if (!v.ok) { toast(v.reason); return; }
        opts.commit(E.updateObject(scenario(), o.id, { s_m: next.s_m, length_m: next.length_m }));
        const el = handles.get(which) && handles.get(which).getElement() && handles.get(which).getElement().querySelector(".ldv-handle");
        if (el) el.focus();
      });
    });
  }

  function selectObject(id) {
    if (!id || !E.getObject(scenario(), id)) return clearSelection();
    if (selectedId === id) { syncCard(); return; }
    opts.deselectRoad();
    selectedId = id; ui = {};
    hoverId = null; container.classList.remove("imb-hit");
    if (item) cancelItem();
    syncCard(); showPalette(); schedule();
    if (opts.onObjectSelect) opts.onObjectSelect(id);
  }
  function clearSelection() {
    if (!selectedId) return;
    selectedId = null; cardEl.hidden = true; cardEl.replaceChildren(); ui = {}; clearHandles();
    showPalette(); schedule();
    if (opts.onObjectSelect) opts.onObjectSelect(null);
  }
  function deleteSelected() {
    if (!selectedId) return false;
    const id = selectedId;
    if (opts.commit(E.removeObject(scenario(), id))) { clearSelection(); return true; }
    return false;
  }

  /* ---------------------------------------------------------------- editor hooks */
  function onKey(e) {
    const t = opts.getTool();
    if (e.key === "Escape") {
      if (press || pending) { if (press && press.kind === "stretch") onStretchCancel(); pending = null; hideConfirm(); target = null; view = null; schedule(); return true; }
      if (item) { cancelItem(); return true; }
      if (selectedId) { clearSelection(); return true; }
      if (t === "build") { opts.requestTool("select"); return true; }
      return false;
    }
    if (selectedId && (e.key === "Delete" || e.key === "Backspace")) { deleteSelected(); return true; }
    if (selectedId && e.key.startsWith("Arrow") && !item) {
      const o = E.getObject(scenario(), selectedId);
      const d = e.key === "ArrowUp" || e.key === "ArrowRight" ? 1 : e.key === "ArrowDown" || e.key === "ArrowLeft" ? -1 : 0;
      if (o && d) { edit({ s_m: clamp(Math.round(o.s_m + d * (e.shiftKey ? 5 : 1)), 0, 2000) }); return true; }
    }
    return false;
  }
  function onToolChange(tool) {
    open = tool === "build";
    if (tool !== "select" && tool !== "build") clearSelection();
    if (!open) { if (item) cancelItem(); container.classList.remove("imb-placing"); }
    if (open) setStatus();
    showPalette(); schedule();
  }
  function refresh() {
    if (selectedId) { if (!E.getObject(scenario(), selectedId)) clearSelection(); else syncCard(); }
    if (item && lastPointer && !press) updateTarget(lastPointer);
    showPalette(); schedule();
  }
  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => { showPalette(); schedule(); }) : null;
  if (ro) ro.observe(container);
  setStatus();

  return {
    get item() { return item; }, get selectedId() { return selectedId; }, get hoverId() { return hoverId; },
    isOpen: () => open, pickItem, cancelItem, selectObject, clearSelection, deleteSelected, refresh, onKey, onToolChange, redraw: schedule,
    paletteEl: palette, cardEl, canvas,
    hasSelection: () => !!selectedId,
    destroy() {
      destroyed = true;
      cancelAnimationFrame(raf);
      container.removeEventListener("pointermove", onMove); container.removeEventListener("pointerleave", onLeave);
      container.removeEventListener("pointerdown", onDown, true);
      for (const t of ["mousedown", "touchstart"]) container.removeEventListener(t, stopIfSwallow, true);
      container.removeEventListener("click", onClickCapture, true);
      map.off("move zoom viewreset resize moveend", redraw); map.off("zoomanim", onZoomAnim); map.off("zoomend", onZoomEnd);
      if (ro) ro.disconnect();
      clearHandles(); map.removeLayer(handleLayer);
      palette.remove(); tip.remove(); confirmEl.remove(); cardEl.remove(); canvas.remove();
      container.classList.remove("imb-placing", "imb-hit");
      enableDrag();
    },
  };
}
