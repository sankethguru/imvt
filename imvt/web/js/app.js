// IMVT UI. All user/OSM-derived strings are inserted with textContent (never innerHTML).
// Layout: the map workspace is the hero (vehicles animate on the road drawing, to scale, over the map). Numbers and the table
// editor are collapsible sections below it. state.scenarios.baseline / .proposed (shown as Design A / Design B) are the single
// source of truth: every edit (map or table) goes through commit() -> sim rebuild, preview, autosave, stale banner.
import * as api from "./api.js";
import {
  TURNS, TURN_LABELS, VEHICLE_CLASSES, VEHICLE_LABELS,
  cloneScenario, compassLabel, buildMovementTable, upsertMovement, pruneAndFixPhases,
  unservedMovements, validateScenario, mixStatus, normalizeMix,
  losClass, formatDelta, losDelta, parseLatLon, normalizeImport,
  joinMovementResults, moveKey, findMovement,
} from "./logic.js";
import { renderJunction } from "./junction-view.js";
import { createSimCore, createSimLayer } from "./sim-layer.js";
import { designHeadline, formatClock } from "./headline.js";

const STORE_KEY = "imvt.state.v1";
const DEFAULT_CENTRE = [12.9716, 77.5946];
const DESIGN_LABEL = { baseline: "Design A", proposed: "Design B" };
const DESIGN_COLOUR = { baseline: "#4c8dff", proposed: "#f5a623" };

const state = {
  scenarios: { baseline: null, proposed: null },
  active: "baseline",
  split: false,
  pin: null,
  engine: "analytic",
  comparison: null,
  stale: false,
  compared: null, // cleaned scenario copies that produced `comparison`
  speed: 1,
  opacity: 0.85,
  candidates: [],
};

const $ = (id) => document.getElementById(id);

/** Tiny element builder. attrs: className, text, on<Event>, other -> attributes. */
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "className") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "value" || k === "checked" || k === "disabled") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

/* ---------- status ---------- */
function setStatus(msg, kind = "") {
  const el = $("status");
  if (!msg) { el.hidden = true; el.textContent = ""; return; }
  el.hidden = false;
  el.className = "status " + kind;
  el.textContent = msg;
  clearTimeout(setStatus.t);
  if (kind === "ok") setStatus.t = setTimeout(() => { if (el.textContent === msg) el.hidden = true; }, 9000);
}

/* ---------- persistence ---------- */
function save() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({
      scenarios: state.scenarios, active: state.active, pin: state.pin, engine: state.engine,
      split: state.split, speed: state.speed, opacity: state.opacity,
    }));
  } catch { /* storage unavailable or full: ignore */ }
}
function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return false;
    const d = JSON.parse(raw);
    if (d.scenarios?.baseline?.approaches) {
      state.scenarios.baseline = d.scenarios.baseline;
      state.scenarios.proposed = d.scenarios.proposed?.approaches ? d.scenarios.proposed : cloneScenario(d.scenarios.baseline);
    }
    if (d.active === "proposed") state.active = "proposed";
    if (d.pin && Number.isFinite(d.pin.lat) && Number.isFinite(d.pin.lon)) state.pin = d.pin;
    if (d.engine === "sumo") state.engine = "sumo";
    state.split = !!d.split;
    if ([1, 2, 5, 10].includes(d.speed)) state.speed = d.speed;
    if (d.opacity >= 0.35 && d.opacity <= 1) state.opacity = d.opacity;
    return !!state.scenarios.baseline;
  } catch { return false; /* corrupted: ignore */ }
}

const cur = () => state.scenarios[state.active];
const other = (key) => (key === "baseline" ? "proposed" : "baseline");

/** The table editor mutates the active scenario in place, then calls touch(). */
function touch() { commit(state.active, cur(), { table: true }); }
function markStale() {
  if (!state.comparison) return;
  state.stale = true;
  const b = $("stale-banner");
  if (b) b.hidden = false;
  $("numbers").classList.add("is-stale");
}

/**
 * The one place a scenario change lands. Every edit (map editor, table editor, import, templates) ends here:
 * autosave, sim rebuild (debounced in the sim core), junction preview, estimated-volume badge, stale banner.
 */
function commit(key, sc, { table = false, rerender = false } = {}) {
  state.scenarios[key] = sc;
  if (ws.cores[key]) ws.cores[key].setScenario(sc);
  if (sc && Number.isFinite(sc.lat) && Number.isFinite(sc.lon)) {
    // both designs describe the same site: moving the junction moves both
    const o = state.scenarios[other(key)];
    if (o && (o.lat !== sc.lat || o.lon !== sc.lon)) {
      o.lat = sc.lat; o.lon = sc.lon;
      if (ws.cores[other(key)]) ws.cores[other(key)].setScenario(o);
    }
    if (!state.pin || state.pin.lat !== sc.lat || state.pin.lon !== sc.lon) {
      state.pin = { lat: sc.lat, lon: sc.lon };
      $("pin-info").textContent = `Junction at ${sc.lat.toFixed(6)}, ${sc.lon.toFixed(6)}`;
    }
  }
  save(); updateButtons(); updateBadge(); markStale();
  if (key === state.active) {
    updatePreview();
    if (rerender && advancedOpen()) renderEditor();
  }
  if (!table) uiTick(true);
}

/* ---------- estimated volumes ---------- */
const EST_FALLBACK_VPH_PER_LANE = 450;
const SPLIT = { left: 0.2, through: 0.6, right: 0.2 };
function estimateFor(lanes, turns) {
  if (mods.edit && mods.edit.estimateVolumes) return mods.edit.estimateVolumes(lanes, turns);
  const total = EST_FALLBACK_VPH_PER_LANE * lanes;
  const sum = turns.reduce((a, t) => a + (SPLIT[t] || 0.2), 0) || 1;
  return Object.fromEntries(turns.map((t) => [t, Math.round((total * (SPLIT[t] || 0.2)) / sum)]));
}
/** Fallback for older files/backends only: a scenario whose volumes are all 0 and not marked estimated (the backend now supplies
 * estimates) would show an empty road, so fill typical volumes. Returns true if changed. */
function ensureTraffic(sc) {
  const mv = sc.movements || [];
  if (!mv.length || mv.some((m) => m.allowed !== false && (m.volume_vph > 0 || m.volume_source === "estimated"))) return false;
  let changed = false;
  for (const a of sc.approaches) {
    if (a.exit_only || a.lanes < 1) continue;
    const ms = mv.filter((m) => m.from_approach === a.id && m.allowed !== false && m.turn !== "u_turn");
    if (!ms.length) continue;
    const est = estimateFor(a.lanes, ms.map((m) => m.turn));
    for (const m of ms) { m.volume_vph = est[m.turn] ?? 0; m.volume_source = "estimated"; changed = true; }
  }
  return changed;
}
const hasEstimated = (sc) => !!sc && (sc.movements || []).some((m) => m.allowed !== false && m.volume_source === "estimated");
function updateBadge() {
  const el = $("est-badge");
  if (el) el.hidden = !(hasEstimated(state.scenarios.baseline) || hasEstimated(state.scenarios.proposed));
}

/* =====================================================================================================================
   Map workspace: maps, sim layers, map editors, sim bar, metric strips, headline
   ===================================================================================================================== */
const ws = {
  maps: { baseline: null, proposed: null },       // pane "baseline" = left/top map, pane "proposed" = the split-view map
  layers: { baseline: null, proposed: null },     // sim layers (one per visible pane)
  editors: { baseline: null, proposed: null },    // map editors (Agent E's map-editor.js), when available
  cores: { baseline: null, proposed: null },      // sim cores for Design A / B on one shared clock (always running)
  strips: {}, bases: {}, upload: {}, overlay: {},
  pinMarker: null, linkLock: false, lastUi: 0, imageryUrl: null,
};
const mods = { mapEditor: null, edit: null };
const advancedOpen = () => $("advanced").open;

/** Which design a pane shows: split view = its own design, otherwise the active tab on the main pane. */
const designFor = (pane) => (state.split ? pane : state.active);

async function loadOptionalModules() {
  const tryImport = async (p) => { try { return await import(p); } catch { return null; } };
  const [me, ed] = await Promise.all([tryImport("./map-editor.js"), tryImport("./scenario-edit.js")]);
  mods.mapEditor = me; mods.edit = ed;
}

/* ---------- maps ---------- */
/** OSM (default), Satellite (when imagery is not "off"), and "My image" upload, using Agent E's map-editor.js when present. */
function addBaseLayers(map, pane) {
  const factory = mods.mapEditor && mods.mapEditor.createBaseLayers;
  let bases = null;
  if (factory) { try { bases = factory(L, { imageryUrl: ws.imageryUrl }); } catch (e) { console.warn("base layers unavailable", e); } }
  if (!bases) {
    bases = { OpenStreetMap: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 21, maxNativeZoom: 19, attribution: "&copy; <a href=\"https://www.openstreetmap.org/copyright\">OpenStreetMap</a> contributors" }) };
  }
  bases.OpenStreetMap.addTo(map);
  ws.bases[pane] = bases;
  if (Object.keys(bases).length > 1) {
    L.control.layers(bases, null, { position: "topright", collapsed: true }).addTo(map);
    map.on("baselayerchange", (e) => { // keep both split maps on the same background
      const dst = ws.maps[pane === "baseline" ? "proposed" : "baseline"], dstBases = ws.bases[pane === "baseline" ? "proposed" : "baseline"];
      if (!dst || !dstBases || !dstBases[e.name] || dst.hasLayer(dstBases[e.name])) return;
      for (const l of Object.values(dstBases)) if (dst.hasLayer(l)) dst.removeLayer(l);
      dstBases[e.name].addTo(dst);
    });
  }
  if (mods.mapEditor && mods.mapEditor.createImageUploadControl) {
    try {
      ws.upload[pane] = mods.mapEditor.createImageUploadControl(map, {
        L, position: "topright",
        getCenter: () => { const sc = state.scenarios[designFor(pane)]; return sc && Number.isFinite(sc.lat) ? [sc.lat, sc.lon] : map.getCenter(); },
        onOverlay: (ov, file) => registerOverlay(pane, ov, file),
        onChange: (st) => syncOverlay(pane, st),
      });
    } catch (e) { console.warn("image upload unavailable", e); }
  }
}

/* ---------- "My image" overlay mirrored on both split maps ---------- */
const otherPane = (p) => (p === "baseline" ? "proposed" : "baseline");
function registerOverlay(pane, ov, file) {
  ws.overlay[pane] = ov; ws.overlayFile = file;
  ov.onRemove = () => {
    ws.overlay[pane] = null;
    const o = ws.overlay[otherPane(pane)];
    if (o && !ws.overlayLock) { ws.overlayLock = true; try { o.remove(); } finally { ws.overlayLock = false; } }
    if (!ws.overlay.baseline && !ws.overlay.proposed) ws.overlayFile = null;
  };
  mirrorOverlay();
}
/** If an image is placed on one map and the other map exists, show the same image there with the same transform. */
function mirrorOverlay() {
  if (!ws.overlayFile || !mods.mapEditor || !mods.mapEditor.createImageOverlay) return;
  for (const pane of ["baseline", "proposed"]) {
    const src = ws.overlay[pane], dst = otherPane(pane), map = ws.maps[dst];
    if (!src || ws.overlay[dst] || !map) continue;
    const st = src.getState();
    ws.overlayLock = true;
    try {
      const ov = mods.mapEditor.createImageOverlay(map, ws.overlayFile, { L, center: st.center, onChange: (s2) => syncOverlay(dst, s2) });
      ov.setState(st);
      ov.onRemove = () => {
        ws.overlay[dst] = null;
        const o = ws.overlay[pane];
        if (o && !ws.overlayLock) { ws.overlayLock = true; try { o.remove(); } finally { ws.overlayLock = false; } }
      };
      ws.overlay[dst] = ov;
    } finally { ws.overlayLock = false; }
    return;
  }
}
function syncOverlay(pane, st) {
  if (ws.overlayLock) return;
  const o = ws.overlay[otherPane(pane)];
  if (!o) return;
  ws.overlayLock = true;
  try { o.setState(st); } finally { ws.overlayLock = false; }
}

/** The "Design A" label chip sits in a Leaflet bottom-left control so it stacks with other controls. */
function addTag(map, pane) {
  const el = $("tag-" + pane);
  const Ctl = L.Control.extend({ onAdd() { return el; } });
  new Ctl({ position: "bottomleft" }).addTo(map);
}

function createMap(elId, pane) {
  const c = state.pin ? [state.pin.lat, state.pin.lon] : DEFAULT_CENTRE;
  const map = L.map(elId, { zoomSnap: 0.25, zoomDelta: 0.5, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false, maxZoom: 21, minZoom: 3 })
    .setView(c, state.pin ? 19 : 12);
  addBaseLayers(map, pane);
  addTag(map, pane);
  return map;
}

function initMap() {
  if (typeof L === "undefined") {
    $("map").textContent = "Map library failed to load (offline?). You can still use lat,lon, templates and the table editor.";
    return;
  }
  ws.maps.baseline = createMap("map", "baseline");
  ws.maps.baseline.on("click", (e) => {
    // with a junction loaded the map editor owns clicks; shift-click (or no junction yet) drops a pin
    if (!cur() || (e.originalEvent && e.originalEvent.shiftKey)) setPin(e.latlng.lat, e.latlng.lng, false);
  });
  if (state.pin) setPin(state.pin.lat, state.pin.lon, false);
}

function ensureSecondMap() {
  if (ws.maps.proposed || typeof L === "undefined") return;
  const a = ws.maps.baseline;
  const b = createMap("map-b", "proposed");
  b.setView(a.getCenter(), a.getZoom(), { animate: false });
  const link = (src, dst) => () => {
    if (ws.linkLock) return;
    ws.linkLock = true;
    dst.setView(src.getCenter(), src.getZoom(), { animate: false });
    ws.linkLock = false;
  };
  a.on("move", link(a, b)); b.on("move", link(b, a));
  ws.maps.proposed = b;
  mirrorOverlay();
}

function setPin(lat, lon, recentre) {
  lat = Number(lat.toFixed(6)); lon = Number(lon.toFixed(6));
  state.pin = { lat, lon };
  const map = ws.maps.baseline;
  if (map) {
    if (!cur()) { // a pin marker only before a junction is drawn
      if (!ws.pinMarker) {
        ws.pinMarker = L.marker([lat, lon], { draggable: true, keyboard: true, title: "Junction pin (drag to move)" }).addTo(map);
        ws.pinMarker.on("dragend", () => { const p = ws.pinMarker.getLatLng(); setPin(p.lat, p.lng, false); });
      } else ws.pinMarker.setLatLng([lat, lon]);
    }
    if (recentre) map.setView([lat, lon], Math.max(map.getZoom(), 18), { animate: false });
  }
  $("pin-info").textContent = `Pin: ${lat.toFixed(6)}, ${lon.toFixed(6)}`;
  $("find-btn").disabled = false;
  save();
}

/* ---------- sim cores, layers, editors ---------- */
function ensureCores() {
  const { baseline, proposed } = state.scenarios;
  if (!baseline || !proposed) { destroyCores(); return; }
  if (!ws.cores.baseline) {
    ws.cores.baseline = createSimCore({ scenario: baseline, seed: 1, speed: state.speed });
    ws.cores.proposed = createSimCore({ scenario: proposed, seed: 1, linkedTo: ws.cores.baseline });
    ws.cores.baseline.onTick(() => uiTick(false));
    const reduced = typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!reduced) ws.cores.baseline.play();
  } else {
    ws.cores.baseline.setScenario(baseline);
    ws.cores.proposed.setScenario(proposed);
  }
}
function destroyCores() {
  for (const p of ["baseline", "proposed"]) { ws.layers[p] && ws.layers[p].destroy(); ws.layers[p] = null; }
  for (const k of ["proposed", "baseline"]) { ws.cores[k] && ws.cores[k].destroy(); ws.cores[k] = null; }
}

function mountPane(pane) {
  const map = ws.maps[pane];
  if (!map) return;
  const visible = pane === "baseline" || state.split;
  const core = visible ? ws.cores[designFor(pane)] : null;
  const layer = ws.layers[pane];
  if (!core) {
    if (layer) { layer.destroy(); ws.layers[pane] = null; }
    return;
  }
  if (!layer || layer.core !== core) {
    if (layer) layer.destroy();
    ws.layers[pane] = createSimLayer(L, map, { core, asphaltOpacity: state.opacity });
  }
  mountEditor(pane);
}

function mountEditor(pane) {
  const map = ws.maps[pane];
  if (!map || !mods.mapEditor || !mods.mapEditor.createMapEditor || ws.editors[pane]) return;
  try {
    ws.editors[pane] = mods.mapEditor.createMapEditor(
      map,
      () => state.scenarios[designFor(pane)],
      (sc) => onMapEdit(designFor(pane), sc),
      { onSelect: () => { /* road card is drawn by the editor */ } },
    );
  } catch (e) { console.warn("map editor unavailable", e); }
}

function onMapEdit(key, sc) {
  if (!sc) return;
  if (state.active !== key) setTab(key, { silent: true });
  commit(key, sc, { rerender: true });
  setStatus("", "");
}

function refreshEditors() {
  for (const p of ["baseline", "proposed"]) {
    const ed = ws.editors[p];
    if (ed) { for (const fn of ["refresh", "redraw", "update"]) if (typeof ed[fn] === "function") { try { ed[fn](); } catch { /* ignore */ } break; } }
  }
}

function fitMaps() {
  const l = ws.layers.baseline;
  if (!l) return;
  for (const m of Object.values(ws.maps)) m && m.invalidateSize({ animate: false });
  l.fit({ radius: 50 });
  if (ws.layers.proposed) ws.layers.proposed.redraw();
}

function setSplit(on, { fit = true } = {}) {
  state.split = !!on;
  $("split-toggle").checked = state.split;
  $("ws-maps").dataset.split = state.split ? "1" : "0";
  $("pane-proposed").hidden = !state.split;
  if (state.split) ensureSecondMap();
  for (const m of Object.values(ws.maps)) m && m.invalidateSize({ animate: false });
  if (state.split && ws.maps.proposed) ws.maps.proposed.setView(ws.maps.baseline.getCenter(), ws.maps.baseline.getZoom(), { animate: false });
  mountPane("baseline"); mountPane("proposed");
  refreshEditors();
  updateTags(); save(); uiTick(true);
  if (fit && state.split) fitMaps();
}

function updateTags() {
  const set = (id, key) => {
    const t = $(id);
    t.querySelector(".t").textContent = DESIGN_LABEL[key];
    t.querySelector(".dot").className = "dot " + (key === "baseline" ? "a" : "b");
  };
  set("tag-baseline", designFor("baseline"));
  set("tag-proposed", "proposed");
  $("empty-hint").hidden = !!cur();
}

/* ---------- sim bar ---------- */
const anyCore = () => ws.cores.baseline || ws.cores.proposed;
function wireSimBar() {
  $("play-btn").addEventListener("click", () => { const c = anyCore(); if (c) { c.toggle(); syncBar(); } });
  document.querySelectorAll("#simbar [data-speed]").forEach((b) => b.addEventListener("click", () => {
    state.speed = Number(b.dataset.speed); const c = anyCore(); if (c) c.setSpeed(state.speed); syncBar(); save();
  }));
  $("demand-range").addEventListener("input", (e) => { const c = anyCore(); if (c) c.setDemand(Number(e.target.value)); syncBar(); });
  $("tw-range").addEventListener("input", (e) => { const c = anyCore(); if (c) c.setTwoWheelerShare(Number(e.target.value) / 100); syncBar(); });
  // Lane discipline: one row per design shown (Design A / Design B in split view), stored in that design's scenario, applied live
  for (const row of ["baseline", "proposed"]) {
    const setLd = (v) => ldApply(row, Number(v));
    $(`ld-range-${row}`).addEventListener("input", (e) => setLd(e.target.value));
    document.querySelectorAll(`.ld-row[data-design="${row}"] [data-ld]`).forEach((b) => b.addEventListener("click", () => setLd(b.dataset.ld)));
  }
  $("opacity-range").addEventListener("input", (e) => {
    state.opacity = Number(e.target.value);
    for (const l of Object.values(ws.layers)) l && l.setAsphaltOpacity(state.opacity);
    syncBar(); save();
  });
  $("tune-btn").addEventListener("click", () => {
    const open = $("simbar").classList.toggle("tune-open");
    $("tune-btn").setAttribute("aria-expanded", open ? "true" : "false");
  });
  document.addEventListener("keydown", (e) => {
    if (e.code !== "Space" || e.target !== document.body) return;
    e.preventDefault(); const c = anyCore(); if (c) { c.toggle(); syncBar(); }
  });
  $("split-toggle").addEventListener("change", (e) => setSplit(e.target.checked));
}

/** The design a lane-discipline row edits: row "baseline" = the main pane's design, row "proposed" = Design B in split view. */
const ldKey = (row) => (row === "baseline" ? designFor("baseline") : "proposed");
function ldApply(row, v) {
  const key = ldKey(row), sc = state.scenarios[key];
  if (!sc || !Number.isFinite(v)) return;
  sc.lane_discipline = Math.max(0, Math.min(1, v));
  if (ws.cores[key]) ws.cores[key].setLaneDiscipline(sc.lane_discipline); // live: no rebuild, the clock keeps running
  save(); syncBar();
}
function syncLd() {
  const rows = ["baseline", "proposed"];
  for (const row of rows) {
    const el = document.querySelector(`.ld-row[data-design="${row}"]`);
    if (row === "proposed") el.hidden = !state.split;
    const key = ldKey(row), sc = state.scenarios[key];
    const v = sc && sc.lane_discipline != null ? sc.lane_discipline : 1;
    const range = $(`ld-range-${row}`);
    if (range !== document.activeElement) range.value = v;
    $(`ld-val-${row}`).textContent = v.toFixed(2);
    $(`ld-name-${row}`).textContent = state.split ? `Lane discipline ${key === "baseline" ? "A" : "B"}` : "Lane discipline";
    el.querySelectorAll("[data-ld]").forEach((b) => b.classList.toggle("on", Math.abs(Number(b.dataset.ld) - v) < 0.026));
  }
}

function syncBar() {
  const c = anyCore();
  const playing = !!(c && c.playing);
  const pb = $("play-btn");
  pb.classList.toggle("paused", !playing);
  pb.setAttribute("aria-label", playing ? "Pause simulation" : "Play simulation");
  const speed = c ? c.clock.speed : state.speed;
  document.querySelectorAll("#simbar [data-speed]").forEach((b) => b.classList.toggle("on", Number(b.dataset.speed) === speed));
  const demand = c ? c.clock.demand : 1;
  const tw = c && c.sim ? (c.clock.twShare != null ? c.clock.twShare : c.sim.getTwoWheelerShare()) : 0.55;
  const set = (id, v) => { const el = $(id); if (el !== document.activeElement) el.value = v; };
  set("demand-range", demand); set("tw-range", Math.round(tw * 100)); set("opacity-range", state.opacity);
  $("demand-val").textContent = `${demand.toFixed(2)}×`;
  $("tw-val").textContent = `${Math.round(tw * 100)}%`;
  $("opacity-val").textContent = `${Math.round(state.opacity * 100)}%`;
  syncLd();
}

/* ---------- metric strips + headline ---------- */
function buildStrip(pane) {
  const el = $(`metrics-${pane}`);
  const tile = (k, label, unit) => h("div", { className: "m-tile" },
    h("span", { className: "m-k", text: label }),
    h("span", { className: "m-v" }, h("b", { "data-v": k, text: "0" }), h("small", { "data-u": k, text: unit })));
  const spark = h("canvas", { className: "m-spark", width: "240", height: "56", "aria-label": "Queue over the last 60 seconds", role: "img" });
  el.replaceChildren(
    h("div", { className: "m-name" }, h("span", { className: "dot " + (pane === "baseline" ? "a" : "b") }), h("span", { "data-v": "name", text: DESIGN_LABEL[pane] })),
    tile("tp", "Throughput", "veh/min"), tile("q", "Queue", "vehicles"), tile("d", "Avg delay", "s"),
    h("div", { className: "m-tile spark" }, h("span", { className: "m-k", text: "Queue, last 60 s" }), spark));
  ws.strips[pane] = { el, spark };
}

function paintStrip(pane, key, st) {
  const s = ws.strips[pane];
  if (!s || !st) return;
  const set = (k, v) => { const n = s.el.querySelector(`[data-v="${k}"]`); if (n && n.textContent !== v) n.textContent = v; };
  set("name", DESIGN_LABEL[key]);
  s.el.querySelector(".m-name .dot").className = "dot " + (key === "baseline" ? "a" : "b");
  set("tp", String(Math.round(st.throughput_vpm)));
  set("q", String(st.queue));
  set("d", String(Math.round(st.avg_delay_s)));
  const u = s.el.querySelector('[data-u="q"]');
  const ut = `avg ${st.avgQueue.toFixed(0)}${st.jammed ? ` · ${st.jammed} jammed` : ""}`;
  if (u && u.textContent !== ut) u.textContent = ut;
  const cv = s.spark, c = cv.getContext("2d"), w = cv.width, hh = cv.height;
  c.clearRect(0, 0, w, hh);
  const ser = st.series.length ? st.series : [0];
  const mx = Math.max(6, ...ser);
  const colour = DESIGN_COLOUR[key];
  const x = (i) => 4 + (i * (w - 8)) / Math.max(1, ser.length - 1);
  const y = (v) => hh - 5 - (v / mx) * (hh - 12);
  c.beginPath(); c.moveTo(x(0), hh - 4);
  ser.forEach((v, i) => c.lineTo(x(i), y(v)));
  c.lineTo(x(ser.length - 1), hh - 4); c.closePath();
  c.fillStyle = colour + "33"; c.fill();
  c.beginPath(); ser.forEach((v, i) => (i ? c.lineTo(x(i), y(v)) : c.moveTo(x(i), y(v))));
  c.strokeStyle = colour; c.lineWidth = 2.5; c.lineJoin = "round"; c.stroke();
}

function sameDesign() {
  const a = state.scenarios.baseline, b = state.scenarios.proposed;
  if (!a || !b) return true;
  const strip = (s) => JSON.stringify({ ...s, name: "", junction_name: "" });
  return strip(a) === strip(b);
}

/** Throttled to ~4 Hz (called from the shared clock on every frame); force=true repaints now. */
function uiTick(force) {
  const now = performance.now();
  if (!force && now - ws.lastUi < 250) return;
  ws.lastUi = now;
  const a = ws.cores.baseline, b = ws.cores.proposed;
  if (!a || !b) { syncBar(); return; }
  const sa = a.stats(), sb = b.stats();
  $("sim-clock").textContent = formatClock(sa.simTime);
  const shown = (pane) => (state.split ? pane : state.active);
  paintStrip("baseline", shown("baseline"), shown("baseline") === "baseline" ? sa : sb);
  if (state.split) paintStrip("proposed", "proposed", sb);
  renderHeadline(designHeadline(sa, sb, { identical: sameDesign() }));
  syncBar();
}

function renderHeadline(hl) {
  const el = $("headline");
  el.hidden = false;
  el.className = `headline ${hl.kind}`;
  el.style.setProperty("--p", String(hl.progress));
  const sig = `${hl.kind}|${hl.text}`;
  if (el.dataset.sig === sig) return;
  el.dataset.sig = sig;
  const kids = [h("span", { className: "hl-k", text: "B vs A" }), h("strong", { className: "hl-t", text: hl.text })];
  if (hl.ready) kids.push(h("span", { className: "hl-sub", text: "Queue = vehicles waiting on the arms; delay = average per vehicle. Same random traffic in both." }));
  el.replaceChildren(...kids);
}

/* ---------- scenario loading ---------- */
function installScenario(sc, { note = "" } = {}) {
  sc.movements = sc.movements || [];
  if (sc.lat == null || sc.lon == null) {
    const p = state.pin || { lat: DEFAULT_CENTRE[0], lon: DEFAULT_CENTRE[1] };
    sc.lat = p.lat; sc.lon = p.lon;
  }
  const filled = ensureTraffic(sc);
  state.comparison = null; state.stale = false; state.compared = null;
  $("numbers").classList.remove("is-stale");
  state.scenarios.baseline = sc;
  const p = cloneScenario(sc);
  p.name = "Design B";
  state.scenarios.proposed = p;
  state.active = "baseline";
  if (ws.pinMarker && ws.maps.baseline) { ws.maps.baseline.removeLayer(ws.pinMarker); ws.pinMarker = null; }
  state.pin = { lat: sc.lat, lon: sc.lon };
  $("pin-info").textContent = `Junction at ${sc.lat.toFixed(6)}, ${sc.lon.toFixed(6)}`;
  $("find-btn").disabled = false;
  ensureCores();
  if (ws.cores.baseline) { ws.cores.baseline.setTwoWheelerShare(null); ws.cores.baseline.flush(); ws.cores.proposed.flush(); }
  save(); updateButtons(); updateBadge();
  renderAll();
  mountPane("baseline"); mountPane("proposed");
  refreshEditors();
  fitMaps();
  uiTick(true);
  if (filled && note) setStatus(`${note} Volumes are estimated for the road class: enter counts under Advanced table editor.`, "ok");
  else if (note) setStatus(note, "ok");
  return sc;
}

async function guarded(label, fn) {
  setStatus(label, "busy");
  try { await fn(); } catch (e) { setStatus(e.message || String(e), "error"); return false; }
  return true;
}

async function onLocate(ev) {
  ev.preventDefault();
  const text = $("locate-input").value.trim();
  if (!text) { setStatus("Enter a map link or coordinates first.", "error"); return; }
  const local = parseLatLon(text);
  if (local) { setPin(local.lat, local.lon, true); setStatus("Pin placed. Press Find junction to draw the road layout.", "ok"); return; }
  $("locate-btn").disabled = true;
  const ok = await guarded("Locating...", async () => {
    const p = await api.locate(text);
    setPin(p.lat, p.lon, true);
    setStatus("Pin placed. Press Find junction to draw the road layout.", "ok");
  });
  $("locate-btn").disabled = false;
  return ok;
}

async function onFind() {
  if (!state.pin) return;
  $("find-btn").disabled = true;
  const { lat, lon } = state.pin;
  await guarded("Fetching junction from OpenStreetMap...", async () => {
    const [scRes, candRes] = await Promise.allSettled([api.junction(lat, lon), api.junctions(lat, lon, 400)]);
    if (scRes.status === "rejected") throw scRes.reason;
    const sc = scRes.value;
    installScenario(sc, { note: `Loaded ${sc.junction_name || "junction"} with ${sc.approaches.length} approaches.` });
    showCandidates(candRes.status === "fulfilled" ? candRes.value : [], sc);
  });
  $("find-btn").disabled = false;
}

function showCandidates(list, current) {
  const box = $("candidates");
  const arr = Array.isArray(list) ? list : (list && list.candidates) || [];
  const near = (c) => current && Number.isFinite(current.lat) && Math.hypot((c.lat - current.lat) * 111000, (c.lon - current.lon) * 108000) < 12;
  state.candidates = arr;
  if (arr.length < 2) { box.hidden = true; box.replaceChildren(); return; }
  box.hidden = false;
  box.replaceChildren(
    h("span", { className: "cand-lead", text: `${arr.length} junctions near the pin. Not this one? Pick another:` }),
    ...arr.map((c) => {
      const label = `${c.name || "Unnamed junction"} · ${c.arms} arms · ${Math.round(c.distance_m)} m`;
      const here = near(c);
      return h("button", { type: "button", className: "cand" + (here ? " here" : ""), "aria-current": here ? "true" : null, disabled: here,
        text: here ? `${label} (shown)` : label, onclick: () => pickCandidate(c) });
    }));
}

async function pickCandidate(c) {
  setPin(c.lat, c.lon, false);
  await guarded("Loading junction...", async () => {
    const sc = await api.junction(c.lat, c.lon);
    installScenario(sc, { note: `Loaded ${sc.junction_name || c.name || "junction"} with ${sc.approaches.length} approaches.` });
    showCandidates(state.candidates, sc);
  });
}

async function onBlank(arms, { demo = false } = {}) {
  await guarded("Loading template...", async () => {
    const sc = await api.template(arms);
    if (state.pin) { sc.lat = state.pin.lat; sc.lon = state.pin.lon; }
    $("candidates").hidden = true;
    installScenario(sc, { note: demo ? "" : `Blank ${arms}-arm template loaded.` });
    if (demo) setStatus("Demo junction. Edit it on the map, or paste a map link and press Find junction.", "ok");
  });
}

/* ---------- editors ---------- */
function numField(label, value, onInput, { min, max, step = "any", id } = {}) {
  const inp = h("input", { type: "number", value: value ?? "", min, max, step, id, "aria-label": label });
  inp.addEventListener("input", () => {
    if (inp.value === "") return;
    const v = Number(inp.value);
    if (Number.isFinite(v)) onInput(v);
  });
  return inp;
}
function field(label, input) {
  return h("label", { className: "field" }, h("span", { className: "lbl", text: label }), input);
}
function textInput(label, value, onInput, cls) {
  const i = h("input", { type: "text", value: value ?? "", "aria-label": label, className: cls });
  i.addEventListener("input", () => onInput(i.value));
  return i;
}
function checkbox(label, checked, onChange) {
  const c = h("input", { type: "checkbox", checked: !!checked, "aria-label": label });
  c.addEventListener("change", () => onChange(c.checked));
  return c;
}

function renderEditor() {
  const root = $("editor");
  root.replaceChildren();
  root.setAttribute("aria-labelledby", "tab-" + state.active);
  const s = cur();
  if (!s) {
    root.append(h("p", { className: "hint", text: "Find a junction on the map or start from a blank template to begin." }));
    return;
  }
  root.append(
    h("div", { className: "field-grid" },
      field("Design name", textInput("Design name", s.name, (v) => { s.name = v; save(); })),
      field("Junction name", textInput("Junction name", s.junction_name, (v) => { s.junction_name = v; save(); })),
      field("Analysis period (h)", numField("Analysis period in hours", s.analysis_period_h ?? 0.25, (v) => { s.analysis_period_h = v; touch(); }, { min: 0.05, max: 2, step: 0.05 })),
    ),
    previewSection(s), approachSection(s), movementSection(s), controlSection(s), mixSection(s),
  );
}

/* ---------- live junction preview + phase stepper ---------- */
const preview = { host: null, view: null, scenario: null, phase: 0, stepper: null };

/** Phase stepper: returns { el, index, refresh }. Index null = "all movements" when allowNull. */
function makeStepper(getScenario, { initial = 0, allowNull = false, onChange }) {
  let idx = initial;
  const label = h("span", { className: "stepper-label", "aria-live": "polite" });
  const prev = h("button", { type: "button", className: "small", "aria-label": "Previous phase", text: "\u25C0\uFE0E" });
  const next = h("button", { type: "button", className: "small", "aria-label": "Next phase", text: "\u25B6\uFE0E" });
  const el = h("div", { className: "stepper", role: "group", "aria-label": "Signal phase" }, prev, label, next);
  const phases = () => { const c = getScenario()?.control; return c && c.type === "signal" ? c.phases || [] : []; };
  function refresh() {
    const n = phases().length;
    el.hidden = n === 0;
    if (idx != null && idx >= n) idx = n ? n - 1 : null;
    if (idx == null && !allowNull && n) idx = 0;
    label.textContent = idx == null ? "All movements" : `Phase ${idx + 1}/${n}${phases()[idx].name ? ": " + phases()[idx].name : ""}`;
  }
  function move(dir) {
    const n = phases().length;
    if (!n) return;
    const seq = allowNull ? [null, ...Array.from({ length: n }, (_, i) => i)] : Array.from({ length: n }, (_, i) => i);
    const at = Math.max(0, seq.indexOf(idx));
    idx = seq[(at + dir + seq.length) % seq.length];
    refresh();
    onChange(idx);
  }
  prev.addEventListener("click", () => move(-1));
  next.addEventListener("click", () => move(1));
  refresh();
  return { el, get index() { return idx; }, refresh };
}

function previewSection(s) {
  const host = h("div", { className: "jv-host", id: "junction-preview" });
  preview.host = host; preview.view = null; preview.scenario = s;
  preview.stepper = makeStepper(() => cur(), { initial: preview.phase, onChange: (i) => { preview.phase = i; updatePreview(); } });
  queueMicrotask(updatePreview);
  return h("section", { className: "preview" },
    h("div", { className: "preview-head" }, h("h3", { text: "Junction preview" }), preview.stepper.el),
    host,
    h("p", { className: "legend-line" },
      h("span", {}, h("i", { style: "background:#7cc6ff" }), "Left"),
      h("span", {}, h("i", { style: "background:#ffffff;border:1px solid #8aa" }), "Through"),
      h("span", {}, h("i", { style: "background:#ffcf70" }), "Right"),
      h("span", {}, h("i", { style: "background:#2bb673" }), "Green in selected phase")));
}

function updatePreview() {
  const s = cur();
  if (!preview.host || !preview.host.isConnected || !s) return;
  try {
    preview.stepper.refresh();
    const phaseIndex = preview.stepper.index;
    if (preview.view && preview.scenario === s) preview.view.update({ phaseIndex });
    else { preview.view = renderJunction(preview.host, s, { phaseIndex }); preview.scenario = s; }
  } catch (e) {
    preview.view = null;
    preview.host.textContent = `Junction preview unavailable: ${e.message}`;
  }
}

function approachSection(s) {
  const body = h("tbody");
  s.approaches.forEach((a) => {
    body.append(h("tr", {},
      h("th", { scope: "row", text: a.id }),
      h("td", { text: `${compassLabel(a.bearing_deg)} (${Math.round(a.bearing_deg)}°)` }),
      h("td", {}, textInput(`Name of approach ${a.id}`, a.name, (v) => { a.name = v; save(); updatePreview(); })),
      h("td", {}, numField(`Entry lanes, approach ${a.id}`, a.lanes, (v) => { a.lanes = Math.round(v); touch(); }, { min: 0, max: 8, step: 1 })),
      h("td", {}, numField(`Exit lanes, approach ${a.id}`, a.exit_lanes, (v) => { a.exit_lanes = Math.round(v); touch(); }, { min: 0, max: 8, step: 1 })),
      h("td", {}, numField(`Lane width in metres, approach ${a.id}`, a.lane_width_m, (v) => { a.lane_width_m = v; touch(); }, { min: 2.5, max: 5, step: 0.1 })),
      h("td", {}, numField(`Median (divider) width in metres, approach ${a.id}`, a.median_m ?? 0, (v) => { a.median_m = Math.max(0, Math.min(30, v)); touch(); }, { min: 0, max: 30, step: 0.5 })),
      h("td", {}, numField(`Drawn arm length in metres, approach ${a.id}`, a.length_m ?? 120, (v) => { a.length_m = Math.max(40, Math.min(400, Math.round(v))); touch(); }, { min: 40, max: 400, step: 10 })),
      h("td", {}, checkbox(`Free left (slip lane), approach ${a.id}`, a.free_left, (v) => { a.free_left = v; touch(); renderEditor(); })),
      h("td", {}, checkbox(`Exit only, approach ${a.id}`, a.exit_only, (v) => { a.exit_only = v; if (v) a.lanes = 0; touch(); renderEditor(); })),
    ));
  });
  return h("section", {},
    h("h3", { text: "Approaches" }),
    h("div", { className: "table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, ...["ID", "Dir.", "Name", "Entry lanes", "Exit lanes", "Width (m)", "Median (m)", "Length (m)", "Free left", "Exit only"].map((t) => h("th", { scope: "col", text: t })))),
      body)));
}

function sourceBadge(estimated) {
  return h("span", { className: "src-badge " + (estimated ? "est" : "cnt"), text: estimated ? "estimated" : "counted" });
}

function movementSection(s) {
  const body = h("tbody");
  for (const r of buildMovementTable(s)) {
    const label = `${r.from_approach} ${TURN_LABELS[r.turn]}`;
    const tr = h("tr", { className: r.allowed ? "" : "disabled-row" });
    const mv = findMovement(s, r.from_approach, r.turn);
    const est = !!mv && mv.allowed !== false && mv.volume_source === "estimated";
    const vol = numField(`Volume veh/h, ${label}`, r.allowed ? r.volume_vph : 0, (v) => {
      upsertMovement(s, r.from_approach, r.turn, { volume_vph: Math.max(0, v), volume_source: "counted" }); // typing a count makes it a count
      tr.querySelector(".src").replaceChildren(sourceBadge(false)); touch();
    }, { min: 0, step: 10 });
    if (!r.allowed) vol.disabled = true;
    tr.append(
      h("th", { scope: "row", text: r.from_approach }),
      h("td", { text: TURN_LABELS[r.turn] }),
      h("td", {}, vol),
      h("td", { className: "src" }, r.allowed ? sourceBadge(est) : ""),
      h("td", {}, checkbox(`Allowed, ${label}`, r.allowed, (v) => { upsertMovement(s, r.from_approach, r.turn, v ? { allowed: true } : { allowed: false, volume_vph: 0 }); pruneAndFixPhases(s); touch(); renderEditor(); })),
      h("td", {}, checkbox(`Flyover or underpass, ${label}`, r.grade_separated, (v) => { upsertMovement(s, r.from_approach, r.turn, { grade_separated: v }); touch(); renderEditor(); })),
    );
    body.append(tr);
  }
  return h("section", {},
    h("h3", { id: "volumes", tabindex: "-1", text: "Movements (veh/h)" }),
    h("p", { className: "hint", text: "Enter counted volumes from your survey: rows marked estimated are typical values for the road class. Un-tick Allowed to ban a turn. Flyover movements bypass the junction." }),
    h("div", { className: "table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, ...["From", "Turn", "Volume (veh/h)", "Source", "Allowed", "Flyover"].map((t) => h("th", { scope: "col", text: t })))),
      body)));
}

function controlSection(s) {
  const c = s.control;
  const sec = h("section", {}, h("h3", { text: "Junction control" }));
  const typeSel = h("select", { "aria-label": "Control type" },
    ...[["signal", "Traffic signal"], ["roundabout", "Roundabout"], ["uncontrolled", "Uncontrolled (crude)"]].map(([v, t]) => h("option", { value: v, text: t, ...(c.type === v ? { selected: true } : {}) })));
  typeSel.addEventListener("change", () => { c.type = typeSel.value; touch(); renderEditor(); });
  sec.append(h("div", { className: "field-grid" }, field("Control type", typeSel)));

  if (c.type === "signal") {
    sec.append(h("div", { className: "field-grid" },
      field("Amber (s)", numField("Amber seconds", c.amber_s, (v) => { c.amber_s = v; touch(); }, { min: 0, max: 6, step: 0.5 })),
      field("All-red (s)", numField("All red seconds", c.all_red_s, (v) => { c.all_red_s = v; touch(); }, { min: 0, max: 10, step: 0.5 })),
      h("label", { className: "field check" }, checkbox("Auto timing (Webster)", c.auto_timing, (v) => { c.auto_timing = v; touch(); }), "Auto timing (Webster)"),
    ));
    if (c.auto_timing) sec.append(h("p", { className: "hint", text: "Greens are recomputed by Webster's method; the values below are used as a starting point." }));
    const phases = h("div", {});
    const allowed = s.movements.filter((m) => m.allowed && !m.grade_separated);
    c.phases.forEach((p, i) => {
      const moves = h("div", { className: "phase-moves" });
      for (const m of allowed) {
        const on = p.movements.some((r) => r.from_approach === m.from_approach && r.turn === m.turn);
        const lbl = `${m.from_approach} ${TURN_LABELS[m.turn]}`;
        const cb = checkbox(`Phase ${i + 1} serves ${lbl}`, on, (v) => {
          p.movements = p.movements.filter((r) => !(r.from_approach === m.from_approach && r.turn === m.turn));
          if (v) p.movements.push({ from_approach: m.from_approach, turn: m.turn });
          touch(); renderProblems();
        });
        moves.append(h("label", {}, cb, lbl));
      }
      phases.append(h("div", { className: "phase" },
        h("div", { className: "phase-head" },
          h("strong", { text: `Phase ${i + 1}` }),
          textInput(`Phase ${i + 1} name`, p.name, (v) => { p.name = v; save(); }),
          field("Green (s)", numField(`Phase ${i + 1} green seconds`, p.green_s, (v) => { p.green_s = v; touch(); }, { min: 5, max: 180, step: 1 })),
          h("button", { type: "button", className: "small danger", "aria-label": `Remove phase ${i + 1}`, onclick: () => { c.phases.splice(i, 1); touch(); renderEditor(); }, text: "Remove" })),
        moves));
    });
    sec.append(phases,
      h("button", { type: "button", onclick: () => { c.phases.push({ name: `Phase ${c.phases.length + 1}`, green_s: 30, movements: [] }); touch(); renderEditor(); }, text: "+ Add phase" }),
      h("div", { id: "phase-problems", "aria-live": "polite" }));
  } else if (c.type === "roundabout") {
    sec.append(h("div", { className: "field-grid" },
      field("Inscribed diameter (m)", numField("Inscribed diameter metres", c.inscribed_diameter_m, (v) => { c.inscribed_diameter_m = v; touch(); }, { min: 10, max: 200, step: 1 })),
      field("Circulating lanes", numField("Circulating lanes", c.circulating_lanes, (v) => { c.circulating_lanes = Math.round(v); touch(); }, { min: 1, max: 4, step: 1 }))));
  } else {
    sec.append(h("p", { className: "hint", text: "Uncontrolled junctions are modelled very crudely. Treat results with extra caution." }));
  }
  queueMicrotask(renderProblems);
  return sec;
}

function renderProblems() {
  const box = $("phase-problems");
  if (!box) return;
  box.replaceChildren();
  for (const u of unservedMovements(cur())) {
    box.append(h("div", { className: "problem", text: `Movement ${u.from_approach} ${TURN_LABELS[u.turn].toLowerCase()} is not served by any phase. Add it to a phase or ban it.` }));
  }
}

function mixSection(s) {
  const sec = h("section", {}, h("h3", { text: "Vehicle mix" }));
  const sum = h("span", { className: "mix-sum", role: "status" });
  const refresh = () => {
    const st = mixStatus(s.vehicle_mix);
    sum.textContent = `Total: ${st.percent.toFixed(1)}%${st.ok ? "" : " (must be 100%)"}`;
    sum.className = "mix-sum " + (st.ok ? "ok" : "bad");
  };
  s.vehicle_mix = s.vehicle_mix || {};
  const grid = h("div", { className: "field-grid" });
  for (const cls of VEHICLE_CLASSES) {
    const pct = Math.round((s.vehicle_mix[cls] ?? 0) * 1000) / 10;
    grid.append(field(`${VEHICLE_LABELS[cls]} (%)`, numField(`${VEHICLE_LABELS[cls]} share percent`, pct, (v) => {
      s.vehicle_mix[cls] = Math.max(0, v) / 100; refresh(); touch();
    }, { min: 0, max: 100, step: 0.5 })));
  }
  sec.append(grid, h("div", { className: "row" }, sum,
    h("button", { type: "button", className: "small", text: "Normalise to 100%", onclick: () => { s.vehicle_mix = normalizeMix(s.vehicle_mix); touch(); renderEditor(); } })));
  refresh();
  return sec;
}


/* ---------- compare + results ---------- */
async function onCompare() {
  const { baseline, proposed } = state.scenarios;
  if (!baseline || !proposed) return;
  const problems = [...validateScenario(baseline).map((p) => `Design A: ${p}`), ...validateScenario(proposed).map((p) => `Design B: ${p}`)];
  if (problems.length) { setStatus(problems.join(" "), "error"); return; }
  $("compare-btn").disabled = true;
  $("numbers").open = true;
  const ok = await guarded("Evaluating both scenarios...", async () => {
    const clean = (sc) => { const c = cloneScenario(sc); for (const m of c.movements) if (!m.allowed) m.volume_vph = 0; return c; };
    const cmp = await api.compare(clean(baseline), clean(proposed), state.engine);
    state.comparison = cmp; state.stale = false; $("numbers").classList.remove("is-stale");
    state.compared = { baseline: clean(baseline), proposed: clean(proposed) };
    renderResults();
    setStatus("Comparison complete.", "ok");
    $("results").scrollIntoView({ behavior: "auto", block: "start" });
  });
  updateButtons();
  return ok;
}

function metricCard(title, baseTxt, propTxt, delta, up) {
  return h("div", { className: "card" },
    h("h4", { text: title }),
    h("div", { className: "pair" },
      h("span", { className: "val", "aria-label": "Design A", text: baseTxt }),
      h("span", { className: "arrow", "aria-hidden": "true", text: "→" }),
      h("span", { className: "val prop", "aria-label": "Design B", text: propTxt })),
    h("div", { className: `delta ${delta.direction} ${up}`, text: delta.text }));
}
const dirOf = (d) => (d > 0 ? "up" : d < 0 ? "down" : "same");
const f1 = (n) => (Number.isFinite(n) ? n.toFixed(1) : "n/a");

function renderResults() {
  const box = $("results");
  const cmp = state.comparison;
  box.replaceChildren();
  if (!cmp) { box.hidden = true; return; }
  box.hidden = false;
  const b = cmp.baseline, p = cmp.proposed;
  const dDelay = p.avg_delay_s - b.avg_delay_s;
  const dVC = p.worst_v_c - b.worst_v_c;
  const dTot = p.total_delay_veh_h - b.total_delay_veh_h;
  const dThr = p.throughput_vph - b.throughput_vph;

  box.append(h("h2", { text: "Results: Design A vs Design B" }),
    h("div", { id: "stale-banner", className: "problem", role: "status", hidden: !state.stale, text: "Inputs changed \u2014 re-run Compare to update these numbers." }),
    h("p", { className: "summary-sentence", text: cmp.summary }),
    h("div", { className: "cards" },
      metricCard("Average delay", `${f1(b.avg_delay_s)} s`, `${f1(p.avg_delay_s)} s`, formatDelta(dDelay, { unit: "s", pct: cmp.delta_avg_delay_pct }), dirOf(dDelay)),
      metricCard("Level of service", b.los, p.los, losDelta(b.los, p.los), dirOf(p.los.charCodeAt(0) - b.los.charCodeAt(0))),
      metricCard("Worst v/c", b.worst_v_c.toFixed(2), p.worst_v_c.toFixed(2), formatDelta(dVC, { digits: 2 }), dirOf(dVC)),
      metricCard("Total delay", `${f1(b.total_delay_veh_h)} veh-h`, `${f1(p.total_delay_veh_h)} veh-h`, formatDelta(dTot, { unit: "veh-h" }), dirOf(dTot)),
      metricCard("Throughput", `${Math.round(b.throughput_vph)} veh/h`, `${Math.round(p.throughput_vph)} veh/h`, formatDelta(dThr, { digits: 0, unit: "veh/h", higherIsBetter: true }), dirOf(dThr)),
    ));

  const summary = h("div", { className: "rpanel", role: "tabpanel", id: "rpanel-summary", "aria-labelledby": "rtab-summary" });
  summary.append(h("h3", { text: "Average delay per approach (s)" }), delayChart(b, p));
  summary.append(h("h3", { text: "Per-movement results" }), movementTable(b, p));
  const warns = [...(b.warnings || []).map((w) => `Design A: ${w}`), ...(p.warnings || []).map((w) => `Design B: ${w}`)];
  if (warns.length) {
    summary.append(h("h3", { text: "Warnings" }), h("ul", { className: "warnings" }, warns.map((w) => h("li", { text: w }))));
  }
  summary.append(h("p", { className: "hint", text: `Engine: ${b.engine}. Planning-level estimate; verify with real counts and a site visit.` }));

  const panels = { summary };
  for (const [key, label] of RESULT_TABS.slice(1)) {
    panels[key] = h("div", { className: "rpanel", role: "tabpanel", id: `rpanel-${key}`, "aria-labelledby": `rtab-${key}`, hidden: true },
      h("p", { className: "hint", text: `Loading ${label.toLowerCase()}...` }));
  }
  const tabBtns = RESULT_TABS.map(([key, label]) => h("button", {
    type: "button", role: "tab", id: `rtab-${key}`, "data-rtab": key, "aria-controls": `rpanel-${key}`,
    "aria-selected": key === "summary" ? "true" : "false", tabindex: key === "summary" ? "0" : "-1", text: label,
  }));
  const list = h("div", { className: "rtabs", role: "tablist", "aria-label": "Result views" }, ...tabBtns);
  const built = new Set(["summary"]);
  const select = (key) => {
    tabBtns.forEach((t) => { const on = t.dataset.rtab === key; t.setAttribute("aria-selected", on ? "true" : "false"); t.tabIndex = on ? 0 : -1; });
    for (const [k, el] of Object.entries(panels)) el.hidden = k !== key;
    resultTab = key;
    if (!built.has(key)) {
      built.add(key);
      const build = { flow: buildFlowPanel, junction: buildJunctionPanel }[key];
      build(panels[key]).catch((e) => { panels[key].replaceChildren(h("p", { className: "unavailable", text: `This view could not be drawn: ${e.message}` })); });
    }
  };
  tabBtns.forEach((t, i) => {
    t.addEventListener("click", () => select(t.dataset.rtab));
    t.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        const n = tabBtns[(i + (e.key === "ArrowRight" ? 1 : tabBtns.length - 1)) % tabBtns.length];
        select(n.dataset.rtab); n.focus();
      }
    });
  });
  box.append(list, ...Object.values(panels));
  resultTab = "summary";
}


/* ---------- result views: flow diagram, junction, live simulation ---------- */
const RESULT_TABS = [["summary", "Summary"], ["flow", "Flow diagram"], ["junction", "Junction"]];
let resultTab = "summary";

function unavailable(what, err) {
  return h("p", { className: "unavailable", role: "status", text: `${what} is not available in this build${err ? ` (${err.message || err})` : ""}.` });
}
function pairGrid(...cols) { return h("div", { className: "pair-grid" }, ...cols.map(([title, node]) => h("div", { className: "pair-col" }, h("h4", { text: title }), node))); }
function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = h("a", { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}
const sides = () => {
  const cmp = state.comparison, sc = state.compared;
  return [["Design A", sc.baseline, cmp.baseline, "baseline"], ["Design B", sc.proposed, cmp.proposed, "proposed"]];
};

async function buildFlowPanel(panel) {
  let mod;
  try { mod = await import("./flow-diagram.js"); } catch (e) { panel.replaceChildren(unavailable("The flow diagram", e)); return; }
  const cols = [];
  const actions = h("div", { className: "tab-actions" });
  for (const [label, sc, res, key] of sides()) {
    const host = h("div", { className: "fd-host", "data-diagram": key });
    const fd = mod.renderFlowDiagram(host, sc, res, { title: label });
    cols.push([label, host]);
    actions.append(
      h("button", { type: "button", className: "small", text: `Export ${label} SVG`, onclick: () => download(new Blob([fd.toSVGString()], { type: "image/svg+xml" }), `imvt-flow-${key}.svg`) }),
      h("button", { type: "button", className: "small", text: `Export ${label} PNG`, onclick: async () => {
        try { download(await fd.toPNGBlob(2), `imvt-flow-${key}.png`); } catch (e) { setStatus(`PNG export failed: ${e.message}`, "error"); }
      } }));
  }
  panel.replaceChildren(h("p", { className: "hint", text: "Engineering flow sheet: PCU per movement, V/C and LOS per approach." }), actions, pairGrid(...cols));
}

async function buildJunctionPanel(panel) {
  const cols = [];
  for (const [label, sc, res] of sides()) {
    const host = h("div", { className: "jv-host", "data-junction": label.toLowerCase() });
    const view = renderJunction(host, sc, { phaseIndex: null, results: res });
    const stepper = makeStepper(() => sc, { initial: null, allowNull: true, onChange: (i) => view.update({ phaseIndex: i }) });
    cols.push([label, h("div", {}, stepper.el, host)]);
  }
  panel.replaceChildren(h("p", { className: "hint", text: "Lanes are tinted by level of service. Step through the signal phases to see which movements run together." }), pairGrid(...cols),
    h("p", { className: "legend-line" },
      ...[["A-B", "#2BB673"], ["C-D", "#F5A623"], ["E-F", "#E5484D"]].map(([t, c]) => h("span", {}, h("i", { style: `background:${c}` }), `LOS ${t}`)),
      h("span", {}, h("i", { style: "background:#7cc6ff" }), "Left"), h("span", {}, h("i", { style: "background:#ffffff;border:1px solid #8aa" }), "Through"), h("span", {}, h("i", { style: "background:#ffcf70" }), "Right")));
}


function delayChart(b, p) {
  const ids = [];
  for (const a of [...b.approaches, ...p.approaches]) if (!ids.includes(a.approach)) ids.push(a.approach);
  const get = (res, id) => res.approaches.find((a) => a.approach === id);
  const max = Math.max(1, ...ids.flatMap((id) => [get(b, id)?.delay_s ?? 0, get(p, id)?.delay_s ?? 0]));
  const chart = h("div", { className: "chart", role: "img", "aria-label": "Bar chart of average delay per approach, Design A and Design B" });
  chart.append(h("div", { className: "legend" },
    h("span", {}, h("i", { style: "background:#7d95a0" }), "Design A"),
    h("span", {}, h("i", { style: "background:var(--green)" }), "Design B (colour = LOS)")));
  for (const id of ids) {
    const line = (res, cls, label) => {
      const a = get(res, id);
      const val = a ? a.delay_s : 0;
      const bar = h("div", { className: `bar ${cls} ${a ? losClass(a.los) : "none"}`, style: `width:${Math.max(0.5, (val / max) * 100)}%` });
      return h("div", { className: "bar-line" }, h("div", { className: "bar-track", title: label }, bar),
        h("span", { className: "bar-val", text: a ? `${val.toFixed(1)} s (${a.los})` : "n/a" }));
    };
    chart.append(h("div", { className: "chart-row" }, h("span", { className: "name", text: id }),
      h("div", {}, line(b, "base", "Design A"), line(p, "prop", "Design B"))));
  }
  return chart;
}

function losCell(m) {
  return m ? h("td", { className: `los-cell ${losClass(m.los)}`, text: m.los }) : h("td", { className: "los-cell", text: "-" });
}
function movementTable(b, p) {
  const body = h("tbody");
  for (const r of joinMovementResults(b, p)) {
    const bm = r.base, pm = r.prop;
    body.append(h("tr", {},
      h("th", { scope: "row", text: r.from_approach }),
      h("td", { text: TURN_LABELS[r.turn] + ((bm || pm)?.to_approach ? ` → ${(pm || bm).to_approach}` : "") }),
      h("td", { className: "num", text: bm ? Math.round(bm.volume_vph) : "-" }),
      h("td", { className: "num", text: bm ? f1(bm.delay_s) : "-" }),
      h("td", { className: "num", text: bm ? bm.v_c.toFixed(2) : "-" }),
      losCell(bm),
      h("td", { className: "num", text: pm ? Math.round(pm.volume_vph) : "-" }),
      h("td", { className: "num", text: pm ? f1(pm.delay_s) : "-" }),
      h("td", { className: "num", text: pm ? pm.v_c.toFixed(2) : "-" }),
      losCell(pm)));
  }
  const heads = ["From", "Movement", "Vol", "Delay (s)", "v/c", "LOS", "Vol", "Delay (s)", "v/c", "LOS"];
  return h("div", { className: "table-wrap" }, h("table", {},
    h("caption", { className: "sr-only", text: "Per-movement results; first group Design A, second group Design B" }),
    h("thead", {},
      h("tr", {}, h("th", { colspan: 2 }), h("th", { colspan: 4, text: "Design A" }), h("th", { colspan: 4, text: "Design B" })),
      h("tr", {}, ...heads.map((t) => h("th", { scope: "col", text: t })))),
    body));
}


/* ---------- import / export ---------- */
function onExport() {
  if (!state.scenarios.baseline) { setStatus("Nothing to export yet.", "error"); return; }
  const blob = new Blob([JSON.stringify({ baseline: state.scenarios.baseline, proposed: state.scenarios.proposed }, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = h("a", { href: url, download: "imvt-scenarios.json" });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  setStatus("Exported imvt-scenarios.json", "ok");
}
async function onImportFile(ev) {
  const file = ev.target.files[0];
  ev.target.value = "";
  if (!file) return;
  try {
    const obj = normalizeImport(JSON.parse(await file.text()));
    state.scenarios = obj; state.comparison = null; state.stale = false; state.compared = null;
    $("numbers").classList.remove("is-stale");
    state.active = "baseline";
    const s = obj.baseline;
    if (s.lat == null || s.lon == null) { const p = state.pin || { lat: DEFAULT_CENTRE[0], lon: DEFAULT_CENTRE[1] }; for (const k of ["baseline", "proposed"]) { obj[k].lat = p.lat; obj[k].lon = p.lon; } }
    const filled = ensureTraffic(obj.baseline) | ensureTraffic(obj.proposed);
    state.pin = { lat: obj.baseline.lat, lon: obj.baseline.lon };
    if (ws.pinMarker && ws.maps.baseline) { ws.maps.baseline.removeLayer(ws.pinMarker); ws.pinMarker = null; }
    $("pin-info").textContent = `Junction at ${state.pin.lat.toFixed(6)}, ${state.pin.lon.toFixed(6)}`; $("find-btn").disabled = false;
    ensureCores();
    if (ws.cores.baseline) { ws.cores.baseline.flush(); ws.cores.proposed.flush(); }
    save(); renderAll(); mountPane("baseline"); mountPane("proposed"); refreshEditors(); fitMaps(); uiTick(true);
    setStatus(filled ? "Imported scenarios (empty volumes were filled with estimates)." : "Imported scenarios.", "ok");
  } catch (e) {
    setStatus(`Import failed: ${e.message}`, "error");
  }
}


/* ---------- tabs, buttons, render ---------- */
function setTab(name, { silent = false } = {}) {
  state.active = name;
  for (const t of document.querySelectorAll(".design-tabs [role=tab]")) {
    const on = t.dataset.tab === name;
    t.setAttribute("aria-selected", on ? "true" : "false");
    t.tabIndex = on ? 0 : -1;
  }
  $("editor").setAttribute("aria-labelledby", "tab-" + name);
  $("editing-label").textContent = `Editing ${DESIGN_LABEL[name]}. Changes here update the map and the simulation.`;
  save();
  if (advancedOpen() && !silent) renderEditor();
  if (!state.split && ws.maps.baseline) { mountPane("baseline"); refreshEditors(); }
  updateTags(); updateBadge(); uiTick(true);
}
function updateButtons() {
  const has = !!state.scenarios.baseline;
  $("compare-btn").disabled = !has;
  $("copy-btn").disabled = !has;
  $("export-btn").disabled = !has;
}
function renderAll() {
  setTab(state.active);
  if (advancedOpen()) renderEditor();
  renderResults();
  updateButtons(); updateBadge(); updateTags();
}

function wire() {
  $("locate-form").addEventListener("submit", onLocate);
  $("find-btn").addEventListener("click", onFind);
  $("blank3-btn").addEventListener("click", () => onBlank(3));
  $("blank4-btn").addEventListener("click", () => onBlank(4));
  $("compare-btn").addEventListener("click", onCompare);
  $("export-btn").addEventListener("click", onExport);
  $("import-btn").addEventListener("click", () => $("import-file").click());
  $("import-file").addEventListener("change", onImportFile);
  $("copy-btn").addEventListener("click", () => {
    if (!state.scenarios.baseline) return;
    const p = cloneScenario(state.scenarios.baseline);
    p.name = "Design B";
    commit("proposed", p, { rerender: true });
    setTab("proposed");
    setStatus("Design B is now a copy of Design A. Edit it on the map to test your idea.", "ok");
  });
  $("reset-btn").addEventListener("click", () => {
    try { localStorage.removeItem(STORE_KEY); } catch { /* ignore */ }
    destroyCores();
    for (const p of ["baseline", "proposed"]) { if (ws.editors[p] && ws.editors[p].destroy) { try { ws.editors[p].destroy(); } catch { /* ignore */ } } ws.editors[p] = null; }
    state.scenarios = { baseline: null, proposed: null };
    state.comparison = null; state.active = "baseline"; state.compared = null;
    $("candidates").hidden = true; $("headline").hidden = true;
    renderAll();
    setStatus("Saved data cleared.", "ok");
  });
  $("engine").addEventListener("change", (e) => { state.engine = e.target.value; state.comparison = null; renderResults(); save(); });
  $("est-badge").addEventListener("click", (e) => {
    e.preventDefault();
    $("advanced").open = true;
    renderEditor();
    const t = $("volumes");
    if (t) { t.scrollIntoView({ behavior: "auto", block: "start" }); t.focus({ preventScroll: true }); }
  });
  $("advanced").addEventListener("toggle", () => { if (advancedOpen()) renderEditor(); });
  const tabs = [...document.querySelectorAll(".design-tabs [role=tab]")];
  tabs.forEach((t, i) => {
    t.addEventListener("click", () => setTab(t.dataset.tab));
    t.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        const n = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
        setTab(n.dataset.tab); n.focus();
      }
    });
  });
}

async function init() {
  const hadSaved = load();
  wire(); wireSimBar();
  buildStrip("baseline"); buildStrip("proposed");
  const [hz] = await Promise.all([api.health().catch(() => null), loadOptionalModules()]);
  if (hz) {
    if (hz.version) $("version").textContent = `v${hz.version}`;
    ws.imageryUrl = hz.imagery_url ?? null;
    const opt = $("engine").querySelector("option[value=sumo]");
    if (hz.sumo) { opt.disabled = false; opt.textContent = "SUMO microsimulation"; }
    else if (state.engine === "sumo") state.engine = "analytic";
  }
  $("engine").value = state.engine;
  initMap();
  $("split-toggle").checked = state.split;
  $("ws-maps").dataset.split = state.split ? "1" : "0";
  $("pane-proposed").hidden = !state.split;
  if (hadSaved) {
    for (const k of ["baseline", "proposed"]) {
      const s = state.scenarios[k];
      s.movements = s.movements || [];
      if (s.lat == null || s.lon == null) { const p = state.pin || { lat: DEFAULT_CENTRE[0], lon: DEFAULT_CENTRE[1] }; s.lat = p.lat; s.lon = p.lon; }
    }
    ensureTraffic(state.scenarios.baseline); ensureTraffic(state.scenarios.proposed);
    ensureCores();
    renderAll();
    mountPane("baseline");
    if (state.split) { ensureSecondMap(); mountPane("proposed"); }
    fitMaps();
    uiTick(true);
  } else {
    renderAll();
    await onBlank(4, { demo: true });
    if (state.split) setSplit(true);
  }
  window.__imvt = { state, ws }; // handy for debugging and the e2e tests
}

init();
