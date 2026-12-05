import test from "node:test";
import assert from "node:assert/strict";
import { createDebouncer, createSimCore, MAX_WAIT_MS } from "../imvt/web/js/sim-layer.js";
import { designHeadline, pctChange, formatClock } from "../imvt/web/js/headline.js";

/** Deterministic timers for the debouncer. */
function fakeTimers() {
  let now = 0, id = 0;
  const q = new Map();
  return {
    now: () => now,
    timers: { setTimeout: (f, ms) => { q.set(++id, { f, at: now + ms }); return id; }, clearTimeout: (i) => q.delete(i) },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...q.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        q.delete(next[0]); now = next[1].at; next[1].f();
      }
      now = end;
    },
    pending: () => q.size,
  };
}

const MIX = { two_wheeler: 0.55, car: 0.25, auto: 0.10, bus: 0.04, truck: 0.03, bicycle: 0.03 };
function junction({ arms = 4, vol = 300, name = "A" } = {}) {
  const all = [["N", 0], ["E", 90], ["S", 180], ["W", 270]];
  const use = arms === 3 ? [all[0], all[1], all[3]] : all;
  const approaches = use.map(([id, b]) => ({ id, name: id, bearing_deg: b, lanes: 2, exit_lanes: 2, lane_width_m: 3.5, free_left: false, exit_only: false, median_m: 0, length_m: 120 }));
  const movements = [];
  for (const a of approaches) for (const t of ["left", "through", "right"]) movements.push({ from_approach: a.id, turn: t, volume_vph: vol, allowed: true, grade_separated: false });
  const phases = approaches.map((a) => ({ name: a.id, green_s: 25, movements: ["left", "through", "right"].map((t) => ({ from_approach: a.id, turn: t })) }));
  return { name, approaches, movements, vehicle_mix: { ...MIX }, control: { type: "signal", phases, amber_s: 3, all_red_s: 2 } };
}

test("debouncer: calls within the wait coalesce into one trailing call", () => {
  const T = fakeTimers(); let n = 0;
  const d = createDebouncer(() => n++, { wait: 120, timers: T.timers, now: T.now });
  d.schedule(); T.advance(50); d.schedule(); T.advance(50); d.schedule();
  assert.equal(n, 0); assert.equal(d.pending, true);
  T.advance(119); assert.equal(n, 0);
  T.advance(2); assert.equal(n, 1); assert.equal(d.pending, false);
});

test("debouncer: continuous edits still rebuild within the 300 ms max wait", () => {
  const T = fakeTimers(); const times = [];
  const d = createDebouncer(() => times.push(T.now()), { wait: 120, maxWait: MAX_WAIT_MS, timers: T.timers, now: T.now });
  for (let t = 0; t < 1000; t += 30) { d.schedule(); T.advance(30); } // a drag: an edit every 30 ms for 1 s
  T.advance(200);
  assert.ok(times.length >= 3, `fired ${times.length}x during the drag`);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] <= MAX_WAIT_MS + 1, `gap ${times[i] - times[i - 1]}`);
  assert.ok(times[0] <= MAX_WAIT_MS);
});

test("debouncer: flush runs now, cancel drops", () => {
  const T = fakeTimers(); let n = 0;
  const d = createDebouncer(() => n++, { timers: T.timers, now: T.now });
  d.schedule(); d.flush(); assert.equal(n, 1); T.advance(1000); assert.equal(n, 1);
  d.schedule(); d.cancel(); T.advance(1000); assert.equal(n, 1);
});

test("core starts with traffic already on the road (warm-up) and exposes live stats", () => {
  const c = createSimCore({ scenario: junction(), seed: 1 });
  const st = c.stats();
  assert.ok(st.inNetwork > 10, `vehicles on the road at t=0: ${st.inNetwork}`);
  assert.equal(st.simTime, 0);
  c.advance(30);
  assert.ok(c.stats().simTime >= 29.9 && c.stats().series.length > 0);
  assert.ok(c.stats().throughput_vpm > 0);
  c.destroy();
});

test("setScenario rebuilds after the debounce with the LATEST scenario, keeping clock, speed and demand", () => {
  const T = fakeTimers();
  const c = createSimCore({ scenario: junction(), seed: 1, speed: 5, demand: 1.3, timers: T.timers, now: T.now });
  const clock = c.clock;
  clock.setTwoWheelerShare(0.3);
  assert.equal(c.geometry.arms.length, 4); assert.equal(c.rebuilds, 1);
  c.setScenario(junction({ arms: 3 })); T.advance(40);
  c.setScenario(junction({ arms: 3, vol: 500 })); T.advance(40);
  const last = junction({ arms: 3, vol: 700 }); c.setScenario(last);
  assert.equal(c.rebuilds, 1, "nothing rebuilt yet");
  assert.equal(c.geometry.arms.length, 4, "old sim keeps drawing until the rebuild");
  assert.equal(c.scenario, last);
  T.advance(MAX_WAIT_MS);
  assert.equal(c.rebuilds, 2, "three rapid edits, one rebuild");
  assert.equal(c.geometry.arms.length, 3);
  assert.equal(c.sim.getDemandScale(), 1.3);
  assert.equal(c.sim.getTwoWheelerShare(), 0.3);
  assert.equal(clock.speed, 5); assert.strictEqual(c.clock, clock);
  c.destroy();
});

test("lane discipline is per design, applied live without a rebuild, and survives a rebuild", () => {
  const a = junction({ name: "A" }), b = junction({ name: "B" });
  const ca = createSimCore({ scenario: a, seed: 1 });
  const cb = createSimCore({ scenario: b, seed: 1, linkedTo: ca });
  assert.equal(ca.laneDiscipline, 1); assert.equal(ca.sim.getLaneDiscipline(), 1);
  const rebuilds = ca.rebuilds;
  let draws = 0; cb.handlers.draw = () => draws++;
  cb.setLaneDiscipline(0);
  assert.equal(cb.sim.getLaneDiscipline(), 0); assert.equal(ca.sim.getLaneDiscipline(), 1, "A and B differ");
  assert.equal(b.lane_discipline, 0, "stored in the scenario"); assert.equal(a.lane_discipline, undefined);
  assert.equal(cb.rebuilds, 1); assert.equal(ca.rebuilds, rebuilds, "no rebuild");
  assert.ok(draws >= 1, "redraws so the lane markings fade");
  ca.advance(5); cb.advance(5);
  cb.setLaneDiscipline(0.35); cb.flush();
  assert.equal(cb.laneDiscipline, 0.35);
  cb.setScenario(b, { immediate: true });
  assert.equal(cb.sim.getLaneDiscipline(), 0.35, "a rebuilt sim keeps it");
  ca.destroy(); cb.destroy();
});

test("immediate and flush rebuild synchronously", () => {
  const T = fakeTimers();
  const c = createSimCore({ scenario: junction(), timers: T.timers, now: T.now });
  c.setScenario(junction({ arms: 3 }), { immediate: true });
  assert.equal(c.geometry.arms.length, 3); assert.equal(c.rebuilds, 2);
  c.setScenario(junction());
  c.flush();
  assert.equal(c.geometry.arms.length, 4); assert.equal(c.rebuilds, 3);
  c.destroy();
});

test("a linked pair restarts together on one edit (one rebuild each) and stays in lock-step", () => {
  const T = fakeTimers();
  const a = createSimCore({ scenario: junction(), seed: 7, timers: T.timers, now: T.now });
  const b = createSimCore({ scenario: junction({ name: "B" }), seed: 7, linkedTo: a, timers: T.timers, now: T.now });
  assert.strictEqual(a.clock, b.clock);
  a.advance(45); b.advance(45);
  assert.ok(a.stats().simTime > 40);
  a.setScenario(junction({ arms: 3 })); b.setScenario(junction({ arms: 3, name: "B2" }));
  T.advance(MAX_WAIT_MS);
  assert.equal(a.rebuilds, 2); assert.equal(b.rebuilds, 2, "no double rebuild from two pending debounces");
  assert.equal(a.stats().simTime, b.stats().simTime, "both restart at the same sim time");
  assert.equal(a.geometry.arms.length, 3); assert.equal(b.geometry.arms.length, 3);
  // identical scenario + seed => identical traffic (common random numbers)
  a.advance(20); b.advance(20);
  assert.equal(a.stats().spawned, b.stats().spawned);
  a.destroy(); b.destroy();
});

test("a half-finished edit (invalid scenario) keeps the last good sim running", () => {
  const T = fakeTimers();
  const c = createSimCore({ scenario: junction(), timers: T.timers, now: T.now });
  const before = c.sim;
  c.setScenario({ name: "broken", approaches: null, movements: [], control: {} }, { immediate: true });
  assert.ok(c.error, "error recorded");
  assert.strictEqual(c.sim, before);
  c.setScenario(junction({ arms: 3 }), { immediate: true });
  assert.equal(c.error, null); assert.equal(c.geometry.arms.length, 3);
  c.destroy();
});

test("onTick listeners, play/pause state and destroy", () => {
  const c = createSimCore({ scenario: junction() });
  assert.equal(c.playing, false);
  c.play(); assert.equal(c.playing, true); c.pause(); assert.equal(c.playing, false);
  let n = 0; const off = c.onTick(() => n++);
  c.clock.ticks.forEach((fn) => fn(c.clock)); assert.equal(n, 1); off();
  c.clock.ticks.forEach((fn) => fn(c.clock)); assert.equal(n, 1);
  c.destroy(); assert.equal(c.clock.views.size, 0);
});

test("designHeadline: waiting, identical, better, worse, mixed, free-flowing", () => {
  const st = (o) => ({ simTime: 90, avgQueue: 10, avg_delay_s: 30, ...o });
  assert.equal(designHeadline(st({ simTime: 20 }), st({ simTime: 20 })).kind, "waiting");
  assert.match(designHeadline(st({ simTime: 20 }), st({ simTime: 20 })).text, /20 of 60 s/);
  assert.equal(designHeadline(st(), st(), { identical: true }).kind, "identical");
  const better = designHeadline(st(), st({ avgQueue: 6.5, avg_delay_s: 21.6 }));
  assert.equal(better.kind, "better"); assert.equal(better.text, "Design B: queues −35%, delay −28%");
  const worse = designHeadline(st(), st({ avgQueue: 15, avg_delay_s: 45 }));
  assert.equal(worse.kind, "worse"); assert.equal(worse.text, "Design B: queues +50%, delay +50%");
  assert.equal(designHeadline(st(), st({ avgQueue: 5, avg_delay_s: 45 })).kind, "mixed");
  assert.equal(designHeadline(st({ avgQueue: 0.2, avg_delay_s: 0.5 }), st({ avgQueue: 0, avg_delay_s: 0 })).kind, "same");
  assert.equal(designHeadline(st(), st({ avgQueue: 10.1, avg_delay_s: 30.2 })).kind, "same");
  assert.equal(pctChange(0.4, 1), null); assert.equal(pctChange(10, 5), -50);
  assert.equal(formatClock(75), "1:15"); assert.equal(formatClock(-3), "0:00");
});
