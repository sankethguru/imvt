// v0.11 lane changes: the lane-width profile, the drawing helpers, the scenario edits and the link tapers.
import test from "node:test";
import assert from "node:assert/strict";
import { buildGeometry, destination } from "../imvt/web/js/geom.js";
import * as E from "../imvt/web/js/scenario-edit.js";
import * as LC from "../imvt/web/js/lane-changes.js";

function junction(wExtra = {}) {
  const approaches = [["N", 0], ["E", 90], ["S", 180], ["W", 270]].map(([id, b]) => ({ id, name: "", bearing_deg: b, lanes: 2, exit_lanes: 2, lane_width_m: 3.5, free_left: false, exit_only: false, median_m: 0, length_m: 200, ...(id === "W" ? wExtra : {}) }));
  const probe = { approaches }, movements = [], phases = [];
  for (const a of approaches) {
    const refs = [];
    for (const turn of ["left", "through", "right"]) if (destination(probe, a.id, turn)) { movements.push({ from_approach: a.id, turn, volume_vph: 300, allowed: true, grade_separated: false }); refs.push({ from_approach: a.id, turn }); }
    phases.push({ name: a.id, green_s: 30, movements: refs });
  }
  return { name: "t", approaches, movements, control: { type: "signal", phases, amber_s: 3, all_red_s: 2 }, vehicle_mix: { car: 1 } };
}
const W = (g) => g.arms.find((a) => a.id === "W");

test("auto taper: 1.25 x speed, clamped to 20..120 (40 km/h -> 50 m)", () => {
  assert.equal(LC.autoTaperM(40), 50);
  assert.equal(LC.autoTaperM(10), 20);
  assert.equal(LC.autoTaperM(120), 120);
  assert.equal(LC.autoTaperM(60), 75);
});

test("profile: counts at the junction, smooth taper, far count; clamped so it never reaches the junction", () => {
  const p = LC.makeProfile(1, [{ s_m: 100, lanes: 3, taper_m: 40 }], 40, null, 300);
  assert.equal(p.countAt(0), 1);
  assert.equal(p.countAt(60), 1);
  assert.ok(Math.abs(p.countAt(80) - 2) < 1e-9);
  assert.equal(p.countAt(100), 3);
  assert.equal(p.countAt(250), 3);
  const q = LC.makeProfile(3, [{ s_m: 30, lanes: 1, taper_m: 80 }], 40, null, 300);
  assert.ok(q.steps[0].taper <= 28 + 1e-9, "taper clamped to s - 2 m");
  const mono = []; for (let s = 0; s <= 40; s += 1) mono.push(q.countAt(s));
  for (let i = 1; i < mono.length; i++) assert.ok(mono[i] <= mono[i - 1] + 1e-9, "monotone");
});

test("entry plan: lanes that only exist beyond a change or that end, and exit merges", () => {
  let p = LC.makeProfile(1, [{ s_m: 100, lanes: 2, taper_m: null }], 40, null, 200);
  let plan = LC.entryPlan(p, 200);
  assert.deepEqual(plan.extras, [1]);
  assert.ok(plan.runs.length === 1 && plan.runs[0].near && !plan.runs[0].far && plan.runs[0].b > 70 && plan.runs[0].b < 100);
  p = LC.makeProfile(2, [{ s_m: 80, lanes: 1, taper_m: null }], 40, null, 200);
  plan = LC.entryPlan(p, 200);
  assert.deepEqual(plan.extras, []);
  assert.ok(plan.runs[0].far && !plan.runs[0].near && plan.runs[0].id === 0);
  const mg = LC.exitMerges(LC.makeProfile(3, [{ s_m: 90, lanes: 1, taper_m: null }], 40, null, 200), 200);
  assert.equal(mg[0].to, 1); assert.equal(mg[1].to, 2);
});

test("geometry: roads without changes are untouched; with changes the kerb line follows the taper", () => {
  const plain = buildGeometry(junction());
  assert.ok(!W(plain).profile || !W(plain).profile.any);
  const g = buildGeometry(junction({ lane_changes: [{ s_m: 100, direction: "in", lanes: 1, taper_m: null }] }));
  const a = W(g);
  assert.ok(a.profile && a.profile.any);
  const near = LC.kerbLine(a, 1, a.stopDist, a.stopDist + 40, 0, 4), far = LC.kerbLine(a, 1, a.stopDist + 110, a.stopDist + 150, 0, 4);
  assert.ok(LC.plusAt(a, 10) > LC.plusAt(a, 140), "narrower beyond the change");
  assert.ok(Math.abs(LC.plusAt(a, 10) - LC.plusAt(a, 140) - 3.5) < 1e-6, "one lane (3.5 m) narrower");
  assert.ok(near.length > 5 && far.length > 5);
  // the kerb never jumps: consecutive samples stay about a metre apart
  const all = LC.kerbLine(a, 1, a.stopDist, a.stopDist + 150, 0, 1);
  for (let i = 1; i < all.length; i++) assert.ok(Math.hypot(all[i][0] - all[i - 1][0], all[i][1] - all[i - 1][1]) < 1.6);
});

test("separator runs: a lane that ends has its dashed line end where the kerb sweeps over it", () => {
  const g = buildGeometry(junction({ lanes: 1, lane_changes: [{ s_m: 100, direction: "in", lanes: 2, taper_m: null }] }));
  const runs = LC.separatorRuns(W(g), "entry", 0, 400);
  assert.ok(runs.length >= 1);
  assert.ok(runs.every((r) => r.j === 1));
});

test("the bus lane is clipped to where two lanes exist", () => {
  const g = buildGeometry(junction({ lanes: 3, bus_lane: { start_m: null, end_m: 30, compliance: 0.7 }, lane_changes: [{ s_m: 120, direction: "in", lanes: 1, taper_m: 40 }] }));
  const bl = W(g).busLane;
  assert.ok(bl && bl.clipped != null && bl.start < 120);
});

test("scenario edits: add (default halfway, one lane fewer, auto taper), update, remove, and the guards", () => {
  const s0 = junction();
  const s1 = E.addLaneChange(s0, "W", "in");
  const c = s1.approaches.find((a) => a.id === "W").lane_changes[0];
  assert.equal(c.direction, "in"); assert.equal(c.lanes, 1); assert.equal(c.taper_m, null);
  assert.ok(c.s_m > 60 && c.s_m < 140);
  assert.equal(s0.approaches.find((a) => a.id === "W").lane_changes, undefined, "input untouched");
  const s2 = E.updateLaneChange(s1, "W", 0, { s_m: 55, taper_m: 30 });
  assert.deepEqual(s2.approaches.find((a) => a.id === "W").lane_changes[0], { s_m: 55, direction: "in", lanes: 1, taper_m: 30 });
  const s3 = E.removeLaneChange(s2, "W", 0);
  assert.deepEqual(s3.approaches.find((a) => a.id === "W").lane_changes, []);
  const noLanes = junction({ lanes: 0, exit_only: true });
  assert.ok(E.laneChangeBlock(noLanes.approaches.find((a) => a.id === "W"), "in"));
  assert.equal(E.addLaneChange(noLanes, "W", "in"), noLanes);
  // shortening the road drops a change that is now beyond its end
  const s4 = E.setLengthExact ? E.setLengthExact(E.updateLaneChange(s1, "W", 0, { s_m: 190 }), "W", 100) : null;
  if (s4) assert.ok(s4.approaches.find((a) => a.id === "W").lane_changes.every((x) => x.s_m < 100));
});

test("link tapers: where the two ends of a link have different lane counts the arms get half a taper each", () => {
  const a = junction(), b = junction({ lanes: 1, exit_lanes: 1 });
  const net = { junctions: [{ id: "J1", scenario: a }, { id: "J2", scenario: b }], links: [{ id: "L1", a: { junction: "J1", arm: "W" }, b: { junction: "J2", arm: "W" } }] };
  const t1 = LC.linkTapersFor(net, "J1");
  assert.ok(t1 && t1.W && t1.W.in && t1.W.out, "both directions differ");
  assert.equal(LC.linkTapersFor(net, "J3"), null);
  const g = buildGeometry(a, { links: t1 });
  assert.ok(W(g).profile.any);
});
