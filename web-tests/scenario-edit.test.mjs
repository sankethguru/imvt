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
  const t = E.setArmBearing(s, "S", 200, 500);
  ok(t);
  const a = t.approaches.find((x) => x.id === "S");
  assert.equal(a.bearing_deg, 200); assert.equal(a.length_m, 400);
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
  assert.equal(E.setArmName(s, "N", "Hosur Rd").approaches[0].name, "Hosur Rd");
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
    else s = E.setLength(s, id, rnd() * 500);
    assert.deepEqual(E.validateModel(s), [], `step ${i}`);
    assert.equal(unservedMovements(s).length, 0, `unserved at step ${i}`);
    assert.ok(s.control.type !== "signal" || s.control.phases.length > 0 || !s.movements.length);
    buildGeometry(s);
  }
});
