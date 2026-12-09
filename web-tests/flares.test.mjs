// v0.12 flares (stored as v0.11 lane changes), the automatic roundabout flare, and corner radius in the geometry, the sim and the roundabout paths.
import test from "node:test";
import assert from "node:assert/strict";
import { buildGeometry, cornerRadius, ROUNDABOUT_AUTO_R } from "../imvt/web/js/geom.js";
import { createSim } from "../imvt/web/js/sim.js";
import * as F from "../imvt/web/js/flares.js";
import * as E from "../imvt/web/js/scenario-edit.js";
import { mouthSpans, splitterIsland } from "../imvt/web/js/draw-roads.js";

const MIX = { two_wheeler: 0.55, car: 0.25, auto: 0.10, bus: 0.04, truck: 0.03, bicycle: 0.03 };
const PCU = { two_wheeler: 0.5, auto: 1.2, car: 1.0, bus: 2.2, truck: 2.2, bicycle: 0.4 };
const mv = (ids) => ids.flatMap((id) => ["left", "through", "right"].map((t) => ({ from_approach: id, turn: t })));

/** 4-road junction; `radii` = { N: metres, ... } sets corner_radius_m, `type` = signal | roundabout. */
function junction({ type = "signal", radii = {}, lanes = 2, d = 60, vol = 500 } = {}) {
  const approaches = [["N", 0], ["E", 90], ["S", 180], ["W", 270]].map(([id, b]) => ({
    id, name: "", bearing_deg: b, lanes, exit_lanes: lanes, lane_width_m: 3.5, length_m: 150, shape: [], attach_offset_m: [0, 0], lane_changes: [],
    ...(radii[id] != null ? { corner_radius_m: radii[id] } : {}),
  }));
  const share = { left: 0.2, through: 0.6, right: 0.2 };
  const movements = [];
  for (const a of approaches) for (const t of ["left", "through", "right"]) movements.push({ from_approach: a.id, turn: t, volume_vph: vol * share[t], allowed: true, grade_separated: false });
  return {
    name: "t", lat: 10, lon: 20, approaches, movements, lane_discipline: 1,
    control: type === "roundabout"
      ? { type, phases: [], amber_s: 3, all_red_s: 2, auto_timing: false, inscribed_diameter_m: d, circulating_lanes: 2 }
      : { type: "signal", phases: [{ name: "NS", green_s: 30, movements: mv(["N", "S"]) }, { name: "EW", green_s: 30, movements: mv(["E", "W"]) }], amber_s: 3, all_red_s: 2, auto_timing: false },
    vehicle_mix: { ...MIX }, pcu_factors: { ...PCU }, analysis_period_h: 0.25,
  };
}
const armOf = (s, id) => s.approaches.find((a) => a.id === id);
const same = (radii) => ({ N: radii, E: radii, S: radii, W: radii });

/* ---------- flare <-> lane change round trip ---------- */
test("entry flare: +N lanes at the junction and an incoming change back to the base count", () => {
  const s0 = junction();
  const s1 = F.setFlare(s0, "N", "entry", { extra: 1 });
  const n = armOf(s1, "N");
  assert.equal(n.lanes, 3);
  assert.deepEqual(n.lane_changes.map((c) => [c.direction, c.s_m, c.lanes]), [["in", 30, 2]]);
  assert.equal(n.exit_lanes, 2, "exit side untouched");
  assert.deepEqual(F.flareOf(n, "entry"), { extra: 1, length: 30, base: 2, index: 0 });
  assert.equal(F.flareOf(n, "exit"), null);
  assert.equal(armOf(s0, "N").lanes, 2, "input not mutated");
  assert.equal(F.setFlare(s1, "N", "entry", { extra: 1, length: 30 }), s1, "no change returns the same scenario");
});

test("exit flare uses exit_lanes and an outgoing change", () => {
  const s1 = F.setFlare(junction(), "E", "exit", { extra: 2, length: 45 });
  const e = armOf(s1, "E");
  assert.equal(e.exit_lanes, 4); assert.equal(e.lanes, 2);
  assert.deepEqual(e.lane_changes.map((c) => [c.direction, c.s_m, c.lanes]), [["out", 45, 2]]);
  assert.deepEqual(F.flareOf(e, "exit"), { extra: 2, length: 45, base: 2, index: 0 });
});

test("editing a flare: more / fewer lanes, a new length, and 0 removes it again (the lanes beyond stay)", () => {
  let s = F.setFlare(junction(), "S", "entry", { extra: 1, length: 30 });
  s = F.setFlare(s, "S", "entry", { extra: 2 });
  assert.equal(armOf(s, "S").lanes, 4);
  assert.equal(armOf(s, "S").lane_changes.length, 1);
  assert.equal(armOf(s, "S").lane_changes[0].lanes, 2, "the count beyond the flare stays the base");
  s = F.setFlare(s, "S", "entry", { length: 80 });
  assert.deepEqual(F.flareOf(armOf(s, "S"), "entry"), { extra: 2, length: 80, base: 2, index: 0 });
  s = F.setFlare(s, "S", "entry", { extra: 0 });
  assert.equal(armOf(s, "S").lanes, 2);
  assert.deepEqual(armOf(s, "S").lane_changes, []);
  assert.equal(F.setFlare(s, "S", "entry", { extra: 0 }), s);
});

test("the flare is the nearest change within 150 m whose lane count is below the count at the junction", () => {
  let s = junction();
  s = E.updateLaneChange(E.addLaneChange(s, "W", "in"), "W", 0, { s_m: 60, lanes: 1 });   // a plain narrowing 2 -> 1 at 60 m
  assert.deepEqual(F.flareOf(armOf(s, "W"), "entry"), { extra: 1, length: 60, base: 1, index: 0 });
  const longRoad = { ...s, approaches: s.approaches.map((a) => (a.id === "W" ? { ...a, length_m: 300 } : a)) };
  const far = E.updateLaneChange(longRoad, "W", 0, { s_m: 200 });
  assert.equal(F.flareOf(armOf(far, "W"), "entry"), null, "beyond 150 m it is not a flare");
  const wider = E.updateLaneChange(s, "W", 0, { lanes: 3 });
  assert.equal(F.flareOf(armOf(wider, "W"), "entry"), null, "a widening is not a flare");
});

test("limits: at most +3 lanes, never over 8 lanes, length 10-150 m, no flare without lanes on that side", () => {
  let s = F.setFlare(junction(), "N", "entry", { extra: 9 });
  assert.equal(armOf(s, "N").lanes, 5);
  const wide = F.setFlare(junction({ lanes: 7 }), "N", "entry", { extra: 3 });
  assert.equal(armOf(wide, "N").lanes, 8);
  assert.equal(F.flareMaxExtra(armOf(junction({ lanes: 7 }), "N"), "entry"), 1);
  s = F.setFlare(junction(), "N", "entry", { extra: 1, length: 500 });
  assert.equal(F.flareOf(armOf(s, "N"), "entry").length, 149, "150 m, and one metre short of the road length");
  s = F.setFlare(junction(), "N", "entry", { extra: 1, length: 2 });
  assert.equal(F.flareOf(armOf(s, "N"), "entry").length, 10);
  const oneWay = E.setLanes(junction(), "N", "entry", 0);
  assert.equal(F.setFlare(oneWay, "N", "entry", { extra: 1 }), oneWay, "exit-only road has no entry flare");
  assert.ok(F.flareBlock(armOf(oneWay, "N"), "entry"));
});

test("a flare cannot sit on another change of the same direction", () => {
  let s = E.updateLaneChange(E.addLaneChange(junction(), "N", "in"), "N", 0, { s_m: 200, lanes: 1 });
  s = E.updateLaneChange(s, "N", 0, { s_m: 40, lanes: 3 });   // a widening at 40 m (not a flare)
  assert.equal(F.setFlare(s, "N", "entry", { extra: 1, length: 40 }), s);
});

test("flare geometry: the road is wider at the junction and back to the base lanes beyond the length", () => {
  const g = buildGeometry(F.setFlare(junction(), "N", "entry", { extra: 1, length: 40 }));
  const n = g.arms.find((a) => a.id === "N");
  assert.equal(n.nEntry, 3);
  assert.equal(n.profile.in.countAt(0), 3);
  assert.equal(n.profile.in.countAt(41), 2);
  assert.ok(n.profile.in.countAt(20) > 2 && n.profile.in.countAt(20) < 3);
});

/* ---------- roundabout auto flare ---------- */
test("addRoundaboutFlares: +1 lane over 30 m on every road with entry lanes and no near change", () => {
  const s0 = junction({ type: "roundabout" });
  const { scenario, added } = F.addRoundaboutFlares(s0);
  assert.equal(added, 4);
  for (const a of scenario.approaches) {
    assert.equal(a.lanes, 3);
    assert.deepEqual(a.lane_changes.map((c) => [c.direction, c.s_m, c.lanes]), [["in", 30, 2]]);
  }
  assert.ok(s0.approaches.every((a) => a.lanes === 2 && a.lane_changes.length === 0), "undo = the previous scenario object is untouched");
});

test("addRoundaboutFlares: skips roads that already have a near change, exit-only roads and roads at the 8-lane cap", () => {
  let s = junction({ type: "roundabout" });
  s = E.updateLaneChange(E.addLaneChange(s, "N", "in"), "N", 0, { s_m: 90, lanes: 1 });   // already narrows at 90 m
  s = E.setLanes(s, "E", "entry", 0);
  s = E.setLanes(s, "S", "entry", 8);
  const { scenario, added } = F.addRoundaboutFlares(s);
  assert.equal(added, 1, "only W");
  assert.equal(armOf(scenario, "W").lanes, 3);
  assert.equal(armOf(scenario, "N").lanes, 2); assert.equal(armOf(scenario, "S").lanes, 8); assert.equal(armOf(scenario, "E").lane_changes.length, 0);
  assert.equal(F.addRoundaboutFlares(scenario).added, 0, "nothing more to add");
  assert.equal(F.addRoundaboutFlares(scenario).scenario, scenario);
});

test("switching control in the data layer does not add flares (only the editor action does; an import never does)", () => {
  const s = E.setControl(junction(), "roundabout");
  assert.ok(s.approaches.every((a) => a.lanes === 2 && !a.lane_changes.length));
});

/* ---------- corner radius setter ---------- */
test("setCornerRadius and the presets", () => {
  const s0 = junction();
  assert.equal(F.cornerPresetOf(armOf(s0, "N")), "auto");
  const sh = F.setCornerRadius(s0, "N", 6), no = F.setCornerRadius(s0, "N", 12), sm = F.setCornerRadius(s0, "N", 25), cu = F.setCornerRadius(s0, "N", 17.26);
  assert.deepEqual([sh, no, sm, cu].map((s) => F.cornerPresetOf(armOf(s, "N"))), ["sharp", "normal", "smooth", "custom"]);
  assert.equal(armOf(cu, "N").corner_radius_m, 17.3);
  assert.equal(armOf(F.setCornerRadius(s0, "N", 1), "N").corner_radius_m, 3);
  assert.equal(armOf(F.setCornerRadius(s0, "N", 99), "N").corner_radius_m, 50);
  assert.equal(F.cornerPresetOf(armOf(F.setCornerRadius(sh, "N", null), "N")), "auto");
  assert.ok(!("corner_radius_m" in armOf(F.setCornerRadius(sh, "N", null), "N")));
  assert.equal(F.setCornerRadius(s0, "N", null), s0);
  assert.equal(F.setCornerRadius(s0, "N", "x"), s0);
});

/* ---------- corner radius: junction corners ---------- */
const cornerOf = (g, from, to) => g.junction.corners.find((c) => c.from === from && c.to === to);
const tang = (c) => Math.hypot(c.T1[0] - c.Q[0], c.T1[1] - c.Q[1]);
const polyArea = (p) => Math.abs(p.reduce((t, q, i) => t + (q[0] * p[(i + 1) % p.length][1] - p[(i + 1) % p.length][0] * q[1]), 0)) / 2;

test("corner radius: the kerb curve grows with the radius (tangent length and corner area)", () => {
  const t = (R) => { const g = buildGeometry(junction({ radii: same(R) })); return [tang(g.junction.corners[0]), polyArea(g.junction.polygon)]; };
  const [t6, a6] = t(6), [t12, a12] = t(12), [t25, a25] = t(25);
  assert.ok(t6 < t12 && t12 < t25, `${t6} ${t12} ${t25}`);
  assert.ok(a6 < a12 && a12 < a25, "more pavement in the junction box as the corners round off");
  assert.ok(Math.abs(t12 - 12) < 0.01 && Math.abs(t25 - 25) < 0.01, "at 90 degrees the tangent length equals the radius");
});

test("corner radius: automatic is the old 10 m, so an unset junction is unchanged", () => {
  const g0 = buildGeometry(junction()), g10 = buildGeometry(junction({ radii: same(10) }));
  assert.deepEqual(g0.junction.polygon, g10.junction.polygon);
  assert.equal(g0.movements.every((m) => m.turnR == null), true, "automatic corners keep the old turning paths");
  assert.equal(g10.movements.some((m) => m.turnR != null), true, "an explicit radius gives left turns a kerb-consistent arc");
});

test("corner radius: a kerb corner uses the average of its two roads (auto counts as 10 m)", () => {
  const g = buildGeometry(junction({ radii: { N: 6, E: 25 } }));
  const gAvg = buildGeometry(junction({ radii: { N: 15.5, E: 15.5 } }));
  const c = cornerOf(g, "N", "E"), c2 = cornerOf(gAvg, "N", "E");
  assert.ok(c && c2);
  assert.ok(Math.abs(tang(c) - tang(c2)) < 1e-6, "6 and 25 give the same curve as 15.5 and 15.5");
  assert.equal(cornerRadius({ cornerR: 6 }, { cornerR: null }), 8);
  assert.equal(cornerRadius({ cornerR: null }, { cornerR: null }), 10);
  const mixed = buildGeometry(junction({ radii: { N: 6 } }));
  assert.ok(tang(cornerOf(mixed, "N", "E")) < tang(cornerOf(mixed, "E", "S")) + 1e-9, "N-E corner (average 8) is tighter than E-S (10)");
});

test("corner radius: bigger radius sets the stop line back; the left-turn arc radius and the movement's cornerR grow with it", () => {
  const info = (R) => { const g = buildGeometry(junction({ radii: same(R) })); const m = g.movements.find((q) => q.key === "N:left"); return { stop: g.arms[0].stopDist, turnR: m.turnR, cornerR: m.cornerR }; };
  const a = info(6), b = info(12), c = info(25);
  assert.ok(a.stop <= b.stop && b.stop < c.stop);
  assert.ok(a.turnR < b.turnR && b.turnR < c.turnR, `${a.turnR} ${b.turnR} ${c.turnR}`);
  assert.deepEqual([a.cornerR, b.cornerR, c.cornerR], [6, 12, 25]);
});

test("left-turn path with a radius is a smooth arc between the stop lines", () => {
  const g = buildGeometry(junction({ radii: same(25) }));
  const m = g.movements.find((q) => q.key === "W:left");
  const p = m.path;
  for (let i = 1; i < p.length; i++) assert.ok(Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]) < 1.3, "no jumps");
  assert.ok(m.stopS > 0 && m.exitS > m.stopS);
});

/* ---------- corner radius: sim turning speed ---------- */
function meanLeftSpeed(R) {
  const sc = junction({ radii: R == null ? {} : same(R), vol: 250 });
  const g = buildGeometry(sc), sim = createSim(sc, g, { seed: 3 });
  let sum = 0, n = 0;
  for (let i = 0; i < 3000; i++) {
    sim.step(0.1);
    if (i % 2) continue;
    for (const v of sim.vehicles) if (v.m && v.m.turn === "left" && v.region === 1 && v.s > v.m.stopS + 2 && v.v > 0.3) { sum += v.v; n++; }
  }
  return n ? sum / n : 0;
}
test("sim: left-turn speed in the box follows the radius (v = sqrt(2.5 R), capped by the limit)", () => {
  const s6 = meanLeftSpeed(6), s12 = meanLeftSpeed(12), s25 = meanLeftSpeed(25);
  assert.ok(s6 > 0 && s6 < s12 && s12 < s25, `${s6} ${s12} ${s25}`);
  assert.ok(s25 <= 40 / 3.6, "never above the speed limit");
});

/* ---------- roundabout corners ---------- */
test("roundabout: each road gets two kerb curves tangent to the ring; the radius is cut to fit the stop line", () => {
  const g = buildGeometry(junction({ type: "roundabout", d: 60 }));
  const rO = g.roundabout.rOuter;
  for (const a of g.arms) {
    assert.ok(a.fillets.plus && a.fillets.minus);
    for (const f of [a.fillets.plus, a.fillets.minus]) {
      assert.ok(Math.abs(Math.hypot(...f.T2) - rO) < 1e-6, "ends on the ring");
      assert.ok(f.Sc <= a.stopDist - 0.4, "starts no later than the stop line");
      assert.ok(Math.abs(Math.hypot(f.C[0] - f.T2[0], f.C[1] - f.T2[1]) - f.R) < 1e-6);
      assert.ok(Math.abs(Math.hypot(...f.C) - (rO + f.R)) < 1e-6, "touches the ring from outside");
    }
  }
  assert.ok(g.arms.every((a) => Math.abs(a.stopDist - (rO + 5)) < 1e-9), "automatic radius keeps the stop line 5 m beyond the ring");
  assert.ok(g.arms.every((a) => a.fillets.plus.R <= ROUNDABOUT_AUTO_R + 1e-9 && a.fillets.plus.R > 4));
});

test("roundabout: a larger corner radius gives larger curves, a longer stop-line setback (up to 14 m) and larger path radii", () => {
  const info = (R) => { const g = buildGeometry(junction({ type: "roundabout", d: 60, radii: same(R) })); const a = g.arms[0]; const m = g.movements.find((q) => q.key === "N:through"); return { R: a.fillets.plus.R, stop: a.stopDist - g.roundabout.rOuter, turnR: m.turnR, g }; };
  const s = info(6), n = info(12), m = info(25);
  assert.ok(s.R < n.R && n.R < m.R, `${s.R} ${n.R} ${m.R}`);
  assert.ok(s.stop <= n.stop && n.stop <= m.stop + 1e-9 && m.stop <= 14 + 1e-9, `${s.stop} ${n.stop} ${m.stop}`);
  assert.ok(s.turnR < n.turnR && n.turnR < m.turnR, `${s.turnR} ${n.turnR} ${m.turnR}`);
  assert.ok(m.stop > 5, "smooth corners need more room than the usual 5 m");
});

test("roundabout paths: continuous, entry meets the ring tangentially, every movement has a path", () => {
  for (const R of [undefined, 6, 25]) {
    const g = buildGeometry(junction({ type: "roundabout", d: 50, radii: R ? same(R) : {} }));
    assert.equal(g.movements.length, 12);
    for (const mv of g.movements) {
      const p = mv.path;
      for (let i = 1; i < p.length; i++) assert.ok(Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]) < 1.3, `${mv.key} jumps at ${i}`);
      assert.ok(mv.stopS < mv.exitS);
      assert.ok(mv.turnR > 2, `${mv.key} turnR ${mv.turnR}`);
    }
  }
});

test("roundabout: curved mouths leave gaps in the ring's outer kerb, one per road, and the splitter island is a teardrop on the axis", () => {
  const g = buildGeometry(junction({ type: "roundabout", d: 60 }));
  const spans = mouthSpans(g);
  assert.equal(spans.length, 4);
  for (const [, ext] of spans) assert.ok(ext > 0.15 && ext < 1.2);
  const a = g.arms[0], isl = splitterIsland(a, g.roundabout);
  assert.ok(isl.length > 20);
  const maxS = Math.max(...isl.map((q) => q[0] * a.u[0] + q[1] * a.u[1]));
  assert.ok(maxS > a.stopDist, "the island runs out beyond the stop line");
});

test("roundabout: a road too wide for a tiny ring has no kerb curves and falls back to the old paths", () => {
  const g = buildGeometry(junction({ type: "roundabout", d: 12, lanes: 3 }));
  assert.ok(g.arms.every((a) => !a.fillets.plus && !a.fillets.minus));
  assert.equal(g.movements.length, 12);
});

test("roundabout sim: runs with smooth corners without getting stuck, flare included", () => {
  const sc = F.addRoundaboutFlares(junction({ type: "roundabout", d: 50, radii: same(25), vol: 350 })).scenario;
  const g = buildGeometry(sc), sim = createSim(sc, g, { seed: 4 });
  for (let i = 0; i < 3000; i++) sim.step(0.1);
  const st = sim.stats();
  assert.ok(st.exited > 20, `vehicles got through: ${JSON.stringify(st).slice(0, 200)}`);
});
