// v0.5: joining-point offsets, move centre / rotate, flyover + service roads, destination parity with Python.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { buildGeometry, destination, armPoint, isGradeSeparated } from "../imvt/web/js/geom.js";
import { createSim } from "../imvt/web/js/sim.js";
import * as E from "../imvt/web/js/scenario-edit.js";

const base = () => ({
  name: "T", junction_name: "", lat: 12.95, lon: 77.6,
  approaches: [
    { id: "N", name: "Main Street", bearing_deg: 0, lanes: 2, exit_lanes: 2, lane_width_m: 3.5, length_m: 150, median_m: 0, shape: [] },
    { id: "S", name: "Main Street", bearing_deg: 180, lanes: 2, exit_lanes: 2, lane_width_m: 3.5, length_m: 150, median_m: 0, shape: [] },
  ],
  movements: [], control: { type: "signal", phases: [], amber_s: 3, all_red_s: 2 },
  vehicle_mix: { two_wheeler: 0.5, car: 0.4, bus: 0.1 }, pcu_factors: {}, analysis_period_h: 0.25, lane_discipline: 1,
});
function cross() {
  let s = base();
  s = E.addArm(s, 90, { length_m: 150 });
  s = E.addArm(s, 270, { length_m: 150 });
  return s;
}
function interchange() {
  let s = cross();
  s = E.setFlyover(s, "N", true); s = E.setFlyover(s, "S", true);
  s = E.addServiceRoad(s, "N", "both"); s = E.addServiceRoad(s, "S", "both");
  return s;
}
const farEnds = (s) => new Map(buildGeometry(s).arms.map((a) => [a.id, armPoint(a, a.stopDist + a.length, 0)]));

test("destination parity with the Python table", () => {
  const table = JSON.parse(fs.readFileSync(new URL("./destinations-v05.json", import.meta.url)));
  assert.ok(table.length >= 6);
  for (const c of table) {
    const sc = { approaches: c.approaches };
    for (const [key, want] of Object.entries(c.expected)) {
      const [id, turn] = key.split(":");
      assert.equal(destination(sc, id, turn), want, `${c.name} ${key}`);
    }
  }
});

test("flyover through is grade separated; the flag and the road agree", () => {
  const s = interchange();
  const sc = { approaches: s.approaches };
  assert.ok(isGradeSeparated(sc, { from_approach: "N", turn: "through" }));
  assert.ok(!isGradeSeparated(sc, { from_approach: "E", turn: "through" }));
  assert.ok(isGradeSeparated(sc, { from_approach: "E", turn: "through", grade_separated: true }));
  // a flyover set only on the approach (as an importer may leave it) still builds a deck in geom
  const t = cross();
  t.approaches.find((a) => a.id === "N").flyover = true;
  const g = buildGeometry(t);
  assert.ok(g.movements.find((m) => m.key === "N:through").gradeSeparated);
});

test("setFlyover syncs grade_separated and bans at-grade turns only when service roads exist", () => {
  let s = E.setFlyover(cross(), "N", true);
  assert.equal(s.movements.find((m) => m.from_approach === "N" && m.turn === "through").grade_separated, true);
  assert.ok(s.movements.filter((m) => m.from_approach === "N" && m.turn !== "through").every((m) => m.allowed));
  s = E.addServiceRoad(s, "N", "both");
  assert.ok(s.movements.filter((m) => m.from_approach === "N" && m.turn !== "through").every((m) => !m.allowed));
  s = E.setFlyover(s, "N", false);
  assert.ok(s.movements.filter((m) => m.from_approach === "N").every((m) => m.allowed && !m.grade_separated));
  assert.equal(E.setFlyover(s, "N", false), s);
});

test("service road creation rule", () => {
  const s0 = E.setFlyover(cross(), "N", true);
  const s = E.addServiceRoad(s0, "N", "both");
  const main = s.approaches.find((a) => a.id === "N");
  const svcs = E.serviceRoadsOf(s, "N");
  assert.equal(svcs.length, 2);
  const lat = E.serviceLateral(main);
  for (const sv of svcs) {
    assert.equal(sv.role, "service"); assert.equal(sv.service_of, "N");
    assert.equal(sv.lanes, 1); assert.equal(sv.exit_lanes, 1);
    assert.equal(sv.bearing_deg, main.bearing_deg);
    assert.ok(Math.abs(Math.hypot(...sv.attach_offset_m) - lat) < 0.15);
    assert.ok(s.movements.some((m) => m.from_approach === sv.id && m.volume_vph > 0), "own estimated volumes");
  }
  assert.deepEqual(svcs.map((x) => Math.sign(x.attach_offset_m[0])).sort(), [-1, 1]);
  // kerbs of main and service roads leave a clear gap (no overlapping roads)
  const g = buildGeometry(s);
  const gm = g.arms.find((a) => a.id === "N"), gs = g.arms.find((a) => a.id === svcs[0].id);
  assert.ok(Math.abs(gs.off[0]) - gs.kerbOffset - gm.kerbOffset >= E.SERVICE_GAP_M - 0.2);
  // a side that already has one is refused (nothing to add)
  assert.equal(E.addServiceRoad(s, "N", "left"), s);
  // the limit of 12 roads holds for service roads and for the Add road tool
  let big = cross();
  for (const b of [30, 60, 120, 150, 210, 240, 300]) big = E.addArm(big, b);
  assert.equal(big.approaches.length, 11);
  assert.equal(E.addServiceRoad(big, "N", "both"), big);
  const twelve = E.addServiceRoad(big, "N", "left");
  assert.equal(twelve.approaches.length, 12);
  assert.equal(E.addArm(twelve, 330), twelve);
  assert.equal(E.validateModel(twelve).length, 0);
});

test("service roads only on main roads; deleting a main road can keep or drop them", () => {
  const s = interchange();
  assert.equal(E.addServiceRoad(s, "NL", "left"), s);
  const dropped = E.deleteArm(s, "N", { services: true });
  assert.deepEqual(dropped.approaches.map((a) => a.id).sort(), ["E", "S", "SL", "SR", "W"]);
  const kept = E.deleteArm(s, "N", { services: false });
  assert.ok(kept.approaches.find((a) => a.id === "NL").role === "main");
  assert.equal(kept.approaches.find((a) => a.id === "NL").service_of, null);
  assert.ok(!kept.movements.some((m) => m.from_approach === "N"));
  // deleting a service road keeps the main road's flyover
  const one = E.deleteArm(s, "NL");
  assert.ok(one.approaches.find((a) => a.id === "N").flyover);
  assert.equal(E.validateModel(one).length, 0);
});

test("destinations on the built interchange", () => {
  const s = interchange();
  assert.equal(destination(s, "N", "through"), "S");
  assert.equal(destination(s, "W", "left"), "NL");
  assert.equal(destination(s, "E", "right"), "NR");
  const g = buildGeometry(s);
  assert.ok(g.movements.find((m) => m.key === "N:through").gradeSeparated);
  assert.ok(!g.movements.some((m) => m.key === "N:left" && m.allowed));
  assert.ok(g.movements.find((m) => m.key === "W:left").to === "NL");
});

test("attach offsets: mouths sit at the joining point and the box covers them", () => {
  let s = cross();
  s = E.setAttachOffset(s, "W", [0, -25]);
  assert.deepEqual(s.approaches.find((a) => a.id === "W").attach_offset_m, [0, -25]);
  assert.equal(E.setAttachOffset(s, "W", [0, -25]), s);
  assert.deepEqual(E.setAttachOffset(s, "W", [400, 0]).approaches.find((a) => a.id === "W").attach_offset_m, [150, 0]);
  const g = buildGeometry(s);
  const w = g.arms.find((a) => a.id === "W");
  assert.deepEqual(w.off, [0, -25]);
  const mc = [(w.mouth[0][0] + w.mouth[1][0]) / 2, (w.mouth[0][1] + w.mouth[1][1]) / 2];
  assert.ok(Math.abs(mc[1] + 25) < 1e-6 && Math.abs(mc[0] + w.stopDist) < 1e-6);
  // the W lanes start on the offset road and its path to N begins there
  const m = g.movements.find((x) => x.key === "W:left");
  assert.ok(Math.abs(m.path[0][1] + 25) < 9);   // on one of W's entry lanes, which start at the joining point
  assert.equal(m.to, "N");
  const inside = (pt, poly) => { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi) c = !c; } return c; };
  const poly = g.junction.polygon;
  const cen = [poly.reduce((t, q) => t + q[0], 0) / poly.length, poly.reduce((t, q) => t + q[1], 0) / poly.length];
  for (const a of g.arms) for (const p of a.mouth) assert.ok(inside([p[0] + (cen[0] - p[0]) * 0.03, p[1] + (cen[1] - p[1]) * 0.03], poly), `mouth of ${a.id}`);
  // arms that share a corner do not overlap: stop lines clear of the neighbouring kerb
  const n = g.arms.find((a) => a.id === "N");
  assert.ok(w.stopDist >= n.kerbOffset + 4);
});

test("move centre only keeps every far end fixed (0.05 m) and moves lat/lon", () => {
  let s = interchange();
  s = E.setAttachOffset(s, "W", [0, -25]);
  const before = farEnds(s);
  const moved = E.moveCentre(s, 30, 12, "centre");
  assert.notEqual(moved, s);
  const after = farEnds(moved);
  for (const [id, p] of before) {
    const q = after.get(id);
    assert.ok(Math.hypot(p[0] - 30 - q[0], p[1] - 12 - q[1]) < 0.05, `${id}: ${p} -> ${q}`);
  }
  assert.ok(moved.lon > s.lon && moved.lat > s.lat);
  assert.deepEqual(moved.approaches.map((a) => a.attach_offset_m), s.approaches.map((a) => a.attach_offset_m));
  assert.ok(moved.approaches.every((a) => a.length_m >= 40));
  assert.equal(E.validateModel(moved).length, 0);
  // curved road: breakpoints keep their world position
  const c = E.insertShapePoint(cross(), "E", 0, [90, 30]);
  const cb = farEnds(c), cm = E.moveCentre(c, -20, 10, "centre");
  const ca = farEnds(cm);
  assert.ok(Math.hypot(cb.get("E")[0] + 20 - ca.get("E")[0], cb.get("E")[1] - 10 - ca.get("E")[1]) < 0.05);
  const p0 = c.approaches.find((a) => a.id === "E").shape[0];
  assert.deepEqual(cm.approaches.find((a) => a.id === "E").shape[0], [p0[0] + 20, p0[1] - 10]);
});

test("move everything translates lat/lon only", () => {
  const s = interchange();
  const m = E.moveCentre(s, 20, -15, "all");
  assert.equal(JSON.stringify(m.approaches), JSON.stringify(s.approaches));
  assert.ok(m.lon > s.lon && m.lat < s.lat);
});

test("rotate turns every bearing, breakpoint and offset about the centre", () => {
  let s = E.setAttachOffset(interchange(), "W", [0, -25]);
  s = E.insertShapePoint(s, "E", 0, [90, 30]);
  const r = E.rotateAll(s, 10);
  for (const a of s.approaches) {
    const b = r.approaches.find((x) => x.id === a.id);
    assert.ok(Math.abs(((b.bearing_deg - a.bearing_deg - 10 + 540) % 360) - 180) < 1e-3, a.id);
  }
  const w0 = s.approaches.find((a) => a.id === "W").attach_offset_m, w1 = r.approaches.find((a) => a.id === "W").attach_offset_m;
  assert.ok(Math.abs(Math.hypot(...w0) - Math.hypot(...w1)) < 0.05);
  const bearOf = (v) => (Math.atan2(v[0], v[1]) * 180) / Math.PI;
  assert.ok(Math.abs(((bearOf(w1) - bearOf(w0) - 10 + 540) % 360) - 180) < 0.3);
  const back = E.rotateAll(r, -10);
  for (const a of s.approaches) assert.ok(Math.abs(back.approaches.find((x) => x.id === a.id).bearing_deg - a.bearing_deg) < 1e-3);
  assert.equal(E.rotateAll(s, 0), s);
  assert.equal(r.lat, s.lat);
});

test("main road end drag turns its service roads with it", () => {
  const s = interchange();
  const r = E.setArmBearing(s, "N", 5);
  assert.ok(r !== s);
  for (const id of ["NL", "NR"]) assert.equal(r.approaches.find((a) => a.id === id).bearing_deg, 5);
});

test("flyover through traffic never stops; service roads carry the turns; sim stays fast", () => {
  let s = interchange();
  s = E.setAttachOffset(s, "W", [0, -25]);
  s.movements.forEach((m) => { if (m.allowed) m.volume_vph = Math.max(m.volume_vph, 300); });
  const g = buildGeometry(s);
  const sim = createSim(s, g, { seed: 3 });
  const t0 = Date.now();
  let seenGs = 0, slowGs = 0;
  for (let i = 0; i < 6000; i++) {
    sim.step(0.1);
    if (i > 300) for (const v of sim.vehicles) if (v.gradeSeparated) { seenGs++; if (v.v < 2) slowGs++; }
  }
  const ms = Date.now() - t0;
  const st = sim.stats();
  assert.ok(seenGs > 200, "flyover vehicles were simulated");
  assert.ok(slowGs / seenGs < 0.005, `flyover vehicles hardly ever slow down (${slowGs}/${seenGs})`);
  assert.ok(st.exited > 100);
  for (const id of ["NL", "NR", "SL", "SR"]) assert.ok(Object.hasOwn(st.perApproach, id));
  assert.ok(ms < 8000, `perf ${ms} ms`);
});

test("shape edits of a main road are copied to its service roads (unless switched off)", () => {
  const s = interchange();
  const c = E.insertShapePoint(s, "N", 0, [20, 90]);
  assert.notEqual(c, s);
  const main = c.approaches.find((a) => a.id === "N");
  for (const id of ["NL", "NR"]) {
    const sv = c.approaches.find((a) => a.id === id);
    assert.equal(sv.shape.length, main.shape.length);
    assert.ok(Math.abs(sv.bearing_deg - main.bearing_deg) < 3, `${id} bearing`);
    const end = main.shape[main.shape.length - 1], send = sv.shape[sv.shape.length - 1];
    const gap = Math.hypot(end[0] - send[0], end[1] - send[1]);
    assert.ok(Math.abs(gap - E.serviceLateral(main)) < 1.5, `${id} keeps its lateral offset (${gap})`);
  }
  const moved = E.moveShapePoint(c, "N", 0, [30, 80]);
  assert.ok(JSON.stringify(moved.approaches.find((a) => a.id === "NL").shape) !== JSON.stringify(c.approaches.find((a) => a.id === "NL").shape));
  const off = E.insertShapePoint(s, "N", 0, [20, 90], { followServices: false });
  assert.deepEqual(off.approaches.find((a) => a.id === "NL").shape, []);
  const flat = E.straighten(c, "N");
  assert.deepEqual(flat.approaches.find((a) => a.id === "NR").shape, []);
  assert.equal(E.validateModel(c).length, 0);
});
