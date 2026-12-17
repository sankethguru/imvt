// IMVT network sim layer: every junction of a Network (roads, objects, signals, vehicles) drawn to true map scale on one Leaflet canvas,
// with the link roads rendered once (the two arms meet at the link's midpoint). See the JSDoc at the top of network-sim.js.
//
//   import { createNetworkSimLayer } from "./network-sim-layer.js";
//   const a = createNetworkSimLayer(L, map, { network, seed: 1, asphaltOpacity: 0.85 });
//   const b = createNetworkSimLayer(L, mapB, { network: other, linkedTo: a });   // shares a's clock
//   a.setNetwork(edited)          // debounced (<= 300 ms) rebuild; clock, speed and demand keep running
//   a.setActiveJunction("J2")     // subtle highlight ring
//   a.play(); a.pause(); a.setSpeed(5); a.setDemand(1.2); a.setTwoWheelerShare(0.4); a.setLaneDiscipline(0.3); a.stats(); a.onTick(fn); a.destroy();
//
//   createNetworkSimCore: no DOM/Leaflet (what the node tests cover): network -> geometries -> net sim on a shared clock with warm-up.
import { buildGeometry } from "./geom.js";
import { networkGeometries } from "./lane-changes.js";
import { laneMarkingAlpha } from "./sim.js";
import { createSimClock } from "./sim-view.js";
import { createDebouncer, toLatLon, DEFAULT_DEBOUNCE_MS, MAX_WAIT_MS, armTravelS } from "./sim-layer.js";
import { createNetworkSim } from "./network-sim.js";
import * as DR from "./draw-roads.js";
import { topLevel, isLayered, junctionLevel, outerLevel } from "./road-levels.js";
import { isRampJ } from "./network-edit.js";
import { rampNetwork } from "./ramp-point.js";

export { createNetworkSim };
const DEG = Math.PI / 180;
export const NET_WARMUP_S = 60;
export const NET_WARMUP_MAX_S = 300;   // v0.13.2: long roads and 2 km links: as long as a vehicle needs to drive the longest boundary road plus the longest link, at most this
/** Warm-up for a network: the base 60 s or the time to drive the longest boundary road and then the longest link (free flow), capped at NET_WARMUP_MAX_S. */
export function networkWarmupFor(network, base = NET_WARMUP_S, cap = NET_WARMUP_MAX_S) {
  const linked = new Set(); let link = 0, bound = 0;
  const arm = (j, id) => (network.junctions.find((q) => q.id === j)?.scenario.approaches || []).find((a) => a.id === id);
  for (const l of network.links || []) {
    linked.add(`${l.a.junction}:${l.a.arm}`); linked.add(`${l.b.junction}:${l.b.arm}`);
    const a = arm(l.a.junction, l.a.arm), b = arm(l.b.junction, l.b.arm);
    link = Math.max(link, (a ? armTravelS(a) : 0) + (b ? armTravelS(b) : 0));
  }
  for (const j of network.junctions) for (const a of j.scenario.approaches) if (a.lanes > 0 && !a.exit_only && !linked.has(`${j.id}:${a.id}`)) bound = Math.max(bound, armTravelS(a));
  return Math.min(Math.max(base, bound + link), Math.max(base, cap));
}

/* ------------------------------------ core ------------------------------------ */
export function createNetworkSimCore(opts = {}) {
  const o = { seed: 1, speed: 1, demand: 1, twShare: null, warmupS: null, debounceMs: DEFAULT_DEBOUNCE_MS, linkedTo: null, timing: null, ...opts };
  const linked = !!o.linkedTo;
  const clock = linked ? (o.linkedTo.clock || o.linkedTo) : createSimClock({ speed: o.speed, seed: o.seed, autoplay: false, demand: o.demand, twShare: o.twShare });
  let network = o.network, pending = null, geoms = o.geometries || null, net = null, active = network.junctions[0].id;
  let lastError = null, rebuilds = 0, geomVersion = 0, destroyed = false, warmedTo = 0, qSamples = [], nextSample = 0;
  const tickFns = new Set();
  const handlers = { draw: () => {}, rebuilt: () => {} };

  function build() {
    const next = pending || network;
    let g = pending ? null : geoms, n;
    try {
      if (!g) g = networkGeometries(rampNetwork(next), buildGeometry);   // v0.11: link roads carry automatic tapers where their lane counts differ
      n = createNetworkSim(next, g, { seed: clock.seed, timing: o.timing, demandScale: clock.demand, twShare: clock.twShare });
    } catch (e) { pending = null; lastError = e; if (!net) throw e; return; }
    lastError = null; network = next; pending = null; geoms = g; net = n; geomVersion++;
    if (!network.junctions.some((j) => j.id === active)) active = network.junctions[0].id;
    const inner = net.step;
    qSamples = []; nextSample = 0;
    net.step = (dt) => { inner(dt); if (net.time >= nextSample) { nextSample = net.time + 1; qSamples.push(net.stats().queue); if (qSamples.length > 120) qSamples.shift(); } };
    const warm = o.warmupS != null ? o.warmupS : networkWarmupFor(next);
    for (let t = 0; t < warm; t += 0.1) inner(0.1); // start with traffic already on the road (no stats sampling)
    warmedTo = net.time; rebuilds++;
  }
  const view = {
    get sim() { return net; },
    _draw: () => { if (!destroyed) handlers.draw(); },
    _rebuild: () => { if (destroyed) return; build(); handlers.rebuilt(); handlers.draw(); },
    _syncControls: () => {},
    _applyParams() { if (net) { net.setDemandScale(clock.demand); net.setTwoWheelerShare(clock.twShare); } },
  };
  clock.views.add(view);
  const rebuildNow = () => { if (clock.views.size > 1) { for (const d of clock._debs || []) d.cancel(); clock.reset(); } else view._rebuild(); };
  const deb = createDebouncer(rebuildNow, { wait: o.debounceMs, maxWait: MAX_WAIT_MS, timers: o.timers, now: o.now });
  (clock._debs = clock._debs || new Set()).add(deb);
  const offTick = clock.onTick((c) => { for (const fn of tickFns) fn(c, core); });
  build();

  const core = {
    kind: "net",
    get error() { return lastError; },
    clock,
    get network() { return pending || network; },
    get sim() { return net; },
    get netSim() { return net; },
    get geometries() { return geoms; },
    get geometry() { return geoms[active]; },
    get scenario() { return (pending || network).junctions.find((j) => j.id === active).scenario; },
    get active() { return active; },
    setActive(id) { if (network.junctions.some((j) => j.id === id)) { active = id; handlers.draw(); } },
    get geomVersion() { return geomVersion; },
    get rebuilds() { return rebuilds; },
    get pending() { return deb.pending; },
    handlers,
    /** Replace the network; the sim rebuilds after a short debounce (<= 300 ms). Clock, speed and demand are kept. */
    setNetwork(n, { immediate = false } = {}) { pending = n; if (immediate) { deb.cancel(); rebuildNow(); } else deb.schedule(); },
    flush() { deb.flush(); },
    setTiming(t) { o.timing = t; },
    play() { clock.play(); }, pause() { clock.pause(); },
    toggle() { clock.playing ? clock.pause() : clock.play(); },
    get playing() { return clock.playing; },
    setSpeed(x) { clock.setSpeed(x); }, setDemand(x) { clock.setDemand(x); }, setTwoWheelerShare(f) { clock.setTwoWheelerShare(f); },
    setLaneDiscipline(x) {
      const d = Math.max(0, Math.min(1, Number.isFinite(x) ? x : 1));
      for (const nw of [network, pending]) if (nw) for (const j of nw.junctions) j.scenario.lane_discipline = d;
      if (net) net.setLaneDiscipline(d);
      handlers.draw();
    },
    get laneDiscipline() { const j = (pending || network).junctions[0].scenario; return j.lane_discipline != null ? j.lane_discipline : 1; },
    reset(seed) { clock.reset(seed); },
    advance(seconds, dt = 0.1) { for (let t = 0; t < seconds - 1e-9; t += dt) net.step(dt); },
    stats() {
      const st = net.stats();
      const avgQ = qSamples.length ? qSamples.reduce((a, b) => a + b, 0) / qSamples.length : 0;
      return { ...st, simTime: Math.max(0, st.time - warmedTo), avgQueue: avgQ, series: qSamples.slice(-60), twShare: net.getTwoWheelerShare(), demand: clock.demand, speed: clock.speed, playing: clock.playing };
    },
    junctionStats(id) { return net.sims[id] ? net.sims[id].stats() : null; },
    onTick(fn) { tickFns.add(fn); return () => tickFns.delete(fn); },
    destroy() {
      destroyed = true; deb.cancel(); clock._debs && clock._debs.delete(deb); offTick(); tickFns.clear();
      clock.views.delete(view); if (!clock.views.size) clock.pause();
    },
    get destroyed() { return destroyed; },
  };
  return core;
}

/* ------------------------------------ Leaflet layer ------------------------------------ */
const QUEUE_COLOURS = ["#22d36b", "#ffb020", "#ff4040"];

/** World point (metres, junction frame) of an arm's far end, where it meets its link road. */
function armEnd(a) {
  if (a.curved && a._ax && a._ax.pts && a._ax.pts.length) { const p = a._ax.pts[a._ax.pts.length - 1]; return [p[0], p[1]]; }
  const far = DR.armFar(a);
  return [a.off[0] + a.u[0] * far, a.off[1] + a.u[1] * far];
}

export function createNetworkSimLayer(L, map, opts = {}) {
  const ownCore = !opts.core;
  const core = opts.core || createNetworkSimCore(opts);
  const state = { asphaltOpacity: opts.asphaltOpacity == null ? 0.85 : opts.asphaltOpacity, heat: !!opts.heat, badges: opts.badges !== false, added: false, staticCanvas: null, staticKey: "", ring: true };
  const lodGov = DR.createLodGovernor();   // v0.13.2: one mode for the whole network, with hysteresis (junctions no longer flip one by one)
  const PANE = "imvt-sim";
  const pane = map.getPane(PANE) || map.createPane(PANE);
  pane.style.zIndex = 420; pane.style.pointerEvents = "none";
  const canvas = document.createElement("canvas");
  canvas.className = "imvt-sim-canvas"; canvas.setAttribute("aria-hidden", "true");
  canvas.style.cssText = "position:absolute;left:0;top:0;pointer-events:none;";
  const ctx = canvas.getContext("2d");
  const newCanvas = (w, h) => { const c = document.createElement("canvas"); c.width = w; c.height = h; return c; };

  // v0.14.1 draw order for drawn roads: underpass vehicles sit below the ground roads (pane 410), flyover vehicles above the flyover decks (pane 430); ground vehicles stay on the main canvas (420)
  const mkExtra = (name, z) => {
    const pn = map.getPane(name) || map.createPane(name);
    pn.style.zIndex = z; pn.style.pointerEvents = "none";
    const cv = document.createElement("canvas");
    cv.className = "imvt-sim-canvas"; cv.setAttribute("aria-hidden", "true"); cv.style.cssText = "position:absolute;left:0;top:0;pointer-events:none;";
    return { pane: pn, canvas: cv, ctx: cv.getContext("2d") };
  };
  const extras = { underpass2: mkExtra("imvt-sim-under2", 404), underpass: mkExtra("imvt-sim-under", 407), flyover: mkExtra("imvt-sim-fly", 440), flyover2: mkExtra("imvt-sim-fly2", 443) };
  // v0.18: whole junctions / roads that sit on a level are drawn like any road (asphalt, lanes, dividers, arrows) on their own pane: flyovers above the ground vehicles, underpasses beneath the ground road
  const decks = { underpass2: mkExtra("imvt-deck-u2", 402), underpass: mkExtra("imvt-deck-u1", 405), flyover: mkExtra("imvt-deck-f1", 431), flyover2: mkExtra("imvt-deck-f2", 441) };
  const deckAsphalt = { flyover: "#5f6977", flyover2: "#7d8896", underpass: "#1b222d", underpass2: "#11161e" };   // lighter for flyovers (2 lightest), darker and bluer for underpasses
  const deckSvc = { flyover: "#6b7583", flyover2: "#8994a2", underpass: "#242c38", underpass2: "#181e28" };
  /** "ground" | "flyover" | "underpass" for a vehicle of junction `j`: the highest level of the road it comes from and the one it goes to. */
  const levelsOf = (j) => new Map(j.scenario.approaches.map((a) => [a.id, topLevel(a)]));
  const vehLevel = (lv, v) => outerLevel(lv.get(v.from) || "ground", lv.get(v.to) || "ground");

  /** Per-junction transform (metres of that junction -> device pixels). */
  function transforms() {
    const size = map.getSize(), dpr = Math.min(2, window.devicePixelRatio || 1), mc = map.getCenter();
    const out = new Map();
    for (const j of core.network.junctions) {
      const sc = j.scenario;
      const og = Number.isFinite(sc.lat) && Number.isFinite(sc.lon) ? { lat: sc.lat, lon: sc.lon } : { lat: mc.lat, lon: mc.lng };
      const p0 = map.latLngToContainerPoint([og.lat, og.lon]);
      const e = toLatLon(og, 100, 0), p1 = map.latLngToContainerPoint([e.lat, e.lon]);
      const scale = (Math.hypot(p1.x - p0.x, p1.y - p0.y) / 100) * dpr;
      out.set(j.id, { scale, dpr, ox: p0.x * dpr, oy: p0.y * dpr, width: Math.round(size.x * dpr), height: Math.round(size.y * dpr), cssW: size.x, cssH: size.y });
    }
    return out;
  }
  function sizeCanvas(tf) {
    if (canvas.width !== tf.width || canvas.height !== tf.height) { canvas.width = tf.width; canvas.height = tf.height; state.staticKey = ""; }
    canvas.style.width = tf.cssW + "px"; canvas.style.height = tf.cssH + "px";
    L.DomUtil.setPosition(canvas, map.containerPointToLayerPoint([0, 0]));
    for (const x of [...Object.values(extras), ...Object.values(decks)]) {
      if (x.canvas.width !== tf.width || x.canvas.height !== tf.height) { x.canvas.width = tf.width; x.canvas.height = tf.height; }
      x.canvas.style.width = tf.cssW + "px"; x.canvas.style.height = tf.cssH + "px";
      L.DomUtil.setPosition(x.canvas, map.containerPointToLayerPoint([0, 0]));
    }
  }
  const linkedArms = () => {
    const s = new Set();
    for (const l of core.network.links || []) { s.add(`${l.a.junction}:${l.a.arm}`); s.add(`${l.b.junction}:${l.b.arm}`); }
    return s;
  };

  const ACCENT = { merge: "#12a594", split: "#8b5cf6" };
  /** Asphalt + markings of the junctions `nj` (all on one level) onto `sc`. */
  function paintJunctions(sc, nj, tfs, mark, cl, lk) {
    const geos = core.geometries;
    const first = tfs.values().next().value;
    const scratch = newCanvas(first.width, first.height), sctx = scratch.getContext("2d");
    for (const j of nj) { DR.applyTransform(sctx, tfs.get(j.id)); DR.drawAsphalt(sctx, geos[j.id], cl); } // every road of every junction on one layer: composited once
    sc.save(); sc.setTransform(1, 0, 0, 1, 0, 0); sc.globalAlpha = state.asphaltOpacity; sc.drawImage(scratch, 0, 0); sc.globalAlpha = 1; sc.restore();
    for (const j of nj) {
      const g = geos[j.id], tf = tfs.get(j.id);
      sc.save(); DR.applyTransform(sc, tf);
      const mcl = mark < 1 ? { ...cl, lane: fade(cl.lane, mark) } : cl;
      DR.drawMarkings(sc, g, mcl); DR.drawUnderpass(sc, g, cl);
      if (isRampJ(j) && g.junction && g.junction.polygon && !g.rampPoint) {   // v0.18: a merge / split point's box is outlined in its accent colour
        sc.strokeStyle = ACCENT[j.kind]; sc.lineWidth = 0.7; sc.setLineDash([]); sc.beginPath();
        g.junction.polygon.forEach((p, i) => (i ? sc.lineTo(p[0], p[1]) : sc.moveTo(p[0], p[1]))); sc.closePath(); sc.stroke();
      }
      DR.fadeArmEnds(sc, { arms: g.arms.filter((a) => !lk.has(`${j.id}:${a.id}`)) }, 36); // only boundary arms fade out; link roads stay solid
      sc.restore();
      if (j.scenario.objects && j.scenario.objects.length && typeof DR.drawObjects === "function") DR.drawObjects(sc, g, j.scenario, { tf, palette: cl, layer: "static" });
    }
  }
  function drawStatic(sc, tfs, mark, cl) {
    const nj = core.network.junctions, lk = linkedArms();
    const first = tfs.values().next().value;
    const lvOf = new Map(nj.map((j) => [j.id, junctionLevel(j.scenario)]));
    paintJunctions(sc, nj.filter((j) => lvOf.get(j.id) === "ground"), tfs, mark, cl, lk);
    state.deckStatic = {};
    for (const lv of Object.keys(decks)) {
      const list = nj.filter((j) => lvOf.get(j.id) === lv);
      if (!list.length) continue;
      const off = newCanvas(first.width, first.height), oc = off.getContext("2d");
      paintJunctions(oc, list, tfs, mark, { ...cl, asphalt: deckAsphalt[lv], asphaltSvc: deckSvc[lv] }, lk);
      if (lv === "flyover" || lv === "flyover2") {   // a soft shadow under the raised road, baked once
        const fin = newCanvas(first.width, first.height), fc = fin.getContext("2d");
        fc.shadowColor = "rgba(0,0,0,.5)"; fc.shadowBlur = 12 * first.dpr; fc.shadowOffsetY = 3 * first.dpr; fc.drawImage(off, 0, 0);
        state.deckStatic[lv] = fin;
      } else state.deckStatic[lv] = off;
    }
  }
  function fade(col, k) {
    const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(col);
    if (m) return `rgba(${m[1]},${m[2]},${m[3]},${((m[4] == null ? 1 : +m[4]) * k).toFixed(3)})`;
    return col;
  }

  function draw() {
    if (!state.added || !map._loaded) return;
    const net = core.sim;
    if (!net) return;
    const tfs = transforms();
    const any = tfs.values().next().value;
    if (!any || !(any.scale > 0) || any.width < 2) return;
    sizeCanvas(any);
    const cl = DR.roadPalette("map");
    const mark = laneMarkingAlpha(core.laneDiscipline);
    const key = [core.geomVersion, state.asphaltOpacity, mark.toFixed(2), any.width, any.height, ...[...tfs.values()].map((t) => `${t.scale.toFixed(4)},${t.ox.toFixed(1)},${t.oy.toFixed(1)}`)].join("|");
    if (key !== state.staticKey || !state.staticCanvas) {
      const off = state.staticCanvas && state.staticCanvas.width === any.width && state.staticCanvas.height === any.height ? state.staticCanvas : newCanvas(any.width, any.height);
      const sc = off.getContext("2d"); sc.setTransform(1, 0, 0, 1, 0, 0); sc.clearRect(0, 0, off.width, off.height);
      drawStatic(sc, tfs, mark, cl);
      state.staticCanvas = off; state.staticKey = key;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height); ctx.drawImage(state.staticCanvas, 0, 0);
    for (const x of [...Object.values(extras), ...Object.values(decks)]) { x.ctx.setTransform(1, 0, 0, 1, 0, 0); x.ctx.clearRect(0, 0, x.canvas.width, x.canvas.height); }
    for (const [lv, cv] of Object.entries(state.deckStatic || {})) decks[lv].ctx.drawImage(cv, 0, 0);
    const st = state.badges ? net.stats() : null;
    let nVeh = 0; for (const j of core.network.junctions) nVeh += net.sims[j.id].vehicles.length;
    const lod = lodGov.frame(nVeh); let vehMs = 0;
    for (const j of core.network.junctions) {
      const g = core.geometries[j.id], tf = tfs.get(j.id), sim = net.sims[j.id];
      if (j.scenario.objects && j.scenario.objects.length && typeof DR.drawObjects === "function") DR.drawObjects(ctx, g, j.scenario, { tf, palette: cl, layer: "live", time: sim.time });
      DR.drawSignals(ctx, g, (k) => sim.signalState(k), tf, { palette: cl });
      if (state.heat) DR.drawHeat(ctx, sim.vehicles, tf);
      const tv0 = performance.now();
      const layered = j.scenario.approaches.some(isLayered);
      const gsMap = new Map(j.scenario.approaches.map((a) => [a.id, a.grade_sep]));   // v0.17.2: through traffic of a road set to Flyover / Underpass rides the flyover / underpass pane
      let vehs = sim.vehicles;
      if (layered) {
        const lv = levelsOf(j), by = { ground: [], flyover: [], flyover2: [], underpass: [], underpass2: [] };
        for (const v of sim.vehicles) by[v.gradeSeparated && gsMap.get(v.from) === "underpass" ? "underpass" : v.gradeSeparated ? "flyover" : vehLevel(lv, v)].push(v);
        vehs = by.ground;
        for (const k of ["underpass2", "underpass", "flyover", "flyover2"]) if (by[k].length) DR.drawVehicles(extras[k].ctx, by[k], tf, { palette: cl, geometry: g, lod });
      }
      DR.drawVehicles(ctx, vehs, tf, { palette: cl, gradeSeparated: layered ? undefined : false, geometry: g, lod });
      vehMs += performance.now() - tv0;
      if (!layered && DR.hasDecks(g)) { const off = newCanvas(tf.width, tf.height); DR.drawDeck(off.getContext("2d"), g, tf, { palette: cl }); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.drawImage(off, 0, 0); DR.drawVehicles(extras.flyover.ctx, sim.vehicles, tf, { palette: cl, gradeSeparated: true, geometry: g, lod }); }
      if (st && j.kind !== "road") drawBadges(ctx, g, j, st.junctions[j.id], tf, cl, st);   // v0.17.1: a road without junctions has no queue badges
      if (state.ring && j.id === core.active && j.kind !== "road" && core.network.junctions.length > 1) drawRing(ctx, g, tf, ACCENT[j.kind]);
    }
    lodGov.record(vehMs);
    if (st) drawSpillback(ctx, st, tfs, cl);
  }
  core.handlers.draw = draw;

  function drawRing(c, g, tf, col) {
    const b = g.bounds, r = Math.min(80, Math.max(30, Math.min(b.maxX - b.minX, b.maxY - b.minY) / 2 * 0.55)) * tf.scale;
    c.save(); c.setTransform(1, 0, 0, 1, 0, 0); c.strokeStyle = col || "rgba(76,141,255,.75)"; c.lineWidth = 2 * tf.dpr; c.setLineDash([6 * tf.dpr, 5 * tf.dpr]);
    c.beginPath(); c.arc(tf.ox, tf.oy, r, 0, Math.PI * 2); c.stroke(); c.restore();
  }
  function drawBadges(c, g, j, jst, tf, cl, st) {
    if (!jst) return;
    c.save(); c.setTransform(1, 0, 0, 1, 0, 0);
    const d = tf.dpr; c.font = `700 ${11 * d}px system-ui,Segoe UI,sans-serif`; c.textBaseline = "middle"; c.textAlign = "left";
    for (const a of g.arms) {
      const q = (jst.perApproach[a.id] || { queue: 0 }).queue;
      const [wx, wy] = DR.chipSpot(g, a, 42, 3);
      const px = tf.ox + wx * tf.scale, py = tf.oy - wy * tf.scale;
      if (px < -60 || py < -30 || px > tf.width + 60 || py > tf.height + 30) continue;
      const label = `${j.id}:${a.id}`, num = String(q);
      const w = c.measureText(label).width + c.measureText(num).width + 26 * d, h = 20 * d, x = px - w / 2, y = py - h / 2;
      c.fillStyle = cl.hudBg; DR.rrect(c, x, y, w, h, 6 * d); c.fill();
      c.fillStyle = cl.muted; c.fillText(label, x + 7 * d, py);
      const f = Math.min(1, q / 20);
      c.fillStyle = QUEUE_COLOURS[f > 0.6 ? 2 : f > 0.25 ? 1 : 0];
      c.beginPath(); c.arc(x + 7 * d + c.measureText(label).width + 8 * d, py, 3.5 * d, 0, Math.PI * 2); c.fill();
      c.fillStyle = cl.text; c.fillText(num, x + w - c.measureText(num).width - 6 * d, py);
    }
    c.restore();
  }
  /** A red tag at the meeting point of a link whose queue has backed up into the upstream junction. */
  function drawSpillback(c, st, tfs, cl) {
    const seen = new Set();
    for (const l of st.links) {
      for (const [tag, end] of [["ab", l.a], ["ba", l.b]]) {
        if (!l[`spillback_${tag}`] || seen.has(l.id)) continue;
        seen.add(l.id);
        const g = core.geometries[end.junction], tf = tfs.get(end.junction), arm = g.arms.find((a) => a.id === end.arm);
        if (!arm) continue;
        const [wx, wy] = armEnd(arm);
        const px = tf.ox + wx * tf.scale, py = tf.oy - wy * tf.scale, d = tf.dpr;
        c.save(); c.setTransform(1, 0, 0, 1, 0, 0);
        c.font = `700 ${11 * d}px system-ui,sans-serif`; c.textBaseline = "middle";
        const txt = `${l.id} spillback`, w = c.measureText(txt).width + 14 * d, h = 20 * d;
        c.fillStyle = "rgba(220,38,38,.92)"; DR.rrect(c, px - w / 2, py - h / 2, w, h, 6 * d); c.fill();
        c.fillStyle = "#fff"; c.textAlign = "center"; c.fillText(txt, px, py); c.restore();
      }
    }
  }

  const redraw = () => draw();
  const allCanvases = () => [canvas, ...Object.values(extras).map((x) => x.canvas), ...Object.values(decks).map((x) => x.canvas)];
  const onZoomAnim = () => { for (const c of allCanvases()) c.style.opacity = "0"; };
  const onZoomEnd = () => { for (const c of allCanvases()) c.style.opacity = ""; draw(); };
  const Layer = L.Layer.extend({
    onAdd(m) { state.added = true; pane.appendChild(canvas); for (const x of [...Object.values(extras), ...Object.values(decks)]) x.pane.appendChild(x.canvas); m.on("move zoom viewreset resize moveend zoomend", redraw); m.on("zoomanim", onZoomAnim); m.on("zoomend", onZoomEnd); draw(); },
    onRemove(m) { state.added = false; m.off("move zoom viewreset resize moveend zoomend", redraw); m.off("zoomanim", onZoomAnim); m.off("zoomend", onZoomEnd); for (const c of allCanvases()) if (c.parentNode) c.parentNode.removeChild(c); },
  });
  const layer = new Layer(); layer.addTo(map);
  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => { map.invalidateSize({ animate: false }); draw(); }) : null;
  if (ro && map.getContainer()) ro.observe(map.getContainer());

  const api = {
    kind: "net", layer, canvas, core, get clock() { return core.clock; },
    setNetwork: (n, o2) => core.setNetwork(n, o2),
    flush: () => core.flush(),
    play: () => core.play(), pause: () => core.pause(), toggle: () => core.toggle(),
    get playing() { return core.playing; },
    setSpeed: (x) => core.setSpeed(x), setDemand: (x) => core.setDemand(x), setTwoWheelerShare: (f) => core.setTwoWheelerShare(f),
    setLaneDiscipline: (x) => core.setLaneDiscipline(x),
    get laneDiscipline() { return core.laneDiscipline; },
    reset: (seed) => core.reset(seed),
    get lod() { return lodGov.lod; },
    stats: () => core.stats(), onTick: (fn) => core.onTick(fn),
    getNetwork: () => core.network, getGeometry: (id) => core.geometries[id || core.active],
    get rebuilds() { return core.rebuilds; },
    setActiveJunction(id) { core.setActive(id); },
    setAsphaltOpacity(v) { state.asphaltOpacity = Math.max(0.35, Math.min(1, v)); draw(); },
    getAsphaltOpacity: () => state.asphaltOpacity,
    setHeat(v) { state.heat = !!v; draw(); }, setBadges(v) { state.badges = !!v; draw(); }, setRing(v) { state.ring = !!v; draw(); },
    redraw,
    /** Fit all junctions on the map, or about `radius` metres around one. */
    fit({ radius = 75, animate = false, junction = null } = {}) {
      const js = core.network.junctions.filter((j) => Number.isFinite(j.scenario.lat));
      if (!js.length) return;
      const size = map.getSize();
      if (junction || js.length < 2) {
        const j = js.find((x) => x.id === (junction || core.active)) || js[0];
        const mpp = (2 * radius) / Math.max(120, Math.min(size.x, size.y));
        const z = Math.log2((156543.03392 * Math.cos(j.scenario.lat * DEG)) / mpp);
        map.setView([j.scenario.lat, j.scenario.lon], Math.min(map.getMaxZoom ? map.getMaxZoom() : 21, Math.max(15, Math.floor(z * 4) / 4)), { animate });
      } else {
        const lats = js.map((j) => j.scenario.lat), lons = js.map((j) => j.scenario.lon);
        const padLat = 130 / 111000, padLon = 130 / (111000 * Math.cos(lats[0] * DEG));
        map.fitBounds([[Math.min(...lats) - padLat, Math.min(...lons) - padLon], [Math.max(...lats) + padLat, Math.max(...lons) + padLon]], { animate, maxZoom: 19 });
      }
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
