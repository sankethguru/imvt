import test from "node:test";
import assert from "node:assert/strict";
import { buildGeometry, pathLength } from "../imvt/web/js/geom.js";
import * as O from "../imvt/web/js/objects.js";

const MIX = { two_wheeler: 0.5, car: 0.21, auto: 0.1, taxi: 0.04, bus: 0.04, truck: 0.03, bicycle: 0.03 };
function junction({ median = 0, lanesN = 2, shapeN = null } = {}) {
  const all = [["N", 0], ["E", 90], ["S", 180], ["W", 270]];
  const approaches = all.map(([id, b]) => ({ id, name: id, bearing_deg: b, lanes: id === "N" ? lanesN : 2, exit_lanes: 2, lane_width_m: 3.5, free_left: false, exit_only: false,
    median_m: id === "N" ? median : 0, length_m: 120, shape: id === "N" && shapeN ? shapeN : [] }));
  const movements = [];
  for (const a of approaches) for (const t of ["left", "through", "right"]) movements.push({ from_approach: a.id, turn: t, volume_vph: 300, allowed: true, grade_separated: false });
  const phases = approaches.map((a) => ({ name: a.id, green_s: 30, movements: ["left", "through", "right"].map((t) => ({ from_approach: a.id, turn: t })) }));
  return { name: "t", approaches, movements, vehicle_mix: { ...MIX }, objects: [], control: { type: "signal", phases, amber_s: 3, all_red_s: 2 } };
}
const arm = (g, id) => g.arms.find((a) => a.id === id);
const stop = (extra = {}) => ({ id: "bs1", type: "bus_stop", road: "N", side: "entry", s_m: 25, length_m: 0, lanes: [], stop_kind: "kerbside", ...extra });

test("kerbside bus stop on N entry: on the kerb lane, east side, 25 m from the stop line", () => {
  const s = junction(), g = buildGeometry(s), n = arm(g, "N");
  const sh = O.placementShape(g, stop());
  assert.equal(sh.kind, "bus_stop"); assert.equal(sh.roadId, "N"); assert.equal(sh.side, "entry"); assert.deepEqual(sh.lanes, [0]);
  assert.equal(sh.forward, -1);
  assert.ok(Math.abs(sh.sCentre - 25) < 1e-9);
  assert.ok(Math.abs(sh.s0 - 18) < 1e-9 && Math.abs(sh.s1 - 32) < 1e-9);
  // N points north; inbound side (left-hand traffic) is east; stop sits above the stop line
  for (const [x, y] of sh.path) { assert.ok(x > 0 && x < n.kerbPlus + 0.01); assert.ok(y > n.stopDist + 17.9 && y < n.stopDist + 32.1); }
  assert.ok(Math.abs(pathLength(sh.path) - 14) < 0.01);
  // shelter outside the kerb
  assert.ok(sh.shelter.x > n.kerbPlus);
  // travel order is toward the junction (decreasing y)
  assert.ok(sh.travelPath[0][1] > sh.travelPath.at(-1)[1]);
  assert.ok(sh.path[0][1] < sh.path.at(-1)[1]);
});

test("exit-side stop mirrors to the west of N and travels away", () => {
  const g = buildGeometry(junction());
  const sh = O.placementShape(g, stop({ side: "exit" }));
  assert.equal(sh.forward, 1);
  assert.ok(sh.path.every(([x]) => x < 0));
  assert.ok(sh.shelter.x < -arm(g, "N").kerbMinus);
  assert.ok(sh.travelPath[0][1] < sh.travelPath.at(-1)[1]);
});

test("bus bay: 30 m footprint, indentation beyond the kerb with tapers, needs straight kerb", () => {
  const s = junction(), g = buildGeometry(s), n = arm(g, "N");
  const bay = stop({ stop_kind: "bay", s_m: 40 });
  const sh = O.placementShape(g, bay);
  assert.equal(sh.bay, true);
  assert.ok(Math.abs(sh.s1 - sh.s0 - 30) < 1e-9);
  const xs = sh.bayPolygon.map((p) => p[0]);
  assert.ok(Math.max(...xs) > n.kerbPlus + 2.9 && Math.min(...xs) >= n.kerbPlus - 1e-6);
  assert.deepEqual(O.canPlace(s, g, bay), { ok: true, reason: "" });
  // curved kerb: a road that bends hard right after 40 m
  const curved = junction({ shapeN: [[0, 50], [40, 80], [90, 90], [150, 80]] });
  const gc = buildGeometry(curved);
  const r = O.canPlace(curved, gc, { ...bay, s_m: 45 });
  assert.equal(r.ok, false); assert.match(r.reason, /30 m of straight kerb/);
  assert.equal(O.placementShape(gc, bay).path.length >= 2, true);
});

test("validity: inside the junction, beyond the end, no lanes on that side", () => {
  const s = junction(), g = buildGeometry(s);
  assert.equal(O.canPlace(s, g, stop({ s_m: 5 })).reason, "Inside the junction");
  assert.equal(O.canPlace(s, g, stop({ s_m: 118 })).reason, "Beyond the end of the road");
  assert.equal(O.canPlace(s, g, stop({ s_m: 60 })).ok, true);
  const oneway = junction(); oneway.approaches[0].exit_lanes = 0;
  const g2 = buildGeometry(oneway);
  assert.match(O.canPlace(oneway, g2, stop({ side: "exit" })).reason, /no outbound lanes/);
  assert.equal(O.canPlace(s, g, stop({ road: "Z" })).ok, false);
});

test("stops overlap check and ignoreId", () => {
  const s = junction(); s.objects = [stop()];
  const g = buildGeometry(s);
  assert.match(O.canPlace(s, g, stop({ id: "bs2", s_m: 30 })).reason, /Overlaps another bus stop/);
  assert.equal(O.canPlace(s, g, stop({ id: "bs2", s_m: 50 })).ok, true);
  assert.equal(O.canPlace(s, g, stop({ id: "bs2", s_m: 30, side: "exit" })).ok, true);
  assert.equal(O.canPlace(s, g, stop({ s_m: 26 }), { ignoreId: "bs1" }).ok, true);
});

test("barricade closes kerbside lanes over [s, s+len]; taper upstream; cannot close every lane", () => {
  const s = junction({ lanesN: 3 }), g = buildGeometry(s), n = arm(g, "N");
  const b = { id: "bar1", type: "barricade", road: "N", side: "entry", s_m: 20, length_m: 40, lanes: [0] };
  const sh = O.placementShape(g, b);
  assert.deepEqual(sh.lanes, [0]); assert.equal(sh.s0, 20); assert.equal(sh.s1, 60);
  assert.ok(Math.abs(pathLength(sh.path) - 40) < 0.01);
  const w = n.laneWidth;
  const xs = sh.polygon.map((p) => p[0]);
  assert.ok(Math.abs(Math.max(...xs) - n.kerbPlus) < 1e-6);
  assert.ok(Math.abs(Math.max(...xs) - Math.min(...xs) - w) < 1e-6);
  // taper begins 30 m further out than the closure end on the entry side
  const tp = sh.taper[0];
  assert.ok(Math.abs(tp[0][1] - (n.stopDist + 90)) < 1e-6 && Math.abs(tp[1][1] - (n.stopDist + 60)) < 1e-6);
  assert.deepEqual(O.canPlace(s, g, b), { ok: true, reason: "" });
  assert.equal(O.canPlace(s, g, { ...b, lanes: [0, 1, 2] }).reason, "Leave at least one lane open");
  assert.equal(O.canPlace(s, g, { ...b, lanes: [] }).reason, "Pick at least one lane");
  assert.equal(O.canPlace(s, g, { ...b, lanes: [3] }).reason, "That lane does not exist here");
  assert.equal(O.canPlace(s, g, { ...b, length_m: 3 }).ok, false);
  assert.equal(O.canPlace(s, g, { ...b, s_m: 100, length_m: 40 }).reason, "Beyond the end of the road");
  assert.equal(sh.openLanes, 2);
  // two lanes close the two outer ones
  const sh2 = O.placementShape(g, { ...b, lanes: [0, 1] });
  assert.ok(Math.abs(Math.max(...sh2.polygon.map((p) => p[0])) - Math.min(...sh2.polygon.map((p) => p[0])) - 2 * w) < 1e-6);
});

test("exit-side barricade taper is upstream (towards the junction)", () => {
  const g = buildGeometry(junction({ lanesN: 3 })), n = arm(g, "N");
  const sh = O.placementShape(g, { id: "b", type: "barricade", road: "N", side: "exit", s_m: 50, length_m: 20, lanes: [0] });
  assert.ok(sh.polygon.every(([x]) => x < 0));
  assert.ok(Math.abs(sh.taper[0][0][1] - (n.stopDist + 20)) < 1e-6);
});

test("median barrier needs a two-way road; sits on the centre line", () => {
  const s = junction({ median: 3 }), g = buildGeometry(s);
  const mb = { id: "mb1", type: "median_barrier", road: "N", side: "entry", s_m: 15, length_m: 30, lanes: [] };
  const sh = O.placementShape(g, mb);
  assert.ok(sh.path.every(([x]) => Math.abs(x) < 1e-9));
  assert.deepEqual(O.canPlace(s, g, mb), { ok: true, reason: "" });
  const ow = junction(); ow.approaches[0].exit_lanes = 0;
  assert.match(O.canPlace(ow, buildGeometry(ow), mb).reason, /two-way/);
});

test("kerb railing runs just outside the kerb; speed breaker spans all lanes of the side", () => {
  const s = junction(), g = buildGeometry(s), n = arm(g, "N");
  const kr = O.placementShape(g, { id: "kr1", type: "kerb_railing", road: "N", side: "entry", s_m: 10, length_m: 25, lanes: [] });
  assert.ok(kr.path.every(([x]) => x > n.kerbPlus && x < n.kerbPlus + 0.6));
  const sb = O.placementShape(g, { id: "sb1", type: "speed_breaker", road: "N", side: "entry", s_m: 60, length_m: 0, lanes: [], speed_kmh: 15 });
  assert.deepEqual(sb.lanes, [0, 1]);
  assert.deepEqual(sb.zone, [50, 70]);
  assert.ok(Math.abs(Math.abs(sb.across[1][0] - sb.across[0][0]) - 7) < 1e-6);
  assert.equal(sb.speedKmh, 15);
  const sbx = O.placementShape(g, { id: "sb2", type: "speed_breaker", road: "N", side: "exit", s_m: 60, length_m: 0, lanes: [] });
  assert.ok(sbx.polygon.every(([x]) => x < 0));
});

test("snapToRoad picks the road, side and lane under the cursor", () => {
  const g = buildGeometry(junction()), n = arm(g, "N");
  const kerbLane = n.kerbPlus - 1.75;
  const a = O.snapToRoad(g, kerbLane, n.stopDist + 25);
  assert.equal(a.arm.id, "N"); assert.equal(a.side, "entry"); assert.equal(a.lane, 0); assert.ok(Math.abs(a.s - 25) < 1e-6);
  const b = O.snapToRoad(g, -(n.kerbMinus - 1.75), n.stopDist + 25);
  assert.equal(b.side, "exit"); assert.equal(b.lane, 0);
  const inner = O.snapToRoad(g, n.mh + 1.75, n.stopDist + 25);
  assert.equal(inner.lane, 1);
  const e = O.snapToRoad(g, n.stopDist + 40, -(n.kerbMinus - 1));   // east arm, exit side is south of it in a left-hand road
  assert.equal(e.arm.id, "E");
  assert.equal(O.snapToRoad(g, 60, 60), null);   // open space between N and E
});

test("snapPlacement: ghost candidates, reasons, barricade lane count, drag stretch, move along", () => {
  const s = junction({ lanesN: 3 }), g = buildGeometry(s), n = arm(g, "N");
  const x = n.kerbPlus - 1.75;
  const p = O.snapPlacement(s, g, O.itemByKey("bus_stop"), x, n.stopDist + 25);
  assert.equal(p.ok, true); assert.equal(p.obj.road, "N"); assert.equal(p.obj.s_m, 25); assert.equal(p.obj.stop_kind, "kerbside");
  assert.equal(p.obj.stop_share.bus, 1);
  const bad = O.snapPlacement(s, g, O.itemByKey("bus_stop"), x, n.stopDist + 1);
  assert.equal(bad.ok, false); assert.equal(bad.reason, "Inside the junction");
  const none = O.snapPlacement(s, g, O.itemByKey("bus_stop"), 70, 70);
  assert.equal(none.obj, null); assert.match(none.reason, /road/);
  const bar = O.snapPlacement(s, g, { ...O.itemByKey("barricade"), laneCount: 2 }, x, n.stopDist + 10);
  assert.deepEqual(bar.obj.lanes, [0, 1]);
  const st = O.stretchObject(s, g, bar.obj, x, n.stopDist + 10, x, n.stopDist + 50);
  assert.equal(st.obj.s_m, 10); assert.equal(st.obj.length_m, 40); assert.equal(st.ok, true);
  const rev = O.stretchObject(s, g, bar.obj, x, n.stopDist + 50, x, n.stopDist + 10);
  assert.equal(rev.obj.s_m, 10); assert.equal(rev.obj.length_m, 40);
  const mv = O.moveAlong(s, g, { ...p.obj }, x, n.stopDist + 70, 0);
  assert.equal(mv.obj.s_m, 70);
  // ids unique
  s.objects = [p.obj];
  assert.notEqual(O.snapPlacement(s, g, O.itemByKey("bus_stop"), x, n.stopDist + 60).obj.id, p.obj.id);
});

test("hitObject finds thin and wide objects", () => {
  const s = junction(); s.objects = [stop(), { id: "kr1", type: "kerb_railing", road: "N", side: "exit", s_m: 50, length_m: 20, lanes: [] }];
  const g = buildGeometry(s), n = arm(g, "N");
  assert.equal(O.hitObject(g, s, n.kerbPlus - 1.75, n.stopDist + 25).id, "bs1");
  assert.equal(O.hitObject(g, s, -n.kerbMinus - 0.25, n.stopDist + 60).id, "kr1");
  assert.equal(O.hitObject(g, s, 0, n.stopDist + 100), null);
});

test("works on curved roads: path follows the road", () => {
  const s = junction({ shapeN: [[0, 40], [30, 90], [60, 130]] });
  const g = buildGeometry(s);
  const sh = O.placementShape(g, { id: "b", type: "barricade", road: "N", side: "entry", s_m: 60, length_m: 40, lanes: [0] });
  assert.ok(sh.path.length > 3);
  assert.ok(Math.abs(pathLength(sh.path) - 40) < 1.5);
  assert.ok(sh.path.at(-1)[0] > sh.path[0][0]);
});

test("describeObject and catalogue", () => {
  assert.equal(O.describeObject(stop()), "Bus stop on N, 25 m from the stop line");
  assert.equal(O.CATALOGUE.length, 3);
  assert.deepEqual(O.CATALOGUE.map((c) => c.cat), ["Transit", "Barriers", "Signs"]);
  assert.equal(O.objectName({ type: "bus_stop", stop_kind: "bay" }), "Bus bay");
});

test("drawObjects draws every type on a fake context without throwing, honours layers and the ghost tint", async () => {
  const { drawObjects, makeTransform } = await import("../imvt/web/js/draw-roads.js");
  const s = junction({ lanesN: 3, median: 3 });
  s.objects = [stop(), stop({ id: "bay1", stop_kind: "bay", s_m: 70, side: "exit" }),
    { id: "bar1", type: "barricade", road: "S", side: "entry", s_m: 20, length_m: 40, lanes: [0] },
    { id: "mb1", type: "median_barrier", road: "N", side: "entry", s_m: 15, length_m: 30, lanes: [] },
    { id: "kr1", type: "kerb_railing", road: "E", side: "entry", s_m: 10, length_m: 25, lanes: [] },
    { id: "sb1", type: "speed_breaker", road: "W", side: "entry", s_m: 60, length_m: 0, lanes: [], speed_kmh: 15 }];
  const g = buildGeometry(s);
  const mk = () => { const log = []; const ctx = new Proxy({ canvas: { width: 800, height: 600 } }, { get(t, k) { if (k in t) return t[k]; if (k === "measureText") return () => ({ width: 5 }); return (...a) => { log.push(String(k)); }; }, set(t, k, v) { log.push(`set:${String(k)}`); return true; } }); return { ctx, log }; };
  const tf = makeTransform({ width: 800, height: 600, dpr: 1, scale: 6 });
  const all = mk(); drawObjects(all.ctx, g, s, { tf, mode: "map", time: 3 });
  assert.ok(all.log.includes("fill") && all.log.includes("stroke") && all.log.includes("clip"));
  const live = mk(); drawObjects(live.ctx, g, s, { tf, mode: "map", layer: "live", time: 3 });
  assert.ok(live.log.length > 0 && live.log.length < all.log.length / 3);
  const stat = mk(); drawObjects(stat.ctx, g, s, { tf, layer: "static" });
  assert.ok(stat.log.length < all.log.length);
  for (const ok of [true, false]) { const gh = mk(); drawObjects(gh.ctx, g, { objects: [s.objects[2]] }, { tf, ghost: { ok } }); assert.ok(gh.log.includes("setLineDash")); }
  const none = mk(); drawObjects(none.ctx, g, { objects: [] }, { tf }); assert.equal(none.log.length, 0);
  const unknown = mk(); drawObjects(unknown.ctx, g, { objects: [{ ...stop(), road: "ZZ" }] }, { tf }); assert.equal(unknown.log.length, 0);
});
