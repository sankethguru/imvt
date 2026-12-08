// v0.10 bus lane in the browser sim: buses take the kerbside lane, other traffic keeps out (compliance), the setback is open, delays by class.
import test from "node:test";
import assert from "node:assert/strict";
import { buildGeometry } from "../imvt/web/js/geom.js";
import { createSim } from "../imvt/web/js/sim.js";

const MIX = { two_wheeler: 0.3, car: 0.5, bus: 0.2 };
const PCU = { two_wheeler: 0.5, auto: 1.2, car: 1, taxi: 1, bus: 2.2, truck: 2.2, bicycle: 0.4 };
const share = { left: 0.2, through: 0.6, right: 0.2 };
const mv = (ids) => ids.flatMap((id) => ["left", "through", "right"].map((t) => ({ from_approach: id, turn: t })));

/** 4-arm signal junction, 3 lanes in, 200 m arms; `bus` is W's bus lane (or null). */
export function junction({ bus = null, vol = 400, lanes = 3, mix = MIX, disc = 1 } = {}) {
  const approaches = [["N", 0], ["E", 90], ["S", 180], ["W", 270]].map(([id, b]) => ({ id, name: id, bearing_deg: b, lanes, exit_lanes: 2, lane_width_m: 3.5, free_left: false, exit_only: false, length_m: 200, bus_lane: id === "W" ? bus : null }));
  const movements = [];
  for (const a of approaches) for (const t of ["left", "through", "right"]) movements.push({ from_approach: a.id, turn: t, volume_vph: (typeof vol === "function" ? vol(a.id) : vol) * share[t], allowed: true, grade_separated: false });
  return {
    name: "t", approaches, movements, lane_discipline: disc,
    control: { type: "signal", phases: [{ name: "NS", green_s: 30, movements: mv(["N", "S"]) }, { name: "EW", green_s: 30, movements: mv(["E", "W"]) }], amber_s: 3, all_red_s: 2, auto_timing: false },
    vehicle_mix: { ...mix }, pcu_factors: { ...PCU }, analysis_period_h: 0.25,
  };
}
const make = (sc, o = {}) => { const geometry = buildGeometry(sc); return { geometry, sim: createSim(sc, geometry, { seed: 3, ...o }) }; };

/** Run `s` seconds; count W vehicles seen in lane 0 within the stretch (distance to the stop line between near and far), by class. */
function watch(sc, s, { near = 30, far = 1e9 } = {}) {
  const { sim } = make(sc);
  const seen = { bus: new Set(), otherInStretch: new Set(), busElsewhere: new Set(), otherLane0Setback: new Set(), others: new Set() };
  for (let i = 0; i < s * 10; i++) {
    sim.step(0.1);
    if (i % 2) continue;
    for (const v of sim.vehicles) {
      if (v.from !== "W" || v.region !== 0) continue;
      const d = v.m.stopS - v.s;
      if (v.type === "bus") { if (v.lane === 0) seen.bus.add(v.id); else seen.busElsewhere.add(v.id); continue; }
      seen.others.add(v.id);
      if (v.lane === 0 && d > near && d < far) seen.otherInStretch.add(v.id);
      if (v.lane === 0 && d <= near) seen.otherLane0Setback.add(v.id);
    }
  }
  return { sim, seen };
}

test("compliance 1: buses use the kerbside lane, nobody else does inside the stretch", () => {
  const { seen } = watch(junction({ bus: { start_m: null, end_m: 30, compliance: 1 } }), 300);
  assert.ok(seen.bus.size > 5, `buses seen in lane 0 (${seen.bus.size})`);
  assert.equal(seen.otherInStretch.size, 0, "no other vehicle in lane 0 outside the setback");
});

test("compliance 0: other traffic also drives in the bus lane", () => {
  const { seen } = watch(junction({ bus: { start_m: null, end_m: 30, compliance: 0 } }), 300);
  assert.ok(seen.otherInStretch.size > 10, `others in lane 0 (${seen.otherInStretch.size})`);
});

test("compliance 0.7: about 3 in 10 other vehicles ignore it", () => {
  const { seen } = watch(junction({ bus: { start_m: null, end_m: 30, compliance: 0.7 } }), 600);
  assert.ok(seen.otherInStretch.size > 0);
  assert.ok(seen.otherInStretch.size < 0.6 * seen.others.size, `${seen.otherInStretch.size} of ${seen.others.size}`);
});

test("a part-of-the-road lane: nobody else is in lane 0 inside its stretch", () => {
  const sc = junction({ bus: { start_m: 90, end_m: 30, compliance: 1 } });
  const { sim } = make(sc);
  for (let i = 0; i < 3000; i++) {
    sim.step(0.1);
    if (i % 2) continue;
    for (const v of sim.vehicles) {
      if (v.from !== "W" || v.region !== 0 || v.type === "bus") continue;
      const d = v.m.stopS - v.s;
      assert.ok(!(v.lane === 0 && d > 30 && d < 90), "nobody else inside the stretch");
    }
  }
});

test("inside the setback, obeying left-turners may use the bus lane", () => {
  const { seen } = watch(junction({ bus: { start_m: null, end_m: 40, compliance: 1 } }), 600, { near: 40 });
  assert.equal(seen.otherInStretch.size, 0);
  assert.ok(seen.otherLane0Setback.size > 0, `left-turners crossed into lane 0 in the setback (${seen.otherLane0Setback.size})`);
});

test("stats report bus and other delay; none without buses", () => {
  const { sim } = watch(junction({ bus: { start_m: null, end_m: 30, compliance: 1 } }), 400);
  const st = sim.stats();
  assert.ok(st.bus_delay_s > 0 && st.other_delay_s > 0, `${st.bus_delay_s} ${st.other_delay_s}`);
  const { sim: s2 } = watch(junction({ mix: { car: 0.6, two_wheeler: 0.4 }, bus: { start_m: null, end_m: 30, compliance: 1 } }), 100);
  const st2 = s2.stats();
  assert.equal(st2.bus_delay_s, null);
  assert.equal(st2.other_delay_s, null);
});

test("on a busy 3-lane road the bus lane cuts the buses' delay", () => {
  const delays = (bus) => {
    // the W road carries nearly everything: 3 lanes in, 1300 veh/h, 10% buses; the other roads are quiet
    const { sim } = make(junction({ bus, vol: (id) => (id === "W" ? 1300 : 60), mix: { car: 0.7, two_wheeler: 0.2, bus: 0.1 } }));
    for (let i = 0; i < 9000; i++) sim.step(0.1);
    const st = sim.stats();
    return { bus: st.bus_delay_s, other: st.other_delay_s };
  };
  const base = delays(null);
  const lane = delays({ start_m: null, end_m: 30, compliance: 1 });
  assert.ok(lane.bus < 0.6 * base.bus, `bus ${base.bus.toFixed(1)} -> ${lane.bus.toFixed(1)}`);
  assert.ok(Number.isFinite(lane.other));
});

test("no collisions and everyone gets through (lane mode and chaos mode)", () => {
  const minDist = (sim) => {
    let minD = Infinity;
    for (let i = 0; i < 3000; i++) {
      sim.step(0.1);
      if (i % 5) continue;
      for (const a of sim.vehicles) for (const b of sim.vehicles) if (a.id < b.id && a.length > 4 && b.length > 4) minD = Math.min(minD, Math.hypot(a.x - b.x, a.y - b.y));
    }
    return minD;
  };
  for (const disc of [1, 0.3]) {
    const base = minDist(make(junction({ bus: null, disc, vol: 350 })).sim);
    const { sim } = make(junction({ bus: { start_m: 120, end_m: 30, compliance: 0.7 }, disc, vol: 350 }));
    const minD = minDist(sim);
    const st = sim.stats();
    assert.ok(minD > Math.min(1.5, base - 0.15), `disc ${disc}: min distance ${minD.toFixed(2)} (without the bus lane ${base.toFixed(2)})`);
    assert.ok(st.exited > 0.7 * st.spawned - 40, `disc ${disc}: ${st.exited}/${st.spawned}`);
  }
});

test("a road without a bus lane, or with one on a 1-lane road, is simulated as before", () => {
  const a = make(junction({ lanes: 1, bus: { start_m: null, end_m: 30, compliance: 1 } })).sim;
  const b = make(junction({ lanes: 1, bus: null })).sim;
  for (let i = 0; i < 600; i++) { a.step(0.1); b.step(0.1); }
  assert.equal(a.stats().spawned, b.stats().spawned);
  assert.equal(a.stats().exited, b.stats().exited);
});
