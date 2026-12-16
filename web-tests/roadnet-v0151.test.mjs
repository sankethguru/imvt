import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as R from "../imvt/web/js/roadnet/index.js";

const fixture = () => JSON.parse(readFileSync(new URL("./fixtures/drawn-interchange.json", import.meta.url), "utf8")).drawing;
const ORIGIN = { lat: 13.0, lon: 77.6 };
const draw = (...roads) => roads.reduce((d, r) => R.addRoad(d, r), R.emptyDrawing(ORIGIN));
const cross = () => draw({ id: "H", points: [[-200, 0], [200, 0]] }, { id: "V", points: [[0, -150], [0, 150]] });
const deg = (n) => n.degree;

test("splitRoadsAtNodes: a crossing becomes 4 pieces and still one junction; idempotent; the input is untouched", () => {
  const d = cross(), before = JSON.stringify(d);
  const s = R.splitRoadsAtNodes(d);
  assert.equal(JSON.stringify(d), before);
  assert.equal(s.roads.length, 4);
  assert.equal(new Set(s.roads.map((r) => r.id)).size, 4);
  assert.ok(s.roads.every((r) => !["H", "V"].includes(r.id)), "new ids");
  assert.ok(s.roads.every((r) => r.lanes_fwd === 2 && r.lanes_back === 2 && r.speed_kmh === 50));
  assert.equal(R.splitRoadsAtNodes(s), s, "nothing left to cut");
  const c = R.compileDrawing(s), c0 = R.compileDrawing(d);
  assert.equal(c.junctions.length, 1);
  assert.equal(c.junctions[0].key, c0.junctions[0].key, "the node (and its setup) does not move");
  assert.equal(c.network.junctions[0].scenario.approaches.length, 4);
  assert.deepEqual(R.findNodes(s).filter((n) => deg(n) >= 3).map(deg), [4]);
});

test("splitRoadsAtNodes: T join cuts the host only; inflow keys follow the road ends; ramps at gaps keep the node on the host", () => {
  let d = draw({ id: "H", points: [[-200, 0], [200, 0]] }, { id: "T", points: [[0, 150], [0, 0]] });
  d = { ...d, inflows: { "H:start": 700, "H:end": 900, "T:start": 300 } };
  const s = R.splitRoadsAtNodes(d);
  assert.equal(s.roads.length, 3);
  const h = s.roads.filter((r) => r.id !== "T");
  assert.equal(h.length, 2);
  assert.equal(s.inflows[`${h[0].id}:start`], 700);
  assert.equal(s.inflows[`${h[1].id}:end`], 900);
  assert.equal(s.inflows["T:start"], 300);
  assert.equal(Object.keys(s.inflows).length, 3);
  const f = fixture(), cf = R.compileDrawing(f), sf = R.splitRoadsAtNodes(f), csf = R.compileDrawing(sf);
  assert.ok(sf.roads.length > f.roads.length);
  assert.ok(csf.network, csf.warnings.join(";"));
  assert.equal(csf.junctions.length, cf.junctions.length);
  assert.deepEqual(csf.junctions.map((j) => j.key).sort(), cf.junctions.map((j) => j.key).sort());
  assert.deepEqual(csf.junctions.map((j) => j.kind).sort(), cf.junctions.map((j) => j.kind).sort());
});

test("two pieces of one level that meet end to end are one road, not a junction; a lane-count difference is a lane change", () => {
  const d = draw(
    { id: "H", points: [[-200, 0], [200, 0]] },
    { id: "B", points: [[0, -100], [0, 0]], lanes_fwd: 3, lanes_back: 3 },
    { id: "A", points: [[0, -250], [0, -100]], lanes_fwd: 1, lanes_back: 1 },
  );
  const s = R.splitRoadsAtNodes(d);
  const c = R.compileDrawing(s);
  assert.ok(c.network, c.warnings.join(";"));
  assert.equal(c.junctions.length, 1, "the join at y=-100 is not a junction");
  const arm = c.network.junctions[0].scenario.approaches.find((a) => a.bearing_deg > 150 && a.bearing_deg < 210);
  assert.equal(arm.lanes, 3);
  assert.equal(arm.exit_lanes, 3);
  assert.deepEqual(arm.lane_changes.map((l) => [l.direction, l.lanes]).sort(), [["in", 1], ["out", 1]]);
  for (const l of arm.lane_changes) assert.ok(Math.abs(l.s_m - 100) < 8, `lane change at ${l.s_m}`);
  assert.ok(arm.length_m > 100);
  // same lane counts: plain continuation, no lane change
  const same = R.compileDrawing(R.splitRoadsAtNodes(draw({ id: "H", points: [[-200, 0], [200, 0]] }, { id: "B", points: [[0, -100], [0, 0]] }, { id: "A", points: [[0, -250], [0, -100]] })));
  assert.equal(same.junctions.length, 1);
  assert.deepEqual(same.network.junctions[0].scenario.approaches.flatMap((a) => a.lane_changes), []);
  // the other end of a chain between two junctions sees the change from its own side
  const two = draw({ id: "H", points: [[-200, 0], [200, 0]] }, { id: "H2", points: [[-200, 300], [200, 300]] },
    { id: "L1", points: [[0, 0], [0, 150]], lanes_fwd: 1, lanes_back: 1 }, { id: "L2", points: [[0, 150], [0, 300]], lanes_fwd: 2, lanes_back: 2 });
  const ct = R.compileDrawing(R.splitRoadsAtNodes(two));
  assert.equal(ct.junctions.length, 2);
  assert.equal(ct.network.links.length, 1);
});

test("splitRoadAt: cuts a road at a clicked point into two with the same properties; refuses ramps and spots near an end", () => {
  let d = draw({ id: "H", points: [[-200, 0], [200, 0]], lanes_fwd: 3 });
  d = { ...d, inflows: { "H:start": 500, "H:end": 600 } };
  const r = R.splitRoadAt(d, "H", [50, 7]);
  assert.ok(r.drawing && r.ids.length === 2);
  const [a, b] = r.ids.map((id) => r.drawing.roads.find((x) => x.id === id));
  assert.deepEqual(a.points.slice(-1)[0], [50, 0]);
  assert.deepEqual(b.points[0], [50, 0]);
  assert.equal(a.lanes_fwd, 3);
  assert.deepEqual(r.drawing.inflows, { [`${a.id}:start`]: 500, [`${b.id}:end`]: 600 });
  assert.ok(R.splitRoadAt(d, "H", [-198, 0]).error);
  const ramp = draw({ id: "F", points: [[-200, 0], [200, 0]], level: "flyover" }, { id: "P", points: [[-100, 0], [100, 0]], level: "ground", level_to: "flyover", lanes_back: 0, lanes_fwd: 1 });
  assert.ok(R.splitRoadAt(ramp, "P", [0, 0]).error);
  // a split with different lanes on the two sides: still no junction count change
  const T = draw({ id: "H", points: [[-200, 0], [200, 0]] }, { id: "V", points: [[0, -200], [0, 0]] });
  const sp = R.splitRoadAt(T, "V", [0, -100]);
  const nd = R.updateRoad(sp.drawing, sp.ids[0], { lanes_fwd: 1, lanes_back: 1 });
  const c = R.compileDrawing(R.splitRoadsAtNodes(nd));
  assert.equal(c.junctions.length, 1);
});

const mergeCase = (leave = false) => draw({ id: "M", points: [[-300, 0], [300, 0]] },
  { id: "S", points: leave ? [[0, 0], [60, 25], [200, 90]] : [[-200, 90], [-60, 25], [0, 0]], lanes_fwd: 1, lanes_back: 0 });

test("ramps join at the host's left kerb edge: attach offset to the kerb, parallel to the host, merge into the kerb lane", () => {
  for (const leave of [false, true]) {
    const c = R.compileDrawing(R.splitRoadsAtNodes(mergeCase(leave)));
    assert.ok(c.network, c.warnings.join(";"));
    assert.equal(c.junctions[0].kind, leave ? "diverge" : "merge");
    const sc = c.network.junctions[0].scenario;
    const ramp = sc.approaches.find((a) => (leave ? a.lanes === 0 : a.exit_lanes === 0));
    const [ox, oy] = ramp.attach_offset_m;
    // host: 2 lanes of 3.5 m each way, half median 0.75 -> kerb at 7.75; ramp half width 1.75; gap 0.4
    assert.ok(Math.abs(Math.hypot(ox, oy) - 9.9) < 0.1, `offset ${ox},${oy}`);
    assert.ok(Math.abs(ox) < 0.01 && oy > 9, "left of eastbound travel (north) for both an on- and an off-ramp");
    assert.ok(ramp.shape.length >= 2 && ramp.shape.length <= 20);
    const near = ramp.shape[1];   // the second point is ~40 m out: still alongside the host (same lateral offset)
    assert.ok(Math.abs(near[1] - oy) < 0.5, `runs parallel: ${near}`);
    assert.equal(ramp.bearing_deg % 360, leave ? 90 : 270);
    const r = c.ramps.find((q) => q.road === "S");
    assert.ok(r && r.upto >= 20 && r.pts.length === 3);
    assert.ok(Math.abs(r.pts[0][1] - oy) < 0.1, "display points start at the kerb edge");
  }
  // the fixture still compiles, with every merge / diverge keeping a ramp arm offset to a kerb
  const c = R.compileDrawing(fixture());
  assert.ok(c.network && c.ramps.length > 0, c.warnings.join(";"));
  for (const q of c.ramps) assert.ok(q.pts.every(([x, y]) => Number.isFinite(x) && Number.isFinite(y)));
  for (const j of c.network.junctions) for (const a of j.scenario.approaches) assert.ok(a.shape.length <= 20 && a.length_m >= 40);
});

test("deleteJunction removes the branch piece (a ramp), keeps the road through it; the junction disappears", () => {
  const d = mergeCase();
  const key = R.compileDrawing(d).junctions[0].key;
  const b = R.junctionBranches(d, key);
  assert.equal(b.remove.length, 1);
  assert.equal(b.remove[0], "S");
  assert.equal(b.keep.length, 2);
  const r = R.deleteJunction(d, key);
  assert.deepEqual(r.removed, ["S"]);
  assert.equal(r.drawing.roads.length, 2, "the two host pieces stay");
  assert.equal(R.compileDrawing(r.drawing).junctions.length, 0);
  assert.deepEqual(R.findNodes(r.drawing).filter((n) => n.degree >= 3), []);
  // a 4-way crossing: one through road stays, the crossing road's pieces go
  const x = R.splitRoadsAtNodes(cross());
  const kx = R.compileDrawing(x).junctions[0].key;
  const rx = R.deleteJunction(x, kx);
  assert.equal(rx.drawing.roads.length, 2);
  assert.equal(R.compileDrawing(rx.drawing).junctions.length, 0);
  // no junction at that key: nothing happens
  assert.deepEqual(R.deleteJunction(d, "ground@9,9").removed, []);
});

test("moveNode moves every road end at the node; roads stay joined; setup follows; coordinates of others untouched", () => {
  let d = R.splitRoadsAtNodes(cross());
  const key = R.findNodes(d).find((n) => n.degree === 4).key;
  d = { ...d, junctions: { [key]: { control: "signal" } } };
  const m = R.moveNode(d, key, 12, 7);
  assert.equal(m.roads.length, 4);
  const near = m.roads.map((r) => [r.points[0], r.points[r.points.length - 1]]).flat().filter((p) => Math.hypot(p[0] - 12, p[1] - 7) < 0.01);
  assert.equal(near.length, 4, "all four ends moved to the new node");
  const nodes = R.findNodes(m).filter((n) => n.degree >= 3);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].roads.length, 4);
  assert.equal(R.compileDrawing(m).junctions.length, 1);
  assert.deepEqual(m.junctions[nodes[0].key], { control: "signal" });
  assert.equal(m.junctions[key], undefined);
  const far = d.roads.flatMap((r) => r.points).filter((p) => Math.abs(p[0]) > 100 || Math.abs(p[1]) > 100);
  for (const p of far) assert.ok(m.roads.some((r) => r.points.some((q) => q[0] === p[0] && q[1] === p[1])), "far ends stay");
  // an unsplit crossing is cut first, then moved
  const u = R.moveNode(cross(), key, 5, 5);
  assert.equal(u.roads.length, 4);
  assert.equal(R.compileDrawing(u).junctions.length, 1);
  assert.equal(R.moveNode(d, "ground@9,9", 5, 5), d);
});

test("merge geometry: the ramp's through path ends in the host's kerbside exit lane (lane 0), and builds for the fixture", async () => {
  const { buildGeometry, exitOffset } = await import("../imvt/web/js/geom.js");
  const c = R.compileDrawing(R.splitRoadsAtNodes(mergeCase()));
  const sc = c.network.junctions[0].scenario;
  const g = buildGeometry(sc);
  const mv = g.movements.find((m) => m.from === "W2");
  assert.ok(mv, "ramp movement exists");
  assert.equal(mv.paths[0].exitLane, 0);
  // the end of the path lies on the kerb-lane line of the east arm
  const e = mv.path[mv.path.length - 1];
  assert.ok(Math.abs(Math.abs(e[1]) - Math.abs(exitOffset({ laneWidth: 3.5, oneWay: "both", mh: 0.75, nExit: 2 }, 0))) < 0.3, `end y=${e[1]}`);
  for (const j of R.compileDrawing(fixture()).network.junctions) assert.ok(buildGeometry(j.scenario).movements.length > 0);
});
