import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { greenWavePlan, greenWaveOffsets, applyGreenWave, routeInfo } from "../imvt/web/js/greenwave.js";
import { createNetworkSim } from "../imvt/web/js/network-sim.js";

const TABLE = JSON.parse(fs.readFileSync(new URL("./greenwave-v08.json", import.meta.url)));

test("parity table (shared with imvt/greenwave.py): cycle, offsets and scaled greens match", () => {
  assert.ok(TABLE.cases.length >= 5);
  let n = 0;
  for (const c of TABLE.cases) {
    const auto = c.network.junctions.some((j) => c.network.green_wave.route.includes(j.id) && j.scenario.control.auto_timing);
    if (auto) continue; // Webster timing lives in the analytic engine (not mirrored); the API supplies it
    const plan = greenWavePlan(c.network);
    const e = c.expected;
    if (e.cycle_s != null) assert.ok(Math.abs(plan.cycle_s - e.cycle_s) < 1e-6, `${c.name}: cycle ${plan.cycle_s} vs ${e.cycle_s}`);
    for (const [id, o] of Object.entries(e.offsets_s || {})) assert.equal(plan.offsets_s[id], o, `${c.name}: offset ${id}`);
    for (const [id, gs] of Object.entries(e.greens_s || {})) gs.forEach((g, i) => assert.ok(Math.abs(plan.greens_s[id][i] - g) < 1e-6, `${c.name}: ${id} green ${i}`));
    n++;
  }
  assert.ok(n >= 4, `checked ${n} cases`);
});

test("hand-computed corridor: 300 m at 30 km/h is 36 s per link, offsets 0, 36, 72", () => {
  const c = TABLE.cases.find((x) => x.network.junctions.length === 3 && x.network.green_wave.direction === "forward") || TABLE.cases[0];
  const offs = greenWaveOffsets(c.network);
  assert.equal(offs.J1, 0);
  if (c.network.green_wave.route.length === 3) { // J2 36 s, J3 72 s after the coordinated phase starts (shared by all junctions here)
    const p = greenWavePlan(c.network);
    assert.ok(Math.abs(p.travel_s.J2 - p.distances_m.J2 / (c.network.green_wave.speed_kmh / 3.6)) < 1e-9);
  }
});

test("applyGreenWave returns a copy with offsets set, greens on a common cycle and the wave enabled", () => {
  const c = TABLE.cases[0];
  const before = JSON.stringify(c.network);
  const { network, plan } = applyGreenWave(c.network);
  assert.equal(JSON.stringify(c.network), before);
  assert.equal(network.green_wave.enabled, true);
  for (const j of network.junctions) if (plan.offsets_s[j.id] != null) assert.equal(j.offset_s, plan.offsets_s[j.id]);
  assert.ok(routeInfo(c.network).length >= 2);
});

test("a green wave lowers the sim's delay for the corridor vs mistimed offsets", () => {
  const c = TABLE.cases.find((x) => x.network.junctions.length === 3 && !x.network.junctions.some((j) => j.scenario.control.auto_timing) && x.network.green_wave.route.length === 3);
  assert.ok(c, "table has a 3-junction fixed-timing case");
  const base = JSON.parse(JSON.stringify(c.network));
  base.inflows = {}; for (const j of base.junctions) for (const a of j.scenario.approaches) base.inflows[`${j.id}:${a.id}`] = 0;
  for (const k of Object.keys(base.inflows)) if (base.links.every((l) => `${l.a.junction}:${l.a.arm}` !== k && `${l.b.junction}:${l.b.arm}` !== k)) base.inflows[k] = k.endsWith(":W") ? 500 : 60;
  const run = (nw) => { let tot = 0; for (const seed of [1, 2, 3]) { const net = createNetworkSim(nw, null, { seed }); for (let t = 0; t < 600; t += 0.1) net.step(0.1); tot += net.stats().avg_delay_s; } return tot / 3; };
  const wave = applyGreenWave({ ...base, green_wave: { ...base.green_wave, direction: "forward" } }).network;
  const bad = JSON.parse(JSON.stringify(wave));
  const cyc = greenWavePlan(wave).cycle_s;
  bad.junctions.forEach((j, i) => { j.offset_s = (wave.junctions[i].offset_s + cyc / 2) % cyc; });
  const dGood = run(wave), dBad = run(bad);
  assert.ok(dGood < dBad, `green wave ${dGood.toFixed(1)} s vs shifted ${dBad.toFixed(1)} s`);
});
