import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { shouldShowGroundFills, previousJunctions, carryOver, recompileOnLoad } from "../imvt/web/js/roadnet-editor/load.js";

const fx = JSON.parse(readFileSync(new URL("./fixtures/drawn-interchange.json", import.meta.url), "utf8"));

test("ground fills show only with a draw tool and a paused sim", () => {
  assert.equal(shouldShowGroundFills({ tool: "draw", playing: false }), true);
  assert.equal(shouldShowGroundFills({ tool: "ramp", playing: false }), true);
  assert.equal(shouldShowGroundFills({ tool: "draw", playing: true }), false);
  assert.equal(shouldShowGroundFills({ tool: "select", playing: false }), false);
  assert.equal(shouldShowGroundFills({ tool: "pan" }), false);
});

test("a loaded drawing is rebuilt: the recompiled network replaces the stored baseline", () => {
  assert.equal(fx.baseline.junctions.length, 5);
  const res = recompileOnLoad(fx.drawing, fx.baseline);
  assert.equal(res.network.junctions.length, 9);
  assert.equal(previousJunctions(fx.baseline).length, 5);
});

test("inflows and turn percentages carry over where keys match", () => {
  const stored = { inflows: { "J1:A1": 777, "Jx:A1": 5 }, turns: { "J1:A1": { left: 1, through: 98, right: 1, u_turn: 0 } } };
  const net = { inflows: { "J1:A1": 100, "J2:A1": 100 }, turns: { "J1:A1": { left: 30, through: 40, right: 30, u_turn: 0 }, "J2:A1": { left: 0, through: 100, right: 0, u_turn: 0 } } };
  carryOver(net, stored);
  assert.equal(net.inflows["J1:A1"], 777);
  assert.equal(net.inflows["J2:A1"], 100);
  assert.equal(net.turns["J1:A1"].through, 98);
  assert.equal(net.turns["J2:A1"].through, 100);
  assert.equal("Jx:A1" in net.inflows, false);
});
