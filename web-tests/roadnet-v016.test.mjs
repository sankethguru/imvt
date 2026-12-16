import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as R from "../imvt/web/js/roadnet/index.js";
import { toXY } from "../imvt/web/js/geo.js";

const ORIGIN = { lat: 13.0, lon: 77.6 };
const draw = (...roads) => roads.reduce((d, r) => R.addRoad(d, r), R.emptyDrawing(ORIGIN));
const fixture = () => JSON.parse(readFileSync(new URL("./fixtures/drawn-interchange.json", import.meta.url), "utf8")).drawing;
const one = (id, points, lanes = 2) => ({ id, points, lanes_fwd: lanes, lanes_back: 0 });
const armsOf = (c) => c.network.junctions.map((j) => j.scenario.approaches.length);
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

/** A crossing whose south side is a divided road: two one-way carriageways that both meet the node. */
const divided = () => draw(
  { id: "H", points: [[-200, 0], [200, 0]] },
  { id: "N", points: [[0, 200], [0, 0]] },
  one("A", [[0, 0], [-4, -30], [-6, -60], [-6, -200]], 1),   // leaves the node
  one("B", [[6, -200], [6, -60], [4, -30], [0, 0]], 1),      // enters the node
);

test("v0.16 divided road: two opposite one-way carriageways are ONE two-way arm with a median", () => {
  const c = R.compileDrawing(divided());
  assert.ok(c.network, c.warnings.join(";"));
  assert.equal(c.junctions.length, 1);
  const sc = c.network.junctions[0].scenario;
  assert.equal(sc.approaches.length, 4, sc.approaches.map((a) => a.id).join());
  const s = sc.approaches.find((a) => a.bearing_deg > 150 && a.bearing_deg < 210);
  assert.equal(s.lanes, 1);       // the entering carriageway (B)
  assert.equal(s.exit_lanes, 1);  // the leaving carriageway (A)
  assert.ok(s.median_m > 0.5 && s.median_m < 12, `median ${s.median_m}`);
  assert.ok(s.shape.length >= 1);
  assert.deepEqual(sc.approaches.map((a) => a.id), ["N", "E", "S", "W"]);
  // routing: S is an entry arm with inflow and turns, and all 4 arms have movements
  assert.equal(c.network.inflows["J1:S"], 600);   // 1 entering lane x 600 veh/h
  assert.ok(c.network.turns["J1:S"]);
  assert.ok(sc.movements.some((m) => m.from_approach === "S" && m.turn === "through"));
  assert.equal(c.boundaries.filter((b) => b.entry).length, 4);
  assert.equal(c.boundaries.length, 5, "one boundary per carriageway end");
  assert.equal(c.boundaries.filter((b) => b.arm === "S").length, 2);
});

test("v0.16 divided road: carriageways that are far apart or not opposite stay separate arms", () => {
  const far = draw({ id: "H", points: [[-200, 0], [200, 0]] }, { id: "N", points: [[0, 200], [0, 0]] },
    one("A", [[0, 0], [-90, -20], [-90, -200]]), one("B", [[90, -200], [90, -20], [0, 0]]));
  assert.equal(armsOf(R.compileDrawing(far))[0], 5);
  const same = draw({ id: "H", points: [[-200, 0], [200, 0]] }, { id: "N", points: [[0, 200], [0, 0]] },
    one("A", [[0, 0], [-4, -30], [-6, -60], [-6, -200]]), one("B", [[0, 0], [4, -30], [6, -60], [6, -200]]));
  assert.equal(armsOf(R.compileDrawing(same))[0], 5, "both leaving: not a divided road");
});

test("v0.16 divided road between two junctions: one link, each end has one divided arm, flows route", () => {
  const d = draw(
    { id: "H1", points: [[-200, 0], [200, 0]] }, { id: "N", points: [[0, 200], [0, 0]] },
    one("A", [[0, 0], [-4, -30], [-6, -60], [-6, -240], [-4, -270], [0, -300]], 1), one("B", [[0, -300], [4, -270], [6, -240], [6, -60], [4, -30], [0, 0]], 1),
    { id: "H2", points: [[-200, -300], [200, -300]] }, { id: "S", points: [[0, -300], [0, -500]] },
  );
  const c = R.compileDrawing(d);
  assert.ok(c.network, c.warnings.join(";"));
  assert.equal(c.junctions.length, 2);
  assert.deepEqual(armsOf(c), [4, 4]);
  assert.equal(c.network.links.length, 1);
  const L = c.network.links[0];
  const j1 = c.network.junctions.find((j) => j.id === L.a.junction).scenario, j2 = c.network.junctions.find((j) => j.id === L.b.junction).scenario;
  assert.equal(j1.approaches.find((a) => a.id === L.a.arm).median_m > 0, true);
  assert.equal(j2.approaches.find((a) => a.id === L.b.arm).median_m > 0, true);
  // the entering carriageway of one end feeds the other: lanes there equal the exit lanes on this side
  assert.equal(j1.approaches.find((a) => a.id === L.a.arm).lanes, 1);
});

test("v0.16 ramps land before junctions: a merge 30 m from a junction slides to >= 60 m", () => {
  const d = draw(
    { id: "H", points: [[-250, 0], [250, 0]] }, { id: "V", points: [[0, -150], [0, 150]] },
    one("R", [[220, -90], [110, -25], [30, 0]], 1),
  );
  const c = R.compileDrawing(d);
  assert.ok(c.network, c.warnings.join(";"));
  const jn = c.junctions.find((j) => j.kind === "junction"), mg = c.junctions.find((j) => j.kind === "merge");
  assert.ok(jn && mg, c.junctions.map((j) => j.kind).join());
  const o = d.origin, g = (j) => toXY(o, j.lat, j.lon);
  assert.ok(dist(g(jn), g(mg)) >= 59.5, `merge is ${dist(g(jn), g(mg)).toFixed(1)} m from the junction`);
  // the input drawing is untouched; spaceRamps is idempotent
  assert.equal(d.roads.length, 3);
  const s = R.spaceRamps(d);
  assert.equal(R.spaceRamps(s), s);
  // already far enough: nothing moves
  const far = draw({ id: "H", points: [[-250, 0], [250, 0]] }, { id: "V", points: [[0, -150], [0, 150]] }, one("R", [[220, -90], [130, -25], [90, 0]], 1));
  assert.equal(R.spaceRamps(far), far);
});

test("v0.16 the interchange fixture still compiles, with no more arms per junction and every merge >= 60 m from a junction", () => {
  const d = fixture(), c = R.compileDrawing(d);
  assert.ok(c.network, c.warnings.join(";"));
  assert.ok(armsOf(c).every((n) => n <= 3));
  const kind = new Map(c.junctions.map((j) => [j.id, j.kind]));
  const arm = (j, id) => c.network.junctions.find((x) => x.id === j).scenario.approaches.find((x) => x.id === id);
  for (const L of c.network.links) {
    const ka = kind.get(L.a.junction), kb = kind.get(L.b.junction);
    if ((ka === "junction") === (kb === "junction")) continue;   // only a ramp node next to a real junction matters
    const len = arm(L.a.junction, L.a.arm).length_m + arm(L.b.junction, L.b.arm).length_m;
    assert.ok(len >= 59.5, `${L.a.junction}-${L.b.junction} is ${len} m`);
  }
});

test("v0.16 default control: 3+ arms = signal with automatic timing, 2 arms continuous, merge / diverge give way; the user can change it", () => {
  const cross = draw({ id: "H", points: [[-200, 0], [200, 0]] }, { id: "V", points: [[0, -150], [0, 150]] });
  const c = R.compileDrawing(cross);
  const j = c.junctions[0];
  assert.equal(j.control, "signal");
  assert.equal(j.controlAuto, true);
  const ctl = c.network.junctions[0].scenario.control;
  assert.equal(ctl.type, "signal");
  assert.equal(ctl.auto_timing, true);
  assert.ok(ctl.phases.length >= 2);
  const T = draw({ id: "H", points: [[-200, 0], [200, 0]] }, { id: "T", points: [[0, 150], [0, 0]] });
  assert.equal(R.compileDrawing(T).junctions[0].control, "signal");   // a ramp-free T is a 3-arm signal too
  const chosen = R.compileDrawing({ ...cross, junctions: { [j.key]: { control: "uncontrolled" } } });
  assert.equal(chosen.junctions[0].control, "uncontrolled");
  assert.equal(chosen.junctions[0].controlAuto, false);
  assert.equal(chosen.network.junctions[0].scenario.control.auto_timing, false);
  const m = R.compileDrawing(draw({ id: "H", points: [[-250, 0], [250, 0]] }, one("R", [[220, -60], [130, -15], [90, 0]], 1)));
  assert.equal(m.junctions[0].kind, "merge");
  assert.equal(m.junctions[0].control, "give_way");
  // a divided road that leaves 2 arms is continuous
  const two = draw({ id: "H", points: [[-200, 0], [0, 0]] }, one("A", [[0, 0], [-4, -30], [-6, -60], [-6, -200]]), one("B", [[6, -200], [6, -60], [4, -30], [0, 0]]));
  const c2 = R.compileDrawing(two);
  if (c2.network) assert.equal(c2.junctions[0].control, "uncontrolled");
});

test("v0.16 compiled arms carry the template defaults (zebra on, automatic corner radius, 3.5 m lanes)", () => {
  const c = R.compileDrawing(draw({ id: "H", points: [[-200, 0], [200, 0]] }, { id: "V", points: [[0, -150], [0, 150]] }));
  for (const a of c.network.junctions[0].scenario.approaches) {
    assert.equal(a.zebra, true);
    assert.equal(a.corner_radius_m, null);
    assert.equal(a.lane_width_m, 3.5);
    assert.equal(a.free_left, false);
  }
  const bears = c.network.junctions[0].scenario.approaches.map((a) => a.bearing_deg);
  assert.deepEqual(bears, [...bears].sort((a, b) => a - b), "arms run clockwise from north");
});

test("v0.16 per-road junction settings in the drawing are applied by compile and survive recompiles, edits elsewhere and road splits", () => {
  const cross = R.splitRoadsAtNodes(draw({ id: "H", points: [[-300, 0], [300, 0]] }, { id: "V", points: [[0, -250], [0, 250]] }));
  const c0 = R.compileDrawing(cross), j0 = c0.junctions[0];
  assert.deepEqual(Object.keys(j0.armRoads).sort(), ["E", "N", "S", "W"]);
  const nRoad = j0.armRoads.N;
  assert.equal(new Set(Object.values(j0.armRoads)).size, 4, "split roads: one id per arm");
  const ov = { free_left: true, zebra: false, corner_radius_m: 12, median_m: 3, kerb_lane_left_only: true, lane_changes: [{ s_m: 40, direction: "in", lanes: 2, taper_m: null }], grade_sep: "none" };
  const d1 = { ...cross, junctions: { [j0.key]: { arms: { [nRoad]: ov } } } };
  const arm = (c, id) => c.network.junctions[0].scenario.approaches.find((a) => a.id === id);
  const c1 = R.compileDrawing(d1);
  assert.equal(arm(c1, "N").free_left, true);
  assert.equal(arm(c1, "N").zebra, false);
  assert.equal(arm(c1, "N").corner_radius_m, 12);
  assert.equal(arm(c1, "N").median_m, 3);
  assert.equal(arm(c1, "N").lane_changes.length, 1);
  assert.equal(arm(c1, "E").free_left, false, "other arms keep the defaults");
  assert.equal(c1.junctions[0].control, "signal", "an override is not a control choice");
  assert.ok(c1.network.junctions[0].scenario.control.phases.every((p) => p.movements.every((m) => !(m.from_approach === "N" && m.turn === "left"))), "a free left has no signal");
  // an edit elsewhere (another road's speed) and a recompile with previous ids: still on
  const other = cross.roads.find((r) => r.id !== nRoad);
  const d2 = R.updateRoad(d1, other.id, { speed_kmh: 70 });
  const c2 = R.compileDrawing(d2, { previous: c1 });
  assert.equal(arm(c2, "N").free_left, true);
  assert.equal(arm(c2, "N").corner_radius_m, 12);
  // a new road that crosses the arm far from the junction cuts it: the setting stays on the piece at the junction
  const d3 = R.splitRoadsAtNodes(R.addRoad(d2, { id: "X", points: [[-120, 150], [120, 150]] }));
  const c3 = R.compileDrawing(d3, { previous: c2 });
  assert.ok(c3.network, c3.warnings.join(";"));
  const j3 = c3.junctions.find((j) => j.key === j0.key);
  assert.ok(j3, "the crossing is still there");
  const sc3 = c3.network.junctions.find((j) => j.id === j3.id).scenario;
  assert.equal(sc3.approaches.find((a) => a.id === "N").free_left, true);
  // user-chosen control and phases are kept
  const phases = [{ name: "NS", green_s: 40, movements: [{ from_approach: "N", turn: "through" }, { from_approach: "S", turn: "through" }] }];
  const d4 = { ...d1, junctions: { [j0.key]: { ...d1.junctions[j0.key], control: "signal", phases, amber_s: 4, auto_timing: false } } };
  const c4 = R.compileDrawing(d4), ctl = c4.network.junctions[0].scenario.control;
  assert.deepEqual(ctl.phases, phases);
  assert.equal(ctl.amber_s, 4);
  assert.equal(ctl.auto_timing, false);
  assert.equal(c4.junctions[0].needsSetup, false);
  // flyover through lanes are applied like the template does (through movement is grade separated)
  const d5 = { ...cross, junctions: { [j0.key]: { arms: { [nRoad]: { grade_sep: "flyover" } } } } };
  const sc5 = R.compileDrawing(d5).network.junctions[0].scenario;
  assert.equal(sc5.approaches.find((a) => a.id === "N").grade_sep, "flyover");
  assert.equal(sc5.movements.find((m) => m.from_approach === "N" && m.turn === "through").grade_separated, true);
  // the drawing survives a JSON round trip, and an old file without the field compiles the same as before
  assert.equal(JSON.stringify(R.compileDrawing(JSON.parse(JSON.stringify(d1))).network), JSON.stringify(c1.network));
  const old = JSON.parse(JSON.stringify(cross)); delete old.junctions;
  assert.ok(R.compileDrawing(old).network);
  // deleting a road drops its settings
  const gone = R.removeRoad(d1, nRoad);
  assert.equal(Object.keys((gone.junctions[j0.key] || {}).arms || {}).length, 0);
});
