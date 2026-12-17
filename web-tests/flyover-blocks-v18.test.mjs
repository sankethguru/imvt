import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { scenarioToNetwork, junctionOf, realJunctions, isRoadJ, isRampJ, junctionTag, normalizeNetwork } from "../imvt/web/js/network-edit.js";
import { toLatLon } from "../imvt/web/js/geo.js";
import { planFlyover, planRamp, planPenNetwork } from "../imvt/web/js/pen-junction.js";
import { simplifyShape, douglasPeucker } from "../imvt/web/js/simplify.js";
import { LEVELS, LEVEL_LABEL, parseLevel, levelRank, outerLevel, topLevel, armLevels, junctionLevel } from "../imvt/web/js/road-levels.js";
import { MAX_SHAPE_POINTS } from "../imvt/web/js/scenario-edit.js";

const tmpl = JSON.parse(readFileSync(new URL("./ui-template4.json", import.meta.url)));
const O = { lat: 12.9716, lon: 77.5946 };
const mk = () => scenarioToNetwork({ ...JSON.parse(JSON.stringify(tmpl)), ...O });
const ll = (x, y) => toLatLon(O, x, y);
const P = (pts) => pts.map(([x, y]) => ll(x, y));
const withFly = (level = "flyover") => planFlyover(mk(), P([[-300, 40], [300, 40]]), { template: tmpl, level });

test("shape simplification: ends kept, collinear dropped at 1 m, never more than the cap", () => {
  const line = Array.from({ length: 60 }, (_, i) => [i * 5, i % 2 ? 0.2 : 0]);
  const s = simplifyShape(line);
  assert.deepEqual([s[0], s[s.length - 1]], [line[0], line[line.length - 1]]);
  assert.ok(s.length <= 3, `${s.length}`);
  const wave = Array.from({ length: 600 }, (_, i) => [i * 3, 30 * Math.sin(i / 7)]);
  assert.ok(simplifyShape(wave, { tol: 0.2, max: 200 }).length <= 200);
  assert.ok(simplifyShape(wave, { tol: 0.2, max: 40 }).length <= 40);
  assert.equal(MAX_SHAPE_POINTS, 200);
  assert.deepEqual(douglasPeucker([[0, 0], [1, 0]], 1), [[0, 0], [1, 0]]);
});

test("a 60-point drawn road is accepted (no point-count error)", () => {
  const pts = Array.from({ length: 60 }, (_, i) => [-250 + i * 8, -260 + 12 * Math.sin(i / 3)]);
  const r = planPenNetwork(mk(), P(pts), { template: tmpl });
  assert.ok(!r.error, r.error);
  for (const j of r.network.junctions) for (const a of j.scenario.approaches) assert.ok((a.shape || []).length <= 200);
});

test("level parsing: old flyover / underpass are level 1, new second levels, ranks and the outer level", () => {
  assert.deepEqual(LEVELS, ["ground", "flyover", "flyover2", "underpass", "underpass2"]);
  assert.equal(LEVEL_LABEL.flyover, "Flyover 1"); assert.equal(LEVEL_LABEL.underpass2, "Underpass 2");
  assert.equal(parseLevel("flyover"), "flyover"); assert.equal(parseLevel("flyover2"), "flyover2"); assert.equal(parseLevel("bridge"), "ground"); assert.equal(parseLevel(undefined), "ground");
  assert.deepEqual(["ground", "flyover", "flyover2", "underpass", "underpass2"].map(levelRank), [0, 1, 2, -1, -2]);
  assert.equal(outerLevel("ground", "flyover2"), "flyover2");
  assert.equal(outerLevel("flyover", "flyover2"), "flyover2");
  assert.equal(outerLevel("underpass", "underpass2"), "underpass2");
  assert.equal(topLevel({ level: "ground", level_to: "flyover2" }), "flyover2");
  assert.equal(topLevel({ level: "underpass2", level_to: "ground" }), "underpass2");
  assert.deepEqual(armLevels({ level: "flyover2" }), { from: "flyover2", to: "flyover2" });
  assert.equal(junctionLevel({ approaches: [{ level: "flyover" }, { level: "flyover" }] }), "flyover");
  assert.equal(junctionLevel({ approaches: [{ level: "flyover" }, { level: "ground" }] }), "ground");
});

test("a flyover block with no ramps is a road pseudo-junction: no real junction, no grade_sep on the junction it passes over", () => {
  const r = withFly("flyover");
  assert.ok(!r.error, r.error);
  assert.equal(r.kind, "road");
  assert.equal(realJunctions(r.network).length, 1, "crossing the N road at another level made no junction");
  const road = r.network.junctions.find(isRoadJ);
  assert.ok(road && road.scenario.approaches.every((a) => a.level === "flyover"));
  assert.equal(junctionLevel(road.scenario), "flyover");
  for (const a of junctionOf(r.network, "J1").scenario.approaches) assert.ok(!a.grade_sep || a.grade_sep === "none", "junction through traffic stays at ground");
  assert.deepEqual(r.network.links, []);
  // second level and underpasses
  for (const lv of ["flyover2", "underpass", "underpass2"]) assert.ok(planFlyover(mk(), P([[-300, 40], [300, 40]]), { template: tmpl, level: lv }).network.junctions.find(isRoadJ).scenario.approaches.every((a) => a.level === lv));
});

test("flyover block options: lanes each way, one-way, divider", () => {
  const r = planFlyover(mk(), P([[-300, 40], [300, 40]]), { template: tmpl, level: "flyover", lanes_fwd: 3, lanes_back: 0, median_m: 0 });
  const arms = r.network.junctions.find(isRoadJ).scenario.approaches;
  assert.ok(arms.some((a) => a.lanes === 3 && a.exit_lanes === 0));
  assert.ok(arms.some((a) => a.lanes === 0 && a.exit_lanes === 3));
  const d = planFlyover(mk(), P([[-300, 40], [300, 40]]), { template: tmpl, level: "flyover", lanes_fwd: 2, lanes_back: 2, median_m: 3 });
  assert.ok(d.network.junctions.find(isRoadJ).scenario.approaches.every((a) => a.median_m === 3));
});

test("ramp block: a merge and a split point (accent kinds, labels, give way) join arm E to the flyover", () => {
  const f = withFly("flyover").network;
  const r = planRamp(f, P([[112, -3], [170, -10], [230, 20], [250, 40]]), { template: tmpl });
  assert.ok(!r.error, r.error);
  const ramps = r.network.junctions.filter(isRampJ);
  assert.equal(ramps.length, 2);
  const m = ramps.filter((j) => j.kind === "merge"), s = ramps.filter((j) => j.kind === "split");
  assert.equal(m.length, 1); assert.equal(s.length, 1);
  assert.equal(junctionTag(m[0]), "M1"); assert.equal(junctionTag(s[0]), "S1");
  assert.equal(s[0].scenario.control.type, "uncontrolled", "give way by default");
  assert.equal(m[0].scenario.control.type, "uncontrolled");
  // the split point sits on the ground road, the merge point on the flyover; the ramp climbs between them
  assert.equal(junctionLevel(m[0].scenario), "flyover");
  const rampArm = s[0].scenario.approaches.find((a) => a.level_to === "flyover");
  assert.ok(rampArm && rampArm.level === "ground" && rampArm.lanes === 0 && rampArm.exit_lanes === 1, "ramp leaves the ground road");
  const inArm = m[0].scenario.approaches.find((a) => a.lanes === 1 && a.exit_lanes === 0);
  assert.ok(inArm, "ramp traffic enters the merge point");
  assert.equal(realJunctions(r.network).length, 3);
  // normalize keeps kind + label
  const n = normalizeNetwork(JSON.parse(JSON.stringify(r.network)));
  assert.deepEqual(n.junctions.filter(isRampJ).map(junctionTag).sort(), ["M1", "S1"]);
});

test("ramp block: two levels up (ground to flyover 2) and refusals", () => {
  const f = withFly("flyover2").network;
  const r = planRamp(f, P([[112, -3], [170, -10], [230, 20], [250, 40]]), { template: tmpl });
  assert.ok(!r.error, r.error);
  assert.equal(r.network.junctions.filter(isRampJ).length, 2);
  assert.ok(r.network.junctions.some((j) => j.kind === "merge" && junctionLevel(j.scenario) === "flyover2"));
  // same level at both ends / not on a road
  assert.match(planRamp(mk(), P([[112, -3], [160, 10], [200, 12]]), { template: tmpl }).error, /ramp/i);
  assert.match(planRamp(mk(), P([[400, 400], [450, 450]]), { template: tmpl }).error, /start on a road/);
});
