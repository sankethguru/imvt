// v0.13 link joint: where the arms of a link overlap (or sit a little off line) a vehicle is handed over where the neighbour's road starts and keeps its
// place across the road: no jump, no speed reset, no stop within 20 m of the joint while the downstream arm has room.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createNetworkSim } from "../imvt/web/js/network-sim.js";
import { toXY } from "../imvt/web/js/geo.js";

const NET = JSON.parse(readFileSync(new URL("./roundabout-v13-network.json", import.meta.url))).proposed;

test("hand-over across the link joint is continuous and free-flowing", () => {
  const net = JSON.parse(JSON.stringify(NET));
  for (const j of net.junctions) j.scenario.lane_discipline = 0.3;
  const ns = createNetworkSim(net, null, { seed: 1, demandScale: 0.5 });
  const O = net.junctions[0].scenario, org = {};
  for (const j of net.junctions) org[j.id] = toXY(O, j.scenario.lat, j.scenario.lon);
  const last = new Map(), jumps = [], near = [];
  for (let t = 0; t < 240; t += 0.1) {
    ns.step(0.1);
    for (const id of ns.ids) for (const v of ns.sims[id].vehicles) {
      const w = [v.x + org[id][0], v.y + org[id][1]], p = last.get(v.id);
      if (p && p.id !== id) jumps.push(Math.hypot(w[0] - p.w[0], w[1] - p.w[1]) - 0.1 * Math.max(v.v, p.v));
      last.set(v.id, { id, w, v: v.v });
      if (t > 60) {   // the link L1 joins J1:N and J2:W
        const d = id === "J1" && v.region === 2 && v.m.to === "N" ? v.m.L - v.s : id === "J2" && v.region === 0 && v.from === "W" ? -v.s : null;
        if (d !== null && Math.abs(d) < 30) near.push({ d, v: v.v });
      }
    }
  }
  assert.ok(jumps.length > 50, `transfers ${jumps.length}`);
  jumps.sort((a, b) => a - b);
  assert.ok(jumps[Math.floor(jumps.length * 0.9)] < 1.5, `position jump at the hand-over (beyond the distance driven): p90 ${jumps[Math.floor(jumps.length * 0.9)].toFixed(2)} m`);
  assert.ok(jumps[jumps.length - 1] < 3, `max ${jumps[jumps.length - 1].toFixed(2)} m`);
  assert.ok(near.length > 100);
  assert.equal(near.filter((x) => x.v < 0.5).length, 0, "nobody stops within 30 m of the joint when there is room");
  const mean = near.reduce((a, x) => a + x.v, 0) / near.length;
  assert.ok(mean > 8, `mean speed across the joint ${mean.toFixed(1)} m/s`);
});
