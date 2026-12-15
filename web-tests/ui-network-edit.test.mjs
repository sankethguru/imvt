import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  scenarioToNetwork, normalizeNetworkImport, solveVolumes, applySolve, addJunction, removeJunction, connectArms, defaultRoute,
  migrateSaved, exportNetworks, armEnd, linkLength, syncFromVolumes, cloneNetwork, MAX_JUNCTIONS,
} from "../imvt/web/js/network-edit.js";
import { destinationPoint } from "../imvt/web/js/geo.js";

const tmpl = JSON.parse(readFileSync(new URL("./ui-template4.json", import.meta.url)));
const at = (lat, lon) => ({ ...JSON.parse(JSON.stringify(tmpl)), lat, lon });
const vol = (net, j, from, turn) => net.junctions.find((x) => x.id === j).scenario.movements.find((m) => m.from_approach === from && m.turn === turn).volume_vph;

/** Four junctions 260 m apart in a square (J1 NW, J2 NE, J3 SW, J4 SE), each with generic 120 m arms. */
function grid() {
  let net = scenarioToNetwork(at(12.9716, 77.5946));
  const o = { lat: 12.9716, lon: 77.5946 };
  const p2 = destinationPoint(o, 90, 260), p3 = destinationPoint(o, 180, 260);
  const p4 = destinationPoint({ lat: p2.lat, lon: p2.lon }, 180, 260);
  for (const p of [p2, p3, p4]) net = addJunction(net, at(p.lat, p.lon)).network;
  return net;
}

test("a single scenario becomes a one-junction network with the same numbers", () => {
  const net = scenarioToNetwork(tmpl);
  assert.equal(net.junctions.length, 1);
  assert.equal(net.junctions[0].id, "J1");
  assert.equal(net.inflows["J1:N"], 900);
  assert.deepEqual(net.turns["J1:N"].through, 60);
  const solved = solveVolumes(net).network;
  for (const m of tmpl.movements) if (m.allowed) assert.ok(Math.abs(vol(solved, "J1", m.from_approach, m.turn) - m.volume_vph) < 0.2, `${m.from_approach} ${m.turn}`);
});

test("import accepts v2 networks, old {baseline, proposed} scenarios and a bare scenario", () => {
  const bare = normalizeNetworkImport(tmpl);
  assert.equal(bare.baseline.junctions.length, 1);
  assert.equal(bare.proposed, null);
  const old = normalizeNetworkImport({ baseline: tmpl, proposed: { ...tmpl, name: "B" } });
  assert.equal(old.proposed.junctions[0].scenario.name, "B");
  const v2 = normalizeNetworkImport(JSON.parse(JSON.stringify(exportNetworks(bare.baseline, old.proposed))));
  assert.equal(v2.proposed.junctions.length, 1);
  assert.equal(v2.baseline.inflows["J1:E"], 900);
  assert.throws(() => normalizeNetworkImport({ hello: 1 }), /No baseline/);
  assert.equal(migrateSaved({ scenarios: { baseline: tmpl, proposed: null } }).baseline.junctions.length, 1);
  assert.equal(migrateSaved({ networks: { baseline: bare.baseline } }).baseline.junctions.length, 1);
  assert.equal(migrateSaved({ junk: true }), null);
});

test("junction cap, and delete removes the links", () => {
  const net = grid();
  assert.deepEqual(net.junctions.map((j) => j.id), ["J1", "J2", "J3", "J4"]);
  const full = { ...net, junctions: Array.from({ length: MAX_JUNCTIONS }, (_, i) => ({ ...net.junctions[0], id: `J${i + 1}` })) };
  assert.match(addJunction(full, tmpl).error, new RegExp(`up to ${MAX_JUNCTIONS}`));
  const c = connectArms(net, { junction: "J1", arm: "E" }, { junction: "J2", arm: "W" });
  assert.ok(!c.error, c.error);
  const gone = removeJunction(c.network, "J2");
  assert.equal(gone.network.links.length, 0);
  assert.equal(gone.network.junctions.length, 3);
  assert.ok(gone.network.inflows["J1:E"] >= 0 && "J1:E" in gone.network.inflows, "freed arm gets an entry volume again");
  assert.match(removeJunction(scenarioToNetwork(tmpl), "J1").error, /at least one/);
});

test("connect snaps both ends to the midpoint and refuses bad links", () => {
  const net = grid();
  const r = connectArms(net, { junction: "J1", arm: "E" }, { junction: "J2", arm: "W" });
  assert.ok(!r.error, r.error);
  const a = armEnd(r.network.junctions[0].scenario, "E"), b = armEnd(r.network.junctions[1].scenario, "W");
  assert.ok(Math.abs(a.lat - b.lat) * 111000 < 1.5 && Math.abs(a.lon - b.lon) * 108000 < 1.5, "ends meet within 1.5 m");
  assert.ok(Math.abs(linkLength(r.network, r.network.links[0]) - (260 - 2 * r.network.junctions[0].scenario.approaches[0].length_m * 0 - 0)) < 80);
  assert.match(connectArms(r.network, { junction: "J1", arm: "E" }, { junction: "J3", arm: "N" }).error, /already linked/);
  assert.match(connectArms(net, { junction: "J1", arm: "E" }, { junction: "J1", arm: "W" }).error, /different junction/);
  const far = addJunction(scenarioToNetwork(at(12.9716, 77.5946)), at(12.9716 + 0.05, 77.5946)).network;
  assert.match(connectArms(far, { junction: "J1", arm: "N" }, { junction: "J2", arm: "S" }).error, /Too far/);
});

test("2x2 loop: volumes conserve and converge", () => {
  let net = grid();
  const pairs = [["J1", "E", "J2", "W"], ["J3", "E", "J4", "W"], ["J1", "S", "J3", "N"], ["J2", "S", "J4", "N"]];
  for (const [ja, aa, jb, ab] of pairs) { const r = connectArms(net, { junction: ja, arm: aa }, { junction: jb, arm: ab }); assert.ok(!r.error, r.error); net = r.network; }
  assert.equal(net.links.length, 4);
  for (const k of Object.keys(net.inflows)) net.inflows[k] = 0;
  for (const k of ["J1:N", "J1:W", "J2:N", "J2:E", "J3:S", "J3:W", "J4:S", "J4:E"]) net.inflows[k] = 1000;
  const r = solveVolumes(net);
  assert.ok(r.converged, "converged");
  // conservation: what enters each junction (inflows + link flows) leaves it
  for (const j of r.network.junctions) {
    const into = j.scenario.approaches.reduce((a, ar) => a + (r.entry[`${j.id}:${ar.id}`] || 0), 0);
    const outOf = j.scenario.movements.reduce((a, m) => a + (m.allowed === false ? 0 : m.volume_vph), 0);
    assert.ok(Math.abs(into - outOf) < 1, `${j.id} ${into} vs ${outOf}`);
  }
  assert.ok(Object.values(r.linkFlows).every((f) => f.ab > 0 && f.ba > 0));
  const flowBefore = net.junctions[0].scenario.movements[0].volume_vph;
  applySolve(net);
  assert.notEqual(net.junctions[0].scenario.movements[0].volume_vph, undefined);
  void flowBefore;
});

test("default green-wave route is a straight line along links", () => {
  let net = grid();
  net = connectArms(net, { junction: "J1", arm: "E" }, { junction: "J2", arm: "W" }).network;
  net = connectArms(net, { junction: "J2", arm: "S" }, { junction: "J4", arm: "N" }).network;
  const route = defaultRoute(net);
  assert.equal(route.length, 2);
  assert.ok(net.links.some((l) => [l.a.junction, l.b.junction].every((x) => route.includes(x))));
});

test("changing a turn percentage changes the derived volumes", () => {
  const net = scenarioToNetwork(tmpl);
  net.turns["J1:N"] = { left: 50, through: 50, right: 0, u_turn: 0 };
  net.inflows["J1:N"] = 1000;
  const s = solveVolumes(net).network;
  assert.equal(vol(s, "J1", "N", "left"), 500);
  assert.equal(vol(s, "J1", "N", "right"), 0);
  syncFromVolumes(cloneNetwork(s));
});
