// v0.10 bus lane: editing helpers (scenario-edit.js), geometry flag, painted lane (draw-roads.js).
import test from "node:test";
import assert from "node:assert/strict";
import * as E from "../imvt/web/js/scenario-edit.js";
import { buildGeometry } from "../imvt/web/js/geom.js";
import { drawMarkings, busLaneSpan, BUS_RED, roadPalette } from "../imvt/web/js/draw-roads.js";

function scenario({ lanes = 3, length = 200, control = "signal", kerbLeft = false } = {}) {
  const approaches = [["N", 0], ["E", 90], ["S", 180], ["W", 270]].map(([id, b]) => ({ id, name: "", bearing_deg: b, lanes, exit_lanes: 2, lane_width_m: 3.5, free_left: false, kerb_lane_left_only: kerbLeft && id === "W", exit_only: false, median_m: 0, length_m: length, speed_kmh: 40, bus_lane: null }));
  const movements = [];
  for (const a of approaches) for (const t of ["left", "through", "right"]) movements.push({ from_approach: a.id, turn: t, volume_vph: 200, allowed: true, grade_separated: false });
  const phases = [["NS", "NS"], ["EW", "EW"]].map(([name, arms]) => ({ name, green_s: 30, movements: [...arms].flatMap((id) => ["left", "through", "right"].map((t) => ({ from_approach: id, turn: t }))) }));
  return { name: "t", approaches, movements, vehicle_mix: { car: 0.8, bus: 0.2 }, control: { type: control, phases: control === "signal" ? phases : [], amber_s: 3, all_red_s: 2 } };
}
const bl = (s, id = "W") => s.approaches.find((a) => a.id === id).bus_lane;

test("switching a bus lane on gives the whole road, a 30 m setback and 70 % compliance; off removes it", () => {
  const s = E.setBusLane(scenario(), "W", true);
  assert.deepEqual(bl(s), { start_m: null, end_m: 30, compliance: 0.7 });
  assert.equal(E.setBusLane(s, "W", true), s, "already on: same object");
  const off = E.setBusLane(s, "W", false);
  assert.equal(bl(off), null);
  assert.equal(E.setBusLane(off, "W", false), off);
});

test("a bus lane needs 2 entry lanes, an entry side, signals and a kerbside lane that is not left-only", () => {
  assert.match(E.busLaneBlock(scenario({ lanes: 1 }), scenario({ lanes: 1 }).approaches[0]), /at least 2 entry lanes/);
  const exit = scenario(); exit.approaches[3].exit_only = true; exit.approaches[3].lanes = 0;
  assert.match(E.busLaneBlock(exit, exit.approaches[3]), /exit only/);
  const rb = scenario({ control: "roundabout" });
  assert.match(E.busLaneBlock(rb, rb.approaches[0]), /signalised/);
  const k = scenario({ kerbLeft: true });
  assert.match(E.busLaneBlock(k, k.approaches[3]), /left turns/);
  assert.equal(E.setBusLane(scenario({ lanes: 1 }), "W", true).approaches[3].bus_lane, null);
  assert.equal(bl(E.setBusLane(k, "W", true)), null);
  // and the other way round: the kerbside lane cannot become left-only while it is a bus lane
  const s = E.setBusLane(scenario(), "W", true);
  assert.equal(E.setKerbLeftOnly(s, "W", true), s);
});

test("part of the road: defaults 290 / 30 clamped to the road length, typed values clamped, at least 10 m long", () => {
  let s = E.setBusLane(scenario({ length: 400 }), "W", true);
  s = E.setBusLaneSpan(s, "W", { part: true });
  assert.deepEqual([bl(s).start_m, bl(s).end_m], [290, 30]);
  const short = E.setBusLaneSpan(E.setBusLane(scenario({ length: 120 }), "W", true), "W", { part: true });
  assert.equal(bl(short).start_m, 120, "290 is clamped to the 120 m road");
  s = E.setBusLaneSpan(s, "W", { start_m: 25 });
  assert.deepEqual([bl(s).start_m, bl(s).end_m], [25, 15], "a start closer than 10 m to the end pulls the end back");
  s = E.setBusLaneSpan(s, "W", { end_m: 500 });
  assert.ok(bl(s).end_m <= 200 && bl(s).start_m >= bl(s).end_m + 10);
  s = E.setBusLaneSpan(s, "W", { whole: true });
  assert.equal(bl(s).start_m, null);
  assert.equal(E.setBusLaneSpan(s, "W", { whole: true }), s);
});

test("dragging a handle: `keep` decides which end stays when they meet", () => {
  let s = E.setBusLaneSpan(E.setBusLane(scenario(), "W", true), "W", { start_m: 150, end_m: 30 });
  const a = E.setBusLaneSpan(s, "W", { start_m: 35, keep: "end" });
  assert.deepEqual([bl(a).start_m, bl(a).end_m], [40, 30]);
  const b = E.setBusLaneSpan(s, "W", { end_m: 149, keep: "start" });
  assert.deepEqual([bl(b).start_m, bl(b).end_m], [150, 140]);
});

test("compliance is clamped to 0..1 and a bus lane is dropped when the road loses its second lane", () => {
  let s = E.setBusLane(scenario(), "W", true);
  s = E.setBusCompliance(s, "W", 1.4);
  assert.equal(bl(s).compliance, 1);
  s = E.setBusCompliance(s, "W", 0.35);
  assert.equal(bl(s).compliance, 0.35);
  const one = E.setLanes(s, "W", "entry", 1);
  assert.equal(bl(one), null);
});

test("geometry carries the bus lane of a valid road and the stretch is measured from the stop line", () => {
  const s = E.setBusLaneSpan(E.setBusLane(scenario(), "W", true), "W", { start_m: 120, end_m: 30 });
  const g = buildGeometry(s);
  const w = g.arms.find((a) => a.id === "W"), n = g.arms.find((a) => a.id === "N");
  assert.deepEqual(w.busLane, { start: 120, end: 30, compliance: 0.7 });
  assert.equal(n.busLane, null);
  const sp = busLaneSpan(w);
  assert.ok(Math.abs(sp.far - 120) < 1e-6 && Math.abs(sp.near - 30) < 1e-6);
  assert.ok(Math.abs(sp.total - w.length) < 1 && sp.s0 < sp.s1);
  // not at a roundabout, not on a 1-lane road
  assert.equal(buildGeometry({ ...s, control: { ...s.control, type: "roundabout" } }).arms.find((a) => a.id === "W").busLane, null);
  const w1 = { ...s, approaches: s.approaches.map((a) => (a.id === "W" ? { ...a, lanes: 1 } : a)) };
  assert.equal(buildGeometry(w1).arms.find((a) => a.id === "W").busLane, null);
});

function fakeCtx() {
  const log = [];
  const props = {};
  const ctx = new Proxy({}, {
    get(t, k) { if (k in props) return props[k]; if (k === "measureText") return () => ({ width: 10 }); return (...a) => { log.push([String(k), ...a]); }; },
    set(t, k, v) { props[k] = v; log.push([`set:${String(k)}`, v]); return true; },
  });
  return { ctx, log };
}

test("the lane is painted red with BUS ONLY text and a white inner line; roads without one are not", () => {
  const s = E.setBusLane(scenario(), "W", true);
  const { ctx, log } = fakeCtx();
  drawMarkings(ctx, buildGeometry(s), roadPalette("dark"));
  const red = log.filter((e) => e[0] === "set:fillStyle" && e[1] === BUS_RED).length;
  assert.equal(red, 1, "one red lane");
  assert.ok(log.some((e) => e[0] === "fillText" && e[1] === "BUS ONLY"), "BUS ONLY painted on it");
  assert.ok(log.some((e) => e[0] === "set:strokeStyle" && e[1] === "#ffffff"), "white edge line");
  const plain = fakeCtx();
  drawMarkings(plain.ctx, buildGeometry(scenario()), roadPalette("dark"));
  assert.equal(plain.log.filter((e) => e[0] === "set:fillStyle" && e[1] === BUS_RED).length, 0);
  assert.ok(!plain.log.some((e) => e[0] === "fillText" && e[1] === "BUS ONLY"));
});
