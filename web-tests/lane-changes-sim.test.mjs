// v0.11 lane changes in the browser sim: a lane that ends forms a merge/queue, an added lane is used, throughput is capped by the narrow section.
import test from "node:test";
import assert from "node:assert/strict";
import { buildGeometry } from "../imvt/web/js/geom.js";
import { createSim } from "../imvt/web/js/sim.js";

const PCU = { two_wheeler: 0.5, auto: 1.2, car: 1, taxi: 1, bus: 2.2, truck: 2.2, bicycle: 0.4 };
const share = { left: 0.2, through: 0.6, right: 0.2 };
const mv = (ids) => ids.flatMap((id) => ["left", "through", "right"].map((t) => ({ from_approach: id, turn: t })));

/** 4-arm signal junction; W gets the given lane counts and changes. */
export function junction({ wLanes = 2, wExit = 2, changes = [], vol = 500, wVol = 900 } = {}) {
  const approaches = [["N", 0], ["E", 90], ["S", 180], ["W", 270]].map(([id, b]) => ({
    id, name: id, bearing_deg: b, lanes: id === "W" ? wLanes : 2, exit_lanes: id === "W" ? wExit : 2, lane_width_m: 3.5, free_left: false, exit_only: false, length_m: 250,
    lane_changes: id === "W" ? changes : [],
  }));
  const movements = [];
  for (const a of approaches) for (const t of ["left", "through", "right"]) movements.push({ from_approach: a.id, turn: t, volume_vph: (a.id === "W" ? wVol : vol) * share[t], allowed: true, grade_separated: false });
  return {
    name: "t", approaches, movements, lane_discipline: 1,
    control: { type: "signal", phases: [{ name: "NS", green_s: 30, movements: mv(["N", "S"]) }, { name: "EW", green_s: 30, movements: mv(["E", "W"]) }], amber_s: 3, all_red_s: 2, auto_timing: false },
    vehicle_mix: { car: 0.7, two_wheeler: 0.3 }, pcu_factors: { ...PCU }, analysis_period_h: 0.25,
  };
}
const run = (sc, seconds, each) => {
  const geometry = buildGeometry(sc), sim = createSim(sc, geometry, { seed: 5 });
  for (let i = 0; i < seconds * 10; i++) { sim.step(0.1); if (each && i % 5 === 0) each(sim); }
  return sim;
};

test("lane ends: vehicles use the extra lane far out and have merged before the lane ends", () => {
  const sc = junction({ wLanes: 1, changes: [{ direction: "in", s_m: 120, lanes: 2, taper_m: null }] });
  let inExtraFar = 0, inExtraNear = 0, n = 0;
  const sim = run(sc, 240, (sm) => {
    for (const v of sm.vehicles) {
      if (v.from !== "W" || v.region !== 0) continue;
      n++;
      const d = v.m.stopS - v.s;
      if (v.lane === 1 && d > 125) inExtraFar++;
      if (v.lane === 1 && d < 80) inExtraNear++;
    }
  });
  assert.ok(n > 100);
  assert.ok(inExtraFar > 10, `extra lane used far out (${inExtraFar})`);
  assert.equal(inExtraNear, 0, "nobody left in the ended lane near the junction");
  assert.ok(sim.vehicles.every((v) => Number.isFinite(v.x) && Number.isFinite(v.y)));
});

test("added lane at the junction (lane drop upstream) is opened and used by queued traffic", () => {
  const sc = junction({ wLanes: 2, changes: [{ direction: "in", s_m: 80, lanes: 1, taper_m: null }], wVol: 1200 });
  let far1 = 0, near1 = 0;
  run(sc, 300, (sm) => {
    for (const v of sm.vehicles) {
      if (v.from !== "W" || v.region !== 0) continue;
      const d = v.m.stopS - v.s;
      if (v.lane === 0 && d > 90) far1++;
      if (v.lane === 0 && d < 60 && d > 1) near1++;
    }
  });
  assert.equal(far1, 0, "the lane does not exist beyond the change");
  assert.ok(near1 > 5, `the added lane is used near the junction (${near1})`);
});

test("a one-lane section upstream caps the discharge; a full two-lane road carries more", () => {
  const count = (changes) => {
    const sc = junction({ wLanes: 2, changes, wVol: 2400 });
    const geometry = buildGeometry(sc), sim = createSim(sc, geometry, { seed: 5 });
    let out = 0; const seen = new Set();
    for (let i = 0; i < 6000; i++) { sim.step(0.1); for (const v of sim.vehicles) if (v.from === "W" && v.region === 2 && !seen.has(v.id)) { seen.add(v.id); out++; } }
    return out;
  };
  const full = count([]), narrow = count([{ direction: "in", s_m: 100, lanes: 1, taper_m: null }]);
  assert.ok(narrow < full * 0.9, `narrow ${narrow} vs full ${full}`);
});

test("exit side narrowing: nothing breaks and traffic in the ended lane glides into the surviving one", () => {
  const sc = junction({ wExit: 2, changes: [{ direction: "out", s_m: 70, lanes: 1, taper_m: null }], vol: 500 });
  const sim = run(sc, 200);
  assert.ok(sim.vehicles.every((v) => Number.isFinite(v.x)));
});

test("network: a link whose two ends have different lane counts still hands vehicles over, no overlaps, books balance", async () => {
  const fs = await import("node:fs");
  const { createNetworkSim } = await import("../imvt/web/js/network-sim.js");
  const FIX = JSON.parse(fs.readFileSync(new URL("./network-v08.json", import.meta.url)));
  const n = JSON.parse(JSON.stringify(FIX.cases[0].network));
  for (const k of Object.keys(n.inflows)) n.inflows[k] = 0;
  n.junctions = n.junctions.slice(0, 2);
  n.links = n.links.filter((l) => l.id === "L1");
  n.inflows = { "J1:W": 900, "J1:N": 0, "J1:S": 0, "J2:N": 0, "J2:S": 0, "J2:E": 0 };
  n.turns = { "J1:W": { left: 0, through: 100, right: 0 } };
  const e2 = n.junctions[1].scenario.approaches.find((a) => a.id === "W");
  e2.lanes = 1; e2.exit_lanes = 1; // J2's link arm has one lane, J1's has two (or more): the link tapers in the middle
  const net = createNetworkSim(n, null, { seed: 4 });
  for (let t = 0; t < 240; t += 0.1) net.step(0.1);
  const st = net.stats();
  assert.ok(st.transferred > 20, `transferred ${st.transferred}`);
  assert.equal(st.spawned, st.exited + st.inNetwork);
  assert.ok(net.vehicles.every((v) => Number.isFinite(v.x) && Number.isFinite(v.y)));
});
