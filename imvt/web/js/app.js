// IMVT UI. All user/OSM-derived strings are inserted with textContent (never innerHTML).
// Layout (v0.5): the map workspace is the hero (vehicles animate on the road drawing, to scale, over the map) with the road panel
// docked on its right. One design by default; "+ Compare with another option" creates Option B (state.compare). Numbers and the
// table editor are collapsible sections below. state.scenarios.baseline / .proposed (proposed is null in single mode) are the
// single source of truth: every edit (map or table) goes through commit() -> sim rebuild, preview, autosave, stale banner.
import * as api from "./api.js";
import {
  TURNS, TURN_LABELS, VEHICLE_CLASSES, VEHICLE_LABELS,
  cloneScenario, compassLabel, buildMovementTable, upsertMovement, pruneAndFixPhases,
  unservedMovements, validateScenario, mixStatus, normalizeMix,
  losClass, formatDelta, losDelta, parseLatLon, normalizeImport,
  joinMovementResults, moveKey, findMovement, freshSummary,
} from "./logic.js";
import { renderJunction } from "./junction-view.js";
import * as PG from "./parallel-groups.js";
import { splitGroupsFor, splitSummary, setSplit as setMovementSplit, rebalance, pruneSplits } from "./split.js";
import { createSimCore, createSimLayer } from "./sim-layer.js";
import { initWhatsNew } from "./whatsnew.js";
import { designHeadline, formatClock } from "./headline.js";
import * as NE from "./network-edit.js";
import { linkTapersFor } from "./lane-changes.js";   // v0.11
import { createNetworkTools } from "./network-tools.js";
import * as PR from "./pen-road.js";
import * as PJ from "./pen-junction.js";
import { createLevelLayer } from "./level-view.js";
import { createLevelsKey } from "./levels-key.js";
import { createNetCore, createNetLayer } from "./network-view.js";
import { createSignalPlan } from "./signal-plan-view.js";
import { recentreDrawing } from "./roadnet/index.js";
import { createRoadEditor } from "./roadnet-editor/index.js";   // v0.14 draw roads
import { carryOver } from "./roadnet-editor/load.js";
import { applyPreset as applySignalPreset, phaseLabel as signalPhaseLabel, moveLabel as signalMoveLabel } from "./signal-plan.js";

const STORE_KEY = "imvt.state.v1";
const FRESH_KEY = "imvt.fresh.v1"; // set by Start fresh: a reload stays empty instead of loading the demo junction
const NEUTRAL_VIEW = { centre: [20.5, 78.9], zoom: 5 };
const DEFAULT_CENTRE = [12.9716, 77.5946];
const DESIGN_LABEL = { baseline: "Option A", proposed: "Option B" };
const DESIGN_COLOUR = { baseline: "#4c8dff", proposed: "#f5a623" };

const state = {
  // v0.8: every design is a Network (up to 4 junctions joined by links). A single junction is a one-junction network.
  networks: { baseline: null, proposed: null },
  activeJ: "J1",  // the junction the map editor, the advanced table and the Traffic panel work on
  scenarios: null, // accessor view: scenarios.baseline / .proposed = the ACTIVE junction's Scenario of that design (set below)
  compare: false, // false = one design ("single"); true = Option A | Option B
  pick: false,    // "pick a spot on the map" mode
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
  drawing: null,   // v0.14: the RoadDrawing behind the network when it was drawn (null = junction-centred editor)
  drawGuide: { on: true, opacity: 0.4 },
};

const $ = (id) => document.getElementById(id);

/** The active junction of a design (falls back to the first when that design has no junction with the active id). */
const junctionOfDesign = (key) => { const n = state.networks[key]; return n ? (n.junctions.find((j) => j.id === state.activeJ) || n.junctions[0]) : null; };
/** state.scenarios.baseline / .proposed read and write the active junction's Scenario, so single-junction code paths are unchanged. */
state.scenarios = {
  get baseline() { const j = junctionOfDesign("baseline"); return j ? j.scenario : null; },
  set baseline(sc) { setActiveScenario("baseline", sc); },
  get proposed() { const j = junctionOfDesign("proposed"); return j ? j.scenario : null; },
  set proposed(sc) { setActiveScenario("proposed", sc); },
};
function setActiveScenario(key, sc) {
  if (!sc) { state.networks[key] = null; return; }
  if (!state.networks[key]) { state.networks[key] = NE.scenarioToNetwork(sc); return; }
  junctionOfDesign(key).scenario = sc;
}
const netOf = (key) => state.networks[key];
const isNetKey = (key) => !!state.networks[key] && state.networks[key].junctions.length > 1;
const hasLinks = (key) => !!state.networks[key] && state.networks[key].links.length > 0;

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

/* ---------- toasts (top centre of the map) ---------- */
const TOAST_MS = { ok: 5000, info: 6000, error: 9000 };
/**
 * toast(message, { kind: "info"|"ok"|"error"|"busy", actions: [{label, onClick}], sticky, key }).
 * A toast with the same `key` replaces the previous one. busy and sticky toasts stay until dismissed or replaced.
 */
function toast(message, { kind = "info", actions = [], sticky = false, key = "" } = {}) {
  const box = $("toasts");
  if (!box) return null;
  if (key) box.querySelectorAll(`[data-key="${key}"]`).forEach((n) => n.remove());
  const el = h("div", { className: `toast ${kind}`, role: kind === "error" ? "alert" : "status", "data-key": key || null });
  const close = () => { clearTimeout(el._t); el.remove(); };
  el.append(h("span", { className: "tdot", "aria-hidden": "true" }), h("span", { className: "tmsg", text: message }));
  if (actions.length) {
    el.append(h("span", { className: "tacts" }, ...actions.map((a) => h("button", { type: "button", text: a.label, onclick: () => { close(); a.onClick && a.onClick(); } }))));
  }
  el.append(h("button", { type: "button", className: "tx", "aria-label": "Dismiss", text: "\u00d7", onclick: close }));
  box.append(el);
  while (box.children.length > 3) box.firstElementChild.remove();
  if (!sticky && kind !== "busy" && !actions.length) el._t = setTimeout(close, TOAST_MS[kind] || 6000);
  else if (!sticky && kind !== "busy") el._t = setTimeout(close, 15000);
  return { close, el };
}
/** Compatibility wrapper: a single status line (replaced by the next one). "" clears it. */
function setStatus(msg, kind = "") {
  const box = $("toasts");
  if (!msg) { box.querySelectorAll('[data-key="status"]').forEach((n) => n.remove()); return; }
  toast(msg, { kind: kind || "info", key: "status" });
}

/** Modal confirm. Resolves true on OK. */
function confirmDialog({ title, text, ok = "OK" }) {
  const dlg = $("confirm-dlg");
  if (!dlg || !dlg.showModal) return Promise.resolve(window.confirm(`${title}\n${text}`));
  $("confirm-title").textContent = title;
  $("confirm-text").textContent = text;
  $("confirm-ok").textContent = ok;
  dlg.returnValue = "cancel";
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(dlg.returnValue === "ok"), { once: true });
    dlg.showModal();
    $("confirm-ok").focus();
  });
}

/* ---------- persistence ---------- */
function save() {
  try {
    if (!state.networks.baseline && !state.drawing) { localStorage.removeItem(STORE_KEY); return; }   // nothing to keep: no autosave of an empty state
    localStorage.removeItem(FRESH_KEY);
    localStorage.setItem(STORE_KEY, JSON.stringify({
      version: 2, networks: state.networks, activeJ: state.activeJ, active: state.active, pin: state.pin, engine: state.engine,
      split: state.split, compare: state.compare, speed: state.speed, opacity: state.opacity, drawing: state.drawing, drawGuide: state.drawGuide,
    }));
  } catch { /* storage unavailable or full: ignore */ }
}
function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return false;
    const d = JSON.parse(raw);
    // v0.8 saves networks; older saves hold single-junction scenarios, which are wrapped as one-junction networks
    const nets = NE.migrateSaved(d);
    if (d.drawing && Array.isArray(d.drawing.roads)) { state.drawing = d.drawing; if (d.drawGuide) state.drawGuide = d.drawGuide; }
    if (nets) {
      state.networks.baseline = nets.baseline;
      const hasB = !!nets.proposed;
      // saved before v0.5 (no `compare` key): both designs always existed, so reopen them in compare mode
      state.compare = d.compare === undefined ? hasB : !!d.compare;
      state.networks.proposed = state.compare ? (hasB ? nets.proposed : NE.cloneNetwork(nets.baseline)) : null;
    }
    if (typeof d.activeJ === "string") state.activeJ = d.activeJ;
    if (state.networks.baseline && !state.networks.baseline.junctions.some((j) => j.id === state.activeJ)) state.activeJ = state.networks.baseline.junctions[0].id;
    if (d.active === "proposed" && state.compare) state.active = "proposed";
    if (d.pin && Number.isFinite(d.pin.lat) && Number.isFinite(d.pin.lon)) state.pin = d.pin;
    if (d.engine === "sumo") state.engine = "sumo";
    state.split = !!d.split && state.compare;
    if ([1, 2, 5, 10].includes(d.speed)) state.speed = d.speed;
    if (d.opacity >= 0.35 && d.opacity <= 1) state.opacity = d.opacity;
    return !!state.networks.baseline || !!state.drawing;
  } catch { return false; /* corrupted: ignore */ }
}

const cur = () => state.scenarios[state.active];
const other = (key) => (key === "baseline" ? "proposed" : "baseline");

/** The table editor mutates the active scenario in place, then calls touch(). */
function touch() {
  const sc = cur();
  if (sc && mods.edit && mods.edit.sanitizeLaneChanges) mods.edit.sanitizeLaneChanges(sc);   // v0.11: keep lane changes valid after a lanes / length edit
  commit(state.active, sc, { table: true });
}
function markStale() {
  if (!state.comparison) return;
  state.stale = true;
  const b = $("stale-banner");
  if (b) b.hidden = false;
  $("numbers").classList.add("is-stale");
}

/**
 * Bring the derived traffic of a network back in line after an edit. A network without links: the movement volumes are the truth
 * (entry volumes and turn percentages follow them). With links: volumes are derived from entry volumes + turn percentages.
 */
function reconcileTraffic(net) {
  NE.repairNetwork(net);
  if (!net.links.length) NE.syncFromVolumes(net);
  else { NE.syncFromVolumes(net, { force: false }); NE.applySolve(net); }
}

/** Push the current network of a design to its sim (single junction: a Scenario; several: the whole network). */
function syncCore(key) {
  const core = ws.cores[key], net = state.networks[key];
  if (!core || !net) return;
  if (core.kind === "net") core.setNetwork(net);
  else core.setScenario(net.junctions[0].scenario);
}

/**
 * The one place a scenario change lands. Every edit (map editor, table editor, import, templates) ends here:
 * autosave, sim rebuild (debounced in the sim core), junction preview, estimated-volume badge, stale banner.
 * `traffic: true` = the Traffic panel already updated the entry volumes / turn percentages and the derived volumes.
 */
function commit(key, sc, { table = false, rerender = false, traffic = false } = {}) {
  if (sc) { pruneSplits(sc); PG.ensureExplicit(sc); }   // a split may not name a road that was deleted; grouping stays explicit
  state.scenarios[key] = sc;
  if (state.drawing && key === "baseline" && draw && draw.isOpen() && sc && sc.control) draw.noteControl(state.activeJ, sc.control);   // v0.16: a signal plan / control edit stays in the drawing
  const net = state.networks[key];
  if (net && !traffic) reconcileTraffic(net);
  syncCore(key);
  if (ws.levels && net && key === netKey()) ws.levels.setNetwork(net);   // v0.17: decks follow edits made in the road panel
  if (sc && Number.isFinite(sc.lat) && Number.isFinite(sc.lon)) {
    // both designs describe the same site: moving the junction moves both
    const o = state.scenarios[other(key)];
    if (o && (o.lat !== sc.lat || o.lon !== sc.lon)) {
      o.lat = sc.lat; o.lon = sc.lon;
      syncCore(other(key));
    }
    if (!state.pin || state.pin.lat !== sc.lat || state.pin.lon !== sc.lon) {
      state.pin = { lat: sc.lat, lon: sc.lon };
      $("pin-info").textContent = `Junction at ${sc.lat.toFixed(6)}, ${sc.lon.toFixed(6)}`;
    }
  }
  save(); updateButtons(); updateBadge(); markStale();
  renderSplitPanel();
  if (key === state.active) {
    updatePreview();
    if (rerender && advancedOpen()) renderEditor();
    if (!traffic) renderTrafficIfOpen();
    if (net && net.junctions.length > 1) { refreshNetworkChrome(); }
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
  cores: { baseline: null, proposed: null },      // sim cores for Option A / B on one shared clock (always running)
  strips: {}, bases: {}, upload: {}, overlay: {},
  pinMarker: null, linkLock: false, lastUi: 0, imageryUrl: null, mapConfig: null,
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
  if (factory) { try { bases = factory(L, { imageryUrl: ws.imageryUrl, config: ws.mapConfig }); } catch (e) { console.warn("base layers unavailable", e); } }
  if (!bases) {
    const cfg = ws.mapConfig || {};
    bases = { OpenStreetMap: L.tileLayer(cfg.tile_url || "https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 21, maxNativeZoom: 19,
      attribution: cfg.tile_attribution || "&copy; <a href=\"https://www.openstreetmap.org/copyright\">OpenStreetMap</a> contributors &middot; <a href=\"https://www.openstreetmap.org/fixthemap\">Report a map problem</a>" }) };
  }
  bases.OpenStreetMap.addTo(map);
  ws.bases[pane] = bases;
  if (Object.keys(bases).length > 1) {
    const lc = L.control.layers(bases, null, { position: "topright", collapsed: true }).addTo(map);
    const tg = lc.getContainer().querySelector(".leaflet-control-layers-toggle");
    if (tg) { tg.setAttribute("aria-label", "Map layers"); tg.setAttribute("role", "button"); tg.title = "Map layers"; }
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

/** Mobile only (CSS): a small "zoom to junction" button in the right-hand stack; desktop has the button in the row above the map. */
function addZoomToJunction(map) {
  const Ctl = L.Control.extend({
    onAdd() {
      const box = h("div", { className: "zoomj-ctl" });
      const b = h("button", { type: "button", id: "zoomj-map-btn", "aria-label": "Zoom to junction", title: "Zoom to junction",
        onclick: (e) => { e.preventDefault(); zoomToJunction(); } });
      b.innerHTML = '<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="3" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M9 1v4M9 13v4M1 9h4M13 9h4" stroke="currentColor" stroke-width="1.7"/></svg>';
      box.append(b);
      L.DomEvent.disableClickPropagation(box);
      return box;
    },
  });
  new Ctl({ position: "topright" }).addTo(map);
}

function createMap(elId, pane) {
  const c = state.pin ? [state.pin.lat, state.pin.lon] : DEFAULT_CENTRE;
  const map = L.map(elId, { zoomSnap: 0.25, zoomDelta: 0.5, zoomAnimation: false, fadeAnimation: false, markerZoomAnimation: false, maxZoom: 21, minZoom: 3, zoomControl: false })
    .setView(c, state.pin ? 19 : 12);
  map.attributionControl.setPosition("bottomleft");
  L.control.zoom({ position: "topright" }).addTo(map);   // right-hand stack: zoom, layers, My image, (mobile) zoom to junction
  addBaseLayers(map, pane);
  if (pane === "baseline") addZoomToJunction(map);
  addTag(map, pane);
  return map;
}

function initMap() {
  if (typeof L === "undefined") {
    $("map").textContent = "Map library failed to load (offline?). You can still use lat,lon, templates and the table editor.";
    return;
  }
  ws.maps.baseline = createMap("map", "baseline");
  const box = ws.maps.baseline.getContainer();
  // pick mode: the next click on the map (even on a road) runs Find junction there. Capture phase so the road editor never sees it.
  box.addEventListener("click", (e) => {
    if (!state.pick || e.target.closest(".leaflet-control, .toasts")) return;
    e.stopImmediatePropagation(); e.preventDefault();
    const ll = ws.maps.baseline.mouseEventToLatLng(e);
    stopPick();
    runPick(ll.lat, ll.lng);
  }, true);
  ws.maps.baseline.on("click", (e) => {
    // with a junction loaded the map editor owns clicks; with none, a click is a pick
    if (!cur() && !state.pick && !state.drawing) runPick(e.latlng.lat, e.latlng.lng);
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
  save();
}

/* ---------- sim cores, layers, editors ---------- */
/** One core per design: a plain sim core for a single junction, a net core (every junction on one clock) for a network. */
function makeCore(key, linkedTo) {
  const net = state.networks[key];
  const base = { seed: 1, speed: state.speed, linkedTo: linkedTo || undefined };
  if (net.junctions.length > 1) return createNetCore(net, base);
  return createSimCore({ ...base, scenario: net.junctions[0].scenario });
}
function dropCore(key) {
  const core = ws.cores[key];
  if (!core) return;
  for (const p of ["baseline", "proposed"]) {
    if (ws.layers[p] && ws.layers[p].core === core) { ws.layers[p].destroy(); ws.layers[p] = null; }
  }
  core.destroy(); ws.cores[key] = null;
}
function ensureCores() {
  const { baseline, proposed } = state.networks;
  if (!baseline) { destroyCores(); return; }
  const want = (key) => (state.networks[key].junctions.length > 1 ? "net" : "single");
  const kindOf = (core) => (core && core.kind === "net" ? "net" : "single");
  // a core of the wrong kind (a junction was added or removed) or with a different set of junctions is rebuilt from scratch
  const sig = (key) => state.networks[key].junctions.map((j) => j.id).join(",");
  for (const key of ["proposed", "baseline"]) {
    const core = ws.cores[key];
    if (core && (kindOf(core) !== (state.networks[key] ? want(key) : "x") || (core.kind === "net" && core._sig !== sig(key)))) {
      if (key === "baseline" && ws.cores.proposed && ws.cores.proposed.clock === core.clock) dropCore("proposed");
      dropCore(key);
    }
  }
  if (!ws.cores.baseline) {
    ws.cores.baseline = makeCore("baseline");
    if (ws.cores.baseline.kind === "net") ws.cores.baseline._sig = sig("baseline");
    ws.cores.baseline.onTick(() => uiTick(false));
    const reduced = typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!reduced) ws.cores.baseline.play();
  } else syncCore("baseline");
  if (state.compare && proposed) {
    if (!ws.cores.proposed) {
      ws.cores.proposed = makeCore("proposed", ws.cores.baseline);
      if (ws.cores.proposed.kind === "net") ws.cores.proposed._sig = sig("proposed");
    } else syncCore("proposed");
  } else dropProposedCore();
}
/** Single mode has no Option B sim: tear down its layer/editor/core (and the main pane's layer if it was showing B). */
function dropProposedCore() { dropCore("proposed"); }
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
    ws.layers[pane] = core.kind === "net"
      ? createNetLayer(L, map, core, { asphaltOpacity: state.opacity })
      : createSimLayer(L, map, { core, asphaltOpacity: state.opacity });
  }
  if (core.kind === "net") core.setActive(state.activeJ);
  mountEditor(pane);
  if (pane === "baseline") mountNetworkTools();
}

function mountEditor(pane) {
  const map = ws.maps[pane];
  if (!map || !mods.mapEditor || !mods.mapEditor.createMapEditor || ws.editors[pane] || state.drawing) return;
  try {
    ws.editors[pane] = mods.mapEditor.createMapEditor(
      map,
      () => state.scenarios[designFor(pane)],
      (sc) => onMapEdit(designFor(pane), sc),
      {
        L, toolbarPosition: "left-rail", cardParent: $("road-dock"),
        linkTapers: () => linkTapersFor(state.networks[designFor(pane)], state.activeJ),   // v0.11: link roads taper between differing lane counts
        extraTools: pane === "baseline" ? NETWORK_TOOLS : [],
        extraHistory: pane === "baseline" ? { canUndo: () => penCanUndo(), canRedo: () => penCanRedo(), undo: () => penStep("undo"), redo: () => penStep("redo") } : null,
        controlExtra: pane === "baseline" ? buildControlExtra() : null,
        onToolChange: (t) => { if (pane === "baseline" && t !== "select" && ws.tools) ws.tools.setMode(null); },
        // one docked panel: selecting a road on one map clears the other map's selection
        onSelect: (id) => {
          splitSel = id ? { pane, id } : (splitSel && splitSel.pane === pane ? null : splitSel);
          renderSplitPanel();
          if (id) for (const p of ["baseline", "proposed"]) if (p !== pane && ws.editors[p] && ws.editors[p].select) { try { ws.editors[p].select(null); } catch { /* ignore */ } }
        },
      },
    );
  } catch (e) { console.warn("map editor unavailable", e); }
}

/* =====================================================================================================================
   Networks (v0.8): junction picker, Add junction / Connect tools, Import nearby, Offset + Green wave, Traffic panel
   ===================================================================================================================== */
const NETWORK_TOOLS = [
  { key: "addj", label: "Add junction", title: "Add a junction: click the map where it goes", icon: ["M4 4h16v16H4z", "M12 8v8", "M8 12h8"], onClick: (on) => setNetMode(on ? "add" : null) },
  { key: "connect", label: "Connect", title: "Connect two junctions: drag from one road end to another (or tap one, then the other)", icon: ["M5 8a3 3 0 106 0 3 3 0 10-6 0", "M13 16a3 3 0 106 0 3 3 0 10-6 0", "M10.4 10.4l3.2 3.2"], onClick: (on) => setNetMode(on ? "connect" : null) },
  { key: "pen", label: "Draw road", title: "Draw road: start at a road end or a junction, click to add points, double-click to finish", icon: ["M12 19l7-7 3 3-7 7-3-3z", "M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z", "M2 2l7.6 7.6", "M9 11a2 2 0 104 0 2 2 0 10-4 0"], onClick: (on) => setNetMode(on ? "pen" : null) },
];
/** The design shown on the main map: the one the network tools change. */
const netKey = () => designFor("baseline");
const activeNet = () => state.networks[netKey()];
const junctionLabel = (j) => (j.scenario.junction_name ? `${j.id} (${j.scenario.junction_name})` : j.id);

function mountNetworkTools() {
  const map = ws.maps.baseline;
  if (!map || typeof L === "undefined" || state.drawing) return;
  if (!ws.tools) {
    ws.tools = createNetworkTools(L, map, {
      onSelect: (id) => setActiveJunction(id),
      onPlace: (at, how) => addJunctionAt(at, how),
      onConnect: (a, b) => doConnect(a, b),
      onDraw: (pts, o) => doPenDraw(pts, o),
      onMode: (m) => onNetMode(m),
      toast: (msg) => toast(msg, { kind: "info", key: "net" }),
    });
  }
  if (!ws.levels) ws.levels = createLevelLayer(L, map);      // v0.17: flyover decks, underpass tints and ramp gradients
  if (!ws.levelsKey) ws.levelsKey = createLevelsKey(map);    // v0.17: Levels key + tracing guide
  refreshNetworkChrome();
}
function setNetMode(mode) {
  if (!ws.tools) return;
  if (mode === "add" && activeNet() && activeNet().junctions.length >= NE.MAX_JUNCTIONS) { toast(`A network can have up to ${NE.MAX_JUNCTIONS} junctions.`, { kind: "error", key: "net" }); mode = null; }
  if (mode === "connect" && activeNet() && activeNet().junctions.length < 2) { toast("Add a second junction first, then connect them.", { kind: "info", key: "net" }); mode = null; }
  stopPick();
  ws.tools.setMode(mode);
}
function onNetMode(mode) {
  const ed = ws.editors.baseline;
  if (ed && ed.setExtraActive) ed.setExtraActive(mode === "add" ? "addj" : mode === "connect" ? "connect" : mode === "pen" ? "pen" : null);
  const add = $("jpicker-add");
  if (add) add.setAttribute("aria-pressed", mode === "add" ? "true" : "false");
  document.querySelectorAll('.toast[data-key="nettool"]').forEach((n) => n.remove());
  if (mode === "add") toast("Click the map where the new junction goes.", { kind: "info", key: "nettool", sticky: true, actions: [{ label: "Cancel", onClick: () => setNetMode(null) }] });
  if (mode === "pen") { getPenTemplate(); toast("Draw road: start anywhere (a road end, a junction centre, a road, or open ground), click to add points, double-click (or Enter) to finish. End on or cross a road of the same level to make a junction. Esc cancels.", { kind: "info", key: "nettool" }); }   // not sticky: a toast would cover the road ends at the top of the map
  if (mode === "connect") toast("Drag from one junction's road end to another's. Both ends snap to the middle.", { kind: "info", key: "nettool", sticky: true, actions: [{ label: "Done", onClick: () => setNetMode(null) }] });
}

/** Everything that shows the network (picker, rings, links, traffic panel, control popover) after the network or the active junction changed. */
function refreshNetworkChrome() {
  renderPicker();
  const net = activeNet();
  if (ws.tools) ws.tools.setNetwork(net, junctionOfDesign(netKey()) ? junctionOfDesign(netKey()).id : null);
  if (ws.levels) ws.levels.setNetwork(net);
  refreshControlExtra();
}

/* ---------- v0.13 warnings: demand that has nowhere to go ---------- */
const DROPPED_MARK = "have nowhere to go";
/** Dropped-demand warnings of one result, by junction id ("J2: ..." in network results; a single junction's own id otherwise). */
function droppedByJunction(res, single, soleId) {
  const out = {};
  for (const w of (res && res.warnings) || []) {
    if (!w.includes(DROPPED_MARK)) continue;
    const m = /^(J\d+): (.*)$/s.exec(w);
    const id = m ? m[1] : soleId;
    (out[id] = out[id] || []).push(m ? m[2] : w);
  }
  return out;
}
/** { jid: [{ option: "A"|"B"|"", text }] } for the current results (empty when none or none dropped). */
function droppedDemand() {
  const cmp = state.comparison, c = state.compared;
  if (!cmp || !c) return {};
  const net = cmp.network;
  const out = {};
  [["A", cmp.baseline, c.baseline], ["B", cmp.proposed, c.proposed]].forEach(([opt, res, n]) => {
    if (!res || !n) return;
    const per = droppedByJunction(res, !net, n.junctions[0].id);
    for (const [id, list] of Object.entries(per)) for (const text of list) (out[id] = out[id] || []).push({ option: cmp.proposed ? opt : "", text });
  });
  return out;
}
/** The amber "!" on a junction chip: warnings of the design being edited (the chip row shows that design). */
function chipWarnBadge(jid) {
  const mine = (droppedDemand()[jid] || []).filter((w) => !w.option || w.option === (netKey() === "proposed" ? "B" : "A"));
  if (!mine.length) return null;
  const label = `${jid}: ${mine.length} warning${mine.length === 1 ? "" : "s"}, demand has nowhere to go. Open the results for details.`;
  return h("button", { type: "button", className: "jchip-warn", "data-warn-jid": jid, "aria-label": label, title: mine[0].text, text: "!",
    onclick: (e) => { e.stopPropagation(); if (state.comparison && state.comparison.network) { resultJ = jid; renderResults(resultTab); } $("results").scrollIntoView({ behavior: "auto", block: "start" }); } });
}
/** The amber note above a junction's results: one line per warning, in plain words. */
function droppedNote(jid) {
  const list = droppedDemand()[jid] || [];
  if (!list.length) return null;
  return h("div", { className: "dropped-note", role: "note", "data-warn-jid": jid },
    h("strong", { text: list.length === 1 ? "Some demand has nowhere to go" : `${list.length} movements have demand with nowhere to go` }),
    h("ul", {}, list.map((w) => h("li", { text: (w.option ? `Option ${w.option}: ` : "") + w.text }))));
}
/** Toast once per import (or fresh start) the first time the results show dropped demand. */
function announceDroppedDemand() {
  if (state.warnToasted) return;
  const d = droppedDemand();
  const per = { A: new Set(), B: new Set(), "": new Set() };
  for (const [id, list] of Object.entries(d)) for (const w of list) per[w.option].add(id);
  const parts = ["A", "B", ""].filter((k) => per[k].size).map((k) => `${k ? `Option ${k}: ` : ""}${[...per[k]].join(", ")}`);
  if (!parts.length) return;
  state.warnToasted = true;
  toast(`Demand with nowhere to go \u2014 ${parts.join(" \u00b7 ")}. See the amber note under the results.`, { kind: "info", key: "dropped" });
}

/* ---------- junction picker ---------- */
let chipMenu = null;
function closeChipMenu() { if (chipMenu) { chipMenu.remove(); chipMenu = null; } }
function renderPicker() {
  const row = $("jpicker-row"), box = $("jpicker");
  if (!row || !box) return;
  const net = activeNet();
  row.hidden = !net;
  if (!net) { box.replaceChildren(); return; }
  const act = junctionOfDesign(netKey());
  const multi = net.junctions.length > 1;
  const full = net.junctions.length >= NE.MAX_JUNCTIONS;
  const chips = net.junctions.map((j) => {
    const on = act && act.id === j.id;
    return h("div", { className: `jchip${on ? " on" : ""}` },
      h("button", { type: "button", role: "tab", className: "jchip-main", "data-jid": j.id, "aria-selected": on ? "true" : "false", title: junctionLabel(j) + (on ? " (editing)" : ""), text: j.id, onclick: () => setActiveJunction(j.id) }),
      chipWarnBadge(j.id),
      multi ? h("button", { type: "button", className: "jchip-menu", "aria-label": `${j.id} menu`, "aria-haspopup": "menu", title: `${j.id} menu`, text: "⋯", onclick: (e) => { e.stopPropagation(); openChipMenu(j.id, e.currentTarget); } }) : null);
  });
  const mode = ws.tools ? ws.tools.getMode() : null;
  const add = h("button", { type: "button", id: "jpicker-add", className: "jchip-add", "aria-pressed": mode === "add" ? "true" : "false", disabled: full,
    title: full ? `A network can have up to ${NE.MAX_JUNCTIONS} junctions` : "Add a junction: click the map where it goes", text: "+ Add", onclick: () => setNetMode(ws.tools && ws.tools.getMode() === "add" ? null : "add") });
  box.replaceChildren(...chips, add);
  $("jp-hint").textContent = multi ? `${net.junctions.length} junctions, ${net.links.length} link${net.links.length === 1 ? "" : "s"}${net.links.length ? "" : ". Use Connect to join their roads."}` : "";
}
function openChipMenu(id, anchor) {
  closeChipMenu();
  const net = activeNet();
  const r = anchor.getBoundingClientRect();
  const item = (label, cls, fn) => h("button", { type: "button", role: "menuitem", className: cls || "", text: label, onclick: () => { closeChipMenu(); fn(); } });
  chipMenu = h("div", { className: "jchip-pop", role: "menu", "aria-label": `${id} menu`, style: `left:${Math.max(8, Math.min(window.innerWidth - 230, r.left))}px;top:${r.bottom + 6}px` },
    item(`Zoom to ${id}`, "", () => { setActiveJunction(id, { pan: false }); const l = ws.layers.baseline; if (l && l.fit) l.fit({ radius: fitRadius(), junction: id }); }),
    item(`Delete ${id} and its links`, "danger", () => deleteJunction(id)));
  document.body.append(chipMenu);
  chipMenu.querySelector("button").focus();
  const away = (e) => { if (chipMenu && !chipMenu.contains(e.target)) { closeChipMenu(); document.removeEventListener("pointerdown", away, true); } };
  setTimeout(() => document.addEventListener("pointerdown", away, true), 0);
  chipMenu.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeChipMenu(); anchor.focus(); } });
  void net;
}

function setActiveJunction(id, { pan = true } = {}) {
  const net = activeNet();
  if (!net || !net.junctions.some((j) => j.id === id)) return;
  const changed = state.activeJ !== id;
  state.activeJ = id;
  for (const p of ["baseline", "proposed"]) {
    const ed = ws.editors[p];
    if (ed && changed) { try { ed.select(null); ed.resetHistory && ed.resetHistory(); } catch { /* ignore */ } }
  }
  for (const p of ["baseline", "proposed"]) {
    const l = ws.layers[p];
    if (l && l.setActiveJunction) l.setActiveJunction(id);
    if (l && l.core && l.core.setActive) l.core.setActive(id);
  }
  for (const k of ["baseline", "proposed"]) if (ws.cores[k] && ws.cores[k].setActive) ws.cores[k].setActive(id);
  save();
  refreshEditors();
  refreshNetworkChrome();
  if (changed) {
    const sc = cur();
    if (pan && sc && ws.maps.baseline && Number.isFinite(sc.lat)) ws.maps.baseline.panTo([sc.lat, sc.lon], { animate: false });
    if (advancedOpen()) renderEditor();
    renderTrafficIfOpen();
    updatePreview(); renderSplitPanel();
    if (state.comparison) renderResults();
  }
  uiTick(true);
}

/* ---------- network edits that change the set of junctions or links ---------- */
/** The network of design `key` was replaced (add / delete / connect / import / green wave): rebuild what depends on it. */
function networkChanged(key, { fit = false, quiet = false } = {}) {
  const net = state.networks[key];
  if (!net) return;
  if (!net.junctions.some((j) => j.id === state.activeJ)) state.activeJ = net.junctions[0].id;
  reconcileTraffic(net);
  state.comparison = state.comparison && state.compared ? state.comparison : null;
  ensureCores();
  for (const c of Object.values(ws.cores)) c && c.flush && c.flush();
  applyMode();
  mountPane("baseline"); mountPane("proposed");
  for (const p of ["baseline", "proposed"]) {
    const ed = ws.editors[p];
    if (ed) { try { ed.select(null); ed.resetHistory && ed.resetHistory(); } catch { /* ignore */ } }
  }
  refreshEditors();
  save(); updateButtons(); updateBadge(); markStale();
  refreshNetworkChrome();
  if (advancedOpen()) renderEditor();
  renderTrafficIfOpen();
  updatePreview(); renderSplitPanel();
  if (fit) fitMaps();
  if (!quiet) uiTick(true);
}

async function addJunctionAt(at, { find = false, blank = 4 } = {}) {
  const key = netKey(), net = state.networks[key];
  if (!net) return;
  if (net.junctions.length >= NE.MAX_JUNCTIONS) { toast(`A network can have up to ${NE.MAX_JUNCTIONS} junctions.`, { kind: "error", key: "net" }); return; }
  const near = (lat, lon) => net.junctions.find((j) => Math.hypot((j.scenario.lat - lat) * 111000, (j.scenario.lon - lon) * 108000) < 40);
  const hit = near(at.lat, at.lng);
  if (hit) { toast(`That spot is on ${hit.id}. Click an empty spot for the new junction.`, { kind: "error", key: "net" }); return; }
  let sc;
  try {
    toast(find ? "Fetching the junction from OpenStreetMap..." : "Adding a junction...", { kind: "busy", key: "net" });
    if (find) sc = await api.junction(at.lat, at.lng);
    else { sc = await api.template(blank); sc.lat = Number(at.lat.toFixed(6)); sc.lon = Number(at.lng.toFixed(6)); }
  } catch (e) {
    toast((e && e.message) || "Could not get a junction there.", { kind: "error", key: "net", actions: [{ label: "Add blank here", onClick: () => addJunctionAt(at, { blank: 4 }) }] });
    return;
  }
  if (sc.lat == null || sc.lon == null) { sc.lat = at.lat; sc.lon = at.lng; }
  const dup = near(sc.lat, sc.lon);
  if (dup) { toast(`${dup.id} is already that junction.`, { kind: "error", key: "net" }); return; }
  sc.name = state.networks[key].junctions[0].scenario.name || "Baseline";
  const r = NE.addJunction(net, sc);
  if (r.error) { toast(r.error, { kind: "error", key: "net" }); return; }
  state.networks[key] = r.network;
  state.activeJ = r.id;
  setNetMode(null);
  networkChanged(key);
  toast(`Added ${r.id}. Use Connect to join its roads to a neighbour.`, { kind: "ok", key: "net" });
}

function doConnect(a, b) {
  const key = netKey(), net = state.networks[key];
  if (!net) return;
  const r = NE.connectArms(net, a, b);
  if (r.error) { toast(r.error, { kind: "error", key: "net" }); return; }
  const prev = NE.cloneNetwork(net);
  state.networks[key] = r.network;
  networkChanged(key);
  toast(`Linked ${a.junction}:${a.arm} to ${b.junction}:${b.arm} (${r.link.id}, ${r.length_m} m).`, { kind: "ok", key: "net",
    actions: [{ label: "Undo", onClick: () => { state.networks[key] = prev; networkChanged(key); } }] });
}

/* ---------- v0.15.2: Draw road (pen) in the junction editor; its own undo stack because one draw can change two junctions ---------- */
const penHist = { past: [], future: [] };
const sameNet = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Entries are { key, before, after }; one is usable only while the network still is exactly what it left behind. */
function penUsable(list, side) {
  const e = list[list.length - 1];
  if (!e) return null;
  const net = state.networks[e.key];
  if (net && sameNet(net, side === "undo" ? e.after : e.before)) return e;
  return null;   // the network changed some other way since: this step no longer applies
}
const penCanUndo = () => !!penUsable(penHist.past, "undo");
const penCanRedo = () => !!penUsable(penHist.future, "redo");
function penStep(side) {
  const from = side === "undo" ? penHist.past : penHist.future, to = side === "undo" ? penHist.future : penHist.past;
  const e = penUsable(from, side);
  if (!e) return false;
  from.pop(); to.push(e);
  state.networks[e.key] = NE.cloneNetwork(side === "undo" ? e.before : e.after);
  networkChanged(e.key);
  // networkChanged may tidy the traffic numbers: remember the network as it now is, so the opposite step still matches
  if (side === "undo") e.before = NE.cloneNetwork(state.networks[e.key]); else e.after = NE.cloneNetwork(state.networks[e.key]);
  refreshEditors();
  return true;
}

let penTemplate = null;   // a blank scenario from the API: new junctions made by the pen use its defaults
async function getPenTemplate() {
  if (penTemplate) return penTemplate;
  try { penTemplate = await api.template(4); } catch { penTemplate = null; }
  return penTemplate;
}
async function doPenDraw(points, o = {}) {
  const key = netKey(), net = state.networks[key];
  if (!net) return;
  setNetMode(null);
  const template = await getPenTemplate();
  const r = PJ.planPenNetwork(net, points, { ...o, template });
  if (r.error) { toast(r.error, { kind: "error", key: "net" }); return; }
  const prev = NE.cloneNetwork(net);
  if (!penCanUndo()) penHist.past.length = 0;   // older steps no longer match the network (it was changed some other way)
  state.networks[key] = r.network;
  penHist.past.push({ key, before: prev, after: NE.cloneNetwork(r.network) });
  if (penHist.past.length > 50) penHist.past.shift();
  penHist.future.length = 0;
  if (state.activeJ !== r.junction) setActiveJunction(r.junction, { pan: false });
  networkChanged(key);
  penHist.past[penHist.past.length - 1].after = NE.cloneNetwork(state.networks[key]);
  const ed = ws.editors.baseline;
  if (ed && r.arm) { try { ed.select(r.arm); } catch { /* ignore */ } }
  const made = (r.created || []).length;
  const what = made ? `Added ${made === 1 ? "junction" : "junctions"} ${r.created.join(", ")} where the road meets the network` : r.kind === "extend" ? `Extended ${r.junction}:${r.arm}` : `Added road ${r.junction}:${r.arm}`;
  const how = r.link && !made ? ` and linked it to ${r.link.b.junction === r.junction ? `${r.link.a.junction}:${r.link.a.arm}` : `${r.link.b.junction}:${r.link.b.arm}`} (${r.link.id})` : "";
  toast(`${what}${how}.${r.notes.length ? ` ${r.notes.join(" ")}` : ""}`, { kind: r.notes.length ? "info" : "ok", key: "net",
    actions: [{ label: "Undo", onClick: () => penStep("undo") }] });
}

async function deleteJunction(id) {
  if (draw && draw.isOpen()) { await draw.deleteJunction(id); return; }   // v0.15.1: in Draw roads the junction comes from the drawing, so its branch roads are removed there
  const key = netKey(), net = state.networks[key];
  if (!net) return;
  if (net.junctions.length <= 1) { toast("A network needs at least one junction.", { kind: "error", key: "net" }); return; }
  const links = net.links.filter((l) => l.a.junction === id || l.b.junction === id).length;
  if (!(await confirmDialog({ title: `Delete ${id}?`, text: `${id} and its ${links} link${links === 1 ? "" : "s"} are removed. The roads that were linked to it become ordinary entry roads again.`, ok: "Delete" }))) return;
  const prev = NE.cloneNetwork(net);
  const r = NE.removeJunction(net, id);
  if (r.error) { toast(r.error, { kind: "error", key: "net" }); return; }
  state.networks[key] = r.network;
  networkChanged(key, { fit: true });
  toast(`${id} deleted.`, { kind: "info", key: "net", actions: [{ label: "Undo", onClick: () => { state.networks[key] = prev; networkChanged(key, { fit: true }); } }] });
}

/* ---------- Import nearby junctions (2x2) ---------- */
function showNearbyBar(sc) {
  const bar = $("nearby-bar");
  if (!bar) return;
  const net = state.networks.baseline;
  if (!sc || !net || net.junctions.length !== 1 || state.compare) { bar.hidden = true; bar.replaceChildren(); return; }
  bar.hidden = false;
  bar.replaceChildren(
    h("span", { className: "cand-lead", text: "Part of a grid? Bring in the junctions next to this one and the roads between them." }),
    h("button", { type: "button", id: "nearby-btn", className: "cand nearby", text: "+ Import nearby junctions (2×2)", onclick: () => importNearby(sc) }));
}
async function importNearby(sc) {
  const key = "baseline";
  await guarded("Looking for nearby junctions...", async () => {
    const res = await api.networkNearby(sc.lat, sc.lon, 400, 3);
    const added = applyNearby(key, res);
    if (!added) { toast("No adjacent junctions found within 400 m. Use + Add to place one yourself.", { kind: "info", key: "status" }); return; }
    $("nearby-bar").hidden = true;
    networkChanged(key, { fit: true });
    toast(`Imported ${added} nearby junction${added === 1 ? "" : "s"}. Check the links and the traffic.`, { kind: "ok", key: "status" });
  });
}
/** Merge the /api/network/nearby response: junctions[0] is the junction already loaded, the rest are neighbours; links name junctions by index. */
function applyNearby(key, res) {
  let net = state.networks[key];
  const list = (res && res.junctions) || [];
  const idOf = new Map([[0, net.junctions[0].id]]);
  let added = 0;
  list.forEach((scn, i) => {
    if (i === 0 || !scn || !Array.isArray(scn.approaches) || net.junctions.length >= NE.MAX_JUNCTIONS) return;
    scn.name = net.junctions[0].scenario.name || "Baseline";
    const r = NE.addJunction(net, scn);
    if (r.error) return;
    net = r.network; idOf.set(i, r.id); added++;
  });
  for (const l of (res && res.links) || []) {
    const a = idOf.get(l.a.index), b = idOf.get(l.b.index);
    if (!a || !b) continue;
    const r = NE.connectArms(net, { junction: a, arm: l.a.arm }, { junction: b, arm: l.b.arm });
    if (!r.error) net = r.network;
  }
  state.networks[key] = net;
  return added;
}

/* ---------- Control popover: signal offset and Green wave (network mode) ---------- */
function buildControlExtra() {
  const off = h("input", { type: "number", id: "offset-input", min: 0, max: 300, step: 1, "aria-label": "Signal offset in seconds" });
  off.addEventListener("change", () => {
    const key = netKey(), j = junctionOfDesign(key);
    if (!j || off.value === "") return;
    j.offset_s = Math.max(0, Math.min(300, Math.round(Number(off.value) || 0)));
    state.networks[key].green_wave.enabled = false;   // a hand-set offset is no longer the computed wave
    networkParamsChanged(key);
  });
  const gw = h("button", { type: "button", id: "gw-open", className: "ime-pop-item", onclick: () => openGreenWave() }, h("span", { text: "Green wave…" }));
  const wrap = h("div", { className: "net-pop-extra", id: "net-pop-extra", hidden: true },
    h("div", { className: "net-pop-title", text: "NETWORK SIGNALS" }),
    h("label", { className: "net-offset" }, h("span", { text: "Offset (s)" }), off),
    gw, h("span", { id: "gw-state", className: "gw-state" }));
  return wrap;
}
function refreshControlExtra() {
  const wrap = $("net-pop-extra");
  if (!wrap) return;
  const key = netKey(), net = state.networks[key], j = junctionOfDesign(key);
  const show = !!net && net.junctions.length > 1 && !!j;
  wrap.hidden = !show;
  if (!show) return;
  const inp = $("offset-input");
  const signal = j.scenario.control && j.scenario.control.type === "signal";
  if (inp !== document.activeElement) inp.value = String(Math.round(j.offset_s || 0));
  inp.disabled = !signal;
  inp.title = signal ? "Seconds this junction's signal cycle starts after the network clock" : "Only signals have an offset";
  $("gw-state").textContent = net.green_wave.enabled ? `On: ${net.green_wave.route.join(" → ")} at ${net.green_wave.speed_kmh} km/h` : "Off";
}
/** Offsets, green-wave settings or other network-level numbers changed (not the road layout). */
function networkParamsChanged(key) {
  save(); syncCore(key); markStale(); refreshNetworkChrome(); updateButtons();
}

function openGreenWave() {
  const key = netKey(), net = state.networks[key];
  if (!net || net.junctions.length < 2) { toast("Add and connect a second junction to use a green wave.", { kind: "info", key: "net" }); return; }
  const dlg = $("gw-dlg");
  if (!dlg || !dlg.showModal) return;
  const gwv = net.green_wave;
  const route = gwv.route.length >= 2 ? gwv.route.slice() : NE.defaultRoute(net);
  const slots = $("gw-route");
  slots.replaceChildren(...net.junctions.map((_, i) => {
    const sel = h("select", { "aria-label": `Route stop ${i + 1}`, "data-slot": i },
      h("option", { value: "", text: i < 2 ? "Choose" : "None" }),
      ...net.junctions.map((j) => h("option", { value: j.id, text: j.id, ...(route[i] === j.id ? { selected: true } : {}) })));
    return h("label", { className: "gw-slot" }, h("span", { text: i === 0 ? "Start" : i === net.junctions.length - 1 ? "Last" : `Then` }), sel);
  }));
  $("gw-speed").value = String(gwv.speed_kmh || 30);
  $("gw-dir").value = gwv.direction || "both";
  $("gw-clear").hidden = !gwv.enabled;
  dlg.returnValue = "";
  dlg.showModal();
  $("gw-apply").onclick = async () => {
    const picked = [...slots.querySelectorAll("select")].map((s) => s.value).filter(Boolean);
    const problem = (() => {
      if (new Set(picked).size !== picked.length) return "Each junction can appear once in the route.";
      if (picked.length < 2) return "Choose at least two junctions for the route.";
      for (let i = 0; i + 1 < picked.length; i++) if (!net.links.some((l) => [l.a.junction, l.b.junction].sort().join() === [picked[i], picked[i + 1]].sort().join())) return `${picked[i]} and ${picked[i + 1]} are not joined by a link. Connect them first, or choose another route.`;
      return "";
    })();
    if (problem) { toast(problem, { kind: "error", key: "net" }); return; }
    const settings = { route: picked, speed_kmh: Math.max(10, Math.min(80, Number($("gw-speed").value) || 30)), direction: $("gw-dir").value === "forward" ? "forward" : "both" };
    dlg.close("apply");
    await applyGreenWave(key, settings);
  };
  $("gw-clear").onclick = () => {
    dlg.close("off");
    NE.clearGreenWave(net);
    networkChanged(key);
    toast("Green wave turned off. Offsets are back to 0 s.", { kind: "info", key: "net" });
  };
}
async function applyGreenWave(key, settings) {
  const net = state.networks[key];
  const probe = NE.cleanNetwork(net);
  probe.green_wave = { ...probe.green_wave, ...settings, enabled: true };
  await guarded("Computing offsets...", async () => {
    let res = null;
    try { res = await api.networkGreenwave(probe); }
    catch (e) {
      if (!(e && e.network)) throw e;
      const mod = await import("./greenwave.js").catch(() => null);
      if (!mod || !(mod.greenWaveOffsets || mod.green_wave_offsets)) throw e;
      res = { offsets: (mod.greenWaveOffsets || mod.green_wave_offsets)(probe) };
    }
    const offsets = res.offsets || res.offsets_s || {};
    NE.applyGreenWave(net, { offsets, network: res.network || null, settings });
    networkChanged(key);
    const twoWay = settings.direction === "both" && settings.route.length === 2;
    toast(NE.toastOffsets(net) + (twoWay
      ? ". Both directions: a perfect two-way wave is only possible when travel time is half a cycle, so these offsets balance the two directions. Choose one direction for a full wave one way."
      : ""), { kind: "ok", key: "status" });
  });
}

/* ---------- Traffic panel: entry volumes at boundary arms, turn percentages at every arm ---------- */
let trafficBusy = false;     // true while an input is being edited (the panel is updated in place, never rebuilt under the cursor)
let trafficCounts = false;   // "Use counts": enter movement counts, the panel converts them to entry volume + turn %
const TURN_ORDER = ["left", "through", "right", "u_turn"];
const fmtInt = (n) => Math.round(n).toLocaleString("en-US");
function renderTrafficIfOpen() { updateTrafficSub(); if ($("traffic") && $("traffic").open && !trafficBusy) renderTraffic(); }
function updateTrafficSub() {
  const el = $("traffic-sub");
  if (!el) return;
  const net = state.networks[state.active];
  el.textContent = net ? `${fmtInt(NE.totalInflow(net))} veh/h enter the network` : "entry volumes and turn percentages";
}
const armTurnsAllowed = (sc, armId) => TURN_ORDER.filter((t) => (sc.movements || []).some((m) => m.from_approach === armId && m.turn === t && m.allowed !== false));
const pctShares = (net, jid, armId) => { const sh = NE.armShares(net, jid, armId); return Object.fromEntries(Object.entries(sh).map(([t, v]) => [t, Math.round(v * 1000) / 10])); };

function renderTraffic() {
  const body = $("traffic-body");
  if (!body) return;
  const key = state.active, net = state.networks[key], j = junctionOfDesign(key);
  if (!net || !j) { body.replaceChildren(h("p", { className: "hint", text: "Find a junction on the map or start from a blank template to begin." })); return; }
  const sc = j.scenario, multi = net.junctions.length > 1;
  const solved = NE.solveVolumes(net);
  const toolbar = h("div", { className: "tr-head" },
    h("h3", { text: multi ? `Traffic at ${j.id}${sc.junction_name ? ` · ${sc.junction_name}` : ""}` : "Traffic" }),
    h("label", { className: "tr-counts", title: "Type movement counts (veh/h) instead of percentages. They are converted to an entry volume and turn percentages." },
      checkbox("Use counts", trafficCounts, (v) => { trafficCounts = v; renderTraffic(); }), "Use counts"),
    h("button", { type: "button", id: "tr-from-counts", className: "small", text: "Set from current volumes", title: "Turn the movement volumes now in this junction into entry volumes and turn percentages",
      onclick: () => { NE.syncFromVolumes(net, { only: j.id }); trafficEdited(key); renderTraffic(); toast(`Entry volumes and turn percentages of ${j.id} were set from its movement volumes.`, { kind: "ok", key: "status" }); } }));
  const summary = h("p", { className: "hint", id: "tr-summary" });
  const grid = h("div", { className: "tr-grid", id: "tr-grid" });
  for (const a of sc.approaches) {
    if (!NE.hasEntry(a) || a.role === "service") continue;
    grid.append(trafficArmCard(key, net, j, a, solved));
  }
  if (!grid.children.length) grid.append(h("p", { className: "hint", text: "This junction has no entry roads." }));
  const linkBox = h("div", { id: "tr-links", className: "tr-links" });
  body.replaceChildren(toolbar,
    h("p", { className: "hint", text: multi
      ? "Enter how many vehicles per hour come in at each outer road, and what share turns where at every road. Volumes on link roads, and inside every junction, are worked out for you."
      : "Enter how many vehicles per hour come in on each road and what share turns left, goes through or turns right. The movement volumes in the table are worked out from these." }),
    summary, grid, linkBox);
  paintTrafficDerived(key, solved);
}

function trafficArmCard(key, net, j, a, solved) {
  const sc = j.scenario, ak = NE.armKey(j.id, a.id);
  const link = NE.linkOfArm(net, j.id, a.id), far = link ? NE.farEnd(net, j.id, a.id) : null;
  const turns = armTurnsAllowed(sc, a.id);
  const card = h("section", { className: "tr-arm", "data-arm": ak, "aria-label": `Traffic on ${a.id}` });
  const title = h("div", { className: "tr-arm-head" },
    h("strong", { className: "tr-id", text: a.id }),
    h("span", { className: "tr-name", text: `${a.name ? a.name + " · " : ""}${compassLabel(a.bearing_deg)} ${Math.round(a.bearing_deg)}°` }),
    h("span", { className: `tr-kind ${link ? "link" : "edge"}`, text: link ? `link ${link.id} to ${far.junction}:${far.arm}` : "entry road" }));
  let entry;
  if (link) {
    entry = h("div", { className: "tr-entry" }, h("span", { className: "tr-lbl", text: "Arrives from the link" }),
      h("b", { className: "tr-derived-entry", "data-entry": ak, text: `${fmtInt(solved.entry[ak] || 0)} veh/h` }), h("small", { text: "worked out" }));
  } else {
    const inp = numField(`Entry volume veh/h, ${j.id} ${a.id}`, Math.round(net.inflows[ak] || 0), (v) => {
      trafficBusy = true;
      try { net.inflows[ak] = Math.max(0, v); markCounted(sc, a.id); trafficEdited(key); } finally { trafficBusy = false; }
    }, { min: 0, step: 50 });
    inp.dataset.inflow = ak;
    entry = h("label", { className: "tr-entry" }, h("span", { className: "tr-lbl", text: "Entry volume" }), inp, h("small", { text: "veh/h" }));
  }
  card.append(title, entry);
  if (!turns.length) { card.append(h("p", { className: "hint", text: "No movement is allowed from this road." })); return card; }

  if (trafficCounts) {
    const wrap = h("div", { className: "tr-counts-row" });
    for (const t of turns) {
      const mv = sc.movements.find((m) => m.from_approach === a.id && m.turn === t);
      const inp = numField(`${TURN_LABELS[t]} count veh/h, ${j.id} ${a.id}`, Math.round(mv.volume_vph || 0), () => {
        trafficBusy = true;
        try {
          const counts = Object.fromEntries(turns.map((x) => [x, Number(wrap.querySelector(`[data-t="${x}"]`).value) || 0]));
          const total = Object.values(counts).reduce((x, y) => x + y, 0);
          const full = { left: 0, through: 0, right: 0, u_turn: 0 };
          if (total > 0) for (const x of turns) full[x] = Math.round((counts[x] / total) * 10000) / 100; else Object.assign(full, NE.defaultShares(sc, a.id));
          net.turns[ak] = full;
          if (!link) net.inflows[ak] = Math.round(total);
          markCounted(sc, a.id); trafficEdited(key);
        } finally { trafficBusy = false; }
      }, { min: 0, step: 10 });
      inp.dataset.t = t;
      if (link) inp.title = "On a link road the entry volume is worked out; typing counts sets the turn percentages only.";
      wrap.append(h("label", { className: "tr-turn" }, h("span", { text: TURN_LABELS[t] }), inp));
    }
    card.append(wrap);
  } else {
    const shares = pctShares(net, j.id, a.id);
    const sliders = new Map(), outs = new Map();
    const row = h("div", { className: "tr-turns" });
    for (const t of turns) {
      const r = h("input", { type: "range", min: 0, max: 100, step: 1, value: Math.round(shares[t] || 0), "aria-label": `${TURN_LABELS[t]} percent, ${j.id} ${a.id}`, "data-t": t });
      const out = h("output", { className: "tr-pct", text: `${Math.round(shares[t] || 0)}%` });
      sliders.set(t, r); outs.set(t, out);
      r.addEventListener("input", () => {
        trafficBusy = true;
        try {
          const cur = turns.map((x) => ({ to: x, share: Number(sliders.get(x).value) / 100 }));
          // the others take what is left, in proportion; unchanged ones keep their ratio
          const base = pctShares(net, j.id, a.id);
          const next = rebalance(turns.map((x) => ({ to: x, share: (base[x] || 0) / 100 })), t, Number(r.value));
          void cur;
          const full = { left: 0, through: 0, right: 0, u_turn: 0 };
          for (const x of turns) { full[x] = Math.round(next[x] * 10) / 10; sliders.get(x).value = Math.round(next[x]); outs.get(x).textContent = `${Math.round(next[x])}%`; }
          net.turns[ak] = full;
          markCounted(sc, a.id); trafficEdited(key);
        } finally { trafficBusy = false; }
      });
      row.append(h("label", { className: "tr-turn" }, h("span", { text: TURN_LABELS[t] }), r, out));
    }
    card.append(row);
  }
  card.append(h("div", { className: "tr-derived", "data-derived": ak }));
  return card;
}

/** Typing a volume or a percentage makes the road's numbers "counted" (the estimated badge goes when none are estimated). */
function markCounted(sc, armId) { for (const m of sc.movements) if (m.from_approach === armId && m.allowed !== false) m.volume_source = "counted"; }

/** The Traffic panel changed entry volumes or turn percentages: re-derive every volume and push it to the sim. */
function trafficEdited(key) {
  const net = state.networks[key];
  NE.applySolve(net);
  commit(key, state.scenarios[key], { traffic: true, table: true });
  // every junction's movements changed: the other design is unaffected
  paintTrafficDerived(key);
  if (advancedOpen() && !trafficBusy) renderEditor();
}

/** Update the read-only numbers (derived volumes per road, link flows, summary) in place. */
function paintTrafficDerived(key, solvedIn = null) {
  const net = state.networks[key], j = junctionOfDesign(key);
  if (!net || !j || !$("tr-grid")) return;
  const solved = solvedIn || NE.solveVolumes(net);
  const sc = j.scenario;
  for (const a of sc.approaches) {
    const ak = NE.armKey(j.id, a.id);
    const box = document.querySelector(`[data-derived="${ak}"]`);
    if (box) {
      const parts = armTurnsAllowed(sc, a.id).map((t) => {
        const m = sc.movements.find((x) => x.from_approach === a.id && x.turn === t);
        return `${TURN_LABELS[t]} ${fmtInt(m ? m.volume_vph : 0)}`;
      });
      box.textContent = `Derived (veh/h): ${parts.join(" · ")}`;
    }
    const en = document.querySelector(`[data-entry="${ak}"]`);
    if (en) en.textContent = `${fmtInt(solved.entry[ak] || 0)} veh/h`;
  }
  const total = NE.totalInflow(net);
  $("tr-summary").textContent = net.junctions.length > 1
    ? `${fmtInt(total)} veh/h enter the network at ${Object.keys(net.inflows).length} outer road${Object.keys(net.inflows).length === 1 ? "" : "s"}.`
    : `${fmtInt(total)} veh/h enter this junction.`;
  updateTrafficSub();
  const lb = $("tr-links");
  if (lb) {
    if (!net.links.length) lb.replaceChildren();
    else {
      lb.replaceChildren(h("h4", { text: "Link roads (veh/h, derived)" }),
        h("div", { className: "table-wrap" }, h("table", { className: "tr-link-table" },
          h("thead", {}, h("tr", {}, ...["Link", "Joins", "Length", "Each way (veh/h)"].map((t) => h("th", { scope: "col", text: t })))),
          h("tbody", {}, ...net.links.map((l) => {
            const f = solved.linkFlows[l.id] || { ab: 0, ba: 0 };
            return h("tr", { "data-link": l.id }, h("th", { scope: "row", text: l.id }),
              h("td", { text: `${l.a.junction}:${l.a.arm} ⇄ ${l.b.junction}:${l.b.arm}` }),
              h("td", { className: "num", text: `${Math.round(NE.linkLength(net, l))} m` }),
              h("td", { className: "num", text: `${l.a.junction} → ${l.b.junction} ${fmtInt(f.ab)}  ·  ${l.b.junction} → ${l.a.junction} ${fmtInt(f.ba)}` }));
          })))));
    }
  }
}

/* ---------- Traffic split (road panel, under the docked card) ---------- */
let splitSel = null;   // { pane, id }: the selected road
let splitBusy = false; // true while a slider is being dragged (the panel is updated in place)
function roadLabel(sc, id) {
  const a = (sc.approaches || []).find((x) => x.id === id);
  return a && a.name ? `${id} (${a.name})` : id;
}
function setSplitFor(key, from, turn, shares) {
  const sc = cloneScenario(state.scenarios[key]);
  setMovementSplit(sc, from, turn, shares);
  splitBusy = true;
  try { commit(key, sc, { rerender: true }); } finally { splitBusy = false; }
}
/** Movements whose traffic is shared among the roads of group `gid` (deduplicated), for the sliders. */
function groupSplits(sc, gid) {
  const seen = new Set(), out = [];
  for (const m of PG.membersOf(sc, gid)) {
    for (const g of splitGroupsFor(sc, m.id)) {
      const k = `${g.from}|${g.turn}`;
      if (!seen.has(k)) { seen.add(k); out.push(g); }
    }
  }
  return out;
}
function setParallelFor(key, roadId, otherId, on) {
  const sc = cloneScenario(state.scenarios[key]);
  PG.setParallel(sc, roadId, otherId, on);
  commit(key, sc, { rerender: true });
}
/** The road dock's "Parallel with..." list and, while the road belongs to a shared group, its Traffic split sliders. */
function renderSplitPanel() {
  if (splitBusy) return;
  let box = $("road-parallel");
  if (!box) {
    box = h("section", { id: "road-parallel", className: "road-parallel", "aria-label": "Parallel roads and traffic split", hidden: true },
      h("section", { id: "parallel-with", className: "parallel-with", "aria-label": "Parallel with" }),
      h("section", { id: "road-split", className: "road-split", "aria-label": "Traffic split", hidden: true }));
    $("road-dock").append(box);
  }
  const withBox = $("parallel-with"), splitBox = $("road-split");
  const key = splitSel ? designFor(splitSel.pane) : null;
  const sc = key ? state.scenarios[key] : null;
  const road = sc ? (sc.approaches || []).find((a) => a.id === splitSel.id) : null;
  if (!road) { box.hidden = true; withBox.replaceChildren(); splitBox.replaceChildren(); return; }
  const gid = road.parallel_group || null;
  const shared = !!gid && PG.isShared(sc, gid);
  const near = PG.nearbyRoads(sc, road.id);
  if (!near.length && !shared) { box.hidden = true; withBox.replaceChildren(); splitBox.replaceChildren(); return; }
  box.hidden = false;
  // Parallel with...
  const rows = near.map((r) => {
    const cb = h("input", { type: "checkbox", "data-road": r.id, "aria-label": `Parallel with ${roadLabel(sc, r.id)}` });
    cb.checked = r.checked;
    cb.addEventListener("change", () => setParallelFor(key, road.id, r.id, cb.checked));
    return h("label", { className: "pw-row" }, cb, h("span", { className: "pw-name", text: roadLabel(sc, r.id) }),
      h("span", { className: "pw-deg", text: `${r.deg.toFixed(r.deg < 10 ? 1 : 0)}\u00b0 apart` }),
      r.suggested ? h("span", { className: "pw-chip", text: "Suggested", title: "Within 12\u00b0 and not grouped yet" }) : null);
  });
  withBox.replaceChildren(h("h3", { text: "Parallel with\u2026" }),
    h("p", { className: "hint", text: near.length ? "Tick the roads that run side by side with this one (split carriageways, service roads). Turning traffic is shared among them. Rotating a road never changes this." : "No road runs in a similar direction." }),
    ...rows);
  // Traffic split: always visible while the road is in a group of two or more
  if (!shared) { splitBox.hidden = true; splitBox.replaceChildren(); return; }
  splitBox.hidden = false;
  const groups = groupSplits(sc, gid);
  const rowsSplit = groups.map((g) => {
    const label = `${TURN_LABELS[g.turn]} turns from ${g.from}`;
    const shares = new Map(g.dests.map((d) => [d.to, d.share]));
    const text = h("span", { className: "split-text" });
    const sliders = new Map();
    const refresh = () => {
      text.textContent = g.cands.map((id) => `${id} ${Math.round((shares.get(id) || 0) * 100)}%`).join(" \u00b7 ");
      for (const [id, r] of sliders) r.value = Math.round((shares.get(id) || 0) * 100);
    };
    const auto = h("button", { type: "button", className: "split-auto", text: "Auto", title: "Share by exit lanes", disabled: g.auto });
    auto.addEventListener("click", () => { setSplitFor(key, g.from, g.turn, null); renderSplitPanel(); });
    const ctl = h("div", { className: "split-sliders" });
    for (const id of g.cands) {
      const r = h("input", { type: "range", min: 0, max: 100, step: 1, "data-to": id, "aria-label": `${label} to ${roadLabel(sc, id)}, percent` });
      sliders.set(id, r);
      r.addEventListener("input", () => {
        const cur = g.cands.map((to) => ({ to, share: shares.get(to) || 0 }));
        const next = rebalance(cur, id, Number(r.value));
        for (const [to, w] of Object.entries(next)) shares.set(to, w / 100);
        refresh();
        auto.disabled = false;
        setSplitFor(key, g.from, g.turn, next);
      });
      ctl.append(h("label", { className: "split-row" }, h("span", { className: "split-road", text: roadLabel(sc, id) }), r));
    }
    refresh();
    return h("div", { className: "split-group", "data-from": g.from, "data-turn": g.turn }, h("div", { className: "split-head" }, h("strong", { text: label }), auto), text, ctl);
  });
  splitBox.replaceChildren(h("h3", { text: "Traffic split" }),
    h("p", { className: "hint", text: groups.length ? "Each turn can use any road of the group. Drag to choose the shares; Auto shares by exit lanes." : "No turning traffic reaches these roads yet. When it does, drag here to choose the shares." }),
    ...rowsSplit);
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

/** Metres to fit on the shorter map side: 50 for a plain junction, more for big ones (joining points far from the centre). */
function fitRadius() {
  let r = 50;
  for (const sc of Object.values(state.scenarios)) {
    for (const a of (sc && sc.approaches) || []) {
      const o = a.attach_offset_m;
      if (Array.isArray(o)) r = Math.max(r, Math.hypot(o[0] || 0, o[1] || 0) + 45);
    }
  }
  return Math.min(r, 200);
}
function fitMaps() {
  const l = ws.layers.baseline;
  if (!l) return;
  for (const m of Object.values(ws.maps)) m && m.invalidateSize({ animate: false });
  l.fit({ radius: fitRadius() });
  if (ws.layers.proposed) ws.layers.proposed.redraw();
}
function zoomToJunction() {
  if (!cur()) { toast("Nothing to zoom to yet. Search for a place or start a blank junction.", { kind: "info" }); return; }
  fitMaps();
}

function setSplit(on, { fit = true } = {}) {
  state.split = !!on && state.compare;
  $("split-toggle").checked = state.split;
  $("ws-maps").dataset.split = state.split ? "1" : "0";
  $("pane-proposed").hidden = !state.split;
  $("metrics-proposed").hidden = !state.split;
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
  $("tag-baseline").hidden = $("tag-proposed").hidden = !state.compare;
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
  const setTune = (open) => { $("simbar").classList.toggle("tune-open", open); $("tune-btn").setAttribute("aria-expanded", open ? "true" : "false"); };
  $("tune-btn").addEventListener("click", () => setTune(!$("simbar").classList.contains("tune-open")));
  document.addEventListener("pointerdown", (e) => { if (!e.target.closest("#simbar")) setTune(false); });
  $("simbar").addEventListener("keydown", (e) => { if (e.key === "Escape") { setTune(false); $("tune-btn").focus(); } });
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
  if (state.networks[key]) for (const j of state.networks[key].junctions) j.scenario.lane_discipline = sc.lane_discipline;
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
  if (draw && draw.isOpen()) draw.refresh();   // the grey ground fills hide while the sim plays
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
  const busTile = (k, label, kind) => h("div", { className: `m-tile bus-tile ${kind}`, "data-tile": k, hidden: true },   // v0.10: only while a road has a bus lane
    h("span", { className: "m-k", text: label }),
    h("span", { className: "m-v" }, h("b", { "data-v": k, text: "\u2013" }), h("small", { "data-u": k, text: "s" })));
  const spark = h("canvas", { className: "m-spark", width: "240", height: "56", "aria-label": "Queue over the last 60 seconds", role: "img" });
  el.replaceChildren(
    h("div", { className: "m-name" }, h("span", { className: "dot " + (pane === "baseline" ? "a" : "b") }),
      h("div", { className: "m-name-text" },
        h("span", { "data-v": "name", text: pane === "baseline" ? "Current design" : DESIGN_LABEL[pane] }),
        h("span", { className: "m-vehicles", "data-v": "vehicles", "aria-live": "off", text: "" }))),
    tile("tp", "Throughput", "veh/min"), tile("q", "Queue", "vehicles"), tile("d", "Avg delay", "s"),
    busTile("bd", "Avg delay \u00b7 buses", "bus"), busTile("od", "Avg delay \u00b7 other traffic", "other"),
    h("div", { className: "m-tile spark" }, h("span", { className: "m-k", text: "Queue, last 60 s" }), spark));
  ws.strips[pane] = { el, spark };
}

/** Does design `key` (a scenario or a network) have a bus lane on any road? */
function designHasBusLane(key) {
  const net = state.networks[key];
  const list = net ? net.junctions.map((j) => j.scenario) : [state.scenarios[key]];
  return list.some((sc) => sc && (sc.approaches || []).some((a) => a.bus_lane));
}

function paintStrip(pane, key, st) {
  const s = ws.strips[pane];
  if (!s || !st) return;
  const set = (k, v) => { const n = s.el.querySelector(`[data-v="${k}"]`); if (n && n.textContent !== v) n.textContent = v; };
  set("name", state.compare ? DESIGN_LABEL[key] + (isNetKey(key) ? " \u00b7 network" : "") : isNetKey(key) ? "Whole network" : "Current design");
  s.el.querySelector(".m-name .dot").className = "dot " + (key === "baseline" || !state.compare ? "a" : "b");
  if (Number.isFinite(st.onScreen)) {
    const fmt = (n) => Math.round(n).toLocaleString("en-IN");
    set("vehicles", `${fmt(st.onScreen)} on screen` + (st.waiting > 0 ? ` · ${fmt(st.waiting)} waiting to enter` : ""));
  }
  set("tp", String(Math.round(st.throughput_vpm)));
  set("q", String(st.queue));
  set("d", String(Math.round(st.avg_delay_s)));
  // buses vs other traffic (v0.10): shown only while a road in this design has a bus lane
  const showBus = designHasBusLane(key);
  s.el.classList.toggle("with-bus", showBus);
  for (const t of s.el.querySelectorAll(".bus-tile")) t.hidden = !showBus;
  const dtxt = (x) => (Number.isFinite(x) ? String(Math.round(x)) : "\u2013");
  set("bd", dtxt(st.bus_delay_s)); set("od", dtxt(st.other_delay_s));
  const u = s.el.querySelector('[data-u="q"]');
  const ut = `avg ${st.avgQueue.toFixed(0)}${st.jammed ? ` · ${st.jammed} jammed` : ""}`;
  if (u && u.textContent !== ut) u.textContent = ut;
  const cv = s.spark, c = cv.getContext("2d"), w = cv.width, hh = cv.height;
  c.clearRect(0, 0, w, hh);
  const ser = st.series.length ? st.series : [0];
  const mx = Math.max(6, ...ser);
  const colour = DESIGN_COLOUR[state.compare ? key : "baseline"];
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
  const a = state.networks.baseline, b = state.networks.proposed;
  if (!a || !b) return true;
  const strip = (n) => JSON.stringify({ ...n, name: "", junctions: n.junctions.map((j) => ({ ...j, scenario: { ...j.scenario, name: "", junction_name: "" } })) });
  return strip(a) === strip(b);
}

/** Throttled to ~4 Hz (called from the shared clock on every frame); force=true repaints now. */
function uiTick(force) {
  const now = performance.now();
  if (!force && now - ws.lastUi < 250) return;
  ws.lastUi = now;
  const a = ws.cores.baseline, b = state.compare ? ws.cores.proposed : null;
  if (!a) { syncBar(); return; }
  const sa = a.stats(), sb = b ? b.stats() : null;
  $("sim-clock").textContent = formatClock(sa.simTime);
  const shown = (pane) => (state.split ? pane : state.active);
  paintStrip("baseline", shown("baseline"), shown("baseline") === "baseline" || !sb ? sa : sb);
  if (state.split && sb) paintStrip("proposed", "proposed", sb);
  if (sb) renderHeadline(designHeadline(sa, sb, { identical: sameDesign() }));
  syncBar();
}

function renderHeadline(hl) {
  const el = $("headline");
  el.hidden = !state.compare;
  el.className = `headline ${hl.kind}`;
  el.style.setProperty("--p", String(hl.progress));
  const sig = `${hl.kind}|${hl.text}`;
  if (el.dataset.sig === sig) return;
  el.dataset.sig = sig;
  const kids = [h("span", { className: "hl-k", text: "B vs A" }), h("strong", { className: "hl-t", text: hl.text })];
  if (hl.ready) kids.push(h("span", { className: "hl-sub", text: "Queue = vehicles waiting on the arms; delay = average per vehicle. Same random traffic in both." }));
  el.replaceChildren(...kids);
}

/* ---------- single vs compare mode ---------- */
/** Sync the DOM with state.compare: tabs, split toggle, headline and Compare button only exist in compare mode. */
function applyMode() {
  state.compare = state.compare && !!state.scenarios.proposed;
  if (!state.compare) { state.scenarios.proposed = null; state.active = "baseline"; state.split = false; }
  $("workspace").dataset.mode = state.compare ? "compare" : "single";
  document.querySelectorAll(".only-compare").forEach((el) => { el.hidden = !state.compare; });
  document.querySelectorAll(".only-single").forEach((el) => { el.hidden = state.compare; });
  $("split-toggle").checked = state.split;
  $("ws-maps").dataset.split = state.split ? "1" : "0";
  $("pane-proposed").hidden = !state.split;
  $("metrics-proposed").hidden = !state.split;
  if (!state.compare) $("headline").hidden = true;
  $("numbers-sub").textContent = state.compare ? "delay, v/c and level of service for both options" : "delay, v/c and level of service";
  $("numbers-hint").textContent = state.compare
    ? "Press Compare Option A vs B under the map to run the analytic engine (HCM delay, Webster timing, IRC saturation flow) on both options."
    : "Run the analytic engine (HCM delay, Webster timing, IRC saturation flow) on your design.";
  $("compare-btn").textContent = "Compare Option A vs B";
  $("editing-label").textContent = state.compare
    ? `Editing ${DESIGN_LABEL[state.active]}. Changes here update the map and the simulation.`
    : "Editing the current design. Changes here update the map and the simulation.";
}

/** "+ Compare with another option": Option B = a deep copy of A, then edit B. */
function enableCompare(restore = null) {
  const a = state.networks.baseline;
  if (!a || state.compare) return;
  const p = restore || NE.cloneNetwork(a);
  if (!restore) for (const j of p.junctions) j.scenario.name = "Option B";
  state.compare = true;
  state.networks.proposed = p;
  state.comparison = null; state.stale = false; state.compared = null;
  $("numbers").classList.remove("is-stale");
  ensureCores();
  if (ws.cores.proposed) ws.cores.proposed.flush();
  applyMode();
  renderResults();
  setTab("proposed");
  save(); updateButtons(); updateBadge(); uiTick(true);
  toast(restore ? "Option B restored." : "Option B is a copy of Option A. Edit it on the map to try your idea.", { kind: "ok", key: "status" });
}
/** "x Remove option B": back to a single design. Offers Undo. */
function disableCompare() {
  if (!state.compare) return;
  const removed = state.networks.proposed;
  state.compare = false;
  state.networks.proposed = null;
  state.active = "baseline"; state.split = false;
  state.comparison = null; state.stale = false; state.compared = null;
  $("numbers").classList.remove("is-stale");
  for (const e of [ws.editors.proposed]) { if (e && e.select) { try { e.select(null); } catch { /* ignore */ } } }
  ensureCores();
  applyMode();
  renderResults();
  setTab("baseline");
  for (const m of Object.values(ws.maps)) m && m.invalidateSize({ animate: false });
  save(); updateButtons(); updateBadge(); uiTick(true);
  toast("Option B removed.", { kind: "info", key: "status", actions: [{ label: "Undo", onClick: () => enableCompare(removed) }] });
}

/* ---------- scenario loading ---------- */
function installScenario(sc, opts = {}) { return installNetwork(NE.scenarioToNetwork(sc), { ...opts, scenario: sc }); }
/** Replace the whole work with a network (a found junction, a template, an import): one design, junction J1 active. */
function installNetwork(net, { note = "", nearby = false } = {}) {
  closeDraw();
  PG.migrateNetwork(net);   // a found junction or template that has no explicit groups gets them once (a no-op otherwise)
  for (const j of net.junctions) {
    j.scenario.movements = j.scenario.movements || [];
    if (j.scenario.lat == null || j.scenario.lon == null) {
      const p = state.pin || { lat: DEFAULT_CENTRE[0], lon: DEFAULT_CENTRE[1] };
      j.scenario.lat = p.lat; j.scenario.lon = p.lon;
    }
  }
  let filled = false;
  for (const j of net.junctions) filled = ensureTraffic(j.scenario) || filled;
  if (filled) NE.syncFromVolumes(net);
  state.comparison = null; state.stale = false; state.compared = null;
  $("numbers").classList.remove("is-stale");
  state.networks.baseline = net;
  state.networks.proposed = null; state.compare = false; state.split = false;  // a fresh junction starts as a single design
  state.active = "baseline";
  state.activeJ = net.junctions[0].id;
  const sc = net.junctions[0].scenario;
  if (ws.pinMarker && ws.maps.baseline) { ws.maps.baseline.removeLayer(ws.pinMarker); ws.pinMarker = null; }
  state.pin = { lat: sc.lat, lon: sc.lon };
  $("pin-info").textContent = `Junction at ${sc.lat.toFixed(6)}, ${sc.lon.toFixed(6)}`;
  ensureCores();
  if (ws.cores.baseline) { ws.cores.baseline.setTwoWheelerShare(null); ws.cores.baseline.flush(); }
  applyMode();
  save(); updateButtons(); updateBadge();
  renderAll();
  mountPane("baseline"); mountPane("proposed");
  for (const p of ["baseline", "proposed"]) { const ed = ws.editors[p]; if (ed) { try { ed.select(null); ed.resetHistory && ed.resetHistory(); } catch { /* ignore */ } } }
  refreshEditors();
  refreshNetworkChrome();
  fitMaps();
  uiTick(true);
  if (!nearby) showNearbyBar(null);
  if (filled && note) toast(`${note} Volumes are estimated for the road class: enter counts under Traffic.`, { kind: "ok", key: "status" });
  else if (note) toast(note, { kind: "ok", key: "status" });
  return net;
}

async function guarded(label, fn) {
  if (label) toast(label, { kind: "busy", key: "status" });
  try { await fn(); } catch (e) { toast(e.message || String(e), { kind: "error", key: "status" }); return false; }
  return true;
}

/** What Start fresh and the New menu's start-over flows would throw away, as one line (see logic.js freshSummary). */
function lossSummary() {
  return freshSummary(state.networks, { compare: state.compare, overlay: !!(ws.overlay.baseline || ws.overlay.proposed || ws.overlayFile) });
}
/** The Start fresh dialog. Resolves "save" (download the export first), "nosave", or null (cancelled). Save is the default button. */
function freshDialog({ title = "Start fresh?", lead = "This clears everything and shows an empty map. What will be lost:", save = "Save and start fresh", nosave = "Start fresh without saving" } = {}) {
  const dlg = $("fresh-dlg");
  const sum = lossSummary();
  if (!dlg || !dlg.showModal) return Promise.resolve(window.confirm(`${title}\n${sum}`) ? "save" : null);
  $("fresh-title").textContent = title;
  $("fresh-lead").textContent = lead;
  $("fresh-summary").textContent = sum || "Nothing yet.";
  $("fresh-save").textContent = save;
  $("fresh-nosave").textContent = nosave;
  $("fresh-save").disabled = !state.networks.baseline;
  dlg.returnValue = "cancel";
  return new Promise((resolve) => {
    dlg.addEventListener("close", () => resolve(["save", "nosave"].includes(dlg.returnValue) ? dlg.returnValue : null), { once: true });
    dlg.showModal();
    ($("fresh-save").disabled ? $("fresh-nosave") : $("fresh-save")).focus();
  });
}

/** Ask whether to save the current work, then run `fn`. No prompt when there is nothing to lose. Save is the default choice. */
async function startOver(fn, { title = "Start something new?", lead = "Your current work will be replaced. What will be lost:", ok = "Save and continue", skip = "Continue without saving" } = {}) {
  if (state.scenarios.baseline) {
    const choice = await freshDialog({ title, lead, save: ok, nosave: skip });
    if (!choice) return false;
    if (choice === "save") onExport({ quiet: true });
  }
  await fn();
  return true;
}

/** Wipe everything: designs, junctions, links, objects, image overlays, the autosave, banners, results and the undo history. */
function clearEverything({ fresh = false } = {}) {
  stopPick(); closeMenus(); closeDraw();
  try {
    localStorage.removeItem(STORE_KEY);
    if (fresh) localStorage.setItem(FRESH_KEY, "1");
  } catch { /* ignore */ }
  for (const p of ["baseline", "proposed"]) { const o = ws.overlay[p]; if (o && o.remove) { try { o.remove(); } catch { /* ignore */ } } ws.overlay[p] = null; }
  ws.overlayFile = null;
  destroyCores();
  for (const p of ["baseline", "proposed"]) { if (ws.editors[p] && ws.editors[p].destroy) { try { ws.editors[p].destroy(); } catch { /* ignore */ } } ws.editors[p] = null; }
  if (ws.pinMarker && ws.maps.baseline) { ws.maps.baseline.removeLayer(ws.pinMarker); ws.pinMarker = null; }
  state.networks = { baseline: null, proposed: null }; state.activeJ = "J1";
  if (ws.tools) ws.tools.setNetwork(null, null);
  state.compare = false; state.split = false; state.pin = null;
  state.comparison = null; state.active = "baseline"; state.compared = null; state.stale = false;
  splitSel = null;
  $("numbers").classList.remove("is-stale");
  $("toasts").replaceChildren();
  $("candidates").hidden = true; $("headline").hidden = true; showNearbyBar(null);
  applyMode();
  renderAll(); refreshNetworkChrome(); renderSplitPanel();
  $("pin-info").textContent = "No junction yet.";
  for (const m of Object.values(ws.maps)) if (m) { m.invalidateSize({ animate: false }); if (fresh) m.setView(NEUTRAL_VIEW.centre, NEUTRAL_VIEW.zoom, { animate: false }); }
}
/** The Start fresh button: ask, optionally download the export, then clear. */
async function onStartFresh() {
  stopPick();
  const choice = await freshDialog();
  if (!choice) return;
  if (choice === "save") onExport({ quiet: true });
  clearEverything({ fresh: true });
  toast(choice === "save" ? "Saved imvt-scenarios.json and started fresh." : "Started fresh.", { kind: "ok", key: "status" });
}

/* ---------- Go / pick / find ---------- */
async function onGo(ev) {
  ev.preventDefault();
  const text = $("locate-input").value.trim();
  if (!text) { toast("Paste a map link or type latitude, longitude first.", { kind: "error", key: "status" }); $("locate-input").focus(); return; }
  stopPick();
  let pt = parseLatLon(text);
  if (!pt) {
    $("go-btn").disabled = true;
    try {
      toast("Locating...", { kind: "busy", key: "status" });
      pt = await api.locate(text);
    } catch (e) {
      toast(e.message || "Could not read that link or coordinates.", { kind: "error", key: "status" });
      return;
    } finally { $("go-btn").disabled = false; }
  }
  setPin(pt.lat, pt.lon, true);
  await findAt(pt.lat, pt.lon);
}

function startPick() {
  state.pick = true;
  if (ws.maps.baseline) ws.maps.baseline.getContainer().classList.add("picking");
  toast("Click the map where the junction is.", { kind: "info", key: "pick", sticky: true, actions: [{ label: "Cancel", onClick: stopPick }] });
}
function stopPick() {
  if (!state.pick) return;
  state.pick = false;
  if (ws.maps.baseline) ws.maps.baseline.getContainer().classList.remove("picking");
  document.querySelectorAll('.toast[data-key="pick"]').forEach((n) => n.remove());
}
/** A spot was chosen on the map: confirm replacing current work (and export it), then Find junction there. */
async function runPick(lat, lon) {
  lat = Number(lat.toFixed(6)); lon = Number(lon.toFixed(6));
  await startOver(async () => { setPin(lat, lon, false); await findAt(lat, lon); },
    { title: "Find a junction here?", lead: "The junction found at this spot replaces your current work. What will be lost:", ok: "Save and find", skip: "Find without saving" });
}

let finding = false;
async function findAt(lat, lon) {
  if (finding) return;
  finding = true;
  try {
    toast("Fetching the junction from OpenStreetMap...", { kind: "busy", key: "status" });
    const [scRes, candRes] = await Promise.allSettled([api.junction(lat, lon), api.junctions(lat, lon, 400)]);
    if (scRes.status === "rejected") { findFailed(scRes.reason, lat, lon); return; }
    const sc = scRes.value;
    installScenario(sc, { note: `Loaded ${sc.junction_name || "junction"} with ${sc.approaches.length} approaches.` });
    showCandidates(candRes.status === "fulfilled" ? candRes.value : [], sc);
    showNearbyBar(sc);
  } finally { finding = false; }
}
function findFailed(err, lat, lon) {
  const blank = () => onBlank(4, { at: { lat, lon } });
  if (err && err.code === "no_junction" && err.fallback && err.fallback.approaches) {
    toast("No clear junction found here.", { kind: "info", key: "status", actions: [
      { label: "Use suggested layout", onClick: () => { const fb = err.fallback; fb.lat = lat; fb.lon = lon; installScenario(fb, { note: "Suggested layout loaded. Check the lanes on site." }); $("candidates").hidden = true; } },
      { label: "Use blank", onClick: blank },
    ] });
  } else if (err && (err.code === "map_server_unavailable" || err.network || (err.status >= 500))) {
    toast("Couldn't reach the map server.", { kind: "error", key: "status", actions: [
      { label: "Try again", onClick: () => findAt(lat, lon) },
      { label: "Use blank here", onClick: blank },
    ] });
  } else {
    toast((err && err.message) || "Could not find a junction there.", { kind: "error", key: "status", actions: [{ label: "Use blank here", onClick: blank }] });
  }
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
    showNearbyBar(sc);
  });
}

async function onBlank(arms, { demo = false, at = null } = {}) {
  await guarded("Loading template...", async () => {
    const sc = await api.template(arms);
    const p = at || state.pin;
    if (p) { sc.lat = p.lat; sc.lon = p.lon; }
    $("candidates").hidden = true;
    installScenario(sc, { note: demo ? "" : `Blank ${arms}-arm template loaded.` });
    if (demo) toast("Demo junction. Edit it on the map, or paste a map link and press Go.", { kind: "ok", key: "status" });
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
    isNetKey(state.active) ? h("p", { className: "hint net-ed", text: `Editing junction ${junctionOfDesign(state.active).id}. Pick another junction above the map.` }) : null,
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

/* ---------- v0.10 signal plan view (Map | Signal plan switch) ---------- */
const signalUI = { view: null, mode: "map" };
function ensureSignalView() {
  if (signalUI.view) return signalUI.view;
  const host = $("signal-plan");
  if (!host) return null;
  signalUI.view = createSignalPlan({
    host,
    getScenario: () => cur(),
    getJunctionId: () => (junctionOfDesign(state.active) ? junctionOfDesign(state.active).id : state.activeJ),
    getDesignLabel: () => (state.compare ? DESIGN_LABEL[state.active] : ""),
    onChange: () => touch(),
    confirmFn: confirmDialog,
    makeSignal: () => { const sc = cur(); if (!sc) return; sc.control.type = "signal"; if (!sc.control.phases.length) applySignalPreset(sc, "opposite"); touch(); signalRefresh(true); },
  });
  return signalUI.view;
}
function signalRefresh(force = false) {
  if (signalUI.mode !== "plan") return;
  const v = ensureSignalView();
  if (v) force ? v.render() : v.refresh();
}
function setView(mode) {
  signalUI.mode = mode === "plan" ? "plan" : "map";
  const plan = signalUI.mode === "plan";
  const stage = document.querySelector("#workspace-card .stage");
  if ($("signal-plan")) $("signal-plan").hidden = !plan;
  if (stage) stage.hidden = plan;
  for (const b of document.querySelectorAll("#view-switch button")) b.setAttribute("aria-pressed", b.dataset.view === signalUI.mode ? "true" : "false");
  if (plan) signalRefresh(true);
  else window.dispatchEvent(new Event("resize"));   // the map was hidden: let it re-measure
}

function updatePreview() {
  signalRefresh();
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

/** Compact "Lane changes" cell of the advanced table: how many, per direction ("-" when none). */
function laneChangeCountText(a) {
  const list = Array.isArray(a.lane_changes) ? a.lane_changes : [];
  if (!list.length) return "-";
  const nIn = list.filter((c) => c.direction === "in").length, nOut = list.length - nIn;
  return [nIn ? `${nIn} in` : "", nOut ? `${nOut} out` : ""].filter(Boolean).join(", ");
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
      h("td", {}, numField(`Drawn arm length in metres, approach ${a.id}`, a.length_m ?? 120, (v) => { a.length_m = Math.max(40, Math.min(2000, Math.round(v))); touch(); }, { min: 40, max: 2000, step: 10 })),
      h("td", { className: "lc-count", title: "Edit lane changes on the map (select the road)" }, laneChangeCountText(a)),   // v0.11 (read only)
      h("td", {}, checkbox(`Free left (slip lane), approach ${a.id}`, a.free_left, (v) => { a.free_left = v; touch(); renderEditor(); })),
      h("td", {}, checkbox(`Exit only, approach ${a.id}`, a.exit_only, (v) => { a.exit_only = v; if (v) a.lanes = 0; touch(); renderEditor(); })),
    ));
  });
  return h("section", {},
    h("h3", { text: "Approaches" }),
    h("div", { className: "table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, ...["ID", "Dir.", "Name", "Entry lanes", "Exit lanes", "Width (m)", "Median (m)", "Length (m)", "Lane changes", "Free left", "Exit only"].map((t) => h("th", { scope: "col", text: t })))),
      body)));
}

function sourceBadge(estimated) {
  return h("span", { className: "src-badge " + (estimated ? "est" : "cnt"), text: estimated ? "estimated" : "counted" });
}

/** Advanced table: percentage per parallel destination road ("-" when the turn has only one road to go to). */
function splitCell(s, from, turn, label) {
  const info = splitSummary(s, from, turn);
  if (!info) return "-";
  const shares = new Map(info.dests.map((d) => [d.to, d.share]));
  const wrap = h("span", { className: "split-inputs" });
  const auto = h("button", { type: "button", className: "split-auto", text: "Auto", title: "Share by exit lanes", disabled: info.auto });
  const inputs = new Map();
  for (const id of info.cands) {
    const inp = h("input", { type: "number", min: 0, max: 100, step: 1, value: Math.round((shares.get(id) || 0) * 100), "aria-label": `${label} to ${id}, percent` });
    inputs.set(id, inp);
    inp.addEventListener("change", () => {
      const cur = info.cands.map((to) => ({ to, share: shares.get(to) || 0 }));
      const next = rebalance(cur, id, Number(inp.value));
      for (const [to, w] of Object.entries(next)) { shares.set(to, w / 100); inputs.get(to).value = Math.round(w); }
      setMovementSplit(s, from, turn, next); auto.disabled = false; touch();
    });
    wrap.append(h("label", { className: "split-in" }, h("span", { text: id }), inp));
  }
  auto.addEventListener("click", () => { setMovementSplit(s, from, turn, null); touch(); renderEditor(); });
  wrap.append(auto);
  return wrap;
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
    const derived = hasLinks(state.active);
    if (!r.allowed || derived) vol.disabled = true;
    if (derived) vol.title = "Worked out from the entry volumes and turn percentages (see Traffic)";
    tr.append(
      h("th", { scope: "row", text: r.from_approach }),
      h("td", { text: TURN_LABELS[r.turn] }),
      h("td", {}, vol),
      h("td", { className: "src" }, r.allowed ? sourceBadge(est) : ""),
      h("td", {}, checkbox(`Allowed, ${label}`, r.allowed, (v) => { upsertMovement(s, r.from_approach, r.turn, v ? { allowed: true } : { allowed: false, volume_vph: 0 }); pruneAndFixPhases(s); touch(); renderEditor(); })),
      h("td", {}, checkbox(`Flyover or underpass, ${label}`, r.grade_separated, (v) => { upsertMovement(s, r.from_approach, r.turn, { grade_separated: v }); touch(); renderEditor(); })),
      h("td", { className: "split-cell" }, r.allowed ? splitCell(s, r.from_approach, r.turn, label) : "-"),
    );
    body.append(tr);
  }
  return h("section", {},
    h("h3", { id: "volumes", tabindex: "-1", text: "Movements (veh/h)" }),
    h("p", { className: "hint", text: hasLinks(state.active)
      ? "These volumes are worked out from the entry volumes and turn percentages under Traffic, so what leaves one junction arrives at the next. Un-tick Allowed to ban a turn."
      : "Enter counted volumes from your survey: rows marked estimated are typical values for the road class. Un-tick Allowed to ban a turn. Flyover movements bypass the junction." }),
    h("div", { className: "table-wrap" }, h("table", {},
      h("thead", {}, h("tr", {}, ...["From", "Turn", "Volume (veh/h)", "Source", "Allowed", "Flyover", "Split (%)"].map((t) => h("th", { scope: "col", text: t })))),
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
    // v0.10: the phases are edited in the Signal plan view; this is a read-only summary with a link to it
    const summary = h("ol", { className: "phase-summary" });
    c.phases.forEach((p, i) => summary.append(h("li", { text: `${signalPhaseLabel(p, i)} \u00B7 ${p.green_s} s green: ${p.movements.length ? p.movements.map((r) => signalMoveLabel(s, r)).join(", ") : "all red"}` })));
    sec.append(summary,
      h("button", { type: "button", id: "edit-in-signal-plan", text: "Edit in Signal plan", onclick: () => { setView("plan"); const b = $("signal-plan"); if (b) b.scrollIntoView({ block: "start" }); } }),
      h("div", { id: "phase-problems", "aria-live": "polite" }));
  } else if (c.type === "roundabout") {
    sec.append(h("div", { className: "field-grid" },
      field("Diameter (m)", numField("Roundabout diameter metres", c.inscribed_diameter_m, (v) => { c.inscribed_diameter_m = v; touch(); }, { min: 10, max: 200, step: 1 })),
      field("Circulating lanes", numField("Circulating lanes", c.circulating_lanes, (v) => { c.circulating_lanes = Math.round(v); touch(); }, { min: 1, max: 4, step: 1 }))),
      h("p", { className: "hint", text: "Outer edge of the ring. On the map, drag the white handle on the ring (or use the Control menu, which can also fit the ring to the real one in OpenStreetMap)." }));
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
const cleanCopy = (sc) => { const c = cloneScenario(sc); for (const m of c.movements) if (!m.allowed) m.volume_vph = 0; return c; };
const validateNet = (net, label) => net.junctions.flatMap((j) => validateScenario(j.scenario).map((p) => `${label}${net.junctions.length > 1 ? ` ${j.id}` : ""}: ${p}`));
const anyNet = () => isNetKey("baseline") || isNetKey("proposed");

async function onCompare() {
  const { baseline, proposed } = state.networks;
  if (!baseline || !proposed || !state.compare) return;
  const problems = [...validateNet(baseline, "Option A"), ...validateNet(proposed, "Option B")];
  if (problems.length) { toast(problems.join(" "), { kind: "error", key: "status" }); return; }
  $("compare-btn").disabled = true;
  $("numbers").open = true;
  const ok = await guarded("Evaluating both options...", async () => {
    const A = NE.cleanNetwork(baseline), B = NE.cleanNetwork(proposed);
    const asNet = anyNet();
    const cmp = asNet ? await api.networkCompare(A, B, state.engine)
      : await api.compare(A.junctions[0].scenario, B.junctions[0].scenario, state.engine);
    cmp.network = asNet;
    state.comparison = cmp; state.stale = false; $("numbers").classList.remove("is-stale");
    state.compared = { baseline: A, proposed: B };
    resultJ = defaultResultJunction();
    renderResults();
    toast("Comparison complete.", { kind: "ok", key: "status" });
    announceDroppedDemand();
    $("results").scrollIntoView({ behavior: "auto", block: "start" });
  });
  updateButtons();
  return ok;
}

/** Single design: evaluate only (no Option B). The result has the same shape as a comparison with proposed = null. */
async function onEvaluate() {
  const net = state.networks.baseline;
  if (!net || state.compare) return;
  const problems = validateNet(net, "Design");
  if (problems.length) { toast(problems.join(" "), { kind: "error", key: "status" }); return; }
  $("evaluate-btn").disabled = true;
  $("numbers").open = true;
  const ok = await guarded("Evaluating the design...", async () => {
    const A = NE.cleanNetwork(net);
    const asNet = net.junctions.length > 1;
    const res = asNet ? await api.networkEvaluate(A, state.engine) : await api.evaluate(A.junctions[0].scenario, state.engine);
    state.comparison = { single: true, network: asNet, baseline: res, proposed: null, summary: null };
    state.stale = false; $("numbers").classList.remove("is-stale");
    state.compared = { baseline: A, proposed: null };
    resultJ = defaultResultJunction();
    renderResults();
    toast("Numbers ready.", { kind: "ok", key: "status" });
    announceDroppedDemand();
    $("results").scrollIntoView({ behavior: "auto", block: "start" });
  });
  updateButtons();
  return ok;
}

function metricCard(title, baseTxt, propTxt, delta, up) {
  if (propTxt == null) { // single design: one value, no comparison
    return h("div", { className: "card" }, h("h4", { text: title }),
      h("div", { className: "pair" }, h("span", { className: "val", text: baseTxt })));
  }
  return h("div", { className: "card" },
    h("h4", { text: title }),
    h("div", { className: "pair" },
      h("span", { className: "val", "aria-label": "Option A", text: baseTxt }),
      h("span", { className: "arrow", "aria-hidden": "true", text: "→" }),
      h("span", { className: "val prop", "aria-label": "Option B", text: propTxt })),
    h("div", { className: `delta ${delta.direction} ${up}`, text: delta.text }));
}
/** "Avg delay · buses" and "Avg delay · other traffic" cards (v0.10), only when the results have buses. */
function busCards(b, p) {
  if (!designHasBusLane("baseline") && !designHasBusLane("proposed")) return [];
  if (!Number.isFinite(b.bus_delay_s) && !(p && Number.isFinite(p.bus_delay_s))) return [];
  const one = (title, key, cls) => {
    const bv = b[key], pv = p ? p[key] : null;
    const fmt = (x) => (Number.isFinite(x) ? `${f1(x)} s` : "n/a");
    const card = p ? metricCard(title, fmt(bv), fmt(pv), formatDelta((pv ?? 0) - (bv ?? 0), { unit: "s" }), dirOf((pv ?? 0) - (bv ?? 0))) : metricCard(title, fmt(bv));
    card.classList.add("bus-card-metric", cls);
    card.dataset.metric = key;
    return card;
  };
  return [one("Avg delay \u00b7 buses", "bus_delay_s", "bus"), one("Avg delay \u00b7 other traffic", "other_delay_s", "other")];
}
const dirOf = (d) => (d > 0 ? "up" : d < 0 ? "down" : "same");
const f1 = (n) => (Number.isFinite(n) ? n.toFixed(1) : "n/a");

function renderResults(keepTab = null) {
  const box = $("results");
  const cmp = state.comparison;
  box.replaceChildren();
  if (!cmp) { box.hidden = true; renderPicker(); return; }
  box.hidden = false;
  renderPicker();  // v0.13: the chips carry the dropped-demand badge
  const b = cmp.baseline, p = cmp.proposed;
  const netRes = !!cmp.network;
  if (netRes && !(state.compared && state.compared.baseline.junctions.some((j) => j.id === resultJ))) resultJ = defaultResultJunction();
  const bj = netRes ? b.junctions[resultJ] : b;
  const pj = netRes ? (p && p.junctions[resultJ]) || null : p;
  const staleBanner = h("div", { id: "stale-banner", className: "problem", role: "status", hidden: !state.stale, text: `Inputs changed — re-run ${p ? "Compare" : "the numbers"} to update these numbers.` });
  if (!p) {
    box.append(h("h2", { text: "Results: current design" }), staleBanner,
      h("div", { className: "cards" },
        metricCard("Average delay", `${f1(b.avg_delay_s)} s`),
        metricCard("Level of service", b.los),
        metricCard("Worst v/c", b.worst_v_c.toFixed(2)),
        metricCard("Total delay", `${f1(b.total_delay_veh_h)} veh-h`),
        metricCard("Throughput", `${Math.round(b.throughput_vph)} veh/h`),
        ...busCards(b, null)));
  } else {
    const dDelay = p.avg_delay_s - b.avg_delay_s;
    const dVC = p.worst_v_c - b.worst_v_c;
    const dTot = p.total_delay_veh_h - b.total_delay_veh_h;
    const dThr = p.throughput_vph - b.throughput_vph;
    box.append(h("h2", { text: "Results: Option A vs Option B" }), staleBanner,
      h("p", { className: "summary-sentence", text: cmp.summary }),
      h("div", { className: "cards" },
        metricCard("Average delay", `${f1(b.avg_delay_s)} s`, `${f1(p.avg_delay_s)} s`, formatDelta(dDelay, { unit: "s", pct: cmp.delta_avg_delay_pct }), dirOf(dDelay)),
        metricCard("Level of service", b.los, p.los, losDelta(b.los, p.los), dirOf(p.los.charCodeAt(0) - b.los.charCodeAt(0))),
        metricCard("Worst v/c", b.worst_v_c.toFixed(2), p.worst_v_c.toFixed(2), formatDelta(dVC, { digits: 2 }), dirOf(dVC)),
        metricCard("Total delay", `${f1(b.total_delay_veh_h)} veh-h`, `${f1(p.total_delay_veh_h)} veh-h`, formatDelta(dTot, { unit: "veh-h" }), dirOf(dTot)),
        metricCard("Throughput", `${Math.round(b.throughput_vph)} veh/h`, `${Math.round(p.throughput_vph)} veh/h`, formatDelta(dThr, { digits: 0, unit: "veh/h", higherIsBetter: true }), dirOf(dThr)),
        ...busCards(b, p),
      ));
  }

  const summary = h("div", { className: "rpanel", role: "tabpanel", id: "rpanel-summary", "aria-labelledby": "rtab-summary" });
  const where = netRes ? ` at ${resultJ}` : "";
  if (netRes) box.append(resultJunctionPicker());
  const dropNote = droppedNote(netRes ? resultJ : (state.compared ? state.compared.baseline.junctions[0].id : "J1"));
  if (dropNote) summary.append(dropNote);
  if (bj) {
    summary.append(h("h3", { text: `Average delay per approach${where} (s)` }), delayChart(bj, pj));
    summary.append(h("h3", { text: `Per-movement results${where}` }), movementTable(bj, pj));
  }
  const warns = [...(b.warnings || []).map((w) => (p ? `Option A: ${w}` : w)), ...((p && p.warnings) || []).map((w) => `Option B: ${w}`)];
  if (warns.length) {
    summary.append(h("h3", { text: "Warnings" }), h("ul", { className: "warnings" }, warns.map((w) => h("li", { text: w }))));
  }
  const notes = [...(b.notes || []), ...((p && p.notes) || [])];
  if (netRes && notes.length) summary.append(h("h3", { text: "Notes" }), h("ul", { className: "warnings" }, notes.map((w) => h("li", { text: w }))));
  summary.append(h("p", { className: "hint", text: `Engine: ${b.engine}. Planning-level estimate; verify with real counts and a site visit.` }));

  const panels = { summary };
  const TABS = netRes ? [...RESULT_TABS, ["links", "Links"]] : RESULT_TABS;
  for (const [key, label] of TABS.slice(1)) {
    panels[key] = h("div", { className: "rpanel", role: "tabpanel", id: `rpanel-${key}`, "aria-labelledby": `rtab-${key}`, hidden: true },
      h("p", { className: "hint", text: `Loading ${label.toLowerCase()}...` }));
  }
  const tabBtns = TABS.map(([key, label]) => h("button", {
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
      const build = { flow: buildFlowPanel, junction: buildJunctionPanel, links: buildLinksPanel }[key];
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
  if (keepTab && keepTab !== "summary" && panels[keepTab]) select(keepTab); else resultTab = "summary";
}

/* ---------- network results: junction picker + Links table ---------- */
let resultJ = "J1";
const defaultResultJunction = () => {
  const ids = state.compared ? state.compared.baseline.junctions.map((j) => j.id) : [];
  return ids.includes(state.activeJ) ? state.activeJ : ids[0] || "J1";
};
function resultJunctionPicker() {
  const ids = state.compared.baseline.junctions.map((j) => j.id);
  return h("div", { className: "rj-picker", role: "group", "aria-label": "Junction shown in Summary, Flow diagram and Junction" },
    h("span", { className: "rj-lbl", text: "Junction" }),
    ...ids.map((id) => h("span", { className: "rj-wrap" },
      h("button", { type: "button", className: `jchip-main rj${id === resultJ ? " on" : ""}`, "data-rj": id, "aria-pressed": id === resultJ ? "true" : "false", text: id,
        onclick: () => { resultJ = id; renderResults(resultTab); } }),
      (droppedDemand()[id] || []).length ? h("span", { className: "jchip-warn static", role: "img", "aria-label": `${id} has demand with nowhere to go`, text: "!" }) : null)));
}
async function buildLinksPanel(panel) {
  const cmp = state.comparison, b = cmp.baseline, p = cmp.proposed;
  const net = state.compared.baseline;
  const find = (r, id) => (r && r.links || []).find((l) => l.id === id);
  const ids = [...new Set([...(b.links || []).map((l) => l.id), ...((p && p.links) || []).map((l) => l.id)])];
  const cell = (r, l, ab) => {
    if (!l) return h("td", { className: "num", text: "-" });
    const q = ab ? l.queue_ab_m : l.queue_ba_m, v = ab ? l.volume_ab_vph : l.volume_ba_vph, sp = ab ? l.spillback_ab : l.spillback_ba;
    return h("td", { className: `num${sp ? " spill" : ""}`, title: sp ? "Queue reaches the upstream junction" : "" }, `${fmtInt(v)} veh/h \u00b7 ${Math.round(q)} m`, sp ? h("span", { className: "spill-flag", text: " spillback" }) : null);
  };
  const rows = ids.map((id) => {
    const lb = find(b, id), lp = find(p, id), ln = net.links.find((l) => l.id === id);
    const dir = (ab) => (ln ? (ab ? `${ln.a.junction} \u2192 ${ln.b.junction}` : `${ln.b.junction} \u2192 ${ln.a.junction}`) : ab ? "A \u2192 B" : "B \u2192 A");
    return [true, false].map((ab) => h("tr", { "data-link": id, "data-dir": ab ? "ab" : "ba" },
      h("th", { scope: "row", text: ab ? id : "" }), h("td", { text: dir(ab) }),
      h("td", { className: "num", text: ab && (lb || lp) ? `${Math.round((lb || lp).length_m)} m` : "" }),
      cell(b, lb, ab), p ? cell(p, lp, ab) : null));
  }).flat();
  const heads = ["Link", "Direction", "Length", p ? "Option A: volume, queue" : "Volume, queue", ...(p ? ["Option B: volume, queue"] : [])];
  panel.replaceChildren(
    h("p", { className: "hint", text: "Traffic on each link road in each direction, and the queue at its downstream end. Spillback means the queue reaches back into the upstream junction." }),
    ids.length ? h("div", { className: "table-wrap" }, h("table", { className: "links-table" },
      h("thead", {}, h("tr", {}, ...heads.map((t) => h("th", { scope: "col", text: t })))), h("tbody", {}, ...rows)))
      : h("p", { className: "hint", text: "No link roads yet. Use Connect on the map to join two junctions." }));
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
  const pickSc = (n) => (n ? (n.junctions.find((j) => j.id === resultJ) || n.junctions[0]).scenario : null);
  const pickRes = (r) => (cmp.network ? (r && r.junctions[resultJ]) : r);
  const out = [[cmp.proposed ? "Option A" : "Current design", pickSc(sc.baseline), pickRes(cmp.baseline), "baseline"]];
  if (cmp.proposed && pickRes(cmp.proposed)) out.push(["Option B", pickSc(sc.proposed), pickRes(cmp.proposed), "proposed"]);
  return out;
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
  for (const a of [...b.approaches, ...(p ? p.approaches : [])]) if (!ids.includes(a.approach)) ids.push(a.approach);
  const get = (res, id) => res && res.approaches.find((a) => a.approach === id);
  const max = Math.max(1, ...ids.flatMap((id) => [get(b, id)?.delay_s ?? 0, get(p, id)?.delay_s ?? 0]));
  const chart = h("div", { className: "chart", role: "img", "aria-label": p ? "Bar chart of average delay per approach, Option A and Option B" : "Bar chart of average delay per approach" });
  chart.append(p
    ? h("div", { className: "legend" },
      h("span", {}, h("i", { style: "background:#7d95a0" }), "Option A"),
      h("span", {}, h("i", { style: "background:var(--green)" }), "Option B (colour = LOS)"))
    : h("div", { className: "legend" }, h("span", {}, h("i", { style: "background:var(--green)" }), "Colour = level of service")));
  for (const id of ids) {
    const line = (res, cls, label) => {
      const a = get(res, id);
      const val = a ? a.delay_s : 0;
      const bar = h("div", { className: `bar ${cls} ${a ? losClass(a.los) : "none"}`, style: `width:${Math.max(0.5, (val / max) * 100)}%` });
      return h("div", { className: "bar-line" }, h("div", { className: "bar-track", title: label }, bar),
        h("span", { className: "bar-val", text: a ? `${val.toFixed(1)} s (${a.los})` : "n/a" }));
    };
    chart.append(h("div", { className: "chart-row" }, h("span", { className: "name", text: id }),
      h("div", {}, p ? line(b, "base", "Option A") : null, line(p || b, "prop", p ? "Option B" : "Current design"))));
  }
  return chart;
}

function losCell(m) {
  return m ? h("td", { className: `los-cell ${losClass(m.los)}`, text: m.los }) : h("td", { className: "los-cell", text: "-" });
}
function movementTable(b, p) {
  const body = h("tbody");
  for (const r of joinMovementResults(b, p || { movements: [] })) {
    const bm = r.base, pm = r.prop;
    const cells = [
      h("th", { scope: "row", text: r.from_approach }),
      h("td", { text: TURN_LABELS[r.turn] + ((bm || pm)?.to_approach ? ` → ${(pm || bm).to_approach}` : "") }),
      h("td", { className: "num", text: bm ? Math.round(bm.volume_vph) : "-" }),
      h("td", { className: "num", text: bm ? f1(bm.delay_s) : "-" }),
      h("td", { className: "num", text: bm ? bm.v_c.toFixed(2) : "-" }),
      losCell(bm)];
    if (p) cells.push(
      h("td", { className: "num", text: pm ? Math.round(pm.volume_vph) : "-" }),
      h("td", { className: "num", text: pm ? f1(pm.delay_s) : "-" }),
      h("td", { className: "num", text: pm ? pm.v_c.toFixed(2) : "-" }),
      losCell(pm));
    body.append(h("tr", {}, ...cells));
  }
  const heads = ["From", "Movement", "Vol", "Delay (s)", "v/c", "LOS", ...(p ? ["Vol", "Delay (s)", "v/c", "LOS"] : [])];
  return h("div", { className: "table-wrap" }, h("table", {},
    h("caption", { className: "sr-only", text: p ? "Per-movement results; first group Option A, second group Option B" : "Per-movement results" }),
    h("thead", {},
      p ? h("tr", {}, h("th", { colspan: 2 }), h("th", { colspan: 4, text: "Option A" }), h("th", { colspan: 4, text: "Option B" })) : null,
      h("tr", {}, ...heads.map((t) => h("th", { scope: "col", text: t })))),
    body));
}


/* =====================================================================================================================
   v0.14 draw roads: the editor (roadnet-editor/) keeps a RoadDrawing and compiles it to a Network that lands here
   ===================================================================================================================== */
let draw = null;
function drawEditor() {
  if (draw) return draw;
  draw = createRoadEditor({
    L, toast, mapWrap: $("map").parentElement, getMap: () => ws.maps.baseline,
    onDrawing: (d) => { state.drawing = d; save(); },
    onGuide: (g) => { state.drawGuide = g; },
    onNetwork: applyDrawnNetwork,
    // v0.16: the template road panel (map-editor.js) for the selected junction; its edits become per-road settings in the drawing
    createJunctionEditor: (map, getSc, setSc, extra) => (mods.mapEditor && mods.mapEditor.createMapEditor ? mods.mapEditor.createMapEditor(map, getSc, setSc, { L, drawn: true, cardParent: $("road-dock"), ...extra }) : null),
    confirm: (o) => confirmDialog(o),
    isPlaying: () => { const c = anyCore(); return !!(c && c.playing); },
    onTraffic: (id) => { setActiveJunction(id, { pan: false }); const t = $("traffic"); if (t) { t.open = true; renderTrafficIfOpen(); t.scrollIntoView({ block: "nearest" }); } },
    onStart: onDrawStart,
  });
  return draw;
}
function closeDraw() { if (draw && draw.isOpen()) draw.close(); state.drawing = null; }
let loadPrev = null;   // the stored network while a loaded drawing is recompiled: its inflows / turn % carry over
/** Open the editor on a drawing (or an empty one at `origin`). A loaded drawing is always recompiled and installed at once; `previous` is the stored network whose edits carry over. */
function openDraw({ drawing = null, origin = null, guide = state.drawGuide, emit = true, previous = null } = {}) {
  const map = ws.maps.baseline;
  if (!map) return;
  if (drawing) drawing = recentreDrawing(drawing);   // v0.14.1: an origin far from the roads (older default) is moved to the roads' centre
  const o = origin || (state.pin ? { lat: state.pin.lat, lon: state.pin.lon } : { lat: DEFAULT_CENTRE[0], lon: DEFAULT_CENTRE[1] });
  state.drawing = drawing || { version: 1, origin: o, roads: [], junctions: {}, inflows: {}, turns: {} };
  for (const p of ["baseline", "proposed"]) { const ed = ws.editors[p]; if (ed && ed.destroy) { try { ed.destroy(); } catch { /* ignore */ } } ws.editors[p] = null; }
  if (ws.tools) { ws.tools.setMode(null); ws.tools.setNetwork(null, null); }
  if (!drawing) map.setView([o.lat, o.lon], 18, { animate: false });
  loadPrev = previous;
  try { drawEditor().open({ drawing: state.drawing, guide, emit, previous }); } finally { loadPrev = null; }
  save();
}
async function onDrawStart(mode) {
  if (mode === "import") { stopPick(); startPick(); return; }
  const c = ws.maps.baseline ? ws.maps.baseline.getCenter() : null;
  const origin = c && ws.maps.baseline.getZoom() >= 14 ? { lat: c.lat, lon: c.lng } : (state.pin ? { lat: state.pin.lat, lon: state.pin.lon } : null);
  await startOver(() => { clearEverything({ fresh: true }); openDraw({ origin, guide: { on: mode === "trace", opacity: 0.4 } }); }, { title: "Start drawing roads?", lead: "Your current work will be replaced. What will be lost:" });
}
/** The compiled network of the drawing replaces Option A and goes through the normal network pipeline (sim, results, traffic panel, signal plan). */
function applyDrawnNetwork(net) {
  const prev = state.networks.baseline;
  if (!net || !net.junctions || !net.junctions.length) {
    if (prev) { state.networks = { baseline: null, proposed: null }; state.compare = false; state.split = false; destroyCores(); ws.tools && ws.tools.setNetwork(null, null); applyMode(); renderAll(); refreshNetworkChrome(); }
    save(); return;
  }
  PG.migrateNetwork(net);
  if (loadPrev) carryOver(net, loadPrev);
  const o = state.drawing.origin;
  let filled = false;
  for (const j of net.junctions) {
    j.scenario.movements = j.scenario.movements || [];
    if (j.scenario.lat == null || j.scenario.lon == null) { j.scenario.lat = o.lat; j.scenario.lon = o.lon; }
    // a drawn road has no counts yet: zero "estimated" volumes are filled with the road-class estimate (an entered inflow wins)
    if (!j.scenario.movements.some((m) => m.volume_vph > 0)) for (const m of j.scenario.movements) m.volume_source = null;
    filled = ensureTraffic(j.scenario) || filled;
  }
  if (filled) NE.syncFromVolumes(net);
  if (prev && prev.turns) for (const k of Object.keys(net.turns || {})) if (prev.turns[k]) net.turns[k] = prev.turns[k];   // turn % edited in the Traffic panel survive a redraw
  state.networks.baseline = net;
  if (!net.junctions.some((j) => j.id === state.activeJ)) state.activeJ = net.junctions[0].id;
  state.pin = { lat: o.lat, lon: o.lon };
  $("pin-info").textContent = `Drawn roads near ${o.lat.toFixed(6)}, ${o.lon.toFixed(6)}`;
  $("candidates").hidden = true; showNearbyBar(null);
  state.active = "baseline";
  networkChanged("baseline", { quiet: true });
  if (!prev) { renderAll(); startPlaying(); }
  uiTick(true);
}

/* ---------- import / export ---------- */
function onExport({ quiet = false } = {}) {
  if (!state.networks.baseline) { toast("Nothing to export yet.", { kind: "error", key: "status" }); return; }
  // v0.8 file: { version: 2, baseline: Network, proposed: Network|null } (import also reads the older scenario formats)
  const out = NE.exportNetworks(state.networks.baseline, state.compare ? state.networks.proposed : null);
  if (state.drawing) out.drawing = state.drawing;   // v0.14: the drawn roads travel with the file
  const blob = new Blob([JSON.stringify(out, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = h("a", { href: url, download: "imvt-scenarios.json" });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(quiet ? "Your previous work was exported as imvt-scenarios.json." : "Exported imvt-scenarios.json", { kind: "ok", key: "status" });
}
async function onImportFile(ev) {
  const file = ev.target.files[0];
  ev.target.value = "";
  if (!file) return;
  let obj, drawing = null;
  try {
    const raw = JSON.parse(await file.text());
    obj = NE.normalizeNetworkImport(raw);
    if (raw && raw.drawing && Array.isArray(raw.drawing.roads) && raw.drawing.origin) drawing = raw.drawing;
  } catch (e) {
    toast(`Import failed: ${e.message}`, { kind: "error", key: "status" });
    return;
  }
  const done = await installNetworks(obj, { dialog: { title: "Replace your current work?", lead: "The imported file replaces your current work. What will be lost:", ok: "Save and import", skip: "Import without saving" } });
  if (done && drawing) openDraw({ drawing, previous: state.networks.baseline });   // a file with a drawing reopens the editor and is rebuilt from the drawing
}

/**
 * Install a normalised { baseline, proposed } pair as the current work (shared by file import and the demo network).
 * `confirm`: ask first (startOver: offers to save current work); false when there is nothing to lose (first load).
 * `toastText`: replaces the default success toast. `play`: start the simulation afterwards.
 */
async function installNetworks(obj, { confirm = true, dialog = {}, toastText = null, play = false } = {}) {
  const run = () => {
    closeDraw();
    state.networks = { baseline: obj.baseline, proposed: obj.proposed };
    state.comparison = null; state.stale = false; state.compared = null; state.warnToasted = false;
    state.compare = !!obj.proposed; state.split = false;  // both designs in the file: open in compare mode
    $("numbers").classList.remove("is-stale");
    state.active = "baseline";
    state.activeJ = obj.baseline.junctions[0].id;
    const p0 = state.pin || { lat: DEFAULT_CENTRE[0], lon: DEFAULT_CENTRE[1] };
    let filled = false;
    for (const n of [obj.baseline, obj.proposed]) {
      if (!n) continue;
      for (const j of n.junctions) {
        if (j.scenario.lat == null || j.scenario.lon == null) { j.scenario.lat = p0.lat; j.scenario.lon = p0.lon; }
        filled = ensureTraffic(j.scenario) || filled;
      }
      if (filled) NE.syncFromVolumes(n);
    }
    const sc0 = obj.baseline.junctions[0].scenario;
    state.pin = { lat: sc0.lat, lon: sc0.lon };
    if (ws.pinMarker && ws.maps.baseline) { ws.maps.baseline.removeLayer(ws.pinMarker); ws.pinMarker = null; }
    $("pin-info").textContent = `Junction at ${state.pin.lat.toFixed(6)}, ${state.pin.lon.toFixed(6)}`;
    $("candidates").hidden = true; showNearbyBar(null);
    ensureCores();
    if (ws.cores.baseline) ws.cores.baseline.flush();
    if (ws.cores.proposed) ws.cores.proposed.flush();
    applyMode();
    save(); renderAll(); mountPane("baseline"); mountPane("proposed"); refreshEditors(); refreshNetworkChrome(); fitMaps(); uiTick(true);
    if (play) startPlaying();
    const n = obj.baseline.junctions.length;
    toast(toastText || (filled ? "Imported (empty volumes were filled with estimates)." : n > 1 ? `Imported a network of ${n} junctions.` : "Imported."), { kind: "ok", key: "status" });
  };
  if (!confirm) { run(); return true; }
  return startOver(run, dialog);
}

/** Start the simulation if it is paused (a fresh core already plays itself, but a kept core may be paused). Honours reduced motion. */
function startPlaying() {
  const reduced = typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const c = anyCore();
  if (c && !c.playing && !reduced) c.play();
  syncBar();
}

/* ---------- bundled demo network ---------- */
const DEMO_URL = "/static/demo/demo-network.json";
const DEMO_TOAST = "Demo network \u2014 press Load demo data to reset it, or Start fresh to build your own.";
/** Fetch the bundled demo and run it through the normal import normaliser. Throws if unavailable. */
async function fetchDemo() {
  const r = await fetch(DEMO_URL, { cache: "no-cache" });
  if (!r.ok) throw new Error(`demo network HTTP ${r.status}`);
  return NE.normalizeNetworkImport(await r.json());
}
/** First visit (no saved work, no Start fresh flag): install the demo and play it; fall back to the blank demo junction. */
async function loadDemoFirstVisit() {
  let obj;
  try { obj = await fetchDemo(); } catch { obj = null; }
  if (!obj) { await onBlank(4, { demo: true }); return; }
  await installNetworks(obj, { confirm: false, play: true, toastText: DEMO_TOAST });
}
// TEMP demo button — remove when the app matures
async function onLoadDemo() {
  stopPick(); closeMenus();
  let obj;
  try { obj = await fetchDemo(); } catch (e) { toast(`Could not load the demo network: ${e.message}`, { kind: "error", key: "status" }); return; }
  await installNetworks(obj, {
    play: true, toastText: DEMO_TOAST,
    dialog: { title: "Load demo data?", lead: "The demo network replaces your current work. What will be lost:", ok: "Save and load demo", skip: "Load demo without saving" },
  });
}


/* ---------- tabs, buttons, render ---------- */
function setTab(name, { silent = false } = {}) {
  state.active = state.compare ? name : "baseline";
  name = state.active;
  for (const t of document.querySelectorAll(".design-tabs [role=tab]")) {
    const on = t.dataset.tab === name;
    t.setAttribute("aria-selected", on ? "true" : "false");
    t.tabIndex = on ? 0 : -1;
  }
  $("editor").setAttribute("aria-labelledby", "tab-" + name);
  $("editing-label").textContent = state.compare
    ? `Editing ${DESIGN_LABEL[name]}. Changes here update the map and the simulation.`
    : "Editing the current design. Changes here update the map and the simulation.";
  save();
  if (advancedOpen() && !silent) renderEditor();
  if (!state.split && ws.maps.baseline) { mountPane("baseline"); refreshEditors(); }
  if (!silent) { renderTrafficIfOpen(); refreshNetworkChrome(); }
  signalRefresh();
  updateTags(); updateBadge(); uiTick(true);
}
function updateButtons() {
  const has = !!state.scenarios.baseline;
  $("compare-btn").disabled = !has || !state.compare;
  $("evaluate-btn").disabled = !has || state.compare;
  $("compare-add-btn").disabled = !has;
  $("copy-btn").disabled = !has;
  $("export-btn").disabled = !has;
  $("zoomj-btn").disabled = !has;
}
function renderAll() {
  renderTrafficIfOpen();
  setTab(state.active);
  if (advancedOpen()) renderEditor();
  renderResults();
  updateButtons(); updateBadge(); updateTags();
}

/* ---------- header menus ---------- */
function wireMenu(btnId, menuId) {
  const btn = $(btnId), menu = $(menuId);
  const set = (open) => { menu.hidden = !open; btn.setAttribute("aria-expanded", open ? "true" : "false"); };
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = menu.hidden;
    closeMenus();
    set(open);
    if (open) { const first = menu.querySelector("button, select"); if (first && e.detail === 0) first.focus(); }
  });
  menu.addEventListener("click", (e) => { if (e.target.closest("button")) set(false); });
  menu.addEventListener("keydown", (e) => {
    const items = [...menu.querySelectorAll("button:not(:disabled)")];
    const at = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown") { e.preventDefault(); items[(at + 1) % items.length].focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); items[(at - 1 + items.length) % items.length].focus(); }
    else if (e.key === "Escape") { set(false); btn.focus(); }
  });
  return set;
}
let closeMenus = () => {};

function wire() {
  const setNew = wireMenu("new-btn", "new-menu");
  const setMore = wireMenu("more-btn", "more-menu");
  closeMenus = () => { setNew(false); setMore(false); };
  document.addEventListener("click", (e) => { if (!e.target.closest(".menu-host")) closeMenus(); });

  $("locate-form").addEventListener("submit", onGo);
  $("new-pick").addEventListener("click", () => { stopPick(); startPick(); });
  $("new-paste").addEventListener("click", () => { const i = $("locate-input"); i.focus(); i.select(); toast("Paste a map link or type latitude, longitude, then press Go.", { kind: "info", key: "status" }); });
  $("blank3-btn").addEventListener("click", () => { stopPick(); startOver(() => onBlank(3)); });
  $("blank4-btn").addEventListener("click", () => { stopPick(); startOver(() => onBlank(4)); });
  $("draw-btn").addEventListener("click", () => { stopPick(); drawEditor().showStart(); });
  $("empty-draw").addEventListener("click", () => { stopPick(); drawEditor().showStart(); });
  $("import-btn").addEventListener("click", () => $("import-file").click());
  $("import-file").addEventListener("change", onImportFile);
  $("export-btn").addEventListener("click", () => onExport());
  $("fresh-btn").addEventListener("click", onStartFresh);
  $("fresh-menu-btn").addEventListener("click", onStartFresh);
  // TEMP demo button — remove when the app matures
  $("demo-btn").addEventListener("click", onLoadDemo);
  $("demo-menu-btn").addEventListener("click", onLoadDemo);
  $("empty-pick").addEventListener("click", () => { stopPick(); startPick(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && state.pick) stopPick(); });

  // the docked road panel slides in and out: re-measure the maps (and redraw the sim layers) once their size settles
  if (typeof ResizeObserver !== "undefined") {
    let raf = 0;
    new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        for (const m of Object.values(ws.maps)) m && m.invalidateSize({ animate: false });
        for (const l of Object.values(ws.layers)) l && l.redraw();
        refreshEditors();
      });
    }).observe($("ws-maps"));
  }
  for (const b of document.querySelectorAll("#view-switch button")) b.addEventListener("click", () => setView(b.dataset.view));
  $("compare-add-btn").addEventListener("click", () => enableCompare());
  $("remove-b-btn").addEventListener("click", disableCompare);
  $("compare-btn").addEventListener("click", onCompare);
  $("evaluate-btn").addEventListener("click", onEvaluate);
  $("zoomj-btn").addEventListener("click", zoomToJunction);
  $("copy-btn").addEventListener("click", () => {
    if (!state.compare || !state.scenarios.baseline) return;
    const p = NE.cloneNetwork(state.networks.baseline);
    for (const j of p.junctions) j.scenario.name = "Option B";
    state.networks.proposed = p;
    networkChanged("proposed");
    setTab("proposed");
    toast("Option B is now a copy of Option A. Edit it on the map to test your idea.", { kind: "ok", key: "status" });
  });
  $("reset-btn").addEventListener("click", async () => {
    if (!(await confirmDialog({ title: "Clear saved data?", text: "This removes your saved designs from this browser. Export first if you want to keep them.", ok: "Clear" }))) return;
    clearEverything();
    toast("Saved data cleared.", { kind: "ok", key: "status" });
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
  $("traffic").addEventListener("toggle", () => { if ($("traffic").open) renderTraffic(); });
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
  // the engine selector lives in the header on wide screens and in the ⋯ menu on phones
  if (typeof matchMedia !== "undefined") {
    const mq = matchMedia("(max-width: 700px)");
    const move = () => {
      const wrap = $("engine-wrap");
      if (mq.matches) $("engine-slot").append(wrap);
      else document.querySelector(".header-actions").prepend(wrap);
    };
    move();
    mq.addEventListener("change", move);
  }
}

const freshFlag = () => { try { return localStorage.getItem(FRESH_KEY) === "1"; } catch { return false; } };

async function init() {
  const hadSaved = load();
  wire(); wireSimBar();
  buildStrip("baseline"); buildStrip("proposed");
  const [hz, mapCfg] = await Promise.all([api.health().catch(() => null), api.config().catch(() => null), loadOptionalModules()]);
  ws.mapConfig = mapCfg;
  if (hz) {
    if (hz.version) { $("version").textContent = `v${hz.version}`; initWhatsNew({ version: hz.version, toast }); }
    ws.imageryUrl = hz.imagery_url ?? null;
    const opt = $("engine").querySelector("option[value=sumo]");
    if (hz.sumo) { opt.disabled = false; opt.textContent = "SUMO microsimulation"; opt.title = ""; $("engine").title = ""; }
    else {
      const why = "SUMO isn't installed in this build — use the default Docker image or install.sh without --no-sumo";
      opt.title = why; $("engine").title = why;
      if (state.engine === "sumo") state.engine = "analytic";
    }
  }
  $("engine").value = state.engine;
  initMap();
  applyMode();
  if (hadSaved) {
    for (const k of ["baseline", "proposed"]) {
      const n = state.networks[k];
      if (!n) continue;
      let filled = false;
      for (const j of n.junctions) {
        const s = j.scenario;
        s.movements = s.movements || [];
        if (s.lat == null || s.lon == null) { const p = state.pin || { lat: DEFAULT_CENTRE[0], lon: DEFAULT_CENTRE[1] }; s.lat = p.lat; s.lon = p.lon; }
        filled = ensureTraffic(s) || filled;
      }
      if (filled) NE.syncFromVolumes(n);
    }
    ensureCores();
    renderAll();
    mountPane("baseline");
    if (state.split) { ensureSecondMap(); mountPane("proposed"); }
    refreshNetworkChrome();
    fitMaps();
    uiTick(true);
  } else if (freshFlag()) {
    // the user chose Start fresh: stay empty (the empty-map prompt shows) until they pick a spot or paste a link
    renderAll();
    for (const m of Object.values(ws.maps)) if (m) m.setView(NEUTRAL_VIEW.centre, NEUTRAL_VIEW.zoom, { animate: false });
  } else {
    renderAll();
    // ?nodemo=1 keeps the old start (one blank 4-arm junction); the e2e tests use it
    if (new URLSearchParams(location.search).has("nodemo")) await onBlank(4, { demo: true });
    else await loadDemoFirstVisit();
  }
  if (state.drawing && ws.maps.baseline) openDraw({ drawing: state.drawing, previous: state.networks.baseline });   // a saved drawing reopens in the editor and is rebuilt from the drawing
  window.__imvt = { state, drawEditor, ws, toast, NE, setActiveJunction, doConnect, addJunctionAt, importNearby }; // handy for debugging and the e2e tests
}

init();
