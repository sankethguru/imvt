import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { scenarioToNetwork, addJunction, armEnd, linkOfArm, junctionOf } from "../imvt/web/js/network-edit.js";
import { destinationPoint } from "../imvt/web/js/geo.js";
import { penTargets, findSnap, planDraw, extendArm, newArmFromPoints, dedupeLatLons, START_MSG } from "../imvt/web/js/pen-road.js";

const tmpl = JSON.parse(readFileSync(new URL("./ui-template4.json", import.meta.url)));
const at = (lat, lon) => ({ ...JSON.parse(JSON.stringify(tmpl)), lat, lon });
const O = { lat: 12.9716, lon: 77.5946 };
const one = () => scenarioToNetwork(at(O.lat, O.lon));
const two = (dist = 400) => { const p = destinationPoint(O, 90, dist); return addJunction(one(), at(p.lat, p.lon)).network; };
const armOf = (net, j, id) => junctionOf(net, j).scenario.approaches.find((a) => a.id === id);
const ll = (p) => ({ lat: p.lat, lon: p.lon });
/** a point `d` metres from `from` on `brg` degrees */
const go = (from, brg, d) => ll(destinationPoint(from, brg, d));

test("targets list every road end and junction centre; snapping prefers road ends", () => {
  const net = one();
  const t = penTargets(net);
  assert.equal(t.filter((x) => x.kind === "centre").length, 1);
  assert.equal(t.filter((x) => x.kind === "end").length, junctionOf(net, "J1").scenario.approaches.length);
  const e = armEnd(junctionOf(net, "J1").scenario, "N");
  const s = findSnap(t, e.lat + 0.00003, e.lon, { endM: 15 });
  assert.equal(s.kind, "end"); assert.equal(s.arm, "N");
  assert.equal(findSnap(t, O.lat, O.lon).kind, "centre");
  assert.equal(findSnap(t, go(O, 45, 60).lat, go(O, 45, 60).lon, { endM: 10, centreM: 10 }), null);
  assert.equal(findSnap(t, e.lat, e.lon, { except: ["J1:N"], kinds: ["end"] }), null);
});

test("extending a straight road makes a curved road that is longer", () => {
  const sc = junctionOf(one(), "J1").scenario;
  const before = sc.approaches.find((a) => a.id === "N");
  const e = armEnd(sc, "N");
  const r = extendArm(sc, "N", [[e.x + 40, e.y + 80], [e.x + 90, e.y + 160]]);
  assert.ok(!r.error, r.error);
  const after = r.scenario.approaches.find((a) => a.id === "N");
  assert.equal(after.shape.length, 3);
  assert.ok(after.length_m > before.length_m + 100);
  assert.equal(sc.approaches.find((a) => a.id === "N").shape.length || 0, 0, "input is not mutated");
});

test("extend respects the 2000 m and 2000 m-from-centre limits", () => {
  const sc = junctionOf(one(), "J1").scenario;
  const e = armEnd(sc, "N");
  assert.match(extendArm(sc, "N", [[e.x, e.y + 2500]]).error, /2000/);
  const many = Array.from({ length: 300 }, (_, i) => [e.x + i * 5, e.y + 10 + 20 * Math.sin(i / 4)]);
  const okMany = extendArm(sc, "N", many);   // v0.18: drawn points are simplified under the cap, never an error
  assert.ok(!okMany.error, okMany.error);
  assert.ok(okMany.scenario.approaches.find((a) => a.id === "N").shape.length <= 200);
  assert.match(extendArm(sc, "N", [[e.x, e.y + 1500], [e.x + 900, e.y + 1500], [e.x + 1800, e.y + 1500]]).error, /2000/);
});

test("a new road from points: free id, bearing of the first segment, default lanes", () => {
  const sc = junctionOf(one(), "J1").scenario;
  const n = sc.approaches.length;
  const before = new Set(sc.approaches.map((a) => a.id));
  // the template has N/E/S/W: leave at 45 degrees
  const r = newArmFromPoints(sc, [[0, 0], [60, 60], [150, 120]]);
  assert.ok(!r.error, r.error);
  assert.equal(r.scenario.approaches.length, n + 1);
  assert.ok(!before.has(r.id));
  const a = r.scenario.approaches.find((x) => x.id === r.id);
  assert.ok(Math.abs(a.bearing_deg - 45) < 1.5, `bearing ${a.bearing_deg}`);
  assert.equal(a.shape.length, 2);
  assert.ok(a.lanes > 0);
});

test("a new road too close to an existing one is refused", () => {
  const sc = junctionOf(one(), "J1").scenario;
  assert.match(newArmFromPoints(sc, [[2, 80], [4, 160]]).error, /too close/i);
});

test("planDraw: start in empty space does nothing", () => {
  const net = one();
  const r = planDraw(net, [go(O, 45, 90), go(O, 45, 150)]);
  assert.equal(r.error, START_MSG);
});

test("planDraw: from a road end extends it", () => {
  const net = one();
  const e = armEnd(junctionOf(net, "J1").scenario, "N");
  const len0 = armOf(net, "J1", "N").length_m;
  const r = planDraw(net, [ll(e), go(e, 0, 100), go(e, 30, 200)]);
  assert.ok(!r.error, r.error);
  assert.equal(r.kind, "extend");
  assert.ok(armOf(r.network, "J1", "N").length_m > len0 + 150);
  assert.equal(armOf(net, "J1", "N").length_m, len0, "input untouched");
});

test("planDraw: from the centre adds one road", () => {
  const net = one();
  const n = junctionOf(net, "J1").scenario.approaches.length;
  const r = planDraw(net, [ll(O), go(O, 45, 80), go(O, 45, 160)]);
  assert.ok(!r.error, r.error);
  assert.equal(r.kind, "new-arm");
  assert.equal(junctionOf(r.network, "J1").scenario.approaches.length, n + 1);
  assert.ok(r.network.inflows[`J1:${r.arm}`] != null);
});

test("planDraw: ending on another junction's road end links the two roads", () => {
  const net = two(400);
  const eE = armEnd(junctionOf(net, "J1").scenario, "E");
  const wEnd = armEnd(junctionOf(net, "J2").scenario, "W");
  const r = planDraw(net, [ll(eE), go(eE, 90, 60), { lat: wEnd.lat, lon: wEnd.lon }]);
  assert.ok(!r.error, r.error);
  assert.ok(r.link, r.notes.join(" "));
  assert.ok(linkOfArm(r.network, "J1", "E"));
  assert.ok(linkOfArm(r.network, "J2", "W"));
  assert.equal(r.network.links.length, 1);
});

test("planDraw: drawing a loop onto the same junction keeps the end open and says so", () => {
  const net = one();
  const eN = armEnd(junctionOf(net, "J1").scenario, "N");
  const eE = armEnd(junctionOf(net, "J1").scenario, "E");
  const r = planDraw(net, [ll(eN), go(eN, 45, 60), { lat: eE.lat, lon: eE.lon }]);
  assert.ok(!r.error, r.error);
  assert.equal(r.link, null);
  assert.equal(r.network.links.length, 0);
  assert.ok(r.notes.length >= 1);
});

test("planDraw: ending on the middle of a road leaves the end open with a note", () => {
  const net = two(400);
  const j2 = junctionOf(net, "J2").scenario;
  const mid = go({ lat: j2.lat, lon: j2.lon }, 0, 60);   // on J2's north road
  const eE = armEnd(junctionOf(net, "J1").scenario, "E");
  const r = planDraw(net, [ll(eE), go(eE, 60, 80), mid]);
  assert.ok(!r.error, r.error);
  assert.equal(r.link, null);
  assert.match(r.notes.join(" "), /J2:N/);
});

test("planDraw: starting on an already linked road end is refused", () => {
  const net = two(400);
  const eE = armEnd(junctionOf(net, "J1").scenario, "E");
  const wEnd = armEnd(junctionOf(net, "J2").scenario, "W");
  const linked = planDraw(net, [ll(eE), { lat: wEnd.lat, lon: wEnd.lon }]).network;
  const e2 = armEnd(junctionOf(linked, "J1").scenario, "E");
  assert.match(planDraw(linked, [ll(e2), go(e2, 0, 80)]).error, /already linked/);
});

test("double-click duplicates collapse", () => {
  const p = ll(O);
  assert.equal(dedupeLatLons([p, p, go(O, 0, 1), go(O, 0, 50)]).length, 2);
});
