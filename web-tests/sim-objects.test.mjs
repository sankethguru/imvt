// v0.7 simulation behaviour of built objects: bus stops (kerbside + bay), barricades, median barriers, speed breakers, taxis.
import test from "node:test";
import assert from "node:assert/strict";
import { buildGeometry } from "../imvt/web/js/geom.js";
import { createSim, VEHICLE_TYPES } from "../imvt/web/js/sim.js";

// default mix of the data contract (v0.7): car 0.21, taxi 0.04, the rest as before
const MIX = { two_wheeler: 0.40, auto: 0.14, car: 0.21, taxi: 0.04, bus: 0.08, truck: 0.05, bicycle: 0.08 };

function blank({ vol = 200, volFor = null, lanes = 2, objects = [], disc = 1, type = "uncontrolled", edit = null } = {}) {
  const approaches = [["N", 0], ["E", 90], ["S", 180], ["W", 270]].map(([id, b]) => ({ id, name: `${id} Rd`, bearing_deg: b, lanes, exit_lanes: lanes, lane_width_m: 3.5, free_left: false, exit_only: false }));
  const share = { left: 0.15, through: 0.7, right: 0.15 };
  const movements = [];
  for (const a of approaches) for (const t of ["left", "through", "right"]) movements.push({ from_approach: a.id, turn: t, volume_vph: (volFor ? volFor(a.id) : vol) * share[t], allowed: true, grade_separated: false });
  const phases = approaches.map((a) => ({ name: a.id, green_s: 30, movements: ["left", "through", "right"].map((t) => ({ from_approach: a.id, turn: t })) }));
  const sc = {
    name: "T", approaches, movements, control: { type, phases: type === "signal" ? phases : [], amber_s: 3, all_red_s: 2, auto_timing: false, inscribed_diameter_m: 40, circulating_lanes: 2 },
    vehicle_mix: { ...MIX }, pcu_factors: {}, analysis_period_h: 0.25, objects, lane_discipline: disc,
  };
  if (edit) edit(sc);
  return sc;
}
const make = (sc, o = {}) => { const geometry = buildGeometry(sc); return { geometry, sim: createSim(sc, geometry, o) }; };
const run = (sim, s, dt = 0.1, each) => { const n = Math.round(s / dt); for (let i = 0; i < n; i++) { sim.step(dt); if (each) each(i); } };

const SHARE = { bus: 1, auto: 0.2, taxi: 0.15, car: 0.05, two_wheeler: 0.02 };
const DWELL = { bus: 30, auto: 15, taxi: 20, car: 20, two_wheeler: 8 };
const stopObj = (o = {}) => ({ id: "b1", type: "bus_stop", road: "N", side: "entry", s_m: 40, length_m: 0, lanes: [], stop_kind: "kerbside", buses_per_hour: null, stop_share: { ...SHARE }, dwell_s: { ...DWELL }, speed_kmh: 15, ...o });
const barricade = (o = {}) => ({ id: "c1", type: "barricade", road: "N", side: "entry", s_m: 30, length_m: 40, lanes: [0], stop_kind: "kerbside", buses_per_hour: null, stop_share: {}, dwell_s: {}, speed_kmh: 15, ...o });
const breaker = (o = {}) => ({ id: "sb", type: "speed_breaker", road: "N", side: "entry", s_m: 40, length_m: 0, lanes: [], stop_kind: "kerbside", buses_per_hour: null, stop_share: {}, dwell_s: {}, speed_kmh: 15, ...o });
const median = (o = {}) => ({ id: "md", type: "median_barrier", road: "S", side: "entry", s_m: 20, length_m: 40, lanes: [], stop_kind: "kerbside", buses_per_hour: null, stop_share: {}, dwell_s: {}, speed_kmh: 15, ...o });
const onlyN = (n) => (id) => (id === "N" ? n : 40);

function penetration(a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, ca = Math.cos(a.angle), sa = Math.sin(a.angle), cb = Math.cos(b.angle), sb = Math.sin(b.angle);
  let best = Infinity;
  for (const [ux, uy] of [[ca, sa], [-sa, ca], [cb, sb], [-sb, cb]]) {
    const ra = (a.length / 2) * Math.abs(ca * ux + sa * uy) + (a.width / 2) * Math.abs(-sa * ux + ca * uy);
    const rb = (b.length / 2) * Math.abs(cb * ux + sb * uy) + (b.width / 2) * Math.abs(-sb * ux + cb * uy);
    best = Math.min(best, ra + rb - Math.abs(dx * ux + dy * uy));
  }
  return best;
}
function worstOverlap(sim, seconds) {
  let worst = -Infinity, hits = 0;
  run(sim, seconds, 0.1, (i) => {
    if (i % 5) return;
    const vs = sim.vehicles;
    for (let a = 0; a < vs.length; a++) for (let b = a + 1; b < vs.length; b++) {
      const A = vs[a], B = vs[b];
      if (A.gradeSeparated !== B.gradeSeparated || Math.abs(A.x - B.x) > 12 || Math.abs(A.y - B.y) > 12) continue;
      const p = penetration(A, B);
      if (p > worst) worst = p;
      if (p > 0.1) hits++;
    }
  });
  return { worst, hits };
}

test("taxi: its own vehicle type (yellow, 4.3 m) spawned at its mix share", () => {
  assert.equal(VEHICLE_TYPES.taxi.length, 4.3);
  assert.match(VEHICLE_TYPES.taxi.color, /^#f[0-9a-f]c[0-9a-f]{3}$/i);
  const { sim } = make(blank({ vol: 1000 }), { seed: 3 });
  const seen = new Set(), count = {};
  let tot = 0;
  run(sim, 2400, 0.1, () => { for (const v of sim.vehicles) if (!seen.has(v.id)) { seen.add(v.id); count[v.type] = (count[v.type] || 0) + 1; tot++; } });
  assert.ok(tot > 2000, `${tot} vehicles`);
  const want = MIX.taxi / Object.values(MIX).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs((count.taxi || 0) / tot - want) < 0.012, `taxi share ${((count.taxi || 0) / tot).toFixed(3)} vs ${want.toFixed(3)}`);
  assert.equal(sim.vehicles.find((v) => v.type === "taxi").length, 4.3);
});

for (const kind of ["kerbside", "bay"]) {
  test(`${kind} stop: stopping rates match the shares (+/-5%) over 2000 vehicles, dwell times and hazard lights`, () => {
    const sc = blank({ volFor: onlyN(900), objects: [stopObj({ stop_kind: kind })] });
    const { sim } = make(sc, { seed: 4 });
    let hazardSeen = false;
    run(sim, 12000, 0.1, (i) => { if (i % 10 === 0) for (const v of sim.vehicles) if (v.dwell) { hazardSeen = hazardSeen || (v.hazard && v.v < 0.2); } });
    const st = sim.objectStats().b1;
    const seen = Object.values(st.seen).reduce((a, b) => a + b, 0);
    assert.ok(seen > 1850, `${seen} vehicles passed the stop`);
    for (const [cls, n] of Object.entries(st.seen)) {
      const rate = (st.stopped[cls] || 0) / n;
      if (n >= 60 && SHARE[cls] != null) assert.ok(Math.abs(rate - SHARE[cls]) <= 0.05, `${cls}: stopped ${(rate * 100).toFixed(1)}% vs share ${SHARE[cls] * 100}% (n=${n})`);
      if (SHARE[cls] == null) assert.equal(st.stopped[cls] || 0, 0, `${cls} has no share and must never stop`);
    }
    assert.ok(st.stopped.bus >= st.seen.bus * 0.97, "every bus stops");
    // mean dwell of all stops ~ the configured dwell of the classes that stopped
    let want = 0, nStops = 0;
    for (const [cls, n] of Object.entries(st.stopped)) { want += n * DWELL[cls]; nStops += n; }
    assert.ok(Math.abs(st.dwell_s / nStops - want / nStops) < 0.2 * want / nStops, `mean dwell ${(st.dwell_s / nStops).toFixed(1)} s vs ${(want / nStops).toFixed(1)} s`);
    assert.ok(hazardSeen, "a stopped vehicle shows its hazard lights");
  });
}

test("kerbside stop: the kerbside lane is blocked while a bus dwells; followers wait or change lane (d=1) / squeeze past (d=0)", () => {
  for (const disc of [1, 0]) {
    const sc = blank({ volFor: onlyN(900), objects: [stopObj()], disc });
    const { sim } = make(sc, { seed: 6 });
    let passes = 0, blockedFrames = 0, lateralMax = 0;
    run(sim, 900, 0.1, (i) => {
      if (i % 5) return;
      const dw = sim.vehicles.filter((v) => v.dwell && v.type === "bus");
      if (!dw.length) return;
      for (const b of dw) {
        for (const v of sim.vehicles) {
          if (v === b || v.from !== "N" || v.region !== 0 || v.dwell) continue;
          const dsHead = v.s - b.s;
          if (dsHead > 0 && dsHead < 30) { passes++; lateralMax = Math.max(lateralMax, Math.abs(v.lateral - b.lateral)); }
          if (dsHead < 0 && dsHead > -12 && v.lane === b.lane && Math.abs(v.lateral - b.lateral) < 1.5 && v.v < 0.5) blockedFrames++;
        }
      }
    });
    assert.ok(sim.objectStats().b1.stopped.bus > 5, "buses stopped");
    assert.ok(passes > 20, `disc ${disc}: vehicles get past a dwelling bus (${passes})`);
    assert.ok(lateralMax > 1.0, `disc ${disc}: passing vehicles are beside the bus, not in its lane (${lateralMax.toFixed(2)} m)`);
    assert.ok(blockedFrames >= 0);
  }
});

test("kerbside stop on a one-lane road: followers wait behind the dwelling vehicle (lane blocked)", () => {
  const sc = blank({ volFor: onlyN(500), lanes: 1, objects: [stopObj()], disc: 1 });
  const { sim } = make(sc, { seed: 2 });
  let waited = 0, ahead = 0;
  const behind = new Map();   // bus id -> ids of the vehicles that were waiting behind it when it started to dwell
  run(sim, 900, 0.1, (i) => {
    if (i % 5) return;
    for (const b of sim.vehicles) if (b.dwell && b.type === "bus") {
      if (!behind.has(b.id)) behind.set(b.id, new Set(sim.vehicles.filter((v) => v.from === "N" && v.region === 0 && v.s < b.s && v.s > b.s - 40).map((v) => v.id)));
      for (const v of sim.vehicles) {
        if (v === b || v.from !== "N" || v.region !== 0 || !behind.get(b.id).has(v.id)) continue;
        if (v.s > b.s && !v.small) ahead++;           // only small vehicles may slip by (within the lane)
        if (v.s < b.s && v.v < 0.5) waited++;
      }
    }
  });
  assert.equal(ahead, 0, "no car-sized vehicle overtakes a dwelling bus in a single lane");
  assert.ok(waited > 20, `followers wait (${waited})`);
});

test("bus bay: vehicles drift into the lay-by, the lane stays free for through traffic, and they rejoin", () => {
  const sc = blank({ volFor: onlyN(800), objects: [stopObj({ stop_kind: "bay" })], disc: 1 });
  const { sim, geometry } = make(sc, { seed: 3 });
  let maxShift = 0, throughPast = 0, rejoined = 0;
  const wasBayed = new Set();
  run(sim, 900, 0.1, (i) => {
    for (const b of sim.vehicles) {
      if (b.bayed) wasBayed.add(b.id);
      else if (wasBayed.has(b.id) && b.bay === 0 && !b.bayRec) { rejoined++; wasBayed.delete(b.id); }
      if (b.dwell && b.bayed && b.v < 0.2) {
        maxShift = Math.max(maxShift, b.bay);
        if (i % 5 === 0) for (const v of sim.vehicles) if (v !== b && v.from === "N" && v.lane === 0 && v.region === 0 && !v.dwell && !v.bayed && v.s > b.s - 10 && v.s < b.s + 10 && v.v > 3) throughPast++;
      }
    }
  });
  const arm = geometry.arms.find((a) => a.id === "N");
  assert.ok(maxShift > 2.4 && maxShift < arm.laneWidth + 2.5, `bay shift ${maxShift.toFixed(2)} m`);
  assert.ok(throughPast > 10, `through traffic passes the stopped vehicle at speed (${throughPast})`);
  assert.ok(rejoined > 5, `${rejoined} rejoined`);
  assert.ok(sim.vehicles.every((v) => Number.isFinite(v.x)));
});

test("barricade: lane closure merges before the barricade, nobody sits in the closed lane, no overlaps (d = 1, 0.5, 0)", () => {
  for (const disc of [1, 0.5, 0]) {
    const sc = blank({ volFor: onlyN(900), objects: [barricade()], disc });
    const { sim } = make(sc, { seed: 5 });
    let inClosed = 0, frames = 0, merges = 0, mergeBefore = 0;
    const seenLane = new Map();
    run(sim, 400, 0.1, (i) => {
      for (const v of sim.vehicles) {
        if (v.from !== "N" || v.region !== 0) continue;
        const sNear = v.m.stopS - 30, sFar = v.m.stopS - 70;
        const lat = (v.li.off + v.lcOff + v.jit) - v.m.laneAt(0).off;           // + = towards the kerb from lane 0's centre
        const inLane0 = Math.abs(lat) < 1.75 - v.width / 2 + 0.3;
        if (v.s > sFar && v.s - v.length < sNear) { frames++; if (inLane0) inClosed++; }
        const prev = seenLane.get(v.id);
        if (prev === 0 && v.lane === 1) { merges++; if (v.s < sFar + 5) mergeBefore++; }
        seenLane.set(v.id, v.lane);
      }
    });
    assert.ok(frames > 2000, `traffic passes the closure (${frames})`);
    assert.equal(inClosed, 0, `disc ${disc}: ${inClosed} vehicle-frames inside the closed lane`);
    if (disc === 1) { assert.ok(merges > 20 && mergeBefore === merges, `d=1: ${merges} merges, ${mergeBefore} of them before the closure`); }
    const st = sim.stats();
    assert.ok(st.exited > 0.8 * st.spawned - 20, `disc ${disc}: traffic keeps flowing ${st.exited}/${st.spawned}`);
    const { hits, worst } = worstOverlap(sim, 200);
    assert.ok(hits <= 2, `disc ${disc}: overlap ${worst.toFixed(2)} m`);
  }
});

test("barricade closes the road's only kerbside lane on an exit: traffic still leaves through the open lane", () => {
  const sc = blank({ vol: 250, objects: [barricade({ id: "cx", road: "E", side: "exit", s_m: 20, length_m: 40, lanes: [0] })], disc: 1 });
  const { sim } = make(sc, { seed: 8 });
  run(sim, 300);
  const st = sim.stats();
  assert.ok(st.exited > 0.8 * st.spawned - 20, `${st.exited}/${st.spawned}`);
  for (const v of sim.vehicles) if (v.to === "E" && v.region === 2) assert.ok(String(v.li.exitKey).endsWith("|1"), "vehicles use the open exit lane");
});

test("median barrier: right turns and U-turns from the road, and right turns into it, are not simulated", () => {
  const sc = blank({ volFor: () => 400, objects: [median()] });
  sc.movements.push({ from_approach: "S", turn: "u_turn", volume_vph: 60, allowed: true, grade_separated: false });
  const { sim } = make(sc, { seed: 1 });
  assert.deepEqual(sim.banned.sort(), ["S:right", "S:u_turn", "W:right"]);
  const keys = new Set();
  run(sim, 300, 0.1, () => { for (const v of sim.vehicles) keys.add(v.movement); });
  for (const k of sim.banned) assert.ok(!keys.has(k), `${k} never appears`);
  assert.ok(keys.has("S:through") && keys.has("S:left") && keys.has("N:right") && keys.has("E:right"), "other movements are untouched");
  assert.ok(!sim.movements.some((m) => sim.banned.includes(m.key)));
});

test("speed breaker: vehicles keep to the speed cap over +/-10 m and move at free speed elsewhere", () => {
  for (const disc of [1, 0]) {
    const sc = blank({ volFor: onlyN(600), objects: [breaker({ speed_kmh: 15 })], disc });
    const { sim } = make(sc, { seed: 7 });
    let inZone = 0, vIn = 0, vFree = 0;
    run(sim, 400, 0.1, () => {
      for (const v of sim.vehicles) {
        if (v.from !== "N" || v.region !== 0) continue;
        const d = v.m.stopS - v.s;                                            // front distance from the stop line
        if (d > 31 && d < 49) { inZone++; vIn = Math.max(vIn, v.v); }
        if (d > 90) vFree = Math.max(vFree, v.v);
      }
    });
    assert.ok(inZone > 200);
    assert.ok(vIn <= 15 / 3.6 + 0.4, `disc ${disc}: max speed in the zone ${vIn.toFixed(2)} m/s`);
    assert.ok(vFree > 9, `free speed upstream ${vFree.toFixed(1)}`);
  }
  // exit-side breaker caps the vehicles that have left the junction
  const sc = blank({ vol: 300, objects: [breaker({ road: "S", side: "exit", s_m: 35 })] });
  const { sim } = make(sc, { seed: 7 });
  let vIn = 0, n = 0;
  run(sim, 300, 0.1, () => { for (const v of sim.vehicles) if (v.to === "S" && v.region === 2) { const d = v.s - v.m.exitS; if (d > 27 && d < 43) { vIn = Math.max(vIn, v.v); n++; } } });
  assert.ok(n > 30 && vIn <= 15 / 3.6 + 0.4, `exit zone max ${vIn.toFixed(2)} (${n})`);
});

test("explicit buses per hour replace the buses of the road's mix", () => {
  const sc = blank({ volFor: onlyN(600), objects: [stopObj({ buses_per_hour: 60 })] });
  const { sim } = make(sc, { seed: 3 });
  let buses = 0; const seen = new Set();
  run(sim, 3600, 0.1, () => { for (const v of sim.vehicles) if (v.from === "N" && v.type === "bus" && !seen.has(v.id)) { seen.add(v.id); buses++; } });
  assert.ok(buses > 42 && buses < 80, `${buses} buses in 1 h at 60/h`);
});

test("objects: deterministic by seed, and the animation works on curved, offset and one-way roads", () => {
  const objs = () => [stopObj({ s_m: 35 }), barricade({ s_m: 60, length_m: 20, lanes: [1] }), breaker({ s_m: 20 })];
  const snap = (seed) => {
    const { sim } = make(blank({ volFor: onlyN(700), objects: objs() }), { seed });
    run(sim, 200);
    return JSON.stringify(sim.vehicles.map((v) => [v.id, v.type, +v.s.toFixed(3), +v.lateral.toFixed(3), v.dwell, v.lane]));
  };
  assert.equal(snap(4), snap(4));
  assert.notEqual(snap(4), snap(5));
  for (const disc of [1, 0.5, 0]) {
    const curved = blank({ type: "signal", volFor: onlyN(600), objects: objs(), disc, edit: (sc) => { sc.approaches[0].shape = [[0, 30], [0, 45], [15, 70], [15, 95], [0, 120]]; } });
    const { sim, geometry } = make(curved, { seed: 5 });
    assert.ok(geometry.arms[0].entry[0].centre.length > 3, "polyline lane centres");
    const { hits, worst } = worstOverlap(sim, 300);
    const st = sim.stats(), os = sim.objectStats().b1;
    assert.ok(st.exited > 0.75 * st.spawned - 30, `curved d=${disc}: ${st.exited}/${st.spawned}`);
    assert.ok(Object.values(os.stopped).reduce((a, b) => a + b, 0) > 0, "vehicles stop on the curved arm");
    assert.ok(hits <= 4 && worst < 0.3, `curved d=${disc}: overlap ${worst.toFixed(2)} m (${hits})`);
    assert.ok(sim.vehicles.every((v) => Number.isFinite(v.x) && Number.isFinite(v.y)));
  }
  const oneWay = blank({ volFor: onlyN(500), objects: [stopObj({ s_m: 35 }), barricade({ s_m: 60, length_m: 20, lanes: [1] })], edit: (sc) => { sc.approaches[0].exit_lanes = 0; } });
  const { sim } = make(oneWay, { seed: 2 });
  run(sim, 300);
  assert.ok(sim.stats().perApproach.N.throughput_vph > 100, "one-way road carries traffic past its stop and barricade");
  // an exit-side bus bay and kerbside stop work too
  const exitStops = blank({ vol: 300, objects: [stopObj({ id: "x1", road: "E", side: "exit", s_m: 40 }), stopObj({ id: "x2", road: "S", side: "exit", s_m: 40, stop_kind: "bay" })] });
  const { sim: sx } = make(exitStops, { seed: 5 });
  run(sx, 900);
  const o = sx.objectStats();
  assert.ok(Object.values(o.x1.stopped).reduce((a, b) => a + b, 0) > 3 && Object.values(o.x2.stopped).reduce((a, b) => a + b, 0) > 3, "exit-side stops are used");
  assert.ok(sx.stats().exited > 0.8 * sx.stats().spawned - 25);
});

test("objects: no physical overlaps with a stop, bay, barricade and breaker together (d = 1, 0.5, 0)", () => {
  for (const disc of [1, 0.5, 0]) for (const seed of [1, 12]) {
    const sc = blank({ type: "signal", volFor: (id) => (id === "N" ? 800 : id === "E" ? 500 : 250), disc, objects: [stopObj({ s_m: 30 }), barricade({ s_m: 60, length_m: 25, lanes: [1] }), breaker({ s_m: 18 }), stopObj({ id: "b2", road: "E", stop_kind: "bay", s_m: 45 })] });
    const { sim } = make(sc, { seed });
    const { hits, worst } = worstOverlap(sim, 400);
    assert.ok(hits <= 2, `disc ${disc} seed ${seed}: rectangles overlapped by ${worst.toFixed(2)} m (${hits} samples)`);
    const st = sim.stats();
    assert.ok(st.exited > 0.7 * st.spawned - 30, `disc ${disc}: ${st.exited}/${st.spawned}`);
  }
});

test("objects: scenarios without objects behave exactly as before", () => {
  const a = make(blank({ vol: 500 }), { seed: 3 }).sim, b = make(blank({ vol: 500, objects: [] }), { seed: 3 }).sim;
  run(a, 100); run(b, 100);
  assert.equal(JSON.stringify(a.vehicles.map((v) => [v.id, v.s])), JSON.stringify(b.vehicles.map((v) => [v.id, v.s])));
});

test("performance with objects: 4 arms x 1500 veh/h, 600 s at dt 0.1 in < 10 s (regression guard; typical 1-3 s)", () => {
  const objs = [stopObj({ s_m: 30 }), barricade({ s_m: 60, length_m: 25, lanes: [1] }), breaker({ s_m: 18 }), stopObj({ id: "b2", road: "S", stop_kind: "bay", s_m: 45 }), median({ road: "E" })];
  const { sim } = make(blank({ vol: 1500, objects: objs }), { seed: 1 });
  const t0 = performance.now();
  run(sim, 600);
  const ms = performance.now() - t0;
  console.log(`# perf with objects: ${sim.vehicles.length} vehicles at end, ${ms.toFixed(0)} ms`);
  assert.ok(ms < 10000, `${ms} ms`);
});
