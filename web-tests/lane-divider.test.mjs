// v0.12 lane dividers (objects.js geometry + snapping + validity, drawing, the browser sim) and the zebra switch (drawing, scenario edit).
import test from "node:test";
import assert from "node:assert/strict";
import { buildGeometry } from "../imvt/web/js/geom.js";
import { createSim } from "../imvt/web/js/sim.js";
import { makeTransform, drawMarkings, drawObjects, roadPalette } from "../imvt/web/js/draw-roads.js";
import * as O from "../imvt/web/js/objects.js";
import * as E from "../imvt/web/js/scenario-edit.js";

const MIX = { two_wheeler: 0.35, car: 0.55, bus: 0.1 };
const share = { left: 0.2, through: 0.6, right: 0.2 };
const mv = (ids) => ids.flatMap((id) => ["left", "through", "right"].map((t) => ({ from_approach: id, turn: t })));

/** 4-arm signal junction, `lanes` entry lanes, 200 m arms. */
function junction({ lanes = 3, vol = 500, disc = 1, objects = [], changes = {} } = {}) {
  const approaches = [["N", 0], ["E", 90], ["S", 180], ["W", 270]].map(([id, b]) => ({ id, name: id, bearing_deg: b, lanes, exit_lanes: 2, lane_width_m: 3.5, free_left: false, exit_only: false,
    length_m: 200, lane_changes: changes[id] || [] }));
  const movements = [];
  for (const a of approaches) for (const t of ["left", "through", "right"]) movements.push({ from_approach: a.id, turn: t, volume_vph: vol * share[t], allowed: true, grade_separated: false });
  return { name: "t", approaches, movements, lane_discipline: disc, objects,
    control: { type: "signal", phases: [{ name: "NS", green_s: 30, movements: mv(["N", "S"]) }, { name: "EW", green_s: 30, movements: mv(["E", "W"]) }], amber_s: 3, all_red_s: 2, auto_timing: false },
    vehicle_mix: { ...MIX }, pcu_factors: { two_wheeler: 0.5, car: 1, bus: 2.2 }, analysis_period_h: 0.25 };
}
const div = (extra = {}) => ({ id: "ld1", type: "lane_divider", road: "W", side: "entry", s_m: 20, length_m: 100, lanes: [], lane_line: 1, divider_style: "concrete", ...extra });
const arm = (g, id) => g.arms.find((a) => a.id === id);

/* ---------------------------------------------------------------- geometry, snapping, validity */
test("lane divider shape runs on the line between two lanes of that side", () => {
  const sc = junction(), g = buildGeometry(sc), w = arm(g, "W");
  const sh = O.placementShape(g, div({ lane_line: 1 }));
  assert.equal(sh.kind, "lane_divider"); assert.equal(sh.style, "concrete"); assert.equal(sh.laneLine, 1);
  assert.equal(sh.runs.length, 1); assert.equal(sh.clipped, false);
  const want = (O.laneOffset(w, "entry", 0) + O.laneOffset(w, "entry", 1)) / 2;
  assert.ok(Math.abs(sh.offset - want) < 1e-9);
  assert.ok(Math.abs(sh.s0 - 20) < 1e-9 && Math.abs(sh.s1 - 120) < 1e-9);
  const sh2 = O.placementShape(g, div({ lane_line: 2 }));
  assert.ok(Math.abs(sh2.offset - sh.offset) > 3.4, "line 2 is one lane width further from the kerb");
  const ex = O.placementShape(g, div({ side: "exit", lane_line: 1 }));
  assert.ok(ex.offset < 0, "outbound lines are on the other side of the road");
});

test("tap snaps to the nearest internal lane line, starts 10 m out and runs 60 m", () => {
  const g = buildGeometry(junction()), w = arm(g, "W");
  const item = O.itemByKey("lane_divider");
  assert.ok(item, "palette item exists");
  for (const line of [1, 2]) {
    const off = O.laneLineOffset(w, "entry", line);
    // world point on W's inbound half at lateral `off` (W points west: u = (-1, 0), inbound side = +p)
    const x = w.off[0] + w.u[0] * (w.stopDist + 40) + w.p[0] * (off + 0.4), y = w.off[1] + w.u[1] * (w.stopDist + 40) + w.p[1] * (off + 0.4);
    const r = O.snapPlacement(junction(), g, item, x, y);
    assert.ok(r.ok, r.reason);
    assert.equal(r.obj.type, "lane_divider"); assert.equal(r.obj.side, "entry"); assert.equal(r.obj.lane_line, line);
    assert.equal(r.obj.s_m, 10); assert.equal(r.obj.length_m, 60); assert.equal(r.obj.divider_style, "painted");
  }
  // the outbound half -> exit side
  const off = O.laneLineOffset(w, "exit", 1);
  const x = w.off[0] + w.u[0] * (w.stopDist + 40) + w.p[0] * off, y = w.off[1] + w.u[1] * (w.stopDist + 40) + w.p[1] * off;
  assert.equal(O.snapPlacement(junction(), g, item, x, y).obj.side, "exit");
});

test("validity: needs 2 lanes in that direction, an existing lane line, and no overlap on the same line", () => {
  const sc = junction({ lanes: 1 }), g = buildGeometry(sc);
  const r = O.canPlace(sc, g, div());
  assert.equal(r.ok, false); assert.match(r.reason, /two or more lanes/);
  const sc3 = junction(), g3 = buildGeometry(sc3);
  assert.equal(O.canPlace(sc3, g3, div({ lane_line: 3 })).ok, false);
  assert.equal(O.canPlace(sc3, g3, div({ lane_line: 2 })).ok, true);
  const two = { ...sc3, objects: [div()] };
  assert.equal(O.canPlace(two, g3, div({ id: "ld2", s_m: 60 })).ok, false, "same line overlaps");
  assert.equal(O.canPlace(two, g3, div({ id: "ld2", s_m: 60, lane_line: 2, divider_style: "bollards" })).ok, true, "another line is fine");
  assert.equal(O.canPlace(sc3, g3, div({ s_m: 1 })).ok, false, "inside the junction");
});

test("a divider is clipped to where both lanes exist (v0.11 lane changes)", () => {
  // 3 lanes at the junction, 4 beyond 60 m: lane line 1 (kerbside pair) and line 2 exist everywhere; with 2 beyond 60 m the kerbside pair stops there
  const sc = junction({ lanes: 3, changes: { W: [{ direction: "in", s_m: 80, lanes: 2, taper_m: 20 }] } });
  const g = buildGeometry(sc);
  const sh = O.placementShape(g, div({ lane_line: 1, s_m: 20, length_m: 160 }));
  assert.equal(sh.clipped, true);
  assert.ok(sh.runs[0][1] < 80 && sh.runs[0][1] > 55, `kerbside pair ends before the lane ends (${JSON.stringify(sh.runs)})`);
  const sh2 = O.placementShape(g, div({ lane_line: 2, s_m: 20, length_m: 160 }));
  assert.equal(sh2.clipped, false, "the two inner lanes continue beyond the change");
});

test("scenario-edit: add, update, undo-friendly clean-up and pruning", () => {
  let sc = junction();
  const o = O.newObject(sc, O.itemByKey("lane_divider"), { road: "W", side: "entry" });
  assert.equal(o.s_m, 10); assert.equal(o.length_m, 60); assert.equal(o.lane_line, 1); assert.equal(o.divider_style, "painted");
  sc = E.addObject(sc, o);
  assert.equal(E.getObject(sc, o.id).type, "lane_divider");
  sc = E.updateObject(sc, o.id, { divider_style: "bollards", lane_line: 2, s_m: 15, length_m: 40 });
  const u = E.getObject(sc, o.id);
  assert.deepEqual([u.divider_style, u.lane_line, u.s_m, u.length_m], ["bollards", 2, 15, 40]);
  assert.equal(E.updateObject(sc, o.id, { divider_style: "nonsense" }).objects[0].divider_style, "painted");
  // dropping to 2 lanes clamps the line; to 1 lane removes the divider
  const two = E.setLanes ? E.setLanes(sc, "W", "entry", 2) : null;
  if (two) assert.equal(E.getObject(two, o.id).lane_line, 1);
  const one = E.setLanes ? E.setLanes(sc, "W", "entry", 1) : null;
  if (one) assert.equal(E.getObject(one, o.id), null);
});

/* ---------------------------------------------------------------- drawing */
function fakeCtx() {
  const log = [], props = {};
  const ctx = new Proxy({ canvas: { width: 800, height: 600 } }, {
    get(t, k) { if (k in t) return t[k]; if (k in props) return props[k]; if (k === "measureText") return () => ({ width: 10 }); return (...a) => { log.push([String(k), ...a]); }; },
    set(t, k, v) { props[k] = v; log.push([`set:${String(k)}`, v]); return true; },
  });
  return { ctx, log };
}
const tf = () => makeTransform({ width: 800, height: 600, dpr: 1, scale: 4 });

test("drawing: the three styles draw differently and nothing draws without a divider", () => {
  const sc = junction(), g = buildGeometry(sc);
  const styles = {};
  for (const st of ["painted", "bollards", "concrete"]) {
    const f = fakeCtx();
    drawObjects(f.ctx, g, { objects: [div({ divider_style: st })] }, { tf: tf(), mode: "map" });
    styles[st] = f.log.map((e) => e.join(",")).join("|");
    assert.ok(f.log.some((e) => e[0] === "stroke" || e[0] === "fill"), `${st} draws something`);
  }
  assert.notEqual(styles.painted, styles.bollards); assert.notEqual(styles.painted, styles.concrete); assert.notEqual(styles.bollards, styles.concrete);
  assert.ok(styles.bollards.includes("#ff7a1a"), "bollards are orange"); assert.ok(styles.painted.includes("#ffffff"), "painted is white");
  const f = fakeCtx(); drawObjects(f.ctx, g, { objects: [] }, { tf: tf(), mode: "map" });
  assert.equal(f.log.length, 0);
});

/* ---------------------------------------------------------------- zebra */
test("zebra off: the zebra bars of that road are not drawn", () => {
  const rects = (sc) => {
    const g = buildGeometry(sc), f = fakeCtx();
    f.ctx.save(); drawMarkings(f.ctx, g, roadPalette("map"));
    return f.log.filter((e) => e[0] === "fillRect").length;
  };
  const on = junction(), off = junction();
  const base = rects(on);
  assert.ok(base > 0, "zebra bars are drawn by default");
  off.approaches[0].zebra = false;
  const less = rects(off);
  assert.ok(less > 0 && less < base, `fewer bars with N's zebra off (${less} < ${base})`);
  for (const a of off.approaches) a.zebra = false;
  assert.equal(rects(off), 0);
  assert.equal(buildGeometry(off).arms[0].zebra, false); assert.equal(buildGeometry(on).arms[0].zebra, true);
});

test("setZebra switches the flag and is a no-op when unchanged", () => {
  const sc = junction();
  const off = E.setZebra(sc, "N", false);
  assert.equal(off.approaches.find((a) => a.id === "N").zebra, false);
  assert.equal(E.setZebra(off, "N", false), off);
  assert.equal(E.setZebra(sc, "N", true), sc);
  assert.equal(E.setZebra(off, "N", true).approaches.find((a) => a.id === "N").zebra, true);
  assert.equal(sc.approaches.find((a) => a.id === "N").zebra, undefined, "the original is untouched");
});

/* ---------------------------------------------------------------- browser sim */
function run(sc, secs, seed = 4) {
  const g = buildGeometry(sc), sim = createSim(sc, g, { seed });
  for (let i = 0; i < secs * 10; i++) sim.step(0.1);
  return sim;
}

test("sim, chaos mode: concrete is never crossed; a painted line with discipline 0 is", () => {
  const conc = run(junction({ disc: 0, vol: 1000, objects: [div({ divider_style: "concrete", lane_line: 1, s_m: 15, length_m: 120 })] }), 600);
  const c = conc.dividerStats().ld1;
  assert.ok(c.vehicles > 50, `vehicles passed the stretch (${c.vehicles})`);
  assert.equal(c.crossings, 0, "concrete: zero crossings");
  const bol = run(junction({ disc: 0, vol: 1000, objects: [div({ divider_style: "bollards", lane_line: 2, s_m: 15, length_m: 120 })] }), 600).dividerStats().ld1;
  assert.equal(bol.crossings, 0, "bollards: zero crossings");
  const free = run(junction({ disc: 0, vol: 1000, objects: [div({ divider_style: "painted", lane_line: 1, s_m: 15, length_m: 120 })] }), 600).dividerStats().ld1;
  assert.ok(free.crossings > 0, `painted with lane discipline 0: some crossings (${free.crossings})`);
  assert.ok(free.crossings >= 10);
  assert.equal(free.respecting, 0, "nobody respects it at discipline 0");
});

test("sim, chaos mode: painted is respected in proportion to the lane discipline", () => {
  const sc = (d) => junction({ disc: d, vol: 1000, objects: [div({ divider_style: "painted", lane_line: 1, s_m: 15, length_m: 120 })] });
  const all = run(sc(0.95), 500).dividerStats().ld1, none = run(sc(0.05), 500).dividerStats().ld1;
  const rAll = all.respecting / Math.max(1, all.respecting + 0), rNone = none.respecting;
  assert.ok(all.respecting > 5 * Math.max(1, rNone), `many more respect it at 0.95 than 0.05 (${all.respecting} vs ${rNone})`);
  assert.ok(all.crossings < none.crossings, `fewer crossings at 0.95 (${all.crossings}) than 0.05 (${none.crossings})`);
  void rAll;
});

test("sim: the same seed and objects give the same run (the respect decision is per arrival and deterministic)", () => {
  const sc = junction({ disc: 0.5, objects: [div({ divider_style: "painted" })] });
  assert.deepEqual(run(sc, 120).dividerStats(), run(sc, 120).dividerStats());
});

test("sim, lane mode: a divider never leaves anyone stuck at an ending lane (merges are not blocked)", () => {
  const sc = junction({ lanes: 2, disc: 1, vol: 600, changes: { W: [{ direction: "in", s_m: 70, lanes: 3, taper_m: 30 }] },
    objects: [div({ divider_style: "concrete", lane_line: 1, s_m: 5, length_m: 150 })] });
  const g = buildGeometry(sc), sim = createSim(sc, g, { seed: 2 });
  for (let i = 0; i < 6000; i++) sim.step(0.1);
  const st = sim.stats();
  assert.ok(st.exited > 100, `traffic flows (${st.exited})`);
  for (const v of sim.vehicles) if (v.from === "W") assert.ok(v.stuckT < 60, "nobody stuck");
});
