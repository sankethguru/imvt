import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as R from "../imvt/web/js/roadnet/index.js";
import { normalizeNetworkImport } from "../imvt/web/js/network-edit.js";

const fixture = () => JSON.parse(readFileSync(new URL("./fixtures/drawn-interchange.json", import.meta.url), "utf8")).drawing;
const ORIGIN = { lat: 13.0, lon: 77.6 };
const draw = (...roads) => roads.reduce((d, r) => R.addRoad(d, r), R.emptyDrawing(ORIGIN));
const turnDeg = (pts) => {
  let m = 0;
  for (let i = 1; i + 1 < pts.length; i++) {
    const a = Math.atan2(pts[i][1] - pts[i - 1][1], pts[i][0] - pts[i - 1][0]), b = Math.atan2(pts[i + 1][1] - pts[i][1], pts[i + 1][0] - pts[i][0]);
    m = Math.max(m, Math.abs((((b - a) * 180) / Math.PI + 540) % 360 - 180));
  }
  return m;
};

test("endLevels: level of the road each end lies on (nearest wins), null when free", () => {
  const d = draw({ id: "G", points: [[-300, 0], [300, 0]] }, { id: "F", points: [[-300, 100], [300, 100]], level: "flyover" });
  assert.deepEqual(R.endLevels(d, [[0, 2], [100, 100]]), { start: "ground", end: "flyover" });
  assert.deepEqual(R.endLevels(d, [[0, 50], [100, 400]]), { start: null, end: null });
  assert.deepEqual(R.endLevels(d, [[0, 2], [100, 20]], { exclude: "G" }), { start: null, end: null });
  assert.deepEqual(R.endLevels(d, [[0, 51], [100, 97]], { tol: 5 }), { start: null, end: "flyover" }, "nearest road within tol; the 51 m end is out of reach");
  const ramp = R.addRoad(d, { id: "U", points: [[0, 2], [100, 100]], level: "ground", level_to: "flyover", lanes_fwd: 1, lanes_back: 0 });
  assert.deepEqual(R.endLevels(ramp, [[100, 100], [300, 300]]).start, "flyover", "a ramp end counts at its own level");
});

test("normaliseRoadLevels: ends on different levels make a ramp; free ends keep the road's level; copy only", () => {
  const d = draw(
    { id: "G", points: [[-300, 0], [300, 0]] },
    { id: "F", points: [[-300, 100], [300, 100]], level: "flyover" },
    { id: "A", points: [[0, 100], [100, 50], [150, 2]], level: "flyover", lanes_fwd: 1, lanes_back: 0 },   // flyover road whose end lies on ground
    { id: "B", points: [[-100, 1], [-100, 60], [-60, 100]], lanes_fwd: 1, lanes_back: 0 },   // ground road whose end lies on the flyover
    { id: "C", points: [[200, 0], [220, 40], [240, 100]], level: "flyover", lanes_fwd: 1, lanes_back: 0 },   // flyover road: start on ground, end on flyover
    { id: "E", points: [[200, 100], [250, 150]], level: "ground", lanes_fwd: 1, lanes_back: 0 },   // start on the flyover only: keeps its ground level at the free end
  );
  const before = JSON.stringify(d);
  const n = R.normaliseRoadLevels(d);
  assert.equal(JSON.stringify(d), before);
  const get = (id) => n.roads.find((r) => r.id === id);
  assert.deepEqual([get("A").level, get("A").level_to], ["flyover", "ground"]);
  assert.deepEqual([get("B").level, get("B").level_to], ["ground", "flyover"]);
  assert.deepEqual([get("C").level, get("C").level_to], ["ground", "flyover"]);
  assert.deepEqual([get("E").level, get("E").level_to], ["flyover", "ground"]);
  assert.deepEqual([get("G").level, get("G").level_to, get("F").level, get("F").level_to], ["ground", null, "flyover", null]);
  assert.deepEqual(R.normaliseRoadLevels(n), n, "idempotent");
  const same = R.normaliseRoadLevels(draw({ id: "F", points: [[-300, 100], [300, 100]], level: "flyover" }, { id: "X", points: [[-100, 100], [100, 100.5], [200, 100]], level: "ground", lanes_back: 0 }, { id: "Y", points: [[-100, 99], [0, 99.5], [100, 99]], level: "ground", lanes_back: 0 }));
  assert.equal(same.roads.find((r) => r.id === "Y").level, "flyover");
  assert.equal(same.roads.find((r) => r.id === "Y").level_to, null);
  const twoWay = R.normaliseRoadLevels(draw({ id: "F", points: [[-300, 100], [300, 100]], level: "flyover" }, { id: "T", points: [[0, 100], [0, 0]], level: "ground" }));
  assert.equal(twoWay.roads[1].level_to, null, "two-way roads are never auto-made ramps");
});

test("compileDrawing upgrades old files: a flat one-way road whose ends rest on two levels compiles as a ramp (merge / diverge)", () => {
  const d = draw(
    { id: "G", points: [[-300, 0], [300, 0]] },
    { id: "F", points: [[-300, 60], [300, 60]], level: "flyover" },
    { id: "A", points: [[-200, 0], [-100, 20], [0, 60]], level: "flyover", lanes_fwd: 1, lanes_back: 0 },
  );
  const c = R.compileDrawing(d);
  assert.ok(c.network, c.warnings.join(";"));
  assert.deepEqual(c.junctions.map((j) => j.kind).sort(), ["diverge", "merge"]);
  assert.ok(!c.warnings.some((w) => /meet at flyover/.test(w)));
  assert.equal(d.roads[2].level_to, null, "the caller's drawing is untouched");
});

test("fixture: no plain junction where the ramps R3-R6 meet R1 / R2 (all merge / diverge); network valid", () => {
  const d = fixture();
  const c = R.compileDrawing(d);
  assert.ok(c.network, c.warnings.join(";"));
  const ramps = ["R3", "R4", "R5", "R6"];
  const onRamp = c.junctions.filter((j) => j.roads.some((r) => ramps.includes(r)));
  assert.equal(onRamp.length, 8);
  assert.ok(onRamp.every((j) => j.kind === "merge" || j.kind === "diverge"), onRamp.map((j) => `${j.id}:${j.kind}`).join());
  for (const j of onRamp) assert.equal(j.control, "give_way");
  for (const j of c.network.junctions) for (const a of j.scenario.approaches) {
    assert.ok(a.length_m >= 40 && a.length_m <= 2000 && a.shape.length <= 20, `${j.id}:${a.id}`);
    assert.ok(a.shape.every(([x, y]) => Math.abs(x) <= 2000 && Math.abs(y) <= 2000));
  }
  normalizeNetworkImport(c.network);
});

test("merge / diverge come from geometry: a one-way road joining at a shallow angle merges; at a right angle it does not", () => {
  const shallow = draw({ id: "M", points: [[-200, 0], [200, 0]] }, { id: "S", points: [[-150, -60], [-60, -25], [0, 0]], lanes_fwd: 1, lanes_back: 0 });
  assert.deepEqual(R.compileDrawing(shallow).junctions.map((j) => j.kind), ["merge"]);
  const leaving = draw({ id: "M", points: [[-200, 0], [200, 0]] }, { id: "S", points: [[0, 0], [60, -25], [150, -60]], lanes_fwd: 1, lanes_back: 0 });
  assert.deepEqual(R.compileDrawing(leaving).junctions.map((j) => j.kind), ["diverge"]);
  const square = draw({ id: "M", points: [[-200, 0], [200, 0]] }, { id: "S", points: [[0, -150], [0, 0]], lanes_fwd: 1, lanes_back: 0 });
  assert.deepEqual(R.compileDrawing(square).junctions.map((j) => j.kind), ["junction"]);
  const twoWay = draw({ id: "M", points: [[-200, 0], [200, 0]] }, { id: "S", points: [[-150, -60], [-60, -25], [0, 0]] });
  assert.deepEqual(R.compileDrawing(twoWay).junctions.map((j) => j.kind), ["junction"]);
  // the angle is measured over ~20 m, not on the first segment: a short wiggle at the start does not decide it
  const wiggle = draw({ id: "M", points: [[-200, 0], [200, 0]] }, { id: "S", points: [[-150, -60], [-60, -25], [-3, -1], [0, 0]], lanes_fwd: 1, lanes_back: 0 });
  assert.deepEqual(R.compileDrawing(wiggle).junctions.map((j) => j.kind), ["merge"]);
});

test("reverseRoad: flips points, lanes, ramp levels, inflow keys; twice is the identity", () => {
  let d = draw({ id: "G", points: [[-300, 0], [300, 0]] }, { id: "F", points: [[-300, 60], [300, 60]], level: "flyover" },
    { id: "A", points: [[-200, 0], [-100, 20], [0, 60]], level: "ground", level_to: "flyover", lanes_fwd: 2, lanes_back: 1 });
  d = { ...d, inflows: { "A:start": 700 } };
  const r = R.reverseRoad(d, "A");
  const a = r.roads.find((x) => x.id === "A");
  assert.deepEqual(a.points, [[0, 60], [-100, 20], [-200, 0]]);
  assert.deepEqual([a.lanes_fwd, a.lanes_back, a.level, a.level_to], [1, 2, "flyover", "ground"]);
  assert.deepEqual(r.inflows, { "A:end": 700 });
  assert.deepEqual(R.reverseRoad(r, "A"), d);
  assert.equal(d.roads[2].level, "ground");
  assert.deepEqual(R.reverseRoad(d, "nope"), d);
  const flat = R.reverseRoad(d, "G").roads[0];
  assert.deepEqual([flat.level, flat.level_to, flat.points[0]], ["ground", null, [300, 0]]);
});

test("smoothPolyline: passes through the clicked points, keeps ends exact, turns gently", () => {
  const pts = [[0, 0], [60, 0], [100, 40], [100, 100], [40, 120], [0, 80]];
  const s = R.smoothPolyline(pts);
  assert.deepEqual(s[0], pts[0]);
  assert.deepEqual(s[s.length - 1], pts[pts.length - 1]);
  for (const p of pts) assert.ok(s.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < 1e-9), `passes through ${p}`);
  const gaps = s.slice(1).map((p, i) => Math.hypot(p[0] - s[i][0], p[1] - s[i][1]));
  assert.ok(Math.max(...gaps) <= 5.5);
  assert.ok(turnDeg(s) < 30, `max turn ${turnDeg(s)}`);
  assert.ok(turnDeg(pts) >= 45);
  assert.deepEqual(R.smoothPolyline([[0, 0], [10, 10]]), [[0, 0], [10, 10]]);
  assert.deepEqual(R.smoothPolyline([[0, 0], [0, 0], [10, 0], [20, 0]]).slice(-1)[0], [20, 0]);
  const coarse = R.smoothPolyline(pts, { spacing: 20 });
  assert.ok(coarse.length < s.length);
});

test("smoothing in compile: the corner-heavy loop R5 compiles; stored points are untouched", () => {
  const d = fixture();
  const before = JSON.stringify(d);
  const r5 = d.roads.find((r) => r.id === "R5");
  assert.ok(turnDeg(r5.points) > 30);
  assert.ok(turnDeg(R.smoothPolyline(r5.points)) < 25);
  const c = R.compileDrawing(d);
  assert.ok(c.network && c.warnings.length === 0, c.warnings.join(";"));
  assert.equal(JSON.stringify(d), before);
});
