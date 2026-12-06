// The network sim as the app uses it: a "net core" (same control API as sim-layer.js `createSimCore`, plus setNetwork) and a map layer
// that draws every junction. When js/network-sim.js (`createNetworkSim`) and js/network-sim-layer.js are present they are used, so
// vehicles transfer between junctions across the link roads; otherwise every junction runs its own sim on one shared clock
// (no transfers), which keeps the editor and the numbers usable.
import { createSimCore, createSimLayer } from "./sim-layer.js";
import { mergeStats } from "./network-edit.js";

let netMod = null;
try { netMod = await import("./network-sim.js"); } catch { netMod = null; }
export const hasNetworkSim = () => !!(netMod && netMod.createNetworkSim);
let layerMod = null;
for (const p of ["./network-sim-layer.js", "./network-sim.js"]) {
  try { const m = await import(p); if (m.createNetworkSimLayer) { layerMod = m; break; } } catch { /* not there yet */ }
}
export const hasNetworkLayer = () => !!(layerMod && layerMod.createNetworkSimLayer);

/**
 * createNetCore(network, { seed, speed, linkedTo, debounceMs, ... }) -> core
 * core: { kind: "net", clock, setNetwork(net), flush(), play(), pause(), toggle(), playing, setSpeed, setDemand, setTwoWheelerShare,
 *         setLaneDiscipline, reset, stats(), onTick(fn), destroy(), sim, geometry, scenario, subs, active, setActive(id) }
 */
export function createNetCore(network, opts = {}) {
  if (hasNetworkLayer() && layerMod.createNetworkSimCore) return layerMod.createNetworkSimCore({ ...opts, network });
  return createFallbackCore(network, opts);
}
function createFallbackCore(network, opts = {}) {
  const subs = new Map();
  let net = network, active = network.junctions[0].id, destroyed = false;
  const tickFns = new Set();
  const handlers = { draw: () => {}, rebuilt: () => {} };
  let first = null;
  for (const j of net.junctions) {
    const sub = createSimCore({ ...opts, scenario: j.scenario, linkedTo: first ? first : opts.linkedTo || null });
    if (!first) first = sub;
    subs.set(j.id, sub);
  }
  const clock = first.clock;
  const offTick = clock.onTick((c) => { for (const fn of tickFns) fn(c, core); });
  const all = () => [...subs.values()];
  const core = {
    kind: "net",
    subs,
    get clock() { return clock; },
    get network() { return net; },
    get active() { return active; },
    setActive(id) { if (subs.has(id)) active = id; },
    get scenario() { return subs.get(active).scenario; },
    get geometry() { return subs.get(active).geometry; },
    get sim() { return subs.get(active).sim; },
    get rebuilds() { return all().reduce((a, s) => a + s.rebuilds, 0); },
    get pending() { return all().some((s) => s.pending); },
    handlers,
    setNetwork(n, o = {}) {
      net = n;
      for (const j of n.junctions) { const s = subs.get(j.id); if (s) s.setScenario(j.scenario, o); }
    },
    setScenario(sc, o) { const j = net.junctions.find((x) => x.id === active); if (j) { j.scenario = sc; subs.get(active).setScenario(sc, o); } },
    flush() { all().forEach((s) => s.flush()); },
    play() { clock.play(); }, pause() { clock.pause(); },
    toggle() { clock.playing ? clock.pause() : clock.play(); },
    get playing() { return clock.playing; },
    setSpeed(x) { clock.setSpeed(x); },
    setDemand(x) { clock.setDemand(x); },
    setTwoWheelerShare(f) { clock.setTwoWheelerShare(f); },
    setLaneDiscipline(x) { all().forEach((s) => s.setLaneDiscipline(x)); },
    get laneDiscipline() { return subs.get(active).laneDiscipline; },
    reset(seed) { clock.reset(seed); },
    advance(seconds, dt = 0.1) { all().forEach((s) => s.advance(seconds, dt)); },
    stats() { const list = all().map((s) => s.stats()); return list.length === 1 ? list[0] : mergeStats(list); },
    junctionStats(id) { return subs.get(id) ? subs.get(id).stats() : null; },
    onTick(fn) { tickFns.add(fn); return () => tickFns.delete(fn); },
    destroy() { destroyed = true; offTick(); tickFns.clear(); all().forEach((s) => s.destroy()); },
    get destroyed() { return destroyed; },
  };
  return core;
}

/** A layer for a net core: one sim layer per junction, all on the map's "imvt-sim" pane. */
export function createNetLayer(L, map, core, { asphaltOpacity = 0.85 } = {}) {
  if (hasNetworkLayer() && !core.subs) return layerMod.createNetworkSimLayer(L, map, { core, asphaltOpacity });
  const layers = new Map();
  for (const [id, sub] of core.subs) layers.set(id, createSimLayer(L, map, { core: sub, asphaltOpacity }));
  let opacity = asphaltOpacity;
  const centres = () => [...core.subs.values()].map((s) => s.scenario).filter((s) => s && Number.isFinite(s.lat));
  return {
    core, kind: "net", layers,
    get clock() { return core.clock; },
    redraw() { layers.forEach((l) => l.redraw()); },
    setAsphaltOpacity(v) { opacity = v; layers.forEach((l) => l.setAsphaltOpacity(v)); },
    getAsphaltOpacity: () => opacity,
    setHeat(v) { layers.forEach((l) => l.setHeat(v)); },
    stats: () => core.stats(),
    play: () => core.play(), pause: () => core.pause(), toggle: () => core.toggle(),
    get playing() { return core.playing; },
    setSpeed: (x) => core.setSpeed(x), setDemand: (x) => core.setDemand(x), setTwoWheelerShare: (f) => core.setTwoWheelerShare(f),
    setLaneDiscipline: (x) => core.setLaneDiscipline(x),
    setActiveJunction(id) { core.setActive(id); },
    /** Fit all junctions on the map, or a radius around one. */
    fit({ radius = 75, animate = false, junction = null } = {}) {
      const cs = centres();
      if (junction || cs.length < 2) { const l = layers.get(junction || core.active) || [...layers.values()][0]; l && l.fit({ radius, animate }); return; }
      const lats = cs.map((s) => s.lat), lons = cs.map((s) => s.lon);
      const padLat = 110 / 111000, padLon = 110 / (111000 * Math.cos((lats[0] * Math.PI) / 180));
      map.fitBounds([[Math.min(...lats) - padLat, Math.min(...lons) - padLon], [Math.max(...lats) + padLat, Math.max(...lons) + padLon]], { animate, maxZoom: 19 });
      layers.forEach((l) => l.redraw());
    },
    destroy() { layers.forEach((l) => l.destroy()); layers.clear(); },
  };
}
