// Pure junction geometry (no DOM). Metres, origin = junction centre, +x east, +y north.
// Left-hand traffic: on each arm the inbound lanes lie on the left of the inbound travel direction.
// See docs/SPEC-visuals.md for the contract.

export const ARM_LENGTH = 120;     // m drawn/simulated upstream of the stop line
export const MEDIAN_HALF = 0.75;   // half width of the centre-line gap between opposing flows (m)
export const CORNER_RADIUS = 10;   // kerb fillet radius at junction mouths (m)

const DEG = Math.PI / 180;
const TWO_PI = Math.PI * 2;
const TURN_OFFSET = { left: 90, through: 180, right: 270 };
const MAX_TARGET_GAP_DEG = 60;

/* ---------- small vector helpers ---------- */
const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const mul = (a, k) => [a[0] * k, a[1] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const cross = (a, b) => a[0] * b[1] - a[1] * b[0];
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const mod = (x, m) => ((x % m) + m) % m;

function angDiff(a, b) {
  const d = Math.abs(a - b) % 360;
  return Math.min(d, 360 - d);
}

/** Destination arm id for a movement, mirroring imvt/engine/geometry.py:destination. */
export function destination(scenario, fromId, turn) {
  const origin = scenario.approaches.find((a) => a.id === fromId);
  if (!origin) return null;
  if (turn === "u_turn") return origin.exit_lanes > 0 ? fromId : null;
  const off = TURN_OFFSET[turn];
  if (off == null) return null;
  const target = mod(origin.bearing_deg + off, 360);
  let best = null, bestGap = Infinity;
  for (const arm of scenario.approaches) {
    if (arm.id === fromId || arm.exit_lanes === 0) continue;
    const gap = angDiff(arm.bearing_deg, target);
    if (gap < bestGap) { best = arm; bestGap = gap; }
  }
  return best && bestGap <= MAX_TARGET_GAP_DEG ? best.id : null;
}

/* ---------- polyline utilities ---------- */
const cumCache = new WeakMap();
function cumulative(path) {
  let c = cumCache.get(path);
  if (c && c.length === path.length) return c;
  c = new Array(path.length);
  c[0] = 0;
  for (let i = 1; i < path.length; i++) c[i] = c[i - 1] + dist(path[i - 1], path[i]);
  cumCache.set(path, c);
  return c;
}

export function pathLength(path) {
  if (!path || path.length < 2) return 0;
  const c = cumulative(path);
  return c[c.length - 1];
}

/** Position and heading (radians, math convention: 0 = east, pi/2 = north) at distance s along path. */
export function pointAt(path, s) {
  const n = path.length;
  if (n === 0) return { x: 0, y: 0, angle: 0 };
  if (n === 1) return { x: path[0][0], y: path[0][1], angle: 0 };
  const c = cumulative(path);
  const total = c[n - 1];
  const sc = Math.max(0, Math.min(total, s));
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (c[mid] <= sc) lo = mid; else hi = mid;
  }
  const a = path[lo], b = path[hi];
  const seg = c[hi] - c[lo];
  const t = seg > 1e-9 ? (sc - c[lo]) / seg : 0;
  let angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
  if (s > total && n >= 2) angle = Math.atan2(path[n - 1][1] - path[n - 2][1], path[n - 1][0] - path[n - 2][0]);
  return { x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t, angle };
}

/** Insert points so consecutive spacing <= maxStep; drops zero-length duplicates. */
function densify(points, maxStep = 1) {
  const out = [];
  for (const p of points) {
    if (!out.length) { out.push([p[0], p[1]]); continue; }
    const q = out[out.length - 1];
    const d = dist(q, p);
    if (d < 1e-6) continue;
    const n = Math.ceil(d / maxStep - 1e-9);
    for (let k = 1; k <= n; k++) out.push([q[0] + ((p[0] - q[0]) * k) / n, q[1] + ((p[1] - q[1]) * k) / n]);
  }
  return out;
}

function bezier3(p0, p1, p2, p3, step = 0.7) {
  const pre = [];
  let len = 0, prev = p0;
  for (let i = 0; i <= 24; i++) {
    const t = i / 24, u = 1 - t;
    const pt = [
      u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
      u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
    ];
    len += dist(prev, pt); prev = pt;
  }
  const n = Math.max(4, Math.ceil(len / step));
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, u = 1 - t;
    out.push([
      u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
      u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
    ]);
  }
  return out;
}

function bezier2(p0, p1, p2, step = 0.7) {
  const n = Math.max(6, Math.ceil((dist(p0, p1) + dist(p1, p2)) / step));
  const out = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n, u = 1 - t;
    out.push([u * u * p0[0] + 2 * u * t * p1[0] + t * t * p2[0], u * u * p0[1] + 2 * u * t * p1[1] + t * t * p2[1]]);
  }
  return out;
}

/** Concatenate pieces (arrays of points); returns { path, marks } where marks[i] = s at the end of piece i. */
function joinPieces(pieces) {
  const path = [];
  const marks = [];
  for (const piece of pieces) {
    const d = densify(piece, 1);
    for (let i = 0; i < d.length; i++) {
      if (path.length && dist(path[path.length - 1], d[i]) < 1e-6) continue;
      path.push(d[i]);
    }
    marks.push(path.length > 1 ? pathLength(path) : 0);
  }
  return { path, marks };
}

/* ---------- lane assignment ---------- */
/** Distribute n entry lanes among left/through/right groups. Lane 0 = kerbside. */
export function assignLanes(n, has) {
  const out = { L: [], T: [], R: [] };
  const kinds = ["L", "T", "R"].filter((k) => has[k]);
  if (!kinds.length || n < 1) return out;
  const all = Array.from({ length: n }, (_, i) => i);
  if (n === 1) { for (const k of kinds) out[k] = [0]; return out; }
  if (n >= kinds.length) {
    const counts = {};
    for (const k of kinds) counts[k] = 1;
    const sink = has.T ? "T" : has.R ? "R" : "L";
    counts[sink] += n - kinds.length;
    let i = 0;
    for (const k of kinds) { out[k] = all.slice(i, i + counts[k]); i += counts[k]; }
    return out;
  }
  // two lanes, three kinds: left shares the kerb lane with through, right shares the median lane
  out.L = [0]; out.R = [n - 1]; out.T = all;
  return out;
}

const kindOf = (turn) => (turn === "left" ? "L" : turn === "through" ? "T" : "R");

/** The lane whose centre-line a movement's path starts on. */
function representativeLane(kind, lanes) {
  if (!lanes.length) return 0;
  if (kind === "L") return lanes[0];
  if (kind === "R") return lanes[lanes.length - 1];
  return lanes[Math.ceil((lanes.length - 1) / 2)];
}

/* ---------- geometry ---------- */
function pointOnArm(arm, s, offset) {
  return [arm.u[0] * s + arm.p[0] * offset, arm.u[1] * s + arm.p[1] * offset];
}
const entryOffset = (arm, i) => arm.mh + (arm.nEntry - i - 0.5) * arm.laneWidth;
const exitOffset = (arm, i) => -(arm.mh + (arm.nExit - i - 0.5) * arm.laneWidth);

/** Intersection of arm i's +p kerb line with arm j's -p kerb line: { si, sj } or null. */
function kerbCorner(ai, aj) {
  const cr = cross(ai.u, aj.u);
  if (Math.abs(cr) < 0.15) return null;
  const Ki = mul(ai.p, ai.kerbOffset);
  const Lj = mul(aj.p, -aj.kerbOffset);
  const d = sub(Lj, Ki);
  const si = cross(d, aj.u) / cr;
  const sj = cross(d, ai.u) / cr;
  if (si <= 0 || sj <= 0) return null;
  const psi = Math.acos(Math.max(-1, Math.min(1, dot(ai.u, aj.u))));
  return { si, sj, psi, Q: add(Ki, mul(ai.u, si)) };
}

function buildArms(scenario, roundabout) {
  const arms = scenario.approaches.map((a) => {
    const b = a.bearing_deg * DEG;
    const u = [Math.sin(b), Math.cos(b)];
    const p = [Math.cos(b), -Math.sin(b)]; // inbound side (clockwise of the outward axis)
    const w = a.lane_width_m;
    const nEntry = a.exit_only ? 0 : a.lanes;
    const nExit = a.exit_lanes;
    const medianW = Math.max(0, Math.min(30, Number(a.median_m) || 0));
    const mh = Math.max(MEDIAN_HALF, medianW / 2);   // half the central gap (painted line or kerbed median)
    const len = Math.max(40, Math.min(400, Number(a.length_m) || ARM_LENGTH));
    const kerbOffset = mh + Math.max(nEntry, nExit, 1) * w;
    return { id: a.id, bearing: a.bearing_deg, name: a.name || "", u, p, laneWidth: w, nEntry, nExit, kerbOffset, mh, medianW, len, median: null,
             freeLeftFlag: !!a.free_left && !roundabout, stopDist: 12, kerbClear: 0, kerbClearLeft: 0, entry: [], exit: [], mouth: null, freeLeft: null };
  });
  // stop-line distance: clear of the neighbouring road's kerb at both corners
  const order = [...arms].sort((x, y) => x.bearing - y.bearing);
  const n = order.length;
  for (let k = 0; k < n; k++) {
    const ai = order[k], aj = order[(k + 1) % n];
    if (n < 2) break;
    const c = kerbCorner(ai, aj);
    if (c) {
      ai.stopDist = Math.max(ai.stopDist, c.si + 5); aj.stopDist = Math.max(aj.stopDist, c.sj + 5);
      const t = Math.min(30, CORNER_RADIUS / Math.tan(c.psi / 2));
      ai.kerbClear = Math.max(ai.kerbClear, c.si + t); aj.kerbClearLeft = Math.max(aj.kerbClearLeft, c.sj + t);
    }
  }
  const rOuter = roundabout ? Math.max(5, (scenario.control.inscribed_diameter_m || 40) / 2) : 0;
  for (const a of arms) {
    a.stopDist = roundabout ? rOuter + 5 : Math.min(60, a.stopDist);
    const D = a.stopDist;
    for (let i = 0; i < a.nEntry; i++) {
      const o = entryOffset(a, i);
      a.entry.push({
        index: i, width: a.laneWidth,
        centre: [pointOnArm(a, D + a.len, o), pointOnArm(a, D, o)],
        stopLine: [pointOnArm(a, D, o - a.laneWidth / 2), pointOnArm(a, D, o + a.laneWidth / 2)],
      });
    }
    for (let i = 0; i < a.nExit; i++) {
      const o = exitOffset(a, i);
      a.exit.push({ index: i, width: a.laneWidth, centre: [pointOnArm(a, D, o), pointOnArm(a, D + a.len, o)] });
    }
    a.mouth = [pointOnArm(a, D, -a.kerbOffset), pointOnArm(a, D, a.kerbOffset)];
    if (a.medianW > 0) a.median = medianPolygon(a, D);
  }
  return arms;
}

/** Kerbed median island of an arm: straight sides from the far end to the junction mouth, rounded (semicircular) nose at the mouth. */
function medianPolygon(a, D) {
  const hw = Math.min(a.medianW / 2, a.mh);
  const r = hw;
  const far = D + a.len;
  const pts = [pointOnArm(a, far, -hw), pointOnArm(a, far, hw), pointOnArm(a, D + r, hw)];
  const steps = 10;
  for (let i = 1; i < steps; i++) {
    const t = (i / steps) * Math.PI;                 // sweep +hw -> -hw around the nose
    pts.push(pointOnArm(a, D + r - r * Math.sin(t), hw * Math.cos(t)));
  }
  pts.push(pointOnArm(a, D + r, -hw));
  return pts;
}

function junctionPolygon(arms, roundabout, rOuter, corners) {
  if (roundabout) {
    const pts = [];
    for (let i = 0; i < 64; i++) { const t = (i / 64) * TWO_PI; pts.push([rOuter * Math.cos(t), rOuter * Math.sin(t)]); }
    return pts;
  }
  const order = [...arms].sort((x, y) => x.bearing - y.bearing);
  const n = order.length;
  const poly = [];
  for (let k = 0; k < n; k++) {
    const ai = order[k], aj = order[(k + 1) % n];
    const c = n >= 2 ? kerbCorner(ai, aj) : null;
    if (c) {
      const t = Math.min(30, CORNER_RADIUS / Math.tan(c.psi / 2));
      const T1 = add(mul(ai.p, ai.kerbOffset), mul(ai.u, c.si + t));
      const T2 = add(mul(aj.p, -aj.kerbOffset), mul(aj.u, c.sj + t));
      poly.push(...bezier2(T1, c.Q, T2, 0.8));
      corners.push({ from: ai.id, to: aj.id, T1, Q: c.Q, T2 });
    } else {
      poly.push(pointOnArm(ai, ai.stopDist, ai.kerbOffset), pointOnArm(aj, aj.stopDist, -aj.kerbOffset));
    }
  }
  return poly;
}

function slipPath(ai, aj, laneIdx, exitIdx) {
  // Free-left: peel off the kerbside lane ~40 m upstream into a separate slip lane (island gap 3 m),
  // sweep round the corner, then run as an extra lane beside the exit and merge by a taper.
  const w = ai.laneWidth;
  const GAP = 3;
  const off0 = entryOffset(ai, laneIdx);
  const slipOffI = off0 + w + GAP;
  const exOff = exitOffset(aj, exitIdx);
  const slipOffJ = exOff - (w + GAP);
  const Di = ai.stopDist, Dj = aj.stopDist;
  const start = pointOnArm(ai, Di + ai.len, off0);
  const A = pointOnArm(ai, Di + Math.min(44, ai.len - 4), off0);
  const B = pointOnArm(ai, Di + 24, slipOffI);
  const C = pointOnArm(aj, Dj + 24, slipOffJ);
  const C2 = pointOnArm(aj, Dj + 34, slipOffJ);
  const C3 = pointOnArm(aj, Dj + Math.min(58, aj.len - 3), exOff);
  const end = pointOnArm(aj, Dj + aj.len, exOff);
  const din = mul(ai.u, -1);
  const taper = bezier3(A, add(A, mul(din, 10)), sub(B, mul(din, 10)), B);
  const k = Math.max(4, dist(B, C) * 0.4);
  const corner = bezier3(B, add(B, mul(din, k)), sub(C, mul(aj.u, k)), C);
  const mergeTaper = bezier3(C2, add(C2, mul(aj.u, 10)), sub(C3, mul(aj.u, 10)), C3);
  const j = joinPieces([[start, A], taper, corner, [C, C2], mergeTaper, [C3, end]]);
  // stop line / box exit measured by projection onto the arm axes
  const cum = cumulative(j.path);
  let stopS = j.marks[1], exitS = j.marks[2];
  for (let i = 0; i < j.path.length; i++) {
    if (cum[i] >= j.marks[1] && dot(j.path[i], ai.u) <= Di) { stopS = cum[i]; break; }
  }
  for (let i = 0; i < j.path.length; i++) {
    if (cum[i] >= stopS && dot(j.path[i], aj.u) >= Dj) { exitS = cum[i]; break; }
  }
  return { path: j.path, stopS, exitS };
}

function normalPath(ai, aj, laneIdx, exitIdx, turn) {
  const D = ai.stopDist;
  const oe = entryOffset(ai, laneIdx);
  const start = pointOnArm(ai, D + ai.len, oe);
  const E = pointOnArm(ai, D, oe);
  const X = pointOnArm(aj, aj.stopDist, exitOffset(aj, exitIdx));
  const end = pointOnArm(aj, aj.stopDist + aj.len, exitOffset(aj, exitIdx));
  const chord = dist(E, X);
  const k = turn === "u_turn" ? Math.max(chord * 0.5 + 3, 6) : Math.max(chord * 0.38, 3);
  const curve = bezier3(E, add(E, mul(ai.u, -k)), sub(X, mul(aj.u, k)), X);
  const j = joinPieces([[start, E], curve, [X, end]]);
  return { path: j.path, stopS: j.marks[0], exitS: j.marks[1] };
}

function roundaboutPath(ai, aj, laneIdx, exitIdx, rc) {
  const D = ai.stopDist;
  const oe = entryOffset(ai, laneIdx);
  const ox = -exitOffset(aj, exitIdx);
  const start = pointOnArm(ai, D + ai.len, oe);
  const E = pointOnArm(ai, D, oe);
  const X = pointOnArm(aj, aj.stopDist, exitOffset(aj, exitIdx));
  const end = pointOnArm(aj, aj.stopDist + aj.len, exitOffset(aj, exitIdx));
  const bi = ai.bearing * DEG, bj = aj.bearing * DEG;
  const phiIn = bi + Math.asin(Math.min(0.9, oe / rc));
  const phiOut = bj - Math.asin(Math.min(0.9, ox / rc));
  const cIn = [rc * Math.sin(phiIn), rc * Math.cos(phiIn)];
  const cOut = [rc * Math.sin(phiOut), rc * Math.cos(phiOut)];
  const tIn = [Math.cos(phiIn), -Math.sin(phiIn)];
  const tOut = [Math.cos(phiOut), -Math.sin(phiOut)];
  let delta = mod(phiOut - phiIn, TWO_PI);
  if (delta < 0.12) delta += TWO_PI;
  const k1 = Math.max(4, dist(E, cIn) * 0.45);
  const entryCurve = bezier3(E, add(E, mul(ai.u, -k1)), sub(cIn, mul(tIn, k1)), cIn);
  const arc = [];
  const steps = Math.max(2, Math.ceil((delta * rc) / 0.8));
  for (let i = 0; i <= steps; i++) {
    const phi = phiIn + (delta * i) / steps;
    arc.push([rc * Math.sin(phi), rc * Math.cos(phi)]);
  }
  const k2 = Math.max(4, dist(cOut, X) * 0.45);
  const exitCurve = bezier3(cOut, add(cOut, mul(tOut, k2)), sub(X, mul(aj.u, k2)), X);
  const j = joinPieces([[start, E], entryCurve, arc, exitCurve, [X, end]]);
  return { path: j.path, stopS: j.marks[0], exitS: j.marks[3], phiIn, delta, sCin: j.marks[1] };
}

/* ---------- conflicts ---------- */
function subPath(m) {
  // indices of vertices within [stopS, exitS]
  const c = cumulative(m.path);
  const idx = [];
  for (let i = 0; i < m.path.length; i++) if (c[i] >= m.stopS - 1e-6 && c[i] <= m.exitS + 1e-6) idx.push(i);
  return { idx, c };
}

function segIntersect(p, p2, q, q2) {
  const r = sub(p2, p), s = sub(q2, q);
  const den = cross(r, s);
  if (Math.abs(den) < 1e-9) return null;
  const qp = sub(q, p);
  const t = cross(qp, s) / den;
  const u = cross(qp, r) / den;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return { t, u };
}

function nearestOnPath(path, pt) {
  const c = cumulative(path);
  let best = Infinity, bestS = 0;
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i], b = path[i + 1];
    const ab = sub(b, a);
    const l2 = dot(ab, ab);
    const t = l2 > 0 ? Math.max(0, Math.min(1, dot(sub(pt, a), ab) / l2)) : 0;
    const q = add(a, mul(ab, t));
    const d = dist(q, pt);
    if (d < best) { best = d; bestS = c[i] + Math.sqrt(l2) * t; }
  }
  return { d: best, s: bestS };
}

function computeConflicts(moves) {
  const out = [];
  const live = moves.filter((m) => m.allowed && !m.gradeSeparated);
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const A = live[i], B = live[j];
      if (A.from === B.from) continue;
      if (A.to === B.to && A.exitLane === B.exitLane) {
        // merge onto the same exit lane: first point where A's path has converged with B's
        const cA = cumulative(A.path);
        let found = null;
        for (let k = 0; k < A.path.length; k++) {
          if (cA[k] < A.stopS) continue;
          const nb = nearestOnPath(B.path, A.path[k]);
          if (nb.d < 0.6) { found = { sA: cA[k], sB: nb.s, x: A.path[k][0], y: A.path[k][1] }; break; }
        }
        if (found) out.push({ a: A.key, b: B.key, ...found, kind: "merge" });
        continue;
      }
      const sa = subPath(A), sb = subPath(B);
      const hits = [];
      for (let a = 0; a + 1 < sa.idx.length; a++) {
        const pa = A.path[sa.idx[a]], pa2 = A.path[sa.idx[a + 1]];
        for (let b = 0; b + 1 < sb.idx.length; b++) {
          const pb = B.path[sb.idx[b]], pb2 = B.path[sb.idx[b + 1]];
          const h = segIntersect(pa, pa2, pb, pb2);
          if (!h) continue;
          const x = pa[0] + (pa2[0] - pa[0]) * h.t, y = pa[1] + (pa2[1] - pa[1]) * h.t;
          if (hits.some((q) => Math.hypot(q.x - x, q.y - y) < 1.5)) continue;
          hits.push({
            sA: sa.c[sa.idx[a]] + (sa.c[sa.idx[a + 1]] - sa.c[sa.idx[a]]) * h.t,
            sB: sb.c[sb.idx[b]] + (sb.c[sb.idx[b + 1]] - sb.c[sb.idx[b]]) * h.u, x, y,
          });
        }
      }
      for (const h of hits) out.push({ a: A.key, b: B.key, ...h, kind: "crossing" });
    }
  }
  return out;
}

function roundaboutConflicts(moves, rc) {
  const out = [];
  const live = moves.filter((m) => m.allowed && !m.gradeSeparated && m.rb);
  for (const A of live) {
    for (const B of live) {
      if (A === B || A.from === B.from) continue;
      // does B circulate past A's entry point?
      const rel = mod(A.rb.phiIn - B.rb.phiIn, TWO_PI);
      if (rel < 0.03 || rel > B.rb.delta - 0.03) continue;
      const sB = B.rb.sCin + rel * rc;
      const sA = A.rb.sCin;
      const pt = pointAt(A.path, sA);
      out.push({ a: A.key, b: B.key, sA, sB, x: pt.x, y: pt.y, kind: "yield" });
    }
  }
  return out;
}

/* ---------- main ---------- */
export function buildGeometry(scenario) {
  const control = scenario.control || { type: "signal" };
  const roundabout = control.type === "roundabout";
  const rOuter = roundabout ? Math.max(5, (control.inscribed_diameter_m || 40) / 2) : 0;
  const arms = buildArms(scenario, roundabout);
  const armById = new Map(arms.map((a) => [a.id, a]));

  // lane assignment per arm
  const byArm = new Map();
  for (const m of scenario.movements || []) {
    const arm = armById.get(m.from_approach);
    if (!arm || arm.nEntry < 1) continue;
    const to = destination(scenario, m.from_approach, m.turn);
    if (!to) continue;
    if (!byArm.has(arm.id)) byArm.set(arm.id, []);
    byArm.get(arm.id).push({ m, to });
  }
  const laneMap = new Map();
  for (const [id, list] of byArm) {
    const arm = armById.get(id);
    const has = { L: false, T: false, R: false };
    for (const { m } of list) {
      if (m.allowed === false || m.grade_separated) continue;
      if (m.turn === "left" && arm.freeLeftFlag) continue;
      has[kindOf(m.turn)] = true;
    }
    laneMap.set(id, assignLanes(arm.nEntry, has));
  }

  const rInner = roundabout ? Math.max(2, rOuter - (control.circulating_lanes || 1) * 3.5) : 0;
  const rc = (rInner + rOuter) / 2;
  const movements = [];
  for (const [id, list] of byArm) {
    const ai = armById.get(id);
    const groups = laneMap.get(id);
    for (const { m, to } of list) {
      const aj = armById.get(to);
      if (!aj || aj.nExit < 1) continue;
      const kind = kindOf(m.turn);
      const allowed = m.allowed !== false;
      const gradeSeparated = !!m.grade_separated;
      const isFree = m.turn === "left" && ai.freeLeftFlag;
      let lanes;
      if (gradeSeparated) lanes = Array.from({ length: ai.nEntry }, (_, i) => i);
      else if (!allowed) lanes = [];
      else if (isFree) lanes = [0];
      else lanes = groups[kind].slice();
      const entryLane = isFree ? 0
        : gradeSeparated ? representativeLane("T", lanes)
        : representativeLane(kind, lanes.length ? lanes : (kind === "L" ? [0] : kind === "R" ? [ai.nEntry - 1] : [Math.floor((ai.nEntry - 1) / 2)]));
      const f = ai.nEntry > 1 ? entryLane / (ai.nEntry - 1) : 0.5;
      const exitLane = isFree ? 0 : Math.max(0, Math.min(aj.nExit - 1, Math.round(f * (aj.nExit - 1))));
      let built;
      if (roundabout) built = roundaboutPath(ai, aj, entryLane, exitLane, rc);
      else if (isFree) built = slipPath(ai, aj, entryLane, exitLane);
      else built = normalPath(ai, aj, entryLane, exitLane, m.turn);
      const mv = {
        key: `${id}:${m.turn}`, from: id, turn: m.turn, to, allowed, gradeSeparated, freeLeft: isFree,
        lanes, entryLane, exitLane, path: built.path, stopS: built.stopS, exitS: built.exitS, length: pathLength(built.path),
        rb: roundabout ? { phiIn: built.phiIn, delta: built.delta, sCin: built.sCin } : null,
      };
      movements.push(mv);
      if (isFree) ai.freeLeft = { path: built.path };
    }
  }
  movements.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));

  const conflicts = roundabout ? roundaboutConflicts(movements, rc) : computeConflicts(movements);
  for (const mv of movements) delete mv.rb;

  const corners = [];
  const polygon = junctionPolygon(arms, roundabout, rOuter, corners);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const grow = (pt) => { minX = Math.min(minX, pt[0]); maxX = Math.max(maxX, pt[0]); minY = Math.min(minY, pt[1]); maxY = Math.max(maxY, pt[1]); };
  for (const a of arms) {
    grow(pointOnArm(a, a.stopDist + a.len, a.kerbOffset));
    grow(pointOnArm(a, a.stopDist + a.len, -a.kerbOffset));
  }
  for (const pt of polygon) grow(pt);
  if (!arms.length) { minX = minY = -20; maxX = maxY = 20; }

  const outArms = arms.map((a) => ({
    id: a.id, bearing: a.bearing, name: a.name, entry: a.entry, exit: a.exit,
    kerbOffset: a.kerbOffset, mouth: a.mouth, freeLeft: a.freeLeft,
    stopDist: a.stopDist, length: a.len, mh: a.mh, medianW: a.medianW, median: a.median, laneWidth: a.laneWidth, u: a.u, p: a.p,
    nEntry: a.nEntry, nExit: a.nExit, kerbClear: Math.max(a.kerbClear, a.stopDist), kerbClearLeft: Math.max(a.kerbClearLeft, a.stopDist),
  }));
  return {
    arms: outArms,
    movements,
    conflicts,
    junction: { polygon, corners },
    roundabout: roundabout ? { cx: 0, cy: 0, rInner, rOuter } : null,
    bounds: { minX, minY, maxX, maxY },
  };
}
