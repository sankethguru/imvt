import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as R from "../imvt/web/js/roadnet/index.js";
import { toLatLon, toXY } from "../imvt/web/js/geo.js";
import { destinations } from "../imvt/web/js/destinations.js";
import { normalizeNetworkImport } from "../imvt/web/js/network-edit.js";

const fixture = () => JSON.parse(readFileSync(new URL("./fixtures/drawn-interchange.json", import.meta.url), "utf8")).drawing;
const ORIGIN = { lat: 13.0, lon: 77.6 };
const draw = (...roads) => roads.reduce((d, r) => R.addRoad(d, r), R.emptyDrawing(ORIGIN));
const RAMP_PAIR = draw(
  { id: "G", points: [[-200, 0], [400, 0]] },
  { id: "F", points: [[-200, 40], [400, 40]], level: "flyover" },
  { id: "UP", points: [[0, 6], [100, 20], [200, 40]], level: "ground", level_to: "flyover", lanes_fwd: 1, lanes_back: 0 },
  { id: "DN", points: [[250, 40], [320, 20], [380, 4]], level: "flyover", level_to: "ground", lanes_fwd: 1, lanes_back: 0 },
);

test("fix 2: ramp ends that sit on another road attach to it (no boundary inflow there)", () => {
  const d = fixture();
  const c = R.compileDrawing(d);
  assert.ok(c.network, c.warnings.join(";"));
  const ramps = d.roads.filter((r) => r.level_to).map((r) => r.id);
  assert.deepEqual(ramps.sort(), ["R3", "R4", "R5", "R6"]);
  assert.deepEqual(c.boundaries.filter((b) => ramps.includes(b.road)), []);
  for (const id of ramps) assert.ok(c.junctions.filter((j) => j.roads.includes(id)).length >= 2, `${id} joins a road at both ends`);
  assert.ok(c.junctions.every((j) => j.kind !== "diverge" || c.network.inflows[`${j.id}:`] === undefined));
  assert.ok(!c.network.inflows || Object.keys(c.network.inflows).length === c.boundaries.filter((b) => b.entry).length);
  normalizeNetworkImport(c.network);
});

test("fix 2: a ramp end on the middle of a road splits it; a gap beyond the reach does not attach", () => {
  const c = R.compileDrawing(RAMP_PAIR);
  assert.equal(c.junctions.length, 4);
  assert.equal(c.boundaries.filter((b) => b.road === "UP" || b.road === "DN").length, 0);
  const far = R.addRoad(R.emptyDrawing(ORIGIN), { id: "G", points: [[-200, 0], [400, 0]] });
  const far2 = R.addRoad(far, { id: "S", points: [[0, 40], [0, 140]], level: "ground", level_to: "flyover", lanes_fwd: 1, lanes_back: 0 });
  assert.equal(R.compileDrawing(far2).junctions.length, 0);
});

test("fix 2: snapPoint snaps to the inside of a segment, at the level asked", () => {
  const d = draw({ id: "G", points: [[0, 0], [100, 0]] });
  const s = R.snapPoint(d, [50, 4], { tol: 6 });
  assert.deepEqual(s.pt, [50, 0]);
  assert.equal(s.snappedTo.type, "road");
  assert.equal(R.snapPoint(d, [50, 4], { tol: 6, level: "flyover" }).snappedTo, null);
});

test("fix 1a: arms carry the level of their node", () => {
  const c = R.compileDrawing(RAMP_PAIR);
  const byId = Object.fromEntries(c.junctions.map((j) => [j.id, j]));
  for (const j of c.network.junctions) {
    const lvl = byId[j.id].level;
    for (const a of j.scenario.approaches) {
      assert.equal(a.level, lvl);
      // a junction ON a flyover is an ordinary merge/split: no arm bypasses it
      assert.equal(a.flyover, false);
      assert.equal(a.grade_sep, "none");
    }
  }
  assert.ok(c.network.junctions.some((j) => j.scenario.approaches.some((a) => a.level === "flyover")));
});

test("fix 3: a diverge sends 20% to the ramp and 80% straight on (editable)", () => {
  const c = R.compileDrawing(RAMP_PAIR);
  const dv = c.junctions.find((j) => j.kind === "diverge");
  assert.ok(dv);
  const sc = c.network.junctions.find((j) => j.id === dv.id).scenario;
  const ramp = sc.approaches.find((a) => a.parallel_group && a.lanes === 0);
  const dest = destinations(sc, sc.approaches.find((a) => a.lanes > 0 && a.id !== ramp.id && sc.movements.some((m) => m.from_approach === a.id && destinations(sc, a.id, "through").some((x) => x.to === ramp.id))).id, "through");
  const share = Object.fromEntries(dest.map((x) => [x.to, Math.round(x.share * 100)]));
  assert.equal(share[ramp.id], 20);
  assert.equal(Object.values(share).reduce((a, b) => a + b, 0), 100);
  assert.equal(Object.keys(share).length, 2);
  assert.equal(c.network.junctions.find((j) => j.id === dv.id).scenario.movements.filter((m) => m.split).length >= 1, true);
  normalizeNetworkImport(c.network);
});

test("fix 4: merges and diverges default to give way (uncontrolled in the engines)", () => {
  const c = R.compileDrawing(RAMP_PAIR);
  for (const j of c.junctions.filter((x) => x.kind !== "junction")) {
    assert.equal(j.control, "give_way");
    assert.equal(c.network.junctions.find((n) => n.id === j.id).scenario.control.type, "uncontrolled");
    assert.equal(j.needsSetup, false);
  }
});

test("fix 5: origin re-centre keeps every road in the same place and round-trips", () => {
  const d = fixture();
  const keysBefore = Object.keys(d.junctions);
  const n = R.recentreDrawing(d);
  assert.notDeepEqual(n.origin, d.origin);
  const pts = n.roads.flatMap((r) => r.points);
  assert.ok(Math.hypot(pts.reduce((a, p) => a + p[0], 0) / pts.length, pts.reduce((a, p) => a + p[1], 0) / pts.length) < 1);
  d.roads.forEach((r, i) => r.points.forEach((p, k) => {
    const a = toLatLon(d.origin, p[0], p[1]), q = n.roads[i].points[k], b = toLatLon(n.origin, q[0], q[1]);
    assert.ok(Math.abs(a.lat - b.lat) < 1e-9 && Math.abs(a.lon - b.lon) < 1e-9);
    const back = toXY(d.origin, b.lat, b.lon);
    assert.ok(Math.hypot(back[0] - p[0], back[1] - p[1]) < 1e-4);
  }));
  assert.equal(Object.keys(n.junctions).length, keysBefore.length);
  assert.notEqual(Object.keys(n.junctions)[0], keysBefore[0]);
  const c = R.compileDrawing(n);
  assert.ok(c.network);
  assert.equal(c.junctions.length, R.compileDrawing(d).junctions.length);
  // a drawing near its origin is left alone
  assert.equal(R.recentreDrawing(n), n);
  assert.equal(R.setOrigin(R.emptyDrawing(ORIGIN), { lat: 1, lon: 2 }).origin.lat, 1);
});
