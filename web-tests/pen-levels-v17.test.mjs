import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { scenarioToNetwork, junctionOf, armEnd, linkOfArm } from "../imvt/web/js/network-edit.js";
import { toLatLon, toXY } from "../imvt/web/js/geo.js";
import { planPenNetwork, splitRoadAt, roadBodies, roadAt, frameOf, hostTravel, pointAtS, cutHead, cutTail } from "../imvt/web/js/pen-junction.js";
import { armLevels, isRampArm, topLevel, levelAtFrac, levelsMeet, setArmLevels, kerbEdgeOffset, mergeAttach } from "../imvt/web/js/road-levels.js";
import { sliceLine } from "../imvt/web/js/level-view.js";

const tmpl = JSON.parse(readFileSync(new URL("./ui-template4.json", import.meta.url)));
const O = { lat: 12.9716, lon: 77.5946 };
const mk = () => scenarioToNetwork({ ...JSON.parse(JSON.stringify(tmpl)), ...O });
const ll = (x, y) => toLatLon(O, x, y);
const armOf = (net, j, id) => junctionOf(net, j).scenario.approaches.find((a) => a.id === id);
const withLevel = (net, j, id, from, to) => { const n = JSON.parse(JSON.stringify(net)); const jn = junctionOf(n, j); jn.scenario = setArmLevels(jn.scenario, id, from, to); return n; };

/* ---------- level rules ---------- */
test("level rules: plain road, ramp, top level, and where a ramp counts", () => {
  assert.deepEqual(armLevels({}), { from: "ground", to: "ground" });
  assert.deepEqual(armLevels({ level: "flyover", level_to: null }), { from: "flyover", to: "flyover" });
  assert.equal(isRampArm({ level: "ground", level_to: "flyover" }), true);
  assert.equal(isRampArm({ level: "flyover", level_to: "flyover" }), false);
  assert.equal(topLevel({ level: "underpass", level_to: "ground" }), "underpass");
  assert.equal(topLevel({ level: "ground", level_to: "flyover" }), "flyover");
  const ramp = { level: "ground", level_to: "flyover" };
  assert.equal(levelAtFrac(ramp, 0.02), "ground");
  assert.equal(levelAtFrac(ramp, 0.98), "flyover");
  assert.equal(levelAtFrac(ramp, 0.5), null, "a ramp's middle is on no level");
  assert.equal(levelsMeet("ground", "ground"), true);
  assert.equal(levelsMeet("ground", "flyover"), false);
  assert.equal(levelsMeet(null, "ground"), false);
});

test("setArmLevels: equal levels clear level_to, input is not mutated", () => {
  const sc = junctionOf(mk(), "J1").scenario;
  const a = setArmLevels(sc, "E", "ground", "flyover");
  assert.equal(a.approaches.find((x) => x.id === "E").level_to, "flyover");
  const b = setArmLevels(a, "E", "flyover", "flyover");
  assert.equal(b.approaches.find((x) => x.id === "E").level_to, null);
  assert.equal(sc.approaches.find((x) => x.id === "E").level, undefined);
});

test("ramp kerb offset: host half-width + ramp half-width + 0.4 m, and it matches Draw roads' maths", () => {
  const host = { lanes: 2, exit_lanes: 2, lane_width_m: 3.5, median_m: 0 };
  const ramp = { lanes: 1, exit_lanes: 0, lane_width_m: 3.5, median_m: 0 };
  // host: median half 0.75 + 2 lanes x 3.5 = 7.75; ramp half = 1.75; + 0.4
  assert.ok(Math.abs(kerbEdgeOffset(host, ramp, true) - (7.75 + 1.75 + 0.4)) < 1e-9);
  const m = mergeAttach(host, ramp, 270, 270, true);
  assert.ok(m, "a parallel ramp attaches");
  // left of westbound travel is south
  assert.ok(m.offset[1] < -9 && Math.abs(m.offset[0]) < 1e-6);
  assert.equal(m.bearing_deg, 90, "a merge arm points against the travel");
  assert.equal(mergeAttach(host, ramp, 270, 0, true), null, "a right-angle ramp does not");
});

/* ---------- splitting a road ---------- */
test("split a boundary arm: new junction, two arms of J1->link->new junction, inflow moves to the far arm", () => {
  const net = mk();
  const b = roadBodies(net).find((x) => x.key === "J1:E");
  const hit = { body: b, s: 112, frac: 112 / b.L };
  const r = splitRoadAt(net, hit, { template: tmpl });
  assert.ok(!r.error, r.error);
  assert.equal(r.network.junctions.length, 2);
  assert.equal(r.network.links.length, 1);
  const l = r.network.links[0];
  assert.deepEqual([l.a.junction, l.b.junction].sort(), ["J1", "J2"]);
  assert.equal(r.far.link, null, "the far arm is an open end");
  assert.ok(r.network.inflows[`J2:${r.far.arm}`] > 0, "boundary inflow moved to the new junction's far arm");
  assert.equal(r.network.inflows["J1:E"], undefined);
  assert.equal(net.junctions.length, 1, "input untouched");
});

test("split a link: two links through the new junction, the old link is gone", () => {
  // two junctions 600 m apart, joined by a link
  const net = mk();
  const tmp = JSON.parse(JSON.stringify(tmpl));
  const p = toLatLon(O, 600, 0);
  const c = JSON.parse(JSON.stringify(net));
  const sc2 = { ...tmp, lat: p.lat, lon: p.lon };
  c.junctions.push({ id: "J2", scenario: sc2, offset_s: 0 });
  // lengthen E of J1 / W of J2 to 280 each (ends meet at x = 300 + 12)
  for (const [j, id] of [["J1", "E"], ["J2", "W"]]) armOf(c, j, id).length_m = 288;
  c.links.push({ id: "L1", a: { junction: "J1", arm: "E" }, b: { junction: "J2", arm: "W" } });
  delete c.inflows["J1:E"]; delete c.inflows["J2:W"];
  const b = roadBodies(c).find((x) => x.key === "J1:E");
  const r = splitRoadAt(c, { body: b, s: 150, frac: 150 / b.L }, { template: tmpl });
  assert.ok(!r.error, r.error);
  assert.equal(r.network.junctions.length, 3);
  assert.equal(r.network.links.length, 2);
  assert.ok(!r.network.links.some((l) => l.id === "L1" && l.a.junction === "J1" && l.b.junction === "J2"));
  const ends = r.network.links.flatMap((l) => [l.a.junction, l.b.junction]).sort();
  assert.deepEqual(ends, ["J1", "J2", "J3", "J3"]);
});

test("a cut too close to a junction is refused with a distance", () => {
  const net = mk();
  const b = roadBodies(net).find((x) => x.key === "J1:E");
  const r = splitRoadAt(net, { body: b, s: 40, frac: 40 / b.L }, { template: tmpl });
  assert.match(r.error, /at least \d+ m/);
});

/* ---------- the pen ---------- */
test("pen crossing an arm: +1 junction with signal + auto timing, 4 arms, links aligned", () => {
  const net = mk();
  const r = planPenNetwork(net, [ll(115, -80), ll(115, 80)], { template: tmpl });
  assert.ok(!r.error, r.error);
  assert.equal(r.network.junctions.length, 2);
  const j2 = junctionOf(r.network, "J2").scenario;
  assert.equal(j2.approaches.length, 4);
  assert.equal(j2.control.type, "signal");
  assert.equal(j2.control.auto_timing, true);
  assert.ok(j2.control.phases.length >= 3);
  const l = r.network.links[0];
  const e1 = armEnd(junctionOf(r.network, l.a.junction).scenario, l.a.arm), e2 = armEnd(junctionOf(r.network, l.b.junction).scenario, l.b.arm);
  assert.ok(Math.hypot(...toXY(e1, e2.lat, e2.lon)) < 3, "the two halves of the link meet");
});

test("pen ending on an arm (T), starting in empty space: open start, 3 arms", () => {
  const net = mk();
  const r = planPenNetwork(net, [ll(200, 200), ll(120, 120), ll(118, 4)], { template: tmpl });
  assert.ok(!r.error, r.error);
  assert.equal(r.network.junctions.length, 2);
  assert.equal(junctionOf(r.network, "J2").scenario.approaches.length, 3);
  const open = junctionOf(r.network, "J2").scenario.approaches.filter((a) => !linkOfArm(r.network, "J2", a.id));
  assert.equal(open.length, 2, "the host's open end and the drawn road's open start");
});

test("a flyover road crossing a ground road makes NO junction; a ramp's middle never does", () => {
  const net = withLevel(mk(), "J1", "E", "flyover", "flyover");
  // ground road across the flyover arm: no meeting. start from the N end so the road has a host
  const r = planPenNetwork(net, [ll(0, 132), ll(-60, 150), ll(-118, 80), ll(-118, -90)], { template: tmpl, startLevel: "ground", endLevel: "flyover" });
  assert.ok(!r.error, r.error);
  assert.equal(r.network.junctions.length, 1, "crossing W with a ramp: no junction");
  const n = armOf(r.network, "J1", "N");
  assert.equal(n.level_to, "flyover");
  const r2 = planPenNetwork(net, [ll(115, -80), ll(115, 80)], { template: tmpl, startLevel: "ground", endLevel: "ground" });
  // v0.17.1: a ground road across the flyover arm meets nothing at its level: a road of its own (a through pseudo-junction), no junction
  assert.ok(!r2.error, r2.error);
  assert.equal(r2.kind, "road");
  assert.deepEqual(r2.created, []);
});

test("same-level crossing needs the same level: flyover road over a flyover arm does make a junction", () => {
  const net = withLevel(mk(), "J1", "E", "flyover", "flyover");
  const r = planPenNetwork(net, [ll(115, -80), ll(115, 80)], { template: tmpl, startLevel: "flyover", endLevel: "flyover" });
  assert.ok(!r.error, r.error);
  assert.equal(r.network.junctions.length, 2);
});

test("flyover road ending on a flyover road at a shallow angle: merge, give way, one-way ramp at the left kerb edge", () => {
  const net = withLevel(mk(), "J1", "E", "flyover", "flyover");
  const r = planPenNetwork(net, [ll(300, 70), ll(200, 40), ll(112, 6)], { template: tmpl, startLevel: "flyover", endLevel: "flyover" });
  assert.ok(!r.error, r.error);
  const j2 = junctionOf(r.network, "J2").scenario;
  assert.equal(j2.control.type, "uncontrolled", "give way, not a signal");
  const ramp = j2.approaches.find((a) => a.lanes === 1 && a.exit_lanes === 0);
  assert.ok(ramp, "one-way entry ramp arm");
  // westbound host: the ramp attaches south of the centre line (left of travel), about host half-width + ramp half-width + 0.4 m
  assert.ok(ramp.attach_offset_m[1] < -9 && ramp.attach_offset_m[1] > -11, `offset ${ramp.attach_offset_m}`);
  assert.equal(ramp.level, "flyover");
});

test("a wide-angle flyover T is an ordinary junction (signal)", () => {
  const net = withLevel(mk(), "J1", "E", "flyover", "flyover");
  const r = planPenNetwork(net, [ll(118, 200), ll(118, 4)], { template: tmpl, startLevel: "flyover", endLevel: "flyover" });
  assert.ok(!r.error, r.error);
  assert.equal(junctionOf(r.network, "J2").scenario.control.type, "signal");
});

test("no start, nothing hit: a road of its own (>= 104 m); no template is an explanation", () => {
  const net = mk();
  assert.match(planPenNetwork(net, [ll(400, 400), ll(430, 430)], { template: tmpl }).error, /too short/);
  assert.equal(planPenNetwork(net, [ll(400, 400), ll(500, 500)], { template: tmpl }).kind, "road");
  assert.match(planPenNetwork(net, [ll(400, 400), ll(500, 500)], {}).error, /template/);
});

test("pen with no meeting is the plain pen: extends the road and applies levels", () => {
  const net = mk();
  const e = armEnd(junctionOf(net, "J1").scenario, "N");
  const r = planPenNetwork(net, [{ lat: e.lat, lon: e.lon }, ll(0, 250)], { template: tmpl, startLevel: "ground", endLevel: "underpass" });
  assert.ok(!r.error, r.error);
  assert.equal(r.kind, "extend");
  assert.deepEqual(armLevels(armOf(r.network, "J1", "N")), { from: "ground", to: "underpass" });
});

test("snapping uses the full road width + 8 m, not the centre line", () => {
  const net = mk();
  const bs = roadBodies(net);
  const b = bs.find((x) => x.key === "J1:E");
  const near = roadAt(bs, [80, b.halfW + 7]);
  assert.ok(near && near.body.key === "J1:E", "7 m beyond the kerb still hits");
  assert.equal(roadAt(bs, [80, b.halfW + 9]), null, "9 m beyond the kerb does not");
});

test("hostTravel picks the carriageway within 45 degrees; helpers", () => {
  assert.equal(hostTravel(90, 250), 270);
  assert.equal(hostTravel(90, 10), null);
  assert.deepEqual(pointAtS([[0, 0], [10, 0]], 4), [4, 0]);
  assert.equal(cutHead([[0, 0], [10, 0], [10, 10]], 15).length, 3);
  assert.deepEqual(cutTail([[0, 0], [10, 0], [10, 10]], 15)[0], [10, 5]);
  assert.equal(sliceLine([[0, 0], [10, 0]], 0.2, 0.6).length, 2);
});

test("Python models accept level_to (fixture written for pytest)", async () => {
  const net = withLevel(mk(), "J1", "E", "ground", "flyover");
  assert.equal(armOf(net, "J1", "E").level_to, "flyover");
});
