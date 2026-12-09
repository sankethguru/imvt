// The bundled demo network must load through the normal import path.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as NE from "../imvt/web/js/network-edit.js";

const demo = JSON.parse(readFileSync(new URL("../imvt/web/demo/demo-network.json", import.meta.url), "utf8"));

test("demo network normalises through the import path", () => {
  const { baseline, proposed } = NE.normalizeNetworkImport(demo);
  assert.equal(baseline.junctions.length, demo.baseline.junctions.length);
  assert.equal(baseline.links.length, demo.baseline.links.length);
  assert.equal(Boolean(proposed), Boolean(demo.proposed));
  if (proposed) assert.equal(proposed.junctions.length, demo.proposed.junctions.length);
});
