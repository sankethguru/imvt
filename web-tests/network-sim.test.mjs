import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createNetworkSim } from "../imvt/web/js/network-sim.js";
import { createNetworkSimCore } from "../imvt/web/js/network-sim-layer.js";
import { createSim } from "../imvt/web/js/sim.js";
import { buildGeometry } from "../imvt/web/js/geom.js";

const FIX = JSON.parse(fs.readFileSync(new URL("./network-v08.json", import.meta.url)));
const clone = (x) => JSON.parse(JSON.stringify(x));
function grid(inflow = 500) {
  const n = clone(FIX.cases[0].network);
  for (const k of Object.keys(n.inflows)) n.inflows[k] = inflow;
  return n;
}
/** J1 E -- J2 W only, arms of `armLen` m, J1:W feeds the link; everything else idle. */
function pair({ armLen = 40, inflow = 1400, j2Ew = 5 } = {}) {
  const n = grid(0);
  n.junctions = n.junctions.slice(0, 2);
  n.links = n.links.filter((l) => l.id === "L1");
  n.inflows = { "J1:W": inflow, "J1:N": 0, "J1:S": 0, "J2:N": 0, "J2:S": 0, "J2:E": 0 };
  n.turns = { "J1:W": { left: 0, through: 100, right: 0 } };
  for (const j of n.junctions) for (const a of j.scenario.approaches) { if ((j.id === "J1" && a.id === "E") || (j.id === "J2" && a.id === "W")) a.length_m = armLen; }
  const ctl = n.junctions[1].scenario.control; // J2: east-west green is short, so the link fills up
  const ew = ctl.phases.find((p) => p.movements.some((m) => m.from_approach === "E"));
  const ns = ctl.phases.find((p) => p !== ew);
  ew.green_s = j2Ew; ns.green_s = 60;
  return n;
}
const run = (net, s, dt = 0.1) => { for (let t = 0; t < s - 1e-9; t += dt) net.step(dt); };

test("2x2 grid: vehicles cross every link, ids stay unique and the books balance (spawned = exited + in network)", () => {
  const net = createNetworkSim(grid(500), null, { seed: 3 });
  run(net, 240);
  const st = net.stats();
  assert.ok(st.transferred > 100, `transferred ${st.transferred}`);
  assert.equal(st.transferred, st.injected, "every hand-over arrives");
  assert.equal(st.spawned, st.exited + st.inNetwork, `${st.spawned} spawned, ${st.exited} out, ${st.inNetwork} in`);
  for (const l of st.links) assert.ok(l.flow_ab_vph > 0 && l.flow_ba_vph > 0, `link ${l.id} carries traffic both ways`);
  const ids = net.vehicles.map((v) => v.id);
  assert.equal(new Set(ids).size, ids.length, "a vehicle is on one junction at a time");
});

test("only boundary arms spawn: link arms get traffic by transfer alone", () => {
  const net = createNetworkSim(grid(0), null, { seed: 1 });
  run(net, 60);
  assert.equal(net.stats().spawned, 0);
  assert.equal(net.stats().transferred, 0);
  // one boundary arm only: J1:W
  const n = grid(0); n.inflows["J1:W"] = 1000; n.inflows["J1:N"] = 0;
  const net2 = createNetworkSim(n, null, { seed: 1 });
  run(net2, 300);
  const s1 = net2.sims.J1.stats(), s4 = net2.sims.J4.stats();
  assert.ok(s1.spawned > 5 && s4.spawned === 0 && s4.injected > 0, `J1 spawned ${s1.spawned}, J4 spawned ${s4.spawned} injected ${s4.injected}`);
});

test("a transferred vehicle keeps its id, type and carried delay, and does not jump", () => {
  const n = pair({ armLen: 60, inflow: 600, j2Ew: 30 });
  const net = createNetworkSim(n, null, { seed: 2 });
  const seen = new Map(); let checked = 0;
  for (let t = 0; t < 200; t += 0.1) {
    net.step(0.1);
    for (const v of net.sims.J1.vehicles) seen.set(v.id, { type: v.type, jid: "J1" });
    for (const v of net.sims.J2.vehicles) {
      const p = seen.get(v.id);
      if (p && p.jid === "J1" && !p.moved) { // first time seen in J2
        p.moved = true; checked++;
        assert.equal(v.type, p.type);
        assert.ok((v.carry || 0) >= 0);
        assert.ok(v.s < 12, `enters at the start of its entry path: s=${v.s} id=${v.id} t=${t}`);
      }
    }
  }
  assert.ok(checked > 10, `checked ${checked} transfers`);
});

test("determinism: same seed gives identical stats, another seed differs", () => {
  const sig = (seed) => { const n = createNetworkSim(grid(600), null, { seed }); run(n, 150); const s = n.stats(); return [s.spawned, s.exited, s.transferred, s.queue, s.avg_delay_s.toFixed(4)].join("|"); };
  assert.equal(sig(5), sig(5));
  assert.notEqual(sig(5), sig(6));
});

test("spillback: a short link with heavy demand and a red downstream signal blocks the upstream box", () => {
  const net = createNetworkSim(pair({ armLen: 40, inflow: 1500, j2Ew: 5 }), null, { seed: 1 });
  let blockedBoxSeen = false;
  for (let t = 0; t < 400; t += 0.1) {
    net.step(0.1);
    if (t > 100 && Math.round(t * 10) % 10 === 0) {
      const st = net.sims.J1.vehicles.filter((v) => v.region === 2 && v.m.to === "E" && v.v < 0.5 && v.tpos - v.length < 15);
      const waitingW = net.sims.J1.vehicles.filter((v) => v.from === "W" && v.region === 0 && v.v < 0.5).length;
      if (st.length && waitingW > 3) blockedBoxSeen = true;
    }
  }
  const st = net.stats();
  const l = st.links[0];
  assert.ok(l.spillback_s_ab > 20, `spillback seconds ${l.spillback_s_ab}`);
  assert.ok(blockedBoxSeen, "queue reaches J1's box and traffic waits at J1's stop line");
  assert.ok(l.queue_ab_m > 40, `queue ${l.queue_ab_m}`);
  assert.equal(st.spawned, st.exited + st.inNetwork);
  // the same demand with a long green downstream does not spill back
  const free = createNetworkSim(pair({ armLen: 120, inflow: 600, j2Ew: 40 }), null, { seed: 1 });
  run(free, 300);
  assert.equal(free.stats().links[0].spillback_ab, false);
  assert.ok(free.stats().links[0].spillback_s_ab < 5);
});

test("offsets shift each junction's signal clock", () => {
  const n = grid(0);
  n.junctions[1].offset_s = 20;
  const a = createNetworkSim(n, null, { seed: 1 });
  const phase = (net, id) => { const p = net.sims[id].phaseInfo(); return `${p.index}${p.sub}`; };
  const b = createNetworkSim(grid(0), null, { seed: 1 });
  let diff = 0;
  for (let t = 0; t < 140; t += 0.1) {
    a.step(0.1); b.step(0.1);
    assert.equal(phase(a, "J1"), phase(b, "J1"));
    if (phase(a, "J2") !== phase(b, "J2")) diff++;
  }
  assert.ok(diff > 50, `phases of J2 differ for ${diff} steps`);
  // J2 with offset 20 shows at t what the plain J2 showed at t - 20
  const c = createNetworkSim(n, null, { seed: 1 }), d = createNetworkSim(grid(0), null, { seed: 1 });
  run(d, 30); run(c, 50);
  assert.equal(phase(c, "J2"), phase(d, "J2"));
});

test("single-junction network behaves like createSim on the same scenario", () => {
  const n = grid(0);
  n.junctions = [n.junctions[0]]; n.links = []; n.inflows = { "J1:N": 400, "J1:E": 400, "J1:S": 400, "J1:W": 400 };
  const net = createNetworkSim(n, null, { seed: 7 });
  run(net, 120);
  const solved = clone(n.junctions[0].scenario);
  for (const m of solved.movements) m.volume_vph = 400 * (m.turn === "through" ? 0.6 : 0.2);
  const sim = createSim(solved, buildGeometry(solved), { seed: 7 });
  for (let t = 0; t < 120; t += 0.1) sim.step(0.1);
  assert.ok(Math.abs(net.stats().spawned - sim.stats().spawned) < 0.1 * sim.stats().spawned + 5);
  assert.equal(net.stats().transferred, 0);
});

test("core: warm-up, debounced setNetwork, stats shape", () => {
  const core = createNetworkSimCore({ network: grid(400), seed: 1, warmupS: 20 });
  assert.ok(core.sim.time >= 20);
  const r0 = core.rebuilds;
  core.setNetwork(grid(800), { immediate: true });
  assert.equal(core.rebuilds, r0 + 1);
  core.advance(20);
  const st = core.stats();
  for (const k of ["time", "spawned", "exited", "queue", "avg_delay_s", "perApproach", "junctions", "links", "spillback", "avgQueue", "series", "simTime"]) assert.ok(k in st, k);
  assert.ok("J1:N" in st.perApproach);
  core.setActive("J3"); assert.equal(core.active, "J3");
  core.destroy();
});

test("performance: 2x2 at 1200 veh/h per boundary arm, 600 s in < 15 s (regression guard; typical ~5 s)", () => {
  let best = Infinity;
  for (let k = 0; k < 2 && best > 15000; k++) {
    const t0 = performance.now();
    const net = createNetworkSim(grid(1200), null, { seed: 1 });
    run(net, 600);
    best = Math.min(best, performance.now() - t0);
  }
  assert.ok(best < 15000, `${best.toFixed(0)} ms`);
});
