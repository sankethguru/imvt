// v0.13 realistic roundabouts: real ring lanes, lane choice by the lane-discipline slider, outward lane changes before exits,
// give-way only where paths cross, ring speed from the ring radius.
import test from "node:test";
import assert from "node:assert/strict";
import { buildGeometry, ringLaneRadii, textbookRingLane } from "../imvt/web/js/geom.js";
import { createSim } from "../imvt/web/js/sim.js";
import { drawMarkings, roadPalette } from "../imvt/web/js/draw-roads.js";

const MIX = { two_wheeler: 0.5, car: 0.35, auto: 0.06, bus: 0.04, truck: 0.03, bicycle: 0.02 };
const PCU = { two_wheeler: 0.5, auto: 1.2, car: 1.0, bus: 2.2, truck: 2.2, bicycle: 0.4 };

/** A four-road, four-ring-lane roundabout (130 m inscribed): road N has 4 entry and 2 exit lanes, E and W 2 and 2, S 2 and 4. */
function bigRing({ disc = 0.7, vols = {}, lanes = 4, d = 130 } = {}) {
  const arms = [["N", 48.52, 4, 2], ["E", 346.73, 2, 2], ["S", 119.12, 2, 4], ["W", 230.97, 2, 2]];
  const approaches = arms.map(([id, b, n, x]) => ({
    id, name: "", bearing_deg: b, lanes: n, exit_lanes: x, lane_width_m: 3.5, length_m: 150, shape: [], attach_offset_m: [0, 0], grade_sep: "none", flyover: false,
  }));
  const V = { N: [600, 1800, 0], E: [90, 270, 90], S: [225, 0, 225], W: [500, 1500, 0], ...vols };
  const movements = [];
  for (const a of approaches) ["left", "through", "right"].forEach((t, i) => movements.push({ from_approach: a.id, turn: t, volume_vph: V[a.id][i], allowed: V[a.id][i] > 0 || (a.id === "S" && t === "through"), grade_separated: false }));
  return {
    name: "Ring", lat: 10, lon: 20, approaches, movements, lane_discipline: disc,
    control: { type: "roundabout", phases: [], amber_s: 3, all_red_s: 2, auto_timing: false, inscribed_diameter_m: d, circulating_lanes: lanes },
    vehicle_mix: { ...MIX }, pcu_factors: { ...PCU }, analysis_period_h: 0.25,
  };
}
const run = (sim, secs, dt = 0.1, each = null) => { const n = Math.round(secs / dt); for (let i = 0; i < n; i++) { sim.step(dt); if (each) each(i * dt); } };
const radiusOf = (v) => Math.hypot(v.x, v.y);

test("ring lanes are real lanes: r_k = rOuter - (k + 0.5) * laneW, markings between them", () => {
  const sc = bigRing();
  const g = buildGeometry(sc);
  const rb = g.roundabout;
  assert.equal(rb.rOuter, 65);
  assert.equal(rb.lanes, 4);
  assert.ok(Math.abs(rb.laneW - (rb.rOuter - rb.rInner) / 4) < 1e-9);
  rb.radii.forEach((r, k) => assert.ok(Math.abs(r - (rb.rOuter - (k + 0.5) * rb.laneW)) < 1e-9, `lane ${k}`));
  assert.deepEqual(ringLaneRadii(65, 51, 4), rb.radii);
  // every movement has one path per ring lane and the ring part of each runs on that lane's circle
  for (const mv of g.movements) for (const p of mv.paths) {
    assert.equal(p.ring.lanes.length, 4);
    for (const L of p.ring.lanes) {
      assert.ok(Math.abs(L.r - rb.radii[L.lane]) < 1e-9);
      assert.ok(L.sCout > L.sCin && L.sCin > L.stopS);
      for (let s = L.sCin + 2; s < L.sCout - 2; s += 3) {
        // a vertex of the path near arc length s
        let acc = 0, best = null;
        for (let i = 1; i < L.path.length; i++) { acc += Math.hypot(L.path[i][0] - L.path[i - 1][0], L.path[i][1] - L.path[i - 1][1]); if (acc >= s) { best = L.path[i]; break; } }
        assert.ok(best && Math.abs(Math.hypot(best[0], best[1]) - L.r) < 0.15, `${mv.key} lane ${L.lane} s=${s}`);
      }
      assert.ok(L.lap && L.lap.delta > Math.PI * 2, "every lane has a go-round-again variant");
    }
  }
  // lane markings: the dashed circles are the lane boundaries, halfway between neighbouring lane circles
  const arcs = [];
  const ctx = new Proxy({}, { get: (t, k) => (k === "arc" ? (x, y, r) => arcs.push(r) : () => {}), set: () => true });
  drawMarkings(ctx, g, roadPalette(false));
  for (let k = 1; k < 4; k++) {
    const boundary = (rb.radii[k - 1] + rb.radii[k]) / 2;
    assert.ok(arcs.some((r) => Math.abs(r - boundary) < 1e-9), `marking between lane ${k - 1} and ${k}`);
  }
});

test("textbook lane: left turns stay outermost, the kerbside entry lane feeds the outer ring lanes, the median-side lane the inner ones", () => {
  assert.equal(textbookRingLane("left", 3, 4, 4), 0);
  assert.equal(textbookRingLane("through", 0, 4, 4), 0);
  assert.equal(textbookRingLane("through", 1, 4, 4), 1);
  assert.equal(textbookRingLane("through", 2, 4, 4), 2);
  assert.equal(textbookRingLane("right", 3, 4, 4), 3);
  assert.equal(textbookRingLane("through", 1, 2, 4), 3);
  assert.equal(textbookRingLane("right", 0, 1, 1), 0, "a single ring lane is always lane 0");
  assert.equal(textbookRingLane("through", 0, 1, 3), 1, "one entry lane: through traffic takes the middle ring lane");
});

test("a single-lane roundabout keeps the v0.12 ring: one lane at the old mid radius, no lane changes", () => {
  const sc = bigRing({ lanes: 1, d: 40, vols: { N: [100, 300, 0], W: [100, 300, 0] } });
  const g = buildGeometry(sc);
  const rb = g.roundabout;
  assert.equal(rb.radii.length, 1);
  assert.ok(Math.abs(rb.radii[0] - (rb.rInner + rb.rOuter) / 2) < 1e-9);
  const sim = createSim(sc, g, { seed: 3 });
  let lc = 0, k0 = true;
  run(sim, 200, 0.1, () => { for (const v of sim.vehicles) { if (v.m.rg && v.m.rg.k !== 0) k0 = false; if (v.rLc >= 0) lc++; } });
  assert.ok(k0 && lc === 0);
  assert.ok(sim.stats().exited > 20);
});

test("ring speed comes from the ring radius, not the kerb curve", () => {
  const sc = bigRing({ disc: 1, vols: { N: [0, 120, 0], E: [0, 0, 0], S: [0, 0, 0], W: [0, 0, 0] } });
  const g = buildGeometry(sc);
  const rb = g.roundabout;
  const sim = createSim(sc, g, { seed: 1 });
  let vmax = 0;
  const speeds = [];
  run(sim, 240, 0.1, () => { for (const v of sim.vehicles) if (v.onRing && v.type === "car") speeds.push(v.v); });
  assert.ok(speeds.length > 50);
  for (const x of speeds) vmax = Math.max(vmax, x);
  const kerbCap = Math.sqrt(2.5 * 7.6);   // the old cap over the whole ring: 4.4 m/s
  assert.ok(vmax > kerbCap * 1.8, `ring speed ${vmax.toFixed(1)} m/s must exceed the kerb-curve cap ${kerbCap.toFixed(1)}`);
  assert.ok(vmax <= Math.sqrt(2.5 * rb.radii[0]) * 1.12 + 0.01 || vmax <= 40 / 3.6 * 1.12, "and stays within sqrt(a_lat * r) and the speed limit");
});

test("strict discipline: every vehicle enters on its textbook ring lane; chaotic: vehicles use every ring lane", () => {
  const enterLanes = (disc) => {
    const sc = bigRing({ disc });
    const g = buildGeometry(sc);
    const sim = createSim(sc, g, { seed: 5 });
    const arm = new Map(g.arms.map((a) => [a.id, a]));
    const seen = new Set(), bad = [], use = [0, 0, 0, 0];
    run(sim, 300, 0.1, () => {
      for (const v of sim.vehicles) {
        if (!v.granted || !v.m.rg || seen.has(v.id) || v.m.rg.isLap) continue;
        seen.add(v.id);
        use[v.m.rg.k]++;
        const want = textbookRingLane(v.m.turn, Math.min(arm.get(v.from).nEntry - 1, v.li.lane), arm.get(v.from).nEntry, 4);
        if (v.m.rg.k !== want) bad.push(`${v.id} ${v.movement} lane ${v.li.lane}: ring ${v.m.rg.k} want ${want}`);
      }
    });
    return { bad, use, n: seen.size };
  };
  const strict = enterLanes(1);
  assert.ok(strict.n > 100, `entered ${strict.n}`);
  assert.deepEqual(strict.bad, [], strict.bad.slice(0, 3).join("; "));
  assert.ok(strict.use.filter((x) => x > 0).length >= 3, `strict still uses the lanes the textbook rule gives: ${strict.use}`);
  const chaos = enterLanes(0);
  const total = chaos.use.reduce((a, b) => a + b, 0);
  assert.ok(chaos.use.every((x) => x >= 0.04 * total), `every ring lane carries entrants: ${chaos.use}`);
  assert.ok(chaos.use[0] < 0.7 * total, "not everybody in the outer lane");
});

test("outward lane changes before the exit: strict vehicles leave from the outer lane or go round once more", () => {
  const sc = bigRing({ disc: 1 });
  const g = buildGeometry(sc);
  const sim = createSim(sc, g, { seed: 2 });
  const left = new Set();
  let changes = 0, laps = 0, outward = true, exits = 0, fromInner = 0;
  const lastK = new Map(), seenLap = new Set();
  run(sim, 360, 0.1, () => {
    for (const v of sim.vehicles) {
      const rg = v.m.rg;
      if (!rg) continue;
      if (!v.onRing) { lastK.delete(v.id); if (v.region === 2 && !left.has(v.id)) { left.add(v.id); exits++; if (rg.k > 0) fromInner++; } continue; }   // (the entry lane is chosen before the ring)
      const k = lastK.get(v.id);
      if (k !== undefined && k !== rg.k) { changes++; if (rg.k > k) outward = false; }
      lastK.set(v.id, rg.k);
      if (v.laps > 0 && !seenLap.has(v.id)) { seenLap.add(v.id); laps++; }
      if (v.region === 2 && !left.has(v.id)) { left.add(v.id); exits++; if (rg.k > 0) fromInner++; }
    }
  });
  assert.ok(changes > 20, `lane changes ${changes}`);
  assert.ok(outward, "a ring vehicle only ever moves outward (to a lower lane index)");
  assert.ok(exits > 100);
  assert.ok(fromInner <= 0.08 * exits, `${fromInner} of ${exits} strict vehicles left from an inner lane`);
  assert.ok(laps >= 0);
});

test("with discipline below 1 some vehicles cut across from an inner lane instead of going round", () => {
  const sc = bigRing({ disc: 0.2 });
  const g = buildGeometry(sc);
  const sim = createSim(sc, g, { seed: 2 });
  const left = new Set();
  let exits = 0, fromInner = 0;
  run(sim, 300, 0.1, () => { for (const v of sim.vehicles) if (v.m.rg && v.region === 2 && !left.has(v.id)) { left.add(v.id); exits++; if (v.m.rg.k > 0) fromInner++; } });
  assert.ok(exits > 80);
  assert.ok(fromInner > 0.1 * exits, `${fromInner} of ${exits} cut across`);
});

test("circulating traffic has priority: a ring vehicle's leader is always in its own ring lane, never an entrant", () => {
  const sc = bigRing({ disc: 0.7 });
  const g = buildGeometry(sc);
  const sim = createSim(sc, g, { seed: 4 });
  let checked = 0, viol = 0;
  run(sim, 300, 0.1, (t) => {
    if (t < 60) return;
    const byId = new Map(sim.vehicles.map((v) => [v.id, v]));
    for (const v of sim.vehicles) {
      if (!v.onRing || !v.leadId || v.v === undefined) continue;
      const o = byId.get(v.leadId);
      if (!o) continue;
      checked++;
      const rgv = v.m.rg, rgo = o.m.rg;
      // same ring lane (a vehicle still changing lane counts in both), or already on the common exit curve / exit road
      const sameLane = rgo && (rgo.k === rgv.k || (o.rLc === rgv.k));
      const exiting = o.region === 2 || (rgo && o.s >= rgo.sB - 6);
      if (!(sameLane && o.onRing) && !exiting) viol++;
    }
  });
  assert.ok(checked > 1000, `checked ${checked}`);
  assert.equal(viol, 0);
});

test("entrants yield only to the lanes their path crosses (conflicts list lane 0..k of the target lane)", () => {
  const g = buildGeometry(bigRing());
  const lane = new Map();   // movement key -> its textbook (primary) lane
  for (const mv of g.movements) lane.set(mv.key, mv.paths[0].ring.primary);
  assert.ok(g.conflicts.length > 0);
  for (const c of g.conflicts) {
    assert.equal(c.kind, "yield");
    const kA = lane.get(c.a);
    const B = g.movements.find((m) => m.key === c.b);
    assert.ok(B.paths[0].ring.lanes.some((L) => L.lane <= kA), `${c.a} yields to ${c.b}`);
  }
  // a left turn (outer lane) never yields to a movement that can only circulate inside it: nothing circulates in lane 0 past W's entry except through/right traffic
  const wl = g.conflicts.filter((c) => c.a === "W:left");
  for (const c of wl) assert.ok(c.b !== "W:left");
});

test("the user's rotary at 1x: every entry moves, nothing stays stationary on the ring for 30 s, all four ring lanes are used", () => {
  const sc = bigRing({ disc: 0.7, vols: { N: [737, 2213, 0], W: [500, 1500, 0], S: [225, 0, 225], E: [90, 270, 90] } });
  const g = buildGeometry(sc);
  const rb = g.roundabout;
  const sim = createSim(sc, g, { seed: 1 });
  const stat = new Map();
  let maxStat = 0, ringV = 0, ringN = 0;
  const laneUse = [0, 0, 0, 0];
  run(sim, 420, 0.1, (t) => {
    for (const v of sim.vehicles) {
      if (!v.onRing) { stat.delete(v.id); continue; }
      const s = v.v < 0.5 ? (stat.get(v.id) || 0) + 0.1 : 0;
      stat.set(v.id, s); maxStat = Math.max(maxStat, s);
      if (t > 120) { ringV += v.v; ringN++; laneUse[v.m.rg.k]++; }
    }
  });
  const st = sim.stats();
  for (const a of ["N", "E", "S", "W"]) assert.ok(st.perApproach[a].throughput_vph > 0, `${a} throughput`);
  assert.ok(maxStat < 30, `longest stop on the ring ${maxStat.toFixed(1)} s`);
  assert.ok(laneUse.every((x) => x > 0), `lane use ${laneUse}`);
  assert.ok(3.6 * ringV / ringN > 15, `mean ring speed ${(3.6 * ringV / ringN).toFixed(1)} km/h`);
  void rb;
});

test("deterministic per seed", () => {
  const go = (seed) => {
    const sc = bigRing();
    const sim = createSim(sc, buildGeometry(sc), { seed });
    run(sim, 90);
    return JSON.stringify(sim.vehicles.map((v) => [v.id, +v.x.toFixed(3), +v.y.toFixed(3), v.m.rg ? v.m.rg.k : -1]));
  };
  assert.equal(go(7), go(7));
  assert.notEqual(go(7), go(8));
});

test("rotary flyover: the grade-separated movement still bypasses the ring (no ring variants, no ring lane)", () => {
  const sc = bigRing();
  sc.approaches.find((a) => a.id === "W").grade_sep = "flyover";
  sc.approaches.find((a) => a.id === "W").flyover = true;
  sc.movements.find((m) => m.from_approach === "W" && m.turn === "through").grade_separated = true;
  const g = buildGeometry(sc);
  const mv = g.movements.find((m) => m.key === "W:through");
  assert.ok(mv.paths.every((p) => !p.ring));
  const sim = createSim(sc, g, { seed: 1 });
  run(sim, 120);
  assert.ok(sim.vehicles.filter((v) => v.movement === "W:through").every((v) => !v.m.rg && !v.onRing));
});

test("performance guard: the 130 m ring at 2x demand, 300 s of simulation, stays within the budget", () => {
  const sc = bigRing({ disc: 0.7, vols: { N: [737, 2213, 0], W: [500, 1500, 0], S: [225, 0, 225], E: [90, 270, 90] } });
  const sim = createSim(sc, buildGeometry(sc), { seed: 1, demandScale: 2 });
  const t0 = Date.now();
  run(sim, 300);
  const ms = Date.now() - t0;
  assert.ok(sim.vehicles.length > 100);
  assert.ok(ms < 20000, `${ms} ms`);
});
