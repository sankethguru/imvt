import test from "node:test";
import assert from "node:assert/strict";
import {
  cloneScenario, buildMovementTable, formatDelta, losClass, losColor, losDelta,
  unservedMovements, validateScenario, compassLabel, mixSum, mixStatus, normalizeMix,
  upsertMovement, destinationPoint, normalizeImport, parseLatLon, joinMovementResults,
} from "../imvt/web/js/logic.js";

function sample() {
  return {
    name: "Baseline", junction_name: "A x B",
    approaches: [
      { id: "N", bearing_deg: 0, lanes: 2, exit_lanes: 2, lane_width_m: 3.5, free_left: false, exit_only: false },
      { id: "S", bearing_deg: 180, lanes: 2, exit_lanes: 2, lane_width_m: 3.5, free_left: true, exit_only: false },
      { id: "E", bearing_deg: 90, lanes: 0, exit_lanes: 2, lane_width_m: 3.5, free_left: false, exit_only: true },
    ],
    movements: [
      { from_approach: "N", turn: "through", volume_vph: 500, allowed: true, grade_separated: false },
      { from_approach: "N", turn: "left", volume_vph: 100, allowed: true, grade_separated: false },
      { from_approach: "S", turn: "left", volume_vph: 80, allowed: true, grade_separated: false },
      { from_approach: "S", turn: "through", volume_vph: 400, allowed: true, grade_separated: false },
      { from_approach: "S", turn: "right", volume_vph: 50, allowed: false, grade_separated: false },
    ],
    control: { type: "signal", amber_s: 3, all_red_s: 2, auto_timing: false,
      phases: [{ name: "NS", green_s: 30, movements: [{ from_approach: "N", turn: "through" }, { from_approach: "S", turn: "through" }] }] },
    vehicle_mix: { car: 0.5, two_wheeler: 0.5 },
  };
}

test("cloneScenario deep copies", () => {
  const s = sample();
  const c = cloneScenario(s);
  assert.deepEqual(c, s);
  c.movements[0].volume_vph = 1;
  c.control.phases[0].movements.pop();
  assert.equal(s.movements[0].volume_vph, 500);
  assert.equal(s.control.phases[0].movements.length, 2);
  assert.equal(cloneScenario(null), null);
});

test("buildMovementTable lists 4 turns per entry approach and skips exit-only", () => {
  const rows = buildMovementTable(sample());
  assert.equal(rows.length, 8);
  assert.ok(!rows.some((r) => r.from_approach === "E"));
  const nt = rows.find((r) => r.from_approach === "N" && r.turn === "through");
  assert.deepEqual([nt.exists, nt.volume_vph, nt.allowed], [true, 500, true]);
  const nr = rows.find((r) => r.from_approach === "N" && r.turn === "right");
  assert.deepEqual([nr.exists, nr.volume_vph, nr.allowed], [false, 0, false]);
  assert.equal(rows.find((r) => r.from_approach === "S" && r.turn === "right").allowed, false);
});

test("upsertMovement creates and patches", () => {
  const s = sample();
  upsertMovement(s, "N", "right", { volume_vph: 70 });
  const m = s.movements.find((x) => x.from_approach === "N" && x.turn === "right");
  assert.equal(m.volume_vph, 70);
  assert.equal(m.allowed, true);
  upsertMovement(s, "N", "right", { allowed: false });
  assert.equal(s.movements.filter((x) => x.from_approach === "N" && x.turn === "right").length, 1);
});

test("formatDelta signs, direction and pct", () => {
  assert.deepEqual(formatDelta(-12.34, { unit: "s" }), { text: "−12.3 s", direction: "better" });
  assert.deepEqual(formatDelta(5, { unit: "s" }), { text: "+5.0 s", direction: "worse" });
  assert.equal(formatDelta(0.01).direction, "same");
  assert.equal(formatDelta(0.04, { digits: 1 }).text, "0");
  assert.equal(formatDelta(120, { digits: 0, unit: "veh/h", higherIsBetter: true }).direction, "better");
  assert.equal(formatDelta(-120, { digits: 0, higherIsBetter: true }).direction, "worse");
  assert.equal(formatDelta(-20, { unit: "s", pct: -25 }).text, "−20.0 s (−25%)");
  assert.deepEqual(formatDelta(NaN), { text: "n/a", direction: "same" });
  assert.deepEqual(formatDelta(null), { text: "n/a", direction: "same" });
});

test("LOS colours", () => {
  for (const l of "AB") assert.equal(losClass(l), "good");
  for (const l of "CD") assert.equal(losClass(l), "warn");
  for (const l of "EF") assert.equal(losClass(l), "bad");
  assert.equal(losClass("x"), "none");
  assert.equal(losClass("b"), "good");
  assert.equal(losColor("A"), "#2BB673");
  assert.equal(losColor("C"), "#F5A623");
  assert.equal(losColor("F"), "#E5484D");
  assert.equal(losDelta("E", "C").direction, "better");
  assert.equal(losDelta("B", "D").direction, "worse");
  assert.equal(losDelta("C", "C").direction, "same");
});

test("phase validation detects unserved movements", () => {
  const s = sample();
  const un = unservedMovements(s).map((u) => `${u.from_approach}:${u.turn}`);
  // N left unserved; S left is free-left (exempt); S right is banned (exempt)
  assert.deepEqual(un, ["N:left"]);
  s.control.phases[0].movements.push({ from_approach: "N", turn: "left" });
  assert.deepEqual(unservedMovements(s), []);
  s.movements[0].grade_separated = true;
  s.control.phases[0].movements = [];
  assert.ok(unservedMovements(s).some((u) => u.from_approach === "S" && u.turn === "through"));
  assert.ok(!unservedMovements(s).some((u) => u.from_approach === "N" && u.turn === "through"));
  s.control.type = "roundabout";
  assert.deepEqual(unservedMovements(s), []);
});

test("validateScenario reports problems", () => {
  const s = sample();
  assert.ok(validateScenario(s).some((p) => p.includes("N") && p.includes("left")));
  assert.deepEqual(validateScenario({ approaches: [] }), ["A junction needs at least 2 approaches."]);
  s.vehicle_mix = { car: 0.4 };
  assert.ok(validateScenario(s).some((p) => p.includes("100%")));
});

test("compassLabel", () => {
  assert.equal(compassLabel(0), "N");
  assert.equal(compassLabel(359), "N");
  assert.equal(compassLabel(22), "N");
  assert.equal(compassLabel(23), "NE");
  assert.equal(compassLabel(90), "E");
  assert.equal(compassLabel(135), "SE");
  assert.equal(compassLabel(200), "S");
  assert.equal(compassLabel(270), "W");
  assert.equal(compassLabel(315), "NW");
  assert.equal(compassLabel(-45), "NW");
  assert.equal(compassLabel(405), "NE");
});

test("mix sum and normalisation", () => {
  assert.ok(Math.abs(mixSum({ a: 0.25, b: 0.75 }) - 1) < 1e-9);
  assert.equal(mixStatus({ car: 0.5, bus: 0.5 }).ok, true);
  assert.equal(mixStatus({ car: 0.5, bus: 0.48 }).ok, true);
  assert.equal(mixStatus({ car: 0.5, bus: 0.4 }).ok, false);
  assert.equal(mixStatus({ car: 0.5, bus: 0.4 }).percent, 90);
  assert.equal(mixSum({}), 0);
  const n = normalizeMix({ car: 2, bus: 2 });
  assert.deepEqual(n, { car: 0.5, bus: 0.5 });
});

test("destinationPoint, parseLatLon, normalizeImport, joinMovementResults", () => {
  const [lat, lon] = destinationPoint(12.97, 77.59, 0, 80);
  assert.ok(lat > 12.97 && Math.abs(lat - 12.97 - 80 / 111195) < 1e-5);
  assert.ok(Math.abs(lon - 77.59) < 1e-9);
  const [, lonE] = destinationPoint(12.97, 77.59, 90, 80);
  assert.ok(lonE > 77.59);
  assert.deepEqual(parseLatLon("12.9716, 77.5946"), { lat: 12.9716, lon: 77.5946 });
  assert.equal(parseLatLon("95, 10"), null);
  assert.equal(parseLatLon("https://maps.google.com"), null);
  const imp = normalizeImport({ baseline: sample() });
  assert.equal(imp.proposed, null); // single-design export: no option B
  assert.equal(normalizeImport({ baseline: sample(), proposed: null }).proposed, null);
  const both = normalizeImport({ baseline: sample(), proposed: sample() });
  assert.equal(both.proposed.approaches.length, 3);
  assert.notEqual(both.proposed, both.baseline);
  assert.equal(normalizeImport(sample()).baseline.name, "Baseline");
  assert.throws(() => normalizeImport({ foo: 1 }));
  assert.throws(() => normalizeImport(null));
  const j = joinMovementResults({ movements: [{ from_approach: "N", turn: "left" }] }, { movements: [{ from_approach: "N", turn: "left" }, { from_approach: "S", turn: "through" }] });
  assert.equal(j.length, 2);
  assert.ok(j[0].base && j[0].prop && !j[1].base);
});

test("phase validation ignores banned and zero-volume movements", () => {
  const s = sample();
  upsertMovement(s, "N", "u_turn", { allowed: false, volume_vph: 0 });
  upsertMovement(s, "N", "right", { allowed: true, volume_vph: 0 });
  upsertMovement(s, "N", "left", { volume_vph: 0 });
  assert.deepEqual(unservedMovements(s), []);
  upsertMovement(s, "N", "u_turn", { allowed: true, volume_vph: 5 });
  assert.deepEqual(unservedMovements(s).map((u) => u.turn), ["u_turn"]);
});
