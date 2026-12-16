import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as R from "../imvt/web/js/roadnet/index.js";
import { normalizeNetworkImport } from "../imvt/web/js/network-edit.js";

const ORIGIN = { lat: 13.0, lon: 77.6 };
const road = (id, points, o = {}) => ({ id, points, ...o });
const draw = (...roads) => roads.reduce((d, r) => R.addRoad(d, r), R.emptyDrawing(ORIGIN));
const H = road("H", [[-100, 0], [100, 0]]), V = road("V", [[0, -100], [0, 100]]);
const kinds = (c) => c.junctions.map((j) => j.kind).sort().join(",");
const ok = (c) => { assert.ok(c.network, c.warnings.join(";")); return normalizeNetworkImport(c.network); };

test("4-way crossing: 1 junction, 4 boundaries, default signal needing setup", () => {
  const d = draw(H, V);
  const c = R.compileDrawing(d);
  assert.equal(c.junctions.length, 1);
  assert.equal(c.boundaries.length, 4);
  assert.equal(c.junctions[0].id, "J1");
  assert.equal(c.junctions[0].control, "signal");
  assert.equal(c.junctions[0].needsSetup, true);
  const sc = c.network.junctions[0].scenario;
  assert.deepEqual(sc.approaches.map((a) => a.id), ["N", "E", "S", "W"]);
  assert.equal(sc.approaches[0].length_m, 100);
  assert.equal(c.network.inflows["J1:N"], 1200);
  assert.equal(sc.movements.length, 12);
  assert.ok(sc.control.phases.length === 4);
  ok(c);
  const set = { ...d, junctions: { [c.junctions[0].key]: { control: "roundabout" } }, inflows: { "H:start": 900 } };
  const c2 = R.compileDrawing(set);
  assert.equal(c2.junctions[0].needsSetup, false);
  assert.equal(c2.network.junctions[0].scenario.control.type, "roundabout");
  assert.equal(c2.network.inflows["J1:W"], 900);
});

test("a single road, or a flyover over a ground road, makes no junction", () => {
  const one = R.compileDrawing(draw(H));
  assert.equal(one.network, null);
  assert.match(one.warnings[0], /Draw at least two roads/);
  const over = R.compileDrawing(draw(H, road("F", V.points, { level: "flyover" })));
  assert.equal(over.junctions.length, 0);
  assert.equal(over.network, null);
  assert.ok(over.warnings.length >= 2);
});

test("T-join within 3 m gives a 3-approach junction", () => {
  const c = R.compileDrawing(draw(H, road("S", [[0, 2], [0, 100]])));
  assert.equal(c.junctions.length, 1);
  assert.equal(c.network.junctions[0].scenario.approaches.length, 3);
  ok(c);
  assert.equal(R.compileDrawing(draw(H, road("S", [[0, 6], [0, 100]]))).junctions.length, 0);
});

test("two ends continue as one road (bend kept); a link joins two junctions", () => {
  const d = draw(road("H", [[-100, 0], [200, 0]]), road("H2", [[200, 0], [300, 50], [450, 50]]),
    road("V1", [[0, -80], [0, 80]]), road("V2", [[350, 0], [350, 100]]));
  const c = R.compileDrawing(d);
  assert.equal(c.junctions.length, 2);
  assert.equal(c.network.links.length, 1);
  const { a, b } = c.network.links[0];
  const arms = [a, b].map((e) => c.network.junctions.find((j) => j.id === e.junction).scenario.approaches.find((x) => x.id === e.arm));
  assert.ok(Math.abs(arms[0].length_m + arms[1].length_m - 361.8) < 5);   // v0.15: the smoothed curve rounds the bend
  assert.ok(Math.max(...arms.map((x) => x.shape.length)) >= 3 && Math.max(...arms.map((x) => x.shape.length)) <= 20);   // v0.15: a smoothed curve, capped at 20 points
  ok(c);
});

test("one-way road gives an exit-only arm; MAX junctions guard", () => {
  const c = R.compileDrawing(draw(H, road("V", V.points, { lanes_fwd: 2, lanes_back: 0 })));
  const sc = c.network.junctions[0].scenario;
  const s = sc.approaches.find((a) => a.id === "S"), n = sc.approaches.find((a) => a.id === "N");
  assert.equal(s.lanes, 2); assert.equal(s.exit_only, false);
  assert.equal(n.exit_only, true); assert.equal(n.lanes, 0);
  assert.equal(c.network.inflows["J1:N"], undefined);
  const roads = [];
  for (let i = 0; i < 5; i++) roads.push(road(`v${i}`, [[i * 100, -50], [i * 100, 350]]));
  for (let i = 0; i < 4; i++) roads.push(road(`h${i}`, [[-50, i * 100], [450, i * 100]]));
  const big = R.compileDrawing(draw(...roads));
  assert.equal(big.network, null);
  assert.match(big.warnings[0], /Too many junctions/);
});

test("validateDrawing and edits", () => {
  const d = draw(H, V);
  assert.ok(R.validateDrawing(d).ok);
  assert.equal(R.validateDrawing(R.updateRoad(d, "H", { lanes_fwd: 0, lanes_back: 0 })).ok, false);
  assert.equal(R.validateDrawing(R.updateRoad(d, "H", { level_to: "ground" })).ok, false);
  assert.equal(R.removeRoad(d, "H").roads.length, 1);
  assert.equal(d.roads.length, 2);
  assert.deepEqual(R.moveVertex(d, "H", 1, [150, 5]).roads[0].points[1], [150, 5]);
  assert.deepEqual(d.roads[0].points[1], [100, 0]);
  assert.equal(R.snapPoint(d, [99, 1]).snappedTo.type, "end");
  assert.deepEqual(R.snapPoint(d, [40, 2]).pt, [40, 0]);
  assert.equal(R.snapPoint(d, [40, 20]).snappedTo, null);
  assert.equal(R.snapPoint(draw(road("F", H.points, { level: "flyover" })), [40, 2], { level: "ground" }).snappedTo, null);
  assert.equal(R.findNodes(d).length, 5);
});

const ramp = (id, points, level, level_to) => road(id, points, { level, level_to, lanes_fwd: 1, lanes_back: 0, speed_kmh: 40 });
test("ground to flyover ramp: one diverge and one merge", () => {
  const d = draw(road("G", [[-300, 0], [300, 0]]), road("F", [[-300, 20], [300, 20]], { level: "flyover" }),
    ramp("U", [[-150, 0], [-60, 20]], "ground", "flyover"));
  const c = R.compileDrawing(d);
  assert.equal(kinds(c), "diverge,merge");
  assert.ok(c.junctions.every((j) => j.control === "give_way" && !j.needsSetup));
  ok(c);
});

const interchange = () => draw(
  road("H", [[-400, 0], [400, 0]]), road("V", [[0, -300], [0, 300]]),
  road("F", [[-400, 12], [400, 12]], { level: "flyover" }),
  ramp("R1", [[-300, 0], [-200, 12]], "ground", "flyover"),
  ramp("R2", [[200, 12], [300, 0]], "flyover", "ground"),
  ramp("L", [[0, -100], [60, -100], [110, -60], [110, -20], [100, 12]], "ground", "flyover"),
);

test("interchange: crossing + 2 slip ramps + loop ramp; stable ids; fixture for the API test", () => {
  const d = interchange();
  const c = R.compileDrawing(d);
  assert.equal(c.junctions.length, 7);
  assert.equal(kinds(c), "diverge,diverge,junction,junction,junction,merge,merge");
  assert.equal(c.boundaries.length, 6);
  assert.equal(c.network.links.length, 8);
  assert.equal(c.junctions.filter((j) => j.needsSetup).length, 3);
  const cross = c.junctions.find((j) => j.roads.includes("H") && j.roads.includes("V") && j.level === "ground" && j.roads.length === 2);
  assert.equal(cross.control, "signal");
  ok(c);
  const moved = R.moveVertex(R.moveVertex(d, "H", 1, [420, 2]), "L", 2, [115, -55]);
  const c2 = R.compileDrawing(moved, { previous: c });
  assert.deepEqual(c2.junctions.map((j) => j.id).sort(), c.junctions.map((j) => j.id).sort());
  const near = (cc, id) => cc.junctions.find((j) => j.id === id);
  for (const j of c.junctions) assert.ok(Math.abs(near(c2, j.id).lat - j.lat) < 0.0003 && j.kind === near(c2, j.id).kind, j.id);
  const shifted = R.compileDrawing(R.moveVertex(d, "R1", 0, [-300, 0]), { previous: c });
  assert.deepEqual(shifted.junctions.map((j) => j.id).sort(), c.junctions.map((j) => j.id).sort());
  const withoutCross = R.compileDrawing(R.updateRoad(d, "V", { points: [[0, -300], [0, -150]] }), { previous: c });
  assert.ok(withoutCross.junctions.every((j) => c.junctions.some((p) => p.id === j.id)));
  writeFileSync(fileURLToPath(new URL("./roadnet-interchange.network.json", import.meta.url)), JSON.stringify(c.network));
});
