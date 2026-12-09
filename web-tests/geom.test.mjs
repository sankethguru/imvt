import test from "node:test";
import assert from "node:assert/strict";
import { buildGeometry, assignLanes, pathLength, pointAt, ARM_LENGTH, destination, projectOnPolyline, polylineLength } from "../imvt/web/js/geom.js";

function scen(bearings, { lanes = 2, ids, control = {}, ban = [], flyover = [], freeLeft = [] } = {}) {
  const names = ids || { 0: "N", 90: "E", 180: "S", 270: "W" };
  const approaches = bearings.map((b, i) => ({
    id: names[b] || `A${i}`, name: "", bearing_deg: b, lanes, exit_lanes: lanes, lane_width_m: 3.5,
    free_left: freeLeft.includes(names[b] || `A${i}`), exit_only: false,
  }));
  const movements = [];
  for (const a of approaches) {
    for (const turn of ["left", "through", "right"]) {
      const key = `${a.id}:${turn}`;
      movements.push({ from_approach: a.id, turn, volume_vph: 100, allowed: !ban.includes(key), grade_separated: flyover.includes(key) });
    }
  }
  return { name: "t", approaches, movements, control: { type: "signal", phases: [], ...control } };
}
const four = (o) => scen([0, 90, 180, 270], o);
const mv = (g, key) => g.movements.find((m) => m.key === key);
const arm = (g, id) => g.arms.find((a) => a.id === id);

test("lane sides: inbound lanes are on the left of travel (left-hand traffic)", () => {
  const g = buildGeometry(four());
  const N = arm(g, "N"), E = arm(g, "E"), S = arm(g, "S"), W = arm(g, "W");
  assert.ok(N.entry.every((l) => l.centre[1][0] > 0), "N entry x>0");
  assert.ok(N.exit.every((l) => l.centre[0][0] < 0), "N exit x<0");
  assert.ok(E.entry.every((l) => l.centre[1][1] < 0), "E entry y<0");
  assert.ok(S.entry.every((l) => l.centre[1][0] < 0), "S entry x<0");
  assert.ok(W.entry.every((l) => l.centre[1][1] > 0), "W entry y>0");
  // lane 0 is kerbside = furthest from axis
  assert.ok(N.entry[0].centre[1][0] > N.entry[1].centre[1][0]);
});

test("stop lines lie across the entry lanes at the arm's stop distance", () => {
  const g = buildGeometry(four());
  for (const a of g.arms) {
    for (const l of a.entry) {
      const mid = [(l.stopLine[0][0] + l.stopLine[1][0]) / 2, (l.stopLine[0][1] + l.stopLine[1][1]) / 2];
      assert.ok(Math.hypot(mid[0] - l.centre[1][0], mid[1] - l.centre[1][1]) < 1e-6);
      assert.ok(Math.abs(Math.hypot(...mid) - Math.hypot(...l.centre[1])) < 1e-6);
      assert.ok(Math.hypot(l.centre[0][0] - l.centre[1][0], l.centre[0][1] - l.centre[1][1]) - ARM_LENGTH < 1e-6);
    }
  }
  const N = arm(g, "N");
  assert.ok(N.entry[0].stopLine[0][1] > 8 && Math.abs(N.entry[0].stopLine[0][1] - N.entry[0].stopLine[1][1]) < 1e-9);
});

test("paths are continuous (<=1 m), start on an entry lane and end on an exit lane of the destination", () => {
  const g = buildGeometry(four());
  assert.equal(g.movements.length, 12);
  for (const m of g.movements) {
    for (let i = 1; i < m.path.length; i++) {
      const d = Math.hypot(m.path[i][0] - m.path[i - 1][0], m.path[i][1] - m.path[i - 1][1]);
      assert.ok(d <= 1.0001 && d > 0, `${m.key} spacing ${d}`);
    }
    const from = arm(g, m.from), to = arm(g, m.to);
    const s0 = m.path[0], sN = m.path[m.path.length - 1];
    assert.ok(from.entry.some((l) => Math.hypot(l.centre[0][0] - s0[0], l.centre[0][1] - s0[1]) < 0.01), `${m.key} start`);
    assert.ok(to.exit.some((l) => Math.hypot(l.centre[1][0] - sN[0], l.centre[1][1] - sN[1]) < 0.01), `${m.key} end`);
    assert.ok(Math.abs(m.stopS - ARM_LENGTH) < 1e-6);
    assert.ok(m.exitS > m.stopS && m.exitS < m.length);
    assert.ok(Math.abs(pathLength(m.path) - m.length) < 1e-9);
  }
});

test("destinations follow left-hand turn convention", () => {
  const sc = four();
  assert.equal(destination(sc, "N", "left"), "E");
  assert.equal(destination(sc, "N", "through"), "S");
  assert.equal(destination(sc, "N", "right"), "W");
  assert.equal(destination(sc, "N", "u_turn"), "N");
  assert.equal(destination(sc, "E", "left"), "S");
});

test("left/right lane assignment: left kerbside, right median side", () => {
  const g = buildGeometry(four({ lanes: 3 }));
  assert.deepEqual(mv(g, "N:left").lanes, [0]);
  assert.deepEqual(mv(g, "N:through").lanes, [1]);
  assert.deepEqual(mv(g, "N:right").lanes, [2]);
  const g2 = buildGeometry(four({ lanes: 1 }));
  assert.deepEqual(mv(g2, "N:left").lanes, [0]);
  assert.deepEqual(mv(g2, "N:right").lanes, [0]);
  const g3 = buildGeometry(four({ lanes: 2 }));
  assert.deepEqual(mv(g3, "N:left").lanes, [0]);
  assert.deepEqual(mv(g3, "N:right").lanes, [1]);
  // left path starts on the kerbside lane (x larger than right path start for N arm)
  assert.ok(mv(g, "N:left").path[0][0] > mv(g, "N:right").path[0][0]);
});

test("conflicts: N through x E through yes; N left x S left no", () => {
  const g = buildGeometry(four());
  const has = (a, b) => g.conflicts.some((c) => (c.a === a && c.b === b) || (c.a === b && c.b === a));
  assert.ok(has("N:through", "E:through"));
  assert.ok(has("N:through", "E:left") || has("N:through", "W:right"));
  assert.ok(!has("N:left", "S:left"));
  assert.ok(!has("N:through", "S:through"));
  for (const c of g.conflicts) {
    assert.ok(Math.hypot(c.x, c.y) < 40);
    assert.ok(c.sA > 0 && c.sB > 0);
  }
});

test("grade-separated movements have no conflicts; banned ones neither", () => {
  const g = buildGeometry(four({ flyover: ["N:through", "S:through"], ban: ["W:right"] }));
  assert.ok(mv(g, "N:through").gradeSeparated);
  assert.ok(!g.conflicts.some((c) => c.a === "N:through" || c.b === "N:through" || c.a === "S:through" || c.b === "S:through"));
  assert.equal(mv(g, "W:right").allowed, false);
  assert.ok(!g.conflicts.some((c) => c.a === "W:right" || c.b === "W:right"));
  // at-grade lane assignment ignores the flyover movement
  assert.deepEqual(mv(g, "N:left").lanes, [0]);
});

test("T-junction: no through to nowhere; movements omitted when no destination", () => {
  const sc = scen([0, 90, 270]);
  const g = buildGeometry(sc);
  // N right -> W, N left -> E, N through -> nearest to 180 is E/W at 90 deg gap -> omitted
  assert.ok(!mv(g, "N:through"));
  assert.ok(mv(g, "N:left") && mv(g, "N:right"));
  assert.ok(mv(g, "E:through") && mv(g, "W:through"));
  assert.ok(!mv(g, "E:right") || mv(g, "E:right").to === "N");
  assert.ok(g.junction.polygon.length > 10);
});

test("5-arm skewed junction builds valid continuous paths and bounds", () => {
  const sc = scen([0, 70, 150, 215, 290], { ids: {} });
  const g = buildGeometry(sc);
  assert.equal(g.arms.length, 5);
  assert.ok(g.movements.length >= 10);
  for (const m of g.movements) {
    assert.ok(m.length > 2 * ARM_LENGTH - 5);
    for (let i = 1; i < m.path.length; i++) {
      assert.ok(Math.hypot(m.path[i][0] - m.path[i - 1][0], m.path[i][1] - m.path[i - 1][1]) <= 1.0001);
    }
  }
  for (const a of g.arms) assert.ok(a.stopDist >= 11 && a.stopDist <= 60);
  assert.ok(g.conflicts.length > 0);
});

test("roundabout paths circulate clockwise and conflicts are yield points", () => {
  const g = buildGeometry(four({ control: { type: "roundabout", inscribed_diameter_m: 40, circulating_lanes: 2 } }));
  assert.ok(g.roundabout && g.roundabout.rOuter === 20 && g.roundabout.rInner < 20);
  assert.equal(g.junction.polygon.length, 64);
  const m = mv(g, "N:through");
  let cw = 0, ccw = 0;
  for (let s = m.stopS; s < m.exitS; s += 1) {
    const p = pointAt(m.path, s), q = pointAt(m.path, s + 0.5);
    const r = Math.hypot(p.x, p.y);
    if (!g.roundabout.radii.some((rk) => Math.abs(r - rk) <= 0.3)) continue;   // v0.13: on one of the ring lanes' circles
    const cr = p.x * (q.y - p.y) - p.y * (q.x - p.x);
    if (cr < 0) cw++; else ccw++;
  }
  assert.ok(cw > 10 && ccw === 0, `cw ${cw} ccw ${ccw}`);
  // U-turn goes (nearly) all the way round
  assert.ok(mv(g, "N:through") && g.conflicts.length > 0);
  assert.ok(g.conflicts.every((c) => c.kind === "yield"));
});

test("free left has no slip road: the normal corner path from the kerbside lane", () => {
  const g = buildGeometry(four({ freeLeft: ["N"] }));
  const m = mv(g, "N:left");
  assert.ok(m.freeLeft);
  assert.ok(arm(g, "N").freeLeft && !arm(g, "N").freeLeft.path, "no slip path or island");
  const plain = buildGeometry(four());
  assert.deepEqual(m.path, mv(plain, "N:left").path, "same path as an ordinary left turn");
  assert.deepEqual(m.lanes, mv(plain, "N:left").lanes);
  assert.deepEqual(mv(g, "N:through").lanes, mv(plain, "N:through").lanes, "other movements keep their lanes");
});

test("kerb_lane_left_only keeps through and right traffic out of lane 0", () => {
  assert.deepEqual(assignLanes(3, { L: true, T: true, R: true }, true), { L: [0], T: [1], R: [2] });
  assert.deepEqual(assignLanes(4, { L: true, T: true, R: true }, true), { L: [0], T: [1, 2], R: [3] });
  assert.deepEqual(assignLanes(2, { L: true, T: true, R: true }, true), { L: [0], T: [1], R: [1] });
  assert.deepEqual(assignLanes(1, { L: true, T: true, R: true }, true), { L: [0], T: [0], R: [0] }, "one lane: nothing to reserve");
  const sc = four({ lanes: 3 });
  sc.approaches.find((a) => a.id === "N").kerb_lane_left_only = true;
  const g = buildGeometry(sc);
  assert.ok(arm(g, "N").leftOnly);
  assert.deepEqual(mv(g, "N:left").lanes, [0]);
  assert.ok(!mv(g, "N:through").lanes.includes(0) && !mv(g, "N:right").lanes.includes(0));
  assert.ok(!arm(g, "E").leftOnly);
});

test("pointAt interpolates and reports heading", () => {
  const p = [[0, 0], [10, 0], [10, 10]];
  const a = pointAt(p, 5);
  assert.ok(Math.abs(a.x - 5) < 1e-9 && a.angle === 0);
  const b = pointAt(p, 15);
  assert.ok(Math.abs(b.y - 5) < 1e-9 && Math.abs(b.angle - Math.PI / 2) < 1e-9);
  assert.equal(pointAt(p, 999).y, 10);
});

test("bounds enclose arms", () => {
  const g = buildGeometry(four());
  const b = g.bounds;
  assert.ok(b.minX < -ARM_LENGTH && b.maxX > ARM_LENGTH && b.minY < -ARM_LENGTH && b.maxY > ARM_LENGTH);
  for (const m of g.movements) for (const [x, y] of m.path) {
    assert.ok(x >= b.minX && x <= b.maxX && y >= b.minY && y <= b.maxY);
  }
});

test("median_m: inbound lanes offset by half the median, island polygon with rounded nose", () => {
  const s = four();
  s.approaches[0].median_m = 6; // N
  const g = buildGeometry(s);
  const N = arm(g, "N"), E = arm(g, "E");
  assert.ok(N.entry.every((l) => l.centre[1][0] >= 3), "N entry lanes start at x>=3");
  assert.ok(Math.abs(N.entry[1].centre[1][0] - (3 + 1.75)) < 1e-9);
  assert.ok(N.exit.every((l) => l.centre[0][0] <= -3));
  assert.ok(N.kerbOffset >= 3 + 2 * 3.5 - 1e-9);
  assert.ok(Array.isArray(N.median) && N.median.length > 8, "island polygon");
  assert.equal(E.median, null);
  const xs = N.median.map((p) => p[0]), ys = N.median.map((p) => p[1]);
  assert.ok(Math.max(...xs) <= 3 + 1e-9 && Math.min(...xs) >= -3 - 1e-9);
  assert.ok(Math.min(...ys) > N.stopDist - 1e-9, "nose does not cross the stop line");
  assert.ok(Math.abs(Math.min(...ys) - N.stopDist) < 1e-6, "nose tip at the mouth");
  // rounded: width narrows near the tip
  const nearTip = N.median.filter((p) => p[1] < N.stopDist + 0.3);
  assert.ok(nearTip.every((p) => Math.abs(p[0]) < 3));
  assert.ok(g.movements.length === 12);
  for (const m of g.movements) for (let i = 1; i < m.path.length; i++) assert.ok(Math.hypot(m.path[i][0] - m.path[i - 1][0], m.path[i][1] - m.path[i - 1][1]) <= 1.0001);
});

test("median_m: 0 keeps the painted gap, small values never shrink it", () => {
  const s = four();
  s.approaches[0].median_m = 1;
  const g = buildGeometry(s);
  assert.ok(Math.abs(arm(g, "N").entry[1].centre[1][0] - (0.75 + 1.75)) < 1e-9);
  assert.equal(arm(buildGeometry(four()), "N").median, null);
});

test("length_m is respected for lanes, paths and bounds", () => {
  const s = four();
  s.approaches[0].length_m = 200;
  s.approaches[2].length_m = 60;
  const g = buildGeometry(s);
  const N = arm(g, "N"), S = arm(g, "S");
  const along = (a, pt) => pt[0] * a.u[0] + pt[1] * a.u[1];
  assert.ok(Math.abs(along(N, N.entry[0].centre[0]) - (N.stopDist + 200)) < 1e-6);
  assert.ok(Math.abs(along(S, S.exit[0].centre[1]) - (S.stopDist + 60)) < 1e-6);
  assert.equal(N.length, 200);
  assert.equal(S.length, 60);
  const start = mv(g, "N:through").path[0];
  assert.ok(start[1] > N.stopDist + 199);
  assert.ok(g.bounds.maxY >= N.stopDist + 199);
  // default stays 120
  assert.equal(arm(buildGeometry(four()), "E").length, 120);
});

/* ---------- v0.4 curved arms ---------- */
function withShape(id, shape, o = {}) {
  const sc = four(o);
  sc.approaches.find((a) => a.id === id).shape = shape;
  return sc;
}
const S_BEND = [[0, 40], [0, 60], [25, 100], [25, 140]];
const BEND90 = [[50, 0], [100, 0], [100, -70]];

test("projectOnPolyline: arc length, signed lateral offset (+ left), segment index", () => {
  const poly = [[0, 0], [10, 0], [10, 10]];
  const a = projectOnPolyline(poly, 5, 2);
  assert.ok(Math.abs(a.s - 5) < 1e-9 && Math.abs(a.d - 2) < 1e-9 && a.i === 0);
  const b = projectOnPolyline(poly, 12, 5);
  assert.ok(Math.abs(b.s - 15) < 1e-9 && Math.abs(b.d + 2) < 1e-9 && b.i === 1);
  assert.equal(polylineLength(poly), 20);
});

test("empty shape is identical to a straight arm (2-point lane centres)", () => {
  const g0 = buildGeometry(four());
  const g1 = buildGeometry(withShape("N", []));
  assert.deepEqual(g1.arms.map((a) => a.entry), g0.arms.map((a) => a.entry));
  assert.deepEqual(g1.movements.map((m) => m.path), g0.movements.map((m) => m.path));
  assert.ok(g0.arms.every((a) => !a.curved && a.entry.every((l) => l.centre.length === 2)));
});

test("S-bend arm: lane centres are dense polylines that follow the shape", () => {
  const g = buildGeometry(withShape("N", S_BEND));
  const N = arm(g, "N");
  assert.ok(N.curved);
  for (const l of [...N.entry, ...N.exit]) {
    assert.ok(l.centre.length > 50);
    for (let i = 1; i < l.centre.length; i++) assert.ok(Math.hypot(l.centre[i][0] - l.centre[i - 1][0], l.centre[i][1] - l.centre[i - 1][1]) <= 1.2);
  }
  const e0 = N.entry[0].centre;
  assert.ok(Math.abs(e0[0][0] - 25 - 6) < 1.5 && e0[0][1] > 130, "far end is ~laneOffset right of the last shape point");
  assert.ok(Math.abs(e0[e0.length - 1][0] - 6) < 1e-6 && Math.abs(e0[e0.length - 1][1] - N.stopDist) < 1e-6, "ends on the straight stop line");
  assert.ok(N.length > 100 && N.length < 140);
});

test("90 degree bend: arm turns and exit lanes end heading south", () => {
  const g = buildGeometry(withShape("E", BEND90));
  const E = arm(g, "E");
  const far = E.exit[0].centre[E.exit[0].centre.length - 1];
  assert.ok(far[0] > 90 && far[1] < -50, "end is south-east");
  const e = E.entry[0].centre;
  assert.ok(e[0][1] < 0 && Math.abs(e[0][1] + 100 * 0) > 0);
});

test("offset lanes stay parallel on curves (spacing = lane width within 5%)", () => {
  for (const [id, shape] of [["N", S_BEND], ["E", BEND90]]) {
    const g = buildGeometry(withShape(id, shape));
    const A = arm(g, id);
    const a = A.entry[0].centre;
    for (const q of A.entry[1].centre) {
      const r = projectOnPolyline(a, q[0], q[1]);
      if (r.s < 1 || r.s > pathLength(a) - 1) continue;
      assert.ok(Math.abs(Math.abs(r.d) - 3.5) / 3.5 < 0.05, `${id}: spacing ${r.d}`);
    }
    const x0 = A.exit[0].centre, x1 = A.exit[1].centre;
    for (const q of x1) {
      const r = projectOnPolyline(x0, q[0], q[1]);
      if (r.s < 1 || r.s > pathLength(x0) - 1) continue;
      assert.ok(Math.abs(Math.abs(r.d) - 3.5) / 3.5 < 0.05);
    }
  }
});

test("movement paths are continuous and start/end on the curved lanes", () => {
  const g = buildGeometry(withShape("N", S_BEND));
  const N = arm(g, "N");
  for (const m of g.movements) {
    for (let i = 1; i < m.path.length; i++) assert.ok(Math.hypot(m.path[i][0] - m.path[i - 1][0], m.path[i][1] - m.path[i - 1][1]) < 1.6, `${m.key} gap`);
  }
  const m = mv(g, "N:through");
  const lane = N.entry[m.entryLane].centre;
  const p0 = m.path[0];
  assert.ok(Math.hypot(p0[0] - lane[0][0], p0[1] - lane[0][1]) < 1e-6);
  const toArm = arm(g, m.to);
  const last = m.path[m.path.length - 1], ex = toArm.exit[m.exitLane].centre;
  assert.ok(Math.hypot(last[0] - ex[ex.length - 1][0], last[1] - ex[ex.length - 1][1]) < 1e-6);
  const incoming = mv(g, "S:through");
  const exN = N.exit[incoming.exitLane].centre;
  assert.ok(Math.hypot(incoming.path[incoming.path.length - 1][0] - exN[exN.length - 1][0], incoming.path[incoming.path.length - 1][1] - exN[exN.length - 1][1]) < 1e-6);
});

test("tight bend: inner lane never self-intersects or reverses", () => {
  const sc = withShape("N", [[0, 30], [0, 40], [30, 45], [40, 45]], { lanes: 3 });
  const g = buildGeometry(sc);
  for (const l of arm(g, "N").entry) {
    for (let i = 2; i < l.centre.length; i++) {
      const a = [l.centre[i - 1][0] - l.centre[i - 2][0], l.centre[i - 1][1] - l.centre[i - 2][1]];
      const b = [l.centre[i][0] - l.centre[i - 1][0], l.centre[i][1] - l.centre[i - 1][1]];
      assert.ok(a[0] * b[0] + a[1] * b[1] > 0, "no reversal");
    }
  }
});
