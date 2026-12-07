// v0.9 (Agent S2): free left without a slip road, kerb-lane-left-only, speed limits, highway scale, backlog counter, level of detail.
import test from "node:test";
import assert from "node:assert/strict";
import { buildGeometry } from "../imvt/web/js/geom.js";
import { createSim, TYPE_CAP_KMH, desiredMS } from "../imvt/web/js/sim.js";
import { drawVehicles, drawRoads, roadPalette, makeTransform, vehicleLod, LOD_COUNT } from "../imvt/web/js/draw-roads.js";
import { vehicleCounterText } from "../imvt/web/js/sim-layer.js";

const MIX = { two_wheeler: 0.55, car: 0.21, taxi: 0.04, auto: 0.10, bus: 0.04, truck: 0.03, bicycle: 0.03 };
const PCU = { two_wheeler: 0.5, auto: 1.2, car: 1, taxi: 1, bus: 2.2, truck: 2.2, bicycle: 0.4 };
const share = { left: 0.2, through: 0.6, right: 0.2 };
const mv = (ids) => ids.flatMap((id) => ["left", "through", "right"].map((t) => ({ from_approach: id, turn: t })));

/** 4-arm signal junction; `edit(approach)` tweaks arms, `vol(id)` gives veh/h per approach, phases: N+S together then E+W. */
function junction({ vol = () => 300, edit = null, green = [30, 30], mix = MIX, disc = 1 } = {}) {
  const approaches = [["N", 0], ["E", 90], ["S", 180], ["W", 270]].map(([id, b]) => ({ id, name: id, bearing_deg: b, lanes: 2, exit_lanes: 2, lane_width_m: 3.5, free_left: false, exit_only: false, length_m: 200 }));
  if (edit) for (const a of approaches) edit(a);
  const movements = [];
  for (const a of approaches) for (const t of ["left", "through", "right"]) movements.push({ from_approach: a.id, turn: t, volume_vph: vol(a.id) * share[t], allowed: true, grade_separated: false });
  return {
    name: "t", approaches, movements, lane_discipline: disc,
    control: { type: "signal", phases: [{ name: "NS", green_s: green[0], movements: mv(["N", "S"]) }, { name: "EW", green_s: green[1], movements: mv(["E", "W"]) }], amber_s: 3, all_red_s: 2, auto_timing: false },
    vehicle_mix: { ...mix }, pcu_factors: { ...PCU }, analysis_period_h: 0.25,
  };
}
const make = (sc, o = {}) => { const geometry = buildGeometry(sc); return { geometry, sim: createSim(sc, geometry, { seed: 1, ...o }) }; };
const run = (sim, s, each = null) => { for (let i = 0; i < Math.round(s * 10); i++) { sim.step(0.1); if (each) each(i); } };

test("free left: normal corner path, ignores the signal, waits behind a through vehicle stopped at red in the shared kerbside lane", () => {
  const sc = junction({ vol: (id) => (id === "N" ? 700 : 150), edit: (a) => { if (a.id === "N") a.free_left = true; } });
  const { sim, geometry } = make(sc, { seed: 4 });
  const fl = geometry.movements.find((m) => m.key === "N:left");
  assert.ok(fl.freeLeft && fl.lanes.includes(0) && fl.lanes.includes(1) === false, "starts in the kerbside lane like any left turn");
  let wentOnRed = 0, blocked = 0, minD = Infinity;
  run(sim, 900, (i) => {
    if (i % 3) return;
    const red = sim.signalState("N:through") === "red";
    for (const v of sim.vehicles) {
      if (v.movement !== "N:left" || !v.m.freeLeft) continue;
      if (red && v.region === 1 && v.v > 1) wentOnRed++;
      if (red && v.region === 0 && v.v < 0.3 && v.m.stopS - v.s < 25) {
        // stopped: is a stopped through vehicle of the same lane directly ahead?
        const ahead = sim.vehicles.find((o) => o !== v && o.from === "N" && o.region === 0 && o.lane === v.lane && o.v < 0.3 && o.s > v.s && o.s - o.length - v.s < 3);
        if (ahead) blocked++;
      }
    }
    for (const a of sim.vehicles) for (const b of sim.vehicles) if (a.id < b.id && a.length > 4 && b.length > 4) minD = Math.min(minD, Math.hypot(a.x - b.x, a.y - b.y));
  });
  assert.equal(sim.signalState("N:left"), "none", "the free left has no signal state");
  assert.ok(wentOnRed > 5, `free-left vehicles keep moving through the box while N is red (${wentOnRed})`);
  assert.ok(blocked > 5, `and wait behind a stopped through vehicle in the same lane (${blocked})`);
  assert.ok(minD > 1.5, `no collisions (${minD.toFixed(2)} m)`);
  const st = sim.stats();
  assert.ok(st.exited > 0.8 * st.spawned - 40, `${st.exited}/${st.spawned}`);
});

test("free left gives way: where it merges into a one-lane exit it has conflict zones with the traffic it yields to", () => {
  const sc = junction({ edit: (a) => { if (a.id === "N") a.free_left = true; if (a.id === "E" || a.id === "W") a.exit_lanes = 1; } });
  const { sim } = make(sc);
  const z = sim.movements.find((m) => m.key === "N:left").zones;
  assert.ok(z > 0, `conflict zones ${z}`);
});

test("kerb_lane_left_only: only left turners use lane 0, through and right vehicles use the others", () => {
  const sc = junction({ vol: () => 500, edit: (a) => { a.lanes = 3; a.exit_lanes = 3; if (a.id === "N" || a.id === "S") a.kerb_lane_left_only = true; } });
  for (const disc of [1, 0.4]) {
    sc.lane_discipline = disc;
    const { sim, geometry } = make(sc, { seed: 3 });
    assert.ok(geometry.arms.find((a) => a.id === "N").leftOnly);
    let seen = 0, bad = 0;
    run(sim, 400, (i) => {
      if (i % 5) return;
      for (const v of sim.vehicles) {
        if (v.from !== "N" && v.from !== "S") continue;
        if (v.region !== 0 || v.m.stopS - v.s > 60) continue;
        seen++;
        const inKerbLane = disc === 1 ? v.lane === 0 : Math.abs(v.li.c + v.jit) < 1.0;
        if ((v.m.turn === "left") ? (disc === 1 && v.lane !== 0) : inKerbLane) bad++;
      }
    });
    assert.ok(seen > 100, `samples ${seen}`);
    assert.ok(bad <= (disc === 1 ? 0 : 0.03 * seen), `disc ${disc}: ${bad}/${seen} vehicles in the wrong lane`);
  }
});

test("speed limits: desired speed = min(limit, class cap) with +-10% personal variation; the 95th percentile stays within limit + 10%", () => {
  assert.deepEqual(TYPE_CAP_KMH, { two_wheeler: 90, car: 120, taxi: 120, auto: 50, bus: 80, truck: 70, bicycle: 20 });
  assert.ok(Math.abs(desiredMS("car", 100 / 3.6) - 100 / 3.6) < 1e-9);
  assert.ok(desiredMS("auto", 100 / 3.6) <= 50 / 3.6 + 1e-9 && desiredMS("bicycle", 100 / 3.6) <= 20 / 3.6 + 1e-9 && desiredMS("truck", 100 / 3.6) <= 70 / 3.6 + 1e-9);
  assert.ok(Math.abs(desiredMS("bus", 40 / 3.6) - 9) < 0.1, "urban speeds of the earlier versions are kept at 40 km/h");
  for (const lim of [40, 80, 120]) {
    const sc = junction({ vol: (id) => (id === "N" ? 600 : 80), edit: (a) => { a.speed_kmh = lim; } });
    const { sim } = make(sc, { seed: 5 });
    const sp = [];
    run(sim, 400, (i) => { if (i % 5 === 0) for (const v of sim.vehicles) if (v.region === 0 && v.from === "N" && v.v > 0.5 && !v.dwell) sp.push(v.v * 3.6); });
    sp.sort((a, b) => a - b);
    const p95 = sp[Math.floor(sp.length * 0.95)], max = sp[sp.length - 1];
    assert.ok(sp.length > 300, `samples ${sp.length}`);
    assert.ok(p95 <= lim * 1.1 + 0.5, `limit ${lim}: p95 ${p95.toFixed(1)} km/h`);
    assert.ok(max <= lim * 1.2 + 1, `limit ${lim}: max ${max.toFixed(1)} km/h`);
    assert.ok(p95 > Math.min(lim, 40) * 0.6, `limit ${lim}: vehicles do use the road (${p95.toFixed(1)})`);
  }
});

test("car following is stable at 100+ km/h: no overlaps, no runaway braking, queues form and discharge", () => {
  const sc = junction({ vol: (id) => (id === "N" || id === "S" ? 1400 : 150), edit: (a) => { a.speed_kmh = 110; a.length_m = 300; }, mix: { car: 0.5, two_wheeler: 0.3, truck: 0.1, bus: 0.1 } });
  const { sim } = make(sc, { seed: 2 });
  let minGap = Infinity, hardest = 0, maxV = 0;
  run(sim, 500, (i) => {
    for (const v of sim.vehicles) { hardest = Math.min(hardest, v.acc); maxV = Math.max(maxV, v.v); }
    if (i % 5) return;
    for (const a of sim.vehicles) for (const b of sim.vehicles) {
      if (a.id >= b.id || a.from !== b.from || a.region !== 0 || b.region !== 0 || a.lane !== b.lane || Math.abs(a.jit - b.jit) > 0.4) continue;
      const g = Math.abs(a.s - b.s) - (a.s > b.s ? a.length : b.length) / 1; // along-lane clearance between fronts and tails
      minGap = Math.min(minGap, g - (a.s > b.s ? 0 : 0));
    }
  });
  assert.ok(minGap > -0.2, `min lane clearance ${minGap.toFixed(2)} m`);
  assert.ok(hardest >= -9.0001, `deceleration ${hardest.toFixed(1)}`);
  assert.ok(maxV * 3.6 <= 110 * 1.12, `top speed ${(maxV * 3.6).toFixed(0)} km/h`);
  const st = sim.stats();
  assert.ok(st.exited > 0.6 * st.spawned - 60, `${st.exited}/${st.spawned}`);
});

test("spawn backlog: when the entry cannot take the demand, arrivals queue virtually and are counted as waiting to enter", () => {
  const sc = junction({ vol: (id) => (id === "N" ? 9000 : 100), green: [10, 40] });
  const { sim } = make(sc, { seed: 1 });
  run(sim, 120);
  const st = sim.stats();
  assert.ok(st.waiting > 50, `waiting ${st.waiting}`);
  assert.equal(st.dropped, 0);
  assert.equal(st.onScreen, sim.vehicles.length);
  assert.match(vehicleCounterText(st), /^Vehicles: \d+ on screen · \d+ waiting to enter$/);
  const calm = make(junction({ vol: () => 100 })).sim; run(calm, 60);
  assert.ok(calm.stats().waiting <= 3);
});

test("highway scenario: 15,000 veh/h per direction on 6 lanes at 80 km/h, 600 s in Node under the 20 s budget", () => {
  const ap = (id, b, lanes, len, spd) => ({ id, name: id, bearing_deg: b, lanes, exit_lanes: lanes, lane_width_m: 3.5, free_left: false, exit_only: false, length_m: len, speed_kmh: spd });
  const approaches = [ap("N", 0, 6, 400, 80), ap("E", 90, 3, 300, 50), ap("S", 180, 6, 400, 80), ap("W", 270, 3, 300, 50)];
  const movements = [];
  for (const a of approaches) for (const t of ["left", "through", "right"]) movements.push({ from_approach: a.id, turn: t, volume_vph: (a.lanes === 6 ? 15000 : 2000) * { left: 0.1, through: 0.8, right: 0.1 }[t], allowed: true, grade_separated: false });
  const sc = { name: "Highway", approaches, movements, control: { type: "signal", phases: [{ name: "NS", green_s: 50, movements: mv(["N", "S"]) }, { name: "EW", green_s: 25, movements: mv(["E", "W"]) }], amber_s: 3, all_red_s: 2 },
    vehicle_mix: { ...MIX }, pcu_factors: { ...PCU }, analysis_period_h: 0.25 };
  const { sim } = make(sc);
  const t0 = performance.now();
  let peak = 0;
  run(sim, 600, () => { peak = Math.max(peak, sim.vehicles.length); });
  const s = (performance.now() - t0) / 1000;
  console.log(`# highway 600 s: ${s.toFixed(1)} s, peak ${peak} vehicles, waiting ${sim.stats().waiting}`);
  assert.ok(s < 20, `${s.toFixed(1)} s`);
  assert.ok(peak > 800, `peak ${peak}`);
  assert.ok(sim.stats().waiting > 0, "backlog at this demand");
  assert.ok(sim.stats().exited > 800);
});

test("level of detail: above 800 vehicles (or lod: true) vehicles are drawn as plain rectangles", () => {
  assert.equal(LOD_COUNT, 800);
  assert.equal(vehicleLod(801, {}), true); assert.equal(vehicleLod(799, {}), false);
  assert.equal(vehicleLod(5000, { lod: false }), false); assert.equal(vehicleLod(3, { lod: true }), true);
  const types = ["car", "two_wheeler", "bus", "truck", "auto", "taxi", "bicycle"];
  const vehicles = Array.from({ length: 900 }, (_, i) => ({ type: types[i % 7], x: (i % 30) * 4, y: Math.floor(i / 30) * 4, angle: (i % 8) * 0.4, length: 4, width: 1.8, region: 0, v: 5, acc: 0, stopped: false, jam: i % 50 === 0, gradeSeparated: false, variant: 0 }));
  const log = []; const ctx = new Proxy({ canvas: { width: 100, height: 100 } }, { get: (t, k) => (k in t ? t[k] : (...a) => { log.push(String(k)); }), set(t, k, v) { return true; } });
  const tf = makeTransform({ width: 800, height: 600, dpr: 1, scale: 4 });
  drawVehicles(ctx, vehicles, tf, { palette: roadPalette("map"), gradeSeparated: false });
  const lodSaves = log.filter((k) => k === "save").length;
  log.length = 0;
  drawVehicles(ctx, vehicles.slice(0, 700), tf, { palette: roadPalette("map"), gradeSeparated: false });
  assert.ok(lodSaves <= 3, `simplified drawing uses no per-vehicle save/restore (${lodSaves})`);
  assert.ok(log.filter((k) => k === "save").length >= 700, "full detail saves per vehicle");
  void drawRoads;
});
