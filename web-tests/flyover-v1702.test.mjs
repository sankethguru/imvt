import test from "node:test";
import assert from "node:assert/strict";
import * as E from "../imvt/web/js/scenario-edit.js";
import { setArmLevels, armLevels } from "../imvt/web/js/road-levels.js";
import { buildGeometry } from "../imvt/web/js/geom.js";
import { deckSpines, gradeSepSpines } from "../imvt/web/js/deck.js";
import { readFileSync } from "node:fs";

const tmpl = () => JSON.parse(readFileSync(new URL("./ui-template4.json", import.meta.url)));
const arm = (s, id) => s.approaches.find((a) => a.id === id);

test("gradePartner: the opposite arm of a plain crossing, never a side road", () => {
  const s = tmpl();
  const bearing = (id) => arm(s, id).bearing_deg;
  const n = s.approaches[0].id;
  const p = E.gradePartner(s, n);
  assert.ok(p && p.reason === "opposite");
  const diff = Math.abs((((bearing(p.id) - bearing(n)) % 360) + 360) % 360 - 180);
  assert.ok(diff <= E.PARTNER_OPPOSITE_TOL_DEG);
  assert.equal(E.gradePartner(s, "nope"), null);
});

test("gradePartner: ignores exit-only roads", () => {
  const s = tmpl();
  const n = s.approaches[0].id, opp = E.gradePartner(s, n).id;
  const oneWay = E.setOneWay(s, opp, "exit");
  assert.equal(E.gradePartner(oneWay, n), null, "an exit-only road cannot go over the junction");
});

test("gradePartner: prefers an opposite arm of the same parallel group; falls back to a group member", () => {
  const s = tmpl();
  const n = s.approaches[0];
  const third = s.approaches.find((a) => a !== n && Math.abs((((a.bearing_deg - n.bearing_deg) % 360) + 360) % 360 - 180) > 60);
  const g = JSON.parse(JSON.stringify(s));
  for (const a of g.approaches) a.parallel_group = null;
  arm(g, n.id).parallel_group = "P1"; arm(g, third.id).parallel_group = "P1";
  // an opposite arm still wins (reason "opposite"); with it removed from consideration the group member is found
  assert.equal(E.gradePartner(g, n.id).reason, "opposite");
  const noOpp = JSON.parse(JSON.stringify(g));
  for (const a of noOpp.approaches) if (a.id !== n.id && a.id !== third.id) a.exit_only = true;
  assert.deepEqual(E.gradePartner(noOpp, n.id), { id: third.id, reason: "group" });
});

test("setGradeSepWithPartner sets both roads in one new scenario", () => {
  const s = tmpl();
  const n = s.approaches[0].id, p = E.gradePartner(s, n).id;
  const both = E.setGradeSepWithPartner(s, n, "flyover");
  assert.equal(E.getGradeSep(arm(both, n)), "flyover");
  assert.equal(E.getGradeSep(arm(both, p)), "flyover");
  assert.equal(E.getGradeSep(arm(s, n)), "none", "input untouched");
  // the through movements of both are grade separated
  for (const id of [n, p]) assert.equal(both.movements.find((m) => m.from_approach === id && m.turn === "through").grade_separated, true);
});

test("undo of road-card edits: grade_sep and Starts at / Ends at come back through the history", () => {
  let cur = tmpl();
  const h = E.createHistory(50);
  const n = cur.approaches[0].id;
  const orig = JSON.stringify(cur);
  const commit = (next) => { assert.notEqual(next, cur); h.push(cur); cur = next; };
  commit(setArmLevels(cur, n, "flyover", "ground"));
  assert.deepEqual(armLevels(arm(cur, n)), { from: "flyover", to: "ground" });
  commit(E.setGradeSep(cur, n, "flyover"));
  assert.equal(E.getGradeSep(arm(cur, n)), "flyover");
  assert.ok(h.canUndo() && !h.canRedo());
  cur = h.undo(cur);
  assert.equal(E.getGradeSep(arm(cur, n)), "none");
  assert.ok(h.canRedo());
  cur = h.undo(cur);
  assert.equal(JSON.stringify(cur), orig);
  cur = h.redo(cur);
  assert.deepEqual(armLevels(arm(cur, n)), { from: "flyover", to: "ground" });
});

test("a partner added in the same step (amend) is reverted by one undo", () => {
  let cur = tmpl();
  const h = E.createHistory(50);
  const n = cur.approaches[0].id, p = E.gradePartner(cur, n).id;
  h.push(cur); cur = E.setGradeSep(cur, n, "flyover");      // the edit
  cur = E.setGradeSep(cur, p, "flyover");                   // "Yes": amended, no new history entry
  assert.equal(h.size(), 1);
  cur = h.undo(cur);
  assert.equal(E.getGradeSep(arm(cur, n)), "none");
  assert.equal(E.getGradeSep(arm(cur, p)), "none");
});

test("gradeSepSpines: a flyover road gets a deck across the junction to the opposite road; an underpass one is separate", () => {
  const s = tmpl();
  const n = s.approaches[0].id, p = E.gradePartner(s, n).id;
  const fly = E.setGradeSep(s, n, "flyover");
  const g = buildGeometry(fly);
  const decks = deckSpines(g);
  assert.equal(decks.length, 1);
  assert.deepEqual([decks[0].from, decks[0].to].sort(), [n, p].sort());
  assert.ok(decks[0].spine.length >= 3 && decks[0].half > 1);
  assert.equal(gradeSepSpines(g, "underpass").length, 0);
  const under = buildGeometry(E.setGradeSep(s, n, "underpass"));
  assert.equal(deckSpines(under).length, 0);
  const u = gradeSepSpines(under, "underpass");
  assert.equal(u.length, 1);
  assert.equal(u[0].kind, "underpass");
});
