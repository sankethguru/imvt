// IMVT green wave (JS mirror of imvt/greenwave.py). Pure (no DOM). Parity-tested against web-tests/greenwave-v08.json.
//
//   greenWavePlan(network, { webster })  -> { route, cycle_s, speed_kmh, direction, offsets_s, greens_s, distances_m, travel_s, warnings }
//   greenWaveOffsets(network, opts)      -> { J1: 0, J2: 18, ... }
//   applyGreenWave(network, opts)        -> { network (a copy with offsets, scaled greens, fixed timing, enabled), plan }
//   routeInfo(network)                   -> [{ id, scenario, in_arm, out_arm, dist_m }]  (throws Error for an unusable route)
//
// `webster(scenario) -> { cycle_s, greens_s }` is optional: the analytic engine's Webster timing is not mirrored in JS, so a junction
// with `control.auto_timing` uses it when given (the UI can fetch it from the API), else its fixed greens plus a warning.
// Model (see the Python docstring): common cycle = the largest route cycle, greens scaled to it; the first junction keeps offset 0;
// offset_k + s_k = offset_1 + s_1 + D_k / v (mod C), where s_k is the start of the first phase serving the through movement from the
// entry arm. direction "both" searches whole-second offsets minimising the squared misalignment of both directions.
import { destination } from "./destinations.js";
import { linkBetween, linkLengthM, solveVolumes, clone } from "./network-solve.js";

export const MIN_GREEN_S = 5;
export const MAX_GREEN_S = 180;

const roundHalfUp = (x) => Math.floor(x + 0.5);
const pmod = (x, c) => ((x % c) + c) % c;
export const wrap = (x, cycle) => pmod(x + cycle / 2, cycle) - cycle / 2;
const wrapPos = (x, cycle) => pmod(x, cycle);

function throughSource(sc, target) {
  for (const a of sc.approaches) if (a.id !== target && a.lanes > 0 && destination(sc, a.id, "through") === target) return a.id;
  return null;
}

export function routeInfo(network) {
  const route = (network.green_wave && network.green_wave.route) || [];
  if (route.length < 2) throw new Error("a green wave needs a route of at least 2 junctions");
  if (new Set(route).size !== route.length) throw new Error("a green wave route cannot visit a junction twice");
  const byid = new Map(network.junctions.map((j) => [j.id, j]));
  const out = [];
  let dist = 0, prevArm = null;
  route.forEach((jid, k) => {
    const j = byid.get(jid);
    const sc = j.scenario;
    if (!sc.control || sc.control.type !== "signal" || !(sc.control.phases || []).length) throw new Error(`green wave route junction ${jid} is not signal-controlled`);
    let inArm = prevArm, outArm = null, length = 0;
    if (k + 1 < route.length) {
      const f = linkBetween(network, jid, route[k + 1]);
      if (!f) throw new Error(`green wave route: ${jid} and ${route[k + 1]} are not joined by a link`);
      outArm = f.mine; prevArm = f.theirs; length = linkLengthM(network, f.link);
    }
    if (k === 0) inArm = outArm ? throughSource(sc, outArm) : null;
    else if (outArm == null) outArm = inArm ? destination(sc, inArm, "through") : null;
    out.push({ id: jid, scenario: sc, in_arm: inArm, out_arm: outArm, dist_m: dist });
    dist += length;
  });
  return out;
}

function timingOf(j, solved, webster) {
  const ctl = j.scenario.control;
  if (ctl.auto_timing && webster) {
    const sc = solved ? solved.junctions.find((x) => x.id === j.id).scenario : j.scenario;
    const t = webster(sc);
    return { greens: t.greens_s.slice(), cycle: t.cycle_s, auto: true };
  }
  const amber = ctl.amber_s ?? 3, allRed = ctl.all_red_s ?? 2;
  const greens = ctl.phases.map((p) => p.green_s);
  return { greens, cycle: greens.reduce((a, g) => a + g + amber + allRed, 0), auto: false };
}

export function scaleGreens(sc, greens, cycle) {
  const lost = (sc.control.amber_s ?? 3) + (sc.control.all_red_s ?? 2);
  const total = greens.reduce((a, g) => a + g + lost, 0);
  const k = total > 0 ? cycle / total : 1;
  return greens.map((g) => Math.min(MAX_GREEN_S, Math.max(MIN_GREEN_S, (g + lost) * k - lost)));
}

function phaseOf(sc, arm, greens) {
  if (arm == null) return [0, 0];
  const ctl = sc.control, lost = (ctl.amber_s ?? 3) + (ctl.all_red_s ?? 2);
  let t = 0;
  for (let i = 0; i < ctl.phases.length; i++) {
    const g = greens[i];
    if ((ctl.phases[i].movements || []).some((r) => r.from_approach === arm && r.turn === "through")) return [t, g];
    t += g + lost;
  }
  return [0, 0];
}

function entryArm(rj, k, n, direction) {
  if (direction === "forward") return rj.in_arm;
  if (k === n - 1) return rj.in_arm ? throughSource(rj.scenario, rj.in_arm) : null;
  return rj.out_arm;
}

function searchOffsets(n, cycle, fwd, bwd, sF, sB) {
  if (bwd == null) return Array.from({ length: n }, (_, k) => roundHalfUp(wrapPos(fwd[k] + sF[0] - sF[k], cycle)));
  const steps = Math.max(1, roundHalfUp(cycle));
  let bestCost = Infinity, best = [];
  const fErr = (k, ok) => wrap(ok + sF[k] - sF[0] - fwd[k], cycle);
  const bErr = (k, ok, olast) => wrap(ok + sB[k] - (olast + sB[n - 1]) - bwd[k], cycle);
  for (let last = 0; last < steps; last++) {
    if (n === 1) continue;
    const olast = last;
    let cost = fErr(n - 1, olast) ** 2;
    const offs = new Array(n).fill(0);
    offs[n - 1] = olast;
    cost += bErr(0, 0, olast) ** 2;
    for (let k = 1; k < n - 1; k++) {
      let kb = 0, kc = Infinity;
      for (let o = 0; o < steps; o++) {
        const c = fErr(k, o) ** 2 + bErr(k, o, olast) ** 2;
        if (c < kc - 1e-9) { kb = o; kc = c; }
      }
      offs[k] = kb; cost += kc;
    }
    if (cost < bestCost - 1e-9) { bestCost = cost; best = offs; }
  }
  return best;
}

export function greenWavePlan(network, { webster = null } = {}) {
  const gw = network.green_wave || {};
  const info = routeInfo(network);
  const warnings = [];
  const byid = new Map(network.junctions.map((j) => [j.id, j]));
  let solved = null;
  if (webster && info.some((rj) => byid.get(rj.id).scenario.control.auto_timing)) solved = solveVolumes(network);
  for (const rj of info) if (byid.get(rj.id).scenario.control.auto_timing && !webster) warnings.push(`${rj.id}: auto timing needs the Webster function; its fixed greens are used`);
  const timings = new Map(info.map((rj) => [rj.id, timingOf(byid.get(rj.id), solved, webster)]));
  const cycle = Math.max(...[...timings.values()].map((t) => t.cycle));
  const greens = {};
  for (const rj of info) greens[rj.id] = scaleGreens(rj.scenario, timings.get(rj.id).greens, cycle);
  const n = info.length, speed = gw.speed_kmh ?? 30, direction = gw.direction || "both", v = speed / 3.6;
  const sF = [], sB = [];
  info.forEach((rj, k) => {
    for (const [dir, bucket] of [["forward", sF], ["backward", sB]]) {
      const arm = entryArm(rj, k, n, dir);
      if (arm == null && (dir === "forward" || direction === "both")) warnings.push(`${rj.id}: no straight-through road along the route (${dir}); phase start ignored`);
      bucket.push(phaseOf(rj.scenario, arm, greens[rj.id])[0]);
    }
  });
  const dist = info.map((rj) => rj.dist_m), total = dist[dist.length - 1];
  const fwd = dist.map((d) => d / v);
  const bwd = direction === "both" ? dist.map((d) => (total - d) / v) : null;
  const offs = searchOffsets(n, cycle, fwd, bwd, sF, sB);
  offs.forEach((o, k) => { if (o >= 300) { warnings.push(`${info[k].id}: offset ${o.toFixed(0)} s exceeds 300 s; wrapped`); offs[k] = o % 300; } });
  const offsets_s = {}, distances_m = {}, travel_s = {};
  info.forEach((rj, k) => { offsets_s[rj.id] = offs[k]; distances_m[rj.id] = rj.dist_m; travel_s[rj.id] = fwd[k]; });
  return { route: [...gw.route], cycle_s: cycle, speed_kmh: speed, direction, offsets_s, greens_s: greens, distances_m, travel_s, warnings };
}

export function greenWaveOffsets(network, opts) { return greenWavePlan(network, opts).offsets_s; }

/** A copy of the network with the plan applied: offsets, scaled greens, fixed timing and the green wave enabled. */
export function applyGreenWave(network, opts) {
  const plan = greenWavePlan(network, opts);
  const out = clone(network);
  for (const j of out.junctions) {
    if (!(j.id in plan.offsets_s)) continue;
    j.offset_s = plan.offsets_s[j.id];
    j.scenario.control.phases.forEach((p, i) => { p.green_s = plan.greens_s[j.id][i]; });
    j.scenario.control.auto_timing = false;
  }
  out.green_wave.enabled = true;
  return { network: out, plan };
}
