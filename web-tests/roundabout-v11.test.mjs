// v0.11 roundabout editing: roads keep their shape at the ring, resize, fit to map, rotary flyover bypass.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildGeometry, armPoint, pathLength } from "../imvt/web/js/geom.js";
import { createSim } from "../imvt/web/js/sim.js";
import * as RB from "../imvt/web/js/roundabout.js";
import { cloneScenario } from "../imvt/web/js/logic.js";

const MIX = { two_wheeler: 0.55, car: 0.25, auto: 0.10, bus: 0.04, truck: 0.03, bicycle: 0.03 };
const PCU = { two_wheeler: 0.5, auto: 1.2, car: 1.0, bus: 2.2, truck: 2.2, bicycle: 0.4 };
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** A roundabout with four roads, two of them curved (bend points in local metres from the centre). */
function ring({ d = 40, lanes = 2, vol = 300, grade = {} } = {}) {
  const arms = [["N", 0, [[0, 60], [20, 110], [60, 150]]], ["E", 90, []], ["S", 180, [[0, -70], [-15, -120]]], ["W", 270, []]];
  const approaches = arms.map(([id, b, shape]) => ({
    id, name: "", bearing_deg: b, lanes: 2, exit_lanes: 2, lane_width_m: 3.5, length_m: shape.length ? 150 : 120, shape,
    attach_offset_m: [0, 0], grade_sep: grade[id] || "none", flyover: !!grade[id] && grade[id] !== "none",
  }));
  const share = { left: 0.15, through: 0.7, right: 0.15 };
  const movements = [];
  for (const a of approaches) for (const t of ["left", "through", "right"]) movements.push({ from_approach: a.id, turn: t, volume_vph: vol * share[t], allowed: true, grade_separated: false });
  return {
    name: "Baseline", lat: 10, lon: 20, approaches, movements,
    control: { type: "roundabout", phases: [], amber_s: 3, all_red_s: 2, auto_timing: false, inscribed_diameter_m: d, circulating_lanes: lanes },
    vehicle_mix: { ...MIX }, pcu_factors: { ...PCU }, analysis_period_h: 0.25,
  };
}

test("roundabout roads keep their bend points and length (no longer straight)", () => {
  const sc = ring();
  const g = buildGeometry(sc);
  const n = g.arms.find((a) => a.id === "N"), e = g.arms.find((a) => a.id === "E");
  assert.equal(n.curved, true);
  assert.equal(e.curved, false);
  assert.ok(n.length > 120, `curved length follows the shape (${n.length})`);
  // the far end of the entry lane is near the last bend point, not 150 m straight up
  const far = n.entry[0].centre[0];
  assert.ok(dist(far, [60, 150]) < 8, `far end ${far}`);
  // the movement path from N starts on the curved road
  const m = g.movements.find((q) => q.key === "N:through");
  assert.ok(Math.abs(m.path[0][0] - 0) > 5, "path starts off the straight line");
});

test("roads meet the ring radially at the angle of their first segment", () => {
  const sc = ring();
  const g = buildGeometry(sc);
  for (const a of g.arms) {
    const p = armPoint(a, a.stopDist, 0);
    const ang = Math.atan2(p[0], p[1]) * 180 / Math.PI;
    const want = ((a.bearing + 180) % 360) - 180;
    assert.ok(Math.abs(((ang - want + 540) % 360) - 180) < 0.5, `${a.id}: ${ang} vs ${want}`);
    assert.ok(Math.hypot(...p) > g.roundabout.rOuter, "stop line outside the ring");
  }
});

test("a first bend point inside the ring starts the road at the ring edge", () => {
  const sc = ring({ d: 120 });   // rOuter 60: N's first bend (0,60) sits on the ring
  const g = buildGeometry(sc);
  const n = g.arms.find((a) => a.id === "N");
  assert.ok(n.stopDist >= 65);
  assert.ok(Math.hypot(...n.entry[0].centre.at(-1)) >= 60);
  assert.ok(n.length > 0);
});

test("changing the diameter re-attaches the roads (same bearings, stop lines move with the ring)", () => {
  const a = buildGeometry(ring({ d: 40 })), b = buildGeometry(ring({ d: 60 }));
  assert.equal(b.roundabout.rOuter, 30);
  for (const id of ["N", "E", "S", "W"]) {
    const x = a.arms.find((q) => q.id === id), y = b.arms.find((q) => q.id === id);
    assert.equal(y.stopDist - x.stopDist, 10);
    assert.equal(y.bearing, x.bearing);
  }
});

test("setRoundaboutDiameter: snap 1 m, 10-200 m, far ends stay put", () => {
  const sc = ring();
  const s2 = RB.setRoundaboutDiameter(sc, 52.4);
  assert.equal(s2.control.inscribed_diameter_m, 52);
  assert.equal(RB.setRoundaboutDiameter(sc, 3).control.inscribed_diameter_m, 10);
  assert.equal(RB.setRoundaboutDiameter(sc, 999).control.inscribed_diameter_m, 200);
  assert.equal(RB.setRoundaboutDiameter(sc, 40), sc, "no change returns the same object");
  assert.equal(sc.control.inscribed_diameter_m, 40, "input not mutated");
  // straight road E: its far end (stopDist + length) is unchanged
  const far = (s, id) => { const g = buildGeometry(s); const a = g.arms.find((q) => q.id === id); return a.stopDist + a.length; };
  assert.ok(Math.abs(far(s2, "E") - far(sc, "E")) < 0.01);
  assert.ok(Math.abs(far(s2, "N") - far(sc, "N")) < 1);
  // other junction types are left alone
  const sig = cloneScenario(sc); sig.control.type = "signal";
  assert.equal(RB.setRoundaboutDiameter(sig, 60), sig);
});

test("setCirculatingLanes clamps to 1-4", () => {
  const sc = ring({ lanes: 2 });
  assert.equal(RB.setCirculatingLanes(sc, 3).control.circulating_lanes, 3);
  assert.equal(RB.setCirculatingLanes(sc, 9).control.circulating_lanes, 4);
  assert.equal(RB.setCirculatingLanes(sc, 0).control.circulating_lanes, 1);
  assert.equal(RB.setCirculatingLanes(sc, 2), sc);
});

test("applyRoundaboutFit moves the centre, keeps the road ends where they are and sets the diameter", () => {
  const sc = ring();
  const fit = { found: true, lat: sc.lat + 8 / 111320, lon: sc.lon + 5 / (111320 * Math.cos(sc.lat * Math.PI / 180)), diameter_m: 34 };
  const next = RB.applyRoundaboutFit(sc, fit);
  assert.equal(next.control.inscribed_diameter_m, 34);
  assert.ok(Math.abs(next.lat - fit.lat) < 1e-6 && Math.abs(next.lon - fit.lon) < 1e-6);
  // a curved road's last bend point is in the same place on the ground: shifted by the centre move (-5 east, -8 north)
  const nN = next.approaches.find((a) => a.id === "N").shape, oN = sc.approaches.find((a) => a.id === "N").shape;
  assert.ok(Math.abs(nN.at(-1)[0] - (oN.at(-1)[0] - 5)) < 0.1 && Math.abs(nN.at(-1)[1] - (oN.at(-1)[1] - 8)) < 0.1, JSON.stringify(nN.at(-1)));
  assert.equal(RB.applyRoundaboutFit(sc, { found: false }), sc);
  const sig = cloneScenario(sc); sig.control.type = "signal";
  assert.equal(RB.applyRoundaboutFit(sig, fit), sig);
});

test("rotary flyover: the grade-separated through movement bypasses the ring and has no conflicts", () => {
  const sc = ring({ grade: { W: "flyover" } });
  const g = buildGeometry(sc);
  const m = g.movements.find((q) => q.key === "W:through");
  assert.equal(m.gradeSeparated, true);
  assert.equal(m.gradeSep, "flyover");
  // straight over the middle (W -> E): the path passes through the ring's centre area, not round it
  const mid = m.path.reduce((best, q) => (Math.hypot(...q) < Math.hypot(...best) ? q : best));
  assert.ok(Math.hypot(...mid) < 6, `closest approach to the centre ${Math.hypot(...mid)}`);
  assert.ok(g.conflicts.every((c) => c.a !== "W:through" && c.b !== "W:through"));
  // the other movements of W still use the ring
  const left = g.movements.find((q) => q.key === "W:left");
  assert.equal(left.gradeSeparated, false);
  assert.ok(pathLength(left.path) > pathLength(m.path) * 0.5);
  assert.ok(g.conflicts.some((c) => c.a === "W:left" || c.b === "W:left"));
});

test("sim: flyover through traffic at a roundabout never yields to the ring", () => {
  const sc = ring({ grade: { W: "flyover" }, vol: 500 });
  const g = buildGeometry(sc);
  const sim = createSim(sc, g, { seed: 3 });
  let seen = 0, slow = 0;
  for (let i = 0; i < 1200; i++) {
    sim.step(0.1);
    for (const v of sim.vehicles) if (v.movement === "W:through") { seen++; assert.equal(v.gradeSeparated, true); if (v.v < 1) slow++; }
  }
  assert.ok(seen > 50, `saw ${seen} samples of the flyover movement`);
  assert.ok(slow / seen < 0.05, `flyover traffic should not queue at the ring (${slow}/${seen})`);
});

test("the user's rotary example: option B roundabout roads are curved and every movement has a path", () => {
  const sc = JSON.parse(readFileSync(new URL("./roundabout-v11.json", import.meta.url), "utf8"));
  const g = buildGeometry(sc);
  assert.ok(g.roundabout);
  assert.deepEqual(g.arms.filter((a) => a.curved).map((a) => a.id).sort(), ["E", "N", "W"]);
  for (const m of g.movements) assert.ok(m.path.length > 3);
});
