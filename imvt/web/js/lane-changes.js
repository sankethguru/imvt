// Lane changes along a road (v0.11): how many lanes a road has at each distance from its junction, and the drawing helpers that
// follow from it. JS twin of imvt/engine/lane_changes.py (a parity test pins them together).
//
// Approach.lanes / exit_lanes are the counts AT the junction. A lane change at s_m (metres from the stop line) gives the count of that
// direction BEYOND that point (farther away), up to the next change. The count changes smoothly over the taper that runs from s_m back
// towards the junction (smoothstep, so no kink where it starts or ends); beyond s_m the far count holds fully.
//
// Lane model used by the drawing and the sim: lanes sit on a fixed grid anchored at the centre line (the median side); the KERB side
// moves. A lane that ends narrows to nothing as the kerb sweeps in over its dashed line; a lane that is added widens out from the kerb.
// Lane slots are numbered from the median side j = 0, 1, ...; lane j exists where count(s) > j + 0.5.
//
// Link roads: where the two arms of a link have different lane counts for one direction, each arm carries one half of an automatic
// taper centred on the point where the arms meet, so the drawn link never has a step ({ to, h } in profile.link).
import { armPoint } from "./geom.js";

export const AUTO_TAPER_MIN_M = 20;
export const AUTO_TAPER_MAX_M = 120;
export const MIN_NEAR_M = 2;
export const LANE_CAPACITY_PCU_H = 1800;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** Automatic taper length: clamp(round(speed * 1.25), 20, 120) metres (40 km/h -> 50 m). */
export const autoTaperM = (speedKmh) => clamp(Math.floor(Number(speedKmh) * 1.25 + 0.5), AUTO_TAPER_MIN_M, AUTO_TAPER_MAX_M);
/** Smoothstep. */
export const ease = (u) => (u <= 0 ? 0 : u >= 1 ? 1 : u * u * (3 - 2 * u));
/** Lane-width capacity factor (1 at >= 3.5 m, 0.8 at 2.5 m). */
export const laneWidthFactor = (w) => clamp(0.8 + 0.2 * (w - 2.5), 0.8, 1);
export const sectionCapacity = (lanes, w) => lanes * LANE_CAPACITY_PCU_H * laneWidthFactor(w);

/**
 * Profile of one direction of one road.
 *   n0       count at the junction
 *   changes  [{ s_m, lanes, taper_m|null }] of this direction (any order)
 *   speedKmh the road's speed limit (for the automatic taper)
 *   link     { to, h } half taper at the far end towards a partner road with `to` lanes, or null
 *   len      road length (m from the stop line), needed for `link`
 * -> { n0, steps: [{ s, lanes, taper, start, prev }], link, len, countAt(s), far, trivial }
 */
export function makeProfile(n0, changes, speedKmh, link = null, len = Infinity) {
  const steps = [];
  let prevN = n0, prevS = MIN_NEAR_M;
  for (const c of [...(changes || [])].sort((a, b) => a.s_m - b.s_m)) {
    const want = Number.isFinite(c.taper_m) ? c.taper_m : autoTaperM(speedKmh);
    const taper = Math.max(1, Math.min(want, c.s_m - prevS));
    steps.push({ s: c.s_m, lanes: c.lanes, taper, start: c.s_m - taper, prev: prevN });
    prevN = c.lanes; prevS = c.s_m;
  }
  const far = steps.length ? steps[steps.length - 1].lanes : n0;
  let lk = null;
  if (link && Number.isFinite(link.to) && link.to !== far && link.to > 0 && Number.isFinite(len)) {
    const room = len - (steps.length ? steps[steps.length - 1].s : 0);
    const h = Math.min(link.h, 0.45 * room);
    if (h >= 2) lk = { to: link.to, h, from: far };
  }
  const p = {
    n0, steps, link: lk, len, far, trivial: !steps.length && !lk,
    countAt(s) {
      let n = n0;
      for (const st of steps) {
        if (s >= st.s) n = st.lanes;
        else if (s > st.start) return st.prev + (st.lanes - st.prev) * ease((s - st.start) / st.taper);
        else return n;
      }
      if (lk && s > len - lk.h) return lk.from + (lk.to - lk.from) * ease((Math.min(s, len) - (len - lk.h)) / (2 * lk.h));
      return n;
    },
  };
  return p;
}

/** Highest count anywhere on the road (junction section included). */
export function maxCount(p) {
  let m = p.n0;
  for (const st of p.steps) m = Math.max(m, st.lanes);
  if (p.link) m = Math.max(m, Math.ceil(Math.max(p.link.from, p.link.to) - 1e-9));
  return m;
}
/** Lowest count anywhere beyond the junction section. */
export function minBeyond(p) {
  let m = Infinity;
  for (const st of p.steps) m = Math.min(m, st.lanes);
  return m;
}

/** How far from the junction (m) a bus lane can run: the kerbside lane is only the kerbside lane where the entry count equals the count at
 *  the junction (within half a lane) and there are at least two lanes. Infinity = no limit. (Twin of lane_changes.bus_lane_limit_m.) */
export function busLaneLimit(p) {
  if (!p || !p.steps.length || p.n0 < 2) return Infinity;
  for (const c of p.steps) {
    for (let k = 0; k <= 100; k++) {
      const s = c.start + (c.taper * k) / 100;
      const n = p.countAt(s);
      if (Math.abs(n - p.n0) > 0.5 || n < 2 - 1e-9) return Math.max(0, s);
    }
  }
  return Infinity;
}

/** Where lane slot j (0 = nearest the centre line) exists along the road: [[s0, s1], ...] runs over [0, len], sampled every metre. */
export function slotRuns(p, j, len) {
  const runs = [];
  let start = null;
  const N = Math.max(1, Math.ceil(len));
  for (let i = 0; i <= N; i++) {
    const s = Math.min(len, i);
    const on = p.countAt(s) > j + 0.5 + 1e-9;
    if (on && start === null) start = s;
    if (!on && start !== null) { runs.push([start, Math.max(start, s - 1)]); start = null; }
  }
  if (start !== null) runs.push([start, len]);
  return runs;
}

/* ---------- sim plans ---------- */
/** Id of lane slot j (0 = nearest the centre line) among n0 lanes at the junction: the lanes at the junction keep their usual numbers (0 = kerbside lane),
 *  extra lanes beyond the kerbside lane are numbered n0, n0 + 1, ... outwards. */
export const slotId = (j, n0) => (j < n0 ? n0 - 1 - j : j);

/**
 * Where each lane of the entry side exists, for the sim: { n0, count (most lanes anywhere), extras: [ids], runs: [{ id, a, b, near, far, mz }] }.
 * A run is a stretch [a, b] (metres from the stop line) where that lane does not exist: near = it starts at the junction (the lane ENDS at b
 * going towards the junction), far = it runs to the far end (the lane only OPENS at a). mz = metres over which a lane that ends narrows.
 */
export function entryPlan(p, len) {
  const n0 = p.n0, M = maxCount(p), runs = [], extras = [];
  const N = Math.max(1, Math.ceil(len));
  for (let j = 0; j < M; j++) {
    const id = slotId(j, n0);
    if (j >= n0) extras.push(id);
    let start = null, any = false;
    const flush = (end) => {
      const near = start <= 0.5, far = end >= len - 0.5;
      if (near && far) { start = null; return; }
      let mz = 25;
      if (near) {
        let sf = null;
        for (let t = Math.ceil(end); t <= len; t++) if (p.countAt(t) >= j + 1 - 1e-9) { sf = t; break; }
        if (sf != null) mz = Math.max(20, Math.min(100, sf - end + 6));
      }
      runs.push({ id, a: start, b: end, near, far, mz, j });
      start = null;
    };
    for (let i = 0; i <= N; i++) {
      const s = Math.min(len, i), on = p.countAt(s) > j + 0.5 + 1e-9;
      if (on) any = true;
      if (!on && start === null) start = s;
      if (on && start !== null) flush(s);
    }
    if (start !== null && any) flush(len);
    else if (!any) { start = null; const k = extras.indexOf(id); if (k >= 0) extras.splice(k, 1); }
  }
  return { n0, count: M, extras, runs };
}

/** Exit side: lanes (by kerb index i, 0 = kerbside) that END along the road and merge into a neighbour: { [i]: { a, b, to } }. */
export function exitMerges(p, len) {
  const n0 = p.n0, out = {};
  const N = Math.max(1, Math.ceil(len));
  for (let j = n0 - 1; j >= 1; j--) {
    let end = null;
    for (let i = 0; i <= N; i++) { const s = Math.min(len, i); if (p.countAt(s) <= j + 0.5 + 1e-9) { end = s; break; } }
    if (end == null) continue;
    let sf = 0;
    for (let t = Math.floor(end); t >= 0; t--) if (p.countAt(t) >= j + 1 - 1e-9) { sf = t; break; }
    const a = Math.max(0, Math.min(sf, end - 8));
    let tj = j - 1;
    while (tj > 0 && !(p.countAt(Math.min(len, end + 1)) > tj + 0.5 + 1e-9)) tj--;
    out[n0 - 1 - j] = { a, b: end, to: n0 - 1 - tj };
  }
  return out;
}

/* ---------- geometry ---------- */
/** Profile pair of an arm: attaches `profile` ({ in, out, any }) and the edge functions to the geometry arm. `links` = { armId: { in: { to, taper }, out: {...} } }. */
export function attachProfiles(arms, scenario, links = null) {
  const defs = new Map((scenario.approaches || []).map((d) => [d.id, d]));
  for (const a of arms) {
    const def = defs.get(a.id) || {};
    const all = Array.isArray(def.lane_changes) ? def.lane_changes : [];
    const L = a.len, link = (links && links[a.id]) || {};
    const mk = (dir, n0) => {
      if (!(n0 > 0)) return null;
      const lk = link[dir] ? { to: link[dir].to, h: (link[dir].taper || autoTaperM(a.speedKmh)) / 2 } : null;
      const p = makeProfile(n0, all.filter((c) => c.direction === dir), a.speedKmh, lk, L);
      return p.trivial ? null : p;
    };
    a.profile = { in: mk("in", a.nEntry), out: mk("out", a.nExit) };
    a.profile.any = !!(a.profile.in || a.profile.out);
    a.kerbPlusMax = a.kerbPlus; a.kerbMinusMax = a.kerbMinus;
    if (a.profile.any) {
      for (let s = 0; s <= L; s += 2) { a.kerbPlusMax = Math.max(a.kerbPlusMax, plusAt(a, s)); a.kerbMinusMax = Math.max(a.kerbMinusMax, minusAt(a, s)); }
      if (a.busLane && a.profile.in) {   // the bus lane only runs where the kerbside entry lane exists and the road has two lanes or more
        const lim = busLaneLimit(a.profile.in);
        if (Number.isFinite(lim)) {
          const start = a.busLane.start == null ? lim : Math.min(a.busLane.start, lim);
          a.busLane = { ...a.busLane, start: Math.max(start, a.busLane.end), clipped: lim };
        }
      }
    }
  }
}

const inAt = (a, s) => (a.profile && a.profile.in ? a.profile.in.countAt(s) : a.nEntry);
const outAt = (a, s) => (a.profile && a.profile.out ? a.profile.out.countAt(s) : a.nExit);
/** Half widths: distance of the +p (inbound) kerb and the -p (outbound) kerb from the axis, at distance s from the stop line. */
export function plusAt(a, s) {
  s = Math.max(0, s);
  if (a.oneWay === "both") return a.mh + inAt(a, s) * a.laneWidth;
  if (a.oneWay === "entry") return -a.nEntry * a.laneWidth / 2 + inAt(a, s) * a.laneWidth;
  return a.kerbPlus;
}
export function minusAt(a, s) {
  s = Math.max(0, s);
  if (a.oneWay === "both") return a.mh + outAt(a, s) * a.laneWidth;
  if (a.oneWay === "exit") return outAt(a, s) * a.laneWidth - a.nExit * a.laneWidth / 2;
  return a.kerbMinus;
}
/** Signed offsets from the axis of the median-side edge of the entry (+) and exit (-) carriageways: lane slot j has its inner line at anchor +/- j * w. */
export const entryAnchor = (a) => (a.oneWay === "entry" ? -a.nEntry * a.laneWidth / 2 : a.mh);
export const exitAnchor = (a) => (a.oneWay === "exit" ? a.nExit * a.laneWidth / 2 : -a.mh);

/** Sample distances (from the centre, like armLine's S) between S0 and S1, <= step apart. */
function samples(S0, S1, step) {
  const out = [S0];
  if (S1 <= S0) return out;
  const n = Math.max(1, Math.ceil((S1 - S0) / step - 1e-9));
  for (let i = 1; i <= n; i++) out.push(S0 + ((S1 - S0) * i) / n);
  return out;
}

/** Kerb line (sg = +1 inbound kerb, -1 outbound kerb) between S0 and S1 (metres from the junction centre) following the varying width; `inset` moves it inwards. */
export function kerbLine(a, sg, S0, S1, inset = 0, step = 1) {
  const D = a.stopDist || 12;
  return samples(S0, S1, step).map((S) => {
    const s = S - D;
    const w = sg > 0 ? plusAt(a, s) : minusAt(a, s);
    return armPoint(a, S, sg * (w - inset));
  });
}

/** Dashed lane separators of one side ("entry" | "exit") as polylines: [{ j, pts }]. Each separator exists where the lane beyond it exists, so the
 *  lines of a lane that ends run into the kerb. `entry` runs are returned far end first (the dash phase of the existing markings). */
export function separatorRuns(a, which, S0, S1) {
  const p = which === "entry" ? a.profile && a.profile.in : a.profile && a.profile.out;
  const n0 = which === "entry" ? a.nEntry : a.nExit;
  const D = a.stopDist || 12, w = a.laneWidth;
  const out = [];
  if (!(n0 > 0)) return out;
  const M = p ? maxCount(p) : n0;
  for (let j = 1; j < M; j++) {
    const off = which === "entry" ? entryAnchor(a) + j * w : exitAnchor(a) - j * w;
    const sep = p ? separatorSpans(p, j, a.length) : [[0, a.length]];
    for (const [x, y] of sep) {
      const lo = Math.max(S0, D + x), hi = Math.min(S1, D + y);
      if (hi - lo < 0.5) continue;
      const pts = samples(lo, hi, 1).map((S) => armPoint(a, S, off));
      out.push({ j, pts: which === "entry" ? pts.reverse() : pts });
    }
  }
  return out;
}
/** Spans where the separator between slots j-1 and j is drawn: count > j + 0.04 (the kerb has not yet swept over it). */
function separatorSpans(p, j, len) {
  const runs = [];
  let start = null;
  const N = Math.max(1, Math.ceil(len));
  for (let i = 0; i <= N; i++) {
    const s = Math.min(len, i);
    const on = p.countAt(s) > j + 0.04;
    if (on && start === null) start = s;
    if (!on && start !== null) { runs.push([start, s]); start = null; }
  }
  if (start !== null) runs.push([start, len]);
  return runs;
}

/** Closed outline of the road (both kerbs) from S0 to S1, for fills and hit areas. `grow` widens it. */
export function roadOutline(a, S0, S1, grow = 0) {
  return [...kerbLine(a, -1, S0, S1, -grow), ...kerbLine(a, 1, S0, S1, -grow).reverse()];
}

/** Position of a lane change handle: on the axis at distance s from the junction (stop line). */
export const handlePoint = (a, s) => armPoint(a, (a.stopDist || 12) + s, 0);

/* ---------- links ---------- */
/** For every road of junction `jid` that is one end of a link: the half taper to draw / simulate towards its partner:
 *  { armId: { in: { to, taper }, out: { to, taper } } } or null. A direction is listed only when both roads carry that direction and the far counts differ. */
export function linkTapersFor(network, jid) {
  if (!network || !(network.links || []).length) return null;
  const sc = (id) => { const j = network.junctions.find((x) => x.id === id); return j && j.scenario; };
  const farOf = (def, dir) => {
    const cs = (def.lane_changes || []).filter((c) => c.direction === dir).sort((x, y) => x.s_m - y.s_m);
    return cs.length ? cs[cs.length - 1].lanes : dir === "in" ? (def.exit_only ? 0 : def.lanes) : def.exit_lanes;
  };
  const lastS = (def, dir) => Math.max(0, ...(def.lane_changes || []).filter((c) => c.direction === dir).map((c) => c.s_m));
  const out = {};
  for (const l of network.links) {
    for (const [mine, theirs] of [[l.a, l.b], [l.b, l.a]]) {
      if (mine.junction !== jid) continue;
      const s0 = sc(mine.junction), s1 = sc(theirs.junction);
      const d0 = s0 && s0.approaches.find((x) => x.id === mine.arm), d1 = s1 && s1.approaches.find((x) => x.id === theirs.arm);
      if (!d0 || !d1) continue;
      const taper = autoTaperM(Math.min(d0.speed_kmh || 40, d1.speed_kmh || 40));
      const res = {};
      for (const [dir, other] of [["in", "out"], ["out", "in"]]) {
        const mineN = farOf(d0, dir), theirN = farOf(d1, other);
        if (!(mineN > 0) || !(theirN > 0) || mineN === theirN) continue;
        const room = Math.min((d0.length_m || 120) - lastS(d0, dir), (d1.length_m || 120) - lastS(d1, other));
        res[dir] = { to: theirN, taper: Math.max(4, Math.min(taper, 0.8 * room)) };
      }
      if (res.in || res.out) out[mine.arm] = { ...(out[mine.arm] || {}), ...res };
    }
  }
  return Object.keys(out).length ? out : null;
}

/** Geometry of every junction of a network with its link tapers (what the network sim and the map layers draw). */
export function networkGeometries(network, buildGeometry) {
  const g = {};
  for (const j of network.junctions) g[j.id] = buildGeometry(j.scenario, { links: linkTapersFor(network, j.id) });
  return g;
}

/* ---------- text for the panel ---------- */
/** "2 lanes at the junction -> 1 lane beyond 80 m" style summary of the nearest change of one direction (used by the table editor). */
export const laneWord = (n) => `${n} lane${n === 1 ? "" : "s"}`;
export function countChanges(def) { return Array.isArray(def && def.lane_changes) ? def.lane_changes.length : 0; }
