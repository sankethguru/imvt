// v0.13.2: roads up to 2,000 m (links up to ~4 km), the colour-block (level of detail) governor and the long-road warm-up.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as E from "../imvt/web/js/scenario-edit.js";
import * as O from "../imvt/web/js/objects.js";
import { scenarioToNetwork, addJunction, connectArms, linkLength } from "../imvt/web/js/network-edit.js";
import { destinationPoint } from "../imvt/web/js/geo.js";
import { createLodGovernor, LOD_COUNT } from "../imvt/web/js/draw-roads.js";
import { createSimCore, warmupFor, WARMUP_S, WARMUP_MAX_S } from "../imvt/web/js/sim-layer.js";
import { createNetworkSimCore, networkWarmupFor, NET_WARMUP_S, NET_WARMUP_MAX_S } from "../imvt/web/js/network-sim-layer.js";
import { createNetworkSim } from "../imvt/web/js/network-sim.js";

const clone = (x) => JSON.parse(JSON.stringify(x));
const tmpl = JSON.parse(fs.readFileSync(new URL("./ui-template4.json", import.meta.url)));
const FIX = JSON.parse(fs.readFileSync(new URL("./network-v08.json", import.meta.url)));
const arm = (s, id) => s.approaches.find((a) => a.id === id);
const at = (lat, lon) => ({ ...clone(tmpl), lat, lon });

/** J1 -- L1 -- J2 (J1:E joined to J2:W), every arm `armLen` m, `inflow` veh/h on every boundary arm. */
function pair(armLen, inflow, bnd = 2000) {
  const n = clone(FIX.cases[0].network);
  n.junctions = n.junctions.slice(0, 2);
  n.links = n.links.filter((l) => l.id === "L1");
  n.inflows = {};
  for (const j of n.junctions) for (const a of j.scenario.approaches) {
    const linked = n.links.some((l) => (l.a.junction === j.id && l.a.arm === a.id) || (l.b.junction === j.id && l.b.arm === a.id));
    a.length_m = linked ? armLen : bnd;
    if (!linked) n.inflows[`${j.id}:${a.id}`] = inflow;
  }
  return n;
}

/* ------------------------------------------------------------------ limits */
test("every JS road limit is 2,000 m and mirrors the model", () => {
  assert.deepEqual(E.LIMITS.length, [40, 2000]);
  assert.equal(E.BUS_LANE.maxStart, 2000);
  assert.deepEqual(E.OBJECT_LIMITS.s_m, [0, 2000]);
  assert.deepEqual(E.OBJECT_LIMITS.length_m, [0, 2000]);
  assert.equal(E.LANE_CHANGE.sMax, 2000);
  assert.equal(O.MAX_STRETCH, 2000);
  assert.equal(E.SHAPE_LIMIT_M, 2000);
});

test("a typed length of 1500 m sticks; 2500 m clamps to 2000 m; the advanced table range matches", () => {
  const s = at(12.9716, 77.5946);
  const a = E.setLengthExact(s, "N", 1500);
  assert.equal(arm(a, "N").length_m, 1500);
  assert.deepEqual(E.validateModel(a), []);
  assert.equal(arm(E.setLengthExact(s, "N", 2500), "N").length_m, 2000);
  assert.equal(arm(E.setLengthExact(s, "N", 2000), "N").length_m, 2000);
  assert.equal(arm(E.setLengthExact(s, "N", 30), "N").length_m, 40);
});

test("lane changes, bus lanes and objects may sit anywhere on a 1.5 km road", () => {
  let s = E.setLengthExact(at(12.9716, 77.5946), "N", 1500);
  assert.equal(E.laneChangeMax(arm(s, "N")), 1499);
  s = E.setLengthExact(s, "N", 2000);
  assert.equal(E.laneChangeMax(arm(s, "N")), 1999);
  const bl = E.normBusLane({ start_m: 1800, end_m: 30, compliance: 0.7 }, arm(s, "N"));
  assert.equal(bl.start_m, 1800);
  assert.equal(E.normBusLane({ start_m: 2600, end_m: 30 }, arm(s, "N")).start_m, 2000);
  const stop = O.newObject(s, O.itemByKey("bus_stop"), { road: "N", side: "entry", s_m: 25 });
  const b = E.addObject(s, stop);
  const c = E.updateObject(b, stop.id, { s_m: 1750 });
  assert.equal(E.getObject(c, stop.id).s_m, 1750);
});

test("connecting two junctions 3.9 km apart works (a link of ~3.8 km); 5.5 km is refused", () => {
  const o = { lat: 12.9716, lon: 77.5946 };
  const p = destinationPoint(o, 90, 3900);
  let net = scenarioToNetwork(at(o.lat, o.lon));
  net = addJunction(net, at(p.lat, p.lon)).network;
  const r = connectArms(net, { junction: "J1", arm: "E" }, { junction: "J2", arm: "W" });
  assert.ok(!r.error, r.error);
  const len = linkLength(r.network, r.network.links[0]);
  assert.ok(len > 3700 && len < 3900, `link ${len} m`);
  const far = destinationPoint(o, 90, 5500);
  const net2 = addJunction(scenarioToNetwork(at(o.lat, o.lon)), at(far.lat, far.lon)).network;
  assert.match(connectArms(net2, { junction: "J1", arm: "E" }, { junction: "J2", arm: "W" }).error, /Too far/);
});

/* ------------------------------------------------------------------ level-of-detail governor */
/** A fake clock for the governor. */
function clockAt() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test("LOD governor: the old rule flickers when drawing blocks is cheaper than detail (the bug), the governor does not", () => {
  // the old rule: blocks when the smoothed vehicle-draw time > 20 ms, detail when < 12 ms; detail costs 30 ms, blocks 5 ms (a slow machine)
  let frameMs = 0, lod = false, oldSwitches = 0;
  for (let f = 0; f < 600; f++) {
    const cost = lod ? 5 : 30;
    frameMs = frameMs * 0.8 + cost * 0.2;
    const prev = lod;
    if (frameMs > 20) lod = true; else if (frameMs < 12 && lod) lod = false;
    if (lod !== prev) oldSwitches++;
  }
  assert.ok(oldSwitches >= 20, `old rule switched ${oldSwitches} times in 600 frames`);
  // the governor on the same machine: one switch to blocks, then it stays
  const ck = clockAt(), g = createLodGovernor({ now: ck.now });
  let switches = 0, last = false;
  for (let f = 0; f < 600; f++) {
    ck.tick(16);
    const lodNow = g.frame(400);
    if (lodNow !== last) { switches++; last = lodNow; }
    g.record(lodNow ? 5 : 30);
  }
  assert.equal(switches, 1, "one switch to blocks, no flicker");
  assert.equal(g.lod, true);
});

test("LOD governor: count hysteresis (blocks above 800, detail only at or below 560) and a 2 s minimum in each mode", () => {
  const ck = clockAt(), g = createLodGovernor({ now: ck.now });
  const run = (n, seconds, ms = 4) => { const out = []; for (let t = 0; t < seconds * 1000; t += 16) { ck.tick(16); out.push(g.frame(n)); g.record(ms); } return out; };
  assert.equal(LOD_COUNT, 800);
  run(700, 3); assert.equal(g.lod, false);
  run(801, 0.1); assert.equal(g.lod, true, "above 800");
  // hovering around the threshold never switches back inside the dead band
  for (let i = 0; i < 400; i++) { ck.tick(16); g.frame(i % 2 ? 790 : 570); g.record(4); }
  assert.equal(g.lod, true, "570-790 keeps blocks");
  const before = g.switches;
  run(561, 5); assert.equal(g.lod, true, "561 is still above 70%");
  run(560, 0.1); assert.equal(g.lod, false, "560 goes back to detail");
  assert.equal(g.switches, before + 1);
  // minimum dwell: right after a switch the mode is held for 2 s whatever the count does
  run(900, 1.5); assert.equal(g.lod, false, "held for 2 s");
  run(900, 0.8); assert.equal(g.lod, true);
});

test("LOD governor: a slow machine goes to blocks after a smoothed (not single-frame) slow average, and detail waits for the learned cost to fit", () => {
  const ck = clockAt(), g = createLodGovernor({ now: ck.now });
  for (let f = 0; f < 200; f++) { ck.tick(16); g.frame(300); g.record(f === 50 ? 80 : 6); }   // one slow frame is not enough
  assert.equal(g.lod, false);
  for (let f = 0; f < 200; f++) { ck.tick(16); g.frame(300); g.record(30); }
  assert.equal(g.lod, true);
  // fewer vehicles, but 300 vehicles cost 30 ms (0.1 ms each): detail comes back only when n x 0.1 ms < 12 ms, i.e. under 120 vehicles
  for (let f = 0; f < 400; f++) { ck.tick(16); g.frame(200); g.record(2); }
  assert.equal(g.lod, true, "200 vehicles would cost ~20 ms");
  for (let f = 0; f < 400; f++) { ck.tick(16); g.frame(100); g.record(2); }
  assert.equal(g.lod, false);
});

test("LOD governors are independent (Option A and B never share state)", () => {
  const ck = clockAt(), a = createLodGovernor({ now: ck.now }), b = createLodGovernor({ now: ck.now });
  ck.tick(5000); a.frame(900); b.frame(100);
  assert.equal(a.lod, true); assert.equal(b.lod, false);
});

/* ------------------------------------------------------------------ warm-up on long roads */
test("warm-up: 30 s / 60 s as before on ordinary roads, the drive time of the longest road on long ones (capped)", () => {
  const sc = at(12.9716, 77.5946);
  assert.equal(warmupFor(sc), WARMUP_S);
  const long = clone(sc); for (const a of long.approaches) a.length_m = 2000;
  const w = warmupFor(long);
  assert.ok(w > 150 && w <= WARMUP_MAX_S, `${w}`);
  const mid = clone(sc); for (const a of mid.approaches) a.length_m = 500;
  assert.ok(warmupFor(mid) > WARMUP_S && warmupFor(mid) < w);
  const net = pair(120, 600, 120);
  assert.equal(networkWarmupFor(net), NET_WARMUP_S);
  assert.ok(networkWarmupFor(pair(2000, 600)) > NET_WARMUP_S && networkWarmupFor(pair(2000, 600)) <= NET_WARMUP_MAX_S);
});

test("a 2 km road already has traffic near the junction when it is built (no minutes of empty road at 1x)", () => {
  const sc = clone(tmpl); for (const a of sc.approaches) a.length_m = 2000;
  const core = createSimCore({ scenario: sc });
  const near = core.sim.vehicles.filter((v) => Math.hypot(v.x, v.y) < 150).length;
  assert.ok(near >= 5, `${near} vehicles within 150 m of the junction`);
  assert.ok(core.sim.vehicles.length > near, "and more on the way");
  const st = core.stats();
  assert.equal(st.spawned, st.exited + st.inNetwork, "the books still balance");
  core.destroy();
});

test("a network with 2 km links already has traffic near the junctions when it is built", () => {
  const core = createNetworkSimCore({ network: pair(1000, 900) });
  const vs = core.sim.vehicles;
  const near = vs.filter((v) => Math.hypot(v.x, v.y) < 150).length;
  assert.ok(near >= 5, `${near} vehicles near a junction centre`);
  core.destroy();
});

/* ------------------------------------------------------------------ long roads do not slow the sim */
test("performance: two junctions on 2 km links and 2 km roads at 3000 veh/h per boundary arm, 300 s in < 25 s (regression guard; typical ~4 s)", () => {
  let best = Infinity, worst = 0;
  for (let k = 0; k < 2 && best > 25000; k++) {
    const net = createNetworkSim(pair(1000, 3000), null, { seed: 1 });
    const t0 = performance.now();
    for (let t = 0; t < 300; t += 0.1) { const s0 = performance.now(); net.step(0.1); worst = Math.max(worst, performance.now() - s0); }
    best = Math.min(best, performance.now() - t0);
    console.log(`# perf long links: ${net.vehicles.length} vehicles at end, ${best.toFixed(0)} ms for 3000 steps, worst step ${worst.toFixed(1)} ms`);
  }
  assert.ok(best < 25000, `${best.toFixed(0)} ms`);
  assert.ok(worst < 500, `worst step ${worst.toFixed(0)} ms`);
});
