// v0.14 draw roads: the editor. Keeps a RoadDrawing (roadnet/), draws it on the app's Leaflet map, and after every edit
// recompiles it and hands the Network to the host (opts.onNetwork), which feeds the existing simulation/results pipeline.
import * as RN from "../roadnet/index.js";
import { emptyDrawing, addRoad, updateRoad, removeRoad, moveVertex, snapPoint, compileDrawing, setOrigin, splitRoadsAtNodes, splitRoadAt, moveNode, junctionBranches, deleteJunction, spaceRamps } from "../roadnet/index.js";
import { toLatLon, toXY } from "../geo.js";
import { h, buildChrome, renderPanel, buildStart } from "./ui.js";
import { shouldShowGroundFills, previousJunctions } from "./load.js";
import { ARM_OVERRIDE_FIELDS } from "../roadnet/compile.js";
import { getGradeSep } from "../scenario-edit.js";

const LEVEL_COL = { ground: "#5b6b73", flyover: "#dfe7ea", underpass: "#27343b" };
const PANE = { underpass: "rn-under", ground: "rn-ground", flyover: "rn-fly" };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const plen = (pts) => pts.reduce((s, p, i) => (i ? s + dist(pts[i - 1], p) : 0), 0);
const LEVEL_KEYS = ["ground", "flyover", "underpass"];
// helpers from the roadnet core, with guarded fallbacks while they are not exported
const smooth = (pts) => { if (typeof RN.smoothPolyline === "function") { try { const s = RN.smoothPolyline(pts); if (Array.isArray(s) && s.length >= 2) return s; } catch { /* fall through */ } } return pts; };
const reversed = (d, id) => {
  if (typeof RN.reverseRoad === "function") return RN.reverseRoad(d, id);
  const r = d.roads.find((x) => x.id === id);
  return r ? updateRoad(d, id, { points: r.points.slice().reverse(), lanes_fwd: r.lanes_back, lanes_back: r.lanes_fwd, level: r.level_to || r.level, level_to: r.level_to ? r.level : null }) : d;
};
const tidyLevels = (d) => { if (typeof RN.normaliseRoadLevels === "function") { const n = RN.normaliseRoadLevels(d); if (n && Array.isArray(n.roads)) return n; } return d; };
/** Points `step` metres apart along a polyline, each with the unit direction of travel there. */
export function samplesAlong(pts, step, first = step / 2) {
  const out = []; let next = first, acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], s = dist(a, b);
    if (!s) continue;
    const ux = (b[0] - a[0]) / s, uy = (b[1] - a[1]) / s;
    while (next <= acc + s) { const t = next - acc; out.push({ p: [a[0] + ux * t, a[1] + uy * t], u: [ux, uy] }); next += step; }
    acc += s;
  }
  return out;
}
const lerpCol = (a, b, t) => { const p = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)); const x = p(a), y = p(b); return `rgb(${x.map((v, i) => Math.round(v + (y[i] - v) * t)).join(",")})`; };

export function createRoadEditor(opts) {
  const { L, toast } = opts;
  const mapWrap = opts.mapWrap;
  let map = null, open = false, d = null, undo = [], redo = [], result = null, selRoad = null, selJ = null, tool = "draw", draft = null;
  let rampSig = "", splitting = false, timer = 0, cursor = null, firstCompile = true, fillsShown = true;
  const defaults = { level: "ground", level_to: "ground", lanes_fwd: 3, lanes_back: 3, oneway: false, reversed: false, speed_kmh: 50, snap: true };
  const layers = {};
  let chrome = null, panel = null, startEl = null, tip = null, panelToggle = null;
  // v0.16: the template road panel for the selected junction (map-editor.js with opts.drawn); its edits become drawing.junctions[key].arms[roadId]
  let jEd = null, pend = null, jArm = null, ctlSnaps = {};

  const levels = () => ((selRoad && road(selRoad)) || defaults);
  const road = (id) => (d ? d.roads.find((r) => r.id === id) : null);
  const label = (r) => r.name || `Road ${r.id.replace(/^R/, "")}`;
  const mpp = () => 156543.03 * Math.cos((d.origin.lat * Math.PI) / 180) / 2 ** map.getZoom();
  const ll = (p) => { const o = toLatLon(d.origin, p[0], p[1]); return [o.lat, o.lon]; };
  const xy = (latlng) => toXY(d.origin, latlng.lat, latlng.lng);

  /* ---------- history + compile ---------- */
  function commit(nd, { keepSel = true } = {}) {
    undo.push(d); if (undo.length > 100) undo.shift();
    redo = []; d = nd;
    if (!keepSel) selRoad = null;
    changed();
  }
  /** An edit that adds or moves roads: roads are cut into pieces at the junction nodes they now pass through. */
  const commitGeom = (nd, o) => commit(spaceRamps(splitRoadsAtNodes(nd)), o);   // v0.16: and ramps that merge within 60 m of a junction slide upstream
  function changed({ emit = true } = {}) {
    redrawRoads(); syncBar();
    clearTimeout(timer);
    timer = setTimeout(() => recompile(emit), 200);
    opts.onDrawing && opts.onDrawing(d);
  }
  function recompile(emit = true) {
    if (!open) return;
    let res;
    try { res = compileDrawing(d, { previous: result }); } catch (e) { console.warn("compile failed", e); toast("Could not read this drawing: " + e.message, { kind: "error", key: "rn" }); return; }
    const before = new Set(((result && result.junctions) || []).filter((j) => j.kind === "junction").map((j) => j.key));
    result = res; pend = null; ctlSnaps = ctlSnapsOf(res);
    const fresh = res.junctions.filter((j) => j.kind === "junction" && !before.has(j.key));
    if (!firstCompile && emit) for (const j of fresh) toast(`Found a new junction ${j.id}. Choose how it’s controlled.`, { kind: "info", key: "rn-new", actions: [{ label: "Choose", onClick: () => { chooseJ(j.key); showPanel(true); } }] });
    firstCompile = false;
    for (const w of res.warnings || []) if (typeof w === "string" && /error|invalid/i.test(w)) console.warn(w);
    drawMarkers(); drawPanel(); syncJunctionEditor();
    if (JSON.stringify(res.ramps || []) !== rampSig) { rampSig = JSON.stringify(res.ramps || []); redrawRoads(); }
    if (emit && opts.onNetwork) opts.onNetwork(res.network || null, res);
    opts.onDrawing && opts.onDrawing(d);
  }
  const doUndo = () => { if (!undo.length) return; redo.push(d); d = undo.pop(); pend = null; selRoad = selRoad && road(selRoad) ? selRoad : null; changed(); };
  const doRedo = () => { if (!redo.length) return; undo.push(d); d = redo.pop(); pend = null; selRoad = selRoad && road(selRoad) ? selRoad : null; changed(); };

  /* ---------- map layers ---------- */
  function ensureLayers() {
    for (const [lv, name] of Object.entries(PANE)) {
      if (!map.getPane(name)) map.createPane(name).style.zIndex = lv === "underpass" ? 405 : lv === "ground" ? 410 : 430;
      if (!layers[name]) layers[name] = L.layerGroup().addTo(map);
    }
    layers.draft = layers.draft || L.layerGroup().addTo(map);
    layers.mark = layers.mark || L.layerGroup().addTo(map);
    layers.handles = layers.handles || L.layerGroup().addTo(map);
  }
  const widthPx = (r) => clamp(((r.lanes_fwd + r.lanes_back) * (r.lane_width_m || 3.5) + (r.median_m || 0)) / mpp(), 5, 90);
  /** The drawn centreline of road `r`: a ramp's ends that join a host road are moved to the host's left kerb edge, with the last ~40 m running alongside (from the compile). */
  function displayPts(r, sm) {
    const rs = ((result && result.ramps) || []).filter((q) => q.road === r.id);
    let out = sm;
    for (const q of rs) {
      const pts = q.end === "start" ? out : [...out].reverse();
      let acc = 0, k = 0;
      for (; k < pts.length - 1 && acc < q.upto; k++) acc += dist(pts[k], pts[k + 1]);
      const head = q.pts;   // node outward
      const rest = pts.slice(Math.min(k, pts.length - 1));
      const joined = [...head, ...rest];
      out = q.end === "start" ? joined : joined.reverse();
    }
    return out;
  }
  function redrawRoads() {
    if (!map || !d) return;
    for (const g of Object.values(PANE)) layers[g].clearLayers();
    layers.handles.clearLayers();
    const fills = fillsShown = shouldShowGroundFills({ tool, playing: !!(opts.isPlaying && opts.isPlaying()) });
    for (const r of d.roads) {
      const w = widthPx(r), sm = displayPts(r, smooth(r.points)), pts = sm.map(ll);
      const ramp = r.level_to && r.level_to !== r.level;
      const top = (ramp || r.level === "flyover") ? "flyover" : r.level;
      const grp = layers[PANE[ramp ? (r.level === "ground" || r.level_to === "ground" ? "flyover" : r.level) : r.level]];
      const sel = r.id === selRoad;
      const pane = PANE[ramp ? top : r.level];
      const add = (o) => L.polyline(pts, { pane, lineCap: "butt", lineJoin: "round", interactive: false, ...o }).addTo(grp);
      if (!fills && !ramp && r.level !== "flyover") { /* the simulation draws this road: keep only the selection tint and the hit line */ }
      else if (!ramp && r.level === "flyover") { add({ color: "#000", opacity: 0.28, weight: w + 10 }); add({ color: "#43535b", opacity: 1, weight: w + 4 }); add({ color: LEVEL_COL.flyover, opacity: 0.6, weight: w }); }
      else if (!ramp && r.level === "underpass") { add({ color: "#cfd8dc", opacity: 0.9, weight: w + 3, dashArray: "6 5" }); add({ color: LEVEL_COL.underpass, opacity: 0.7, weight: w }); }
      else if (ramp) {
        add({ color: "#43535b", opacity: 0.9, weight: w + 4 });
        const n = 10;
        for (let i = 0; i < n; i++) {
          const a = i / n, b = (i + 1) / n, seg = sliceLine(sm, a, b).map(ll);
          L.polyline(seg, { pane, color: lerpCol(LEVEL_COL[r.level], LEVEL_COL[r.level_to], (a + b) / 2), opacity: 0.8, weight: w, lineCap: "butt", interactive: false }).addTo(grp);
        }
      } else { add({ color: "#e9eef0", opacity: 0.5, weight: w + 2 }); add({ color: LEVEL_COL.ground, opacity: 0.45, weight: w }); }
      if (fills || ramp || r.level === "flyover") add({ color: "#fff", opacity: 0.8, weight: 1.5, dashArray: r.lanes_back > 0 ? "8 8" : "2 10" });
      drawArrows(r, sm, pane, grp);
      if (sel) add({ color: "#ff9f1c", opacity: fills || ramp || r.level === "flyover" ? 0.95 : 0.4, weight: w + 6, className: "rn-selected" }).bringToBack();
      L.polyline(pts, { pane, color: "#000", opacity: 0.001, weight: Math.max(w, 18), interactive: true, bubblingMouseEvents: false })
        .on("click", (e) => { L.DomEvent.stop(e); if (splitting) { doSplit(e.latlng, r.id); return; } if (tool === "draw") addPoint(e.latlng); else if (tool === "select") selectAt(e.latlng, r.id); }).addTo(grp);
      if (sel) r.points.forEach((p, i) => {
        L.marker(ll(p), { draggable: true, pane: "markerPane", keyboard: false, icon: L.divIcon({ className: "rn-vtx", iconSize: [16, 16] }) })
          .on("dragend", (e) => { const q = xy(e.target.getLatLng()); const s = defaults.snap ? snapPoint(d, q, { tol: 12 * mpp(), level: r.level, exclude: r.id }).pt : q; commitGeom(moveVertex(d, r.id, i, s)); })
          .on("click", (e) => L.DomEvent.stopPropagation(e)).addTo(layers.handles);
      });
    }
  }
  /** Small chevrons every ~60 m along each carriageway (two-way: one row per side, left-hand traffic), on the road's own pane, never interactive. */
  function drawArrows(r, sm, pane, grp) {
    const m = mpp(), lw = r.lane_width_m || 3.5, med = r.median_m || 0;
    const rows = r.lanes_back > 0 ? [{ side: 1, dir: 1, off: med / 2 + (r.lanes_fwd * lw) / 2 }, { side: -1, dir: -1, off: med / 2 + (r.lanes_back * lw) / 2 }] : [{ side: 0, dir: 1, off: 0 }];
    const size = clamp(5 * m, 1.2, 6), step = Math.max(60, 46 * m);
    for (const row of rows) {
      for (const { p, u } of samplesAlong(sm, step)) {
        const nx = -u[1] * row.side, ny = u[0] * row.side, c = [p[0] + nx * row.off, p[1] + ny * row.off], v = [u[0] * row.dir, u[1] * row.dir];
        const tip = [c[0] + v[0] * size, c[1] + v[1] * size], wing = (sg) => [c[0] - v[0] * size * 0.2 - v[1] * sg * size * 0.8, c[1] - v[1] * size * 0.2 + v[0] * sg * size * 0.8];
        const pl = [ll(wing(1)), ll(tip), ll(wing(-1))];
        L.polyline(pl, { pane, color: "#15232b", opacity: 0.55, weight: 4.5, lineCap: "round", lineJoin: "round", interactive: false, className: "rn-arrow-halo" }).addTo(grp);
        L.polyline(pl, { pane, color: "#fff", opacity: 0.95, weight: 2, lineCap: "round", lineJoin: "round", interactive: false, className: "rn-arrow" }).addTo(grp);
      }
    }
  }
  function sliceLine(pts, a, b) {
    const L0 = plen(pts), out = [], A = a * L0, B = b * L0; let acc = 0;
    const at = (t) => { let c = 0; for (let i = 1; i < pts.length; i++) { const s = dist(pts[i - 1], pts[i]); if (c + s >= t || i === pts.length - 1) { const u = s ? clamp((t - c) / s, 0, 1) : 0; return [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * u, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * u]; } c += s; } return pts[0]; };
    out.push(at(A));
    for (let i = 1; i < pts.length - 1; i++) { acc += dist(pts[i - 1], pts[i]); if (acc > A && acc < B) out.push(pts[i]); }
    out.push(at(B)); return out;
  }
  function drawMarkers() {
    layers.mark.clearLayers();
    if (!result || !map) return;
    for (const j of result.junctions) {
      const auto = j.kind !== "junction", setup = !auto && j.needsSetup;
      const html = auto
        ? `<span class="rn-dia" aria-hidden="true"></span><span class="rn-mt">${j.kind === "merge" ? "Merge" : "Diverge"}</span>`
        : `<span class="rn-badge">${j.id}</span>${setup ? '<span class="rn-setup">Set up</span>' : ""}`;
      L.marker([j.lat, j.lon], { pane: "markerPane", keyboard: false, draggable: tool === "select", icon: L.divIcon({ className: `rn-jm ${auto ? "auto" : ""}`, html, iconSize: [0, 0] }), zIndexOffset: 500 })
        .on("click", (e) => { L.DomEvent.stopPropagation(e); chooseJ(j.key); showPanel(true); })
        .on("dragend", (e) => moveJunction(j, e.target.getLatLng())).addTo(layers.mark);
    }
    for (const b of result.boundaries || []) {
      const key = `${b.road}:${b.end}`;
      const inp = h("input", { type: "number", min: "0", step: "50", placeholder: "veh/h", "aria-label": `Inflow at the ${b.end} of ${label(road(b.road) || { id: b.road })} (veh/h)`, value: d.inflows && d.inflows[key] != null ? d.inflows[key] : "" });
      inp.addEventListener("change", () => { const v = Number(inp.value); const nd = { ...d, inflows: { ...(d.inflows || {}) } }; if (inp.value === "" || !(v >= 0)) delete nd.inflows[key]; else nd.inflows[key] = v; commit(nd); });
      const box = h("label", { className: "rn-in" }, inp);
      L.DomEvent.disableClickPropagation(box); L.DomEvent.disableScrollPropagation(box);
      L.marker([b.lat, b.lon], { pane: "markerPane", keyboard: false, icon: L.divIcon({ className: "rn-bm", iconSize: [0, 0] }) }).addTo(layers.mark);
      const m = L.marker([b.lat, b.lon], { pane: "markerPane", keyboard: false, interactive: true, icon: L.divIcon({ className: "rn-bm", html: "", iconSize: [0, 0] }) }).addTo(layers.mark);
      m.getElement().append(box);
    }
  }
  /** Select mode: a junction marker was dragged. The node moves and every road end at it moves with it, so the roads stay joined. */
  function moveJunction(j, latlng) {
    const node = findNode(j.key);
    if (!node) { drawMarkers(); return; }
    const q = xy(latlng), nd = moveNode(d, j.key, q[0] - node.x, q[1] - node.y);
    if (nd === d) { drawMarkers(); return; }
    selJ = null; commit(nd);
  }
  function findNode(key) { return RN.findNodes(d).find((x) => x.key === key) || null; }
  /** Delete a junction and the road pieces that only branch off it (a ramp, a link); roads running through it stay. Asks first. Returns true when done. */
  async function removeJunction(id) {
    if (!open || !result) return false;
    const j = result.junctions.find((x) => x.id === id);
    if (!j) return false;
    const b = junctionBranches(d, j.key);
    if (!b.remove.length) { toast(`${id} has no branch road to delete: the roads at it all run through.`, { kind: "info", key: "rn" }); return true; }
    const text = `${b.remove.length} road piece${b.remove.length === 1 ? "" : "s"} that branch${b.remove.length === 1 ? "es" : ""} off ${id} ${b.remove.length === 1 ? "is" : "are"} removed. Roads that run through it stay, and ${id} disappears.`;
    if (opts.confirm && !(await opts.confirm({ title: `Delete ${id}?`, text, ok: "Delete" }))) return true;
    const r = deleteJunction(d, j.key);
    if (selRoad && r.removed.includes(selRoad)) selRoad = null;
    selJ = null; commit(r.drawing);
    toast(`${id} deleted.`, { kind: "info", key: "rn", actions: [{ label: "Undo", onClick: doUndo }] });
    return true;
  }
  function doSplit(latlng, id) {
    splitting = false; syncBar();
    const r = splitRoadAt(d, id, xy(latlng));
    if (r.error) { toast(r.error, { kind: "error", key: "rn" }); return; }
    selRoad = r.ids[1]; commit(r.drawing);
    toast("Road split. Each piece now has its own lanes and direction.", { kind: "info", key: "rn" });
  }
  function startSplit() { if (!selRoad) return; splitting = !splitting; syncBar(); if (splitting) toast("Click the road where it should split.", { kind: "info", key: "rn" }); }
  /* ---------- v0.16: the template road panel for the selected junction ---------- */
  const ctlSnap = (c) => JSON.stringify({ t: c && c.type, p: c && c.phases, a: c && c.amber_s, r: c && c.all_red_s, u: !!(c && c.auto_timing) });
  const ctlSnapsOf = (res) => Object.fromEntries(((res && res.network && res.network.junctions) || []).map((j) => [j.id, ctlSnap(j.scenario.control)]));
  const jInfo = () => (selJ && result && result.junctions ? result.junctions.find((x) => x.key === selJ) || null : null);
  const compiledSc = () => { const j = jInfo(); const nj = j && result.network && result.network.junctions.find((x) => x.id === j.id); return nj ? nj.scenario : null; };
  const edScenario = () => pend || compiledSc();
  const norm = (f, v) => (f === "zebra" ? v !== false : v === undefined ? null : v);
  const armField = (a, f) => norm(f, f === "grade_sep" ? getGradeSep(a) : a[f]);
  /** Edits made in the template panel -> the drawing: per-road overrides (whitelisted fields that changed) and the junction's control. One undo step. */
  function onArmEdit(sc) {
    let j = jInfo();
    const base = edScenario();
    if (!j || !base || !sc || sc === base) return;
    pend = sc;
    let dd = d;
    const ids = Object.values(j.armRoads || {});
    if (new Set(ids).size !== ids.length) {   // a road that runs through the junction is one road object: cut it first so each arm has its own id
      dd = splitRoadsAtNodes(d);
      const again = compileDrawing(dd, { previous: result });
      j = (again.junctions || []).find((x) => x.key === j.key) || j;
    }
    const setup = { ...((dd.junctions || {})[j.key] || {}) }, arms = { ...(setup.arms || {}) };
    let touched = false;
    for (const a of sc.approaches || []) {
      const b = (base.approaches || []).find((x) => x.id === a.id), rid = j.armRoads && j.armRoads[a.id];
      if (!b || !rid) continue;
      const patch = {};
      for (const f of ARM_OVERRIDE_FIELDS) if (JSON.stringify(armField(a, f)) !== JSON.stringify(armField(b, f))) patch[f] = f === "zebra" ? a.zebra !== false : f === "grade_sep" ? getGradeSep(a) : (a[f] === undefined ? null : JSON.parse(JSON.stringify(a[f])));
      if (Object.keys(patch).length) { arms[rid] = { ...(arms[rid] || {}), ...patch }; touched = true; }
    }
    const c = sc.control || {}, c0 = base.control || {};
    if (ctlSnap(c) !== ctlSnap(c0)) {
      setup.control = c.type;
      if (c.type === "signal") { setup.phases = JSON.parse(JSON.stringify(c.phases || [])); setup.amber_s = c.amber_s; setup.all_red_s = c.all_red_s; setup.auto_timing = !!c.auto_timing; }
      touched = true;
    }
    if (!touched) { drawPanel(); return; }
    setup.arms = arms;
    commit({ ...dd, junctions: { ...(dd.junctions || {}), [j.key]: setup } });
  }
  function ensureJunctionEditor() {
    if (jEd || !opts.createJunctionEditor || !map) return jEd;
    try {
      jEd = opts.createJunctionEditor(map, edScenario, onArmEdit, {
        extraHistory: { canUndo: () => undo.length > 0, canRedo: () => redo.length > 0, undo: doUndo, redo: doRedo },
        onSelect: (id) => { jArm = id || null; if (id) { selRoad = null; redrawRoads(); syncBar(); } drawPanel(); },
      }) || null;
    } catch (e) { console.warn("junction road panel unavailable", e); jEd = null; }
    return jEd;
  }
  /** Show the template road panel while a real junction is selected and the Select tool is active; hide it otherwise. */
  function syncJunctionEditor() {
    const j = jInfo(), want = !!(j && j.kind === "junction" && result.network && tool === "select" && open && opts.createJunctionEditor);
    if (want) { if (!ensureJunctionEditor()) return; jEd.setVisible(true); jEd.refresh(); }
    else if (jEd) { jEd.select(null); jEd.setVisible(false); jArm = null; }
  }
  function chooseJ(key) { if (jEd && selJ !== key) jEd.select(null); selJ = key; if (tool !== "select") setTool("select"); drawPanel(); syncJunctionEditor(); }   // choosing a junction to edit switches to the Select tool
  /** The host reports a junction's control after the signal plan or control was edited elsewhere: keep it in the drawing. */
  function noteControl(jid, ctl) {
    if (!open || !result || !ctl) return;
    const j = (result.junctions || []).find((x) => x.id === jid);
    if (!j || j.kind !== "junction" || ctlSnap(ctl) === ctlSnaps[jid]) return;
    const setup = { ...((d.junctions || {})[j.key] || {}), control: ctl.type };
    if (ctl.type === "signal") { setup.phases = JSON.parse(JSON.stringify(ctl.phases || [])); setup.amber_s = ctl.amber_s; setup.all_red_s = ctl.all_red_s; setup.auto_timing = !!ctl.auto_timing; }
    ctlSnaps[jid] = ctlSnap(ctl);
    commit({ ...d, junctions: { ...(d.junctions || {}), [j.key]: setup } });
  }
  function drawPanel() {
    if (!panel) return;
    renderPanel(panel.body, result, selJ, {
      choose: (key, control) => { const nd = { ...d, junctions: { ...(d.junctions || {}), [key]: { ...((d.junctions || {})[key] || {}), control } } }; commit(nd); },
      select: (key) => { chooseJ(key); const j = result.junctions.find((x) => x.key === key); if (j) map.panTo([j.lat, j.lon], { animate: false }); },
      arm: (id) => { if (jEd) { jEd.select(null); jEd.select(id); } },
      armSel: jArm,
      traffic: (id) => opts.onTraffic && opts.onTraffic(id),
      keep: () => showPanel(false),
    });
    panelToggle.textContent = `Junctions (${result ? result.junctions.length : 0})`;
  }
  const narrow = (px) => typeof matchMedia !== "undefined" && matchMedia(`(max-width: ${px}px)`).matches;
  /** Keep the junctions panel (and its collapsed button) below Leaflet's top-right zoom / layers / satellite controls. */
  function placePanel() {
    if (!map || !panel) return;
    let top = "";
    if (!narrow(700)) {
      top = "70px";
      const tr = map.getContainer().querySelector(".leaflet-top.leaflet-right"), wr = mapWrap.getBoundingClientRect();
      if (tr) { const r = tr.getBoundingClientRect(); if (r.height) top = `${Math.max(70, Math.round(r.bottom - wr.top + 8))}px`; }
    }
    panel.root.style.top = top; panelToggle.style.top = top;
  }
  function showPanel(on) { panel.root.hidden = !on; panelToggle.setAttribute("aria-expanded", on ? "true" : "false"); placePanel(); }

  /* ---------- drawing a road ---------- */
  function startDraft() { draft = { pts: [], level: defaults.level, level_to: defaults.level_to }; syncBar(); }
  function snapped(latlng) {
    let p = xy(latlng);
    if (!defaults.snap) return p;
    // the first point joins a road at the "Starts at" level, later points at "Ends at"; failing that, a road at any other level (that is how a ramp is found)
    const want = draft ? (draft.pts.length ? draft.level_to : draft.level) : "ground", tol = 12 * mpp();
    for (const lv of [want, ...LEVEL_KEYS.filter((x) => x !== want)]) { const s = snapPoint(d, p, { tol, level: lv }); if (s.snappedTo) return s.pt; }
    return p;
  }
  function addPoint(latlng) {
    if (!draft) startDraft();
    if (!d.roads.length && !draft.pts.length) { d = setOrigin(d, { lat: latlng.lat, lon: latlng.lng }); opts.onDrawing && opts.onDrawing(d); }   // v0.14.1: a new drawing is anchored at the first click
    const p = snapped(latlng), last = draft.pts[draft.pts.length - 1];
    if (last && dist(last, p) < 1.5) return;
    draft.pts.push(p); drawDraft(latlng); syncBar();
  }
  function drawDraft(mouse) {
    layers.draft.clearLayers();
    if (!draft || !draft.pts.length) { if (tip) { tip.remove(); tip = null; } return; }
    const pts = draft.pts.map(ll);
    L.polyline(pts, { color: "#ff9f1c", weight: 4, interactive: false }).addTo(layers.draft);
    draft.pts.forEach((p) => L.circleMarker(ll(p), { radius: 5, color: "#fff", weight: 2, fillColor: "#ff9f1c", fillOpacity: 1, interactive: false }).addTo(layers.draft));
    if (mouse) {
      const q = snapped(mouse);
      L.polyline([pts[pts.length - 1], ll(q)], { color: "#ff9f1c", weight: 3, dashArray: "6 6", interactive: false }).addTo(layers.draft);
      const len = plen([...draft.pts, q]);
      if (!tip) { tip = h("div", { className: "rn-tip", role: "status" }); mapWrap.append(tip); }
      const pt = map.latLngToContainerPoint(mouse);
      tip.textContent = `${Math.round(len)} m`; tip.style.left = `${pt.x + 14}px`; tip.style.top = `${pt.y + 14}px`;
    }
  }
  function finishDraft() {
    if (!draft) return;
    const pts = draft.pts;
    if (pts.length < 2) { cancelDraft(); return; }
    const n = d.roads.reduce((m, r) => Math.max(m, Number(String(r.id).replace(/\D/g, "")) || 0), 0) + 1;
    // a road whose ends rest on different levels is a ramp; otherwise the bar's Starts at / Ends at decide (equal = plain road)
    const e = typeof RN.endLevels === "function" ? RN.endLevels(d, pts, { tol: 12 * mpp() }) : null;
    let level = draft.level, to = draft.level_to;
    if (e && e.start && e.end && e.start !== e.end) { level = e.start; to = e.end; }
    const isRamp = !!to && to !== level;
    // a new ramp is one-way with one lane (an on/off slip) unless the bar already says one-way; edit it afterwards like any road
    const lanes_back = isRamp || defaults.oneway ? 0 : defaults.lanes_back, lanes_fwd = isRamp && !defaults.oneway ? 1 : defaults.lanes_fwd;
    const r = { id: `R${n}`, name: "", points: pts, level, level_to: isRamp ? to : null,
      lanes_fwd, lanes_back, speed_kmh: defaults.speed_kmh, median_m: 0, lane_width_m: 3.5 };
    const flip = defaults.reversed; defaults.reversed = false;
    draft = null; layers.draft.clearLayers(); if (tip) { tip.remove(); tip = null; }
    selRoad = null;   // the bar goes back to the settings of the next new road
    let nd = tidyLevels(addRoad(d, r));
    if (flip) nd = reversed(nd, r.id);
    commitGeom(nd);
    if (opts.afterDraw) opts.afterDraw(r);
  }
  function cancelDraft() { draft = null; layers.draft.clearLayers(); if (tip) { tip.remove(); tip = null; } syncBar(); }
  const segDist = (p, a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy, t = l2 ? clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2, 0, 1) : 0; return Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dy * t); };
  /** Roads stacked under a click (a flyover above a ground road, a ramp over its carriageway): clicking the same spot again selects the next one down. */
  function selectAt(latlng, hitId) {
    const p = xy(latlng), rank = { flyover: 0, ground: 1, underpass: 2 };
    const under = d.roads.filter((r) => { const sm = smooth(r.points), tol = Math.max(widthPx(r) / 2, 9) * mpp(); return sm.some((q, i) => i && segDist(p, sm[i - 1], q) <= tol); })
      .sort((a, b) => (rank[a.level_to || a.level] - rank[b.level_to || b.level]) || a.id.localeCompare(b.id));
    const ids = under.map((r) => r.id); if (!ids.includes(hitId)) ids.unshift(hitId);
    const i = ids.indexOf(selRoad);
    selectRoad(i >= 0 ? ids[(i + 1) % ids.length] : ids[0]);
  }
  function selectRoad(id) { splitting = false; selRoad = id; if (id && jEd && jEd.getSelected()) jEd.select(null); redrawRoads(); syncBar(); }
  function deleteSel() { if (!selRoad) return; const id = selRoad; selRoad = null; commit(removeRoad(d, id)); }

  /* ---------- tools / bar ---------- */
  function setTool(t) {
    cancelDraft(); splitting = false; tool = t; if (t === "draw") selRoad = null; if (map && d) { redrawRoads(); drawMarkers(); syncJunctionEditor(); }
    if (map) { const c = map.getContainer(); c.classList.toggle("rn-drawing", t === "draw"); if (t === "draw") map.doubleClickZoom.disable(); else map.doubleClickZoom.enable(); }
    syncBar();
  }
  const isOne = (r) => r.lanes_back === 0;
  function patch(name, v) {
    if (name === "snap") { defaults.snap = v; return; }
    const r = selRoad && road(selRoad);
    if (draft && (name === "level" || name === "level_to")) { draft[name] = v; defaults[name] = v; syncBar(); return; }
    if (name === "reverse") {
      if (r) { commit(reversed(d, r.id)); return; }
      defaults.reversed = !defaults.reversed; syncBar(); return;
    }
    if (r) {
      let p = {};
      const to = r.level_to || r.level;
      if (name === "lanes_fwd") p = { lanes_fwd: clamp(r.lanes_fwd + v, 1, 6) };
      else if (name === "lanes_back") p = { lanes_back: clamp(r.lanes_back + v, 1, 6) };
      else if (name === "oneway") p = v ? { lanes_back: 0 } : { lanes_back: Math.max(1, r.lanes_fwd) };
      else if (name === "level") p = { level: v, level_to: to === v ? null : to };
      else if (name === "level_to") p = { level_to: v === r.level ? null : v };
      else p = { [name]: v };
      let nd = updateRoad(d, r.id, p);
      if (name === "level" || name === "level_to") nd = tidyLevels(nd);
      if (name === "level" || name === "level_to") commitGeom(nd); else commit(nd);
      return;
    }
    if (name === "lanes_fwd") defaults.lanes_fwd = clamp(defaults.lanes_fwd + v, 1, 6);
    else if (name === "lanes_back") defaults.lanes_back = clamp(defaults.lanes_back + v, 1, 6);
    else if (name === "oneway") defaults.oneway = v;
    else defaults[name] = v;
    syncBar();
  }
  function syncBar() {
    if (!chrome) return;
    const P = chrome.parts, r = selRoad && road(selRoad);
    const dl = draft || defaults;
    const src = r ? { level: r.level, level_to: r.level_to || r.level, lanes_fwd: r.lanes_fwd, lanes_back: r.lanes_back, oneway: isOne(r), speed_kmh: r.speed_kmh, reversed: false }
      : { ...defaults, level: dl.level, level_to: dl.level_to };
    const ramp = src.level_to !== src.level;
    P.title.textContent = r ? `${label(r)}${ramp ? " · ramp" : r.level === "flyover" ? " · flyover" : ""}` : "New road";
    const lit = (btns, val) => { for (const [v, b] of Object.entries(btns)) { b.classList.toggle("on", val === v); b.setAttribute("aria-pressed", val === v ? "true" : "false"); } };
    lit(P.level.btns, src.level); lit(P.levelTo.btns, src.level_to); lit(P.dir.btns, src.oneway ? "one" : "two");
    P.lanesFwdVal.textContent = String(src.lanes_fwd); P.lanesBackVal.textContent = String(src.lanes_back);
    P.lanesFwdLbl.textContent = src.oneway ? "Lanes" : "Lanes →"; P.backField.hidden = !!src.oneway;
    P.reverse.setAttribute("aria-pressed", src.reversed ? "true" : "false"); P.reverse.classList.toggle("on", !!src.reversed);
    P.speed.value = String(src.speed_kmh);
    P.finish.hidden = !(draft && draft.pts.length); P.del.hidden = !r;
    P.split.hidden = !r || RN.isRamp(r) || !!draft; P.split.classList.toggle("on", splitting); P.split.setAttribute("aria-pressed", splitting ? "true" : "false");
    P.split.textContent = splitting ? "Click the road…" : "Split here";
    if (map) map.getContainer().classList.toggle("rn-splitting", splitting);
    for (const [k, b] of Object.entries(chrome.tools)) { b.classList.toggle("on", tool === k); b.setAttribute("aria-pressed", tool === k ? "true" : "false"); }
    P.undo.disabled = !undo.length; P.redo.disabled = !redo.length;
  }
  function setGuide() {
    const P = chrome.parts, on = P.guideOn.checked, op = Number(P.guideRange.value) / 100;
    P.guideVal.textContent = `${Math.round(op * 100)}%`; P.guideRange.disabled = !on;
    const c = map.getContainer(); c.classList.toggle("rn-noguide", !on);
    const tp = map.getPane("tilePane"); if (tp) tp.style.opacity = on ? String(op) : "0";
    opts.onGuide && opts.onGuide({ on, opacity: op });
  }

  /* ---------- keyboard / map events ---------- */
  const onKey = (e) => {
    if (!open || e.target.closest("input, select, textarea, dialog")) return;
    if (e.key === "Escape") { if (splitting) { splitting = false; syncBar(); } else if (draft) { e.preventDefault(); cancelDraft(); } else if (selRoad) selectRoad(null); }
    else if (e.key === "Enter" && draft) { e.preventDefault(); finishDraft(); }
    else if ((e.key === "Delete" || e.key === "Backspace") && selRoad && !draft) { e.preventDefault(); deleteSel(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? doRedo() : doUndo(); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); doRedo(); }
  };
  const evt = {
    click: (e) => { if (!open) return; if (splitting) { splitting = false; syncBar(); return; } if (tool === "draw") addPoint(e.latlng); else if (tool === "select") selectRoad(null); },
    dblclick: () => { if (open && draft) finishDraft(); },
    mousemove: (e) => { if (open && draft && draft.pts.length) drawDraft(e.latlng); },
  };

  /* ---------- open / close ---------- */
  function mount() {
    if (chrome) return;
    chrome = buildChrome({ setTool, undo: doUndo, redo: doRedo, patch, finish: finishDraft, del: deleteSel, split: startSplit, setGuide });
    const pbody = h("div", { className: "rn-pbody" });
    panelToggle = h("button", { type: "button", className: "rn-ptoggle", id: "rn-ptoggle", "aria-expanded": "true", "aria-controls": "rn-panel", text: "Junctions (0)", onclick: () => showPanel(panel.root.hidden) });
    panel = { root: h("aside", { className: "rn-panel", id: "rn-panel", "aria-label": "Junctions IMVT found" }, pbody), body: pbody };
    mapWrap.append(chrome.rail, chrome.bar, chrome.legend, panel.root, panelToggle);
    for (const el of [chrome.rail, chrome.bar, chrome.legend, panel.root, panelToggle]) { L.DomEvent.disableClickPropagation(el); L.DomEvent.disableScrollPropagation(el); }
    document.addEventListener("keydown", onKey);
  }
  function openEditor({ drawing = null, origin, guide = { on: true, opacity: 0.4 }, emit = true, tool: t = "draw", previous = null } = {}) {
    map = opts.getMap(); if (!map) return false;
    hideStart(); mount();
    d = drawing || emptyDrawing(origin); undo = []; redo = []; selRoad = null; selJ = null; result = previous ? { junctions: previousJunctions(previous) } : null; firstCompile = true; draft = null;
    open = true; ensureLayers();
    document.body.classList.add("rn-open");
    map.getContainer().classList.add("rn-open");
    map.on(evt);
    if (!drawing && origin) map.setView([origin.lat, origin.lon], 18, { animate: false });
    chrome.parts.guideOn.checked = guide.on; chrome.parts.guideRange.value = String(Math.round(guide.opacity * 100));
    setGuide(); setTool(t); showPanel(!narrow(1100)); window.addEventListener("resize", placePanel); setTimeout(placePanel, 300);
    map.on("zoomend", redrawRoads);
    redrawRoads(); recompile(emit); syncBar();
    if (drawing && drawing.roads.length) { const b = L.latLngBounds(drawing.roads.flatMap((r) => r.points.map(ll))); if (b.isValid()) map.fitBounds(b.pad(0.3), { animate: false, maxZoom: 19 }); }
    return true;
  }
  function close() {
    if (!open) return;
    open = false; clearTimeout(timer); cancelDraft();
    if (jEd) { try { jEd.destroy(); } catch { /* ignore */ } jEd = null; } pend = null; jArm = null;
    map.off(evt); map.off("zoomend", redrawRoads);
    for (const g of Object.values(layers)) g.clearLayers();
    const c = map.getContainer(); c.classList.remove("rn-open", "rn-noguide", "rn-drawing"); map.doubleClickZoom.enable();
    const tp = map.getPane("tilePane"); if (tp) tp.style.opacity = "";
    document.body.classList.remove("rn-open");
    for (const el of [chrome.rail, chrome.bar, chrome.legend, panel.root, panelToggle]) el.remove();
    document.removeEventListener("keydown", onKey); window.removeEventListener("resize", placePanel);
    chrome = null; panel = null; d = null; result = null;
  }
  function showStart() {
    if (startEl) return;
    startEl = buildStart((mode) => { hideStart(); opts.onStart(mode); }, hideStart);
    mapWrap.append(startEl);
    const first = startEl.querySelector("button.rn-opt"); if (first) first.focus();
  }
  function hideStart() { if (startEl) { startEl.remove(); startEl = null; } }

  return {
    open: openEditor, close, deleteJunction: removeJunction, undo: doUndo, redo: doRedo, isOpen: () => open, showStart, hideStart,
    refresh: () => { if (open && d && shouldShowGroundFills({ tool, playing: !!(opts.isPlaying && opts.isPlaying()) }) !== fillsShown) redrawRoads(); },
    drawing: () => d, result: () => result, noteControl, junctionEditor: () => jEd, flush: () => { clearTimeout(timer); recompile(true); },
    _debug: { setTool, finishDraft, setRoad: (id, patch) => commit(updateRoad(d, id, patch)) },
  };
}
