import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { destination, destinations } from "../imvt/web/js/destinations.js";

const table = JSON.parse(fs.readFileSync(new URL("./destinations-v06.json", import.meta.url)));
const byName = (n) => table.find((c) => c.name === n);
const scOf = (c) => ({ approaches: c.approaches, movements: c.movements });

test("destinations parity with the Python table (shares to 1e-6)", () => {
  assert.ok(table.length >= 10);
  for (const c of table) {
    const sc = scOf(c);
    for (const [key, want] of Object.entries(c.expected)) {
      const [id, turn] = key.split(":");
      const got = destinations(sc, id, turn).map((d) => [d.to, d.share]);
      assert.equal(got.length, want.length, `${c.name} ${key}`);
      got.forEach(([to, sh], i) => {
        assert.equal(to, want[i][0], `${c.name} ${key}`);
        assert.ok(Math.abs(sh - want[i][1]) < 1e-6, `${c.name} ${key} share`);
      });
      // the geometric best road (destination) is always one of the candidates
      const prim = destination(sc, id, turn);
      assert.equal(prim == null, want.length === 0, `${c.name} ${key} primary`);
      if (prim != null && !(c.movements || []).length) assert.ok(want.some((w) => w[0] === prim), `${c.name} ${key} primary in list`);
    }
  }
});

test("split carriageway roads and parallel roads share traffic", () => {
  const sc = scOf(byName("split_plus_parallel_road"));
  const d = destinations(sc, "E", "right");
  assert.deepEqual(d.map((x) => x.to), ["N1", "NP"]);
  assert.ok(Math.abs(d[0].share - 2 / 3) < 1e-9);
  assert.deepEqual(destinations(scOf(byName("split_carriageway_north")), "S", "through").map((x) => x.to), ["N1"]);
  assert.deepEqual(destinations(scOf(byName("split_carriageway_north")), "N2", "u_turn"), []);
});

test("explicit split overrides lanes; invalid entries are ignored", () => {
  const sc = scOf(byName("explicit_split_override"));
  const d = destinations(sc, "E", "right");
  assert.deepEqual(d.map((x) => [x.to, x.share]), [["NP", 0.75], ["N", 0.25]]);
  const all0 = destinations(scOf(byName("explicit_split_all_zero_ignored")), "E", "right");
  assert.deepEqual(all0.map((x) => [x.to, x.share]), [["N", 0.75], ["NP", 0.25]]);
});
