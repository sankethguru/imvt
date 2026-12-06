import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { solveVolumes, solveFlows, linkBetween } from "../imvt/web/js/network-solve.js";

const FIX = JSON.parse(fs.readFileSync(new URL("./network-v08.json", import.meta.url)));

test("solver parity with imvt.network.solve_volumes on the exported cases (2x2 grids and a corridor)", () => {
  assert.ok(FIX.cases.length >= 3);
  for (const c of FIX.cases) {
    const out = solveVolumes(c.network);
    for (const j of out.junctions) {
      for (const m of j.scenario.movements) {
        const want = c.expected[j.id][`${m.from_approach}:${m.turn}`];
        assert.ok(Math.abs(m.volume_vph - want) < 0.05, `${c.name}: ${j.id} ${m.from_approach}:${m.turn} ${m.volume_vph} vs ${want}`);
      }
    }
  }
});

test("conservation: network inflow = outflow + losses, and the 2x2 loop converges", () => {
  const c = FIX.cases[0];
  const f = solveFlows(c.network);
  assert.ok(f.converged, `iterations ${f.iterations}`);
  assert.ok(Math.abs(f.boundary_in - f.boundary_out - f.lost) < 0.05);
  assert.ok(f.boundary_in > 0 && f.boundary_out > 0);
});

test("the solver does not mutate its input and link lookup works both ways", () => {
  const c = JSON.parse(JSON.stringify(FIX.cases[1].network));
  const before = JSON.stringify(c);
  solveVolumes(c);
  assert.equal(JSON.stringify(c), before);
  const f = linkBetween(c, "J2", "J1");
  assert.equal(f.mine, "W"); assert.equal(f.theirs, "E");
});
