// IMVT network volume solver (JS mirror of imvt/network.py `solve_volumes`). Pure (no DOM), parity-tested against Python with
// web-tests/network-v08.json.
//
//   solveVolumes(network)  -> a copy of the network with every movement's volume_vph derived from `inflows` and `turns`
//   solveFlows(network)    -> { demand: {"J1:N:left": vph}, arrivals: {"J1:N": vph}, exits: {...}, shares: {"J1:N": {turn: share}},
//                               converged, iterations, warnings, boundary_in, boundary_out, lost }
//   turnShares(network)    -> { "J1:N": { left: .2, through: .6, ... } } the normalised turn shares (over the usable movements) per arm
//   linkLengthM(network, link), linkBetween(network, ja, jb)
//
// Rules (same as Python): turn percentages are normalised over the allowed movements that have a destination road; an arm without
// percentages keeps its current movement-volume shares, else 60/20/20 through/left/right. A boundary arm without an inflow keeps the
// junction's current volume on that arm. Traffic leaving by a linked arm arrives at the neighbour; the loop of a 2x2 grid is solved by
// a fixed-point iteration (50 iterations, 0.01 veh/h). Capacity capping and spillback belong to the analytic engine and are not mirrored.
import { destinations } from "./destinations.js";

export const FIXED_POINT_TOL_VPH = 0.01;
export const FIXED_POINT_MAX_ITER = 50;
const DEFAULT_TURN_SPLIT = { through: 0.6, left: 0.2, right: 0.2 };

export const clone = (x) => JSON.parse(JSON.stringify(x));
export const armKey = (jid, arm) => `${jid}:${arm}`;

export function linkLengthM(network, link) {
  const arm = (r) => {
    const j = network.junctions.find((x) => x.id === r.junction);
    const a = j && j.scenario.approaches.find((x) => x.id === r.arm);
    return a ? (a.length_m ?? 120) : 0;
  };
  return arm(link.a) + arm(link.b);
}

/** The first link joining junctions ja and jb: { link, mine (arm at ja), theirs (arm at jb) } or null. */
export function linkBetween(network, ja, jb) {
  for (const link of network.links || []) {
    if (link.a.junction === ja && link.b.junction === jb) return { link, mine: link.a.arm, theirs: link.b.arm };
    if (link.a.junction === jb && link.b.junction === ja) return { link, mine: link.b.arm, theirs: link.a.arm };
  }
  return null;
}

/** arm key -> partner arm key across a link road. */
export function partners(network) {
  const out = new Map();
  for (const l of network.links || []) {
    const a = armKey(l.a.junction, l.a.arm), b = armKey(l.b.junction, l.b.arm);
    out.set(a, b); out.set(b, a);
  }
  return out;
}

function sharesOf(pct, volumes) {
  const turns = Object.keys(volumes);
  if (!turns.length) return {};
  if (pct) {
    const w = {}; let total = 0;
    for (const t of turns) { w[t] = Number(pct[t] ?? 0) || 0; total += w[t]; }
    if (total > 0) { const o = {}; for (const t of turns) if (w[t] > 0) o[t] = w[t] / total; return o; }
  }
  let tv = 0; for (const t of turns) tv += volumes[t];
  if (tv > 0) { const o = {}; for (const t of turns) if (volumes[t] > 0) o[t] = volumes[t] / tv; return o; }
  const base = turns.filter((t) => DEFAULT_TURN_SPLIT[t] != null);
  if (!base.length) return { [turns[0]]: 1 };
  let total = 0; for (const t of base) total += DEFAULT_TURN_SPLIT[t];
  const o = {}; for (const t of base) o[t] = DEFAULT_TURN_SPLIT[t] / total;
  return o;
}

function buildModel(network) {
  const partner = partners(network);
  const arms = new Map();
  for (const j of network.junctions) {
    const sc = j.scenario;
    for (const a of sc.approaches) {
      const moves = {};
      for (const m of sc.movements || []) if (m.from_approach === a.id && m.allowed !== false) moves[m.turn] = m;
      const dests = {};
      for (const t of Object.keys(moves)) { const d = destinations(sc, a.id, t); if (d.length) dests[t] = d.map((x) => [x.to, x.share]); }
      const vols = {}; let def = 0;
      for (const t of Object.keys(dests)) { vols[t] = moves[t].volume_vph || 0; def += vols[t]; }
      const shares = sharesOf((network.turns || {})[armKey(j.id, a.id)], vols);
      arms.set(armKey(j.id, a.id), { jid: j.id, arm: a.id, shares, dests, defaultInflow: def });
    }
  }
  const inflow = new Map();
  for (const [k, am] of arms) {
    if (partner.has(k)) continue;
    const g = (network.inflows || {})[k];
    inflow.set(k, g != null ? Number(g) : am.defaultInflow);
  }
  return { partner, arms, inflow };
}

export function solveFlows(network) {
  const { partner, arms, inflow } = buildModel(network);
  const arrivals = new Map(); for (const k of arms.keys()) arrivals.set(k, inflow.get(k) || 0);
  const exits = new Map(), demand = new Map();
  const sweep = () => {
    exits.clear(); demand.clear();
    for (const [k, am] of arms) {
      for (const turn of Object.keys(am.shares)) {
        const d = arrivals.get(k) * am.shares[turn];
        demand.set(`${k}:${turn}`, d);
        for (const [to, s] of am.dests[turn]) { const ek = armKey(am.jid, to); exits.set(ek, (exits.get(ek) || 0) + d * s); }
      }
    }
  };
  let converged = false, it = 0;
  for (let n = 1; n <= FIXED_POINT_MAX_ITER; n++) {
    it = n; sweep();
    let delta = 0;
    for (const [key, other] of partner) { const nw = exits.get(other) || 0; delta = Math.max(delta, Math.abs(nw - arrivals.get(key))); arrivals.set(key, nw); }
    if (delta < FIXED_POINT_TOL_VPH) { converged = true; break; }
  }
  sweep();
  const warnings = [];
  if (!converged) warnings.push(`Volume solver did not converge in ${FIXED_POINT_MAX_ITER} iterations; volumes are approximate`);
  let bIn = 0, bOut = 0, lArr = 0, lOut = 0;
  for (const v of inflow.values()) bIn += v;
  for (const [k, v] of exits) if (!partner.has(k)) bOut += v;
  for (const k of partner.keys()) { lArr += arrivals.get(k); lOut += exits.get(k) || 0; }
  const lost = bIn + lArr - (bOut + lOut);
  const shares = {}; for (const [k, am] of arms) shares[k] = { ...am.shares };
  return {
    demand: Object.fromEntries(demand), arrivals: Object.fromEntries(arrivals), exits: Object.fromEntries(exits), shares,
    inflow: Object.fromEntries(inflow), converged, iterations: it, warnings,
    boundary_in: bIn, boundary_out: bOut, lost: Math.abs(lost) > 1e-9 ? Math.max(0, lost) : 0,
  };
}

/** A copy of the network with every movement's volume_vph solved (disallowed movements 0). */
export function solveVolumes(network) {
  const flow = solveFlows(network);
  const out = clone(network);
  for (const j of out.junctions) {
    for (const m of j.scenario.movements || []) m.volume_vph = m.allowed !== false ? (flow.demand[`${j.id}:${m.from_approach}:${m.turn}`] || 0) : 0;
  }
  return out;
}

/** Normalised turn shares per arm key (over the usable movements). */
export function turnShares(network) { return solveFlows(network).shares; }
