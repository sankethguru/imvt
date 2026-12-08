import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { phaseConflicts, describeConflict, planRoads, setGreen, addPhase, copyPhase, deletePhase, movePhase, presetPhases, applyPreset, cycleBar,
  planSnapshot, planRestore, roadLabel, fromWord, servedBy, clampGreen } from "../imvt/web/js/signal-plan.js";
import { unservedMovements } from "../imvt/web/js/logic.js";
import { buildGeometry } from "../imvt/web/js/geom.js";
import { createSim } from "../imvt/web/js/sim.js";

const TABLE = JSON.parse(fs.readFileSync(new URL("./signal-conflicts-v10.json", import.meta.url)));
const clone = (x) => JSON.parse(JSON.stringify(x));
const ids = (c) => `${c.phase}|${c.a.from_approach}:${c.a.turn}|${c.b.from_approach}:${c.b.turn}|${c.kind}`;

test("parity table (shared with imvt/engine/signal_conflicts.py): every case matches", () => {
  assert.ok(TABLE.cases.length >= 12);
  for (const c of TABLE.cases) assert.deepEqual(phaseConflicts(c.scenario), c.expected, c.name);
});

const base = () => clone(TABLE.cases.find((c) => c.name === "one_road_at_a_time").scenario);

test("no conflicts for non-signal control or one road at a time", () => {
  const sc = base();
  assert.deepEqual(phaseConflicts(sc), []);
  const rb = clone(TABLE.cases.find((c) => c.name === "crossing_straights").scenario);
  rb.control.type = "roundabout";
  assert.deepEqual(phaseConflicts(rb), []);
});

test("describeConflict matches the Python wording", () => {
  const sc = clone(TABLE.cases.find((c) => c.name === "right_gives_way_to_opposing_straight").scenario);
  sc.approaches[0].name = "Hill Road";
  const c = phaseConflicts(sc)[0];
  assert.equal(describeConflict(sc, c), "Conflicting greens in phase 1 (P1): Hill Road right and Road S straight meet, so the right turn has to give way");
});

test("planRoads lists allowed at-grade movements per road, labels and a fixed free-left row", () => {
  const sc = base();
  sc.approaches[0].free_left = true; sc.approaches[0].name = "Park Rd";
  sc.movements.find((m) => m.from_approach === "E" && m.turn === "right").allowed = false;
  sc.movements.find((m) => m.from_approach === "S" && m.turn === "through").grade_separated = true;
  const roads = planRoads(sc);
  assert.equal(roads.length, 4);
  assert.equal(roads[0].label, "Park Rd");
  assert.equal(roads[0].subtitle, "from north");
  assert.equal(roadLabel(sc, "E"), "Road E");
  assert.equal(fromWord(225), "from south-west");
  assert.deepEqual(roads[0].rows.map((r) => [r.turn, r.free]), [["left", true], ["through", false], ["right", false]]);
  assert.deepEqual(roads[1].rows.map((r) => r.turn), ["left", "through"]);
  assert.deepEqual(roads[2].rows.map((r) => r.turn), ["left", "right"]);
});

test("toggling a cell, adding, copying, moving and deleting phases", () => {
  const sc = base(), c = sc.control;
  setGreen(c.phases[0], "E", "through", true);
  assert.ok(servedBy(c.phases[0], "E", "through"));
  setGreen(c.phases[0], "E", "through", true);
  assert.equal(c.phases[0].movements.filter((r) => r.from_approach === "E" && r.turn === "through").length, 1, "no duplicates");
  setGreen(c.phases[0], "E", "through", false);
  assert.ok(!servedBy(c.phases[0], "E", "through"));
  const n = c.phases.length;
  assert.equal(addPhase(c), n);
  assert.deepEqual(c.phases[n].movements, [], "a new phase is all red");
  const k = copyPhase(c, 0);
  assert.equal(k, 1);
  assert.deepEqual(c.phases[1].movements, c.phases[0].movements);
  assert.notEqual(c.phases[1].movements, c.phases[0].movements, "a copy, not the same array");
  assert.equal(movePhase(c, 1, -1), 0);
  assert.equal(movePhase(c, 0, -1), 0);
  assert.equal(movePhase(c, c.phases.length - 1, 1), c.phases.length - 1);
  while (c.phases.length > 1) assert.ok(deletePhase(c, 0));
  assert.equal(deletePhase(c, 0), false, "the plan keeps one phase");
  assert.equal(clampGreen(2), 5); assert.equal(clampGreen(500), 180); assert.equal(clampGreen(33.4), 33);
});

test("presets rebuild the phases and serve every non-free movement", () => {
  const sc = base();
  sc.approaches[1].free_left = true;
  for (const [id, expectedPhases] of [["one_road", 4], ["opposite", 2], ["leading_right", 4]]) {
    const s = clone(sc);
    s.control.phases = [];
    assert.ok(applyPreset(s, id), id);
    assert.equal(s.control.phases.length, expectedPhases, id);
    assert.deepEqual(unservedMovements(s), [], `${id}: nothing unserved`);
    assert.ok(!servedBy({ movements: s.control.phases.flatMap((p) => p.movements) }, "E", "left"), `${id}: free left is not in a phase`);
  }
  const lead = presetPhases(sc, "leading_right");
  assert.ok(lead[0].movements.every((r) => r.turn === "right"));
  assert.deepEqual(phaseConflicts({ ...sc, control: { ...sc.control, phases: presetPhases(sc, "one_road") } }), []);
});

test("the leading-right-turn preset has no crossing greens inside a phase", () => {
  const sc = base();
  sc.control.phases = presetPhases(sc, "leading_right");
  const bad = phaseConflicts(sc).filter((c) => c.kind === "cross");
  assert.deepEqual(bad.map(ids), []);
});

test("cycle bar: each phase is green + amber + all-red, shares sum to 1", () => {
  const sc = base();
  sc.control.phases[0].green_s = 35;
  const bar = cycleBar(sc.control);
  assert.equal(bar.segments[0].label, "P1 · 35s");
  assert.equal(bar.segments[0].total_s, 35 + sc.control.amber_s + sc.control.all_red_s);
  assert.ok(Math.abs(bar.segments.reduce((a, s) => a + s.share, 0) - 1) < 1e-9);
  assert.equal(bar.cycle_s, bar.segments.reduce((a, s) => a + s.total_s, 0));
});

test("undo snapshot restores phases, amber, all-red and auto timing", () => {
  const sc = base(), snap = planSnapshot(sc.control);
  setGreen(sc.control.phases[0], "E", "through", true);
  sc.control.amber_s = 4; sc.control.auto_timing = true; addPhase(sc.control);
  planRestore(sc.control, snap);
  assert.equal(sc.control.phases.length, 4);
  assert.equal(sc.control.amber_s, 3);
  assert.equal(sc.control.auto_timing, false);
  assert.ok(!servedBy(sc.control.phases[0], "E", "through"));
});

test("a plan edited in the grid changes the browser sim's signal states", () => {
  const sc = base();
  const first = (s) => { const g = buildGeometry(s); const sim = createSim(s, g, { seed: 1 }); sim.step(0.1); return sim; };
  // one road at a time: phase 1 = N, so E is red at t = 0
  assert.equal(first(sc).signalState("N:through"), "green");
  assert.equal(first(sc).signalState("E:through"), "red");
  // grid edit: also green E through in phase 1
  setGreen(sc.control.phases[0], "E", "through", true);
  assert.equal(first(sc).signalState("E:through"), "green");
  // longer green: still in phase 1 at 40 s
  sc.control.phases[0].green_s = 60;
  const sim = first(sc);
  for (let i = 0; i < 400; i++) sim.step(0.1);
  assert.equal(sim.phaseIndex(), 0);
});
