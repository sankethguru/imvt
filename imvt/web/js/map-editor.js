// Interactive road editor on a Leaflet map, plus background layers and the "My image" overlay.
// Everything goes through setScenario(newScenario) (immutable updates from scenario-edit.js).
import { buildGeometry, armLine, armPoint, projectOnPolyline, laneSeparators, entryOffset } from "./geom.js";
import { busLaneSpan, BUS_RED } from "./draw-roads.js";
import { underpassShapes } from "./underpass.js";
import { oneWayChevrons, CHEVRON_SHAPES } from "./oneway.js";
import { toLatLon, toXY, bearingOfXY, snapAngle, destinationPoint, effectiveSnap, fmtBearing, angleDiff } from "./geo.js";
import { fitRoadToMap, fitRoadsToMap, fitMessage } from "./fit-road.js";
import * as E from "./scenario-edit.js";
import { cloneScenario, compassLabel } from "./logic.js";
import { createBuildTool } from "./build.js";
import * as RB from "./roundabout.js";
import * as LCH from "./lane-changes.js";   // v0.11 lane changes
import { createLaneChangeUi } from "./lane-changes-ui.js";
import { createFlareUi } from "./flares-ui.js";   // v0.12 flares + corner radius
import * as FL from "./flares.js";
import { armLevels, setArmLevels, LEVEL_LABEL, LEVELS } from "./road-levels.js";   // v0.17 road levels

export const OSM_TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
export const ESRI_URL = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
export const ESRI_ATTRIBUTION = 'Powered by <a href="https://www.esri.com" target="_blank" rel="noopener">Esri</a> | Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community';
export const OSM_ATTRIBUTION = '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors'
  + ' · <a class="map-problem" href="https://www.openstreetmap.org/fixthemap" target="_blank" rel="noopener">Report a map problem</a>';

/**
 * Base layers for a Leaflet layer control. imageryUrl: undefined/"" -> Esri World Imagery; "off" -> no satellite; else a custom URL template.
 * config (from /api/config, all optional): { tile_url, tile_attribution, imagery_url, imagery_attribution, imagery }.
 * Returns { OpenStreetMap, Satellite? }.
 */
export function createBaseLayers(L, { imageryUrl, config } = {}) {
  const cfg = config || {};
  const out = {
    OpenStreetMap: L.tileLayer(cfg.tile_url || OSM_TILE_URL, { maxZoom: 21, maxNativeZoom: 19, attribution: cfg.tile_attribution || OSM_ATTRIBUTION }),
  };
  const raw = (imageryUrl ?? cfg.imagery_url ?? "").trim();
  if (raw.toLowerCase() === "off" || String(cfg.imagery || "").toLowerCase() === "off") return out;
  const custom = raw && raw.toLowerCase() !== "default" && raw !== ESRI_URL;
  out.Satellite = L.tileLayer(custom ? raw : ESRI_URL, {
    maxZoom: 21, maxNativeZoom: 19, attribution: custom ? (cfg.imagery_attribution || "Imagery © provider") : (cfg.imagery_attribution || ESRI_ATTRIBUTION),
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
  rotate: ["M20 12a8 8 0 11-2.6-5.9", "M20 4v5h-5"],
  caret: ["M7 10l5 5 5-5"],
  build: ["M14.7 6.3a1 1 0 000 1.4l1.6 1.6a1 1 0 001.4 0l3.77-3.77a6 6 0 01-7.94 7.94l-6.91 6.91a2.12 2.12 0 01-3-3l6.91-6.91a6 6 0 017.94-7.94l-3.76 3.76z"],
};
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/* ------------------------------------------------------------------ map editor */
/**
 * createMapEditor(map, getScenario, setScenario, { onSelect, onChange, L, toolbarPosition }) -> api
 * toolbarPosition "left-rail": a vertical 44 px icon rail with tooltips (Select, Add road, Move, Rotate, Control popover, Undo, Redo).
 * cardParent: element the road panel is rendered into (the host decides docked / sheet styling).
 * api: { select(id|null), getSelected(), setTool("select"|"add"|"move"|"rotate"), getTool(), undo(), redo(), canUndo(), canRedo(),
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
  let centreMode = "centre";   // "centre" (road ends stay) | "all" (everything moves with the centre)
  let activeHandle = null;     // { kind: "join" | "bp", id, idx } target of the arrow keys
  let confirmDelete = false;
  let followServices = true;   // shape edits of a main road are copied to its service roads
  let snapMode = 0;            // "Snap angles": 0 = Off (free dragging, the default), 1 or 5 degrees. Holding Shift toggles it for one drag.
  let lastMerge = { key: "", t: 0 };   // consecutive keyboard / button nudges of one road share one undo step
  let fitBusy = false;
  const snapNow = (shift) => effectiveSnap(snapMode, !!shift);
  const markers = new Map();
  const joinMarkers = new Map();
  const busMarkers = new Map();   // "road:start" | "road:end" -> the draggable ends of the selected road's bus lane
  const laneMarkers = new Map();  // v0.11: "road:index" -> the draggable lane change diamonds of the selected road
  let centreMarker = null, ringMarker = null, ringCircle = null;
  let ghost = null;
  let build = null;            // Build palette (build.js), created below
  // v0.16: opts.drawn = this editor serves a junction of Draw roads: only the road card is used (no tool rail, no geometry handles, no delete);
  // geometry comes from the drawing, undo / redo are the drawing's (opts.extraHistory).
  const drawn = !!opts.drawn;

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
  /** Handles keep their 44 px touch target, but their visible dot shrinks as you zoom in (--ime-k scales the dots) so the road stays visible underneath. */
  const updateHandleScale = () => container.style.setProperty("--ime-k", String(+clamp(1 - (map.getZoom() - 17) * 0.14, 0.42, 1).toFixed(2)));
  map.on("zoom zoomend", updateHandleScale);
  updateHandleScale();

  const scenario = () => getScenario();
  const origin = () => { const s = scenario(); return s && s.lat != null && s.lon != null ? { lat: s.lat, lon: s.lon } : fallbackOrigin; };
  const ll = (o, p) => { const r = toLatLon(o, p[0], p[1]); return [r.lat, r.lon]; };
  const onArm = armPoint;   // follows the curved axis of curved roads
  const sideLine = (a, s0, s1, off) => armLine(a, s0, s1, off);
  /** Position of road `a` among the roads running side by side with it (a main road and its service roads), by lateral position. */
  function groupRank(a) {
    const gid = a.role === "service" ? a.serviceOf : a.id;
    const grp = geom.arms.filter((x) => x.id === gid || (x.role === "service" && x.serviceOf === gid));
    if (grp.length < 2) return 0;
    const main = grp.find((x) => x.id === gid) || a;
    const lat = (x) => (x.off[0] - main.off[0]) * main.p[0] + (x.off[1] - main.off[1]) * main.p[1];
    return [...grp].sort((x, y) => lat(x) - lat(y)).indexOf(a);
  }
  const roadPoly = (a, s0, s1, grow = 0) => (a.profile && a.profile.any ? LCH.roadOutline(a, s0, s1, grow) : [...armLine(a, s0, s1, -(a.kerbMinus + grow)), ...armLine(a, s0, s1, a.kerbPlus + grow).reverse()]);
  const kerbLn = (a, sg, s0, s1) => (a.profile && a.profile.any ? LCH.kerbLine(a, sg, s0, s1) : sideLine(a, s0, s1, sg * (sg > 0 ? a.kerbPlus : a.kerbMinus)));

  /* ---------- history / commit ---------- */
  function after() { render(); syncCard(); updateToolbar(); if (opts.onChange) opts.onChange(scenario()); }
  function commit(next, rejectMsg) {
    const cur = scenario();
    if (next === cur) { if (rejectMsg) toast(rejectMsg); return false; }
    lastMerge = { key: "", t: 0 };
    history.push(cur);
    setScenario(next);
    after();
    return true;
  }
  /** Like commit, but a run of edits with the same `key` within 1.2 s (key repeat, nudge buttons) is one undo step. */
  function commitMerge(next, key, rejectMsg) {
    const cur = scenario();
    if (next === cur) { if (rejectMsg) toast(rejectMsg); return false; }
    const now = Date.now();
    if (!(lastMerge.key === key && now - lastMerge.t < 1200 && history.canUndo())) history.push(cur);
    lastMerge = { key, t: now };
    setScenario(next);
    after();
    return true;
  }
  function live(next) { if (next === scenario()) return false; setScenario(next); render(); syncCard(); return true; }
  // v0.15.2: opts.extraHistory = { canUndo, canRedo, undo, redo } lets network-level edits (the Draw road pen) share the Undo / Redo buttons;
  // this editor's own steps come first, then those.
  const xh = () => opts.extraHistory || null;
  function undo() { const prev = history.undo(scenario()); if (prev) { setScenario(prev); after(); } else if (xh() && xh().canUndo()) xh().undo(); }
  function redo() { const nxt = history.redo(scenario()); if (nxt) { setScenario(nxt); after(); } else if (xh() && xh().canRedo()) xh().redo(); }

  /* ---------- drawing ---------- */
  function render() {
    const s = scenario();
    gRoads.clearLayers(); gSel.clearLayers(); gHit.clearLayers();
    if (!s || !s.approaches || !visible) { clearHandles(); geom = null; if (build) build.refresh(); return; }
    if (selected && !s.approaches.some((a) => a.id === selected)) { selected = null; if (opts.onSelect) opts.onSelect(null, null); hideCard(); updateHint(); }
    const o = origin();
    geom = buildGeometry(s, { links: opts.linkTapers ? opts.linkTapers() : null });   // v0.11: link roads taper between differing lane counts
    const rb = geom.roundabout;
    const fill = { renderer: roadRenderer, pane: "imvt-roads", interactive: false, stroke: false, fillColor: "#3b4650", fillOpacity: 0.42 };
    gRoads.addLayer(L.polygon(geom.junction.polygon.map((p) => ll(o, p)), fill));
    for (const a of geom.arms) {
      const far = a.stopDist + a.length;
      const isSvc = a.role === "service";
      gRoads.addLayer(L.polygon(roadPoly(a, a.stopDist - 0.5, far).map((p) => ll(o, p)), isSvc ? { ...fill, fillColor: "#6b7683", fillOpacity: 0.5 } : fill));
      if (isSvc) { // raised separator strip between the main road and this service road
        const main = geom.arms.find((x) => x.id === a.serviceOf);
        if (main) {
          const sg = ((a.off[0] - main.off[0]) * main.p[0] + (a.off[1] - main.off[1]) * main.p[1]) >= 0 ? 1 : -1;
          const s0 = Math.max(main.stopDist, a.stopDist), s1 = Math.min(far, main.stopDist + main.length);
          const strip = [...sideLine(main, s0, s1, sg * (sg > 0 ? main.kerbPlus : main.kerbMinus)), ...sideLine(a, s0, s1, -sg * (sg > 0 ? a.kerbMinus : a.kerbPlus)).reverse()];
          gRoads.addLayer(L.polygon(strip.map((p) => ll(o, p)), { renderer: roadRenderer, pane: "imvt-roads", interactive: false, color: "#d7eccf", weight: 1, fillColor: "#7fb87a", fillOpacity: 0.9 }));
        }
      }
      const edge = { renderer: roadRenderer, pane: "imvt-roads", interactive: false, color: "#ffffff", weight: 1.6, opacity: 0.85 };
      gRoads.addLayer(L.polyline(kerbLn(a, 1, a.stopDist + 6, far).map((p) => ll(o, p)), edge));
      gRoads.addLayer(L.polyline(kerbLn(a, -1, a.stopDist + 6, far).map((p) => ll(o, p)), edge));
      const mh = a.mh;
      if (a.oneWay !== "both") {
        // one-way road: one carriageway centred on the road line, no centre line; chevrons show the direction of travel
        const chev = { renderer: roadRenderer, pane: "imvt-roads", interactive: false, color: "#ffffff", weight: 2, opacity: 0.95, lineJoin: "miter", lineCap: "butt" };
        for (const q of oneWayChevrons(a, { spacing: 30 })) {
          const ca = Math.cos(q.angle), sa = Math.sin(q.angle), k = 2.2;
          for (const sh of CHEVRON_SHAPES) gRoads.addLayer(L.polyline(sh.map(([x, y]) => ll(o, [q.x + (x * ca - y * sa) * k, q.y + (x * sa + y * ca) * k])), chev));
        }
      } else if (a.median) {
        gRoads.addLayer(L.polygon(a.median.map((p) => ll(o, p)), { renderer: roadRenderer, pane: "imvt-roads", interactive: false, color: "#d7eccf", weight: 1.2, fillColor: "#7fb87a", fillOpacity: 0.95 }));
      } else {
        const c = { renderer: roadRenderer, pane: "imvt-roads", interactive: false, color: "#f2c94c", weight: 1.4, opacity: 0.95 };
        gRoads.addLayer(L.polyline(sideLine(a, a.stopDist + 1, far, mh).map((p) => ll(o, p)), c));
        gRoads.addLayer(L.polyline(sideLine(a, a.stopDist + 1, far, -mh).map((p) => ll(o, p)), c));
      }
      const dash = { renderer: roadRenderer, pane: "imvt-roads", interactive: false, color: "#ffffff", weight: 1, opacity: 0.7, dashArray: "6 8" };
      if (a.profile && a.profile.any) {   // v0.11: separators end where their lane ends
        for (const w of ["entry", "exit"]) for (const r of LCH.separatorRuns(a, w, a.stopDist + 2, far)) gRoads.addLayer(L.polyline(r.pts.map((p) => ll(o, p)), dash));
      } else for (const off of [...laneSeparators(a, "entry"), ...laneSeparators(a, "exit")]) gRoads.addLayer(L.polyline(sideLine(a, a.stopDist + 2, far, off).map((p) => ll(o, p)), dash));
      const sp = busLaneSpan(a);   // bus lane (v0.10): the kerbside entry lane painted red between its ends, solid white inner line
      if (sp && sp.far - sp.near >= 1) {
        const o0 = entryOffset(a, 0), hw = a.laneWidth / 2, inner = a.nEntry > 1 ? Math.sign(entryOffset(a, 1) - o0) : -1;
        const edge1 = sideLine(a, a.stopDist + sp.near, a.stopDist + sp.far, o0 + hw), edge2 = sideLine(a, a.stopDist + sp.near, a.stopDist + sp.far, o0 - hw);
        gRoads.addLayer(L.polygon([...edge1, ...edge2.slice().reverse()].map((p) => ll(o, p)), { renderer: roadRenderer, pane: "imvt-roads", interactive: false, stroke: false, fillColor: BUS_RED, fillOpacity: 0.88, className: "bus-lane-fill" }));
        gRoads.addLayer(L.polyline(sideLine(a, a.stopDist + sp.near, a.stopDist + sp.far, o0 + inner * hw).map((p) => ll(o, p)), { renderer: roadRenderer, pane: "imvt-roads", interactive: false, color: "#ffffff", weight: 2, opacity: 0.95, className: "bus-lane-line" }));
      }
      // arm id chip
      const rank = groupRank(a);
      const chipAt = onArm(a, Math.max(a.stopDist + 16, far - 26 - rank * 20), 0);
      const armDef = s.approaches.find((x) => x.id === a.id);
      const label = (armDef && armDef.name && a.role !== "service" ? `${a.id} · ${armDef.name}`.slice(0, 26) : a.id);
      gRoads.addLayer(L.marker(ll(o, chipAt), { interactive: false, keyboard: false, pane: "imvt-sel", icon: L.divIcon({ className: "ime-chip-wrap", html: `<span class="ime-chip${a.id === selected ? " sel" : ""}">${esc(label)}</span>`, iconSize: [0, 0] }) }));
      // hit areas: accurate polygon + a >= 44 px wide invisible stroke so thin roads are tappable
      const hitOpts = { renderer: hitRenderer, pane: "imvt-hit", bubblingMouseEvents: false, className: "ime-hit" };
      const poly = L.polygon(roadPoly(a, a.stopDist - 3, far, 1).map((p) => ll(o, p)), { ...hitOpts, stroke: false, fill: true, fillOpacity: 0 });
      const line = L.polyline(sideLine(a, a.stopDist + 2, far, 0).map((p) => ll(o, p)), { ...hitOpts, weight: 44, opacity: 0, lineCap: "butt" });
      for (const lyr of [poly, line]) {
        lyr.on("click", (ev) => { L.DomEvent.stopPropagation(ev); if (tool === "select") select(a.id); });
        lyr.on("mouseover", () => { if (tool === "select") container.classList.add("ime-hover"); });
        lyr.on("mouseout", () => container.classList.remove("ime-hover"));
        gHit.addLayer(lyr);
      }
      if (a.id === selected) {
        const accent = "#2f81f7";
        gSel.addLayer(L.polygon(roadPoly(a, a.stopDist - 0.5, far).map((p) => ll(o, p)),
          { renderer: selRenderer, pane: "imvt-sel", interactive: false, color: accent, weight: 3, opacity: 1, fillColor: accent, fillOpacity: 0.16 }));
      }
    }
    for (const m of geom.movements) { // underpass: dark cuttings each side of the junction and the tunnel as a dashed outline
      const u = m.allowed ? underpassShapes(m) : null;
      if (!u) continue;
      const sidePts = (pts, hw) => [...pts.map((q, i) => { const n = pts[Math.min(pts.length - 1, i + 1)], r = pts[Math.max(0, i - 1)], tx = n[0] - r[0], ty = n[1] - r[1], l = Math.hypot(tx, ty) || 1; return [q[0] - (ty / l) * hw, q[1] + (tx / l) * hw]; }),
        ...pts.map((q, i) => { const n = pts[Math.min(pts.length - 1, i + 1)], r = pts[Math.max(0, i - 1)], tx = n[0] - r[0], ty = n[1] - r[1], l = Math.hypot(tx, ty) || 1; return [q[0] + (ty / l) * hw, q[1] - (tx / l) * hw]; }).reverse()];
      for (const c of u.cuttings) {
        if (c.pts.length < 3) continue;
        gRoads.addLayer(L.polygon(sidePts(c.pts, c.half).map((p) => ll(o, p)), { renderer: roadRenderer, pane: "imvt-roads", interactive: false, color: "#10151a", weight: 2.4, fillColor: "#10151a", fillOpacity: 0.7 }));
        gRoads.addLayer(L.polyline(c.portal.map((p) => ll(o, p)), { renderer: roadRenderer, pane: "imvt-roads", interactive: false, color: "#05070a", weight: 5, opacity: 1, lineCap: "square" }));
      }
      if (u.tunnel.pts.length > 2) gRoads.addLayer(L.polygon(sidePts(u.tunnel.pts, u.tunnel.half).map((p) => ll(o, p)), { renderer: roadRenderer, pane: "imvt-roads", interactive: false, color: "#ffffff", weight: 1.2, opacity: 0.8, dashArray: "4 4", fillColor: "#000", fillOpacity: 0.15 }));
    }
    if (rb) gRoads.addLayer(L.circle(ll(o, [0, 0]), { renderer: roadRenderer, pane: "imvt-roads", interactive: false, radius: rb.rInner, color: "#d7eccf", weight: 1.2, fillColor: "#7fb87a", fillOpacity: 0.95 }));
    placeHandles();
    syncRbPanel();
    if (build) build.refresh();
  }

  /* ---------- handles ---------- */
  function clearHandles() { gHandles.clearLayers(); gBp.clearLayers(); bpKey = ""; markers.clear(); joinMarkers.clear(); busMarkers.clear(); laneMarkers.clear(); centreMarker = null; ringMarker = null; ringCircle = null; rbSizeMarker = null; handleKey = ""; hideMenu(); }

  const RING_PX = 66;
  let rbSizeMarker = null;
  const rbp = { el: null, dia: null, lanes: null, lanesVal: null, fit: null, warn: null, busy: false, warning: "" };   // v0.11 roundabout section of the Control menu
  const arrowSvg = svgHtml(["M7 12h10", "M9 8l-4 4 4 4", "M15 8l4 4-4 4"], 18);
  const joinIcon = (sel) => L.divIcon({ className: "ime-end-wrap", html: `<div class="ime-join${sel ? " sel" : ""}" title="Joining point: drag to offset where this road meets the junction (arrow keys nudge 1 m, Shift 5 m)"><span></span></div>`, iconSize: [44, 44], iconAnchor: [22, 22] });

  function placeHandles() {
    if (!geom) return clearHandles();
    const o = origin();
    const showJoin = (a) => !drawn && !geom.roundabout && (tool === "move" || tool === "rotate" || (tool === "select" && a.id === selected));
    const key = `${tool}|${selected}|${geom.arms.map((a) => a.id).join(",")}|${centreMode}|${selected && tool === "select" && geom.arms.some((a) => a.id === selected && a.busLane) ? "bus" : ""}|${geom.roundabout && tool === "select" ? "rb" : ""}|${selected && tool === "select" ? laneChangeKey() : ""}`;
    if (key !== handleKey && !gesture) {
      clearHandles();
      handleKey = key;
      for (const a of geom.arms) {
        if (tool === "move" || tool === "rotate" || tool === "build") continue;
        const isSel = a.id === selected;
        const m = L.marker([0, 0], {
          draggable: isSel && tool === "select" && !drawn, keyboard: false, autoPan: false, zIndexOffset: isSel ? 1000 : 0,
          icon: L.divIcon({ className: "ime-end-wrap", html: `<div class="ime-end${isSel ? " ime-handle" : ""}" title="${isSel ? "Drag to move the end of the road (turn and resize). Arrow keys turn it 0.5°, Shift 0.1°; Alt+arrows move it 1 m." : "Select road " + esc(a.id)}"><span>${isSel ? arrowSvg : ""}</span></div>`, iconSize: [48, 48], iconAnchor: [24, 24] }),
        });
        if (isSel && !drawn) wireEndHandle(m, a.id); else m.on("click", () => { if (tool === "select") select(a.id); });
        markers.set(a.id, m);
        gHandles.addLayer(m);
      }
      for (const a of geom.arms) {   // v0.11 lane changes of the selected road: white diamonds ringed in blue
        if (tool !== "select" || a.id !== selected) continue;
        const lcs = (scenario().approaches.find((x) => x.id === a.id) || {}).lane_changes || [];
        lcs.forEach((c, idx) => {
          const label = `${c.direction === "in" ? "Incoming" : "Outgoing"} lane change, ${c.s_m} metres from the junction`;
          const m = L.marker([0, 0], { draggable: true, keyboard: false, autoPan: false, zIndexOffset: 940,
            icon: L.divIcon({ className: "ime-end-wrap", html: `<div class="lc-handle" data-dir="${c.direction}" data-idx="${idx}" tabindex="0" role="slider" aria-label="${label}" aria-valuemin="5" aria-valuemax="2000" title="Drag along the road to move this lane change. Arrow keys nudge 1 m when focused."><span></span></div>`, iconSize: [44, 44], iconAnchor: [22, 22] }) });
          wireLaneHandle(m, a.id, idx);
          laneMarkers.set(`${a.id}:${idx}`, m);
          gHandles.addLayer(m);
        });
      }
      for (const a of geom.arms) {   // bus lane ends of the selected road: white dots ringed in blue
        if (tool !== "select" || a.id !== selected || !a.busLane) continue;
        for (const which of ["start", "end"]) {
          const m = L.marker([0, 0], { draggable: true, keyboard: false, autoPan: false, zIndexOffset: 950,
            icon: L.divIcon({ className: "ime-end-wrap", html: `<div class="bus-handle" data-which="${which}" tabindex="0" role="slider" aria-label="Bus lane ${which === "start" ? "start (distance from the junction)" : "end (setback before the junction)"}" title="Drag along the road. Arrow keys nudge 1 m when focused."><span></span></div>`, iconSize: [44, 44], iconAnchor: [22, 22] }) });
          wireBusHandle(m, a.id, which);
          busMarkers.set(`${a.id}:${which}`, m);
          gHandles.addLayer(m);
        }
      }
      for (const a of geom.arms) {
        if (!showJoin(a)) continue;
        const m = L.marker([0, 0], { draggable: true, keyboard: false, autoPan: false, zIndexOffset: 900, icon: joinIcon(a.id === selected) });
        wireJoin(m, a.id);
        joinMarkers.set(a.id, m);
        gHandles.addLayer(m);
      }
      if (geom.roundabout && tool === "select") {   // v0.11: resize handle on the east side of the ring's outer edge
        rbSizeMarker = L.marker([0, 0], { draggable: true, keyboard: false, autoPan: false, zIndexOffset: 980,
          icon: L.divIcon({ className: "ime-end-wrap", html: `<div class="rb-handle" tabindex="0" role="slider" aria-label="Roundabout diameter in metres" aria-valuemin="10" aria-valuemax="200" title="Drag to resize the roundabout (1 m steps). Arrow keys change it 1 m, Shift 5 m when focused."><span></span></div>`, iconSize: [44, 44], iconAnchor: [22, 22] }) });
        wireRbSize(rbSizeMarker);
        gHandles.addLayer(rbSizeMarker);
      }
      if (tool === "move" || tool === "rotate") {
        ringCircle = L.circleMarker([0, 0], { radius: RING_PX, interactive: false, color: "#2f6fed", weight: 2, dashArray: "6 6", fill: false, pane: "imvt-sel", renderer: selRenderer });
        gHandles.addLayer(ringCircle);
        ringMarker = L.marker([0, 0], { draggable: true, keyboard: false, autoPan: false, zIndexOffset: 1100,
          icon: L.divIcon({ className: "ime-end-wrap", html: `<div class="ime-ring-dot" title="Drag round the ring to rotate the whole junction. Drag further from the centre for finer control."><span></span></div>`, iconSize: [44, 44], iconAnchor: [22, 22] }) });
        wireRing(ringMarker);
        gHandles.addLayer(ringMarker);
        centreMarker = L.marker([0, 0], { draggable: true, keyboard: false, autoPan: false, zIndexOffset: 1000,
          icon: L.divIcon({ className: "ime-end-wrap", html: `<div class="ime-end ime-centre" title="Drag to move the junction centre"><span>${svgHtml(["M12 5v14", "M5 12h14"], 22)}</span></div>`, iconSize: [56, 56], iconAnchor: [28, 28] }) });
        wireCentre(centreMarker);
        gHandles.addLayer(centreMarker);
        showMenu();
      }
    }
    for (const a of geom.arms) {
      const sp = busLaneSpan(a);
      for (const which of ["start", "end"]) {
        const bm = busMarkers.get(`${a.id}:${which}`);
        if (!bm || !sp || (gesture && gesture.kind === "bus" && gesture.id === a.id && gesture.which === which)) continue;
        bm.setLatLng(ll(o, onArm(a, a.stopDist + (which === "start" ? sp.far : sp.near), entryOffset(a, 0))));
        const el = bm.getElement && bm.getElement(), hd = el && el.querySelector(".bus-handle");
        if (hd) { const v = Math.round(which === "start" ? sp.far : sp.near); hd.setAttribute("aria-valuenow", String(v)); hd.setAttribute("aria-valuemin", "0"); hd.setAttribute("aria-valuemax", String(Math.round(sp.total))); hd.setAttribute("aria-valuetext", `${v} m ${which === "start" ? "from" : "before"} the junction`); }
      }
      if (a.id === selected) placeLaneHandles(a, o);
      const m = markers.get(a.id);
      if (m && !(gesture && gesture.id === a.id)) m.setLatLng(ll(o, onArm(a, a.stopDist + a.length - (a.id === selected ? 0 : groupRank(a) * 10), 0)));
      const j = joinMarkers.get(a.id);
      if (j && !(gesture && gesture.kind === "join" && gesture.id === a.id)) j.setLatLng(ll(o, onArm(a, a.stopDist, 0)));
    }
    if (rbSizeMarker && geom.roundabout && !(gesture && gesture.kind === "ringsize")) {
      rbSizeMarker.setLatLng(ll(o, [geom.roundabout.rOuter, 0]));
      const hd = rbSizeMarker.getElement && rbSizeMarker.getElement() && rbSizeMarker.getElement().querySelector(".rb-handle");
      if (hd) { const d = Math.round(geom.roundabout.rOuter * 2); hd.setAttribute("aria-valuenow", String(d)); hd.setAttribute("aria-valuetext", `${d} m across`); }
    }
    if (centreMarker && !(gesture && gesture.kind === "centre")) centreMarker.setLatLng(ll(o, [0, 0]));
    if (ringCircle) ringCircle.setLatLng(ll(o, [0, 0]));
    if (ringMarker && !(gesture && gesture.kind === "rotate")) ringMarker.setLatLng(ringTop());
    placeMenu();
    placeBreakpoints();
  }

  /** Where the rotate dot sits: straight above the centre on the ring. */
  function ringTop() {
    const c = map.latLngToContainerPoint(ll(origin(), [0, 0]));
    const p = map.containerPointToLatLng(L.point(c.x, c.y - RING_PX));
    return p;
  }

  /* ---------- centre chip menu ---------- */
  let rotRow, rotInput;
  const menuEl = h("div", { class: "ime-menu", role: "menu", "aria-label": "Junction centre", hidden: true });
  const modeBtn = (mode, label, sub) => h("button", { type: "button", class: "ime-menu-item", role: "menuitemradio", "data-mode": mode, onclick: () => setMode(mode) }, label, sub ? h("span", { class: "ime-menu-sub", text: ` ${sub}` }) : null);
  menuEl.append(h("div", { class: "ime-menu-title", text: "JUNCTION CENTRE" }),
    modeBtn("centre", "Move centre only", "(road ends stay)"), modeBtn("all", "Move everything"), modeBtn("rotate", "Rotate", "(drag the ring dot)"),
    rotRow = h("div", { class: "ime-menu-rot", hidden: true },
      h("span", { class: "ime-menu-sub", text: "Rotate by" }),
      h("button", { type: "button", class: "ime-step ime-rot-minus", "aria-label": "Rotate junction anticlockwise 0.5° (Shift-click 0.1°)", onclick: (e) => rotateJunction(-(e.shiftKey ? 0.1 : 0.5)) }, "◀"),
      rotInput = h("input", { type: "number", step: 0.1, class: "ime-num ime-rot-input", value: "0", "aria-label": "Rotate whole junction by degrees",
        onchange: () => { const v = Number(rotInput.value); rotInput.value = "0"; if (Number.isFinite(v) && v) commit(E.rotateAll(scenario(), v)); } }),
      h("button", { type: "button", class: "ime-step ime-rot-plus", "aria-label": "Rotate junction clockwise 0.5° (Shift-click 0.1°)", onclick: (e) => rotateJunction(e.shiftKey ? 0.1 : 0.5) }, "▶")),
    h("div", { class: "ime-menu-note", text: "Orange dots: drag a road's joining point to offset it from the centre. Arrow keys nudge 1 m." }));
  L.DomEvent.disableClickPropagation(menuEl);
  container.append(menuEl);
  function setMode(mode) {
    if (mode === "rotate") { if (tool !== "rotate") setTool("rotate"); }
    else { centreMode = mode; if (tool !== "move") setTool("move"); else { handleKey = ""; render(); } }
    updateMenu();
  }
  function rotateJunction(d) { if (commitMerge(E.rotateAll(scenario(), d), "rotjunc")) { handleKey = ""; bpKey = ""; render(); return true; } return false; }
  function updateMenu() {
    if (rotRow) rotRow.hidden = tool !== "rotate";
    for (const b of menuEl.querySelectorAll(".ime-menu-item")) {
      const on = b.dataset.mode === "rotate" ? tool === "rotate" : tool === "move" && b.dataset.mode === centreMode;
      b.setAttribute("aria-checked", String(on)); b.classList.toggle("on", on);
    }
  }
  function showMenu() { menuEl.hidden = !visible; updateMenu(); placeMenu(); }
  function hideMenu() { menuEl.hidden = true; }
  function placeMenu() {
    if (menuEl.hidden || !geom) return;
    const c = map.latLngToContainerPoint(ll(origin(), [0, 0]));
    const w = menuEl.offsetWidth || 230, hh = menuEl.offsetHeight || 150;
    const x = clamp(c.x + 44, 64, Math.max(64, container.clientWidth - w - 12)), y = clamp(c.y + 14, 8, Math.max(8, container.clientHeight - hh - 8));
    menuEl.style.left = `${Math.round(x)}px`; menuEl.style.top = `${Math.round(y)}px`;
  }
  map.on("move zoom resize", placeMenu);

  /* ---------- joining-point handles (orange dots) ---------- */
  function wireJoin(marker, id) {
    const tip = L.tooltip({ permanent: true, direction: "top", offset: [0, -16], className: "ime-tip" });
    marker.on("click", (ev) => { L.DomEvent.stopPropagation(ev); activeHandle = { kind: "join", id }; if (tool === "select" && selected !== id) select(id); });
    marker.on("dragstart", () => {
      const g0 = geom && geom.arms.find((q) => q.id === id);
      gesture = { kind: "join", id, before: cloneScenario(scenario()), D: g0 ? g0.stopDist : 12 };
      activeHandle = { kind: "join", id };
      marker.bindTooltip(tip).openTooltip();
    });
    marker.on("drag", () => {
      if (!gesture || gesture.kind !== "join") return;
      const o = origin(), pos = marker.getLatLng();
      const [x, y] = toXY(o, pos.lat, pos.lng);
      const def = gesture.before.approaches.find((q) => q.id === id);
      const b = (def.bearing_deg * Math.PI) / 180;
      const next = E.setAttachOffset(gesture.before, id, [x - Math.sin(b) * gesture.D, y - Math.cos(b) * gesture.D]);
      live(next);
      const d2 = scenario().approaches.find((q) => q.id === id), off = d2 && d2.attach_offset_m || [0, 0];
      tip.setContent(`Joins ${Math.abs(off[1]).toFixed(1)} m ${off[1] >= 0 ? "N" : "S"}, ${Math.abs(off[0]).toFixed(1)} m ${off[0] >= 0 ? "E" : "W"} of centre`);
    });
    marker.on("dragend", () => {
      const g = gesture; gesture = null;
      marker.unbindTooltip();
      if (g && JSON.stringify(g.before) !== JSON.stringify(scenario())) history.push(g.before);
      handleKey = ""; bpKey = ""; after();
    });
  }

  /* ---------- rotate ring ---------- */
  function wireRing(marker) {
    const tip = L.tooltip({ permanent: true, direction: "top", offset: [0, -20], className: "ime-tip" });
    const angleOf = (ll_) => { const c = map.latLngToContainerPoint(ll(origin(), [0, 0])), p = map.latLngToContainerPoint(ll_); return (Math.atan2(p.x - c.x, -(p.y - c.y)) * 180) / Math.PI; };
    marker.on("dragstart", () => { const a0 = angleOf(marker.getLatLng()); gesture = { kind: "rotate", before: cloneScenario(scenario()), a0, last: a0, applied: 0, o: origin() }; marker.bindTooltip(tip).openTooltip(); });
    marker.on("drag", (ev) => {
      if (!gesture || gesture.kind !== "rotate") return;
      const step = snapNow(ev.originalEvent && ev.originalEvent.shiftKey);
      // angle from the junction centre to the pointer: finer the further out you drag. Alt = fine mode (x0.1).
      const raw = angleOf(marker.getLatLng());
      const dr = ((raw - gesture.last + 540) % 360) - 180;
      gesture.last = raw;
      gesture.applied += dr * (ev.originalEvent && ev.originalEvent.altKey ? 0.1 : 1);
      let d = gesture.applied;
      d = step ? Math.round(d / step) * step : Math.round(d * 100) / 100;
      live(E.rotateAll(gesture.before, d));
      const c = map.latLngToContainerPoint(ll(gesture.o, [0, 0])), p = map.latLngToContainerPoint(marker.getLatLng());
      const r = Math.hypot(p.x - c.x, p.y - c.y) || 1;
      marker.setLatLng(map.containerPointToLatLng(L.point(c.x + ((p.x - c.x) / r) * RING_PX, c.y + ((p.y - c.y) / r) * RING_PX)));
      tip.setContent(`${d >= 0 ? "+" : ""}${step ? d : d.toFixed(2)}°${step ? ` · snap ${step}°` : ""}${ev.originalEvent && ev.originalEvent.altKey ? " · fine" : ""}`);
    });
    marker.on("dragend", () => {
      const g = gesture; gesture = null;
      marker.unbindTooltip();
      if (g && JSON.stringify(g.before) !== JSON.stringify(scenario())) history.push(g.before);
      handleKey = ""; bpKey = ""; after();
    });
  }

  /* ---------- breakpoints (curved roads) ---------- */
  const BP_ICON = L.divIcon({ className: "ime-end-wrap", html: '<div class="ime-bp" title="Drag to bend the road. Double-click or long-press to remove this point."><span></span></div>', iconSize: [44, 44], iconAnchor: [22, 22] });
  const MID_ICON = L.divIcon({ className: "ime-end-wrap", html: '<div class="ime-mid" title="Add a bend point here"><span>+</span></div>', iconSize: [44, 44], iconAnchor: [22, 22] });
  const armDef = () => scenario()?.approaches.find((x) => x.id === selected);

  function placeBreakpoints() {
    const def = selected && tool === "select" && geom && !drawn ? armDef() : null;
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
      mk.on("click", (ev) => { L.DomEvent.stopPropagation(ev); commit(E.insertShapePoint(scenario(), id, k, [+m[0].toFixed(1), +m[1].toFixed(1)], { stopDist, followServices }), "Cannot add more bend points (max 20)."); });
      mk.addTo(gBp);
    }
  }

  function wireBreakpoint(marker, id, idx, stopDist) {
    let timer = null, start = null, fired = false;
    const cancel = () => { clearTimeout(timer); timer = null; };
    const remove = () => { fired = true; cancel(); gesture = null; commit(E.deleteShapePoint(scenario(), id, idx, { stopDist, followServices }), "Cannot remove that point."); };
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
    marker.on("click", (ev) => { activeHandle = { kind: "bp", id, idx }; L.DomEvent.stopPropagation(ev); });   // a listener makes Leaflet keep the click off the map (which would deselect)
    const tip = L.tooltip({ permanent: true, direction: "top", offset: [0, -20], className: "ime-tip" });
    marker.on("dragstart", () => {
      cancel();
      if (fired) return;
      gesture = { kind: "bp", id, before: cloneScenario(scenario()) };
      activeHandle = { kind: "bp", id, idx };
      gBp.eachLayer((l) => { if (l !== marker && !l.dragging?.enabled()) gBp.removeLayer(l); });
      marker.bindTooltip(tip).openTooltip();
    });
    marker.on("drag", (ev) => {
      if (!gesture || gesture.kind !== "bp") return;
      const cur = scenario(), o = origin(), pos = marker.getLatLng();
      const [x, y] = toXY(o, pos.lat, pos.lng);
      const step = snapNow(ev.originalEvent && ev.originalEvent.shiftKey);
      const next = E.moveShapePoint(cur, id, idx, [x, y], { snap: step, stopDist, followServices });
      if (next !== cur) live(next);
      const d = scenario().approaches.find((q) => q.id === id);
      if (d && d.shape[idx]) marker.setLatLng(ll(o, d.shape[idx]));
      tip.setContent(idx === 0 ? `${fmtBearing(d.bearing_deg)}° ${compassLabel(d.bearing_deg)}${step ? ` · snap ${step}°` : ""}` : `${Math.round(Math.hypot(...d.shape[idx]))} m out`);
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
    let bad = false;
    const tip = L.tooltip({ permanent: true, direction: "top", offset: [0, -22], className: "ime-tip" });
    marker.on("click", () => { activeHandle = { kind: "end", id }; });
    marker.on("dragstart", () => {
      gesture = { kind: "end", id, before: cloneScenario(scenario()) };
      activeHandle = { kind: "end", id };
      marker.bindTooltip(tip).openTooltip();
    });
    // The handle position is used as-is (map coordinates, no pixel or degree rounding): bearing to 0.01 deg, length to 0.01 m.
    marker.on("drag", (ev) => {
      const cur = scenario();
      const o = origin();
      const pos = marker.getLatLng();
      const [x, y] = toXY(o, pos.lat, pos.lng);
      const step = snapNow(ev.originalEvent && ev.originalEvent.shiftKey);
      const def = cur.approaches.find((q) => q.id === id);
      if (!def) return;
      const g0 = geom && geom.arms.find((q) => q.id === id);
      const next = E.setRoadEnd(cur, id, [x, y], { snap: step, stopDist: g0 ? g0.stopDist : undefined, followServices });
      const curved = E.isCurved(def);
      const wanted = curved ? null : snapAngle(bearingOfXY(x - (def.attach_offset_m ? def.attach_offset_m[0] : 0), y - (def.attach_offset_m ? def.attach_offset_m[1] : 0)), step);
      bad = next === cur && (curved ? true : Math.abs(angleDiff(def.bearing_deg, wanted)) > 0.005);
      marker.getElement()?.classList.toggle("ime-bad", bad);
      if (next !== cur) live(next);
      const d2 = scenario().approaches.find((q) => q.id === id);
      const snapNote = step ? ` · snap ${step}°` : "";
      if (d2 && E.isCurved(d2)) {
        marker.setLatLng(ll(o, d2.shape[d2.shape.length - 1]));
        tip.setContent(`${compassLabel(d2.bearing_deg)} · end ${Math.round(Math.hypot(...d2.shape[d2.shape.length - 1]))} m from centre${snapNote}${bad ? " · too close to another road" : ""}`);
        return;
      }
      const a2 = geom && geom.arms.find((q) => q.id === id);
      if (a2) marker.setLatLng(ll(o, onArm(a2, a2.stopDist + a2.length, 0)));
      tip.setContent(`${fmtBearing(d2.bearing_deg)}° ${compassLabel(d2.bearing_deg)} · ${d2.length_m.toFixed(1)} m${snapNote}${bad ? " · too close to another road" : ""}`);
    });
    marker.on("dragend", () => {
      const g = gesture; gesture = null;
      marker.unbindTooltip();
      marker.getElement()?.classList.remove("ime-free", "ime-bad");
      if (g && JSON.stringify(g.before) !== JSON.stringify(scenario())) { lastMerge = { key: "", t: 0 }; history.push(g.before); }
      handleKey = ""; after();
    });
  }

  /* ---------- v0.11 lane changes: diamonds on the selected road ---------- */
  const laneChangeKey = () => { const d = scenario().approaches.find((x) => x.id === selected); return d && d.lane_changes && d.lane_changes.length ? `lc${d.lane_changes.length}` : ""; };
  /** On the road's centre line at distance s, nudged into the entry (+) or exit (-) half so the two directions never sit on top of each other. */
  const laneHandleAt = (a, c) => onArm(a, a.stopDist + c.s_m, (c.direction === "in" ? 1 : -1) * (a.oneWay === "both" ? a.mh + a.laneWidth * 0.5 : 0));
  function placeLaneHandles(a, o) {
    const lcs = (scenario().approaches.find((x) => x.id === a.id) || {}).lane_changes || [];
    lcs.forEach((c, idx) => {
      const m = laneMarkers.get(`${a.id}:${idx}`);
      if (!m || (gesture && gesture.kind === "lc")) return;   // during a drag only the dragged diamond moves
      m.setLatLng(ll(o, laneHandleAt(a, c)));
      const hd = m.getElement && m.getElement() && m.getElement().querySelector(".lc-handle");
      if (hd) { hd.setAttribute("aria-valuenow", String(Math.round(c.s_m))); hd.setAttribute("aria-valuetext", `${Math.round(c.s_m)} m from the junction, ${c.lanes} lane${c.lanes === 1 ? "" : "s"} beyond`); hd.dataset.idx = String(idx); }
    });
  }
  function wireLaneHandle(marker, id, idx) {
    const tip = L.tooltip({ permanent: true, direction: "top", offset: [0, -22], className: "ime-tip" });
    const say = () => { const c = gesture && ((scenario().approaches.find((x) => x.id === id) || {}).lane_changes || [])[gesture.cur]; if (c) tip.setContent(`${c.direction === "in" ? "Incoming" : "Outgoing"}: ${c.lanes} lane${c.lanes === 1 ? "" : "s"} beyond ${+c.s_m.toFixed(1)} m`); };
    marker.on("dragstart", () => {
      const before = cloneScenario(scenario()), c0 = (before.approaches.find((x) => x.id === id).lane_changes || [])[idx];
      gesture = { kind: "lc", id, idx0: idx, cur: idx, dir: c0 ? c0.direction : "in", marker, before };
      marker.bindTooltip(tip).openTooltip(); say();
    });
    marker.on("drag", () => {
      if (!gesture || gesture.kind !== "lc") return;
      const a = geom && geom.arms.find((q) => q.id === id);
      if (!a) return;
      const pos = marker.getLatLng(), [x, y] = toXY(origin(), pos.lat, pos.lng);
      const s = Math.round(projectOnPolyline(armLine(a, a.stopDist, a.stopDist + a.length, 0), x, y).s);   // metres from the stop line, snapped to 1 m
      const next = E.updateLaneChange(gesture.before, id, gesture.idx0, { s_m: s });
      if (next !== gesture.before) {
        live(next);
        const sNow = Math.max(5, Math.min(E.laneChangeMax(next.approaches.find((q) => q.id === id)), s));
        const k = (next.approaches.find((q) => q.id === id).lane_changes || []).findIndex((c) => c.direction === gesture.dir && Math.abs(c.s_m - sNow) < 1e-6);
        if (k >= 0) gesture.cur = k;
      }
      const g2 = geom && geom.arms.find((q) => q.id === id), c = g2 && ((scenario().approaches.find((q) => q.id === id) || {}).lane_changes || [])[gesture.cur];
      if (g2 && c) marker.setLatLng(ll(origin(), laneHandleAt(g2, c)));
      say();
    });
    marker.on("dragend", () => {
      const g = gesture; gesture = null;
      marker.unbindTooltip();
      if (g && JSON.stringify(g.before) !== JSON.stringify(scenario())) { lastMerge = { key: "", t: 0 }; history.push(g.before); }
      handleKey = ""; after();
    });
    marker.on("add", () => {
      const hd = marker.getElement() && marker.getElement().querySelector(".lc-handle");
      if (!hd) return;
      hd.addEventListener("keydown", (e) => {
        const step = e.shiftKey ? 5 : 1;
        const d = e.key === "ArrowRight" || e.key === "ArrowUp" ? step : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -step : 0;
        if (!d) return;
        e.preventDefault(); e.stopPropagation();
        const i = Number(hd.dataset.idx), sc = scenario(), c = ((sc.approaches.find((q) => q.id === id) || {}).lane_changes || [])[i];
        if (!c) return;
        const key = `lc:${id}:${c.direction}:${i}`;
        commitMerge(E.updateLaneChange(sc, id, i, { s_m: c.s_m + d }), key);
        const ni = ((scenario().approaches.find((q) => q.id === id) || {}).lane_changes || []).findIndex((q) => q.direction === c.direction && Math.abs(q.s_m - (c.s_m + d)) < 1e-6);
        const el = laneMarkers.get(`${id}:${ni < 0 ? i : ni}`)?.getElement()?.querySelector(".lc-handle");
        if (el) el.focus();
      });
    });
  }

  /** The two ends of a bus lane: drag along the road (1 m steps); with the handle focused the arrow keys nudge it 1 m (Shift 5 m). Returns the new scenario or the same one. */
  function busSpanTo(cur, id, which, dist) {
    return E.setBusLaneSpan(cur, id, which === "start" ? { start_m: dist, keep: "end" } : { end_m: dist, keep: "start" });
  }
  function wireBusHandle(marker, id, which) {
    const tip = L.tooltip({ permanent: true, direction: "top", offset: [0, -22], className: "ime-tip" });
    const read = () => { const a = geom && geom.arms.find((q) => q.id === id), sp = busLaneSpan(a); return { a, sp }; };
    const say = () => { const { sp } = read(); if (sp) tip.setContent(which === "start" ? `Starts ${Math.round(sp.far)} m from the junction` : `Ends ${Math.round(sp.near)} m before the junction`); };
    marker.on("dragstart", () => { gesture = { kind: "bus", id, which, before: cloneScenario(scenario()) }; marker.bindTooltip(tip).openTooltip(); say(); });
    marker.on("drag", () => {
      const { a, sp } = read();
      if (!a || !sp) return;
      const pos = marker.getLatLng(), [x, y] = toXY(origin(), pos.lat, pos.lng);
      const dist = Math.round(sp.total - projectOnPolyline(a.entry[0].centre, x, y).s);   // metres from the stop line, snapped to 1 m
      live(busSpanTo(scenario(), id, which, dist));
      const r = read();
      if (r.sp) marker.setLatLng(ll(origin(), onArm(r.a, r.a.stopDist + (which === "start" ? r.sp.far : r.sp.near), entryOffset(r.a, 0))));
      say();
    });
    marker.on("dragend", () => {
      const g = gesture; gesture = null;
      marker.unbindTooltip();
      if (g && JSON.stringify(g.before) !== JSON.stringify(scenario())) { lastMerge = { key: "", t: 0 }; history.push(g.before); }
      handleKey = ""; after();
    });
    marker.on("add", () => {
      const hd = marker.getElement() && marker.getElement().querySelector(".bus-handle");
      if (!hd) return;
      hd.addEventListener("keydown", (e) => {
        const step = e.shiftKey ? 5 : 1;
        const d = e.key === "ArrowRight" || e.key === "ArrowUp" ? step : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -step : 0;
        if (!d) return;
        e.preventDefault(); e.stopPropagation();
        const { sp } = read();
        if (!sp) return;
        commitMerge(busSpanTo(scenario(), id, which, Math.round(which === "start" ? sp.far : sp.near) + d), `bus:${id}:${which}`);
        const el = busMarkers.get(`${id}:${which}`)?.getElement()?.querySelector(".bus-handle");
        if (el) el.focus();
      });
    });
  }

  /* ---------- v0.11 roundabout: resize handle ---------- */
  function wireRbSize(marker) {
    const tip = L.tooltip({ permanent: true, direction: "top", offset: [0, -22], className: "ime-tip" });
    const say = () => { const d = RB.diameterOf(scenario()); tip.setContent(`${d} m across`); };
    const place = () => { if (geom && geom.roundabout) marker.setLatLng(ll(origin(), [geom.roundabout.rOuter, 0])); };
    marker.on("dragstart", () => { gesture = { kind: "ringsize", before: cloneScenario(scenario()) }; marker.bindTooltip(tip).openTooltip(); say(); });
    marker.on("drag", () => {
      if (!gesture || gesture.kind !== "ringsize") return;
      const pos = marker.getLatLng(), [x, y] = toXY(origin(), pos.lat, pos.lng);
      live(RB.setRoundaboutDiameter(gesture.before, 2 * Math.hypot(x, y)));
      gesture.moved = true;
      place(); say();
    });
    marker.on("dragend", () => {
      const g = gesture; gesture = null;
      marker.unbindTooltip();
      if (g && JSON.stringify(g.before) !== JSON.stringify(scenario())) { lastMerge = { key: "", t: 0 }; history.push(g.before); }
      handleKey = ""; after();
    });
    marker.on("add", () => {
      const hd = marker.getElement() && marker.getElement().querySelector(".rb-handle");
      if (!hd) return;
      hd.addEventListener("keydown", (e) => {
        const step = e.shiftKey ? 5 : 1;
        const d = e.key === "ArrowRight" || e.key === "ArrowUp" ? step : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -step : 0;
        if (!d) return;
        e.preventDefault(); e.stopPropagation();
        setRbDiameter(RB.diameterOf(scenario()) + d, "rbsize");
        const el = rbSizeMarker && rbSizeMarker.getElement() && rbSizeMarker.getElement().querySelector(".rb-handle");
        if (el) el.focus();
      });
    });
  }
  /** Set the diameter from a field or the keyboard: one undo step per run of changes. */
  function setRbDiameter(d, key = "rbdia") { return commitMerge(RB.setRoundaboutDiameter(scenario(), d), key); }

  function wireCentre(marker) {
    const tip = L.tooltip({ permanent: true, direction: "top", offset: [0, -26], className: "ime-tip" });
    marker.on("dragstart", () => { gesture = { kind: "centre", before: cloneScenario(scenario()), o: origin() }; marker.bindTooltip(tip).openTooltip(); });
    marker.on("drag", () => {
      if (!gesture || gesture.kind !== "centre") return;
      const p = marker.getLatLng();
      const [dx, dy] = toXY(gesture.o, p.lat, p.lng);
      live(E.moveCentre(gesture.before, dx, dy, centreMode));
      tip.setContent(`${Math.hypot(dx, dy).toFixed(0)} m · ${centreMode === "centre" ? "road ends stay" : "everything moves"}`);
      placeMenu();
    });
    marker.on("dragend", () => {
      const g = gesture; gesture = null;
      marker.unbindTooltip();
      if (g && JSON.stringify(g.before) !== JSON.stringify(scenario())) history.push(g.before);
      handleKey = ""; bpKey = ""; after();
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
    if (id && build) build.clearSelection();
    selected = id || null;
    customMedian = false; confirmDelete = false; activeHandle = null;
    handleKey = "";
    render(); buildCard(); updateHint();
    if (selected) revealSelected();
    if (opts.onSelect) opts.onSelect(selected, selected ? scenario().approaches.find((a) => a.id === selected) : null);
  }

  /* ---------- tools ---------- */
  function setTool(t, { quiet = false } = {}) {
    if (!["select", "add", "move", "rotate", "build"].includes(t)) return;
    tool = t; handleKey = ""; activeHandle = null;
    if (!quiet && opts.onToolChange) opts.onToolChange(t);
    if (build) build.onToolChange(t);
    if (toolbarEl.classList.contains("ime-fab")) { toolbarEl.classList.remove("ime-open"); fabBtn.setAttribute("aria-expanded", "false"); }   // phones: collapse the tool bar once a tool is picked
    container.classList.toggle("ime-tool-add", t === "add");
    container.classList.toggle("ime-tool-move", t === "move" || t === "rotate");
    hitPane.style.pointerEvents = t === "select" ? "auto" : "none";
    if (t !== "add" && ghost) { map.removeLayer(ghost); ghost = null; }
    if (t !== "select") { hideCard(); if (selected) { selected = null; if (opts.onSelect) opts.onSelect(null, null); } }
    render(); updateToolbar(); updateHint();
  }
  function updateHint() {
    hint.textContent = tool === "build" ? "" : tool === "add" ? "Click or tap on the map where the new road should point (Esc to cancel)" : tool === "move" ? "Drag the centre handle to move the junction; orange dots move where each road joins" : tool === "rotate" ? "Drag the dot on the ring to rotate the whole junction" : (selected ? "" : "Tap a road to edit it");
    hint.hidden = !hint.textContent || !visible;
  }

  function bearingAndLength(latlng, free) {
    const o = origin();
    const [x, y] = toXY(o, latlng.lat, latlng.lng);
    const dist = Math.hypot(x, y);
    const b = snapAngle(bearingOfXY(x, y), snapNow(free));
    return { b, dist, length: dist < 60 ? 120 : clamp(Math.round((dist - 15) / 5) * 5, 40, 2000) };
  }
  function onMapClick(ev) {
    if (!visible) return;
    if (tool === "add") {
      const cur = scenario();
      const { b, dist, length } = bearingAndLength(ev.latlng, !!(ev.originalEvent && ev.originalEvent.shiftKey));
      if (dist < 8) { toast("Click further from the junction centre to set the direction."); return; }
      if (cur.approaches.length >= E.MAX_ROADS) { toast(`A junction can have up to ${E.MAX_ROADS} roads.`); return; }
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
    ghost.bindTooltip(`${fmtBearing(b)}° ${compassLabel(b)} · ${length} m`, { permanent: true, className: "ime-tip", direction: "top", sticky: false }).openTooltip(end.lat != null ? [end.lat, end.lon] : undefined);
  }
  map.on("click", onMapClick);
  map.on("mousemove", onMapMove);

  /* ---------- toast + hint ---------- */
  const toastEl = h("div", { class: "ime-toast", role: "status", hidden: true });
  const hint = h("div", { class: "ime-hint", hidden: true });
  container.append(toastEl);
  // the road hint lives in Leaflet's bottom-left corner so it stacks above the Option badge and the attribution
  // instead of sitting at a fixed offset that can collide with them when they wrap (fonts and screens differ)
  const hintCorner = map._controlCorners && map._controlCorners.bottomleft;
  (hintCorner || container).append(hint);
  L.DomEvent.disableClickPropagation(toastEl);   // a tap on Undo must not reach the map (that would deselect the road)
  /** A message over the map. opts: { kind: "info", undo: fn } - an info toast with an Undo button stays 7 s. */
  function toast(msg, opts = {}) {
    toastEl.replaceChildren(h("span", { text: msg }));
    toastEl.classList.toggle("ime-toast-info", opts.kind === "info" || !!opts.undo);
    toastEl.classList.toggle("ime-toast-act", !!opts.undo);
    if (opts.undo) toastEl.append(h("button", { type: "button", class: "ime-toast-undo", text: "Undo", onclick: () => { toastEl.hidden = true; opts.undo(); } }));
    toastEl.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { toastEl.hidden = true; }, opts.ms || (opts.undo ? 7000 : 3200));
  }

  /* ---------- toolbar ---------- */
  const btns = {};
  const rail = opts.toolbarPosition === "left-rail";
  const mkBtn = (key, ico, label, title, onclick, cls = "") => {
    const b = h("button", { type: "button", class: `ime-btn ${cls}`, title, "data-tip": rail ? label : null, "aria-label": title, onclick: (e) => { e.preventDefault(); onclick(); } }, icon(ico), h("span", { class: "ime-btn-label", text: label }));
    btns[key] = b; return b;
  };
  const fabBtn = h("button", { type: "button", class: "ime-btn ime-fab-btn", "aria-expanded": "false", "aria-label": "Edit roads", title: "Edit roads",
    onclick: (e) => { e.preventDefault(); const open = toolbarEl.classList.toggle("ime-open"); fabBtn.setAttribute("aria-expanded", String(open)); } },
    icon(["M12 20h9", "M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"]), h("span", { text: "Edit" }));
  /** v0.12: switching a junction to a roundabout (this UI action only, never an import) gives each road with entry lanes and no lane change near the
   *  junction a +1 lane entry flare over 30 m, in the same undo step; a toast says so once. */
  function switchControl(k) {
    const cur = scenario();
    let next = E.setControl(cur, k), added = 0;
    if (next !== cur && k === "roundabout") ({ scenario: next, added } = FL.addRoundaboutFlares(next));
    if (commit(next) && added) toast(FL.FLARE_TOAST, { kind: "info", undo });
  }
  const ctlDefs = [["signal", ICONS.signal, "Signal", "Signal control"], ["roundabout", ICONS.roundabout, "Roundabout", "Roundabout"], ["uncontrolled", ICONS.uncontrolled, "Uncontrolled", "Uncontrolled (give way)"]];
  let controlItems = [];
  let controlBtn = null, controlPop = null;
  const controlGroup = () => {
    if (!rail) return ctlDefs.map(([k, i, l, t]) => mkBtn(k, i, l, t, () => switchControl(k), "ime-ctl"));
    controlBtn = h("button", { type: "button", class: "ime-btn ime-control-btn", title: "Control type", "data-tip": "Control", "aria-label": "Control type", "aria-haspopup": "menu", "aria-expanded": "false",
      onclick: (e) => { e.preventDefault(); toggleControl(); } }, icon(ICONS.signal), h("span", { class: "ime-caret", text: "▾" }));
    btns.control = controlBtn;
    controlPop = h("div", { class: "ime-pop", role: "menu", hidden: true });
    controlItems = ctlDefs.map(([k, i, l, t]) => {
      const b = h("button", { type: "button", class: "ime-pop-item", role: "menuitemradio", title: t, onclick: () => { switchControl(k); toggleControl(false); } }, icon(i, 18), h("span", { text: l }));
      btns[k] = b; return b;
    });
    controlPop.append(...controlItems);
    controlPop.append(buildRoundaboutSection(), buildSnapSection(), buildFitAll());
    if (opts.controlExtra) controlPop.append(opts.controlExtra);   // host content in the Control popover (signal offset, green wave)
    return [h("span", { class: "ime-pop-wrap" }, controlBtn, controlPop)];
  };
  /** v0.11: roundabout size fields + "Fit roundabout to map" (shown only while the junction is a roundabout). */
  function buildRoundaboutSection() {
    rbp.dia = h("input", { type: "number", min: 10, max: 200, step: 1, class: "ime-num rb-dia", "data-field": "inscribed_diameter_m", "aria-label": "Roundabout diameter in metres",
      onchange: () => { const v = Number(rbp.dia.value); if (Number.isFinite(v)) setRbDiameter(v, "rbdia"); syncRbPanel(); } });
    rbp.lanesVal = h("output", { class: "ime-val rb-lanes-val", text: "2" });
    const minus = h("button", { type: "button", class: "ime-step", "aria-label": "Circulating lanes: fewer", onclick: () => stepRbLanes(-1) }, icon(["M6 12h12"], 18));
    const plus = h("button", { type: "button", class: "ime-step", "aria-label": "Circulating lanes: more", onclick: () => stepRbLanes(1) }, icon(ICONS.add, 18));
    rbp.lanes = { minus, plus };
    rbp.fit = h("button", { type: "button", class: "ime-pop-item rb-fit", id: "ime-fit-roundabout", title: "Match this roundabout's centre and size to the real one in OpenStreetMap", onclick: () => fitRoundabout() },
      icon(["M12 4a8 8 0 105.7 2.3", "M18 2v5h-5"], 18), h("span", { text: "Fit roundabout to map" }));
    rbp.warn = h("div", { class: "ime-pop-note rb-warn", role: "status", hidden: true });
    rbp.el = h("div", { class: "ime-pop-section rb-section", "data-section": "roundabout", hidden: true },
      h("div", { class: "ime-pop-title", text: "ROUNDABOUT" }),
      h("div", { class: "ime-row" }, h("span", { class: "ime-lbl", text: "Diameter" }), h("div", { class: "rb-dia-wrap" }, rbp.dia, h("span", { text: "m" }))),
      h("div", { class: "ime-row" }, h("span", { class: "ime-lbl", text: "Circulating lanes" }), h("div", { class: "ime-stepper" }, minus, rbp.lanesVal, plus)),
      rbp.fit, rbp.warn);
    return rbp.el;
  }
  function stepRbLanes(d) { const c = scenario(); if (!RB.isRoundabout(c)) return; commitMerge(RB.setCirculatingLanes(c, (c.control.circulating_lanes || 2) + d), "rblanes"); }
  function syncRbPanel() {
    if (!rbp.el) return;
    const s = scenario(), on = RB.isRoundabout(s);
    rbp.el.hidden = !on;
    if (controlPop) controlPop.classList.toggle("rb-on", on);
    if (!on) return;
    if (document.activeElement !== rbp.dia) rbp.dia.value = String(RB.diameterOf(s));
    const n = s.control.circulating_lanes || 2;
    rbp.lanesVal.textContent = String(n);
    rbp.lanes.minus.disabled = n <= RB.CIRC_LANE_LIMITS[0]; rbp.lanes.plus.disabled = n >= RB.CIRC_LANE_LIMITS[1];
    rbp.warn.hidden = !rbp.warning; rbp.warn.textContent = rbp.warning;
  }
  /** Ask OpenStreetMap (via /api/fit_roundabout) for the nearest ring, move the centre and set the diameter (Undo restores). A bridge over it only warns. */
  async function fitRoundabout() {
    const s0 = scenario();
    if (rbp.busy || !RB.isRoundabout(s0)) return null;
    if (s0.lat == null || s0.lon == null) { toast("This junction has no map position to fit to."); return null; }
    rbp.busy = true; if (rbp.fit) rbp.fit.disabled = true;
    let res;
    try {
      const fetcher = opts.fetchFitRoundabout || ((lat, lon) => fetch(`/api/fit_roundabout?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}`).then((r) => { if (!r.ok) throw new Error(`map data ${r.status}`); return r.json(); }));
      res = await fetcher(s0.lat, s0.lon);
    } catch { rbp.busy = false; if (rbp.fit) rbp.fit.disabled = false; toast("Map data is unavailable right now. Try again in a moment."); return null; }
    rbp.busy = false; if (rbp.fit) rbp.fit.disabled = false;
    rbp.warning = "";
    if (!res || !res.found) { syncRbPanel(); toast(RB.NO_ROUNDABOUT_MSG); return res || { found: false }; }
    const cur = scenario();
    const next = RB.applyRoundaboutFit(cur, res);
    const bridge = !!res.bridge_detected;
    if (bridge) rbp.warning = RB.FLYOVER_WARNING;
    const msg = `Fitted to the roundabout in OpenStreetMap: ${Math.round(RB.diameterOf(next))} m across.` + (bridge ? ` ${RB.FLYOVER_WARNING}` : "");
    if (next !== cur) {
      commit(next);
      bpKey = ""; handleKey = ""; render();
      toast(msg, { kind: "info", ms: bridge ? 14000 : 7000, undo: () => { if (scenario() === next) undo(); else toast("The map has changed since; use Undo in the toolbar."); } });
    } else toast(`This roundabout already matches OpenStreetMap.` + (bridge ? ` ${RB.FLYOVER_WARNING}` : ""), { kind: "info", ms: bridge ? 14000 : 3200 });
    syncRbPanel();
    return res;
  }
  /** "Snap angles" Off / 1° / 5° (Off by default; Shift toggles it while dragging). */
  const snapBtns = [];
  function buildSnapSection() {
    const row = h("div", { class: "ime-segs ime-snap", role: "radiogroup", "aria-label": "Snap angles" },
      [[0, "Off"], [1, "1°"], [5, "5°"]].map(([v, t]) => {
        const b = h("button", { type: "button", class: "ime-seg ime-snap-btn", role: "radio", "data-snap": String(v), title: v ? `Snap bearings to ${v}° steps while dragging` : "Free dragging: bearings change smoothly", text: t,
          onclick: () => setSnap(v) });
        snapBtns.push(b); return b;
      }));
    const wrap = h("div", { class: "ime-pop-section", "data-section": "snap" },
      h("div", { class: "ime-pop-title", text: "SNAP ANGLES" }), row,
      h("div", { class: "ime-pop-note", text: "Hold Shift while dragging to turn snapping on or off for that drag." }));
    updateSnapButtons();
    return wrap;
  }
  function updateSnapButtons() { for (const b of snapBtns) { const on = Number(b.dataset.snap) === snapMode; b.setAttribute("aria-checked", String(on)); b.setAttribute("aria-pressed", String(on)); } }
  function setSnap(v) { snapMode = [0, 1, 5].includes(Number(v)) ? Number(v) : 0; updateSnapButtons(); }
  let fitAllBtn = null;
  function buildFitAll() {
    fitAllBtn = h("button", { type: "button", class: "ime-pop-item ime-fit-all", id: "ime-fit-all", title: "Align every road with the real street map (OpenStreetMap)", onclick: () => { toggleControl(false); fitAll(); } },
      icon(["M4 18c5-1 5-12 10-12", "M14 6h6", "M17 3l3 3-3 3"], 18), h("span", { text: "Fit all roads to map" }));
    return fitAllBtn;
  }
  function toggleControl(force) {
    const open = force == null ? controlPop.hidden : force;
    controlPop.hidden = !open; controlBtn.setAttribute("aria-expanded", String(open));
  }
  /** Host-defined tools (the network tools: Add junction, Connect). opts.extraTools = [{ key, label, title, icon: [svg paths], onClick(active) }]. */
  const extraBtns = {};
  function extraToolButtons() {
    const defs = opts.extraTools || [];
    if (!defs.length) return [];
    const out = defs.map((d) => {
      const b = mkBtn("x_" + d.key, d.icon, d.label, d.title, () => d.onClick(!b.classList.contains("active")), "ime-extra");
      b.dataset.extra = d.key; extraBtns[d.key] = b; return b;
    });
    out.push(h("span", { class: "ime-sep" }));
    return out;
  }
  function setExtraActive(key) {
    for (const [k, b] of Object.entries(extraBtns)) { b.classList.toggle("active", k === key); b.setAttribute("aria-pressed", String(k === key)); }
    if (key && tool !== "select") setTool("select", { quiet: true });
  }
  const toolbarEl = h("div", { class: `ime-toolbar${rail ? " ime-rail" : ""}`, role: "toolbar", "aria-label": "Road editor", "aria-orientation": rail ? "vertical" : "horizontal" },
    fabBtn,
    mkBtn("select", ICONS.select, "Select", "Select and edit roads", () => setTool("select")),
    mkBtn("add", ICONS.add, "Add road", "Add a road: click the map where it should point", () => setTool(tool === "add" ? "select" : "add")),
    mkBtn("move", ICONS.move, "Move", "Move the junction centre or a road's joining point", () => setTool(tool === "move" ? "select" : "move")),
    mkBtn("rotate", ICONS.rotate, "Rotate", "Rotate the whole junction", () => setTool(tool === "rotate" ? "select" : "rotate")),
    h("span", { class: "ime-sep" }),
    mkBtn("build", ICONS.build, "Build", "Build: bus stops, barriers and speed breakers", () => setTool(tool === "build" ? "select" : "build")),
    h("span", { class: "ime-sep" }),
    ...extraToolButtons(),
    ...controlGroup(),
    h("span", { class: "ime-sep" }),
    mkBtn("undo", ICONS.undo, "Undo", "Undo (Ctrl+Z)", undo),
    mkBtn("redo", ICONS.redo, "Redo", "Redo (Ctrl+Shift+Z)", redo));
  if (drawn) toolbarEl.style.display = "none";
  L.DomEvent.disableClickPropagation(toolbarEl);
  L.DomEvent.disableScrollPropagation(toolbarEl);
  const ToolbarCtl = L.Control.extend({ onAdd() { return toolbarEl; } });
  const toolbarCtl = new ToolbarCtl({ position: opts.toolbarPosition && opts.toolbarPosition !== "left-rail" ? opts.toolbarPosition : "topleft" });
  toolbarCtl.addTo(map);
  function updateToolbar() {
    const s = scenario();
    for (const k of ["select", "add", "move", "rotate", "build"]) { btns[k].classList.toggle("active", tool === k); btns[k].setAttribute("aria-pressed", String(tool === k)); }
    const type = s?.control?.type;
    for (const k of ["signal", "roundabout", "uncontrolled"]) { btns[k].classList.toggle("active", type === k); btns[k].setAttribute(rail ? "aria-checked" : "aria-pressed", String(type === k)); }
    if (rail && controlBtn) {
      const def = ctlDefs.find((d) => d[0] === type) || ctlDefs[0];
      controlBtn.querySelector("svg")?.replaceWith(icon(def[1]));
      controlBtn.title = `Control type: ${def[2]}`;
    }
    btns.undo.disabled = !(history.canUndo() || (xh() && xh().canUndo())); btns.redo.disabled = !(history.canRedo() || (xh() && xh().canRedo()));
    syncRbPanel();
  }

  /* ---------- road card ---------- */
  const cardEl = h("div", { class: `ime-card${drawn ? " ime-drawn" : ""}`, role: "dialog", "aria-label": "Road settings", hidden: true });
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
  const tagged = (el, cls) => { el.classList.add(cls); return el; };
  const arm = () => scenario()?.approaches.find((a) => a.id === selected);
  const entryN = (a) => (a.exit_only ? 0 : a.lanes);

  /* ---------- level at this junction (grade_sep) + "also the opposite road?" ---------- */
  let gradeAsk = null;   // { armId, partnerId, mode, ref }: the prompt is live only while the scenario is still exactly `ref` (the result of the edit that raised it)
  const roadLabel = (a) => (a.name ? `${a.name} (${a.id})` : `road ${a.id}`);
  function pickGradeSep(v) {
    const sel = selected;
    if (!commit(E.setGradeSep(scenario(), sel, v), "Only a road that traffic enters from can go over or under the junction.")) return;
    gradeAsk = null;
    if (v !== "none") {
      const p = E.gradePartner(scenario(), sel), pa = p && scenario().approaches.find((x) => x.id === p.id);
      if (pa && E.getGradeSep(pa) !== v && E.setGradeSep(scenario(), pa.id, v) !== scenario()) gradeAsk = { armId: sel, partnerId: pa.id, mode: v, ref: scenario() };
    }
    syncCard();
  }
  /** Yes: the partner takes the same level in the SAME undo step (the edit just made is amended, no new history entry). No: dismiss. */
  function applyGradePartner(yes) {
    const g = gradeAsk; gradeAsk = null;
    if (yes && g && g.ref === scenario()) {
      const next = E.setGradeSep(scenario(), g.partnerId, g.mode);
      if (next !== scenario()) { lastMerge = { key: "", t: 0 }; setScenario(next); after(); return; }
    }
    syncCard();
  }
  function syncGradeAsk() {
    const live = gradeAsk && gradeAsk.ref === scenario() && gradeAsk.armId === selected;
    if (!live) gradeAsk = null;
    ui.gradeAsk.hidden = !live;
    if (live) { const pa = scenario().approaches.find((x) => x.id === gradeAsk.partnerId); ui.gradeAskText.textContent = `Also put ${pa ? roadLabel(pa) : gradeAsk.partnerId} on the ${gradeAsk.mode}?`; }
  }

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
    ui.freeLeft = h("input", { type: "checkbox", role: "switch", "data-field": "free_left", "aria-label": "Free left (turn without waiting for the signal)", onchange: () => commit(E.setFreeLeft(scenario(), selected, ui.freeLeft.checked)) });
    ui.kerbLeft = h("input", { type: "checkbox", role: "switch", "data-field": "kerb_lane_left_only", "aria-label": "Kerbside lane: left turns only", onchange: () => { if (!commit(E.setKerbLeftOnly(scenario(), selected, ui.kerbLeft.checked), arm() && arm().bus_lane ? "Switch the bus lane off first: the kerbside lane cannot be both." : "The kerbside lane needs at least 2 entry lanes.")) syncCard(); } });
    ui.zebra = h("input", { type: "checkbox", role: "switch", "data-field": "zebra", "aria-label": "Zebra crossing", onchange: () => commit(E.setZebra(scenario(), selected, ui.zebra.checked)) });   // v0.12
    buildBusSection();
    ui.lane = createLaneChangeUi({ h, icon, ICONS, getScenario: scenario, getSelected: () => selected, commit, commitMerge });   // v0.11 lane changes
    ui.flare = createFlareUi({ h, icon, ICONS, getScenario: scenario, getSelected: () => selected, commit, commitMerge });   // v0.12 flares + corner
    ui.length = h("input", { type: "number", min: 40, max: 2000, step: 0.1, class: "ime-num ime-length", "data-field": "length_m", "aria-label": "Road length in metres",
      onchange: () => { const v = Number(ui.length.value); if (ui.length.value === "" || !Number.isFinite(v)) return syncCard(); commit(E.setLengthExact(scenario(), selected, v)); syncCard(); const a2 = scenario().approaches.find((x) => x.id === selected); if (a2) ui.length.value = String(+(+a2.length_m).toFixed(2)); } });   // show the clamped value even while the box has focus
    ui.bearing = h("input", { type: "number", min: 0, max: 359.99, step: 0.1, class: "ime-num ime-bearing", "data-field": "bearing_deg", "aria-label": "Bearing in degrees",
      onchange: () => setBearingTo(ui.bearing.value) });
    ui.speed = h("input", { type: "number", min: 10, max: 120, step: 5, class: "ime-num ime-speed", "data-field": "speed_kmh", "aria-label": "Speed limit in km/h",
      onchange: () => { const v = Number(ui.speed.value); if (ui.speed.value === "" || !Number.isFinite(v)) return syncCard(); commit(E.setSpeed(scenario(), selected, v)); syncCard(); } });
    ui.note = h("div", { class: "ime-note", hidden: true });
    // v0.17.2: ONE level control: "Level at this junction" = grade_sep (the through traffic goes over / under the junction; the road itself stays level).
    // The ramp rows (Starts at / Ends at, below) are a collapsed disclosure: they change the road's own level along its length.
    ui.flyRow = seg("grade", "Level at this junction", [["none", "At grade"], ["flyover", "Flyover"], ["underpass", "Underpass"]], (v) => pickGradeSep(v));
    ui.flyRow.classList.add("ime-grade");
    ui.gradeYes = h("button", { type: "button", class: "ime-seg", "data-action": "grade-partner-yes", text: "Yes", onclick: () => applyGradePartner(true) });
    ui.gradeNo = h("button", { type: "button", class: "ime-seg", "data-action": "grade-partner-no", text: "No", onclick: () => applyGradePartner(false) });
    ui.gradeAsk = h("div", { class: "ime-row col ime-grade-ask", role: "group", "aria-label": "Put the opposite road at the same level too", hidden: true },
      ui.gradeAskText = h("span", { class: "ime-lbl" }), h("div", { class: "ime-segs" }, ui.gradeYes, ui.gradeNo));
    // v0.17: road levels. "Starts at" = the level at the junction end, "Ends at" = the level at the far end; different = a ramp
    const lvOpts = LEVELS.map((l) => [l, LEVEL_LABEL[l]]);
    ui.lvFromRow = seg("lvFrom", "Starts at (junction end)", lvOpts, (v) => { const l = armLevels(arm()); commit(setArmLevels(scenario(), selected, v, l.to)); });
    ui.lvToRow = seg("lvTo", "Ends at (far end)", lvOpts, (v) => { const l = armLevels(arm()); commit(setArmLevels(scenario(), selected, l.from, v)); });
    for (const r of [ui.lvFromRow, ui.lvToRow]) r.classList.add("ime-level");
    ui.lvNote = h("div", { class: "ime-note ime-level-note", hidden: true });
    ui.ramp = h("details", { class: "ime-ramp" }, h("summary", { text: "Make this a ramp…" }), ui.lvFromRow, ui.lvToRow, ui.lvNote);
    ui.svcBtns = [["left", "Left"], ["right", "Right"], ["both", "Both"]].map(([v, t]) => h("button", { type: "button", class: "ime-seg", "data-val": v, title: `Add a service road on the ${v === "both" ? "left and right" : v}`,
      onclick: () => commit(E.addServiceRoad(scenario(), selected, v), scenario().approaches.length >= E.MAX_ROADS ? `A junction can have up to ${E.MAX_ROADS} roads.` : "There is already a service road on that side.") , text: t }));
    ui.svcRow = h("div", { class: "ime-row col ime-svc" }, h("span", { class: "ime-lbl", text: "Add service road ▾" }), h("div", { class: "ime-segs", role: "group", "aria-label": "Add service road" }, ui.svcBtns));
    ui.svcNote = h("div", { class: "ime-note", hidden: true });
    ui.follow = h("input", { type: "checkbox", role: "switch", "aria-label": "Service roads follow this road", checked: followServices, onchange: () => { followServices = ui.follow.checked; } });
    ui.followRow = h("label", { class: "ime-row ime-switch" }, h("span", { class: "ime-lbl", text: "Service roads follow this road" }), ui.follow);
    ui.joinRow = h("div", { class: "ime-row" }, h("span", { class: "ime-lbl", text: "Joining point" }), ui.joinText = h("span", { class: "ime-join-text" }),
      ui.joinReset = h("button", { type: "button", class: "ime-seg", title: "Put the joining point back on the junction centre", text: "Reset", onclick: () => commit(E.setAttachOffset(scenario(), selected, [0, 0])) }));
    ui.confirm = h("div", { class: "ime-confirm", role: "alertdialog", hidden: true },
      h("div", { class: "ime-confirm-text" }),
      h("div", { class: "ime-segs" },
        h("button", { type: "button", class: "ime-seg ime-danger", text: "Delete all", onclick: () => doDelete(true) }),
        h("button", { type: "button", class: "ime-seg", text: "Keep service roads", onclick: () => doDelete(false) }),
        h("button", { type: "button", class: "ime-seg", text: "Cancel", onclick: () => { confirmDelete = false; syncCard(); } })));
    cardEl.replaceChildren(
      h("div", { class: "ime-card-head" }, ui.chip, ui.name, h("button", { type: "button", class: "ime-x", "aria-label": "Close road card", onclick: () => select(null) }, icon(ICONS.close, 18))),
      ui.sub,
      ui.bearingRow = h("div", { class: "ime-row ime-bearing-row" }, h("span", { class: "ime-lbl", text: "Bearing" }),
        h("div", { class: "ime-fstepper" },
          ui.bearingMinus = h("button", { type: "button", class: "ime-step ime-bearing-minus", "aria-label": "Turn anticlockwise 0.5° (Shift-click 0.1°)", title: "Turn anticlockwise 0.5° (Shift-click: 0.1°)", onclick: (e) => nudgeBearingBy(-(e.shiftKey ? 0.1 : 0.5)) }, "◀"),
          ui.bearing, h("span", { class: "ime-unit", text: "°" }),
          ui.bearingPlus = h("button", { type: "button", class: "ime-step ime-bearing-plus", "aria-label": "Turn clockwise 0.5° (Shift-click 0.1°)", title: "Turn clockwise 0.5° (Shift-click: 0.1°)", onclick: (e) => nudgeBearingBy(e.shiftKey ? 0.1 : 0.5) }, "▶"))),
      ui.lenRow = h("div", { class: "ime-row ime-length-row" }, h("span", { class: "ime-lbl", text: "Length" }),
        h("div", { class: "ime-fstepper" },
          h("button", { type: "button", class: "ime-step", "aria-label": "Shorter", title: "10 m shorter", onclick: () => { commit(E.setLengthExact(scenario(), selected, arm().length_m - 10)); } }, icon(["M6 12h12"], 18)),
          ui.length, h("span", { class: "ime-unit", text: "m" }),
          h("button", { type: "button", class: "ime-step", "aria-label": "Longer", title: "10 m longer", onclick: () => { commit(E.setLengthExact(scenario(), selected, arm().length_m + 10)); } }, icon(ICONS.add, 18)))),
      h("div", { class: "ime-row ime-speed-row" }, h("span", { class: "ime-lbl", text: "Speed limit" }),
        h("div", { class: "ime-fstepper" },
          h("button", { type: "button", class: "ime-step ime-speed-minus", "aria-label": "Speed limit: lower", onclick: () => stepSpeed(-1) }, icon(["M6 12h12"], 18)),
          ui.speed, h("span", { class: "ime-unit", text: "km/h" }),
          h("button", { type: "button", class: "ime-step ime-speed-plus", "aria-label": "Speed limit: higher", onclick: () => stepSpeed(1) }, icon(ICONS.add, 18)))),
      h("div", { class: "ime-pair" },
        stepper("in", "Lanes in", () => lanes("entry", -1), () => lanes("entry", 1)),
        stepper("out", "Lanes out", () => lanes("exit", -1), () => lanes("exit", 1))),
      medianRow,
      tagged(seg("way", "Traffic", [["both", "Two-way"], ["entry", "Entry only"], ["exit", "Exit only"]], (v) => commit(E.setOneWay(scenario(), selected, v), "Another road must still allow entry.")), "ime-way-row"),
      h("label", { class: "ime-row ime-switch ime-free-left-row", title: "The left turn may go without waiting for the signal, giving way to conflicting traffic, through the normal junction corner (no slip road)" },
        h("span", { class: "ime-lbl", text: "Free left (turn without waiting for the signal)" }), ui.freeLeft),
      ui.kerbRow = h("label", { class: "ime-row ime-switch ime-kerb-row", title: "The kerbside entry lane carries only left turns; through and right traffic use the other lanes" },
        h("span", { class: "ime-lbl", text: "Kerbside lane: left turns only" }), ui.kerbLeft),
      ui.zebraRow = h("label", { class: "ime-row ime-switch ime-zebra-row", title: "Draw the zebra crossing at this road's mouth (drawing only: pedestrians are not modelled yet)" },
        h("span", { class: "ime-lbl", text: "Zebra crossing" }), ui.zebra),
      ui.busCard,
      ui.flare.el,
      ui.lane.el,
      ui.flyRow, ui.gradeAsk, ui.ramp,
      ui.svcRow, ui.svcNote, ui.followRow, ui.joinRow,
      ui.curveRow = h("div", { class: "ime-row col ime-curve" },
        h("span", { class: "ime-lbl", text: "Shape" }),
        h("div", { class: "ime-curve-hint", text: "Tap a + on the road to add a bend point, drag points to curve it. Double-click or long-press a point to remove it." }),
        ui.straighten = h("button", { type: "button", class: "ime-straighten", onclick: () => {
          const g = geom && geom.arms.find((q) => q.id === selected);
          commit(E.straighten(scenario(), selected, { stopDist: g ? g.stopDist : 12, followServices }));
        } }, icon(["M4 12h16"], 18), h("span", { text: "Straighten road" })),
        ui.fit = h("button", { type: "button", class: "ime-straighten ime-fit", "data-action": "fit-road", title: "Snap this road onto the real street from the map (OpenStreetMap): sets its bearing, shape and length",
          onclick: () => fitSelected() }, icon(["M4 18c5-1 5-12 10-12", "M14 6h6", "M17 3l3 3-3 3"], 18), h("span", { text: "Fit to map road" }))),
      ui.note,
      ui.confirm,
      h("button", { type: "button", class: "ime-delete", onclick: requestDelete }, icon(ICONS.trash, 18), h("span", { text: "Delete road" })));
    cardEl.hidden = false;
    layoutCard();
    syncCard();
  }
  /** The "Bus lane" section of the road card (v0.10): checkbox, whole / part of the road, the two distances and how strictly other traffic obeys it. */
  function buildBusSection() {
    const numField = (field, label, which) => h("input", { type: "number", min: 0, max: 2000, step: 1, class: "ime-num bus-num", "data-field": field, "aria-label": label,
      onchange: () => { const raw = ui[which].value, v = Number(raw); if (raw === "" || !Number.isFinite(v)) return syncCard(); commit(E.setBusLaneSpan(scenario(), selected, which === "busStart" ? { start_m: v } : { end_m: v })); syncCard(); } });
    ui.busOn = h("input", { type: "checkbox", role: "switch", "data-field": "bus_lane", "aria-label": "Bus lane",
      onchange: () => { const a = arm(); if (!commit(E.setBusLane(scenario(), selected, ui.busOn.checked), a ? E.busLaneBlock(scenario(), a) : null)) syncCard(); } });
    ui.busLen = [["whole", "Whole road"], ["part", "Part of the road"]].map(([val, text]) => h("button", { type: "button", class: "ime-seg", "data-val": val, "data-field": "bus_len", "aria-pressed": "false", text,
      onclick: () => commit(E.setBusLaneSpan(scenario(), selected, val === "whole" ? { whole: true } : { part: true })) }));
    ui.busStart = numField("bus_start_m", "Bus lane starts this far from the junction, in metres", "busStart");
    ui.busEnd = numField("bus_end_m", "Bus lane ends this far before the junction, in metres", "busEnd");
    ui.busHint = h("div", { class: "bus-hint" });
    ui.busComplyVal = h("output", { class: "bus-comply-val" });
    ui.busComply = h("input", { type: "range", min: 0, max: 100, step: 5, class: "bus-range", "data-field": "bus_compliance", "aria-label": "Obeyed by other traffic, percent",
      oninput: () => { commitMerge(E.setBusCompliance(scenario(), selected, Number(ui.busComply.value) / 100), `buscomp:${selected}`); ui.busComplyVal.textContent = `${ui.busComply.value}%`; syncBusHint(); } });
    ui.busComplyHint = h("div", { class: "bus-hint" });
    ui.busReason = h("div", { class: "bus-reason", hidden: true });
    ui.busBody = h("div", { class: "bus-body" },
      h("div", { class: "bus-len", role: "group", "aria-label": "Bus lane length" }, ui.busLen),
      h("div", { class: "bus-fields" },
        h("label", { class: "bus-field" }, h("span", { text: "Starts from the junction" }), h("span", { class: "bus-input" }, ui.busStart, h("em", { text: "m" }))),
        h("label", { class: "bus-field" }, h("span", { text: "Ends before the junction" }), h("span", { class: "bus-input" }, ui.busEnd, h("em", { text: "m" })))),
      ui.busHint,
      h("div", { class: "bus-comply" },
        h("div", { class: "bus-comply-head" }, h("span", { text: "Obeyed by other traffic" }), ui.busComplyVal),
        ui.busComply,
        h("div", { class: "bus-scale" }, h("span", { text: "Ignored" }), h("span", { text: "Strictly obeyed" })),
        ui.busComplyHint));
    ui.busCard = h("div", { class: "bus-card", "data-section": "bus-lane" },
      h("label", { class: "bus-head" }, h("span", { class: "bus-swatch", "aria-hidden": "true" }), h("span", { class: "bus-title", text: "Bus lane" }), ui.busOn),
      h("div", { class: "bus-sub", text: "Kerbside lane · buses only · same signals as everyone" }),
      ui.busReason, ui.busBody);
  }
  function syncBusHint() {
    const a = arm(); const bl = a && a.bus_lane;
    if (!bl) return;
    ui.busHint.textContent = `Or drag the blue handles on the map. The last ${bl.end_m} m stay open so left-turning traffic can move across.`;
    const c = bl.compliance, tenths = Math.round((1 - c) * 10);
    ui.busComplyHint.textContent = c >= 0.995 ? "Other vehicles keep out, except in the last stretch where they turn left."
      : c <= 0.005 ? "Ignored: every other vehicle may drive in it, so buses queue with everyone."
      : `About ${tenths} in 10 other vehicles drive in it anyway; buses behind them slow down.`;
  }
  function syncBusSection(a) {
    const bl = a.bus_lane, why = E.busLaneBlock(scenario(), a);
    ui.busCard.classList.toggle("on", !!bl);
    ui.busOn.checked = !!bl; ui.busOn.disabled = !!why && !bl;
    ui.busReason.hidden = !why; ui.busReason.textContent = why ? (bl ? `Not used here: ${why.charAt(0).toLowerCase()}${why.slice(1)}` : why) : "";
    ui.busBody.hidden = !bl;
    if (!bl) return;
    const whole = bl.start_m == null;
    for (const b of ui.busLen) b.setAttribute("aria-pressed", String(b.dataset.val === (whole ? "whole" : "part")));
    ui.busStart.disabled = whole;
    ui.busStart.max = String(Math.min(2000, Math.round(a.length_m)));
    ui.busEnd.max = String(Math.max(0, Math.min(200, Math.round(a.length_m) - 10)));
    if (document.activeElement !== ui.busStart) ui.busStart.value = String(whole ? Math.min(2000, Math.round(a.length_m)) : bl.start_m);
    if (document.activeElement !== ui.busEnd) ui.busEnd.value = String(bl.end_m);
    ui.busComply.value = String(Math.round(bl.compliance * 100));
    ui.busComplyVal.textContent = `${Math.round(bl.compliance * 100)}%`;
    syncBusHint();
  }

  /** Typed bearing (0.01 deg resolution). */
  function setBearingTo(raw) {
    const a = arm(); if (!a) return;
    const v = Number(raw);
    if (raw === "" || !Number.isFinite(v)) return syncCard();
    const next = E.setBearing(scenario(), selected, v);
    if (next === scenario() && Math.abs(angleDiff(a.bearing_deg, E.normBearingFine(v))) > 0.005) toast(`Too close to another road (keep at least ${E.MIN_ARM_GAP_DEG}° apart).`);
    commit(next);
    syncCard();
  }
  /** Turn the selected road about the junction (0.5 deg, Shift 0.1 deg). Repeated nudges are one undo step. */
  function nudgeBearingBy(delta, id = selected) {
    if (!id) return false;
    const next = E.nudgeBearing(scenario(), id, delta);
    const ok = commitMerge(next, `rot:${id}`, `Too close to another road (keep at least ${E.MIN_ARM_GAP_DEG}° apart).`);
    if (ok) { bpKey = ""; handleKey = ""; render(); }
    return ok;
  }
  function stepSpeed(dir) {
    const a = arm(); if (!a) return;
    const v = a.speed_kmh ?? E.DEFAULT_SPEED_KMH;
    commit(E.setSpeed(scenario(), selected, dir > 0 ? Math.floor(v / 5) * 5 + 5 : Math.ceil(v / 5) * 5 - 5));
  }

  /* ---------- Fit to map road ---------- */
  const nearbyCache = new Map();
  /** GeoJSON of the drivable ways around the junction (cached per position for the session). */
  function loadNearby() {
    const s = scenario();
    if (!s || s.lat == null || s.lon == null) return Promise.resolve(null);
    const key = `${(+s.lat).toFixed(5)},${(+s.lon).toFixed(5)}`;
    if (!nearbyCache.has(key)) {
      const fetcher = opts.fetchNearbyRoads || ((lat, lon, r) => fetch(`/api/nearby_roads?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&radius_m=${r}`).then((res) => { if (!res.ok) throw new Error(`map data ${res.status}`); return res.json(); }));
      const pr = Promise.resolve().then(() => fetcher(s.lat, s.lon, 250));
      nearbyCache.set(key, pr);
      pr.catch(() => nearbyCache.delete(key));
    }
    return nearbyCache.get(key);
  }
  function setFitBusy(on) {
    fitBusy = on;
    if (ui.fit) { ui.fit.disabled = on; const t = ui.fit.querySelector("span"); if (t) t.textContent = on ? "Fitting…" : "Fit to map road"; }
    if (fitAllBtn) fitAllBtn.disabled = on;
  }
  async function runFit(ids, all) {
    if (fitBusy) return null;
    const s0 = scenario();
    if (!s0 || s0.lat == null || s0.lon == null) { toast("This junction has no map position to fit to."); return null; }
    setFitBusy(true);
    let gj;
    try { gj = await loadNearby(); }
    catch { setFitBusy(false); toast("Map data is unavailable right now. Try again in a moment."); return null; }
    setFitBusy(false);
    const cur = scenario();
    const res = fitRoadsToMap(cur, gj, { ids, followServices });
    if (res.changed) {
      const fitted = res.scenario;
      commit(fitted);
      bpKey = ""; handleKey = ""; render();
      toast(fitMessage(res.results, { all }), { kind: "info", undo: () => { if (scenario() === fitted) undo(); else toast("The map has changed since; use Undo in the toolbar."); } });
    } else toast(fitMessage(res.results, { all }));
    return res;
  }
  function fitSelected() { return selected ? runFit([selected], false) : Promise.resolve(null); }
  function fitAll() { const s = scenario(); return s ? runFit(s.approaches.filter((a) => a.role !== "service").map((a) => a.id), true) : Promise.resolve(null); }

  /** Delete the selected road; a main road with service roads asks first whether they go too. */
  function requestDelete() {
    if (!selected) return;
    const n = E.serviceRoadsOf(scenario(), selected).length;
    if (n && !arm()?.role?.startsWith("service")) { confirmDelete = true; syncCard(); return; }
    doDelete(false);
  }
  function doDelete(withServices) {
    const id = selected; confirmDelete = false;
    if (id && opts.onDeleteRoad && opts.onDeleteRoad(id)) { select(null); return; }   // a road without a junction (2-arm pseudo-junction): the whole road goes
    if (id && commit(E.deleteArm(scenario(), id, { services: withServices }), "A junction needs at least 2 roads.")) select(null); else syncCard();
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
    ui.sub.textContent = drawn ? `${compassLabel(a.bearing_deg)} · ${Math.round(a.length_m)} m from the junction · the shape comes from the drawn road` : `${compassLabel(a.bearing_deg)} · ` + (curved ? `${a.length_m} m long · ${a.shape.length} bend point${a.shape.length === 1 ? "" : "s"} · drag the blue handle to move the end` : "drag the blue handle to turn or resize; arrow keys turn it 0.5°");
    ui.straighten.hidden = !curved; ui.lenRow.hidden = curved;
    if (document.activeElement !== ui.bearing) ui.bearing.value = fmtBearing(a.bearing_deg);
    if (document.activeElement !== ui.speed) ui.speed.value = String(Math.round(a.speed_kmh ?? E.DEFAULT_SPEED_KMH));
    ui.fit.disabled = fitBusy;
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
    ui.kerbRow.hidden = nIn < 2; ui.kerbLeft.checked = !!a.kerb_lane_left_only;
    ui.zebra.checked = a.zebra !== false;
    syncBusSection(a);
    ui.lane.sync(a);
    ui.flare.sync(a);
    if (document.activeElement !== ui.length) ui.length.value = String(+(+a.length_m).toFixed(2));
    const vols = scenario().movements.filter((mv) => mv.from_approach === a.id);
    const est = vols.length && vols.every((mv) => mv.volume_source === "estimated");
    ui.note.hidden = !est; ui.note.textContent = est ? "Volumes on this road are estimates (450 veh/h per lane). Enter counts in the table for real numbers." : "";
    const isSvc = a.role === "service";
    const svcs = E.serviceRoadsOf(scenario(), a.id);
    const gsep = E.getGradeSep(a);
    for (const b of ui.grade) { b.setAttribute("aria-pressed", String(b.dataset.val === gsep)); b.disabled = b.dataset.val !== "none" && nIn === 0; }
    ui.flyRow.hidden = isSvc;
    syncGradeAsk();
    ui.svcRow.hidden = isSvc;
    { const lv = armLevels(a);   // v0.17 levels (Draw roads owns its levels)
      ui.ramp.hidden = isSvc || drawn;
      if (lv.from !== "ground" || lv.to !== "ground") ui.ramp.open = true;   // a road that already has a level / ramp shows its rows
      for (const b of ui.lvFrom) b.setAttribute("aria-pressed", String(b.dataset.val === lv.from));
      for (const b of ui.lvTo) b.setAttribute("aria-pressed", String(b.dataset.val === lv.to));
      ui.lvNote.hidden = isSvc || drawn || lv.from === lv.to;
      ui.lvNote.textContent = lv.from === lv.to ? "" : `A ramp: it climbs or drops from ${LEVEL_LABEL[lv.from].toLowerCase()} to ${LEVEL_LABEL[lv.to].toLowerCase()}. Roads at different levels never make a junction.`; }
    const full = scenario().approaches.length >= E.MAX_ROADS;
    for (const b of ui.svcBtns) b.disabled = full;
    ui.followRow.hidden = isSvc || !svcs.length; ui.follow.checked = followServices;
    ui.svcNote.hidden = !(isSvc || svcs.length);
    ui.svcNote.textContent = isSvc ? `Service road beside ${a.service_of}. It carries the turns that the flyover or underpass road cannot make at grade.`
      : `${svcs.length} service road${svcs.length === 1 ? "" : "s"}: ${svcs.map((x) => x.id).join(", ")}.${E.getGradeSep(a) !== "none" ? " Left and right turns use them." : ""}`;
    const off = a.attach_offset_m || [0, 0];
    ui.joinRow.hidden = !(off[0] || off[1]);
    ui.joinText.textContent = `${off[0].toFixed(1)} E, ${off[1].toFixed(1)} N m`;
    ui.confirm.hidden = !confirmDelete;
    if (confirmDelete) ui.confirm.querySelector(".ime-confirm-text").textContent = `${a.id} has ${svcs.length} service road${svcs.length === 1 ? "" : "s"} (${svcs.map((x) => x.id).join(", ")}). Delete them too?`;
    const dis = scenario().approaches.length <= 2;
    cardEl.querySelector(".ime-delete").disabled = dis;
    cardEl.querySelector(".ime-delete").title = dis ? "A junction needs at least 2 roads" : "Delete this road and its movements";
  }
  function layoutCard() {
    if (!opts.cardParent) cardEl.classList.toggle("ime-sheet", container.clientWidth < 640 || window.innerWidth < 640);
    else cardEl.classList.add("ime-embedded");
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
    if (!(container.matches(":hover") || container.contains(document.activeElement) || cardEl.matches(":hover") || cardEl.contains(document.activeElement))) return;   // the road card lives in a dock outside the map
    if (build && build.onKey(e)) { e.preventDefault(); return; }
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); }
    else if (mod && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
    else if ((e.key === "Delete" || e.key === "Backspace") && selected && !drawn) { e.preventDefault(); requestDelete(); }
    else if (e.key.startsWith("Arrow") && !drawn && nudge(e)) e.preventDefault();
    else if (e.key === "Escape") { if (tool !== "select") setTool("select"); else select(null); }
  }
  document.addEventListener("keydown", onKey);

  /**
   * Arrow keys. Road end or breakpoint selected (the default for a selected road): Left/Right turn the road about the junction by 0.5 deg (Shift 0.1 deg);
   * Alt+arrows move the handle by 1 m (Shift 0.2 m). A joining point (orange dot) selected: arrows move it 1 m (Shift 5 m).
   * Runs of key presses are one undo step. Returns true when something was handled.
   */
  function nudge(e) {
    const cur = scenario();
    if (tool === "rotate" && (e.key === "ArrowLeft" || e.key === "ArrowRight")) return rotateJunction((e.key === "ArrowRight" ? 1 : -1) * (e.shiftKey ? 0.1 : 0.5));
    let h0 = activeHandle && cur.approaches.some((a) => a.id === activeHandle.id) ? activeHandle : null;
    if (!h0 && selected && tool === "select") h0 = { kind: "end", id: selected };
    if (!h0 && selected && tool === "move") h0 = { kind: "join", id: selected };
    if (!h0) return false;
    const def = cur.approaches.find((a) => a.id === h0.id);
    const g0 = geom && geom.arms.find((q) => q.id === h0.id);
    const stopDist = g0 ? g0.stopDist : undefined;
    const dirX = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0, dirY = e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0;
    if (!dirX && !dirY) return false;
    if (h0.kind === "join") {
      const step = e.shiftKey ? 5 : 1, o = def.attach_offset_m || [0, 0];
      commitMerge(E.setAttachOffset(cur, h0.id, [o[0] + dirX * step, o[1] + dirY * step]), `join:${h0.id}`);
    } else if (e.altKey) {
      const step = e.shiftKey ? 0.2 : 1;
      const rejected = `Cannot move the end there (keep roads at least ${E.MIN_ARM_GAP_DEG}° apart).`;
      commitMerge(E.moveRoadPoint(cur, h0.id, h0.kind === "bp" ? h0.idx : null, dirX * step, dirY * step, { snap: 0, stopDist, followServices }), `pt:${h0.id}:${h0.kind}:${h0.idx ?? ""}`, rejected);
    } else if (dirX) {
      selected = selected || h0.id;
      nudgeBearingBy(dirX * (e.shiftKey ? 0.1 : 0.5), h0.id);
      return true;
    } else return false;
    bpKey = ""; handleKey = ""; render();
    return true;
  }

  build = createBuildTool({
    L, map, container, cardParent: opts.cardParent,
    getScenario: scenario, getGeometry: () => geom, getOrigin: origin,
    commit: (next, msg) => commit(next, msg), toast, getTool: () => tool, requestTool: (t) => setTool(t),
    deselectRoad: () => select(null), onObjectSelect: (id) => { if (opts.onObjectSelect) opts.onObjectSelect(id); updateHint(); },
  });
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
    setVisible(v) { visible = !!v; toolbarEl.style.display = v && !drawn ? "" : "none"; if (!v) { hideCard(); if (tool === "build") setTool("select"); if (build) build.clearSelection(); } render(); if (v && selected) buildCard(); updateHint(); },
    toolbarEl, cardEl, setExtraActive,
    /** Snap angles: 0 (Off, default), 1 or 5 degrees. */
    setSnap, getSnap: () => snapMode,
    /** Fit the selected road / every road to the map (async; resolves { scenario, results, changed } or null). */
    fitSelected, fitAll, fitRoundabout,
    get build() { return build; },
    destroy() {
      if (build) build.destroy();
      document.removeEventListener("keydown", onKey);
      map.off("zoom zoomend", updateHandleScale); container.style.removeProperty("--ime-k");
      map.off("click", onMapClick); map.off("mousemove", onMapMove); map.off("move zoom resize", placeMenu); menuEl.remove();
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
