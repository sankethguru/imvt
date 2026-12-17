import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as NE from "../imvt/web/js/network-edit.js";
import { toLatLon } from "../imvt/web/js/geo.js";
import { buildGeometry } from "../imvt/web/js/geom.js";
import { planPenNetwork, addRoadJunction } from "../imvt/web/js/pen-junction.js";
import { convertDrawing, loneRoads, isDrawing } from "../imvt/web/js/roadnet/convert.js";
import { armLevels, topLevel } from "../imvt/web/js/road-levels.js";

const tmpl = JSON.parse(readFileSync(new URL("./ui-template4.json", import.meta.url)));
const fx = JSON.parse(readFileSync(new URL("./fixtures/drawn-interchange.json", import.meta.url), "utf8"));
const O = { lat: 12.9716, lon: 77.5946 };
const mk = () => NE.scenarioToNetwork({ ...JSON.parse(JSON.stringify(tmpl)), ...O });
const ll = (x, y) => toLatLon(O, x, y);

test("a flyover that meets nothing at its level is a 2-arm 'road' pseudo-junction carrying its shape and level", () => {
  const net = mk();
  const r = planPenNetwork(net, [ll(-300, 300), ll(-100, 335), ll(300, 300)], { template: tmpl, startLevel: "flyover", endLevel: "flyover" });
  assert.equal(r.error, undefined);
  assert.equal(r.kind, "road");
  assert.deepEqual(r.created, []);
  assert.equal(r.network.junctions.length, 2);
  const j = NE.junctionOf(r.network, r.junction);
  assert.equal(j.kind, "road");
  assert.match(j.id, /^R\d+$/);
  const sc = j.scenario;
  assert.equal(sc.approaches.length, 2);
  assert.equal(sc.control.type, "uncontrolled");
  assert.ok(sc.approaches.every((a) => a.zebra === false && armLevels(a).from === "flyover" && armLevels(a).to === "flyover" && topLevel(a) === "flyover"));
  assert.ok(sc.movements.length === 2 && sc.movements.every((m) => m.turn === "through"), "traffic runs straight through, both directions");
  assert.deepEqual(Object.keys(r.network.inflows).filter((k) => k.startsWith(j.id)).length, 2, "an entry volume at each end of a two-way road");
  // the two arms leave the box in opposite directions and together span (about) the drawn length
  const g = buildGeometry(sc);
  const span = g.arms.reduce((a, x) => a + x.length + x.stopDist, 0);
  assert.ok(span > 580 && span < 700, `span ${span}`);
  // the original junction is untouched
  assert.equal(NE.junctionOf(r.network, "J1").scenario.approaches.length, 4);
});

test("one-way lone road: an entry only at the start; ground road is plain", () => {
  const res = addRoadJunction(mk(), [[-250, 200], [250, 200]].map(([x, y]) => [x, y]), { template: tmpl, o: O, lanes_fwd: 2, lanes_back: 0, level: "ground" });
  assert.equal(res.error, undefined);
  const keys = Object.keys(res.network.inflows).filter((k) => k.startsWith(res.id));
  assert.equal(keys.length, 1);
  const a = NE.junctionOf(res.network, res.id).scenario.approaches;
  assert.equal(a.filter((x) => x.exit_only).length, 1);
});

test("a road that is too short is refused", () => {
  const r = planPenNetwork(mk(), [ll(-300, 300), ll(-260, 300)], { template: tmpl });
  assert.match(r.error, /too short/);
});

test("roads do not count toward the 16-junction cap: 16 junctions + 8 roads fit, a 17th junction does not", () => {
  let net = mk();
  const sc = NE.junctionOf(net, "J1").scenario;
  for (let i = 2; i <= 16; i++) { const s = JSON.parse(JSON.stringify(sc)); s.lat += 0.01 * i; net = NE.addJunction(net, s).network; }
  assert.equal(net.junctions.length, 16);
  assert.ok(NE.addJunction(net, sc).error, "17th junction refused");
  for (let i = 0; i < 8; i++) {
    const r = addRoadJunction(net, [[-250, 4000 + i * 60], [250, 4000 + i * 60]], { template: tmpl, o: O });
    assert.equal(r.error, undefined);
    net = r.network;
  }
  assert.equal(net.junctions.length, 24);
  assert.equal(NE.realJunctions(net).length, 16);
  assert.ok(addRoadJunction(net, [[-250, 5000], [250, 5000]], { template: tmpl, o: O }).error, "25th entry refused");
  assert.equal(NE.normalizeNetwork(net).junctions.length, 24, "kind survives a normalise");
  assert.equal(NE.normalizeNetwork(net).junctions.filter(NE.isRoadJ).length, 8);
});

test("old Draw roads file: the drawing converts once into ordinary template junctions", () => {
  assert.equal(isDrawing(fx.drawing), true);
  const res = convertDrawing(fx.drawing, { template: tmpl, previous: fx.baseline });
  assert.equal(res.roads, 0, "every fixture road meets another at its level");
  assert.equal(res.junctions, 9);
  assert.ok(res.network.junctions.every((j) => !j.kind));
  assert.ok(res.network.junctions.every((j) => Number.isFinite(j.scenario.lat)));
  // levels survive on the arms
  const lv = res.network.junctions.flatMap((j) => j.scenario.approaches.map((a) => armLevels(a)));
  assert.ok(lv.some((l) => l.from === "flyover") && lv.some((l) => l.from === "ground"));
  assert.doesNotThrow(() => NE.normalizeNetwork(res.network));
});

test("lone roads of a drawing become 'road' pseudo-junctions that keep level / level_to", () => {
  const road = (id, points, o = {}) => ({ id, name: "", points, level: "ground", level_to: null, lanes_fwd: 2, lanes_back: 2, speed_kmh: 50, median_m: 0, lane_width_m: 3.5, ...o });
  const d = { version: 1, origin: fx.drawing.origin, junctions: {}, turns: {}, inflows: { "B:start": 350 },
    roads: [road("A", [[0, 0], [200, 40], [400, 0]], { level: "flyover" }), road("B", [[0, 300], [300, 300]], { lanes_back: 0, lanes_fwd: 1 }), road("C", [[0, 600], [300, 600]], { level: "ground", level_to: "flyover" })] };
  assert.equal(loneRoads(d).length, 3);
  const res = convertDrawing(d, { template: tmpl });
  assert.equal(res.roads, 3);
  assert.equal(res.junctions, 0);
  const js = res.network.junctions;
  assert.deepEqual(js.map((j) => j.kind), ["road", "road", "road"]);
  assert.ok(js[0].scenario.approaches.every((a) => armLevels(a).from === "flyover" && armLevels(a).to === "flyover"));
  assert.equal(res.network.inflows["R2:W"], 350, "the drawn inflow of the one-way road is kept");
  const ramp = js[2].scenario.approaches.map((a) => armLevels(a));
  assert.ok(ramp.some((l) => l.from !== l.to), "a ramp keeps level_to");
  // a drawing with a junction and a lone flyover: both
  const mixed = { ...fx.drawing, roads: [...fx.drawing.roads, road("Z", [[-2000, -2000], [-1500, -2000]], { level: "flyover" })] };
  const m = convertDrawing(mixed, { template: tmpl });
  assert.equal(m.roads, 1);
  assert.equal(m.junctions, 9);
  assert.equal(NE.realJunctions(m.network).length, 9);
});

test("a file without a drawing (v2 / bare scenario) loads unchanged", () => {
  const net = mk();
  const obj = NE.normalizeNetworkImport({ version: 2, baseline: net, proposed: null });
  assert.equal(obj.baseline.junctions.length, 1);
  assert.equal(isDrawing(undefined), false);
  assert.equal(isDrawing({ roads: [] }), false);
});
