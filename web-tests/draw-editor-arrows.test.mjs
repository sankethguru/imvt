import test from "node:test";
import assert from "node:assert/strict";
import { samplesAlong } from "../imvt/web/js/roadnet-editor/index.js";

test("samplesAlong puts one sample per step along a polyline with the direction of travel", () => {
  const s = samplesAlong([[0, 0], [100, 0], [100, 100]], 60);
  assert.equal(s.length, 3);   // 30, 90, 150 m along 200 m
  assert.deepEqual(s[0].p, [30, 0]);
  assert.deepEqual(s[0].u, [1, 0]);
  assert.deepEqual(s[1].p, [90, 0]);
  assert.deepEqual(s[2].u, [0, 1]);
  assert.deepEqual(s[2].p, [100, 50]);
});

test("samplesAlong handles degenerate input", () => {
  assert.deepEqual(samplesAlong([[0, 0]], 60), []);
  assert.deepEqual(samplesAlong([[0, 0], [0, 0]], 60), []);
});
