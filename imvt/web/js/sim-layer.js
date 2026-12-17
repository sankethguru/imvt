// IMVT sim layer: the road drawing and animated vehicles of a scenario, drawn to true map scale on a Leaflet canvas layer.
//
//   import { createSimLayer } from "./sim-layer.js";
//   const a = createSimLayer(L, map, { scenario, seed: 1, asphaltOpacity: 0.85 });
//   const b = createSimLayer(L, mapB, { scenario: other, linkedTo: a });          // shares a's clock: lock-step play/pause/speed
//   a.setScenario(edited)        // debounced (<= 300 ms) rebuild; the clock, speed and demand settings keep running
//   a.play(); a.pause(); a.setSpeed(5); a.setDemand(1.2); a.setTwoWheelerShare(0.4); a.setLaneDiscipline(0.3) /* per design, live */; a.stats(); a.onTick(fn); a.destroy();
//
// Two parts:
//   createSimCore  - no DOM/Leaflet: scenario -> geometry -> sim on a shared clock, with debounced rebuilds, warm-up and rolling
//                    queue statistics. This is what the node tests cover.
//   createSimLayer - the Leaflet canvas layer (custom pane, devicePixelRatio aware, redraws on move/zoom/resize).
import { buildGeometry } from "./geom.js";
import { createSim, laneMarkingAlpha } from "./sim.js";
import { createSimClock } from "./sim-view.js";
import * as DR from "./draw-roads.js";
import { roadPalette, drawRoads, drawDeck, hasDecks, drawSignals, drawVehicles, drawHeat, rrect, armFar, chipSpot, createLodGovernor } from "./draw-roads.js";

/* geo.js (Agent E) with a local fallback of the same signature so this module never fails to load. */
let geo;
try { geo = await import("./geo.js"); } catch { geo = null; }
const DEG = Math.PI / 180;
const mpd = (lat) => ({ lat: 111132.92 - 559.82 * Math.cos(2 * lat * DEG), lon: 111412.84 * Math.cos(lat * DEG) });
export const toLatLon = (o, x, y) => (geo && geo.toLatLon ? geo.toLatLon(o, x, y) : { lat: o.lat + y / mpd(o.lat).lat, lon: o.lon + x / mpd(o.lat).lon });

/** "Vehicles: N on screen · M waiting to enter" for the metric strip. `st` = any stats() / live() object. */
export const vehicleCounterText = (st) => `Vehicles: ${Math.round(st.onScreen ?? st.inNetwork ?? 0)} on screen \u00b7 ${Math.round(st.waiting ?? 0)} waiting to enter`;
/**
 * DOM hook for the metric strip: creates (once) or updates a `<div class="m-tile m-vehicles" data-v="vehicles">` inside `stripEl` with the counter.
 * Call it from the strip's repaint with the layer's stats(). Returns the element (or null without a DOM).
 */
export function paintVehicleCounter(stripEl, st) {
  if (!stripEl || !st || typeof document === "undefined") return null;
  let n = stripEl.querySelector('[data-v="vehicles"]');
  if (!n) {
    n = document.createElement("div");
    n.className = "m-tile m-vehicles"; n.dataset.v = "vehicles";
    n.setAttribute("aria-live", "off");
    stripEl.appendChild(n);
  }
  const t = vehicleCounterText(st);
  if (n.textContent !== t) n.textContent = t;
  return n;
}

export const DEFAULT_DEBOUNCE_MS = 120;
export const MAX_WAIT_MS = 300;
export const WARMUP_S = 30;
export const WARMUP_MAX_S = 240;   // v0.13.2: long roads (up to 2 km) warm up for as long as a vehicle needs to drive the road, but no longer than this
const FREE_FLOW_FRACTION = 0.85;   // mean free-flow speed as a share of the limit
/** Seconds a vehicle needs to drive an arm (entry side) at free flow: where traffic starts at the far end, this is how long the junction sees an empty road. */
export const armTravelS = (a) => (Number(a.length_m) || 120) / ((Math.max(5, Number(a.speed_kmh) || 40) / 3.6) * FREE_FLOW_FRACTION);
/**
 * Warm-up for a scenario: the base (30 s) or, on a long road, the time to drive its longest entry arm (so vehicles are already near the junction at 1x),
 * capped at WARMUP_MAX_S. `skip` = ids of arms that are link roads (they get traffic from the neighbour, not from the far end).
 * Chosen over pre-filling the road: the same physics runs, the books balance (spawned = exited + in network), and it costs ~0.1-0.4 s of CPU once per rebuild.
 */
export function warmupFor(scenario, base = WARMUP_S, cap = WARMUP_MAX_S, skip = null) {
  let t = 0;
  for (const a of (scenario && scenario.approaches) || []) if (a.lanes > 0 && !a.exit_only && !(skip && skip.has(a.id))) t = Math.max(t, armTravelS(a));
  return Math.min(Math.max(base, t), Math.max(base, cap));
}

/** Trailing debounce with a max wait, injectable timers (for tests). */
export function createDebouncer(fn, { wait = DEFAULT_DEBOUNCE_MS, maxWait = MAX_WAIT_MS, timers = null, now = () => Date.now() } = {}) {
  const T = timers || { setTimeout: (f, ms) => setTimeout(f, ms), clearTimeout: (t) => clearTimeout(t) };
  let timer = null, first = 0;
  const fire = () => { timer = null; first = 0; fn(); };
  return {
    schedule() {
      const t = now();
      if (!timer) first = t;
      if (timer) T.clearTimeout(timer);
      const left = Math.max(0, Math.min(wait, maxWait - (t - first)));
      timer = T.setTimeout(fire, left);
    },
    flush() { if (timer) { T.clearTimeout(timer); fire(); } },
    cancel() { if (timer) T.clearTimeout(timer); timer = null; first = 0; },
    get pending() { return !!timer; },
  };
}

/* ------------------------------------ core ------------------------------------ */
export function createSimCore(opts = {}) {
  const o = { seed: 1, speed: 1, demand: 1, twShare: null, warmupS: null, debounceMs: DEFAULT_DEBOUNCE_MS, linkedTo: null, timing: null, ...opts };
  const linked = !!o.linkedTo;
  const clock = linked ? (o.linkedTo.clock || o.linkedTo)
    : createSimClock({ speed: o.speed, seed: o.seed, autoplay: false, demand: o.demand, twShare: o.twShare });
  let scenario = o.scenario, pending = null, geometry = null, sim = null;
  let lastError = null, rebuilds = 0, geomVersion = 0, destroyed = false, warmedTo = 0;
  let qSamples = [], nextSample = 0;
  const tickFns = new Set();
  const handlers = { draw: () => {}, rebuilt: () => {} };

  function build() {
    const next = pending || scenario;
    let g, sm;
    try {
      g = buildGeometry(next);
      sm = createSim(next, g, { seed: clock.seed, timing: o.timing, demandScale: clock.demand, twShare: clock.twShare });
    } catch (e) { // a half-finished edit must never kill the animation: keep the last good sim
      pending = null; lastError = e; if (!sim) throw e; return;
    }
    lastError = null;
    scenario = next; pending = null; geometry = g; sim = sm;
    geomVersion++;
    const inner = sim.step;
    qSamples = []; nextSample = 0;
    sim.step = (dt) => {
      inner(dt);
      if (sim.time >= nextSample) { nextSample = sim.time + 1; qSamples.push(sim.stats().queue); if (qSamples.length > 120) qSamples.shift(); }
    };
    const warm = o.warmupS != null ? o.warmupS : warmupFor(next);
    for (let t = 0; t < warm; t += 0.1) sim.step(0.1); // start with traffic already on the road
    warmedTo = sim.time;
    rebuilds++;
  }

  const view = {
    get sim() { return sim; },
    _draw: () => { if (!destroyed) handlers.draw(); },
    _rebuild: () => { if (destroyed) return; build(); handlers.rebuilt(); handlers.draw(); },
    _syncControls: () => {},
    _applyParams() { if (sim) { sim.setDemandScale(clock.demand); sim.setTwoWheelerShare(clock.twShare); } },
  };
  clock.views.add(view);

  const rebuildNow = () => {
    // when the clock is shared, restart every view together so A and B stay in lock-step (same seed, common random numbers)
    if (clock.views.size > 1) { for (const d of clock._debs || []) d.cancel(); clock.reset(); } else view._rebuild();
  };
  const deb = createDebouncer(rebuildNow, { wait: o.debounceMs, maxWait: MAX_WAIT_MS, timers: o.timers, now: o.now });
  (clock._debs = clock._debs || new Set()).add(deb);
  const offTick = clock.onTick((c) => { for (const fn of tickFns) fn(c, core); });

  build();

  const core = {
    get error() { return lastError; },
    clock,
    get scenario() { return pending || scenario; },
    get geometry() { return geometry; },
    get sim() { return sim; },
    get geomVersion() { return geomVersion; },
    get rebuilds() { return rebuilds; },
    get pending() { return deb.pending; },
    handlers,
    /** Replace the scenario; the sim rebuilds after a short debounce (<= 300 ms). Clock, speed and demand are kept. */
    setScenario(s, { immediate = false } = {}) {
      pending = s;
      if (immediate) { deb.cancel(); rebuildNow(); } else deb.schedule();
    },
    flush() { deb.flush(); },
    setTiming(t) { o.timing = t; },
    play() { clock.play(); }, pause() { clock.pause(); },
    toggle() { clock.playing ? clock.pause() : clock.play(); },
    get playing() { return clock.playing; },
    setSpeed(x) { clock.setSpeed(x); },
    setDemand(x) { clock.setDemand(x); },
    setTwoWheelerShare(f) { clock.setTwoWheelerShare(f); },
    /** Lane discipline 0..1 of THIS layer's scenario (so Design A and B can differ). Live: no rebuild, the clock keeps running. */
    setLaneDiscipline(x) {
      const d = Math.max(0, Math.min(1, Number.isFinite(x) ? x : 1));
      if (scenario) scenario.lane_discipline = d;
      if (pending) pending.lane_discipline = d;
      if (sim) sim.setLaneDiscipline(d);
      handlers.draw();
    },
    get laneDiscipline() { const sc = pending || scenario; return sc && sc.lane_discipline != null ? sc.lane_discipline : 1; },
    reset(seed) { clock.reset(seed); },
    /** Advance this layer's sim directly (tests / headless use). */
    advance(seconds, dt = 0.1) { for (let t = 0; t < seconds - 1e-9; t += dt) sim.step(dt); },
    stats() {
      const st = sim.stats();
      const avgQ = qSamples.length ? qSamples.reduce((a, b) => a + b, 0) / qSamples.length : 0;
      return {
        ...st, simTime: Math.max(0, st.time - warmedTo), avgQueue: avgQ, series: qSamples.slice(-60),
        twShare: sim.getTwoWheelerShare(), demand: clock.demand, speed: clock.speed, playing: clock.playing,
        onScreen: st.onScreen, waiting: st.waiting,
      };
    },
    onTick(fn) { tickFns.add(fn); return () => tickFns.delete(fn); },
    destroy() {
      destroyed = true; deb.cancel(); clock._debs && clock._debs.delete(deb); offTick(); tickFns.clear();
      clock.views.delete(view);
      if (!clock.views.size) clock.pause();
    },
  };
  return core;
}

/* ------------------------------------ Leaflet layer ------------------------------------ */
const QUEUE_COLOURS = ["#22d36b", "#ffb020", "#ff4040"];

export function createSimLayer(L, map, opts = {}) {
  const ownCore = !opts.core;
  const core = opts.core || createSimCore(opts);
  const state = {
    asphaltOpacity: opts.asphaltOpacity == null ? 0.85 : opts.asphaltOpacity,
    heat: !!opts.heat, badges: opts.badges !== false, added: false, dpr: 1,
    staticCanvas: null, staticKey: "", deckCanvas: null, deckKey: "", lastDraw: 0,
  };
  const lodGov = createLodGovernor();   // v0.13.2: hysteresis + minimum dwell, one per canvas (A and B never share it)
  const PANE = "imvt-sim";
  const pane = map.getPane(PANE) || map.createPane(PANE);
  pane.style.zIndex = 420; pane.style.pointerEvents = "none";
  const canvas = document.createElement("canvas");
  canvas.className = "imvt-sim-canvas";
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.cssText = "position:absolute;left:0;top:0;pointer-events:none;";
  const ctx = canvas.getContext("2d");
  // v0.17.2: vehicles on a flyover deck ride their own canvas above the ground traffic (and above the editor's deck drawing)
  const flyPane = map.getPane("imvt-sim-fly") || map.createPane("imvt-sim-fly");
  flyPane.style.zIndex = 440; flyPane.style.pointerEvents = "none";
  const flyCanvas = document.createElement("canvas");
  flyCanvas.className = "imvt-sim-fly-canvas"; flyCanvas.setAttribute("aria-hidden", "true"); flyCanvas.style.cssText = "position:absolute;left:0;top:0;pointer-events:none;";
  const flyCtx = flyCanvas.getContext("2d");

  const origin = () => {
    const sc = core.scenario;
    if (sc && Number.isFinite(sc.lat) && Number.isFinite(sc.lon)) return { lat: sc.lat, lon: sc.lon };
    const c = map.getCenter();
    return { lat: c.lat, lon: c.lng };
  };

  /** Transform from metres to canvas device pixels, from the map's current view. */
  function currentTransform() {
    const size = map.getSize();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const og = origin();
    const p0 = map.latLngToContainerPoint([og.lat, og.lon]);
    const e = toLatLon(og, 100, 0);
    const p1 = map.latLngToContainerPoint([e.lat, e.lon]);
    const cssScale = Math.hypot(p1.x - p0.x, p1.y - p0.y) / 100;
    return { scale: cssScale * dpr, dpr, ox: p0.x * dpr, oy: p0.y * dpr, width: Math.round(size.x * dpr), height: Math.round(size.y * dpr), cssW: size.x, cssH: size.y };
  }

  function sizeCanvas(tf) {
    if (canvas.width !== tf.width || canvas.height !== tf.height) { canvas.width = tf.width; canvas.height = tf.height; state.staticKey = ""; state.deckKey = ""; }
    canvas.style.width = tf.cssW + "px"; canvas.style.height = tf.cssH + "px";
    L.DomUtil.setPosition(canvas, map.containerPointToLayerPoint([0, 0]));
    if (flyCanvas.width !== tf.width || flyCanvas.height !== tf.height) { flyCanvas.width = tf.width; flyCanvas.height = tf.height; }
    flyCanvas.style.width = tf.cssW + "px"; flyCanvas.style.height = tf.cssH + "px";
    L.DomUtil.setPosition(flyCanvas, map.containerPointToLayerPoint([0, 0]));
  }
  const newCanvas = (w, h) => { const c = document.createElement("canvas"); c.width = w; c.height = h; return c; };

  const hasObjects = () => { const sc = core.scenario; return !!(sc && Array.isArray(sc.objects) && sc.objects.length); };

  function draw() {
    if (!state.added || !map._loaded) return;
    const geometry = core.geometry, sim = core.sim;
    if (!geometry || !sim) return;
    const tf = currentTransform();
    if (!(tf.scale > 0) || tf.width < 2) return;
    sizeCanvas(tf);
    const mark = laneMarkingAlpha(core.laneDiscipline);
    const key = [core.geomVersion, tf.scale.toFixed(4), tf.ox.toFixed(1), tf.oy.toFixed(1), tf.width, tf.height, state.asphaltOpacity, mark.toFixed(2)].join("|");
    if (key !== state.staticKey || !state.staticCanvas) {
      const off = state.staticCanvas && state.staticCanvas.width === tf.width && state.staticCanvas.height === tf.height ? state.staticCanvas : newCanvas(tf.width, tf.height);
      const sc = off.getContext("2d");
      sc.setTransform(1, 0, 0, 1, 0, 0); sc.clearRect(0, 0, off.width, off.height);
      drawRoads(sc, geometry, tf, { mode: "map", asphaltOpacity: state.asphaltOpacity, ground: false, createCanvas: newCanvas, laneMarkingAlpha: mark });
      if (hasObjects() && typeof DR.drawObjects === "function") DR.drawObjects(sc, geometry, core.scenario, { tf, palette: roadPalette("map"), layer: "static" });
      state.staticCanvas = off; state.staticKey = key; state.deckKey = "";
    }
    const cl = roadPalette("map");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    flyCtx.setTransform(1, 0, 0, 1, 0, 0); flyCtx.clearRect(0, 0, flyCanvas.width, flyCanvas.height);
    ctx.drawImage(state.staticCanvas, 0, 0);
    if (hasObjects() && typeof DR.drawObjects === "function") DR.drawObjects(ctx, geometry, core.scenario, { tf, palette: cl, layer: "live", time: sim.time });
    drawSignals(ctx, geometry, (k) => sim.signalState(k), tf, { palette: cl });
    if (state.heat) drawHeat(ctx, sim.vehicles, tf);
    const tv0 = performance.now();
    const lod = lodGov.frame(sim.vehicles.length);
    drawVehicles(ctx, sim.vehicles, tf, { palette: cl, gradeSeparated: false, lod });
    if (hasDecks(geometry)) {
      if (state.deckKey !== key) {
        const off = newCanvas(tf.width, tf.height);
        drawDeck(off.getContext("2d"), geometry, tf, { palette: cl });
        state.deckCanvas = off; state.deckKey = key;
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(state.deckCanvas, 0, 0);
      drawVehicles(flyCtx, sim.vehicles, tf, { palette: cl, gradeSeparated: true, lod });
    }
    if (state.badges) drawQueueBadges(ctx, geometry, sim.live(), tf, cl);
    state.lastDraw = performance.now();
    lodGov.record(state.lastDraw - tv0);   // level of detail: see createLodGovernor (draw-roads.js)
  }
  core.handlers.draw = draw;

  /** Small per-arm chips: arm id and queued vehicles, placed up the arm beside the kerb. */
  function drawQueueBadges(c, geometry, st, tf, cl) {
    c.save();
    c.setTransform(1, 0, 0, 1, 0, 0);
    const d = tf.dpr;
    c.font = `700 ${11 * d}px system-ui,Segoe UI,sans-serif`; c.textBaseline = "middle"; c.textAlign = "left";
    for (const a of geometry.arms) {
      const q = (st.perApproach[a.id] || { queue: 0 }).queue;
      const [wx, wy] = chipSpot(geometry, a, 42, 3);
      const px = tf.ox + wx * tf.scale, py = tf.oy - wy * tf.scale;
      if (px < -60 || py < -30 || px > tf.width + 60 || py > tf.height + 30) continue;
      const label = `${a.id}`, num = String(q);
      const w = (c.measureText(label).width + c.measureText(num).width + 26 * d), h = 20 * d;
      const x = px - w / 2, y = py - h / 2;
      c.fillStyle = cl.hudBg; rrect(c, x, y, w, h, 6 * d); c.fill();
      c.fillStyle = cl.muted; c.fillText(label, x + 7 * d, py);
      const f = Math.min(1, q / 20);
      c.fillStyle = QUEUE_COLOURS[f > 0.6 ? 2 : f > 0.25 ? 1 : 0];
      c.beginPath(); c.arc(x + 7 * d + c.measureText(label).width + 8 * d, py, 3.5 * d, 0, Math.PI * 2); c.fill();
      c.fillStyle = cl.text; c.fillText(num, x + w - c.measureText(num).width - 6 * d, py);
    }
    c.restore();
  }

  const redraw = () => draw();
  const onZoomAnim = () => { canvas.style.opacity = "0"; flyCanvas.style.opacity = "0"; };
  const onZoomEnd = () => { canvas.style.opacity = ""; flyCanvas.style.opacity = ""; draw(); };
  const Layer = L.Layer.extend({
    onAdd(m) {
      state.added = true;
      pane.appendChild(canvas); flyPane.appendChild(flyCanvas);
      m.on("move zoom viewreset resize moveend zoomend", redraw);
      m.on("zoomanim", onZoomAnim); m.on("zoomend", onZoomEnd);
      draw();
    },
    onRemove(m) {
      state.added = false;
      m.off("move zoom viewreset resize moveend zoomend", redraw);
      m.off("zoomanim", onZoomAnim); m.off("zoomend", onZoomEnd);
      if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
      if (flyCanvas.parentNode) flyCanvas.parentNode.removeChild(flyCanvas);
    },
  });
  const layer = new Layer();
  layer.addTo(map);

  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => { map.invalidateSize({ animate: false }); draw(); }) : null;
  if (ro && map.getContainer()) ro.observe(map.getContainer());

  const api = {
    layer, canvas, core, get clock() { return core.clock; },
    setScenario: (s, o2) => core.setScenario(s, o2),
    flush: () => core.flush(),
    play: () => core.play(), pause: () => core.pause(), toggle: () => core.toggle(),
    get playing() { return core.playing; },
    setSpeed: (x) => core.setSpeed(x),
    setDemand: (x) => core.setDemand(x),
    setTwoWheelerShare: (f) => core.setTwoWheelerShare(f),
    setLaneDiscipline: (x) => core.setLaneDiscipline(x),
    get laneDiscipline() { return core.laneDiscipline; },
    reset: (seed) => core.reset(seed),
    get lod() { return lodGov.lod; },
    stats: () => core.stats(),
    onTick: (fn) => core.onTick(fn),
    getScenario: () => core.scenario,
    getGeometry: () => core.geometry,
    get rebuilds() { return core.rebuilds; },
    setAsphaltOpacity(v) { state.asphaltOpacity = Math.max(0.35, Math.min(1, v)); draw(); },
    getAsphaltOpacity: () => state.asphaltOpacity,
    setHeat(v) { state.heat = !!v; draw(); },
    setBadges(v) { state.badges = !!v; draw(); },
    redraw,
    /** Centre the map on the junction at a zoom where about `radius` metres fit the shorter map side. */
    fit({ radius = 75, animate = false } = {}) {
      const og = origin();
      const size = map.getSize();
      const mpp = (2 * radius) / Math.max(120, Math.min(size.x, size.y));
      const z = Math.log2((156543.03392 * Math.cos(og.lat * DEG)) / mpp);
      const zoom = Math.min(map.getMaxZoom ? map.getMaxZoom() : 21, Math.max(15, Math.floor(z * 4) / 4));
      map.setView([og.lat, og.lon], zoom, { animate });
      draw();
    },
    destroy() {
      ro && ro.disconnect();
      if (core.handlers.draw === draw) core.handlers.draw = () => {};
      if (ownCore) core.destroy();
      try { map.removeLayer(layer); } catch { /* map already gone */ }
    },
  };
  return api;
}
