import test from "node:test";
import assert from "node:assert/strict";
import {
  migrateLegacy, migrateNetwork, ensureExplicit, hasAnyGroup, nearbyRoads, joinGroup, leaveGroup, setParallel, nextGroupId, membersOf, groupOf,
} from "../imvt/web/js/parallel-groups.js";
import { normalizeNetworkImport, scenarioToNetwork, exportNetworks, migrateSaved } from "../imvt/web/js/network-edit.js";
import { freshSummary } from "../imvt/web/js/logic.js";

const arm = (id, bearing, extra = {}) => ({ id, name: "", bearing_deg: bearing, lanes: 2, exit_lanes: 2, ...extra });
const sc = (approaches) => ({ name: "t", approaches, movements: [], control: { type: "signal", phases: [] } });
const plain4 = () => sc([arm("N", 0), arm("E", 90), arm("S", 180), arm("W", 270)]);

test("legacy: roads within 12 degrees are grouped, others are not", () => {
  const s = sc([arm("N", 0), arm("N2", 8), arm("E", 90), arm("S", 180), arm("W", 270)]);
  assert.equal(migrateLegacy(s), 1);
  assert.equal(groupOf(s, "N"), "P1");
  assert.equal(groupOf(s, "N2"), "P1");
  assert.equal(groupOf(s, "E"), null);
  assert.deepEqual(membersOf(s, "P1").map((a) => a.id), ["N", "N2"]);
});

test("legacy: 13 degrees is not a group; a service road joins its main road at any angle", () => {
  const s = sc([arm("N", 0), arm("N2", 13), arm("S", 180, { role: "service", service_of: "N" }), arm("E", 90)]);
  migrateLegacy(s);
  assert.notEqual(groupOf(s, "N2"), groupOf(s, "N"));
  assert.equal(groupOf(s, "S"), groupOf(s, "N"));
  assert.ok(groupOf(s, "N"));
});

test("legacy: entry-only roads are not destinations and are not grouped by angle", () => {
  const s = sc([arm("A", 0, { exit_lanes: 0 }), arm("B", 5), arm("C", 180)]);
  migrateLegacy(s);
  assert.equal(membersOf(s, groupOf(s, "A")).length, 1);  // only the explicit-mode flag: a single-road group
  assert.equal(groupOf(s, "B"), null);
});

test("migration runs once: with a group anywhere it does nothing, and a rotation never regroups", () => {
  const s = plain4();
  migrateLegacy(s);
  assert.ok(hasAnyGroup(s));                   // explicit mode flag even with no pair
  const before = JSON.stringify(s);
  s.approaches[1].bearing_deg = 3;             // E now 3 degrees from N
  assert.equal(migrateLegacy(s), 0);
  assert.equal(JSON.stringify(s).replace('"bearing_deg":3', '"bearing_deg":90'), before);
  assert.equal(groupOf(s, "E"), null);
});

test("ensureExplicit flags a scenario that has no group, once", () => {
  const s = plain4();
  assert.equal(ensureExplicit(s), true);
  assert.equal(ensureExplicit(s), false);
  assert.equal(s.approaches.filter((a) => a.parallel_group).length, 1);
});

test("nearbyRoads: within 45 degrees, Suggested within 12 and ungrouped", () => {
  const s = sc([arm("A", 10), arm("B", 14), arm("C", 40), arm("D", 70), arm("E", 190)]);
  s.approaches[0].parallel_group = "P1";
  const list = nearbyRoads(s, "A");
  assert.deepEqual(list.map((r) => r.id), ["B", "C"]);
  assert.equal(list[0].suggested, true);
  assert.equal(list[1].suggested, false);
  assert.equal(list[0].checked, false);
  joinGroup(s, "A", "B");
  const after = nearbyRoads(s, "A");
  assert.equal(after[0].checked, true);
  assert.equal(after[0].suggested, false);
  // wrap-around: 355 vs 5
  assert.equal(nearbyRoads(sc([arm("A", 355), arm("B", 5)]), "A")[0].deg, 10);
});

test("join creates an id when needed, joins an existing group, and unticking removes only that road", () => {
  const s = sc([arm("A", 0), arm("B", 5), arm("C", 8)]);
  joinGroup(s, "A", "B");
  assert.equal(groupOf(s, "A"), "P1");
  assert.equal(groupOf(s, "B"), "P1");
  joinGroup(s, "A", "C");
  assert.deepEqual(membersOf(s, "P1").map((a) => a.id), ["A", "B", "C"]);
  setParallel(s, "A", "B", false);
  assert.equal(groupOf(s, "B"), null);
  assert.equal(groupOf(s, "A"), "P1");
  assert.equal(groupOf(s, "C"), "P1");
  // road without a group ticks a road that already has a shared group: joins it
  const t = sc([arm("A", 0), arm("B", 5), arm("C", 8)]);
  joinGroup(t, "B", "C");
  joinGroup(t, "A", "B");
  assert.equal(groupOf(t, "A"), groupOf(t, "B"));
});

test("removing the last grouped road keeps explicit mode", () => {
  const s = sc([arm("A", 0), arm("B", 5)]);
  joinGroup(s, "A", "B");
  leaveGroup(s, "B");
  leaveGroup(s, "A");
  assert.ok(hasAnyGroup(s));
});

test("nextGroupId skips used ids", () => {
  const s = sc([arm("A", 0, { parallel_group: "P1" }), arm("B", 5, { parallel_group: "P3" })]);
  assert.equal(nextGroupId(s), "P2");
});

test("import converts legacy single scenarios, v2 networks, and both options once", () => {
  const legacy = () => sc([arm("N", 0), arm("N2", 6), arm("E", 90), arm("S", 180), arm("W", 270)]);
  const single = normalizeNetworkImport(legacy());
  assert.equal(groupOf(single.baseline.junctions[0].scenario, "N2"), groupOf(single.baseline.junctions[0].scenario, "N"));
  assert.ok(groupOf(single.baseline.junctions[0].scenario, "N"));
  const both = normalizeNetworkImport({ baseline: legacy(), proposed: legacy() });
  for (const n of [both.baseline, both.proposed]) assert.ok(groupOf(n.junctions[0].scenario, "N"));
  const v2 = normalizeNetworkImport(exportNetworks(scenarioToNetwork(legacy()), null));
  assert.ok(groupOf(v2.baseline.junctions[0].scenario, "N2"));
  // a saved browser state goes through the same path
  const saved = migrateSaved({ networks: { baseline: scenarioToNetwork(legacy()), proposed: null } });
  assert.ok(groupOf(saved.baseline.junctions[0].scenario, "N2"));
  // second import of the exported (migrated) file: nothing changes, even after a rotation
  const first = normalizeNetworkImport(exportNetworks(single.baseline, null));
  first.baseline.junctions[0].scenario.approaches[1].parallel_group = null; // user ungrouped N2
  const again = normalizeNetworkImport(exportNetworks(first.baseline, null));
  assert.equal(groupOf(again.baseline.junctions[0].scenario, "N2"), null);
});

test("migrateNetwork covers every junction", () => {
  const net = scenarioToNetwork(sc([arm("N", 0), arm("N2", 4), arm("S", 180)]));
  net.junctions.push({ id: "J2", scenario: sc([arm("A", 90), arm("B", 95), arm("C", 270)]), offset_s: 0 });
  assert.equal(migrateNetwork(net), 2);
});

test("freshSummary lists what will be lost", () => {
  const net = (j, l, o) => ({ junctions: Array.from({ length: j }, (_, i) => ({ id: `J${i + 1}`, scenario: { objects: i === 0 ? Array(o).fill({}) : [] } })), links: Array(l).fill({}) });
  assert.equal(freshSummary({ baseline: net(4, 4, 7), proposed: net(4, 4, 7) }, { compare: true, overlay: true }), "Option A and B · 4 junctions · 4 link roads · 7 objects · image overlay");
  assert.equal(freshSummary({ baseline: net(1, 0, 0), proposed: null }), "Your design · 1 junction");
  assert.equal(freshSummary({ baseline: null, proposed: null }), "");
});
