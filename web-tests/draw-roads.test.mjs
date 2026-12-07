import test from "node:test";
import assert from "node:assert/strict";
import { buildGeometry } from "../imvt/web/js/geom.js";
import { createSim } from "../imvt/web/js/sim.js";
import {
  roadPalette, makeTransform, applyTransform, toPx, drawRoads, drawAsphalt, drawMarkings, drawDeck, drawSignals, drawVehicles, drawHeat,
  laneStates, hasDecks, armFar, fadeArmEnds,
} from "../imvt/web/js/draw-roads.js";

/** A 2D context stand-in that records every call and property assignment. */
function fakeCtx(w = 800, h = 600) {
  const log = [];
  const props = {};
  const ctx = new Proxy({ canvas: { width: w, height: h } }, {
    get(t, k) {
      if (k in t) return t[k];
      if (k in props) return props[k];
      if (k === "createLinearGradient" || k === "createRadialGradient") return (...a) => { log.push([k, ...a]); return { addColorStop() {} }; };
      if (k === "measureText") return () => ({ width: 10 });
      return (...a) => { log.push([String(k), ...a]); };
    },
    set(t, k, v) { props[k] = v; log.push([`set:${String(k)}`, v]); return true; },
  });
  return { ctx, log, props, count: (n) => log.filter((e) => e[0] === n).length, fills: () => log.filter((e) => e[0] === "set:fillStyle").map((e) => e[1]) };
}

const MIX = { two_wheeler: 0.55, car: 0.25, auto: 0.10, bus: 0.04, truck: 0.03, bicycle: 0.03 };
function junction({ arms = 4, median = 0, type = "signal", freeLeft = false, flyover = false } = {}) {
  const all = [["N", 0], ["E", 90], ["S", 180], ["W", 270]];
  const use = arms === 3 ? [all[0], all[1], all[3]] : all;
  const approaches = use.map(([id, b]) => ({ id, name: id, bearing_deg: b, lanes: 2, exit_lanes: 2, lane_width_m: 3.5, free_left: freeLeft && id === "W", exit_only: false, median_m: id === "N" ? median : 0, length_m: 120 }));
  const movements = [];
  for (const a of approaches) for (const t of ["left", "through", "right"]) {
    movements.push({ from_approach: a.id, turn: t, volume_vph: 300, allowed: true, grade_separated: flyover && a.id === "N" && t === "through" });
  }
  const phases = approaches.map((a) => ({ name: a.id, green_s: 30, movements: ["left", "through", "right"].map((t) => ({ from_approach: a.id, turn: t })) }));
  return { name: "t", approaches, movements, vehicle_mix: { ...MIX },
    control: { type, phases: type === "signal" ? phases : [], amber_s: 3, all_red_s: 2, inscribed_diameter_m: 40, circulating_lanes: 2 } };
}
const tfFor = (w = 800, h = 600, scale = 4) => makeTransform({ width: w, height: h, dpr: 1, scale });

test("makeTransform / applyTransform / toPx map metres to pixels with y flipped", () => {
  const tf = makeTransform({ width: 800, height: 600, dpr: 2, scale: 5, cx: 10, cy: -4 });
  assert.deepEqual(toPx(tf, 10, -4), [400, 300]);          // the centre point lands mid-canvas
  assert.deepEqual(toPx(tf, 11, -3), [405, 295]);          // +x right, +y up
  const f = fakeCtx(); applyTransform(f.ctx, tf);
  assert.deepEqual(f.log[0], ["setTransform", 5, 0, 0, -5, tf.ox, tf.oy]);
});

test("palettes: map has no ground, dark/light are opaque", () => {
  assert.equal(roadPalette("map").ground, null);
  assert.ok(roadPalette("dark").ground && roadPalette("light").ground);
  for (const m of ["dark", "light", "map"]) for (const k of ["asphalt", "kerb", "lane", "stop", "island", "shadow"]) assert.ok(roadPalette(m)[k], `${m}.${k}`);
});

test("drawRoads smoke: 4-arm signal junction records road drawing and balances save/restore", () => {
  const g = buildGeometry(junction());
  const f = fakeCtx();
  drawRoads(f.ctx, g, tfFor(), { mode: "dark" });
  assert.ok(f.count("fill") >= 5, "4 asphalt arms + junction box");
  assert.ok(f.count("fillRect") >= 20, "ground + zebra crossings");
  assert.ok(f.count("stroke") >= 20, "kerbs, lane lines, stop lines");
  assert.ok(f.count("setLineDash") > 0);
  assert.equal(f.count("save"), f.count("restore"));
  assert.ok(f.fills().includes(roadPalette("dark").asphalt));
  assert.ok(f.log.some((e) => e[0] === "fillRect" && e[1] === 0 && e[2] === 0 && e[3] === 800 && e[4] === 600), "ground fill");
});

test("drawRoads asphalt opacity: translucent asphalt goes through a scratch canvas composited once at that alpha", () => {
  const g = buildGeometry(junction());
  const scratch = fakeCtx();
  let made = null;
  const f = fakeCtx();
  drawRoads(f.ctx, g, tfFor(), { mode: "map", asphaltOpacity: 0.5, createCanvas: (w, h) => { made = [w, h]; return { width: w, height: h, getContext: () => scratch.ctx }; } });
  assert.deepEqual(made, [800, 600]);
  assert.ok(scratch.fills().includes(roadPalette("map").asphalt), "asphalt drawn on the scratch layer");
  const di = f.log.findIndex((e) => e[0] === "drawImage");
  assert.ok(di > 0, "scratch composited");
  assert.equal(f.count("drawImage"), 1);
  const alphaSet = f.log.slice(0, di).filter((e) => e[0] === "set:globalAlpha").pop();
  assert.equal(alphaSet[1], 0.5);
  assert.ok(!f.fills().includes(roadPalette("map").asphalt), "main canvas does not repaint asphalt");
  // opaque: no scratch at all
  let used = false;
  drawRoads(fakeCtx().ctx, g, tfFor(), { mode: "map", asphaltOpacity: 1, createCanvas: () => { used = true; return null; } });
  assert.equal(used, false);
});

test("map mode has no ground fill and fades the arm ends; dark mode paints the ground", () => {
  const g = buildGeometry(junction());
  const m = fakeCtx(); drawRoads(m.ctx, g, tfFor(), { mode: "map" });
  assert.equal(m.count("fillRect") >= g.arms.length, true);
  assert.ok(m.log.some((e) => e[0] === "set:globalCompositeOperation" && e[1] === "destination-out"));
  const d = fakeCtx(); drawRoads(d.ctx, g, tfFor(), { mode: "dark" });
  assert.ok(!d.log.some((e) => e[0] === "set:globalCompositeOperation" && e[1] === "destination-out"));
  assert.ok(d.fills().includes(roadPalette("dark").ground));
});

test("medians: an arm with median_m draws an island polygon and no painted double centre line on that arm", () => {
  const withM = buildGeometry(junction({ median: 4 }));
  const none = buildGeometry(junction({ median: 0 }));
  assert.ok(Array.isArray(withM.arms[0].median) && withM.arms[0].median.length > 8);
  const a = fakeCtx(), b = fakeCtx();
  const cl = roadPalette("dark");
  drawMarkings(a.ctx, withM, cl); drawMarkings(b.ctx, none, cl);
  const islands = (f) => f.fills().filter((c) => c === cl.island).length;
  assert.equal(islands(a) - islands(b), 1, "exactly one extra island fill for the one divided arm");
  const yellow = (f) => f.log.filter((e) => e[0] === "set:strokeStyle" && e[1] === cl.median).length;
  assert.equal(yellow(b) - yellow(a), 1, "that arm lost its painted centre line");
});

test("roundabout, free-left marking and flyover are drawn", () => {
  const rb = fakeCtx(); drawRoads(rb.ctx, buildGeometry(junction({ type: "roundabout" })), tfFor(), { mode: "dark" });
  assert.ok(rb.count("arc") >= 4, "ring + island arcs");
  const fl = junction({ freeLeft: true });
  const gFl = buildGeometry(fl);
  const slip = fakeCtx(); drawRoads(slip.ctx, gFl, tfFor(), { mode: "dark" });
  const base = fakeCtx(); drawRoads(base.ctx, buildGeometry(junction()), tfFor(), { mode: "dark" });
  assert.ok(slip.count("fill") > base.count("fill") && slip.count("fillText") > base.count("fillText"), "the free-left arrow and its FREE word are painted (no slip road, no island)");
  assert.equal(slip.count("fillText") - base.count("fillText"), 1);
  const gDeck = buildGeometry(junction({ flyover: true }));
  assert.equal(hasDecks(gDeck), true); assert.equal(hasDecks(buildGeometry(junction())), false);
  const dk = fakeCtx();
  assert.equal(drawDeck(dk.ctx, gDeck, tfFor(), { mode: "dark" }), true);
  assert.ok(dk.count("stroke") >= 3, "parapets and centre dashes");
  assert.equal(drawDeck(fakeCtx().ctx, buildGeometry(junction()), tfFor()), false);
});

test("signals: live lane colours drive stop lines and signal heads; non-signal control draws nothing", () => {
  const sc = junction();
  const g = buildGeometry(sc);
  const sim = createSim(sc, g, { seed: 1 });
  for (let i = 0; i < 50; i++) sim.step(0.1);
  const states = laneStates(g, (k) => sim.signalState(k));
  assert.equal(states.length, 4);
  assert.ok(states.flat().some((s) => s === "green" || s === "amber" || s === "red"));
  const f = fakeCtx();
  drawSignals(f.ctx, g, (k) => sim.signalState(k), tfFor(), { mode: "map" });
  assert.ok(f.log.some((e) => e[0] === "set:shadowBlur" && e[1] > 0), "lit lamp glows");
  assert.equal(f.count("save"), f.count("restore"));
  const gr = buildGeometry(junction({ type: "roundabout" }));
  const none = fakeCtx(); drawSignals(none.ctx, gr, () => "none", tfFor());
  assert.equal(none.log.length, 0);
});

test("vehicles: every vehicle gets a body; grade-separated filter works; heat only for stopped queue", () => {
  const sc = junction({ flyover: true });
  const g = buildGeometry(sc);
  const sim = createSim(sc, g, { seed: 2 });
  for (let i = 0; i < 600; i++) sim.step(0.1);
  assert.ok(sim.vehicles.length > 5);
  const all = fakeCtx(); drawVehicles(all.ctx, sim.vehicles, tfFor(), { mode: "map" });
  assert.ok(all.count("translate") >= sim.vehicles.length);
  const ground = fakeCtx(); drawVehicles(ground.ctx, sim.vehicles, tfFor(), { mode: "map", gradeSeparated: false });
  const deck = fakeCtx(); drawVehicles(deck.ctx, sim.vehicles, tfFor(), { mode: "map", gradeSeparated: true });
  assert.equal(ground.count("translate") + deck.count("translate"), all.count("translate"));
  const heat = fakeCtx(); drawHeat(heat.ctx, sim.vehicles, tfFor());
  assert.equal(heat.count("createRadialGradient"), sim.vehicles.filter((v) => v.stopped && v.region === 0).length);
});

test("armFar honours per-arm length_m and fadeArmEnds draws one gradient per arm", () => {
  const sc = junction(); sc.approaches[1].length_m = 200;
  const g = buildGeometry(sc);
  assert.ok(armFar(g.arms[1]) > armFar(g.arms[0]) + 70);
  const f = fakeCtx(); fadeArmEnds(f.ctx, g);
  assert.equal(f.count("createLinearGradient"), 4);
});

test("works for 3-arm and 5 smaller edge cases without throwing", () => {
  for (const arms of [3, 4]) for (const mode of ["dark", "light", "map"]) {
    const g = buildGeometry(junction({ arms }));
    drawRoads(fakeCtx().ctx, g, tfFor(), { mode, asphaltOpacity: 0.6 });
  }
  assert.ok(true);
});

test("drawRoads laneMarkingAlpha fades only the lane dashes (palette lane colour), full alpha by default", () => {
  const g = buildGeometry(junction());
  const strokes = (opts) => {
    const f = fakeCtx();
    drawRoads(f.ctx, g, tfFor(), { mode: "map", ...opts });
    return f.log.filter((e) => e[0] === "set:strokeStyle").map((e) => e[1]);
  };
  const full = strokes({}), faded = strokes({ laneMarkingAlpha: 0.25 });
  const lane = roadPalette("map").lane;
  assert.ok(full.includes(lane), "default draws lane dashes in the palette colour");
  assert.ok(!faded.includes(lane), "faded run no longer uses the full-strength lane colour");
  assert.ok(faded.some((c) => /^rgba\(240,243,247,0\.2\d+\)$/.test(c)), `faded lane colour present: ${faded.filter((c) => /rgba/.test(c)).slice(0, 4)}`);
  assert.ok(faded.includes(roadPalette("map").stop), "stop lines keep full strength");
});
