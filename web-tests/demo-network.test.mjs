// The bundled demo network must load through the normal import path.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as NE from "../imvt/web/js/network-edit.js";

const demo = JSON.parse(readFileSync(new URL("../imvt/web/demo/demo-network.json", import.meta.url), "utf8"));

test("demo network normalises with 4 junctions and 3 links", () => {
  const { baseline, proposed } = NE.normalizeNetworkImport(demo);
  assert.equal(proposed, null);
  assert.equal(baseline.junctions.length, 4);
  assert.equal(baseline.links.length, 3);
  for (const j of baseline.junctions) assert.equal(j.scenario.pcu_factors.taxi, 1);
});
