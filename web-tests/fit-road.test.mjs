// Fit to map road: the pure fit algorithm on a synthetic GeoJSON fixture (no network, no DOM).
import test from "node:test";
import assert from "node:assert/strict";
import * as E from "../imvt/web/js/scenario-edit.js";
import { fitRoadToMap, fitRoadsToMap, douglasPeucker, fitMessage, wayRays, FIT } from "../imvt/web/js/fit-road.js";
import { toLatLon, toXY } from "../imvt/web/js/geo.js";
import { buildGeometry } from "../imvt/web/js/geom.js";

const O = { lat: 12.9716, lon: 77.5946 };   // an arbitrary point; the fixture is synthetic
const feature = (pts, props = {}) => ({
  type: "Feature",
  properties: { name: "", highway: "secondary", oneway: false, bridge: false, tunnel: false, layer: 0, ...props },
  geometry: { type: "LineString", coordinates: pts.map(([x, y]) => { const r = toLatLon(O, x, y); return [+r.lon.toFixed(7), +r.lat.toFixed(7)]; }) },
});
const fc = (...features) => ({ type: "FeatureCollection", features });

function junction(bearings = [0, 90, 180, 270]) {
  const names = { 0: "N", 90: "E", 180: "S", 270: "W" };
  const approaches = bearings.map((b, i) => ({ id: names[b] || `A${i}`, name: "", bearing_deg: b, lanes: 2, exit_lanes: 2, lane_width_m: 3.5, free_left: false, exit_only: false, median_m: 0, length_m: 120 }));
  const movements = [], phases = [];
  for (const a of approaches) {
    const refs = [];
    for (const t of ["left", "through", "right"]) { movements.push({ from_approach: a.id, turn: t, volume_vph: 300, allowed: true, grade_separated: false, volume_source: "estimated" }); refs.push({ from_approach: a.id, turn: t }); }
    phases.push({ name: a.id, green_s: 30, movements: refs });
  }
  return { name: "t", lat: O.lat, lon: O.lon, approaches, movements, control: { type: "signal", phases }, vehicle_mix: {}, objects: [] };
}
const arm = (s, id) => s.approaches.find((a) => a.id === id);
const endOf = (s, id) => { const g = buildGeometry(s).arms.find((a) => a.id === id); return E.exactEnd(arm(s, id), g.stopDist); };

// a way leaving the centre northwards and curving right (east) at a 120 m radius
const curved = [];
for (let a = 0; a <= 60; a += 4) { const t = (a * Math.PI) / 180; curved.push([120 - 120 * Math.cos(t), 120 * Math.sin(t)]); }

test("douglasPeucker keeps ends, drops collinear points, respects tolerance", () => {
  const line = [[0, 0], [10, 0.2], [20, -0.1], [30, 0], [40, 10]];
  assert.deepEqual(douglasPeucker(line, 1.5), [[0, 0], [30, 0], [40, 10]]);
  assert.equal(douglasPeucker(line, 0.01).length, 5);
  assert.deepEqual(douglasPeucker([[0, 0], [1, 1]], 1), [[0, 0], [1, 1]]);
});

test("fit: a curved way gives a curved road within 1.5 m of the way (<= 12 points, bearing = first leg)", () => {
  const s = junction();
  const way = feature(curved, { name: "Ring Rd", highway: "primary" });
  const r = fitRoadToMap(s, "N", fc(way));
  assert.ok(r.changed && r.results[0].ok, JSON.stringify(r.results));
  const a = arm(r.scenario, "N");
  assert.ok(a.shape.length >= 2 && a.shape.length <= 12, `shape points ${a.shape.length}`);
  const first = a.shape[0];
  assert.ok(Math.abs(a.bearing_deg - (Math.atan2(first[0], first[1]) * 180) / Math.PI) < 0.05, "bearing_deg is the first leg");
  assert.ok(a.bearing_deg > 0 && a.bearing_deg < 12, `bearing ${a.bearing_deg}`);
  assert.deepEqual(a.attach_offset_m || [0, 0], [0, 0], "the way starts at the centre: the joining point stays");
  // every breakpoint lies within 1.5 m (+rounding) of the real way
  const wayPts = curved;
  const distToWay = (p) => { let best = Infinity; for (let i = 0; i < wayPts.length - 1; i++) { const [x1, y1] = wayPts[i], [x2, y2] = wayPts[i + 1], dx = x2 - x1, dy = y2 - y1, t = Math.max(0, Math.min(1, ((p[0] - x1) * dx + (p[1] - y1) * dy) / (dx * dx + dy * dy))); best = Math.min(best, Math.hypot(p[0] - x1 - t * dx, p[1] - y1 - t * dy)); } return best; };
  for (const p of a.shape.slice(0, -1)) assert.ok(distToWay(p) < 1.6, `breakpoint ${p} is ${distToWay(p)} m off the way`);
  assert.ok(a.length_m >= 100 && a.length_m <= 125, `length follows the way up to the road's old length: ${a.length_m}`);
  assert.equal(E.validateModel(r.scenario).length, 0);
  assert.match(fitMessage(r.results), /^Aligned N to the map road \(bearing \d+(\.\d)?°\)$/);
});

test("fit: an off-centre way moves the joining point (> 5 m) and a straight way sets bearing and length", () => {
  const s = junction();
  // north-bound way 8 m east of the centre, 3 degrees off north, straight
  const b = (3 * Math.PI) / 180;
  const pts = [[8, 0], [8 + Math.sin(b) * 300, Math.cos(b) * 300]];
  const r = fitRoadToMap(s, "N", fc(feature(pts)));
  assert.ok(r.results[0].ok && r.results[0].moved);
  const a = arm(r.scenario, "N");
  assert.deepEqual(a.shape || [], [], "a straight way stays a straight road");
  assert.ok(Math.abs(a.attach_offset_m[0] - 8) < 0.1 && Math.abs(a.attach_offset_m[1]) < 0.1, `offset ${a.attach_offset_m}`);
  assert.ok(Math.abs(a.bearing_deg - 3) < 0.05, `bearing ${a.bearing_deg}`);
  // the road's end lies on the way
  const e = endOf(r.scenario, "N");
  const t = ((e[0] - 8) * Math.sin(b) + e[1] * Math.cos(b));
  assert.ok(Math.hypot(e[0] - 8 - Math.sin(b) * t, e[1] - Math.cos(b) * t) < 0.05, "end on the way line");
  // within 5 m: the joining point stays put
  const near = fitRoadToMap(s, "N", fc(feature([[3, 0], [3, 300]])));
  assert.deepEqual(arm(near.scenario, "N").attach_offset_m || [0, 0], [0, 0]);
  assert.ok(Math.abs(arm(near.scenario, "N").bearing_deg - (Math.atan2(3, 132) * 180) / Math.PI) < 1.5);
});

test("fit: no match (only a crossing street, a way beyond 35 degrees, or a far way) leaves the scenario alone", () => {
  const s = junction();
  const ew = feature([[-200, 0], [200, 0]]);
  const r = fitRoadToMap(s, "N", fc(ew));
  assert.equal(r.scenario, s);
  assert.equal(r.results[0].reason, "no_match");
  assert.equal(fitMessage(r.results), "No map road found near N");
  assert.equal(fitRoadToMap(s, "N", fc(feature([[0, 0], [100, 100]]))).changed, false, "45 degrees off");
  assert.equal(fitRoadToMap(s, "N", fc(feature([[60, 0], [60, 300]]))).changed, false, "60 m from the joining point");
  assert.equal(fitRoadToMap(s, "N", fc()).changed, false);
  assert.equal(fitRoadToMap(s, "N", null).changed, false);
  assert.equal(fitRoadToMap({ ...s, lat: null, lon: null }, "N", fc(ew)).results[0].reason, "no_location");
});

test("fit: prefers the same name / class and the closer way; ignores the opposite direction", () => {
  const s = junction();
  s.approaches[0].name = "Main St";
  const a = feature([[0, 0], [10, 200]], { name: "Lane", highway: "residential" });
  const b = feature([[0, 0], [-10, 200]], { name: "Main St", highway: "secondary" });
  const r = fitRoadToMap(s, "N", fc(a, b));
  assert.ok(arm(r.scenario, "N").bearing_deg > 350, "took Main St (bearing about -2.9 deg)");
  // highway option
  const s2 = junction();
  const r2 = fitRoadToMap(s2, "N", fc(a, b), { highway: "residential" });
  assert.ok(arm(r2.scenario, "N").bearing_deg > 1 && arm(r2.scenario, "N").bearing_deg < 10);
  // a north-south way through the centre offers a ray to the north and one to the south; N takes the north one
  const through = feature([[2, -200], [2, 200]]);
  const rays = wayRays([{ key: "0.0", pts: [[2, -200], [2, 200]], props: {} }], [0, 0]);
  assert.equal(rays.length, 2);
  const r3 = fitRoadToMap(s, "N", fc(through));
  const e = endOf(r3.scenario, "N");
  assert.ok(e[1] > 100, "north end");
});

test("fit all: each way serves one road; N and S share one through way; unmatched roads are reported", () => {
  const s = junction();
  const ns = feature([[1, -300], [1, 300]], { name: "Spine", highway: "primary" });
  const r = fitRoadsToMap(s, fc(ns));
  const byId = Object.fromEntries(r.results.map((x) => [x.id, x]));
  assert.ok(byId.N.ok && byId.S.ok);
  assert.equal(byId.E.reason, "no_match");
  assert.equal(byId.W.reason, "no_match");
  assert.ok(endOf(r.scenario, "N")[1] > 100 && endOf(r.scenario, "S")[1] < -100);
  assert.match(fitMessage(r.results, { all: true }), /^Aligned 2 roads to the map; no map road found for E, W$/);
  assert.equal(E.validateModel(r.scenario).length, 0);
  // services follow their main road (not fitted themselves)
  const withSvc = E.addServiceRoad(junction(), "N", "right");
  const rs = fitRoadsToMap(withSvc, fc(feature([[0, 0], [20, 200]])));
  assert.equal(rs.results.find((x) => x.id === "NR"), undefined, "service roads are not fitted directly");
  assert.ok(Math.abs(arm(rs.scenario, "NR").bearing_deg - arm(rs.scenario, "N").bearing_deg) < 1, "the service road follows");
});

test("fit: a way that would crowd another road is rejected; undo is a plain scenario swap", () => {
  const s = junction([0, 20, 180, 270]);   // N and a road 20 degrees away
  const r = fitRoadToMap(s, "N", fc(feature([[0, 0], [-5, 200]])), {});
  assert.ok(r.changed, "fits away from the neighbour");
  const crowd = fitRoadToMap(junction([0, 20, 180, 270]), "N", fc(feature([[0, 0], [20, 200]])));   // bearing about 5.7 deg: only 14.3 deg from the road at 20
  assert.equal(crowd.changed, false);
  assert.equal(crowd.results[0].reason, "rejected");
  assert.match(fitMessage(crowd.results), /too close/);
  assert.equal(s.approaches[0].bearing_deg, 0, "input never mutated");
});

test("fit: short ways are extended to the minimum road length; far points stay inside the model limits", () => {
  const s = junction();
  const r = fitRoadToMap(s, "N", fc(feature([[0, 0], [0, 30], [4, 45]])));
  assert.ok(r.changed);
  assert.ok(arm(r.scenario, "N").length_m >= 40);
  assert.equal(E.validateModel(r.scenario).length, 0);
  const long = fitRoadToMap({ ...junction(), approaches: junction().approaches.map((a) => ({ ...a, length_m: 400 })) }, "N", fc(feature(curved.map(([x, y]) => [x * 3, y * 3]))));
  assert.ok(long.changed);
  assert.ok(arm(long.scenario, "N").shape.length <= 12);
  assert.equal(E.validateModel(long.scenario).length, 0);
});

test("fit constants match the spec", () => {
  assert.equal(FIT.maxOffAxisDeg, 35); assert.equal(FIT.dpTolM, 1.5); assert.equal(FIT.maxPoints, 12); assert.equal(FIT.offsetThresholdM, 5);
  const [x, y] = toXY(O, O.lat + 0.0001, O.lon);
  assert.ok(Math.abs(x) < 1e-9 && Math.abs(y - 11.1) < 0.1);
});
