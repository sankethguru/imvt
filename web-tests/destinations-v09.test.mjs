import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { destinations, hasExplicitGroups, legacyGroups, assignLegacyGroups } from "../imvt/web/js/destinations.js";
import { splitGroupsFor, candidateRoads } from "../imvt/web/js/split.js";

const table = JSON.parse(fs.readFileSync(new URL("./destinations-v09.json", import.meta.url)));
const byName = (n) => table.find((c) => c.name === n);
const scOf = (c) => ({ approaches: JSON.parse(JSON.stringify(c.approaches)), movements: c.movements });

test("v0.9 destinations parity with the Python table (shares to 1e-6)", () => {
  assert.ok(table.length >= 12);
  for (const c of table) {
    const sc = scOf(c);
    for (const [key, want] of Object.entries(c.expected)) {
      const [id, turn] = key.split(":");
      const got = destinations(sc, id, turn).map((d) => [d.to, d.share]);
      assert.equal(got.length, want.length, `${c.name} ${key}`);
      got.forEach(([to, sh], i) => {
        assert.equal(to, want[i][0], `${c.name} ${key}`);
        assert.ok(Math.abs(sh - want[i][1]) < 1e-6, `${c.name} ${key} share`);
      });
    }
  }
});

test("explicit grouping ignores the angle; legacy mode keeps the 12 degree rule", () => {
  assert.ok(hasExplicitGroups(scOf(byName("explicit_group_beyond_12_degrees"))));
  assert.ok(!hasExplicitGroups(scOf(byName("legacy_auto_within_12_degrees"))));
  const far = destinations(scOf(byName("explicit_group_beyond_12_degrees")), "E", "right");
  assert.deepEqual(far.map((d) => [d.to, d.share]), [["N", 0.75], ["NP", 0.25]]);
  const noGroup = destinations(scOf(byName("explicit_close_roads_not_grouped")), "E", "right");
  assert.deepEqual(noGroup.map((d) => d.to), ["N"]);
  const legacyFar = destinations(scOf(byName("legacy_auto_beyond_12_degrees")), "E", "right");
  assert.deepEqual(legacyFar.map((d) => d.to), ["N"]);
});

test("rotating a grouped road keeps the split", () => {
  const sc = scOf(byName("explicit_same_bearing_group"));
  const np = sc.approaches.find((a) => a.id === "NP");
  const before = destinations(sc, "E", "right").map((d) => [d.to, d.share]);
  for (const b of [0, 5, 12, 25, 40, 340]) {
    np.bearing_deg = b;
    assert.deepEqual(destinations(sc, "E", "right").map((d) => [d.to, d.share]), before, `bearing ${b}`);
  }
});

test("legacyGroups mirrors the automatic rule and assignLegacyGroups runs once", () => {
  const sc = scOf(byName("legacy_auto_within_12_degrees"));
  assert.deepEqual(legacyGroups(sc), { N: "P1", NP: "P1" });
  const before = destinations(sc, "E", "right").map((d) => [d.to, d.share]);
  assignLegacyGroups(sc);
  assert.ok(hasExplicitGroups(sc));
  assert.deepEqual(destinations(sc, "E", "right").map((d) => [d.to, d.share]), before);
  const snapshot = JSON.stringify(sc);
  assignLegacyGroups(sc);
  assert.equal(JSON.stringify(sc), snapshot);
  // service roads join their main road even when further than 12 degrees apart
  const svc = { approaches: [
    { id: "N", bearing_deg: 0, exit_lanes: 2, role: "main" },
    { id: "NS", bearing_deg: 30, exit_lanes: 2, role: "service", service_of: "N" },
    { id: "E", bearing_deg: 90, exit_lanes: 2, role: "main" }] };
  assert.deepEqual(legacyGroups(svc), { N: "P1", NS: "P1" });
});

test("the split helpers follow explicit groups", () => {
  const sc = scOf(byName("explicit_group_beyond_12_degrees"));
  assert.deepEqual(candidateRoads(sc, "E", "right"), ["N", "NP"]);
  const g = splitGroupsFor(sc, "NP");
  assert.ok(g.some((x) => x.from === "E" && x.turn === "right"));
});
