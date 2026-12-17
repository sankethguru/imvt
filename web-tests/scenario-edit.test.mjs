import test from "node:test";
import assert from "node:assert/strict";
import * as E from "../imvt/web/js/scenario-edit.js";
import { buildGeometry, destination } from "../imvt/web/js/geom.js";
import { unservedMovements } from "../imvt/web/js/logic.js";

function blank(bearings = [0, 90, 180, 270]) {
  const names = { 0: "N", 90: "E", 180: "S", 270: "W" };
  const approaches = bearings.map((b, i) => ({ id: names[b] || `A${i}`, name: "", bearing_deg: b, lanes: 2, exit_lanes: 2, lane_width_m: 3.5, free_left: false, exit_only: false, median_m: 0, length_m: 120 }));
  const probe = { approaches };
  const movements = [], phases = [];
  for (const a of approaches) {
    const refs = [];
    for (const turn of ["left", "through", "right"]) {
      if (destination(probe, a.id, turn)) { movements.push({ from_approach: a.id, turn, volume_vph: 300, allowed: true, grade_separated: false, volume_source: "estimated" }); refs.push({ from_approach: a.id, turn }); }
    }
    phases.push({ name: `${a.id} approach`, green_s: 30, movements: refs });
  }
  return { name: "t", junction_name: "", lat: 12.97, lon: 77.59, approaches, movements, control: { type: "signal", phases, amber_s: 3, all_red_s: 2 }, vehicle_mix: { car: 0.5, two_wheeler: 0.5 } };
}
const ok = (s) => assert.deepEqual(E.validateModel(s), []);
const frozen = (s) => JSON.stringify(s);

test("addArm: compass id, defaults, estimated volumes and phases; input untouched", () => {
  const s = blank();
  const before = frozen(s);
  const t = E.addArm(s, 45);
  assert.equal(frozen(s), before);
  ok(t);
  const a = t.approaches.find((x) => x.id === "NE");
  assert.ok(a);
  assert.equal(a.lanes, 2); assert.equal(a.exit_lanes, 2); assert.equal(a.bearing_deg, 45); assert.equal(a.length_m, 120);
  const ms = t.movements.filter((m) => m.from_approach === "NE");
  assert.ok(ms.length >= 2);
  const total = ms.reduce((x, m) => x + m.volume_vph, 0);
  assert.ok(Math.abs(total - 900) <= ms.length, `total ${total}`);
  assert.ok(ms.every((m) => m.volume_source === "estimated" && m.allowed));
  const th = ms.find((m) => m.turn === "through");
  if (th) assert.ok(th.volume_vph > ms.find((m) => m.turn !== "through").volume_vph);
  assert.equal(unservedMovements(t).length, 0);
  assert.ok(t.control.phases.some((p) => p.movements.some((r) => r.from_approach === "NE")));
});

test("addArm: ids de-duplicate, too-close bearing rejected, 3-arm to 4-arm gains movements", () => {
  const s = blank();
  const t = E.addArm(s, 5);
  assert.equal(t, s, "5 deg is within 15 deg of N");
  const t1 = E.addArm(s, 30);
  const t2 = E.addArm(t1, 50);
  ok(t2);
  assert.ok(t1.approaches.some((a) => a.id === "NE"));
  assert.ok(t2.approaches.some((a) => a.id === "NE2"));
  const T = blank([0, 90, 270]);
  const four = E.addArm(T, 180);
  ok(four);
  assert.equal(four.approaches.find((a) => a.bearing_deg === 180).id, "S");
  // movements from the new arm all have destinations in geometry
  const g = buildGeometry(four);
  assert.equal(g.movements.filter((m) => m.from === "S").length, four.movements.filter((m) => m.from_approach === "S").length);
});

test("bearing normalisation never yields 360", () => {
  assert.equal(E.normBearing(359.97), 0);
  assert.equal(E.normBearing(-5), 355);
  assert.equal(E.addArm(blank(), 359.99 + 360 * 0).approaches.length, 4, "too close to N, rejected");
});

test("deleteArm removes movements and phase refs, re-creates phases if emptied", () => {
  const s = blank();
  const t = E.deleteArm(s, "N");
  ok(t);
  assert.equal(t.approaches.length, 3);
  assert.ok(!t.movements.some((m) => m.from_approach === "N"));
  assert.ok(!t.control.phases.some((p) => p.movements.some((r) => r.from_approach === "N")));
  assert.ok(t.control.phases.every((p) => p.movements.length > 0));
  assert.equal(unservedMovements(t).length, 0);
  // single all-in-one phase referencing only the deleted arm -> phases recreated, one per approach
  const u = blank();
  u.control.phases = [{ name: "all", green_s: 30, movements: u.movements.filter((m) => m.from_approach === "N").map((m) => ({ from_approach: "N", turn: m.turn })) }];
  const v = E.deleteArm(u, "N");
  ok(v);
  assert.equal(v.control.phases.length, 3);
  assert.equal(unservedMovements(v).length, 0);
  // cannot go below two arms
  const two = blank([0, 180]);
  assert.equal(E.deleteArm(two, "N"), two);
  assert.equal(E.deleteArm(s, "ZZ"), s);
});

test("setArmBearing keeps ids stable, adds newly possible movements, clamps length", () => {
  const T = blank([0, 90, 270]);
  const s = E.addArm(T, 180);
  const t = E.setArmBearing(s, "S", 200, 2500);
  ok(t);
  const a = t.approaches.find((x) => x.id === "S");
  assert.equal(a.bearing_deg, 200); assert.equal(a.length_m, 2000);
  assert.equal(E.setArmBearing(s, "S", 92), s, "within 15 deg of E");
  assert.equal(E.setArmBearing(s, "S", 180), s, "no change");
  assert.equal(E.setArmBearing(s, "S", 190, 10).approaches.find((x) => x.id === "S").length_m, 40);
});

test("setLanes: bounds, exit-only at 0, estimated volumes scale, last lane protected", () => {
  const s = blank();
  const t = E.setLanes(s, "N", "entry", 3);
  ok(t);
  assert.equal(t.approaches[0].lanes, 3);
  const before = s.movements.find((m) => m.from_approach === "N" && m.turn === "through").volume_vph;
  const after = t.movements.find((m) => m.from_approach === "N" && m.turn === "through").volume_vph;
  assert.equal(after, Math.round(before * 1.5));
  assert.equal(E.setLanes(s, "N", "entry", 99).approaches[0].lanes, 8);
  const z = E.setLanes(s, "N", "entry", 0);
  ok(z);
  assert.ok(z.approaches[0].exit_only);
  assert.ok(!z.movements.some((m) => m.from_approach === "N"));
  assert.equal(unservedMovements(z).length, 0);
  assert.equal(E.setLanes(z, "N", "exit", 0), z, "arm would have no lanes");
  const back = E.setLanes(z, "N", "entry", 2);
  ok(back);
  assert.ok(!back.approaches[0].exit_only);
  assert.ok(back.movements.some((m) => m.from_approach === "N"));
  assert.equal(unservedMovements(back).length, 0);
  assert.equal(E.setLanes(s, "N", "exit", 1).approaches[0].exit_lanes, 1);
});

test("setMedian, setLength, setFreeLeft, setArmName", () => {
  const s = blank();
  assert.equal(E.setMedian(s, "N", 3).approaches[0].median_m, 3);
  assert.equal(E.setMedian(s, "N", 99).approaches[0].median_m, 30);
  assert.equal(E.setMedian(s, "N", -4), s);
  assert.equal(E.setLength(s, "N", 20).approaches[0].length_m, 40);
  assert.equal(E.setLength(s, "N", 250.4).approaches[0].length_m, 250);
  const f = E.setFreeLeft(s, "E", true);
  ok(f);
  assert.ok(f.approaches[1].free_left);
  assert.equal(unservedMovements(f).length, 0);
  assert.equal(E.setArmName(s, "N", "Main Street").approaches[0].name, "Main Street");
});

test("setOneWay: entry only / exit only / both", () => {
  const s = E.setMedian(blank(), "N", 6);
  const e = E.setOneWay(s, "N", "entry");
  ok(e);
  assert.equal(e.approaches[0].exit_lanes, 0); assert.equal(e.approaches[0].median_m, 0);
  assert.equal(E.getOneWay(e.approaches[0]), "entry");
  assert.ok(e.movements.some((m) => m.from_approach === "N"));
  // other arms' movements never lead to the exit-less arm
  const g = buildGeometry(e);
  assert.ok(g.movements.every((m) => m.to !== "N"));
  const x = E.setOneWay(s, "N", "exit");
  ok(x);
  assert.equal(E.getOneWay(x.approaches[0]), "exit");
  assert.ok(!x.movements.some((m) => m.from_approach === "N"));
  assert.equal(unservedMovements(x).length, 0);
  const b = E.setOneWay(x, "N", "both");
  ok(b);
  assert.equal(E.getOneWay(b.approaches[0]), "both");
  assert.ok(b.movements.some((m) => m.from_approach === "N"));
  assert.equal(E.setOneWay(s, "N", "both"), s);
});

test("setControl: switching to signal recreates phases; others keep valid data", () => {
  let s = blank();
  s = E.setControl(s, "roundabout");
  ok(s);
  assert.equal(s.control.type, "roundabout");
  s.control.phases = [];
  const t = E.setControl(s, "signal");
  ok(t);
  assert.equal(t.control.phases.length, 4);
  assert.equal(unservedMovements(t).length, 0);
  assert.equal(E.setControl(t, "signal"), t);
  assert.equal(E.setControl(t, "bogus"), t);
  assert.equal(E.setControl(t, "uncontrolled").control.type, "uncontrolled");
});

test("setJunctionPosition and estimateVolumes", () => {
  const s = blank();
  const t = E.setJunctionPosition(s, 13, 77.6);
  assert.equal(t.lat, 13);
  assert.equal(E.setJunctionPosition(s, 91, 0), s);
  assert.deepEqual(E.estimateVolumes(2, ["left", "through", "right"]), { left: 180, through: 540, right: 180 });
  const two = E.estimateVolumes(2, ["through", "right"]);
  assert.equal(two.through + two.right, 900);
});

test("history: 50-step undo/redo with snapshots", () => {
  const h = E.createHistory(50);
  let s = blank();
  for (let i = 0; i < 60; i++) { h.push(s); s = E.setMedian(s, "N", i % 30 + 1); }
  assert.equal(h.size(), 50);
  const u = h.undo(s);
  assert.ok(u && h.canRedo());
  const r = h.redo(u);
  assert.equal(r.approaches[0].median_m, s.approaches[0].median_m);
  h.push(s);
  assert.ok(!h.canRedo());
  const h2 = E.createHistory();
  assert.equal(h2.undo(s), null);
});

test("random edit sequences always stay valid and geometry-buildable", () => {
  let seed = 7;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  let s = blank();
  for (let i = 0; i < 300; i++) {
    const ids = s.approaches.map((a) => a.id);
    const id = ids[Math.floor(rnd() * ids.length)];
    const k = Math.floor(rnd() * 9);
    if (k === 0) s = E.addArm(s, rnd() * 360);
    else if (k === 1) s = E.deleteArm(s, id);
    else if (k === 2) s = E.setArmBearing(s, id, rnd() * 360, 40 + rnd() * 360);
    else if (k === 3) s = E.setLanes(s, id, rnd() < 0.5 ? "entry" : "exit", Math.floor(rnd() * 5));
    else if (k === 4) s = E.setMedian(s, id, rnd() * 10);
    else if (k === 5) s = E.setOneWay(s, id, ["both", "entry", "exit"][Math.floor(rnd() * 3)]);
    else if (k === 6) s = E.setFreeLeft(s, id, rnd() < 0.5);
    else if (k === 7) s = E.setControl(s, ["signal", "roundabout", "uncontrolled"][Math.floor(rnd() * 3)]);
    else s = E.setLength(s, id, rnd() * 2500);
    assert.deepEqual(E.validateModel(s), [], `step ${i}`);
    assert.equal(unservedMovements(s).length, 0, `unserved at step ${i}`);
    assert.ok(s.control.type !== "signal" || s.control.phases.length > 0 || !s.movements.length);
    buildGeometry(s);
  }
});

/* ---------- v0.4 breakpoints (Approach.shape) ---------- */
const arm = (s, id) => s.approaches.find((a) => a.id === id);

test("insertShapePoint: materialises the straight end, keeps order, immutable", () => {
  const s = blank();
  const before = frozen(s);
  const t = E.insertShapePoint(s, "N", 0, [0, 60]);
  assert.equal(frozen(s), before);
  ok(t);
  assert.deepEqual(arm(t, "N").shape, [[0, 60], [0, 132]]);
  assert.equal(arm(t, "N").bearing_deg, 0);
  const u = E.insertShapePoint(t, "N", 1, [20, 100]);
  assert.deepEqual(arm(u, "N").shape, [[0, 60], [20, 100], [0, 132]]);
  assert.equal(arm(u, "N").length_m, Math.round(60 + Math.hypot(20, 40) + Math.hypot(20, 32) - 12));
});

test("moveShapePoint: first point syncs bearing (free by default, snap on request), last point moves only the end", () => {
  let t = E.insertShapePoint(blank(), "N", 0, [0, 60]);
  const m = E.moveShapePoint(t, "N", 0, [10.2, 59], { snap: 5 });
  assert.equal(arm(m, "N").bearing_deg, 10);
  assert.ok(Math.abs(Math.hypot(...arm(m, "N").shape[0]) - Math.hypot(10.2, 59)) < 0.2);
  const f = E.moveShapePoint(t, "N", 0, [10.2, 59]);
  assert.ok(Math.abs(arm(f, "N").bearing_deg - 9.8) < 0.011, "free: the bearing follows the point to 0.01 deg");
  assert.deepEqual(arm(f, "N").shape[0], [10.2, 59]);
  assert.equal(arm(E.moveShapePoint(t, "N", 0, [10.2, 59], { free: false }), "N").bearing_deg, 10, "legacy free:false = 5 deg");
  const e = E.moveShapePoint(t, "N", 1, [40, 120]);
  assert.deepEqual(arm(e, "N").shape[0], [0, 60]);
  assert.deepEqual(arm(e, "N").shape[1], [40, 120]);
  assert.equal(arm(e, "N").bearing_deg, 0);
  assert.equal(E.moveShapePoint(t, "N", 7, [1, 1]), t);
});

test("moveShapePoint rejects a first segment that collides with another arm's bearing", () => {
  const t = E.insertShapePoint(blank(), "N", 0, [0, 60]);
  assert.equal(E.moveShapePoint(t, "N", 0, [60, 4], { free: true }), t);
});

test("deleteShapePoint / straighten", () => {
  let t = E.insertShapePoint(blank(), "N", 0, [0, 60]);
  t = E.insertShapePoint(t, "N", 1, [20, 100]);
  const d = E.deleteShapePoint(t, "N", 1);
  assert.deepEqual(arm(d, "N").shape, [[0, 60], [0, 132]]);
  const d0 = E.deleteShapePoint(t, "N", 0);
  assert.equal(arm(d0, "N").shape.length, 2);
  assert.ok(Math.abs(arm(d0, "N").bearing_deg - Math.atan2(20, 100) * 180 / Math.PI) < 0.1);
  const st = E.straighten(t, "N");
  assert.deepEqual(arm(st, "N").shape, []);
  assert.equal(arm(st, "N").bearing_deg, 0);
  assert.ok(arm(st, "N").length_m >= 40);
  assert.equal(E.straighten(blank(), "N").approaches.length, 4);
  assert.equal(E.deleteShapePoint(blank(), "N", 0).approaches[0].shape, undefined);
  const one = E.insertShapePoint(blank(), "E", 0, [60, 0]);
  assert.deepEqual(arm(E.deleteShapePoint(E.deleteShapePoint(one, "E", 0), "E", 0), "E").shape, []);
});

test("shape limits: max 200 points, within 2000 m; validateModel flags violations", () => {
  let t = blank();
  t = E.insertShapePoint(t, "N", 0, [0, 40]);
  for (let i = 1; i < 200; i++) t = E.insertShapePoint(t, "N", i, [i, 40 + i]);
  assert.equal(arm(t, "N").shape.length, 200);
  assert.equal(E.insertShapePoint(t, "N", 5, [3, 3 + 40]), t);
  const far = E.moveShapePoint(t, "N", 199, [9000, -9000]);
  assert.deepEqual(arm(far, "N").shape[199], [2000, -2000]);
  ok(far);
  const bad = JSON.parse(JSON.stringify(t));
  bad.approaches[0].shape.push([0, 0]);
  assert.ok(E.validateModel(bad).length > 0);
});

test("setArmBearing rotates a curved road's chain; setLength ignored on curved roads; undo works through history", () => {
  const t = E.insertShapePoint(E.insertShapePoint(blank([0, 90, 180, 270]), "N", 0, [0, 60]), "N", 1, [30, 100]);
  const r = E.setArmBearing(t, "N", 20);
  assert.equal(arm(r, "N").bearing_deg, 20);
  assert.ok(Math.abs(Math.atan2(arm(r, "N").shape[0][0], arm(r, "N").shape[0][1]) * 180 / Math.PI - 20) < 0.5);
  assert.equal(E.setLength(t, "N", 200), t);
  const h = E.createHistory();
  h.push(blank()); assert.ok(h.canUndo());
  const geomT = buildGeometry(t);
  assert.ok(geomT.arms.find((a) => a.id === "N").curved);
});

/* ---------- built objects (v0.7) ---------- */
import * as O from "../imvt/web/js/objects.js";

test("objects: add, update (clamped), move, remove; old files without objects work; input never mutated", () => {
  const s = blank();
  assert.deepEqual(E.getObjects(s), []);
  const stop = O.newObject(s, O.itemByKey("bus_stop"), { road: "N", side: "entry", s_m: 25 });
  const a = E.addObject(s, stop);
  assert.notEqual(a, s); assert.equal(s.objects, undefined); assert.equal(E.getObjects(a).length, 1);
  assert.equal(E.addObject(a, stop), a, "duplicate id is rejected");
  assert.equal(E.addObject(a, { ...stop, id: "zz", road: "Q" }), a, "unknown road is rejected");
  const b = E.updateObject(a, "bs1", { buses_per_hour: 9999, stop_share: { car: 3 }, dwell_s: { bus: -5 }, s_m: 2410 });
  const o = E.getObject(b, "bs1");
  assert.equal(o.buses_per_hour, 600); assert.equal(o.stop_share.car, 1); assert.equal(o.stop_share.bus, 1); assert.equal(o.dwell_s.bus, 0); assert.equal(o.s_m, 2000);
  assert.equal(E.getObject(a, "bs1").s_m, 25);
  assert.equal(E.updateObject(a, "bs1", { s_m: 25 }), a, "no-op returns the same scenario");
  assert.equal(E.getObject(E.moveObject(a, "bs1", 40.26), "bs1").s_m, 40.3);
  assert.equal(E.getObject(E.updateObject(a, "bs1", { buses_per_hour: null }), "bs1").buses_per_hour, null);
  const c = E.removeObject(b, "bs1");
  assert.deepEqual(E.getObjects(c), []);
  assert.equal(E.removeObject(c, "bs1"), c);
});

test("objects: road edits prune objects that no longer make sense", () => {
  let s = blank();
  const put = (item, f) => { s = E.addObject(s, O.newObject(s, O.itemByKey(item), f)); };
  put("barricade", { road: "N", side: "entry", s_m: 20, length_m: 40, lanes: [0, 1] });
  put("bus_stop", { road: "E", side: "exit", s_m: 30 });
  put("median_barrier", { road: "S", side: "entry", s_m: 15 });
  put("speed_breaker", { road: "W", side: "entry", s_m: 40 });
  assert.equal(E.getObjects(s).length, 4);
  // fewer entry lanes on N: the barricade may no longer close every lane
  const fewer = E.setLanes(s, "N", "entry", 1);
  assert.equal(E.getObjects(fewer).some((o) => o.type === "barricade"), false, "one lane left: closing it is not allowed");
  const two = E.setLanes(E.setLanes(s, "N", "entry", 3), "N", "entry", 2);
  assert.deepEqual(E.getObject(two, "bar1").lanes, [0, 1].slice(0, 1), "lanes trimmed so one stays open");
  // exit lanes of E removed: its exit-side stop goes
  assert.equal(E.getObjects(E.setLanes(s, "E", "exit", 0)).some((o) => o.id.startsWith("bs")), false);
  // S becomes one-way: no median to put a barrier on
  assert.equal(E.getObjects(E.setOneWay(s, "S", "entry")).some((o) => o.type === "median_barrier"), false);
  // deleting a road takes its objects with it
  const gone = E.deleteArm(s, "W");
  assert.equal(E.getObjects(gone).some((o) => o.road === "W"), false);
  assert.equal(E.getObjects(gone).length, 3);
  assert.deepEqual(E.validateModel(gone), []);
  // rotating keeps them (they are road-relative)
  assert.equal(E.getObjects(E.rotateAll(s, 30)).length, 4);
});

test("objects: clearObjects", () => {
  let s = blank();
  s = E.addObject(s, O.newObject(s, O.itemByKey("speed_breaker"), { road: "N", s_m: 30 }));
  s = E.addObject(s, O.newObject(s, O.itemByKey("speed_breaker"), { road: "E", s_m: 30 }));
  assert.equal(E.getObjects(E.clearObjects(s, "N")).length, 1);
  assert.equal(E.getObjects(E.clearObjects(s)).length, 0);
});

/* ------------------------------------------------------------------ v0.9: precise editing */
const lenOf = (sc, id) => arm(sc, id).length_m;

test("setBearing: exact typed bearings to 0.01 deg, rejects crowding, keeps length", () => {
  const s = blank();
  const t = E.setBearing(s, "N", 12.34);
  assert.equal(arm(t, "N").bearing_deg, 12.34);
  assert.equal(lenOf(t, "N"), 120);
  assert.equal(arm(E.setBearing(s, "N", 359.999), "N").bearing_deg, 0);
  assert.equal(arm(E.setBearing(s, "N", -0.3), "N").bearing_deg, 359.7);
  assert.equal(E.setBearing(s, "N", 80), s, "within 15 deg of E");
  assert.equal(E.setBearing(s, "N", 0), s, "no change");
  assert.equal(E.setBearing(s, "N", NaN), s);
  assert.equal(JSON.stringify(s), JSON.stringify(blank()), "input never mutated");
});

test("nudgeBearing: 0.5 and 0.1 steps are exact (no float drift) and reversible", () => {
  let s = E.setBearing(blank(), "N", 47.3);
  let t = s;
  for (let i = 0; i < 10; i++) t = E.nudgeBearing(t, "N", 0.1);
  assert.equal(arm(t, "N").bearing_deg, 48.3);
  for (let i = 0; i < 10; i++) t = E.nudgeBearing(t, "N", -0.1);
  assert.equal(arm(t, "N").bearing_deg, 47.3);
  assert.equal(arm(E.nudgeBearing(s, "N", 0.5), "N").bearing_deg, 47.8);
  assert.equal(arm(E.nudgeBearing(blank(), "N", -0.5), "N").bearing_deg, 359.5, "wraps through north");
  const b0 = blank();
  assert.equal(E.nudgeBearing(b0, "N", 0), b0);
  // a curved road turns about its joining point and keeps its first segment aligned with bearing_deg
  let c = E.insertShapePoint(E.insertShapePoint(blank(), "N", 0, [0, 60]), "N", 1, [30, 100]);
  c = E.nudgeBearing(c, "N", 0.5);
  const p = arm(c, "N").shape[0];
  assert.ok(Math.abs((Math.atan2(p[0], p[1]) * 180) / Math.PI - 0.5) < 0.05);
  assert.equal(arm(c, "N").bearing_deg, 0.5);
});

test("setRoadEnd: any pointer position gives a continuous bearing (0.3 deg steps) and the end lands exactly on the point", () => {
  const s = blank();
  const seen = [];
  let t = s;
  const R = 150;
  for (let k = 0; k < 8; k++) {
    const b = (5 + k * 0.3) * Math.PI / 180;
    const pt = [Math.sin(b) * R, Math.cos(b) * R];
    t = E.setRoadEnd(t, "N", pt);
    seen.push(arm(t, "N").bearing_deg);
    const g = buildGeometry(t).arms.find((a) => a.id === "N");
    const end = E.exactEnd(arm(t, "N"), g.stopDist);
    assert.ok(Math.hypot(end[0] - pt[0], end[1] - pt[1]) < 0.02, `end within 2 cm of the pointer (${Math.hypot(end[0] - pt[0], end[1] - pt[1])})`);
  }
  assert.deepEqual(seen, [5, 5.3, 5.6, 5.9, 6.2, 6.5, 6.8, 7.1]);
  assert.ok(Math.abs(arm(t, "N").length_m - (R - buildGeometry(t).arms.find((a) => a.id === "N").stopDist)) < 0.02);
});

test("setRoadEnd: snap modes (Off / 1 / 5 degrees), sub-metre moves, clamps and rejection", () => {
  const s = blank();
  const pt = [Math.sin(23.4 * Math.PI / 180) * 100, Math.cos(23.4 * Math.PI / 180) * 100];
  assert.equal(arm(E.setRoadEnd(s, "N", pt), "N").bearing_deg, 23.4);
  assert.equal(arm(E.setRoadEnd(s, "N", pt, { snap: 1 }), "N").bearing_deg, 23);
  assert.equal(arm(E.setRoadEnd(s, "N", pt, { snap: 5 }), "N").bearing_deg, 25);
  assert.equal(arm(E.setRoadEnd(s, "N", pt, { snap: 0 }), "N").bearing_deg, 23.4);
  assert.equal(E.setRoadEnd(s, "N", [95, 5]), s, "near E: too close to another road");
  const far = E.setRoadEnd(s, "N", [0, 2900]);
  assert.equal(lenOf(far, "N"), 2000, "clamped to the maximum length");
  const near = E.setRoadEnd(s, "N", [0, 20]);
  assert.equal(lenOf(near, "N"), 40);
  // a 0.5 m move of the end gives a different length
  const g = buildGeometry(s).arms.find((a) => a.id === "N");
  const a1 = E.setRoadEnd(s, "N", [0, g.stopDist + 130]);
  const a2 = E.setRoadEnd(a1, "N", [0, g.stopDist + 130.5]);
  assert.ok(Math.abs(lenOf(a2, "N") - lenOf(a1, "N") - 0.5) < 0.011);
});

test("moveRoadPoint: Alt+arrow steps of 1 m and 0.2 m move the end exactly", () => {
  const s = blank();
  const g = buildGeometry(s).arms.find((a) => a.id === "N");
  const t = E.moveRoadPoint(s, "N", null, 0, 1);
  assert.ok(Math.abs(lenOf(t, "N") - (lenOf(s, "N") + 1)) < 0.011);
  const u = E.moveRoadPoint(s, "N", null, 1, 0);
  assert.ok(Math.abs(arm(u, "N").bearing_deg - (Math.atan2(1, g.stopDist + 120) * 180) / Math.PI) < 0.011);
  const v = E.moveRoadPoint(s, "N", null, 0.2, 0);
  assert.ok(arm(v, "N").bearing_deg > 0 && arm(v, "N").bearing_deg < arm(u, "N").bearing_deg);
  // a curved road moves its end breakpoint by the exact step
  const c = E.insertShapePoint(E.insertShapePoint(s, "N", 0, [0, 60]), "N", 1, [30, 100]);
  const m = E.moveRoadPoint(c, "N", null, 1, -0.2);
  assert.deepEqual(arm(m, "N").shape[2], [1, 131.8]);
  const bp = E.moveRoadPoint(c, "N", 0, 0, 0.2);
  assert.deepEqual(arm(bp, "N").shape[0], [0, 60.2]);
});

test("setLengthExact / setSpeed / setKerbLeftOnly", () => {
  const s = blank();
  assert.equal(lenOf(E.setLengthExact(s, "N", 133.37), "N"), 133.37);
  assert.equal(lenOf(E.setLengthExact(s, "N", 5), "N"), 40);
  assert.equal(E.setLengthExact(s, "N", 120), s);
  const c = E.insertShapePoint(s, "N", 0, [0, 60]);
  assert.equal(E.setLengthExact(c, "N", 200), c, "a curved road's length follows its bend points");
  assert.equal(arm(E.setSpeed(s, "N", 62.4), "N").speed_kmh, 62);
  assert.equal(arm(E.setSpeed(s, "N", 500), "N").speed_kmh, 120);
  assert.equal(arm(E.setSpeed(s, "N", 1), "N").speed_kmh, 10);
  assert.equal(E.setSpeed(s, "N", 40), s, "default 40 km/h when unset");
  const k = E.setKerbLeftOnly(s, "N", true);
  assert.equal(arm(k, "N").kerb_lane_left_only, true);
  assert.equal(E.setKerbLeftOnly(k, "N", true), k);
  const one = E.setLanes(s, "N", "entry", 1);
  assert.equal(E.setKerbLeftOnly(one, "N", true), one, "needs at least 2 entry lanes");
  assert.equal(arm(E.setLanes(k, "N", "entry", 1), "N").kerb_lane_left_only, false, "dropping to one lane clears it");
  assert.equal(arm(E.addArm(s, 45), "NE").speed_kmh, 40);
  assert.equal(E.validateModel(k).length, 0);
});

test("rotateAll keeps fine bearings; a 0.3 degree junction rotation is representable", () => {
  const t = E.rotateAll(blank(), 0.3);
  assert.equal(arm(t, "N").bearing_deg, 0.3);
  assert.equal(arm(t, "E").bearing_deg, 90.3);
});

test("rotateAll: exact 0.5 / 0.1 steps accumulate without drift and reverse", () => {
  let t = blank();
  for (let i = 0; i < 10; i++) t = E.rotateAll(t, 0.1);
  assert.ok(Math.abs(arm(t, "E").bearing_deg - 91) < 0.002);
  for (let i = 0; i < 10; i++) t = E.rotateAll(t, -0.1);
  assert.ok(Math.abs(arm(t, "E").bearing_deg - 90) < 0.002);
  assert.ok(Math.abs(arm(E.rotateAll(blank(), -0.5), "N").bearing_deg - 359.5) < 1e-6);
});

test("grouped parallel roads, and roads joining apart, may be aligned within a few degrees", async () => {
  const E = await import("../imvt/web/js/scenario-edit.js");
  const base = {
    approaches: [
      { id: "N", bearing_deg: 0, attach_offset_m: [0, 0], parallel_group: "P1" },
      { id: "N2", bearing_deg: 30, attach_offset_m: [0, 0], parallel_group: "P1" },
      { id: "E", bearing_deg: 90, attach_offset_m: [0, 0] },
      { id: "E2", bearing_deg: 120, attach_offset_m: [0, -12] },
    ],
  };
  assert.equal(E.bearingFree(base, 3, "N2"), true, "same parallel group may sit 3 degrees apart");
  assert.equal(E.bearingFree(base, 93, "E2"), true, "joining points 12 m apart may sit 3 degrees apart");
  const ungrouped = { approaches: base.approaches.map((a) => ({ ...a, parallel_group: null })) };
  assert.equal(E.bearingFree(ungrouped, 3, "N2"), false, "same joining point and no group: still refused");
});
