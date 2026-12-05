import test from "node:test";
import assert from "node:assert/strict";
import { layoutFlowDiagram, meanPcu } from "../imvt/web/js/flow-diagram.js";
import { losColor } from "../imvt/web/js/logic.js";

const MIX = { car: 0.3, two_wheeler: 0.4, auto: 0.15, bus: 0.08, truck: 0.05, bicycle: 0.02 };
const F = { two_wheeler: 0.5, auto: 1.2, car: 1, bus: 2.2, truck: 2.2, bicycle: 0.4 };
const meanRef = Object.entries(MIX).reduce((s, [k, v]) => s + v * F[k], 0);
const ap = (id, name, b, x = {}) => ({ id, name, bearing_deg: b, lanes: 2, exit_lanes: 2, lane_width_m: 3.5, free_left: false, exit_only: false, ...x });
const mv = (f, t, v, x = {}) => ({ from_approach: f, turn: t, volume_vph: v, allowed: true, grade_separated: false, ...x });
const base = (approaches, movements) => ({ name: "S", approaches, movements, control: { type: "signal", phases: [] }, vehicle_mix: MIX, pcu_factors: F });
const four = (movements) => base([ap("N", "A", 0), ap("E", "B", 90), ap("S", "A", 180), ap("W", "B", 270)], movements);
const full = () => four([
  mv("N", "left", 100), mv("N", "through", 1000), mv("N", "right", 200),
  mv("E", "left", 50), mv("E", "through", 300), mv("S", "through", 800), mv("W", "right", 120),
]);

test("meanPcu replicates sum(mix x factor)", () => {
  assert.ok(Math.abs(meanPcu(full()) - meanRef) < 1e-9);
});

test("box totals equal sum of movement PCU and vehicles", () => {
  const L = layoutFlowDiagram(full());
  const nIn = L.boxes.find((b) => b.kind === "in" && b.arm === "N");
  assert.equal(nIn.veh, 1300);
  assert.ok(Math.abs(nIn.pcu - 1300 * meanRef) < 1e-6);
  assert.equal(nIn.line2, "(1300)");
  assert.equal(nIn.line1, String(Math.round(1300 * meanRef)));
  // exit totals: S receives N through (1000) + E right? E right absent; W left absent => 1000 + nothing
  const sOut = L.boxes.find((b) => b.kind === "out" && b.arm === "S");
  assert.equal(sOut.veh, 1000 + 50 + 120); // N through, E left, W right
  const totalIn = L.boxes.filter((b) => b.kind === "in").reduce((s, b) => s + b.veh, 0);
  const totalOut = L.boxes.filter((b) => b.kind === "out").reduce((s, b) => s + b.veh, 0);
  assert.equal(totalIn, totalOut);
});

test("ribbon widths are monotonic in volume and bounded", () => {
  const L = layoutFlowDiagram(full());
  const rs = [...L.ribbons].sort((a, b) => a.pcu - b.pcu);
  for (let i = 1; i < rs.length; i++) assert.ok(rs[i].width >= rs[i - 1].width);
  for (const r of rs) { assert.ok(r.width >= 1.5 && r.width <= 28.0001); assert.match(r.d, /^M[\d.\- ]+C/); }
  assert.equal(rs[rs.length - 1].width, 28);
  assert.ok(rs.every((r) => !r.freeLeft));
});

test("LOS colours come from results, grey otherwise", () => {
  const s = full();
  const none = layoutFlowDiagram(s);
  assert.ok(none.ribbons.every((r) => r.color === "#4a4f55" && r.los == null));
  assert.equal(none.arms.filter((a) => a.vc).length, 0);
  const res = {
    engine: "analytic",
    movements: s.movements.map((m) => ({ from_approach: m.from_approach, turn: m.turn, los: m.turn === "through" ? "F" : "B" })),
    approaches: [{ approach: "N", v_c: 1.45, los: "F" }, { approach: "W", v_c: 0.48, los: "C" }],
  };
  const L = layoutFlowDiagram(s, res);
  for (const r of L.ribbons) assert.equal(r.color, losColor(r.turn === "through" ? "F" : "B"));
  const n = L.arms.find((a) => a.id === "N");
  assert.equal(n.vc.line1, "V/C = 1.45");
  assert.equal(n.vc.line2, "LOS = F");
  assert.equal(L.arms.find((a) => a.id === "E").vc, null);
  assert.match(L.title.note, /planning-level/);
});

test("banned and zero-volume movements are omitted; flyover dashed; zero scenario ok", () => {
  const s = four([mv("N", "through", 500), mv("N", "left", 300, { allowed: false }), mv("E", "through", 0), mv("S", "through", 400, { grade_separated: true })]);
  const L = layoutFlowDiagram(s);
  assert.deepEqual(L.ribbons.map((r) => r.key).sort(), ["N|through", "S|through"]);
  assert.equal(L.ribbons.find((r) => r.key === "S|through").dashed, true);
  assert.equal(L.ribbons.find((r) => r.key === "N|through").dashed, false);
  assert.equal(L.boxes.find((b) => b.kind === "in" && b.arm === "N").veh, 500);
  const z = layoutFlowDiagram(four([]));
  assert.equal(z.ribbons.length, 0);
  assert.equal(z.boxes.filter((b) => b.kind === "in").length, 4);
  assert.equal(z.boxes[0].line1, "0");
});

test("exit-only arm has no inbound box but an exit box; free-left flagged", () => {
  const s = base([ap("N", "A", 0), ap("S", "A", 180, { lanes: 0, exit_only: true }), ap("E", "B", 90, { free_left: true })],
    [mv("N", "through", 400), mv("E", "left", 200)]);
  const L = layoutFlowDiagram(s);
  assert.equal(L.boxes.filter((b) => b.kind === "in" && b.arm === "S").length, 0);
  assert.equal(L.boxes.filter((b) => b.kind === "out" && b.arm === "S").length, 1);
  assert.equal(L.ribbons.find((r) => r.key === "E|left").freeLeft, true);
  assert.equal(L.ribbons.find((r) => r.key === "E|left").to, "S");
});

test("T-junction: missing arm drops the movement that would need it", () => {
  const s = base([ap("E", "B", 90), ap("S", "A", 180), ap("W", "B", 270)],
    [mv("E", "left", 100), mv("E", "through", 300), mv("E", "right", 100), mv("S", "left", 50), mv("S", "through", 200), mv("S", "right", 70)]);
  const L = layoutFlowDiagram(s);
  const keys = L.ribbons.map((r) => `${r.key}>${r.to}`).sort();
  assert.deepEqual(keys, ["E|left>S", "E|through>W", "S|left>W", "S|right>E"].sort());
  assert.equal(L.arms.length, 3);
});

test("left-hand traffic: inbound box sits on the driver's left of each arm", () => {
  const L = layoutFlowDiagram(full());
  const box = (id) => L.boxes.find((b) => b.kind === "in" && b.arm === id);
  assert.ok(box("N").cx > L.cx);   // N arm: inbound east of axis
  assert.ok(box("S").cx < L.cx);
  assert.ok(box("E").cy > L.cy);   // E arm: inbound south of axis
  assert.ok(box("W").cy < L.cy);
});

test("5-arm layout at arbitrary bearings", () => {
  const s = base([0, 72, 144, 216, 288].map((b, i) => ap("A" + i, "R" + i, b)),
    ["A0", "A1", "A2", "A3", "A4"].flatMap((id) => [mv(id, "left", 100), mv(id, "through", 400), mv(id, "right", 100)]));
  const L = layoutFlowDiagram(s);
  assert.equal(L.arms.length, 5);
  assert.equal(L.boxes.filter((b) => b.kind === "in").length, 5);
  assert.ok(L.ribbons.length >= 10);
  for (const r of L.ribbons) assert.ok(!/NaN/.test(r.d + r.arrow));
});

test("title joins unique road names with ' x '", () => {
  assert.equal(layoutFlowDiagram(full()).title.text, "A x B");
  assert.equal(layoutFlowDiagram(full(), null, { title: "T", subtitle: "SUB" }).title.subtitle, "SUB");
});

test("destination parity with engine geometry.destination (skewed arms, 60 deg cap)", () => {
  const sk = base([ap("A", "a", 0), ap("B", "b", 80), ap("C", "c", 200), ap("D", "d", 275, { exit_lanes: 0 })],
    ["A", "B", "C", "D"].flatMap((id) => [mv(id, "left", 10), mv(id, "through", 10), mv(id, "right", 10), mv(id, "u_turn", 10)]));
  const got = Object.fromEntries(layoutFlowDiagram(sk).ribbons.map((r) => [r.key, r.to]));
  // expected from imvt.engine.geometry.destination (D excluded as exit_lanes == 0)
  assert.deepEqual(got, {
    "A|left": "B", "A|through": "C", "A|u_turn": "A",
    "B|left": "C", "B|through": "C", "B|right": "A", "B|u_turn": "B",
    "C|through": "A", "C|right": "B", "C|u_turn": "C",
    "D|left": "A", "D|through": "B", "D|right": "C",
  });
  const t = base([ap("E", "b", 90), ap("S", "a", 180), ap("W", "b", 270)], [mv("E", "right", 5), mv("E", "through", 5)]);
  assert.deepEqual(layoutFlowDiagram(t).ribbons.map((r) => r.key), ["E|through"]);
});

test("free-left is thin and labelled; junction polygon present", () => {
  const s = four([mv("N", "left", 800), mv("N", "through", 900)]);
  s.approaches[0].free_left = true;
  const L = layoutFlowDiagram(s);
  const fl = L.ribbons.find((r) => r.key === "N|left");
  assert.ok(fl.freeLeft && fl.width <= 3);
  assert.equal(fl.freeLabel.text, "free left");
  assert.ok(L.junction.length >= 8);
});

test("ribbon labels do not overlap each other in the 4-arm case", () => {
  const L = layoutFlowDiagram(full());
  const bb = L.ribbons.map((r) => { const l = r.label; const a = l.rot * Math.PI / 180;
    const hx = (Math.abs(Math.cos(a)) * l.w + Math.abs(Math.sin(a)) * l.h) * l.scale / 2;
    const hy = (Math.abs(Math.sin(a)) * l.w + Math.abs(Math.cos(a)) * l.h) * l.scale / 2;
    return [l.x - hx, l.x + hx, l.y - hy, l.y + hy]; });
  let n = 0;
  for (let i = 0; i < bb.length; i++) for (let j = i + 1; j < bb.length; j++)
    if (bb[i][0] < bb[j][1] && bb[i][1] > bb[j][0] && bb[i][2] < bb[j][3] && bb[i][3] > bb[j][2]) n++;
  assert.equal(n, 0);
});
