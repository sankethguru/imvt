// v0.6: one-way carriageways, asymmetric two-way halves, underpasses (geometry, editing helpers and drawing).
import test from "node:test";
import assert from "node:assert/strict";
import { buildGeometry, entryOffset, exitOffset, laneSeparators, inTunnel, armPoint } from "../imvt/web/js/geom.js";
import { underpassShapes as underpassParts } from "../imvt/web/js/underpass.js";
import { oneWayChevrons } from "../imvt/web/js/oneway.js";
import * as E from "../imvt/web/js/scenario-edit.js";
import { makeTransform, drawRoads, drawUnderpass, drawVehicles, drawDeck, hasDecks, hasUnderpass, TUNNEL_ALPHA } from "../imvt/web/js/draw-roads.js";

const arm = (id, bearing, lanes, exit_lanes, extra = {}) => ({
  id, name: "", bearing_deg: bearing, lanes, exit_lanes, lane_width_m: 3.5, length_m: 120, median_m: 0, shape: [], exit_only: lanes === 0, ...extra,
});
function scen(arms) {
  const movements = [];
  for (const a of arms) if (a.lanes > 0) for (const t of ["left", "through", "right"]) movements.push({ from_approach: a.id, turn: t, volume_vph: 200, allowed: true, grade_separated: false });
  return { name: "t", approaches: arms, movements, control: { type: "uncontrolled", phases: [] }, vehicle_mix: { car: 1 } };
}
const get = (g, id) => g.arms.find((a) => a.id === id);

test("one-way entry road: one carriageway centred on the axis, kerbs symmetric, no centre line", () => {
  const g = buildGeometry(scen([arm("N", 0, 3, 0), arm("E", 90, 2, 2), arm("S", 180, 2, 2), arm("W", 270, 2, 2)]));
  const N = get(g, "N");
  assert.equal(N.oneWay, "entry");
  assert.equal(N.entry.length, 3);
  assert.equal(N.exit.length, 0);
  assert.ok(Math.abs(N.kerbPlus - 5.25) < 1e-9 && Math.abs(N.kerbMinus - 5.25) < 1e-9, `kerbs ${N.kerbPlus} ${N.kerbMinus}`);
  assert.equal(N.mh, 0);
  assert.equal(N.median, null);
  // lanes spread evenly across the width, lane 0 outermost on the inbound (+x for the north arm) side
  const xs = N.entry.map((l) => l.centre[1][0]);
  assert.deepEqual(xs.map((x) => +x.toFixed(6)), [3.5, 0, -3.5]);
  // mouth is symmetric about the axis
  assert.ok(Math.abs(N.mouth[0][0] + N.mouth[1][0]) < 1e-9 && Math.abs(N.mouth[1][0] - 5.25) < 1e-9);
  // stop lines tile the carriageway
  assert.ok(Math.abs(N.entry[0].stopLine[1][0] - 5.25) < 1e-9 && Math.abs(N.entry[2].stopLine[0][0] + 5.25) < 1e-9);
  assert.deepEqual(laneSeparators(N, "entry").map((x) => +x.toFixed(6)), [1.75, -1.75]);
  assert.equal(laneSeparators(N, "exit").length, 0);
  // movements from it start on its lanes
  const m = g.movements.find((q) => q.key === "N:through");
  assert.ok(Math.abs(m.path[0][0] - xs[m.entryLane]) < 1e-6);
  // nobody can exit to it
  assert.ok(!g.movements.some((q) => q.to === "N"));
});

test("exit-only road: single centred carriageway with the exit lanes spread evenly", () => {
  const g = buildGeometry(scen([arm("N", 0, 0, 2), arm("E", 90, 2, 2), arm("S", 180, 2, 2), arm("W", 270, 2, 2)]));
  const N = get(g, "N");
  assert.equal(N.oneWay, "exit");
  assert.equal(N.entry.length, 0);
  assert.deepEqual(N.exit.map((l) => +l.centre[0][0].toFixed(6)), [-1.75, 1.75]);
  assert.ok(Math.abs(N.kerbPlus - 3.5) < 1e-9 && Math.abs(N.kerbMinus - 3.5) < 1e-9);
  assert.ok(g.movements.some((q) => q.to === "N"), "traffic can still leave by it");
  // paths end on its (centred) lanes
  const end = g.movements.find((q) => q.to === "N");
  assert.ok(Math.abs(Math.abs(end.path[end.path.length - 1][0]) - 1.75) < 1e-6);
});

test("one-way roads on a rotated arm stay symmetric about their own axis", () => {
  const g = buildGeometry(scen([arm("A", 30, 2, 0), arm("B", 120, 2, 2), arm("C", 210, 2, 2), arm("D", 300, 0, 3)]));
  for (const a of g.arms.filter((x) => x.oneWay !== "both")) {
    const s = a.stopDist + 20;
    const l = armPoint(a, s, a.kerbMinus), r = armPoint(a, s, -a.kerbPlus);
    const mid = [(l[0] + r[0]) / 2, (l[1] + r[1]) / 2];
    const axis = armPoint(a, s, 0);
    assert.ok(Math.hypot(mid[0] - axis[0], mid[1] - axis[1]) < 1e-9);
  }
});

test("two-way road with unequal lanes: each half is sized by its own lane count", () => {
  const g = buildGeometry(scen([arm("N", 0, 3, 1), arm("E", 90, 2, 2), arm("S", 180, 2, 2), arm("W", 270, 2, 2)]));
  const N = get(g, "N");
  assert.equal(N.oneWay, "both");
  assert.ok(Math.abs(N.kerbPlus - (0.75 + 3 * 3.5)) < 1e-9, `inbound half ${N.kerbPlus}`);
  assert.ok(Math.abs(N.kerbMinus - (0.75 + 1 * 3.5)) < 1e-9, `outbound half ${N.kerbMinus}`);
  assert.equal(N.kerbOffset, N.kerbPlus);
  assert.ok(Math.abs(N.mouth[1][0] - N.kerbPlus) < 1e-9 && Math.abs(N.mouth[0][0] + N.kerbMinus) < 1e-9);
  assert.ok(Math.abs(entryOffset(N, 0) - (0.75 + 2.5 * 3.5)) < 1e-9 && Math.abs(exitOffset(N, 0) + (0.75 + 0.5 * 3.5)) < 1e-9);
});

test("underpass: through movement is marked with a tunnel range, cuttings and portals; flyover is unaffected", () => {
  const sc = scen([arm("N", 0, 3, 3, { grade_sep: "underpass", flyover: true }), arm("E", 90, 2, 2, { grade_sep: "flyover", flyover: true }), arm("S", 180, 3, 3, { grade_sep: "underpass", flyover: true }), arm("W", 270, 2, 2, { grade_sep: "flyover", flyover: true })]);
  const g = buildGeometry(sc);
  const nt = g.movements.find((m) => m.key === "N:through"), et = g.movements.find((m) => m.key === "E:through");
  assert.equal(nt.gradeSep, "underpass"); assert.ok(nt.gradeSeparated);
  assert.equal(et.gradeSep, "flyover"); assert.equal(et.tunnel, undefined);
  assert.deepEqual(nt.tunnel, [nt.stopS, nt.exitS]);
  assert.ok(nt.ramp[0] >= 40 && nt.ramp[0] <= 60 && nt.ramp[1] >= 40 && nt.ramp[1] <= 60, `ramp ${nt.ramp}`);
  const parts = underpassParts(nt);
  assert.equal(parts.cuttings.length, 2);
  for (const c of parts.cuttings) assert.ok(c.pts.length > 30 && c.portal.length === 2);
  assert.equal(underpassParts(et), null);
  assert.ok(Math.abs(parts.cuttings[1].half - parts.cuttings[0].half) < 1e-9 && Math.abs(parts.tunnel.half - 1.75) < 1e-9, "same width in and out");
  // the through lanes are the middle lane; at-grade turns keep the outer lanes
  assert.deepEqual(nt.lanes, [1]);
  assert.deepEqual(g.movements.find((m) => m.key === "N:left").lanes, [0]);
  assert.deepEqual(g.movements.find((m) => m.key === "N:right").lanes, [2]);
  // portal sits at the junction box edge: entry portal is at the stop line
  const [p0, p1] = parts.cuttings[0].portal;
  assert.ok(Math.abs((p0[1] + p1[1]) / 2 - get(g, "N").stopDist) < 0.5);
  // tunnel hit-test
  assert.ok(inTunnel(nt, (nt.tunnel[0] + nt.tunnel[1]) / 2) && !inTunnel(nt, nt.tunnel[0] - 5) && !inTunnel(et, 100));
  // no conflicts with the grade-separated movements
  assert.ok(!g.conflicts.some((c) => c.a === "N:through" || c.b === "N:through" || c.a === "E:through" || c.b === "E:through"));
});

test("underpass lanes with two lanes and both turns at grade fall back to the whole carriageway", () => {
  const sc = scen([arm("N", 0, 2, 2, { grade_sep: "underpass", flyover: true }), arm("E", 90, 2, 2), arm("S", 180, 2, 2, { grade_sep: "underpass", flyover: true }), arm("W", 270, 2, 2)]);
  const g = buildGeometry(sc);
  const nt = g.movements.find((m) => m.key === "N:through");
  assert.equal(nt.gradeSep, "underpass");
  assert.ok(nt.lanes.length >= 1);
});

test("grade_sep sync in scenario-edit: setGradeSep keeps flyover and the through movement in step", () => {
  let s = scen([arm("N", 0, 2, 2), arm("E", 90, 2, 2), arm("S", 180, 2, 2), arm("W", 270, 2, 2)]);
  for (const a of s.approaches) { a.flyover = false; a.grade_sep = "none"; }
  const th = (sc, id) => sc.movements.find((m) => m.from_approach === id && m.turn === "through");
  const u = E.setGradeSep(s, "N", "underpass");
  assert.notEqual(u, s);
  const nU = u.approaches.find((a) => a.id === "N");
  assert.equal(nU.grade_sep, "underpass"); assert.equal(nU.flyover, true); assert.equal(th(u, "N").grade_separated, true);
  assert.equal(s.approaches[0].grade_sep, "none", "input is not mutated");
  const f = E.setGradeSep(u, "N", "flyover");
  assert.equal(f.approaches[0].grade_sep, "flyover"); assert.equal(f.approaches[0].flyover, true); assert.equal(th(f, "N").grade_separated, true);
  const n = E.setGradeSep(f, "N", "none");
  assert.equal(n.approaches[0].grade_sep, "none"); assert.equal(n.approaches[0].flyover, false); assert.equal(th(n, "N").grade_separated, false);
  assert.equal(E.setGradeSep(n, "N", "none"), n, "no-op returns the same object");
  assert.equal(E.setGradeSep(n, "N", "bogus"), n);
  assert.equal(E.getGradeSep(nU), "underpass");
  // the legacy helper still works and keeps an underpass when asked to turn "on" again
  assert.equal(E.setFlyover(n, "N", true).approaches[0].grade_sep, "flyover");
  assert.equal(E.setFlyover(u, "N", true), u);
  assert.equal(E.setFlyover(u, "N", false).approaches[0].grade_sep, "none");
  // service roads carry the at-grade turns of an underpass road, as for a flyover
  const withSvc = E.addServiceRoad(u, "N", "both");
  const left = withSvc.movements.find((m) => m.from_approach === "N" && m.turn === "left");
  assert.equal(left.allowed, false);
  assert.equal(withSvc.approaches.filter((a) => a.role === "service").every((a) => a.grade_sep === "none"), true);
  assert.equal(E.setGradeSep(withSvc, withSvc.approaches.find((a) => a.role === "service").id, "underpass"), withSvc, "service roads cannot be grade separated");
});

test("old data with only flyover: true still draws a flyover and reads back as one", () => {
  const sc = scen([arm("N", 0, 2, 2, { flyover: true }), arm("E", 90, 2, 2), arm("S", 180, 2, 2, { flyover: true }), arm("W", 270, 2, 2)]);
  const g = buildGeometry(sc);
  assert.equal(g.movements.find((m) => m.key === "N:through").gradeSep, "flyover");
  assert.equal(E.getGradeSep(sc.approaches[0]), "flyover");
  const back = E.setGradeSep(sc, "N", "none");
  assert.equal(back.approaches[0].flyover, false);
  assert.ok(hasDecks(g) && !hasUnderpass(g));
});

test("going one-way clears grade separation (an exit-only road has no through lanes)", () => {
  let s = scen([arm("N", 0, 2, 2), arm("E", 90, 2, 2), arm("S", 180, 2, 2), arm("W", 270, 2, 2)]);
  s.approaches.forEach((a) => { a.flyover = false; a.grade_sep = "none"; });
  s = E.setGradeSep(s, "N", "underpass");
  const x = E.setOneWay(s, "N", "exit");
  assert.equal(x.approaches[0].grade_sep, "none");
  assert.equal(x.approaches[0].flyover, false);
  assert.equal(E.setGradeSep(x, "N", "underpass"), x);
  const e = E.setOneWay(s, "N", "entry");
  assert.equal(e.approaches[0].exit_lanes, 0);
  assert.equal(e.approaches[0].grade_sep, "underpass");
});

/* ---------------- drawing ---------------- */
function fakeCtx() {
  const log = [];
  const props = {};
  const ctx = new Proxy({ canvas: { width: 800, height: 600 } }, {
    get(t, k) {
      if (k in t) return t[k];
      if (k in props) return props[k];
      if (k === "createLinearGradient" || k === "createRadialGradient") return (...a) => { log.push([k, ...a]); return { addColorStop() {} }; };
      return (...a) => { log.push([String(k), ...a]); };
    },
    set(t, k, v) { props[k] = v; log.push([`set:${String(k)}`, v]); return true; },
  });
  return { ctx, log, count: (n) => log.filter((e) => e[0] === n).length };
}
const tf = () => makeTransform({ width: 800, height: 600, dpr: 1, scale: 4 });

test("one-way chevrons: every ~25 m per lane, pointing towards the junction (entry) or away from it (exit)", () => {
  const g = buildGeometry(scen([arm("N", 0, 2, 0), arm("E", 90, 2, 2), arm("S", 180, 0, 2), arm("W", 270, 2, 2)]));
  const N = get(g, "N"), S = get(g, "S"), E1 = get(g, "E");
  assert.deepEqual(oneWayChevrons(E1), []);
  const cn = oneWayChevrons(N);
  assert.ok(cn.length >= 6 && cn.length % 2 === 0);
  const sorted = [...new Set(cn.map((c) => c.s))].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i++) assert.ok(Math.abs(sorted[i] - sorted[i - 1] - 25) < 1e-6);
  assert.ok(cn.every((c) => Math.abs(Math.sin(c.angle) - -1) < 1e-6), "N entry chevrons point south (towards the junction)");
  const cs = oneWayChevrons(S);
  assert.ok(cs.every((c) => Math.abs(Math.sin(c.angle) - -1) < 1e-6), "S exit chevrons point away from the junction (south)");
  // drawn on the canvas as stroked chevrons
  const f = fakeCtx(); drawRoads(f.ctx, g, tf(), { mode: "map" });
  const f2 = fakeCtx(); drawRoads(f2.ctx, buildGeometry(scen([arm("N", 0, 2, 2), arm("E", 90, 2, 2), arm("S", 180, 2, 2), arm("W", 270, 2, 2)])), tf(), { mode: "map" });
  assert.ok(f.count("stroke") !== f2.count("stroke"));
});

test("underpass drawing: cuttings and portals drawn, no deck; vehicles in the tunnel at 45% opacity, under at-grade traffic", () => {
  const sc = scen([arm("N", 0, 3, 3, { grade_sep: "underpass", flyover: true }), arm("E", 90, 2, 2, { grade_sep: "flyover", flyover: true }), arm("S", 180, 3, 3, { grade_sep: "underpass", flyover: true }), arm("W", 270, 2, 2, { grade_sep: "flyover", flyover: true })]);
  const g = buildGeometry(sc);
  assert.ok(hasUnderpass(g) && hasDecks(g));
  const f = fakeCtx();
  assert.equal(drawUnderpass(f.ctx, g, { dark: true, asphalt: "#222", kerb: "#fff", lane: "#fff", cut: "#000", wall: "#000", wallEdge: "#fff", portal: "#000", hidden: "#fff" }), true);
  assert.ok(f.count("fill") > 20 && f.count("stroke") > 20);
  const d = fakeCtx(); drawDeck(d.ctx, g, tf(), { mode: "map" });
  // one deck for the E-W road (both directions share it), not the underpasses
  assert.equal(d.log.filter((e) => e[0] === "set:fillStyle" && e[1] === "rgba(0,0,0,.34)").length, 1);
  // vehicles
  const nt = g.movements.find((m) => m.key === "N:through");
  const mid = (nt.tunnel[0] + nt.tunnel[1]) / 2;
  const veh = (movement, s, gradeSeparated, type = "car") => ({ id: Math.random(), type, movement, s, x: 1, y: 2, angle: 0, length: 4, width: 1.8, gradeSeparated, v: 5, acc: 0, region: 1 });
  const inside = veh("N:through", mid, true), ramp = veh("N:through", nt.tunnel[0] - 20, true), atGrade = veh("N:left", 150, false), fly = veh("E:through", 150, true);
  const alphaLog = (opts) => {
    const c = fakeCtx(); drawVehicles(c.ctx, [atGrade, inside, ramp, fly], tf(), { mode: "map", geometry: g, ...opts });
    return c;
  };
  const all = alphaLog({});
  const alphas = all.log.filter((e) => e[0] === "set:globalAlpha").map((e) => e[1]);
  assert.ok(alphas.includes(TUNNEL_ALPHA), "tunnel vehicle at 45%");
  assert.equal(alphas.filter((a) => a === TUNNEL_ALPHA).length, 1, "only the vehicle inside the tunnel");
  // the underpass vehicles are drawn with the at-grade pass (so under any flyover deck), flyover traffic in the deck pass
  const ground = alphaLog({ gradeSeparated: false }), deck = alphaLog({ gradeSeparated: true });
  assert.equal(ground.count("translate"), 3);
  assert.equal(deck.count("translate"), 1);
  // the tunnel vehicle is drawn first (under) in the at-grade pass
  const firstAlpha = ground.log.findIndex((e) => e[0] === "set:globalAlpha" && e[1] === TUNNEL_ALPHA);
  const lastTranslate = ground.log.map((e, i) => (e[0] === "translate" ? i : -1)).filter((i) => i >= 0);
  assert.ok(firstAlpha < lastTranslate[lastTranslate.length - 1]);
});

test("flyover deck is centred on the road's centre line and shared by both directions; flyover paths ride the inner lanes", async () => {
  const { deckSpines } = await import("../imvt/web/js/deck.js");
  const sc = scen([arm("N", 0, 2, 2), arm("E", 90, 2, 2, { grade_sep: "flyover", flyover: true }), arm("S", 180, 2, 2), arm("W", 270, 2, 2, { grade_sep: "flyover", flyover: true })]);
  const g = buildGeometry(sc);
  const decks = deckSpines(g);
  assert.equal(decks.length, 1);
  const d = decks[0];
  assert.ok(d.spine.every((p) => Math.abs(p[1]) < 1e-6), "spine runs along the E-W axis");
  assert.ok(Math.abs(d.half - (3.5 + 0.3)) < 1e-9);
  // flyover vehicles stay on the deck: path offset (2.5 m) is inside the half width
  const et = g.movements.find((m) => m.key === "E:through");
  assert.ok(Math.abs(Math.abs(et.path[0][1]) - 2.5) < 1e-6 && et.deckLanes === 1);
  assert.ok(Math.abs(et.path[0][1]) < d.half);
});
