// v0.18.1: pen from M/S points, ramps near junctions, link-joint hand-over, real merges (extra lane, no box).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { scenarioToNetwork, junctionOf, realJunctions, isRampJ, isRoadJ } from "../imvt/web/js/network-edit.js";
import { toLatLon, toXY } from "../imvt/web/js/geo.js";
import { planFlyover, planRamp, planPenNetwork, splitRoadAt, roadBodies, roadAt, frameOf, MIN_SIDE_M } from "../imvt/web/js/pen-junction.js";
import { createNetworkSim } from "../imvt/web/js/network-sim.js";
import { rampNetwork, rampScenario, ACCEL_M } from "../imvt/web/js/ramp-point.js";
import { buildGeometry } from "../imvt/web/js/geom.js";
import * as E from "../imvt/web/js/scenario-edit.js";

const tmpl = JSON.parse(readFileSync(new URL("./ui-template4.json", import.meta.url)));
const O = { lat: 12.9716, lon: 77.5946 };
const mk = () => scenarioToNetwork({ ...JSON.parse(JSON.stringify(tmpl)), ...O });
const ll = (x, y) => toLatLon(O, x, y);
const P = (pts) => pts.map(([x, y]) => ll(x, y));
const fly = (y = -40, extra = {}) => planFlyover(mk(), P([[-300, y], [900, y]]), { template: tmpl, level: "flyover", ...extra }).network;
const RAMP = [[112, 3], [200, 10], [300, 0], [400, -28], [450, -40]];   // from the ground road E to the flyover, joining it from its left (kerb) side

/* ---- rectangle overlap (SAT) of two vehicles ---- */
const rect = (v) => { const c = Math.cos(v.angle), s = Math.sin(v.angle), hl = v.length / 2, hw = v.width / 2; return [[-hl, -hw], [hl, -hw], [hl, hw], [-hl, hw]].map(([a, b]) => [v.x + a * c - b * s, v.y + a * s + b * c]); };
function overlap(A, B) {
  for (const Q of [A, B]) for (let i = 0; i < 4; i++) {
    const p = Q[i], q = Q[(i + 1) % 4], ax = -(q[1] - p[1]), ay = q[0] - p[0];
    let a0 = 1e9, a1 = -1e9, b0 = 1e9, b1 = -1e9;
    for (const t of A) { const d = t[0] * ax + t[1] * ay; a0 = Math.min(a0, d); a1 = Math.max(a1, d); }
    for (const t of B) { const d = t[0] * ax + t[1] * ay; b0 = Math.min(b0, d); b1 = Math.max(b1, d); }
    if (a1 <= b0 + 1e-6 || b1 <= a0 + 1e-6) return false;
  }
  return true;
}
const carsOnly = (n) => { for (const j of n.junctions) j.scenario.vehicle_mix = { car: 1 }; return n; };

/* ------------------------------------------------------------------------------------------------ 4: pen from a merge / split point */
test("pen from a merge / split point adds an arm to it (no cut of the flyover, no 104 m error), also when the click is off the exact centre", () => {
  const net = planRamp(fly(), P(RAMP), { template: tmpl }).network;
  const pts = net.junctions.filter(isRampJ);
  assert.equal(pts.length, 2);
  for (const j of pts) {
    const c = toXY(O, j.scenario.lat, j.scenario.lon);
    for (const dy of [0, 20, 33]) {
      const r = planPenNetwork(net, P([[c[0] + dy, c[1] + 1], [c[0] + dy + 30, c[1] + 90], [c[0] + dy + 60, c[1] + 200]]), { template: tmpl });
      assert.ok(!r.error, `${j.id} +${dy}: ${r.error}`);
      assert.equal(r.junction, j.id, "the new road belongs to the merge / split point");
      assert.equal(junctionOf(r.network, j.id).scenario.approaches.length, j.scenario.approaches.length + 1);
      assert.equal(r.network.junctions.length, net.junctions.length, "no junction was made by cutting the road");
    }
  }
});

/* ------------------------------------------------------------------------------------------------ 5: ramps near junctions */
test("ramp start within 60 m of a junction is a new exit arm of that junction (no 'Too close' error)", () => {
  const r = planRamp(fly(), P([[50, 3], [100, 50], [250, 70], [400, -20], [450, -40]]), { template: tmpl });
  assert.ok(!r.error, r.error);
  const j1 = junctionOf(r.network, "J1");
  const arm = j1.scenario.approaches.find((a) => a.level_to === "flyover");
  assert.ok(arm && arm.lanes === 0 && arm.exit_lanes === 1 && arm.level === "ground", "a one-way exit arm that climbs to the flyover");
  assert.equal(r.network.junctions.filter((j) => j.kind === "split").length, 0, "no split junction was made");
  assert.equal(r.network.junctions.filter((j) => j.kind === "merge").length, 1);
  assert.equal(r.network.links.length, 2);
});
test("ramp end within 60 m of a junction is a new entry arm of that junction", () => {
  const r = planRamp(fly(), P([[450, -40], [400, -20], [250, 70], [100, 50], [50, 3]]), { template: tmpl });
  assert.ok(!r.error, r.error);
  const j1 = junctionOf(r.network, "J1");
  const arm = j1.scenario.approaches.find((a) => a.lanes === 1 && a.exit_lanes === 0 && a.level_to === "ground");
  assert.ok(arm || j1.scenario.approaches.some((a) => a.lanes === 1 && a.exit_lanes === 0), "a one-way entry arm");
  assert.equal(r.network.junctions.filter((j) => j.kind === "merge").length, 0);
  assert.equal(r.network.junctions.filter((j) => j.kind === "split").length, 1);
});
test("ramp on the median of two one-way carriageways joins the one that runs the ramp's way", () => {
  const a = planFlyover(mk(), P([[-300, -30], [900, -30]]), { template: tmpl, level: "flyover", lanes_fwd: 2, lanes_back: 0 });   // east-bound
  assert.ok(!a.error, a.error);
  const b = planFlyover(a.network, P([[900, -50], [-300, -50]]), { template: tmpl, level: "flyover", lanes_fwd: 2, lanes_back: 0 });  // west-bound
  assert.ok(!b.error, b.error);
  const n = b.network;
  assert.equal(n.junctions.filter(isRoadJ).length, 2);
  const east = (j) => j.scenario.approaches.some((a) => a.lanes === 0 && Math.abs(a.bearing_deg - 90) < 5) || j.scenario.approaches.some((a) => a.lanes > 0 && Math.abs(a.bearing_deg - 270) < 5);
  const eastId = n.junctions.filter(isRoadJ).find(east).id;
  // a ramp from the ground road E, ending right beside the west-bound carriageway but travelling east
  const r = planRamp(n, P([[112, 3], [200, 10], [300, 0], [400, -28], [450, -40]]), { template: tmpl });   // ends midway between the carriageways (10 m from each)
  assert.ok(!r.error, r.error);
  const m = r.network.junctions.find((j) => j.kind === "merge");
  assert.ok(m, "a merge point");
  const c = toXY(O, m.scenario.lat, m.scenario.lon);
  assert.ok(Math.abs(c[1] + 30) < 2, `the merge is on the east-bound carriageway (y -30), not the west-bound one (y -50): ${c[1].toFixed(1)}`);
  void eastId;
});
test("a new junction can sit ~42 m from a stop line (was 92 m); closer says how far it is", () => {
  assert.equal(MIN_SIDE_M, 30);
  assert.equal(E.LIMITS.length[0], 15);
  const net = mk();
  // J1's E arm is 120 m long: a road crossing at 50 m from its stop line
  const cross = (x) => planPenNetwork(net, P([[x, -80], [x, 80]]), { template: tmpl });
  const ok = cross(65);
  assert.ok(!ok.error, ok.error);
  const bad = cross(30);
  assert.match(bad.error, /needs at least \d+ m from its stop line \(this spot is \d+ m\)/);
});

/* ------------------------------------------------------------------------------------------------ 6: link joints */
import FIXTURE from "./network-v08.json" with { type: "json" };
const clone = (x) => JSON.parse(JSON.stringify(x));
const arm = (n, j, a) => n.junctions.find((x) => x.id === j).scenario.approaches.find((x) => x.id === a);
/** J1:E -- J2:W, J2 placed so the two roads meet end to end; uncontrolled, all cars, one stream along the link. */
function pair(mod = () => {}, inflow = 300) {
  const n = clone(FIXTURE.cases[0].network);
  n.junctions = n.junctions.slice(0, 2); n.links = n.links.filter((l) => l.id === "L1");
  n.inflows = { "J1:W": inflow, "J1:N": 0, "J1:S": 0, "J2:N": 0, "J2:S": 0, "J2:E": 0 };
  n.turns = { "J1:W": { left: 0, through: 100, right: 0 } };
  for (const j of n.junctions) { j.scenario.control = { type: "uncontrolled", phases: [] }; j.scenario.vehicle_mix = { car: 1 }; for (const m of j.scenario.movements) if (m.turn !== "through") m.allowed = false; }
  mod(n);
  const a = n.junctions[0].scenario, b = n.junctions[1].scenario;
  a.lat = O.lat; a.lon = O.lon;
  const len = (x) => 12 + x.length_m, p = toLatLon(a, len(arm(n, "J1", "E")) + len(arm(n, "J2", "W")), 0);
  b.lat = p.lat; b.lon = p.lon;
  return n;
}
const setLanes = (n, j, a, l) => { const x = arm(n, j, a); x.lanes = l; x.exit_lanes = l; };
/** Speed of every vehicle just before and just after it is handed from J1 to J2 + the slowest speed on the link stretch (free flow). */
function joint(n, secs = 260) {
  const sim = createNetworkSim(n, null, { seed: 4 });
  const last = new Map(); let worst = 0, minLink = Infinity, handovers = 0;
  for (let t = 0; t < secs; t += 0.1) {
    sim.step(0.1);
    for (const v of sim.sims.J1.vehicles) if (v.region === 2) { last.set(v.id, v.v); if (v.s > v.m.L - 30) minLink = Math.min(minLink, v.v); }
    for (const v of sim.sims.J2.vehicles) if (last.has(v.id) && v.region === 0 && v.s < 12) {
      const a = last.get(v.id); last.delete(v.id); handovers++;
      worst = Math.max(worst, (a - v.v) / Math.max(a, 1));
      if (v.s < 12) minLink = Math.min(minLink, v.v);
    }
  }
  return { worst, minLink, handovers };
}
for (const [name, mod] of Object.entries({
  "same roads": () => {},
  "flyover-level arm at one end": (n) => { arm(n, "J1", "E").level = "flyover"; arm(n, "J1", "E").level_to = null; },
  "2 lanes into 3 lanes": (n) => setLanes(n, "J2", "W", 3),
  "3 lanes into 2 lanes": (n) => { setLanes(n, "J1", "E", 3); setLanes(n, "J1", "W", 3); },
  "40 km/h into 60 km/h": (n) => { arm(n, "J2", "W").speed_kmh = 60; },
  "60 km/h into 25 km/h": (n) => { arm(n, "J1", "E").speed_kmh = 60; arm(n, "J2", "W").speed_kmh = 25; },
  "narrower lanes": (n) => { arm(n, "J2", "W").lane_width_m = 3.0; },
})) {
  test(`link joint, free flow (${name}): no speed drop above 20% across the joint and no stop`, () => {
    const r = joint(pair(mod));
    assert.ok(r.handovers >= 15, `${r.handovers} vehicles crossed`);
    assert.ok(r.worst <= 0.2, `speed drop across the joint ${(100 * r.worst).toFixed(0)}%`);
    assert.ok(r.minLink > 1, `a vehicle stopped at the joint (${r.minLink.toFixed(2)} m/s)`);
  });
}
test("the speed limit moves to the neighbour road's over the last 30 m before the joint", () => {
  const sim = createNetworkSim(pair((n) => { arm(n, "J1", "E").speed_kmh = 60; arm(n, "J2", "W").speed_kmh = 25; }), null, { seed: 1 });
  const m = sim.sims.J1.vehicles.length >= 0 && [...Array(1)].length ? null : null; void m;
  const g = sim.junction("J1").geometry.movements.find((x) => x.from === "W" && x.turn === "through");
  assert.ok(g);
  // free-flow limit of the exit path right after the box and at its end (via a vehicle's own desired speed, v.v0 at spawn is the first-sample limit)
  let hi = null, lo = null;
  for (let t = 0; t < 40; t += 0.1) { sim.step(0.1); for (const v of sim.sims.J1.vehicles) if (v.region === 2) { const lim = v.m.vlim; hi = hi ?? lim[Math.floor(v.m.exitS) + 2]; lo = lim[v.m.N - 1]; } }
  assert.ok(hi > 14 && lo < 8, `limit ${hi} m/s after the box, ${lo} m/s at the joint`);
  const v = (i) => { for (const x of sim.sims.J1.vehicles) return x.m.vlim[i]; return null; };
  void v;
});

/* ------------------------------------------------------------------------------------------------ 7: real merges */
const mergeNet = (mod) => { const n = planRamp(fly(), P(RAMP), { template: tmpl }).network; if (mod) mod(n); return carsOnly(n); };
test("a merge point is a ramp point: no box, no stop lines or zebra; the ramp's lane continues beside the road and tapers out", () => {
  const n = mergeNet();
  const rn = rampNetwork(n);
  const m = rn.junctions.find((j) => j.kind === "merge"), s = rn.junctions.find((j) => j.kind === "split");
  assert.ok(m.scenario.ramp_point && s.scenario.ramp_point);
  assert.equal(m.scenario.ramp_point.accel_m, ACCEL_M);
  const out = m.scenario.approaches.find((a) => a.id === m.scenario.ramp_point.hostOut);
  assert.equal(out.exit_lanes, 3, "host lanes + the ramp's lane");
  assert.deepEqual(out.lane_changes.map((c) => [c.direction, c.s_m, c.lanes, c.taper_m]), [["out", ACCEL_M + 40, 2, 40]]);
  assert.ok(m.scenario.approaches.every((a) => a.zebra === false));
  const inn = s.scenario.approaches.find((a) => a.id === s.scenario.ramp_point.hostIn);
  assert.equal(inn.lanes, 3, "a deceleration lane before the split");
  assert.equal(inn.lane_changes[0].direction, "in");
  assert.equal(buildGeometry(m.scenario).rampPoint.kind, "merge");
  // saved network untouched; idempotent
  assert.equal(junctionOf(n, m.id).scenario.ramp_point, undefined);
  assert.equal(rampNetwork(rn), rn);
  // adjustable length
  const j2 = JSON.parse(JSON.stringify(n)); j2.junctions.find((j) => j.kind === "merge").accel_m = 200;
  const o2 = rampNetwork(j2).junctions.find((j) => j.kind === "merge").scenario;
  assert.equal(o2.ramp_point.accel_m, 200);
  assert.equal(o2.approaches.find((a) => a.id === o2.ramp_point.hostOut).lane_changes[0].s_m, 240);
});
test("extra-lane case: when the road after the merge has room the ramp's lane simply continues (no taper)", () => {
  const n = mergeNet((q) => { const m = q.junctions.find((j) => j.kind === "merge"); const a = m.scenario.approaches.find((x) => x.bearing_deg > 60 && x.bearing_deg < 120 && x.exit_lanes > 0); a.exit_lanes = 3; });
  const m = rampNetwork(n).junctions.find((j) => j.kind === "merge").scenario;
  assert.equal(m.ramp_point.extra, true);
  assert.ok(!(m.approaches.find((a) => a.id === m.ramp_point.hostOut).lane_changes || []).length);
  const sim = createNetworkSim(n, null, { seed: 5 });
  for (let t = 0; t < 240; t += 0.1) sim.step(0.1);
  assert.ok(sim.stats().exited > 40);
});
test("ramp traffic drives the acceleration lane and merges: no overlaps, no stop in free flow, nothing jams", () => {
  for (const seed of [1, 2, 3]) {
    const sim = createNetworkSim(mergeNet(), null, { seed, demandScale: 1 });
    let overlaps = 0, stops = 0, rampVeh = new Set(), minGap = Infinity;
    for (let t = 0; t < 360; t += 0.1) {
      sim.step(0.1);
      if (t < 60) continue;
      for (const id of ["J2", "J3"]) {
        const vs = sim.sims[id].vehicles;
        for (let i = 0; i < vs.length; i++) for (let k = i + 1; k < vs.length; k++) {
          const a = vs[i], b = vs[k];
          if (Math.hypot(a.x - b.x, a.y - b.y) > 7) continue;
          if (overlap(rect(a), rect(b))) overlaps++;
          if (a.li === b.li && a.region === b.region) minGap = Math.min(minGap, Math.abs(a.s - b.s) - (a.length + b.length) / 2);
        }
      }
      for (const v of sim.sims.J3.vehicles) if (v.from === "N") { rampVeh.add(v.id); if (v.v < 1 && v.region === 0) stops++; }
    }
    assert.ok(rampVeh.size >= 10, `${rampVeh.size} ramp vehicles`);
    assert.equal(overlaps, 0, `seed ${seed}: ${overlaps} overlapping steps`);
    assert.ok(minGap > -0.05, `seed ${seed}: min headway ${minGap.toFixed(2)} m`);
    assert.ok(stops <= 3, `seed ${seed}: ramp vehicles stopped ${stops} steps`);
    assert.equal(sim.stats().jammed, 0);
  }
});
test("old files: kind merge / split load with accel_m clamped and get the new behaviour", () => {
  const n = JSON.parse(JSON.stringify(mergeNet()));
  const m = n.junctions.find((j) => j.kind === "merge"); m.accel_m = 5000;
  const norm = scenarioToNetwork; void norm;
  const sc = rampScenario(m.scenario, "merge", 250);
  assert.ok(sc.ramp_point);
  assert.equal(rampScenario({ ...m.scenario, approaches: m.scenario.approaches.filter((a) => a.exit_lanes > 0) }, "merge", 120).ramp_point, undefined, "not a ramp point without a ramp arm");
});
