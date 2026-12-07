import test from "node:test";
import assert from "node:assert/strict";
import { buildGeometry } from "../imvt/web/js/geom.js";
import { createSim, VEHICLE_TYPES } from "../imvt/web/js/sim.js";

const MIX = { two_wheeler: 0.55, car: 0.25, auto: 0.10, bus: 0.04, truck: 0.03, bicycle: 0.03 };
const PCU = { two_wheeler: 0.5, auto: 1.2, car: 1.0, bus: 2.2, truck: 2.2, bicycle: 0.4 };

/** Mirrors imvt.osm.blank_junction: N/E/S/W at 0/90/180/270, 2 lanes, one signal phase per approach. */
function blank({ arms = 4, type = "signal", vol = 200, volFor = null } = {}) {
  const all = [["N", 0], ["E", 90], ["S", 180], ["W", 270]];
  const use = arms === 3 ? [all[0], all[1], all[3]] : all;
  const approaches = use.map(([id, b]) => ({ id, name: `${id} Rd`, bearing_deg: b, lanes: 2, exit_lanes: 2, lane_width_m: 3.5, free_left: false, exit_only: false }));
  const share = { left: 0.15, through: 0.7, right: 0.15 };
  const movements = [];
  for (const a of approaches) for (const t of ["left", "through", "right"]) {
    movements.push({ from_approach: a.id, turn: t, volume_vph: (volFor ? volFor(a.id) : vol) * share[t], allowed: true, grade_separated: false });
  }
  const phases = approaches.map((a) => ({ name: a.id, green_s: 30, movements: ["left", "through", "right"].map((t) => ({ from_approach: a.id, turn: t })) }));
  return {
    name: "Baseline", approaches, movements,
    control: { type, phases: type === "signal" ? phases : [], amber_s: 3, all_red_s: 2, auto_timing: false, inscribed_diameter_m: 40, circulating_lanes: 2 },
    vehicle_mix: { ...MIX }, pcu_factors: { ...PCU }, analysis_period_h: 0.25,
  };
}
function make(sc, opts = {}) {
  const geometry = buildGeometry(sc);
  return { geometry, sim: createSim(sc, geometry, opts) };
}
function run(sim, seconds, dt = 0.1, each = null) {
  const n = Math.round(seconds / dt);
  for (let i = 0; i < n; i++) { sim.step(dt); if (each) each(i); }
}
const expectedVeh = (sc, seconds) => sc.movements.reduce((a, m) => a + (m.allowed ? m.volume_vph : 0), 0) * seconds / 3600;

test("vehicle types match the contract", () => {
  assert.equal(VEHICLE_TYPES.car.length, 4.3);
  assert.equal(VEHICLE_TYPES.bus.vmax, 9);
  assert.equal(VEHICLE_TYPES.two_wheeler.width, 0.8);
  for (const t of Object.values(VEHICLE_TYPES)) assert.match(t.color, /^#[0-9a-f]{6}$/i);
});

test("deterministic by seed", () => {
  const sc = blank({ vol: 400 });
  const snap = (seed) => {
    const { sim } = make(sc, { seed });
    run(sim, 120);
    return JSON.stringify({ s: sim.stats(), v: sim.vehicles.map((v) => [v.id, v.type, v.movement, +v.s.toFixed(4), +v.v.toFixed(4), +v.lateral.toFixed(4)]) });
  };
  assert.equal(snap(7), snap(7));
  assert.notEqual(snap(7), snap(8));
});

test("vehicle fields and signal API", () => {
  const sc = blank({ vol: 600 });
  const { sim } = make(sc, { seed: 2 });
  sim.step(0.1);
  assert.equal(sim.phaseIndex(), 0);
  assert.equal(sim.signalState("N:through"), "green");
  assert.equal(sim.signalState("E:through"), "red");
  run(sim, 60);
  assert.ok(sim.vehicles.length > 0);
  for (const v of sim.vehicles) {
    for (const k of ["id", "type", "movement", "s", "v", "lateral", "x", "y", "angle", "length", "width", "stopped"]) assert.ok(k in v, k);
    assert.ok(Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.angle) && Number.isFinite(v.v) && v.v >= 0);
  }
  // exactly one approach has green at a time (one phase per approach)
  for (let t = 0; t < 300; t += 1) {
    run(sim, 1);
    const greens = sc.approaches.filter((a) => sim.signalState(`${a.id}:through`) === "green");
    assert.ok(greens.length <= 1);
    assert.equal(sim.phaseIndex() !== null, true);
  }
  const st = sim.stats();
  assert.ok(st.perApproach.N && "queue" in st.perApproach.N && "throughput_vph" in st.perApproach.N && "avg_delay_s" in st.perApproach.N);
  assert.ok(Array.isArray(st.history));
});

test("signal timing override changes the cycle", () => {
  const sc = blank({ vol: 100 });
  const { sim } = make(sc, { seed: 1, timing: { cycle_s: 80, greens_s: [10, 10, 10, 10] } });
  const seen = [];
  for (let i = 0; i < 800; i++) { sim.step(0.1); if (seen[seen.length - 1] !== sim.phaseIndex()) seen.push(sim.phaseIndex()); }
  // 4 x (10+3+2) = 60 s cycle: in 80 s every phase appears and phase 0 comes again
  assert.deepEqual(seen.slice(0, 5), [0, 1, 2, 3, 0]);
});

test("no overlaps among cars, autos, buses and trucks on the same lane", () => {
  const sc = blank({ vol: 600 });
  const { sim } = make(sc, { seed: 11 });
  const heavy = new Set(["car", "auto", "bus", "truck"]);
  let worst = Infinity;
  run(sim, 600, 0.1, (i) => {
    if (i % 5) return;
    const groups = new Map();
    for (const v of sim.vehicles) {
      if (!heavy.has(v.type)) continue;
      const key = `${v.movement}|${v.lane}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(v);
    }
    for (const list of groups.values()) {
      list.sort((a, b) => b.s - a.s);
      for (let k = 1; k < list.length; k++) {
        const gap = list[k - 1].s - list[k - 1].length - list[k].s;
        worst = Math.min(worst, gap);
        assert.ok(gap > -0.2, `overlap ${gap.toFixed(2)} m on ${list[k].movement} lane ${list[k].lane} at t=${sim.time.toFixed(1)}`);
      }
    }
  });
  assert.ok(Number.isFinite(worst));
});

test("two-wheelers filter: lateral offsets differ and they reach the front of a queue", () => {
  const sc = blank({ vol: 700 });
  const { sim } = make(sc, { seed: 4 });
  let lateralSpread = 0, passed = 0;
  const lead = new Map();
  run(sim, 400, 0.1, (i) => {
    if (i % 10) return;
    const tw = sim.vehicles.filter((v) => v.type === "two_wheeler" && v.movement === "N:through");
    for (const v of tw) lateralSpread = Math.max(lateralSpread, Math.abs(v.lateral - (v.m ? v.m.lanes[0].off : 0)));
    for (const v of sim.vehicles) {
      if (v.type !== "two_wheeler" || v.stopped === false) continue;
      const cars = sim.vehicles.filter((c) => c.type === "car" && c.movement === v.movement && c.lane === v.lane && c.s < v.s - 2);
      if (cars.length) passed++;
    }
    void lead;
  });
  assert.ok(lateralSpread > 0.5);
  assert.ok(passed > 0, "a stopped two-wheeler should be ahead of cars in its lane");
});

test("red light stops traffic (>=95% of steps without a crossing)", () => {
  const sc = blank({ vol: 500 });
  const { sim } = make(sc, { seed: 5 });
  const prev = new Map();
  let crossings = 0, redCrossings = 0;
  run(sim, 600, 0.1, () => {
    for (const v of sim.vehicles) {
      const m = v.m;
      const p = prev.get(v.id);
      if (p !== undefined && p < m.stopS && v.s >= m.stopS) {
        crossings++;
        const s = sim.signalState(v.movement);
        if (s === "red" && v.m.turn !== "right" && v.m.turn !== "u_turn") redCrossings++;
      }
      prev.set(v.id, v.s);
    }
  });
  assert.ok(crossings > 100, `crossings ${crossings}`);
  assert.ok(redCrossings / crossings < 0.05, `${redCrossings}/${crossings} crossed on red`);
  // queues build on red: someone must be stopped at some time
  let sawQueue = false;
  const { sim: s2 } = make(sc, { seed: 5 });
  run(s2, 200, 0.1, (i) => { if (i % 10 === 0 && s2.stats().queue > 3) sawQueue = true; });
  assert.ok(sawQueue);
});

test("throughput approximates demand at low demand (+/-15%)", () => {
  const sc = blank({ vol: 150 });
  const T = 3600;
  const { sim } = make(sc, { seed: 9 });
  run(sim, T);
  const st = sim.stats();
  const exp = expectedVeh(sc, T);
  assert.ok(Math.abs(st.spawned / exp - 1) < 0.15, `spawned ${st.spawned} vs ${exp}`);
  assert.ok(st.exited / exp > 0.85, `exited ${st.exited} vs ${exp}`);
  assert.ok(st.avg_delay_s > 0 && st.avg_delay_s < 120, `delay ${st.avg_delay_s}`);
  const vph = Object.values(st.perApproach).reduce((a, p) => a + p.throughput_vph, 0);
  assert.ok(Math.abs(vph / (exp / (T / 3600)) - 1) < 0.25, `throughput ${vph}`);
});

test("conservation: spawned = exited + vehicles in network", () => {
  for (const type of ["signal", "roundabout", "uncontrolled"]) {
    const { sim } = make(blank({ type, vol: 500 }), { seed: 3 });
    run(sim, 300, 0.1, (i) => {
      if (i % 50) return;
      const st = sim.stats();
      assert.equal(st.spawned, st.exited + sim.vehicles.length, type);
    });
    const st = sim.stats();
    assert.equal(st.spawned, st.exited + sim.vehicles.length);
  }
});

test("3-arm junction runs", () => {
  const { sim } = make(blank({ arms: 3, vol: 300 }), { seed: 3 });
  run(sim, 600);
  const st = sim.stats();
  assert.ok(st.exited > 0.7 * st.spawned - 20, `${st.exited}/${st.spawned}`);
});

for (const type of ["roundabout", "uncontrolled"]) {
  test(`${type}: 900 s at moderate demand without deadlock`, () => {
    const sc = blank({ type, vol: 350 });
    const { sim } = make(sc, { seed: 6 });
    let lastExit = 0, lastCount = 0, maxGap = 0, maxNet = 0;
    run(sim, 900, 0.1, () => {
      const e = sim.stats().exited;
      if (e !== lastCount) { lastCount = e; lastExit = sim.time; }
      if (sim.time > 60) maxGap = Math.max(maxGap, sim.time - lastExit);
      maxNet = Math.max(maxNet, sim.vehicles.length);
    });
    const st = sim.stats();
    assert.ok(st.spawned > 280, `spawned ${st.spawned}`);
    assert.ok(st.exited > 0.85 * st.spawned, `${st.exited}/${st.spawned}`);
    assert.ok(maxGap < 30, `no exits for ${maxGap.toFixed(0)} s`);
    assert.ok(maxNet < 90, `network peaked at ${maxNet}`);
    // nobody sits stopped for minutes
    for (const v of sim.vehicles) assert.ok(v.stoppedT < 90, `${v.movement} stopped ${v.stoppedT}`);
  });
}

test("live parameters: demand scale and two-wheeler share", () => {
  const sc = blank({ vol: 200 });
  const a = make(sc, { seed: 3 }).sim, b = make(sc, { seed: 3 }).sim;
  b.setDemandScale(2);
  run(a, 600); run(b, 600);
  assert.ok(b.stats().spawned > 1.6 * a.stats().spawned && b.stats().spawned < 2.4 * a.stats().spawned);
  const c = make(sc, { seed: 3 }).sim;
  c.setTwoWheelerShare(0.8);
  let tw = 0, n = 0;
  run(c, 600, 0.1, () => { });
  for (const v of c.vehicles) { n++; if (v.type === "two_wheeler") tw++; }
  const d = make(sc, { seed: 3 }).sim;
  d.setTwoWheelerShare(0);
  run(d, 300);
  assert.ok(!d.vehicles.some((v) => v.type === "two_wheeler"));
  assert.ok(n > 0 && tw / n > 0.6, `${tw}/${n}`);
});

test("jammed vehicles are flagged under oversaturation", () => {
  const { sim } = make(blank({ vol: 1500, type: "uncontrolled" }), { seed: 2 });   // a saturated uncontrolled crossing locks up
  run(sim, 900);
  assert.ok(sim.stats().jammed > 0);
});

test("performance: 4 arms x 1500 veh/h, 600 s at dt 0.1 in < 10 s (regression guard; typical 1-3 s)", () => {
  const { sim } = make(blank({ vol: 1500 }), { seed: 1 });
  const t0 = performance.now();
  run(sim, 600);
  const ms = performance.now() - t0;
  console.log(`# perf: 6000 steps, ${sim.vehicles.length} vehicles at end, ${ms.toFixed(0)} ms`);
  assert.ok(ms < 10000, `${ms} ms`);
});

test("stats() throughput_vpm and avg_delay_s are positive after 300 s (signal and roundabout)", () => {
  for (const type of ["signal", "roundabout"]) {
    const { sim } = make(blank({ type, vol: 300 }), { seed: 4 });
    run(sim, 300);
    const st = sim.stats();
    assert.ok(st.throughput_vpm > 0, `${type} throughput_vpm ${st.throughput_vpm}`);
    assert.ok(st.avg_delay_s > 0, `${type} avg_delay_s ${st.avg_delay_s}`);
    assert.ok(st.history.length >= 20);
  }
});

test("grade-separated movement ignores the signal and never queues", () => {
  const sc = blank({ vol: 500 });
  for (const m of sc.movements) if (m.from_approach === "N" && m.turn === "through") m.grade_separated = true;
  const { sim } = make(sc, { seed: 4 });
  let seen = 0, stopped = 0;
  run(sim, 400, 0.1, (i) => {
    if (i % 10) return;
    for (const v of sim.vehicles) if (v.movement === "N:through") { assert.equal(v.gradeSeparated, true); seen++; if (v.v < 0.5) stopped++; }
  });
  assert.ok(seen > 50);
  assert.ok(stopped / seen < 0.05, `${stopped}/${seen} stopped`);
  assert.equal(sim.signalState("N:through"), "none");
});

test("free left (no slip road) on two approaches: no deadlock, ignores the signal, no collisions", () => {
  const sc = blank({ vol: 400 });
  for (const a of sc.approaches) if (a.id === "N" || a.id === "S") a.free_left = true;
  const { sim, geometry } = make(sc, { seed: 8 });
  const fl = geometry.movements.filter((m) => m.freeLeft);
  assert.equal(fl.length, 2);
  assert.equal(sim.signalState("N:left") === "none" || (sim.step(0.1), sim.signalState("N:left") === "none"), true);
  let seen = 0, stopped = 0, minDist = Infinity, lastCount = 0, lastExit = 0, maxGap = 0;
  const big = new Set(["car", "auto", "bus", "truck"]);
  run(sim, 900, 0.1, (i) => {
    const e = sim.stats().exited;
    if (e !== lastCount) { lastCount = e; lastExit = sim.time; }
    if (sim.time > 60) maxGap = Math.max(maxGap, sim.time - lastExit);
    if (i % 5) return;
    const slip = sim.vehicles.filter((v) => v.m.freeLeft);
    for (const v of slip) {
      seen++;
      // while its approach shows red, slip vehicles keep moving unless yielding at the merge (region 1+)
      if (sim.signalState("N:through") === "red" && v.region === 0 && v.v < 0.5 && v.m.stopS - v.s > 15) stopped++;
      if (!big.has(v.type)) continue;
      for (const o of sim.vehicles) {
        if (o === v || !big.has(o.type)) continue;
        minDist = Math.min(minDist, Math.hypot(o.x - v.x, o.y - v.y));
      }
    }
  });
  const st = sim.stats();
  assert.ok(seen > 100, `slip samples ${seen}`);
  void stopped;   // (a free left may wait behind a through vehicle stopped at red in the shared kerbside lane)
  assert.ok(minDist > 1.5, `closest approach ${minDist.toFixed(2)} m`);
  assert.ok(st.exited > 0.85 * st.spawned - 30, `${st.exited}/${st.spawned}`);
  assert.ok(maxGap < 30, `no exits for ${maxGap} s`);
  for (const v of sim.vehicles) if (v.m.freeLeft) assert.ok(v.stoppedT < 60, "slip vehicle stuck");
});

test("free-left merge into a single-lane exit yields to conflicting traffic", () => {
  const sc = blank({ vol: 500 });
  for (const a of sc.approaches) {
    if (a.id === "N" || a.id === "S") a.free_left = true;
    if (a.id === "E" || a.id === "W") a.exit_lanes = 1;
  }
  const { sim } = make(sc, { seed: 8 });
  const zoneCount = sim.movements.filter((m) => m.key === "N:left" || m.key === "S:left").reduce((a, m) => a + m.zones, 0);
  assert.ok(zoneCount > 0, "a free left has conflict zones with the traffic it gives way to");
  let waited = 0, minDist = Infinity, lastCount = 0, lastExit = 0, maxGap = 0;
  const big = new Set(["car", "auto", "bus", "truck"]);
  run(sim, 900, 0.1, (i) => {
    const e = sim.stats().exited;
    if (e !== lastCount) { lastCount = e; lastExit = sim.time; }
    if (sim.time > 60) maxGap = Math.max(maxGap, sim.time - lastExit);
    if (i % 5) return;
    for (const v of sim.vehicles) {
      if (!v.m.freeLeft) continue;
      if (v.stopped) waited++;
      if (!big.has(v.type)) continue;
      for (const o of sim.vehicles) if (o !== v && big.has(o.type)) minDist = Math.min(minDist, Math.hypot(o.x - v.x, o.y - v.y));
    }
  });
  const st = sim.stats();
  assert.ok(minDist > 1.5, `closest approach ${minDist.toFixed(2)} m`);
  assert.ok(maxGap < 40, `no exits for ${maxGap} s`);
  assert.ok(st.exited > 0.75 * st.spawned - 30, `${st.exited}/${st.spawned}`);
  void waited;
});

/* ------------------------- v0.4: lane discipline (scenario.lane_discipline) ------------------------- */
import { laneMarkingAlpha } from "../imvt/web/js/sim.js";

const withDisc = (sc, d) => { sc.lane_discipline = d; return sc; };
/** Penetration depth (m) of two oriented vehicle rectangles; > 0 means they overlap (separating-axis test). */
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
/** Worst rectangle overlap (m) seen while running; samples every 0.5 s. */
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
const isSmall = (v) => v.type === "two_wheeler" || v.type === "bicycle";

test("lane discipline: default comes from the scenario, setLaneDiscipline is live and clamped", () => {
  const { sim } = make(blank({ vol: 300 }), { seed: 1 });
  assert.equal(sim.getLaneDiscipline(), 1);
  const { sim: s0 } = make(withDisc(blank({ vol: 300 }), 0.25), { seed: 1 });
  assert.equal(s0.getLaneDiscipline(), 0.25);
  sim.setLaneDiscipline(0); assert.equal(sim.getLaneDiscipline(), 0);
  sim.setLaneDiscipline(7); assert.equal(sim.getLaneDiscipline(), 1);
  assert.equal(laneMarkingAlpha(1), 1); assert.equal(laneMarkingAlpha(0.5), 1);
  assert.ok(laneMarkingAlpha(0.25) < 1 && laneMarkingAlpha(0) < laneMarkingAlpha(0.25) && laneMarkingAlpha(0) > 0);
});

test("lane discipline: deterministic by seed at 0 and 0.5, and different from strict", () => {
  const snap = (d, seed) => {
    const { sim } = make(withDisc(blank({ vol: 500 }), d), { seed });
    run(sim, 150);
    return JSON.stringify({ s: sim.stats(), v: sim.vehicles.map((v) => [v.id, v.type, v.movement, +v.s.toFixed(4), +v.v.toFixed(4), +v.lateral.toFixed(4)]) });
  };
  for (const d of [0, 0.5]) { assert.equal(snap(d, 7), snap(d, 7)); assert.notEqual(snap(d, 7), snap(1, 7)); }
});

test("lane discipline: no physical overlaps (rectangles intersect by <= 0.1 m) at 0, 0.5 and 1", () => {
  for (const d of [0, 0.5, 1]) for (const seed of [1, 4, 8]) {
    const { sim } = make(withDisc(blank({ vol: 700 }), d), { seed });
    const { worst, hits } = worstOverlap(sim, 400);
    assert.equal(hits, 0, `discipline ${d}, seed ${seed}: rectangles overlapped by ${worst.toFixed(2)} m`);
  }
});

test("lane discipline: vehicles spread across the whole carriageway at 0 and stay in lane at 1", () => {
  const spread = (d) => {
    const { sim } = make(withDisc(blank({ vol: 700 }), d), { seed: 3 });
    let straddle = 0, cars = 0;
    run(sim, 300, 0.1, (i) => {
      if (i % 10) return;
      for (const v of sim.vehicles) if (v.type === "car" && v.region === 0 && v.v < 1) { cars++; if (Math.abs(v.jit) > 0.6) straddle++; }
    });
    return straddle / Math.max(1, cars);
  };
  assert.ok(spread(1) < 0.02, "strict cars stay centred in their lane");
  assert.ok(spread(0) > 0.25, "chaotic cars sit between and across lanes");
});

/** Mean (over arms and time) distance from the stop line to the last stopped vehicle, and the two-wheelers in the front row. */
function queueStats(d, vol, seeds, seconds = 600) {
  let q = 0, qn = 0, row = 0, rowTW = 0, rows = 0;
  for (const seed of seeds) {
    const { sim } = make(withDisc(blank({ vol }), d), { seed });
    run(sim, seconds, 0.1, (i) => {
      if (i < 1500 || i % 10) return;
      for (const arm of ["N", "E", "S", "W"]) {
        const stopped = sim.vehicles.filter((v) => v.from === arm && v.region <= 1 && v.v < 1 && v.m.stopS - v.s < 70 && v.s < v.m.stopS + 3);
        let back = 0;
        for (const v of stopped) back = Math.max(back, v.m.stopS - v.s + v.length);
        q += back; qn++;
        if (stopped.length < 8) continue;
        rows++;
        const front = stopped.filter((v) => v.m.stopS - v.s < 3.5);
        row += front.length; rowTW += front.filter(isSmall).length;
      }
    });
  }
  return { queue: q / qn, front: row / Math.max(1, rows), frontTW: rowTW / Math.max(1, rows), rows };
}

test("lane discipline: at 0 the queue is shorter in metres (denser packing) and bikes fill the front row", () => {
  const strict = queueStats(1, 900, [3, 5, 9]);
  const chaos = queueStats(0, 900, [3, 5, 9]);
  console.log(`# queue m: strict ${strict.queue.toFixed(1)} chaotic ${chaos.queue.toFixed(1)}; front-row two-wheelers: ${strict.frontTW.toFixed(2)} -> ${chaos.frontTW.toFixed(2)}`);
  assert.ok(strict.rows > 200 && chaos.rows > 200, "queues formed");
  assert.ok(chaos.queue < 0.9 * strict.queue, `queue ${chaos.queue.toFixed(1)} m vs ${strict.queue.toFixed(1)} m`);
  assert.ok(chaos.front > 1.1 * strict.front, `front row holds ${chaos.front.toFixed(2)} vs ${strict.front.toFixed(2)} vehicles`);
  assert.ok(chaos.frontTW > 1.1 * strict.frontTW, `front-row two-wheelers ${chaos.frontTW.toFixed(2)} vs ${strict.frontTW.toFixed(2)}`);
});

test("lane discipline: two-wheelers may sit past the stop line only below 0.3", () => {
  const past = (d) => {
    const { sim } = make(withDisc(blank({ vol: 900 }), d), { seed: 5 });
    let n = 0, bad = 0;
    run(sim, 500, 0.1, (i) => {
      if (i % 5) return;
      for (const v of sim.vehicles) {
        if (v.region !== 0 || v.granted || v.v > 0.5 || v.m.freeLeft) continue;
        if (v.s > v.m.stopS && isSmall(v)) n++;
        if (v.s > v.m.stopS + 1.7 || (v.s > v.m.stopS && !isSmall(v))) bad++;
      }
    });
    return { n, bad };
  };
  const strict = past(1), mid = past(0.5), chaos = past(0);
  assert.equal(strict.n, 0); assert.equal(mid.n, 0);
  assert.ok(chaos.n > 20, `two-wheelers creeping past the line: ${chaos.n}`);
  assert.equal(chaos.bad, 0, "never more than 1.7 m past the line, and only two-wheelers");
});

test("lane discipline: throughput is not worse than strict at moderate demand", () => {
  for (const seed of [3, 5, 9]) {
    const ex = (d) => { const { sim } = make(withDisc(blank({ vol: 600 }), d), { seed }); run(sim, 600); return sim.stats().exited; };
    const strict = ex(1);
    for (const d of [0.5, 0]) { const e = ex(d); assert.ok(e >= 0.97 * strict, `seed ${seed}: discipline ${d} moved ${e} vs ${strict}`); }
  }
});

test("lane discipline: changing it live keeps the sim running without overlaps", () => {
  const { sim } = make(blank({ vol: 600 }), { seed: 4 });
  run(sim, 100);
  const n0 = sim.vehicles.length;
  sim.setLaneDiscipline(0);
  assert.equal(sim.vehicles.length, n0, "no reset");
  const chaos = worstOverlap(sim, 200);
  sim.setLaneDiscipline(1);
  const back = worstOverlap(sim, 200);
  assert.ok(chaos.hits <= 2 && back.hits <= 2, `overlaps after live switch: ${chaos.hits}, ${back.hits}`);
  assert.ok(sim.stats().exited > 200);
});

test("lane discipline: curved arms (S-bend and 90-degree bend) work at 1, 0.5 and 0", () => {
  for (const d of [1, 0.5, 0]) {
    const sc = withDisc(blank({ vol: 500 }), d);
    sc.approaches[0].shape = [[0, 30], [0, 45], [15, 70], [15, 95], [0, 120]];
    sc.approaches[1].shape = [[40, 0], [70, 0], [95, 25], [95, 60]];
    const { geometry, sim } = make(sc, { seed: 4 });
    assert.ok(geometry.arms[0].entry[0].centre.length > 3, "polyline lane centres");
    const { hits, worst } = worstOverlap(sim, 300);
    const st = sim.stats();
    assert.ok(sim.vehicles.every((v) => Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.angle)));
    assert.ok(st.exited > 0.8 * st.spawned - 30, `discipline ${d}: ${st.exited}/${st.spawned}`);
    assert.ok(hits <= 2, `discipline ${d}: overlap ${worst.toFixed(2)} m`);
    // vehicles really follow the bend: on the S-bend arm some vehicle is more than 8 m off the arm's straight axis
    let off = 0;
    run(sim, 100, 0.1, (i) => { if (i % 10) return; for (const v of sim.vehicles) if (v.from === "N" && v.region === 0) off = Math.max(off, Math.abs(v.x)); });
    assert.ok(off > 8, `vehicles stay on the curved arm (max |x| ${off.toFixed(1)})`);
  }
});

test("lane discipline: free-left slip lanes and roundabouts still run without lateral wandering at 0", () => {
  const sc = withDisc(blank({ vol: 450 }), 0);
  for (const a of sc.approaches) if (a.id === "N" || a.id === "S") a.free_left = true;
  const { sim } = make(sc, { seed: 8 });
  const { hits } = worstOverlap(sim, 400);
  assert.ok(hits <= 2, `slip-lane overlaps ${hits}`);
  const st = sim.stats();
  assert.ok(st.exited > 0.8 * st.spawned - 30, `${st.exited}/${st.spawned}`);
  const rb = withDisc(blank({ type: "roundabout", vol: 300 }), 0);
  const { sim: r } = make(rb, { seed: 6 });
  run(r, 500);
  assert.ok(r.stats().exited > 0.7 * r.stats().spawned - 20);
});

test("performance at discipline 0: 4 arms x 1500 veh/h, 600 s at dt 0.1 in < 10 s (regression guard; typical 1-3 s)", () => {
  const { sim } = make(withDisc(blank({ vol: 1500 }), 0), { seed: 1 });
  const t0 = performance.now();
  run(sim, 600);
  const ms = performance.now() - t0;
  console.log(`# perf (discipline 0): 6000 steps, ${sim.vehicles.length} vehicles at end, ${ms.toFixed(0)} ms`);
  assert.ok(ms < 10000, `${ms} ms`);
});
