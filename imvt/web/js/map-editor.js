// Interactive road editor on a Leaflet map, plus background layers and the "My image" overlay.
// Everything goes through setScenario(newScenario) (immutable updates from scenario-edit.js).
import { buildGeometry, armLine, armPoint, projectOnPolyline } from "./geom.js";
import { toLatLon, toXY, bearingOfXY, snapAngle, destinationPoint } from "./geo.js";
import * as E from "./scenario-edit.js";
import { cloneScenario, compassLabel } from "./logic.js";

const ESRI_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
export const ESRI_ATTRIBUTION = "Tiles © Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community";
export const OSM_ATTRIBUTION = '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

/**
 * Base layers for a Leaflet layer control. imageryUrl: undefined/"" -> Esri World Imagery; "off" -> no satellite; else a custom URL template.
 * Returns { OpenStreetMap, Satellite? }.
 */
export function createBaseLayers(L, { imageryUrl } = {}) {
  const out = {
    OpenStreetMap: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 21, maxNativeZoom: 19, attribution: OSM_ATTRIBUTION }),
  };
  const raw = (imageryUrl || "").trim();
  if (raw.toLowerCase() === "off") return out;
  const custom = raw && raw.toLowerCase() !== "default";
  out.Satellite = L.tileLayer(custom ? raw : ESRI_URL, {
    maxZoom: 21, maxNativeZoom: 19, attribution: custom ? "Imagery © provider" : ESRI_ATTRIBUTION,
  });
  return out;
}

/* ------------------------------------------------------------------ DOM helpers */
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
const SVGNS = "http://www.w3.org/2000/svg";
function icon(paths, size = 20) {
  const s = document.createElementNS(SVGNS, "svg");
  s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("width", size); s.setAttribute("height", size);
  s.setAttribute("fill", "none"); s.setAttribute("stroke", "currentColor"); s.setAttribute("stroke-width", "2");
  s.setAttribute("stroke-linecap", "round"); s.setAttribute("stroke-linejoin", "round"); s.setAttribute("aria-hidden", "true");
  for (const d of [].concat(paths)) { const p = document.createElementNS(SVGNS, "path"); p.setAttribute("d", d); s.append(p); }
  return s;
}
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const svgHtml = (paths, size = 20) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${[].concat(paths).map((d) => `<path d="${d}"/>`).join("")}</svg>`;
const ICONS = {
  select: "M5 3l14 7-6 2-2 6z",
  add: ["M12 5v14", "M5 12h14"],
  move: ["M12 3v18", "M3 12h18", "M9 6l3-3 3 3", "M9 18l3 3 3-3", "M6 9l-3 3 3 3", "M18 9l3 3-3 3"],
  undo: ["M9 14L4 9l5-5", "M4 9h10a6 6 0 010 12h-3"],
  redo: ["M15 14l5-5-5-5", "M20 9H10a6 6 0 000 12h3"],
  signal: ["M9 2h6v20H9z", "M12 6h.01", "M12 12h.01", "M12 18h.01"],
  roundabout: ["M12 4a8 8 0 105.7 2.3", "M18 2v5h-5"],
  uncontrolled: ["M4 4l16 16", "M20 4L4 20"],
  trash: ["M4 7h16", "M10 11v6", "M14 11v6", "M6 7l1 13h10l1-13", "M9 7V4h6v3"],
  close: ["M6 6l12 12", "M18 6L6 18"],
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/* ------------------------------------------------------------------ map editor */
/**
 * createMapEditor(map, getScenario, setScenario, { onSelect, onChange, L, toolbarPosition }) -> api
 * api: { select(id|null), getSelected(), setTool("select"|"add"|"move"), getTool(), undo(), redo(), canUndo(), canRedo(),
 *        refresh(), resetHistory(), setVisible(bool), destroy(), toolbarEl, cardEl }
 */
export function createMapEditor(map, getScenario, setScenario, opts = {}) {
  const L = opts.L || window.L;
  const container = map.getContainer();
  const history = E.createHistory(50);
  const fallbackOrigin = (() => { const c = map.getCenter(); return { lat: c.lat, lon: c.lng }; })();
  let tool = "select";
  let selected = null;
  let geom = null;
  let gesture = null;
  let customMedian = false;
  let visible = true;
  let toastTimer = null;
  let handleKey = "";
  const markers = new Map();
  let centreMarker = null;
  let ghost = null;

  const paneStyle = (name, z, events) => { const p = map.getPane(name) || map.createPane(name); p.style.zIndex = z; p.style.pointerEvents = events; return p; };
  paneStyle("imvt-roads", 385, "none");
  paneStyle("imvt-sel", 455, "none");
  const hitPane = paneStyle("imvt-hit", 460, "auto");
  const roadRenderer = L.svg({ pane: "imvt-roads" });
  const selRenderer = L.svg({ pane: "imvt-sel" });
  const hitRenderer = L.svg({ pane: "imvt-hit", padding: 0.5 });
  const gRoads = L.layerGroup().addTo(map);
  const gSel = L.layerGroup().addTo(map);
  const gHit = L.layerGroup().addTo(map);
  const gHandles = L.layerGroup().addTo(map);
  const gBp = L.layerGroup().addTo(map);   // breakpoint + midpoint handles of the selected road
  let bpKey = "";

  const scenario = () => getScenario();
  const origin = () => { const s = scenario(); return s && s.lat != null && s.lon != null ? { lat: s.lat, lon: s.lon } : fallbackOrigin; };
  const ll = (o, p) => { const r = toLatLon(o, p[0], p[1]); return [r.lat, r.lon]; };
  const onArm = armPoint;   // follows the curved axis of curved roads
  const sideLine = (a, s0, s1, off) => armLine(a, s0, s1, off);
  const roadPoly = (a, s0, s1, k) => [...armLine(a, s0, s1, -k), ...armLine(a, s0, s1, k).reverse()];

  /* ---------- history / commit ---------- */
  function after() { render(); syncCard(); updateToolbar(); if (opts.onChange) opts.onChange(scenario()); }
  function commit(next, rejectMsg) {
    const cur = scenario();
    if (next === cur) { if (rejectMsg) toast(rejectMsg); return false; }
    history.push(cur);
    setScenario(next);
    after();
    return true;
  }
  function live(next) { if (next === scenario()) return false; setScenario(next); render(); syncCard(); return true; }
  function undo() { const prev = history.undo(scenario()); if (prev) { setScenario(prev); after(); } }
  function redo() { const nxt = history.redo(scenario()); if (nxt) { setScenario(nxt); after(); } }

  /* ---------- drawing ---------- */
  function render() {
    const s = scenario();
    gRoads.clearLayers(); gSel.clearLayers(); gHit.clearLayers();
    if (!s || !s.approaches || !visible) { clearHandles(); geom = null; return; }
    if (selected && !s.approaches.some((a) => a.id === selected)) { selected = null; if (opts.onSelect) opts.onSelect(null, null); hideCard(); updateHint(); }
    const o = origin();
    geom = buildGeometry(s);
    const rb = geom.roundabout;
    const fill = { renderer: roadRenderer, pane: "imvt-roads", interactive: false, stroke: false, fillColor: "#3b4650", fillOpacity: 0.42 };
    gRoads.addLayer(L.polygon(geom.junction.polygon.map((p) => ll(o, p)), fill));
    for (const a of geom.arms) {
      const far = a.stopDist + a.length, k = a.kerbOffset;
      gRoads.addLayer(L.polygon(roadPoly(a, a.stopDist - 0.5, far, k).map((p) => ll(o, p)), fill));
      const edge = { renderer: roadRenderer, pane: "imvt-roads", interactive: false, color: "#ffffff", weight: 1.6, opacity: 0.85 };
      gRoads.addLayer(L.polyline(sideLine(a, a.stopDist + 6, far, k).map((p) => ll(o, p)), edge));
      gRoads.addLayer(L.polyline(sideLine(a, a.stopDist + 6, far, -k).map((p) => ll(o, p)), edge));
      const mh = a.mh;
      if (a.median) {
        gRoads.addLayer(L.polygon(a.median.map((p) => ll(o, p)), { renderer: roadRenderer, pane: "imvt-roads", interactive: false, color: "#d7eccf", weight: 1.2, fillColor: "#7fb87a", fillOpacity: 0.95 }));
      } else {
        const c = { renderer: roadRenderer, pane: "imvt-roads", interactive: false, color: "#f2c94c", weight: 1.4, opacity: 0.95 };
        gRoads.addLayer(L.polyline(sideLine(a, a.stopDist + 1, far, mh).map((p) => ll(o, p)), c));
        gRoads.addLayer(L.polyline(sideLine(a, a.stopDist + 1, far, -mh).map((p) => ll(o, p)), c));
      }
      const dash = { renderer: roadRenderer, pane: "imvt-roads", interactive: false, color: "#ffffff", weight: 1, opacity: 0.7, dashArray: "6 8" };
      for (let i = 1; i < a.nEntry; i++) gRoads.addLayer(L.polyline(sideLine(a, a.stopDist + 2, far, mh + i * a.laneWidth).map((p) => ll(o, p)), dash));
      for (let i = 1; i < a.nExit; i++) gRoads.addLayer(L.polyline(sideLine(a, a.stopDist + 2, far, -(mh + i * a.laneWidth)).map((p) => ll(o, p)), dash));
      // arm id chip
      const chipAt = onArm(a, Math.max(a.stopDist + 16, far - 30), 0);
      const armDef = s.approaches.find((x) => x.id === a.id);
      const label = armDef && armDef.name ? `${a.id} · ${armDef.name}`.slice(0, 26) : a.id;
      gRoads.addLayer(L.marker(ll(o, chipAt), { interactive: false, keyboard: false, pane: "imvt-sel", icon: L.divIcon({ className: "ime-chip-wrap", html: `<span class="ime-chip${a.id === selected ? " sel" : ""}">${esc(label)}</span>`, iconSize: [0, 0] }) }));
      // hit areas: accurate polygon + a >= 44 px wide invisible stroke so thin roads are tappable
      const hitOpts = { renderer: hitRenderer, pane: "imvt-hit", bubblingMouseEvents: false, className: "ime-hit" };
      const poly = L.polygon(roadPoly(a, a.stopDist - 3, far, k + 1).map((p) => ll(o, p)), { ...hitOpts, stroke: false, fill: true, fillOpacity: 0 });
      const line = L.polyline(sideLine(a, a.stopDist + 2, far, 0).map((p) => ll(o, p)), { ...hitOpts, weight: 44, opacity: 0, lineCap: "butt" });
      for (const lyr of [poly, line]) {
        lyr.on("click", (ev) => { L.DomEvent.stopPropagation(ev); if (tool === "select") select(a.id); });
        lyr.on("mouseover", () => { if (tool === "select") container.classList.add("ime-hover"); });
        lyr.on("mouseout", () => container.classList.remove("ime-hover"));
        gHit.addLayer(lyr);
      }
      if (a.id === selected) {
        const accent = "#2f81f7";
        gSel.addLayer(L.polygon(roadPoly(a, a.stopDist - 0.5, far, k).map((p) => ll(o, p)),
          { renderer: selRenderer, pane: "imvt-sel", interactive: false, color: accent, weight: 3, opacity: 1, fillColor: accent, fillOpacity: 0.16 }));
      }
    }
    if (rb) gRoads.addLayer(L.circle(ll(o, [0, 0]), { renderer: roadRenderer, pane: "imvt-roads", interactive: false, radius: rb.rInner, color: "#d7eccf", weight: 1.2, fillColor: "#7fb87a", fillOpacity: 0.95 }));
    placeHandles();
  }

  /* ---------- handles ---------- */
  function clearHandles() { gHandles.clearLayers(); gBp.clearLayers(); bpKey = ""; markers.clear(); centreMarker = null; handleKey = ""; }

  function placeHandles() {
    if (!geom) return clearHandles();
    const o = origin();
    const key = `${tool}|${selected}|${geom.arms.map((a) => a.id).join(",")}`;
    if (key !== handleKey && !gesture) {
      clearHandles();
      handleKey = key;
      for (const a of geom.arms) {
        if (tool === "move") continue;
        const isSel = a.id === selected;
        const m = L.marker([0, 0], {
          draggable: isSel && tool === "select", keyboard: false, autoPan: false, zIndexOffset: isSel ? 1000 : 0,
          icon: L.divIcon({ className: "ime-end-wrap", html: `<div class="ime-end${isSel ? " ime-handle" : ""}" title="${isSel ? "Drag to move the end of the road (turn and resize)" : "Select road " + esc(a.id)}"><span>${isSel ? svgHtml(["M7 12h10", "M9 8l-4 4 4 4", "M15 8l4 4-4 4"], 18) : ""}</span></div>`, iconSize: [48, 48], iconAnchor: [24, 24] }),
        });
        if (isSel) wireEndHandle(m, a.id); else m.on("click", () => { if (tool === "select") select(a.id); });
        markers.set(a.id, m);
        gHandles.addLayer(m);
      }
      if (tool === "move") {
        centreMarker = L.marker([0, 0], { draggable: true, keyboard: false, autoPan: false, zIndexOffset: 1000,
          icon: L.divIcon({ className: "ime-end-wrap", html: `<div class="ime-end ime-centre" title="Drag to move the junction"><span>${svgHtml(ICONS.move, 22)}</span></div>`, iconSize: [56, 56], iconAnchor: [28, 28] }) });
        wireCentre(centreMarker);
        gHandles.addLayer(centreMarker);
      }
    }
    for (const a of geom.arms) {
      const m = markers.get(a.id);
      if (m && !(gesture && gesture.id === a.id)) m.setLatLng(ll(o, onArm(a, a.stopDist + a.length, 0)));
    }
    if (centreMarker && !(gesture && gesture.kind === "centre")) centreMarker.setLatLng(ll(o, [0, 0]));
    placeBreakpoints();
  }


  /* ---------- breakpoints (curved roads) ---------- */
  const BP_ICON = L.divIcon({ className: "ime-end-wrap", html: '<div class="ime-bp" title="Drag to bend the road. Double-click or long-press to remove this point."><span></span></div>', iconSize: [44, 44], iconAnchor: [22, 22] });
  const MID_ICON = L.divIcon({ className: "ime-end-wrap", html: '<div class="ime-mid" title="Add a bend point here"><span>+</span></div>', iconSize: [44, 44], iconAnchor: [22, 22] });
  const armDef = () => scenario()?.approaches.find((x) => x.id === selected);

  function placeBreakpoints() {
    const def = selected && tool === "select" && geom ? armDef() : null;
    const a = def && geom.arms.find((x) => x.id === selected);
    if (!a) { if (bpKey) { gBp.clearLayers(); bpKey = ""; } return; }
    if (gesture) return;
    const pts = def.shape || [];
    const key = `${selected}|${JSON.stringify(pts)}|${def.bearing_deg}|${a.stopDist.toFixed(1)}`;
    if (key === bpKey) return;
    gBp.clearLayers(); bpKey = key;
    const o = origin();
    const id = selected, stopDist = a.stopDist;
    // breakpoints: every point except the last (the end handle owns it)
    for (let i = 0; i < pts.length - 1; i++) wireBreakpoint(L.marker(ll(o, pts[i]), { icon: BP_ICON, draggable: true, keyboard: false, autoPan: false, zIndexOffset: 700 }), id, i, stopDist).addTo(gBp);
    // "+" midpoints on the (smoothed) centreline of every segment
    const chain = pts.length ? pts : [onArm(a, a.stopDist + a.length, 0)];
    const startPt = a.axis ? a.axis[0] : onArm(a, a.stopDist + 4, 0);
    for (let k = 0; k < chain.length; k++) {
      const p0 = k === 0 ? startPt : chain[k - 1], p1 = chain[k];
      let m = [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2];
      if (a.axis) { const r = projectOnPolyline(a.axis, m[0], m[1]); m = onArm(a, a.stopDist + r.s, 0); }
      if (Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) < 14) continue;   // too short for a separate handle
      const mk = L.marker(ll(o, m), { icon: MID_ICON, draggable: false, keyboard: false, zIndexOffset: 500 });
      mk.on("click", (ev) => { L.DomEvent.stopPropagation(ev); commit(E.insertShapePoint(scenario(), id, k, [+m[0].toFixed(1), +m[1].toFixed(1)], { stopDist }), "Cannot add more bend points (max 20)."); });
      mk.addTo(gBp);
    }
  }

  function wireBreakpoint(marker, id, idx, stopDist) {
    let timer = null, start = null, fired = false;
    const cancel = () => { clearTimeout(timer); timer = null; };
    const remove = () => { fired = true; cancel(); gesture = null; commit(E.deleteShapePoint(scenario(), id, idx, { stopDist }), "Cannot remove that point."); };
    marker.on("add", () => {
      const el = marker.getElement(); if (!el) return;
      el.addEventListener("pointerdown", (ev) => {
        fired = false; start = [ev.clientX, ev.clientY]; cancel();
        timer = setTimeout(remove, 650);
      });
      el.addEventListener("pointermove", (ev) => { if (start && Math.hypot(ev.clientX - start[0], ev.clientY - start[1]) > 8) cancel(); });
      el.addEventListener("pointerup", cancel); el.addEventListener("pointercancel", cancel);
      el.addEventListener("dblclick", (ev) => { ev.preventDefault(); ev.stopPropagation(); if (!fired) remove(); });
    });
    marker.on("click", (ev) => L.DomEvent.stopPropagation(ev));   // a listener makes Leaflet keep the click off the map (which would deselect)
    const tip = L.tooltip({ permanent: true, direction: "top", offset: [0, -20], className: "ime-tip" });
    marker.on("dragstart", () => {
      cancel();
      if (fired) return;
      gesture = { kind: "bp", id, before: cloneScenario(scenario()) };
      gBp.eachLayer((l) => { if (l !== marker && !l.dragging?.enabled()) gBp.removeLayer(l); });
      marker.bindTooltip(tip).openTooltip();
    });
    marker.on("drag", (ev) => {
      if (!gesture || gesture.kind !== "bp") return;
      const cur = scenario(), o = origin(), pos = marker.getLatLng();
      const [x, y] = toXY(o, pos.lat, pos.lng);
      const free = !!(ev.originalEvent && ev.originalEvent.shiftKey);
      const next = E.moveShapePoint(cur, id, idx, [x, y], { free, stopDist });
      if (next !== cur) live(next);
      const d = scenario().approaches.find((q) => q.id === id);
      if (d && d.shape[idx]) marker.setLatLng(ll(o, d.shape[idx]));
      tip.setContent(idx === 0 ? `${String(Math.round(d.bearing_deg)).padStart(3, "0")}° ${compassLabel(d.bearing_deg)}${free ? " · free" : ""}` : `${Math.round(Math.hypot(...d.shape[idx]))} m out`);
    });
    marker.on("dragend", () => {
      cancel();
      const g = gesture; gesture = null;
      marker.unbindTooltip();
      if (g && JSON.stringify(g.before) !== JSON.stringify(scenario())) history.push(g.before);
      bpKey = ""; handleKey = ""; after();
    });
    return marker;
  }

  function wireEndHandle(marker, id) {
    let downAt = 0, timer = null, free = false, bad = false;
    const attach = () => {
      const el = marker.getElement(); if (!el) return;
      el.addEventListener("pointerdown", (ev) => {
        free = !!ev.shiftKey; downAt = Date.now();
        clearTimeout(timer);
        timer = setTimeout(() => { free = true; el.classList.add("ime-free"); }, 550);
      });
      const stop = () => { clearTimeout(timer); };
      el.addEventListener("pointerup", stop); el.addEventListener("pointercancel", stop);
    };
    marker.on("add", attach);
    const tip = L.tooltip({ permanent: true, direction: "top", offset: [0, -22], className: "ime-tip" });
    marker.on("dragstart", () => {
      clearTimeout(timer);
      gesture = { kind: "end", id, before: cloneScenario(scenario()) };
      marker.bindTooltip(tip).openTooltip();
    });
    marker.on("drag", (ev) => {
      const cur = scenario();
      const o = origin();
      const pos = marker.getLatLng();
      const [x, y] = toXY(o, pos.lat, pos.lng);
      const shift = !!(ev.originalEvent && ev.originalEvent.shiftKey);
      const isFree = free || shift;
      const def = cur.approaches.find((q) => q.id === id);
      if (def && def.shape && def.shape.length) {   // curved road: the end handle moves only the last breakpoint
        const g0 = geom && geom.arms.find((q) => q.id === id);
        const nxt = E.moveShapePoint(cur, id, def.shape.length - 1, [x, y], { free: isFree, stopDist: g0 ? g0.stopDist : 12 });
        bad = nxt === cur;
        marker.getElement()?.classList.toggle("ime-bad", bad);
        if (nxt !== cur) live(nxt);
        const d2 = scenario().approaches.find((q) => q.id === id);
        if (d2) marker.setLatLng(ll(o, d2.shape[d2.shape.length - 1]));
        tip.setContent(`${compassLabel(d2.bearing_deg)} · end ${Math.round(Math.hypot(...d2.shape[d2.shape.length - 1]))} m from centre${isFree ? " · free" : ""}`);
        return;
      }
      let b = bearingOfXY(x, y);
      if (!isFree) b = snapAngle(b, 5);
      const arm = buildGeometry(cur).arms.find((a) => a.id === id);
      let len = clamp(Math.hypot(x, y) - (arm ? arm.stopDist : 12), E.LIMITS.length[0], E.LIMITS.length[1]);
      len = isFree ? Math.round(len) : Math.round(len / 5) * 5;
      const next = E.setArmBearing(cur, id, b, len);
      bad = next === cur && (arm ? Math.abs(arm.bearing - E.normBearing(b)) > 1e-6 : false);
      marker.getElement()?.classList.toggle("ime-bad", bad);
      if (next !== cur) live(next);
      const a2 = geom && geom.arms.find((q) => q.id === id);
      if (a2) marker.setLatLng(ll(o, onArm(a2, a2.stopDist + a2.length, 0)));
      tip.setContent(`${String(Math.round(E.normBearing(b))).padStart(3, "0")}° ${compassLabel(b)} · ${len} m${isFree ? " · free" : ""}${bad ? " · too close to another road" : ""}`);
    });
    marker.on("dragend", () => {
      clearTimeout(timer); free = false;
      const g = gesture; gesture = null;
      marker.unbindTooltip();
      marker.getElement()?.classList.remove("ime-free", "ime-bad");
      if (g && JSON.stringify(g.before) !== JSON.stringify(scenario())) { history.push(g.before); }
      handleKey = ""; after();
    });
  }

  function wireCentre(marker) {
    marker.on("dragstart", () => { gesture = { kind: "centre", before: cloneScenario(scenario()) }; });
    marker.on("drag", () => { const p = marker.getLatLng(); live(E.setJunctionPosition(scenario(), +p.lat.toFixed(7), +p.lng.toFixed(7))); });
    marker.on("dragend", () => {
      const g = gesture; gesture = null;
      if (g && JSON.stringify(g.before) !== JSON.stringify(scenario())) history.push(g.before);
      after();
    });
  }

  /* ---------- selection ---------- */
  /** On phones the road card is a bottom sheet: pan the map so the selected road stays in the strip above it. */
  function revealSelected() {
    if (!geom || cardEl.hidden || !cardEl.classList.contains("ime-sheet")) return;
    const a = geom.arms.find((x) => x.id === selected);
    if (!a) return;
    const o = origin();
    const pt = map.latLngToContainerPoint(ll(o, onArm(a, a.stopDist + Math.min(40, a.length * 0.4), 0)));
    const topPad = 56, visibleH = container.clientHeight - cardEl.offsetHeight - 8;
    if (visibleH < 80) return;
    const dy = pt.y < topPad || pt.y > visibleH - 24 ? pt.y - (topPad + visibleH) / 2 : 0;
    const dx = pt.x < 24 || pt.x > container.clientWidth - 24 ? pt.x - container.clientWidth / 2 : 0;
    if (dx || dy) map.panBy([dx, dy], { animate: false });
  }
  function select(id) {
    if (id === selected) { return; }
    selected = id || null;
    customMedian = false;
    handleKey = "";
    render(); buildCard(); updateHint();
    if (selected) revealSelected();
    if (opts.onSelect) opts.onSelect(selected, selected ? scenario().approaches.find((a) => a.id === selected) : null);
  }

  /* ---------- tools ---------- */
  function setTool(t) {
    if (!["select", "add", "move"].includes(t)) return;
    tool = t; handleKey = "";
    container.classList.toggle("ime-tool-add", t === "add");
    container.classList.toggle("ime-tool-move", t === "move");
    hitPane.style.pointerEvents = t === "select" ? "auto" : "none";
    if (t !== "add" && ghost) { map.removeLayer(ghost); ghost = null; }
    if (t !== "select") { hideCard(); if (selected) { selected = null; if (opts.onSelect) opts.onSelect(null, null); } }
    render(); updateToolbar(); updateHint();
  }
  function updateHint() {
    hint.textContent = tool === "add" ? "Click or tap on the map where the new road should point (Esc to cancel)" : tool === "move" ? "Drag the centre handle to move the junction" : (selected ? "" : "Tap a road to edit it");
    hint.hidden = !hint.textContent || !visible;
  }

  function bearingAndLength(latlng, free) {
    const o = origin();
    const [x, y] = toXY(o, latlng.lat, latlng.lng);
    const dist = Math.hypot(x, y);
    let b = bearingOfXY(x, y);
    if (!free) b = snapAngle(b, 5);
    return { b, dist, length: dist < 60 ? 120 : clamp(Math.round((dist - 15) / 5) * 5, 40, 400) };
  }
  function onMapClick(ev) {
    if (!visible) return;
    if (tool === "add") {
      const cur = scenario();
      const { b, dist, length } = bearingAndLength(ev.latlng, !!(ev.originalEvent && ev.originalEvent.shiftKey));
      if (dist < 8) { toast("Click further from the junction centre to set the direction."); return; }
      const ids = new Set(cur.approaches.map((a) => a.id));
      const next = E.addArm(cur, b, { length_m: length });
      if (commit(next, `Too close to another road (keep at least ${E.MIN_ARM_GAP_DEG}° apart).`)) {
        const added = next.approaches.find((a) => !ids.has(a.id));
        setTool("select");
        if (added) select(added.id);
      }
    } else if (tool === "select") {
      if (selected) select(null);
    }
  }
  function onMapMove(ev) {
    if (tool !== "add" || !visible) return;
    const o = origin();
    const { b, dist, length } = bearingAndLength(ev.latlng, !!(ev.originalEvent && ev.originalEvent.shiftKey));
    const end = destinationPoint(o, b, Math.max(20, dist));
    if (!ghost) ghost = L.polyline([], { color: "#2f81f7", weight: 4, dashArray: "8 8", interactive: false, pane: "imvt-sel", renderer: selRenderer });
    ghost.setLatLngs([[o.lat, o.lon], [end.lat, end.lon]]);
    if (!map.hasLayer(ghost)) ghost.addTo(map);
    ghost.bindTooltip(`${String(Math.round(b)).padStart(3, "0")}° ${compassLabel(b)} · ${length} m`, { permanent: true, className: "ime-tip", direction: "top", sticky: false }).openTooltip(end.lat != null ? [end.lat, end.lon] : undefined);
  }
  map.on("click", onMapClick);
  map.on("mousemove", onMapMove);

  /* ---------- toast + hint ---------- */
  const toastEl = h("div", { class: "ime-toast", role: "status", hidden: true });
  const hint = h("div", { class: "ime-hint", hidden: true });
  container.append(toastEl, hint);
  function toast(msg) {
    toastEl.textContent = msg; toastEl.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { toastEl.hidden = true; }, 3200);
  }

  /* ---------- toolbar ---------- */
  const btns = {};
  const mkBtn = (key, ico, label, title, onclick, cls = "") => {
    const b = h("button", { type: "button", class: `ime-btn ${cls}`, title, "aria-label": title, onclick: (e) => { e.preventDefault(); onclick(); } }, icon(ico), h("span", { class: "ime-btn-label", text: label }));
    btns[key] = b; return b;
  };
  const fabBtn = h("button", { type: "button", class: "ime-btn ime-fab-btn", "aria-expanded": "false", "aria-label": "Edit roads", title: "Edit roads",
    onclick: (e) => { e.preventDefault(); const open = toolbarEl.classList.toggle("ime-open"); fabBtn.setAttribute("aria-expanded", String(open)); } },
    icon(["M12 20h9", "M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"]), h("span", { text: "Edit" }));
  const toolbarEl = h("div", { class: "ime-toolbar", role: "toolbar", "aria-label": "Road editor" },
    fabBtn,
    mkBtn("select", ICONS.select, "Select", "Select and edit roads", () => setTool("select")),
    mkBtn("add", ICONS.add, "Add road", "Add a road: click the map where it should point", () => setTool(tool === "add" ? "select" : "add")),
    mkBtn("move", ICONS.move, "Move", "Move the junction", () => setTool(tool === "move" ? "select" : "move")),
    h("span", { class: "ime-sep" }),
    mkBtn("signal", ICONS.signal, "Signal", "Signal control", () => commit(E.setControl(scenario(), "signal")), "ime-ctl"),
    mkBtn("roundabout", ICONS.roundabout, "Roundabout", "Roundabout", () => commit(E.setControl(scenario(), "roundabout")), "ime-ctl"),
    mkBtn("uncontrolled", ICONS.uncontrolled, "Uncontrolled", "Uncontrolled (give way)", () => commit(E.setControl(scenario(), "uncontrolled")), "ime-ctl"),
    h("span", { class: "ime-sep" }),
    mkBtn("undo", ICONS.undo, "Undo", "Undo (Ctrl+Z)", undo),
    mkBtn("redo", ICONS.redo, "Redo", "Redo (Ctrl+Shift+Z)", redo));
  L.DomEvent.disableClickPropagation(toolbarEl);
  L.DomEvent.disableScrollPropagation(toolbarEl);
  const ToolbarCtl = L.Control.extend({ onAdd() { return toolbarEl; } });
  const toolbarCtl = new ToolbarCtl({ position: opts.toolbarPosition || "topleft" });
  toolbarCtl.addTo(map);
  function updateToolbar() {
    const s = scenario();
    for (const k of ["select", "add", "move"]) { btns[k].classList.toggle("active", tool === k); btns[k].setAttribute("aria-pressed", String(tool === k)); }
    const type = s?.control?.type;
    for (const k of ["signal", "roundabout", "uncontrolled"]) { btns[k].classList.toggle("active", type === k); btns[k].setAttribute("aria-pressed", String(type === k)); }
    btns.undo.disabled = !history.canUndo(); btns.redo.disabled = !history.canRedo();
  }

  /* ---------- road card ---------- */
  const cardEl = h("div", { class: "ime-card", role: "dialog", "aria-label": "Road settings", hidden: true });
  (opts.cardParent || container).append(cardEl);
  L.DomEvent.disableClickPropagation(cardEl);
  L.DomEvent.disableScrollPropagation(cardEl);
  const ui = {};
  const stepper = (key, label, onMinus, onPlus) => {
    ui[key + "Val"] = h("output", { class: "ime-val", text: "–" });
    ui[key + "Minus"] = h("button", { type: "button", class: "ime-step", "aria-label": `${label}: fewer`, onclick: onMinus }, icon(["M6 12h12"], 18));
    ui[key + "Plus"] = h("button", { type: "button", class: "ime-step", "aria-label": `${label}: more`, onclick: onPlus }, icon(ICONS.add, 18));
    return h("div", { class: "ime-row" }, h("span", { class: "ime-lbl", text: label }), h("div", { class: "ime-stepper" }, ui[key + "Minus"], ui[key + "Val"], ui[key + "Plus"]));
  };
  const seg = (key, label, options, onPick) => {
    ui[key] = options.map(([val, text]) => h("button", { type: "button", class: "ime-seg", "data-val": val, "aria-pressed": "false", onclick: () => onPick(val), text }));
    return h("div", { class: "ime-row col" }, h("span", { class: "ime-lbl", text: label }), h("div", { class: "ime-segs", role: "group", "aria-label": label }, ui[key]));
  };
  const arm = () => scenario()?.approaches.find((a) => a.id === selected);
  const entryN = (a) => (a.exit_only ? 0 : a.lanes);

  function buildCard() {
    if (!selected || tool !== "select") return hideCard();
    ui.chip = h("span", { class: "ime-id" });
    ui.name = h("input", { type: "text", class: "ime-name", placeholder: "Road name", maxlength: 80, "aria-label": "Road name",
      onchange: () => commit(E.setArmName(scenario(), selected, ui.name.value)) });
    ui.sub = h("div", { class: "ime-sub" });
    const medianRow = seg("median", "Divider", [["0", "Painted"], ["1", "1 m"], ["3", "3 m"], ["6", "6 m"], ["custom", "Custom"]], (v) => {
      if (v === "custom") { customMedian = true; syncCard(); ui.medianInput.focus(); ui.medianInput.select(); return; }
      customMedian = false; commit(E.setMedian(scenario(), selected, Number(v)));
    });
    ui.medianInput = h("input", { type: "number", min: 0, max: 30, step: 0.5, class: "ime-num", "aria-label": "Divider width in metres",
      onchange: () => commit(E.setMedian(scenario(), selected, Number(ui.medianInput.value))) });
    ui.medianCustom = h("div", { class: "ime-custom" }, ui.medianInput, h("span", { text: "m wide (0 = painted line)" }));
    medianRow.append(ui.medianCustom);
    ui.freeLeft = h("input", { type: "checkbox", role: "switch", "aria-label": "Free left turn (slip lane)", onchange: () => commit(E.setFreeLeft(scenario(), selected, ui.freeLeft.checked)) });
    ui.length = h("input", { type: "number", min: 40, max: 400, step: 10, class: "ime-num", "aria-label": "Road length in metres",
      onchange: () => commit(E.setLength(scenario(), selected, Number(ui.length.value))) });
    ui.note = h("div", { class: "ime-note", hidden: true });
    cardEl.replaceChildren(
      h("div", { class: "ime-card-head" }, ui.chip, ui.name, h("button", { type: "button", class: "ime-x", "aria-label": "Close road card", onclick: () => select(null) }, icon(ICONS.close, 18))),
      ui.sub,
      h("div", { class: "ime-pair" },
        stepper("in", "Lanes in", () => lanes("entry", -1), () => lanes("entry", 1)),
        stepper("out", "Lanes out", () => lanes("exit", -1), () => lanes("exit", 1))),
      medianRow,
      seg("way", "Traffic", [["both", "Two-way"], ["entry", "Entry only"], ["exit", "Exit only"]], (v) => commit(E.setOneWay(scenario(), selected, v), "Another road must still allow entry.")),
      h("label", { class: "ime-row ime-switch" }, h("span", { class: "ime-lbl", text: "Free left (slip lane)" }), ui.freeLeft),
      ui.curveRow = h("div", { class: "ime-row col ime-curve" },
        h("span", { class: "ime-lbl", text: "Shape" }),
        h("div", { class: "ime-curve-hint", text: "Tap a + on the road to add a bend point, drag points to curve it. Double-click or long-press a point to remove it." }),
        ui.straighten = h("button", { type: "button", class: "ime-straighten", onclick: () => {
          const g = geom && geom.arms.find((q) => q.id === selected);
          commit(E.straighten(scenario(), selected, { stopDist: g ? g.stopDist : 12 }));
        } }, icon(["M4 12h16"], 18), h("span", { text: "Straighten road" }))),
      ui.lenRow = h("div", { class: "ime-row" }, h("span", { class: "ime-lbl", text: "Length (m)" }),
        h("div", { class: "ime-stepper" },
          h("button", { type: "button", class: "ime-step", "aria-label": "Shorter", onclick: () => commit(E.setLength(scenario(), selected, arm().length_m - 10)) }, icon(["M6 12h12"], 18)),
          ui.length,
          h("button", { type: "button", class: "ime-step", "aria-label": "Longer", onclick: () => commit(E.setLength(scenario(), selected, arm().length_m + 10)) }, icon(ICONS.add, 18)))),
      ui.note,
      h("button", { type: "button", class: "ime-delete", onclick: () => {
        const id = selected;
        if (commit(E.deleteArm(scenario(), id), "A junction needs at least 2 roads.")) select(null);
      } }, icon(ICONS.trash, 18), h("span", { text: "Delete road" })));
    cardEl.hidden = false;
    layoutCard();
    syncCard();
  }
  function lanes(which, d) {
    const a = arm(); if (!a) return;
    const cur = which === "entry" ? entryN(a) : a.exit_lanes;
    commit(E.setLanes(scenario(), selected, which, cur + d), "A road needs at least one lane.");
  }
  function hideCard() { cardEl.hidden = true; }
  function syncCard() {
    if (cardEl.hidden || !selected) return;
    const a = arm();
    if (!a) return hideCard();
    ui.chip.textContent = a.id;
    if (document.activeElement !== ui.name) ui.name.value = a.name || "";
    const way = E.getOneWay(a);
    const curved = !!(a.shape && a.shape.length);
    ui.sub.textContent = `Bearing ${Math.round(a.bearing_deg)}° ${compassLabel(a.bearing_deg)} · ${a.length_m} m long · ` + (curved ? `${a.shape.length} bend point${a.shape.length === 1 ? "" : "s"} · drag the blue handle to move the end` : "drag the blue handle to turn or resize");
    ui.straighten.hidden = !curved; ui.lenRow.hidden = curved;
    const nIn = entryN(a);
    ui.inVal.textContent = String(nIn); ui.outVal.textContent = String(a.exit_lanes);
    ui.inMinus.disabled = nIn <= 0 || (nIn === 1 && a.exit_lanes === 0);
    ui.inPlus.disabled = nIn >= 8 || way === "exit" && false;
    ui.outMinus.disabled = a.exit_lanes <= 0 || (a.exit_lanes === 1 && nIn === 0);
    ui.outPlus.disabled = a.exit_lanes >= 8;
    const m = a.median_m || 0;
    const preset = [0, 1, 3, 6].includes(m);
    const showCustom = customMedian || !preset;
    for (const b of ui.median) {
      const v = b.dataset.val;
      const on = v === "custom" ? showCustom : !showCustom && Number(v) === m;
      b.setAttribute("aria-pressed", String(on)); b.disabled = way !== "both";
    }
    ui.medianCustom.hidden = !showCustom;
    if (document.activeElement !== ui.medianInput) ui.medianInput.value = String(m);
    for (const b of ui.way) b.setAttribute("aria-pressed", String(b.dataset.val === way));
    ui.freeLeft.checked = !!a.free_left; ui.freeLeft.disabled = nIn === 0 || scenario().control.type === "roundabout";
    if (document.activeElement !== ui.length) ui.length.value = String(a.length_m);
    const vols = scenario().movements.filter((mv) => mv.from_approach === a.id);
    const est = vols.length && vols.every((mv) => mv.volume_source === "estimated");
    ui.note.hidden = !est; ui.note.textContent = est ? "Volumes on this road are estimates (450 veh/h per lane). Enter counts in the table for real numbers." : "";
    const dis = scenario().approaches.length <= 2;
    cardEl.querySelector(".ime-delete").disabled = dis;
    cardEl.querySelector(".ime-delete").title = dis ? "A junction needs at least 2 roads" : "Delete this road and its movements";
  }
  function layoutCard() {
    cardEl.classList.toggle("ime-sheet", container.clientWidth < 640 || window.innerWidth < 640);
    container.classList.toggle("ime-narrow", container.clientWidth < 1150);
    const small = container.clientWidth < 640 || window.innerWidth < 640;  // phones: one "Edit" button that expands the toolbar
    toolbarEl.classList.toggle("ime-fab", small);
    if (!small) { toolbarEl.classList.remove("ime-open"); fabBtn.setAttribute("aria-expanded", "false"); }
  }
  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(layoutCard) : null;
  if (ro) ro.observe(container);

  /* ---------- keyboard ---------- */
  function onKey(e) {
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    if (!(container.matches(":hover") || container.contains(document.activeElement))) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); }
    else if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
    else if ((e.key === "Delete" || e.key === "Backspace") && selected) { e.preventDefault(); if (commit(E.deleteArm(scenario(), selected), "A junction needs at least 2 roads.")) select(null); }
    else if (e.key === "Escape") { if (tool !== "select") setTool("select"); else select(null); }
  }
  document.addEventListener("keydown", onKey);

  layoutCard();
  setTool("select");
  render();
  updateToolbar();

  return {
    select, getSelected: () => selected, setTool, getTool: () => tool, undo, redo,
    canUndo: () => history.canUndo(), canRedo: () => history.canRedo(),
    /** Re-draw after the scenario changed outside the editor (table edit, design switch, load). */
    refresh() { render(); syncCard(); updateToolbar(); },
    /** Forget undo history (call when a different junction is loaded). */
    resetHistory() { history.clear(); updateToolbar(); },
    setVisible(v) { visible = !!v; toolbarEl.style.display = v ? "" : "none"; if (!v) hideCard(); render(); if (v && selected) buildCard(); updateHint(); },
    toolbarEl, cardEl,
    destroy() {
      document.removeEventListener("keydown", onKey);
      map.off("click", onMapClick); map.off("mousemove", onMapMove);
      for (const g of [gRoads, gSel, gHit, gHandles]) map.removeLayer(g);
      if (ghost) map.removeLayer(ghost);
      map.removeControl(toolbarCtl); cardEl.remove(); toastEl.remove(); hint.remove();
      if (ro) ro.disconnect();
      container.classList.remove("ime-tool-add", "ime-tool-move", "ime-hover", "ime-narrow");
    },
  };
}

/* ------------------------------------------------------------------ "My image" overlay */
/**
 * createImageOverlay(map, file, { center: {lat, lon} | [lat, lon] | LatLng, L, widthM = 200, controlPosition = "bottomleft" })
 * Places a PNG/JPG (kept client-side as an object URL) on the map with opacity / scale / rotation sliders and a drag handle.
 * Returns { layer, controlEl, handle, getState(), setState(partial), setCenter(latlng), remove() }.
 */
export function createImageOverlay(map, file, opts = {}) {
  const L = opts.L || window.L;
  const url = URL.createObjectURL(file);
  const c = opts.center || map.getCenter();
  const start = Array.isArray(c) ? L.latLng(c[0], c[1]) : L.latLng(c.lat, c.lng ?? c.lon);
  const state = { opacity: 0.7, scale: 1, rotation: 0, widthM: opts.widthM || 200, center: start };
  if (!map.getPane("imvt-image")) { const p = map.createPane("imvt-image"); p.style.zIndex = 250; }

  const Layer = L.Layer.extend({
    onAdd(m) {
      this._map = m;
      this._outer = L.DomUtil.create("div", "ime-img-outer leaflet-zoom-animated");
      this._img = L.DomUtil.create("img", "ime-img", this._outer);
      this._img.src = url; this._img.alt = "";
      this._img.draggable = false;
      this._img.addEventListener("load", () => { this._ratio = this._img.naturalHeight / this._img.naturalWidth || 1; this._reset(); });
      m.getPane("imvt-image").appendChild(this._outer);
      this._ratio = 1;
      this._reset();
    },
    onRemove() { L.DomUtil.remove(this._outer); },
    getEvents() { return { zoom: this._reset, viewreset: this._reset, zoomanim: this._animate }; },
    _px(zoom, center) {
      // pixels per metre at `zoom` around `center` (east-west)
      const e = destinationPoint({ lat: center.lat, lon: center.lng }, 90, 100);
      const a = this._map.project(center, zoom), b = this._map.project(L.latLng(e.lat, e.lon), zoom);
      return Math.abs(b.x - a.x) / 100;
    },
    _geometry(zoom) {
      const ppm = this._px(zoom, state.center);
      const w = state.widthM * state.scale * ppm, hgt = w * (this._ratio || 1);
      const centrePx = this._map.latLngToLayerPoint(state.center);
      return { w, h: hgt, tl: centrePx.subtract([w / 2, hgt / 2]) };
    },
    _reset() {
      if (!this._outer) return;
      const g = this._geometry(this._map.getZoom());
      this._w = g.w; this._h = g.h;
      this._outer.style.width = `${g.w}px`; this._outer.style.height = `${g.h}px`;
      L.DomUtil.setTransform(this._outer, g.tl, 1);
      this._img.style.transform = `rotate(${state.rotation}deg)`;
      this._img.style.opacity = String(state.opacity);
      if (ready && opts.onChange) opts.onChange(api.getState());
    },
    _animate(e) {
      const scale = this._map.getZoomScale(e.zoom, this._map.getZoom());
      const c = this._map._latLngToNewLayerPoint(state.center, e.zoom, e.center);
      L.DomUtil.setTransform(this._outer, c.subtract([(this._w * scale) / 2, (this._h * scale) / 2]), scale);
    },
  });
  let ready = false;
  const layer = new Layer();
  layer.addTo(map);

  const handle = L.marker(start, { draggable: true, zIndexOffset: 900, keyboard: false,
    icon: L.divIcon({ className: "ime-end-wrap", html: `<div class="ime-end ime-img-handle" title="Drag to move your image"><span>${svgHtml(ICONS.move, 20)}</span></div>`, iconSize: [48, 48], iconAnchor: [24, 24] }) }).addTo(map);
  handle.on("drag", () => { state.center = handle.getLatLng(); layer._reset(); });

  const out = {};
  const slider = (label, min, max, step, key, fmt) => {
    const o = h("output", { text: fmt(state[key]) });
    const i = h("input", { type: "range", min, max, step, value: state[key], "aria-label": label, oninput: () => { state[key] = Number(i.value); o.textContent = fmt(state[key]); layer._reset(); } });
    out[key] = { i, o, fmt };
    return h("label", { class: "ime-img-row" }, h("span", { text: label }), i, o);
  };
  const controlEl = h("div", { class: "ime-imgctl" },
    h("div", { class: "ime-imgctl-head" }, h("strong", { text: "My image" }),
      h("button", { type: "button", class: "ime-x", "aria-label": "Remove image", title: "Remove image", onclick: () => api.remove() }, icon(ICONS.close, 16))),
    slider("Opacity", 0.1, 1, 0.05, "opacity", (v) => `${Math.round(v * 100)}%`),
    slider("Scale", 0.2, 5, 0.05, "scale", (v) => `${v.toFixed(2)}×`),
    slider("Rotation", -180, 180, 1, "rotation", (v) => `${Math.round(v)}°`),
    h("div", { class: "ime-imgctl-hint", text: "Drag the handle to move. Stays in your browser; nothing is uploaded." }));
  L.DomEvent.disableClickPropagation(controlEl); L.DomEvent.disableScrollPropagation(controlEl);
  const Ctl = L.Control.extend({ onAdd() { return controlEl; } });
  const ctl = new Ctl({ position: opts.controlPosition || "bottomleft" }).addTo(map);

  const api = {
    layer, controlEl, handle,
    getState: () => ({ opacity: state.opacity, scale: state.scale, rotation: state.rotation, center: { lat: state.center.lat, lon: state.center.lng } }),
    setState(p = {}) {
      for (const k of ["opacity", "scale", "rotation"]) if (p[k] != null) { state[k] = Number(p[k]); out[k].i.value = state[k]; out[k].o.textContent = out[k].fmt(state[k]); }
      if (p.center) api.setCenter(p.center);
      layer._reset();
    },
    setCenter(c) { state.center = Array.isArray(c) ? L.latLng(c[0], c[1]) : L.latLng(c.lat, c.lng ?? c.lon); handle.setLatLng(state.center); layer._reset(); },
    remove() { map.removeLayer(layer); map.removeLayer(handle); map.removeControl(ctl); URL.revokeObjectURL(url); if (api.onRemove) api.onRemove(); },
  };
  ready = true;
  return api;
}

/** A small "My image" button control: opens a file picker and calls createImageOverlay. Returns { control, input }. */
export function createImageUploadControl(map, { getCenter, L: Lopt, position = "topright", onOverlay, onChange } = {}) {
  const L = Lopt || window.L;
  const input = h("input", { type: "file", accept: "image/png,image/jpeg", hidden: true, "aria-label": "Upload an image to place on the map" });
  let current = null;
  const btn = h("button", { type: "button", class: "ime-btn ime-upload", title: "Place your own image (screenshot, photo, drawing) on the map", onclick: () => input.click() },
    icon(["M4 16l4-5 4 4 3-3 5 6", "M4 4h16v16H4z"]), h("span", { class: "ime-btn-label", text: "My image" }));
  input.addEventListener("change", () => {
    const f = input.files && input.files[0];
    if (!f) return;
    if (current) current.remove();
    current = createImageOverlay(map, f, { center: getCenter ? getCenter() : map.getCenter(), L, onChange });
    const prev = current.onRemove; current.onRemove = () => { current = null; if (prev) prev(); };
    input.value = "";
    if (onOverlay) onOverlay(current, f);
  });
  const wrap = h("div", { class: "ime-toolbar ime-upload-wrap" }, btn, input);
  L.DomEvent.disableClickPropagation(wrap);
  const Ctl = L.Control.extend({ onAdd() { return wrap; } });
  const control = new Ctl({ position }).addTo(map);
  return { control, input, getOverlay: () => current };
}
