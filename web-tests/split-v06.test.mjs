import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { buildGeometry } from "../imvt/web/js/geom.js";
import { createSim } from "../imvt/web/js/sim.js";
import { layoutFlowDiagram } from "../imvt/web/js/flow-diagram.js";

const table = JSON.parse(fs.readFileSync(new URL("./destinations-v06.json", import.meta.url)));
const MIX = { car: 0.5, two_wheeler: 0.5 };
function scen(name, vols, split = null) {
  const c = table.find((x) => x.name === name);
  const approaches = c.approaches;
  const movements = [];
  for (const a of approaches) for (const t of ["left", "through", "right"]) {
    const v = vols[`${a.id}:${t}`] || 0;
    const mine = (c.movements || []).find((m) => m.from_approach === a.id && m.turn === t);
    movements.push({ from_approach: a.id, turn: t, volume_vph: v, allowed: true, grade_separated: false, split: (split && split[`${a.id}:${t}`]) || mine?.split || null });
  }
  return {
    name, approaches, movements,
    control: { type: "uncontrolled", phases: [], amber_s: 3, all_red_s: 2, auto_timing: false, inscribed_diameter_m: 40, circulating_lanes: 2 },
    vehicle_mix: MIX, pcu_factors: { car: 1, two_wheeler: 0.5 }, analysis_period_h: 0.25,
  };
}

test("geometry builds one path per destination; movement.path is the largest share", () => {
  const sc = scen("split_plus_parallel_road", { "E:right": 100 });
  const g = buildGeometry(sc);
  const mv = g.movements.find((m) => m.key === "E:right");
  assert.deepEqual(mv.paths.map((p) => p.to), ["N1", "NP"]);
  assert.ok(Math.abs(mv.paths[0].share - 2 / 3) < 1e-9);
  assert.equal(mv.to, "N1");
  assert.equal(mv.path, mv.paths[0].path);
  for (const p of mv.paths) assert.ok(p.path.length > 2 && p.length > 10 && p.exitS > p.stopS);
  // the two paths end on different roads
  const e0 = mv.paths[0].path.at(-1), e1 = mv.paths[1].path.at(-1);
  assert.ok(Math.hypot(e0[0] - e1[0], e0[1] - e1[1]) > 5);
  // conflicts name their paths
  const cs = g.conflicts.filter((c) => c.pa && c.pb);
  assert.equal(cs.length, g.conflicts.length);
});

test("sim spawns destinations by share (within 5% over 2000 spawns)", () => {
  const sc = scen("parallel_unequal_exit_lanes", { "S:through": 2400 });
  const g = buildGeometry(sc);
  const sim = createSim(sc, g, { seed: 3 });
  const count = new Map();
  const seen = new Set();
  let total = 0;
  for (let i = 0; i < 60000 && total < 2000; i++) {
    sim.step(0.1);
    for (const v of sim.vehicles) if (!seen.has(v.id)) { seen.add(v.id); total++; count.set(v.to, (count.get(v.to) || 0) + 1); }
  }
  assert.ok(total >= 2000, `spawned ${total}`);
  assert.ok(Math.abs(count.get("N") / total - 0.75) < 0.05, JSON.stringify([...count]));
  assert.ok(Math.abs(count.get("NP") / total - 0.25) < 0.05);
});

test("explicit split override steers the spawns", () => {
  const sc = scen("parallel_two_way", { "S:through": 2400 }, { "S:through": { N: 1, NP: 3 } });
  const g = buildGeometry(sc);
  const sim = createSim(sc, g, { seed: 5 });
  const count = new Map(); const seen = new Set(); let total = 0;
  for (let i = 0; i < 60000 && total < 2000; i++) {
    sim.step(0.1);
    for (const v of sim.vehicles) if (!seen.has(v.id)) { seen.add(v.id); total++; count.set(v.to, (count.get(v.to) || 0) + 1); }
  }
  assert.ok(Math.abs(count.get("NP") / total - 0.75) < 0.05, JSON.stringify([...count]));
});

test("flow diagram draws one ribbon per destination share", () => {
  const sc = scen("parallel_unequal_exit_lanes", { "S:through": 800, "E:right": 400 });
  const L = layoutFlowDiagram(sc);
  const rs = L.ribbons.filter((r) => r.from === "S" && r.turn === "through");
  assert.deepEqual(rs.map((r) => r.to).sort(), ["N", "NP"]);
  assert.equal(Math.round(rs.reduce((a, r) => a + r.veh, 0)), 800);
  assert.equal(Math.round(rs.find((r) => r.to === "N").veh), 600);
  assert.ok(rs.every((r) => Math.abs(r.share - (r.to === "N" ? 0.75 : 0.25)) < 1e-9));
});

import { splitGroupsFor, splitSummary, setSplit, rebalance, pruneSplits } from "../imvt/web/js/split.js";

test("split helpers: groups for a road, rebalance, set/clear, prune", () => {
  const sc = scen("parallel_two_way", { "S:through": 100 });
  const groups = splitGroupsFor(sc, "NP");
  assert.ok(groups.some((g) => g.from === "S" && g.turn === "through" && g.cands.join() === "N,NP" && g.auto));
  assert.equal(splitGroupsFor(sc, "E").length, 0);
  const r = rebalance([{ to: "N", share: 0.5 }, { to: "NP", share: 0.5 }], "N", 20);
  assert.deepEqual(r, { N: 20, NP: 80 });
  setSplit(sc, "S", "through", r);
  assert.deepEqual(sc.movements.find((m) => m.from_approach === "S" && m.turn === "through").split, { N: 20, NP: 80 });
  assert.equal(splitSummary(sc, "S", "through").auto, false);
  assert.ok(Math.abs(splitSummary(sc, "S", "through").dests.find((d) => d.to === "NP").share - 0.8) < 1e-9);
  sc.approaches = sc.approaches.filter((a) => a.id !== "NP");
  pruneSplits(sc);
  assert.deepEqual(sc.movements.find((m) => m.from_approach === "S" && m.turn === "through").split, { N: 20 });
  setSplit(sc, "S", "through", null);
  assert.equal(sc.movements.find((m) => m.from_approach === "S" && m.turn === "through").split, null);
});
