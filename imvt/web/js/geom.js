// Pure junction geometry (no DOM). Metres, origin = junction centre, +x east, +y north.
// Left-hand traffic: on each arm the inbound lanes lie on the left of the inbound travel direction.
// See docs/SPEC-visuals.md for the contract.

export const ARM_LENGTH = 120;     // m drawn/simulated upstream of the stop line
export const MEDIAN_HALF = 0.75;   // half width of the centre-line gap between opposing flows (m)
export const CORNER_RADIUS = 10;   // kerb fillet radius at junction mouths (m)
// v0.12 corner radius (Approach.corner_radius_m; null = automatic). Each kerb corner uses the average of its two roads' radii.
export const ROUNDABOUT_AUTO_R = 8;      // automatic radius of the kerb curves into the ring (m)
export const CORNER_LIMITS = [3, 50];
export const A_LAT_CORNER = 2.5;         // m/s2: turning speed v = sqrt(A_LAT_CORNER * R)
const RB_STOP_MIN = 5, RB_STOP_MAX = 14; // stop line distance from the ring's outer edge: 5 m, up to 14 m when a smooth corner needs room

const DEG = Math.PI / 180;
const TWO_PI = Math.PI * 2;

/* ---------- small vector helpers ---------- */
const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const mul = (a, k) => [a[0] * k, a[1] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const cross = (a, b) => a[0] * b[1] - a[1] * b[0];
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const mod = (x, m) => ((x % m) + m) % m;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

import { destination, destinations, offsetOf, gradeSepOf, isOver } from "./destinations.js";
import { attachProfiles } from "./lane-changes.js";   // v0.11 lane changes (module cycle is fine: used at call time only)
export { destination, destinations };

/** A movement bypasses the junction if it is flagged, or it is the through movement of a flyover road (same rule as the engines). */
export function isGradeSeparated(scenario, m) {
  if (m.grade_separated) return true;
  if (m.turn !== "through") return false;
  const a = scenario.approaches.find((x) => x.id === m.from_approach);
  return !!(a && isOver(a));
}

/** "none" | "flyover" | "underpass" for a movement of `scenario`: the approach's mode for its through movement, else "flyover" for a bare grade_separated flag. */
export function movementGradeSep(scenario, m) {
  if (!isGradeSeparated(scenario, m)) return "none";
  const a = scenario.approaches.find((x) => x.id === m.from_approach);
  return m.turn === "through" && a && gradeSepOf(a) === "underpass" ? "underpass" : "flyover";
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

export const polylineLength = pathLength;

/** Project (x, y) on a polyline: { s: arc length of the foot point, d: signed lateral offset (+ = left of travel direction), i: segment index }. */
export function projectOnPolyline(poly, x, y) {
  const n = poly ? poly.length : 0;
  if (n < 2) return { s: 0, d: 0, i: 0 };
  const c = cumulative(poly);
  let best = Infinity, out = { s: 0, d: 0, i: 0 };
  for (let i = 0; i < n - 1; i++) {
    const ax = poly[i][0], ay = poly[i][1];
    const dx = poly[i + 1][0] - ax, dy = poly[i + 1][1] - ay;
    const l2 = dx * dx + dy * dy;
    if (l2 < 1e-12) continue;
    const l = Math.sqrt(l2);
    const vx = x - ax, vy = y - ay;
    const t = Math.max(0, Math.min(1, (vx * dx + vy * dy) / l2));
    const ex = vx - dx * t, ey = vy - dy * t;
    const dd = ex * ex + ey * ey;
    if (dd < best - 1e-12) {
      best = dd;
      out = { s: c[i] + l * t, d: (dx * vy - dy * vx) / l, i };
    }
  }
  return out;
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
/** Distribute n entry lanes among left/through/right groups. Lane 0 = kerbside.
 *  `leftOnly` reserves the kerbside lane for left turns (when there are other lanes and other movements to give them to). */
export function assignLanes(n, has, leftOnly = false) {
  const out = { L: [], T: [], R: [] };
  const kinds = ["L", "T", "R"].filter((k) => has[k]);
  if (!kinds.length || n < 1) return out;
  if (leftOnly && n >= 2 && has.L && (has.T || has.R)) {
    const rest = assignLanes(n - 1, { L: false, T: has.T, R: has.R });
    out.L = [0]; out.T = rest.T.map((i) => i + 1); out.R = rest.R.map((i) => i + 1);
    return out;
  }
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

/* ---------- curved arm axes ---------- */
const FILLET_MAX = 45;

/** Smooth a raw polyline with quadratic-Bezier corner fillets, then resample at ~1 m. */
function smoothCentreline(raw) {
  const out = [raw[0]];
  for (let i = 1; i < raw.length - 1; i++) {
    const V = raw[i];
    const lp = dist(raw[i - 1], V), ln = dist(V, raw[i + 1]);
    if (lp < 1e-6 || ln < 1e-6) continue;
    const a = mul(sub(V, raw[i - 1]), 1 / lp), b = mul(sub(raw[i + 1], V), 1 / ln);
    if (Math.abs(cross(a, b)) < 0.01 && dot(a, b) > 0) { out.push(V); continue; }
    const t = Math.min(lp / 2, ln / 2, FILLET_MAX);
    const P0 = sub(V, mul(a, t)), P2 = add(V, mul(b, t));
    const n = Math.max(6, Math.ceil(2 * t / 0.8));
    for (let k = 0; k <= n; k++) {
      const q = k / n, u = 1 - q;
      out.push([u * u * P0[0] + 2 * u * q * V[0] + q * q * P2[0], u * u * P0[1] + 2 * u * q * V[1] + q * q * P2[1]]);
    }
  }
  out.push(raw[raw.length - 1]);
  // resample at uniform arc spacing
  const d = [out[0]];
  const cum = [0];
  for (let i = 1; i < out.length; i++) { const l = dist(out[i - 1], out[i]); if (l > 1e-9) { d.push(out[i]); cum.push(cum[cum.length - 1] + l); } }
  const total = cum[cum.length - 1];
  const nseg = Math.max(1, Math.round(total));
  const pts = [];
  let j = 0;
  for (let k = 0; k <= nseg; k++) {
    const sA = (total * k) / nseg;
    while (j < d.length - 2 && cum[j + 1] < sA) j++;
    const seg = cum[j + 1] - cum[j];
    const t = seg > 1e-9 ? (sA - cum[j]) / seg : 0;
    pts.push([d[j][0] + (d[j + 1][0] - d[j][0]) * t, d[j][1] + (d[j + 1][1] - d[j][1]) * t]);
  }
  return pts;
}

/** Axis data of a curved arm: points from the stop line outward with S (distance-from-centre parameter), unit tangents, signed curvature. */
function buildAxis(a, D) {
  const shape = a.shape || [];
  if (!shape.length) return null;
  const start = [a.off[0] + a.u[0] * D, a.off[1] + a.u[1] * D];
  const raw = [start];
  for (const q of shape) {
    if (Math.hypot(q[0] - a.off[0], q[1] - a.off[1]) > D + 3 && dist(q, raw[raw.length - 1]) > 1) raw.push([q[0], q[1]]);
  }
  if (raw.length < 2) return null;
  let pts = smoothCentreline(raw);
  if (pts.length < 3) return null;
  const n = pts.length;
  const S = [D];
  for (let i = 1; i < n; i++) S.push(S[i - 1] + dist(pts[i - 1], pts[i]));
  const th = pts.map((_, i) => {
    const q0 = pts[Math.max(0, i - 2)], q1 = pts[Math.min(n - 1, i + 2)];
    return Math.atan2(q1[1] - q0[1], q1[0] - q0[0]);
  });
  th[0] = Math.atan2(a.u[1], a.u[0]);
  const kap = pts.map((_, i) => {
    const i0 = Math.max(0, i - 3), i1 = Math.min(n - 1, i + 3);
    let dth = th[i1] - th[i0];
    while (dth > Math.PI) dth -= TWO_PI;
    while (dth < -Math.PI) dth += TWO_PI;
    return dth / Math.max(1e-6, S[i1] - S[i0]);
  });
  const tan = th.map((t) => [Math.cos(t), Math.sin(t)]);
  return { pts, S, tan, kap, cache: new Map() };
}

/** Offset (+ = towards a.p, i.e. the inbound side) polyline of a curved axis; clamped where it would fold on the inside of a bend. */
function offsetAxis(ax, o) {
  const key = Math.round(o * 1e4);
  let r = ax.cache.get(key);
  if (r) return r;
  const n = ax.pts.length;
  let oe = ax.kap.map((k) => (1 + o * k >= 0.5 ? o : -0.5 / k));
  if (oe.some((v) => v !== o)) {
    const sm = oe.map((_, i) => { let t = 0, c = 0; for (let j = Math.max(0, i - 6); j <= Math.min(n - 1, i + 6); j++) { t += oe[j]; c++; } return t / c; });
    oe = sm.map((v, i) => (1 + v * ax.kap[i] >= 0.4 ? v : -0.6 / ax.kap[i]));
  }
  r = ax.pts.map((q, i) => [q[0] + ax.tan[i][1] * oe[i], q[1] - ax.tan[i][0] * oe[i]]);
  ax.cache.set(key, r);
  return r;
}

function axisIndex(ax, S) {
  let lo = 0, hi = ax.S.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ax.S[m] <= S) lo = m; else hi = m; }
  return lo;
}
const lerp2 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

/** Point at distance S (from the junction centre along the arm axis; straight up to stopDist, then the curved axis) and lateral offset o (+ = inbound side). */
export function armPoint(a, S, o) {
  const ax = a._ax;
  if (!ax || S <= a.stopDist) return [a.off[0] + a.u[0] * S + a.p[0] * o, a.off[1] + a.u[1] * S + a.p[1] * o];
  const off = offsetAxis(ax, o);
  const last = ax.S.length - 1;
  if (S >= ax.S[last]) { const e = S - ax.S[last]; return [off[last][0] + ax.tan[last][0] * e, off[last][1] + ax.tan[last][1] * e]; }
  const i = axisIndex(ax, S);
  return lerp2(off[i], off[i + 1], (S - ax.S[i]) / (ax.S[i + 1] - ax.S[i]));
}

/** Offset line of an arm between distances S0 and S1 (from the centre). 2 points when straight, a <=1 m polyline when curved. */
export function armLine(a, S0, S1, o) {
  const ax = a._ax;
  if (!ax) return [armPoint(a, S0, o), armPoint(a, S1, o)];
  const out = [armPoint(a, S0, o)];
  if (S1 > S0) {
    const off = offsetAxis(ax, o);
    const stop = a.stopDist;
    if (S0 < stop) out.push(armPoint(a, stop, o));
    for (let i = 0; i < ax.S.length; i++) if (ax.S[i] > Math.max(S0, stop) + 1e-6 && ax.S[i] < S1 - 1e-6) out.push(off[i]);
    out.push(armPoint(a, S1, o));
  }
  // drop duplicates
  return out.filter((q, i) => i === 0 || dist(q, out[i - 1]) > 1e-6);
}

/* ---------- geometry ---------- */
const pointOnArm = armPoint;
/** Lateral offset (+ = inbound side) of entry lane i. A one-way road is one carriageway centred on the road line, lanes spread evenly. */
export function entryOffset(arm, i) {
  const w = arm.laneWidth;
  return arm.oneWay === "entry" ? ((arm.nEntry - 1) / 2 - i) * w : arm.mh + (arm.nEntry - i - 0.5) * w;
}
export function exitOffset(arm, i) {
  const w = arm.laneWidth;
  return arm.oneWay === "exit" ? (i - (arm.nExit - 1) / 2) * w : -(arm.mh + (arm.nExit - i - 0.5) * w);
}
/** Offsets of the dashed separators between neighbouring lanes (which = "entry" | "exit"). */
export function laneSeparators(arm, which) {
  const n = which === "entry" ? arm.nEntry : arm.nExit;
  const f = which === "entry" ? entryOffset : exitOffset;
  const out = [];
  for (let k = 1; k < n; k++) out.push((f(arm, k - 1) + f(arm, k)) / 2);
  return out;
}

/** Intersection of arm i's +p kerb line with arm j's -p kerb line: { si, sj } or null. */
function kerbCorner(ai, aj) {
  const cr = cross(ai.u, aj.u);
  if (Math.abs(cr) < 0.15) return null;
  const Ki = add(ai.off, mul(ai.p, ai.kerbPlus));
  const Lj = add(aj.off, mul(aj.p, -aj.kerbMinus));
  const d = sub(Lj, Ki);
  const si = cross(d, aj.u) / cr;
  const sj = cross(d, ai.u) / cr;
  if (si <= 0 || sj <= 0) return null;
  const psi = Math.acos(Math.max(-1, Math.min(1, dot(ai.u, aj.u))));
  return { si, sj, psi, Q: add(Ki, mul(ai.u, si)) };
}

const MAX_OFFSET = 150;
const CLUSTER_DEG = 8;

/* ---------- v0.12 corner radius ---------- */
/** Kerb radius of the corner between roads ai and aj: the average of their radii (automatic = CORNER_RADIUS). */
export const cornerRadius = (ai, aj) => ((ai.cornerR ?? CORNER_RADIUS) + (aj.cornerR ?? CORNER_RADIUS)) / 2;
/** Distance from the corner point Q to where the kerb curve meets each kerb line (capped, like before: 30 m for the automatic radius). */
const cornerTangent = (R, psi) => Math.min(Math.max(30, 2 * R), R / Math.tan(psi / 2));
/** Roundabout: the kerb curve of a road side (sg = +1 inbound side, -1 outbound side) of radius R is tangent to the kerb line (offset k from the
 *  axis) and to the ring's outer circle rO: its centre is at (Sc, sg * (k + R)) in (axis, side) coordinates with Sc = sqrt((rO + R)^2 - (k + R)^2). */
const rbTangentS = (rO, k, R) => Math.sqrt(Math.max(0, (rO + R) * (rO + R) - (k + R) * (k + R)));
/** Largest radius whose tangent point is no farther than `S` from the centre. */
const rbMaxRadius = (rO, k, S) => (S * S - rO * rO + k * k) / (2 * (rO - k));
/** Stop line distance of a roundabout road: 5 m beyond the ring, further out (up to 14 m) when a large corner radius needs the room. */
function rbStopDist(a, rO) {
  let d = rO + RB_STOP_MIN;
  if (a.cornerR == null) return d;   // automatic: the curve is made to fit the usual 5 m
  const R = a.cornerR;
  for (const k of [a.kerbPlus, a.kerbMinus]) if (rO - k >= 1.5) d = Math.max(d, Math.min(rO + RB_STOP_MAX, rbTangentS(rO, k, R) + 0.5));
  return d;
}

/** Group arms whose bearings are within CLUSTER_DEG of their neighbour (parallel roads). Returns clusters in clockwise order, each with
 *  { arms (by lateral position), plus, minus }: the arms whose kerbs are outermost on the +p (clockwise) and -p sides. */
function clusterArms(arms) {
  const order = [...arms].sort((x, y) => x.bearing - y.bearing);
  const n = order.length;
  if (!n) return [];
  let groups = [[order[0]]];
  for (let i = 1; i < n; i++) {
    if (order[i].bearing - order[i - 1].bearing <= CLUSTER_DEG) groups[groups.length - 1].push(order[i]);
    else groups.push([order[i]]);
  }
  if (groups.length > 1 && order[0].bearing + 360 - order[n - 1].bearing <= CLUSTER_DEG) {
    const last = groups.pop();
    groups[0] = [...last, ...groups[0]];
  }
  return groups.map((g) => {
    const ref = g[0].p;
    const lat = (a) => dot(a.off, ref);
    const sorted = [...g].sort((x, y) => lat(x) - lat(y));
    let plus = g[0], minus = g[0];
    for (const a of g) {
      if (lat(a) + a.kerbPlus > lat(plus) + plus.kerbPlus + 1e-9) plus = a;
      if (lat(a) - a.kerbMinus < lat(minus) - minus.kerbMinus - 1e-9) minus = a;
    }
    return { arms: sorted, plus, minus };
  });
}

function convexHull(pts) {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cr = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const q of p) { while (lower.length >= 2 && cr(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
  const upper = [];
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (upper.length >= 2 && cr(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

function buildArms(scenario, roundabout) {
  const arms = scenario.approaches.map((a) => {
    const b = a.bearing_deg * DEG;
    const u = [Math.sin(b), Math.cos(b)];
    const p = [Math.cos(b), -Math.sin(b)]; // inbound side (clockwise of the outward axis)
    const w = a.lane_width_m;
    const nEntry = a.exit_only ? 0 : a.lanes;
    const nExit = a.exit_lanes;
    // one-way road (no entry or no exit lanes): a single carriageway centred on the road line, no centre line or median
    const oneWay = nEntry > 0 && nExit === 0 ? "entry" : nExit > 0 && nEntry === 0 ? "exit" : "both";
    const medianW = oneWay === "both" ? Math.max(0, Math.min(30, Number(a.median_m) || 0)) : 0;
    const mh = oneWay === "both" ? Math.max(MEDIAN_HALF, medianW / 2) : 0;   // half the central gap (painted line or kerbed median)
    const len = Math.max(40, Math.min(2000, Number(a.length_m) || ARM_LENGTH));
    // kerbs: each half of a two-way road is sized by its own lane count; a one-way carriageway sits symmetrically on the axis
    const kerbPlus = oneWay === "both" ? mh + Math.max(nEntry, 0.5) * w : Math.max(nEntry, nExit) * w / 2;
    const kerbMinus = oneWay === "both" ? mh + Math.max(nExit, 0.5) * w : Math.max(nEntry, nExit) * w / 2;
    const kerbOffset = Math.max(kerbPlus, kerbMinus);
    const ao = roundabout ? [0, 0] : offsetOf(a);
    const off = [clamp(Number(ao[0]) || 0, -MAX_OFFSET, MAX_OFFSET), clamp(Number(ao[1]) || 0, -MAX_OFFSET, MAX_OFFSET)];
    return { id: a.id, role: a.role || "main", serviceOf: a.service_of || null, flyover: isOver(a), gradeSep: gradeSepOf(a), oneWay, kerbPlus, kerbMinus, off, shape: Array.isArray(a.shape) ? a.shape : [], _ax: null, bearing: a.bearing_deg, name: a.name || "", u, p, laneWidth: w, nEntry, nExit, kerbOffset, mh, medianW, len, median: null,
             zebra: a.zebra !== false, freeLeftFlag: !!a.free_left && !roundabout, leftOnlyFlag: !!a.kerb_lane_left_only && !roundabout && nEntry >= 2, leftOnly: false,
             busLane: !roundabout && scenario.control && scenario.control.type === "signal" && a.bus_lane && nEntry >= 2 && oneWay !== "exit" ? { start: Number.isFinite(a.bus_lane.start_m) ? a.bus_lane.start_m : null, end: Number.isFinite(a.bus_lane.end_m) ? a.bus_lane.end_m : 30, compliance: Number.isFinite(a.bus_lane.compliance) ? a.bus_lane.compliance : 0.7 } : null,
             speedKmh: clamp(Number(a.speed_kmh) || 40, 10, 120), cornerR: Number.isFinite(a.corner_radius_m) ? clamp(a.corner_radius_m, ...CORNER_LIMITS) : null, fillets: null, stopDist: 12, kerbClear: 0, kerbClearLeft: 0, entry: [], exit: [], mouth: null, freeLeft: null };
  });
  // stop-line distance: clear of the neighbouring road's kerb at both corners (arms with near-equal bearings, e.g. a main road and its
  // service roads, form one cluster whose outermost kerbs meet the neighbouring clusters)
  const clusters = clusterArms(arms);
  const nc = clusters.length;
  for (let k = 0; k < nc && nc >= 2; k++) {
    const ai = clusters[k].plus, aj = clusters[(k + 1) % nc].minus;
    const c = kerbCorner(ai, aj);
    if (c) {
      // v0.12: a road with an explicit corner radius sets its stop line back by 0.6 x the radius so the left-turn arc fits between the stop lines
      const gap = ai.cornerR != null || aj.cornerR != null ? Math.max(5, 0.6 * cornerRadius(ai, aj)) : 5;
      ai.stopDist = Math.max(ai.stopDist, c.si + gap); aj.stopDist = Math.max(aj.stopDist, c.sj + gap);
      const t = cornerTangent(cornerRadius(ai, aj), c.psi);
      ai.kerbClear = Math.max(ai.kerbClear, c.si + t); aj.kerbClearLeft = Math.max(aj.kerbClearLeft, c.sj + t);
    }
  }
  for (const cl of clusters) { // stop lines of a cluster line up
    if (cl.arms.length < 2) continue;
    const d = Math.max(...cl.arms.map((x) => x.stopDist));
    for (const x of cl.arms) x.stopDist = d;
  }
  arms._clusters = clusters;
  const rOuter = roundabout ? Math.max(5, (scenario.control.inscribed_diameter_m || 40) / 2) : 0;
  for (const a of arms) {
    a.stopDist = roundabout ? rbStopDist(a, rOuter) : Math.min(60, a.stopDist);
    const D = a.stopDist;
    // v0.11: a roundabout road keeps its bend points and length like any other road: straight from the ring's edge (bearing = direction of the
    // first segment from the centre) to the stop line, then along its shape. Joining-point offsets are ignored (roads meet the ring radially).
    a._ax = buildAxis(a, D);
    if (a._ax) a.len = a._ax.S[a._ax.S.length - 1] - D;
    const far = D + a.len;
    for (let i = 0; i < a.nEntry; i++) {
      const o = entryOffset(a, i);
      const line = armLine(a, D, far, o);
      a.entry.push({
        index: i, width: a.laneWidth,
        centre: line.slice().reverse(),
        stopLine: [pointOnArm(a, D, o - a.laneWidth / 2), pointOnArm(a, D, o + a.laneWidth / 2)],
      });
    }
    for (let i = 0; i < a.nExit; i++) {
      const o = exitOffset(a, i);
      a.exit.push({ index: i, width: a.laneWidth, centre: armLine(a, D, far, o) });
    }
    a.mouth = [pointOnArm(a, D, -a.kerbMinus), pointOnArm(a, D, a.kerbPlus)];
    if (roundabout) a.fillets = roundaboutFillets(a, rOuter);   // v0.12 kerb curves into the ring
    if (a.medianW > 0) a.median = medianPolygon(a, D);
  }
  return arms;
}

/** Points of an arc about C of radius r from angle a1 counter-clockwise by `delta` (radians), about every `step` metres. */
function arcPts(C, r, a1, delta, step = 0.6) {
  const n = Math.max(2, Math.ceil((Math.abs(delta) * r) / step));
  const out = [];
  for (let i = 0; i <= n; i++) { const t = a1 + (delta * i) / n; out.push([C[0] + r * Math.cos(t), C[1] + r * Math.sin(t)]); }
  return out;
}
const ccwDelta = (a1, a2) => { let d = mod(a2 - a1, TWO_PI); if (d > Math.PI * 1.5) d -= TWO_PI; return Math.max(0, d); };

/** v0.12: the two kerb curves of a roundabout road (+p = inbound side, -p = outbound side) joining the straight kerb to the ring:
 *  { plus, minus } each { R, k, Sc, C, T1, T2, X0, arc, fill } or null (road too wide for the ring). `fill` is the extra asphalt (the spandrel
 *  between the kerb line, the ring and the curve). The curve never starts beyond the stop line, so a large radius is reduced to fit. */
function roundaboutFillets(a, rO) {
  const out = { plus: null, minus: null };
  const D = a.stopDist, R0 = a.cornerR ?? ROUNDABOUT_AUTO_R;
  for (const [key, sg, k] of [["plus", 1, a.kerbPlus], ["minus", -1, a.kerbMinus]]) {
    if (rO - k < 1.5) continue;
    const R = Math.max(2, Math.min(R0, rbMaxRadius(rO, k, D - 0.5)));
    const Sc = rbTangentS(rO, k, R);
    const at = (S, o) => [a.u[0] * S + a.p[0] * sg * o, a.u[1] * S + a.p[1] * sg * o];
    const C = at(Sc, k + R), T1 = at(Sc, k);
    const cl = Math.hypot(C[0], C[1]);
    const T2 = [(C[0] * rO) / cl, (C[1] * rO) / cl];
    const a1 = Math.atan2(T1[1] - C[1], T1[0] - C[0]), a2 = Math.atan2(T2[1] - C[1], T2[0] - C[0]);
    let d = mod(a2 - a1, TWO_PI); if (d > Math.PI) d -= TWO_PI;
    const arc = arcPts(C, R, a1, d);
    const X0 = at(Math.sqrt(Math.max(0, rO * rO - k * k)), k);
    const b2 = Math.atan2(T2[1], T2[0]), b0 = Math.atan2(X0[1], X0[0]);
    let dr = mod(b0 - b2, TWO_PI); if (dr > Math.PI) dr -= TWO_PI;
    const nr = Math.max(1, Math.ceil((Math.abs(dr) * rO) / 0.8));
    const ring = [];
    for (let i = 1; i <= nr; i++) { const t = b2 + (dr * i) / nr; ring.push([rO * Math.cos(t), rO * Math.sin(t)]); }
    out[key] = { R, k, Sc, C, T1, T2, X0, arc, fill: [...arc, ...ring] };
  }
  return out;
}

/** Kerbed median island of an arm: straight sides from the far end to the junction mouth, rounded (semicircular) nose at the mouth. */
function medianPolygon(a, D) {
  const hw = Math.min(a.medianW / 2, a.mh);
  const r = hw;
  const far = D + a.len;
  const left = armLine(a, D + r, far, -hw), right = armLine(a, D + r, far, hw);
  const poly = [left[left.length - 1], ...right.slice().reverse()];
  const steps = 10;
  for (let i = 1; i < steps; i++) {
    const t = (i / steps) * Math.PI;                 // sweep +hw -> -hw around the nose
    poly.push(pointOnArm(a, D + r - r * Math.sin(t), hw * Math.cos(t)));
  }
  poly.push(...left.slice(0, -1));
  return poly;
}

function junctionPolygon(arms, roundabout, rOuter, corners) {
  if (roundabout) {
    const pts = [];
    for (let i = 0; i < 64; i++) { const t = (i / 64) * TWO_PI; pts.push([rOuter * Math.cos(t), rOuter * Math.sin(t)]); }
    return pts;
  }
  const clusters = arms._clusters || clusterArms(arms);
  const nc = clusters.length;
  const offset = arms.some((a) => Math.hypot(a.off[0], a.off[1]) > 1e-6) || clusters.some((c) => c.arms.length > 1);
  const found = [];
  for (let k = 0; k < nc; k++) {
    const ai = clusters[k].plus, aj = clusters[(k + 1) % nc].minus;
    const c = nc >= 2 ? kerbCorner(ai, aj) : null;
    if (c) {
      const t = cornerTangent(cornerRadius(ai, aj), c.psi);
      const T1 = add(add(ai.off, mul(ai.p, ai.kerbPlus)), mul(ai.u, c.si + t));
      const T2 = add(add(aj.off, mul(aj.p, -aj.kerbMinus)), mul(aj.u, c.sj + t));
      found.push({ ai, aj, T1, Q: c.Q, T2 });
      corners.push({ from: ai.id, to: aj.id, T1, Q: c.Q, T2 });
    } else found.push({ ai, aj, T1: null });
  }
  if (!offset) {
    const poly = [];
    for (const f of found) {
      if (f.T1) poly.push(...bezier2(f.T1, f.Q, f.T2, 0.8));
      else poly.push(pointOnArm(f.ai, f.ai.stopDist, f.ai.kerbPlus), pointOnArm(f.aj, f.aj.stopDist, -f.aj.kerbMinus));
    }
    return poly;
  }
  // roads that join off-centre or run in parallel: the box is the convex hull of every mouth, with the kerb returns put back
  const pts = [];
  for (const a of arms) pts.push(pointOnArm(a, a.stopDist, a.kerbPlus), pointOnArm(a, a.stopDist, -a.kerbMinus));
  for (const f of found) if (f.T1) pts.push(f.T1, f.T2);
  const hull = convexHull(pts);
  const poly = [];
  for (let i = 0; i < hull.length; i++) {
    const p0 = hull[i], p1 = hull[(i + 1) % hull.length];
    poly.push(p0);
    for (const f of found) {
      if (!f.T1) continue;
      if (p0 === f.T1 && p1 === f.T2) poly.push(...bezier2(f.T1, f.Q, f.T2, 0.8).slice(1, -1));
      else if (p0 === f.T2 && p1 === f.T1) poly.push(...bezier2(f.T1, f.Q, f.T2, 0.8).slice(1, -1).reverse());
    }
  }
  return poly;
}

function normalPath(ai, aj, laneIdx, exitIdx, turn, gs = false, gsLanes = null, gsExit = null, kr = null) {
  const D = ai.stopDist;
  // a flyover carries the whole carriageway, an underpass its through lanes: the path runs down the middle of those entry lanes and of the exit lanes
  const mean = (n, f) => { let t = 0; for (let i = 0; i < n; i++) t += f(i); return t / n; };
  const oe = gs && ai.nEntry > 0 ? (gsLanes && gsLanes.length ? gsLanes.reduce((t, i) => t + entryOffset(ai, i), 0) / gsLanes.length : mean(ai.nEntry, (i) => entryOffset(ai, i))) : entryOffset(ai, laneIdx);
  const oxx = gs && aj.nExit > 0 ? (gsExit && gsExit.length ? gsExit.reduce((t, i) => t + exitOffset(aj, i), 0) / gsExit.length : mean(aj.nExit, (i) => exitOffset(aj, i))) : exitOffset(aj, exitIdx);
  const start = pointOnArm(ai, D + ai.len, oe);
  const E = pointOnArm(ai, D, oe);
  const X = pointOnArm(aj, aj.stopDist, oxx);
  const end = pointOnArm(aj, aj.stopDist + aj.len, oxx);
  if (kr != null && turn === "left" && !gs) { const f = leftFilletPath(ai, aj, E, X, oe, oxx, kr); if (f) return f; }   // v0.12 corner radius
  const chord = dist(E, X);
  const k = turn === "u_turn" ? Math.max(chord * 0.5 + 3, 6) : Math.max(chord * 0.38, 3);
  const curve = bezier3(E, add(E, mul(ai.u, -k)), sub(X, mul(aj.u, k)), X);
  const j = joinPieces([armLine(ai, D, D + ai.len, oe).reverse(), curve, armLine(aj, aj.stopDist, aj.stopDist + aj.len, oxx)]);
  return { path: j.path, stopS: j.marks[0], exitS: j.marks[1] };
}

/** v0.12: a left turn along a circular arc concentric with the kerb corner (radius = kerb radius + the lane's distance from the kerb), between the
 *  entry lane line and the exit lane line. Null when the arc does not fit between the stop lines (the Bezier path is used then). */
function leftFilletPath(ai, aj, E, X, oe, oxx, kr) {
  const din = [-ai.u[0], -ai.u[1]], dout = aj.u;
  const cr = cross(din, dout);
  if (cr < 0.1) return null;
  const theta = Math.atan2(cr, dot(din, dout));
  const XE = sub(X, E);
  const t = cross(XE, dout) / cr, q = cross(XE, din) / cr;
  if (!(t > 0.5) || !(q < -0.5)) return null;
  const tn = Math.tan(theta / 2);
  const r0 = kr + ((ai.kerbPlus - oe) + (aj.kerbMinus - Math.abs(oxx))) / 2;
  const r = Math.min(Math.max(2, r0), t / tn, -q / tn);
  if (!(r >= 1.5)) return null;
  const tau = r * tn;
  const P = add(E, mul(din, t));
  const T1 = sub(P, mul(din, tau)), T2 = add(P, mul(dout, tau));
  const C = add(T1, mul([-din[1], din[0]], r));
  const arc = arcPts(C, r, Math.atan2(T1[1] - C[1], T1[0] - C[0]), theta);
  const j = joinPieces([armLine(ai, ai.stopDist, ai.stopDist + ai.len, oe).reverse(), [E, T1, ...arc, T2, X], armLine(aj, aj.stopDist, aj.stopDist + aj.len, oxx)]);
  return { path: j.path, stopS: j.marks[0], exitS: j.marks[1], turnR: r };
}

/** v0.13: the radius of every ring lane, outermost first: r_k = rOuter - (k + 0.5) * laneW with laneW = (rOuter - rInner) / lanes. */
export function ringLaneRadii(rOuter, rInner, lanes) {
  const n = Math.max(1, lanes | 0), w = (rOuter - rInner) / n;
  return Array.from({ length: n }, (_, k) => rOuter - (k + 0.5) * w);
}
export const RING_LAP_LEAD = 45;   // m of ring before the exit from which a vehicle may go round once more

/** v0.13 textbook ring lane for a vehicle entering from entry lane `entryLane` (0 = kerbside) of an arm with `nEntry` lanes: a left turn (first exit)
 *  stays on the outermost ring lane; otherwise the kerbside entry lane feeds the outer ring lanes and the lane next to the median the inner ones.
 *  A single entry lane: through traffic takes the middle ring lane, right turns and U-turns the innermost. */
export function textbookRingLane(turn, entryLane, nEntry, nRing) {
  if (nRing <= 1 || turn === "left") return 0;
  const f = nEntry > 1 ? Math.max(0, Math.min(1, entryLane / (nEntry - 1))) : turn === "through" ? 0.5 : 1;
  return Math.max(0, Math.min(nRing - 1, Math.round(f * (nRing - 1))));
}

/** v0.12: entry and exit through the kerb curves. The entry arc is concentric with the +p kerb curve (radius = curve radius + the lane's distance from
 *  the kerb), leaves the lane line no later than the stop line and meets the ring's centre-line tangentially (the two circles touch from outside);
 *  the exit arc is the same on the -p side. */
function roundaboutCurvedPath(ai, aj, laneIdx, exitIdx, rc, lapLead = null) {
  const D = ai.stopDist, Dj = aj.stopDist;
  const oe = entryOffset(ai, laneIdx), exo = -exitOffset(aj, exitIdx);
  if (!(rc - oe > 1) || !(rc - exo > 1)) return null;
  const fi = ai.fillets.plus, fj = aj.fillets.minus;
  const fit = (r0, off, S) => Math.max(2, Math.min(r0, (S * S - rc * rc + off * off) / (2 * (rc - off))));
  const rIn = fit(fi.k + fi.R - oe, oe, D), rOut = fit(fj.k + fj.R - exo, exo, Dj);
  const lamI = oe + rIn, lamO = exo + rOut;
  const ScI = Math.sqrt(Math.max(0, (rc + rIn) * (rc + rIn) - lamI * lamI)), ScO = Math.sqrt(Math.max(0, (rc + rOut) * (rc + rOut) - lamO * lamO));
  const at = (a, S, o) => [a.u[0] * S + a.p[0] * o, a.u[1] * S + a.p[1] * o];
  const C1 = at(ai, ScI, lamI), T1 = at(ai, ScI, oe), Tin = mul(C1, rc / (rc + rIn));
  const C2 = at(aj, ScO, -lamO), T2 = at(aj, ScO, -exo), Tout = mul(C2, rc / (rc + rOut));
  const bi = ai.bearing * DEG, bj = aj.bearing * DEG;
  const phiIn = bi + Math.atan2(lamI, ScI), phiOut = bj - Math.atan2(lamO, ScO);
  let delta = mod(phiOut - phiIn, TWO_PI);
  if (delta < 0.12) delta += TWO_PI;
  const E = pointOnArm(ai, D, oe), X = pointOnArm(aj, Dj, exitOffset(aj, exitIdx));
  const arcIn = arcPts(C1, rIn, Math.atan2(T1[1] - C1[1], T1[0] - C1[0]), ccwDelta(Math.atan2(T1[1] - C1[1], T1[0] - C1[0]), Math.atan2(Tin[1] - C1[1], Tin[0] - C1[0])));
  const arcOut = arcPts(C2, rOut, Math.atan2(Tout[1] - C2[1], Tout[0] - C2[0]), ccwDelta(Math.atan2(Tout[1] - C2[1], Tout[0] - C2[0]), Math.atan2(T2[1] - C2[1], T2[0] - C2[0])));
  const ring = [];
  const steps = Math.max(2, Math.ceil((delta * rc) / 0.8));
  for (let i = 0; i <= steps; i++) { const phi = phiIn + (delta * i) / steps; ring.push([rc * Math.sin(phi), rc * Math.cos(phi)]); }
  if (lapLead != null) {   // v0.13 "go round once more": the ring from `lapLead` rad before the exit, one full lap, then the exit curve
    const lap = [], ph0 = phiOut - lapLead, dl = lapLead + TWO_PI, ns = Math.max(2, Math.ceil((dl * rc) / 0.8));
    for (let i = 0; i <= ns; i++) { const phi = ph0 + (dl * i) / ns; lap.push([rc * Math.sin(phi), rc * Math.cos(phi)]); }
    const jl = joinPieces([lap, [...arcOut, T2, X], armLine(aj, Dj, Dj + aj.len, exitOffset(aj, exitIdx))]);
    return { path: jl.path, stopS: 0, exitS: jl.marks[1], phiIn: ph0, delta: dl, sCin: 0, sCout: jl.marks[0], turnR: Math.min(rIn, rOut), turnRIn: rIn, turnROut: rOut };
  }
  const j = joinPieces([armLine(ai, D, D + ai.len, oe).reverse(), [E, T1, ...arcIn], ring, [...arcOut, T2, X], armLine(aj, Dj, Dj + aj.len, exitOffset(aj, exitIdx))]);
  return { path: j.path, stopS: j.marks[0], exitS: j.marks[3], phiIn, delta, sCin: j.marks[1], sCout: j.marks[2], turnR: Math.min(rIn, rOut), turnRIn: rIn, turnROut: rOut };
}

function roundaboutPath(ai, aj, laneIdx, exitIdx, rc, lapLead = null) {
  const f = ai.fillets && ai.fillets.plus && aj.fillets && aj.fillets.minus ? roundaboutCurvedPath(ai, aj, laneIdx, exitIdx, rc, lapLead) : null;
  if (f || lapLead != null) return f;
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
  const j = joinPieces([armLine(ai, D, D + ai.len, oe).reverse(), entryCurve, arc, exitCurve, armLine(aj, aj.stopDist, aj.stopDist + aj.len, exitOffset(aj, exitIdx))]);
  return { path: j.path, stopS: j.marks[0], exitS: j.marks[3], phiIn, delta, sCin: j.marks[1], sCout: j.marks[2] };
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

function roundaboutConflicts(moves) {
  // v0.13: an entering movement (target ring lane kA) gives way only to circulating traffic in ring lanes 0..kA that passes its entry point
  // (a movement may circulate in any of its lane variants)
  const out = [];
  const live = moves.filter((m) => m.allowed && !m.gradeSeparated && m.rb);
  for (const A of live) {
    for (const B of live) {
      if (A === B || A.from === B.from) continue;
      const variants = B.ring ? B.ring.lanes.filter((L) => L.lane <= A.rb.lane) : B.rb.lane <= A.rb.lane ? [{ phiIn: B.rb.phiIn, delta: B.rb.delta, sCin: B.rb.sCin, r: B.rb.r }] : [];
      for (const L of variants) {
        // does B circulate past A's entry point?
        const rel = mod(A.rb.phiIn - L.phiIn, TWO_PI);
        if (rel < 0.03 || rel > L.delta - 0.03) continue;
        const sB = L.sCin + rel * L.r;
        const sA = A.rb.sCin;
        const pt = pointAt(A.path, sA);
        out.push({ a: A.key, b: B.key, sA, sB, x: pt.x, y: pt.y, kind: "yield" });
        break;
      }
    }
  }
  return out;
}

/* ---------- underpass ---------- */
export const RAMP_MIN = 40, RAMP_MAX = 60;   // length (m) of the descending cutting on each side of the junction
const rampLen = (arm) => clamp(arm.len * 0.5, RAMP_MIN, RAMP_MAX);

/** Extra fields of an underpass through movement: the tunnel range along its path (`tunnel: [s0, s1]`, portal to portal, under the junction box),
 *  the cutting lengths and half-widths on each side. */
function underpassInfo(ai, aj, mv) {
  const rIn = Math.min(rampLen(ai), mv.stopS), rOut = Math.min(rampLen(aj), Math.max(0, mv.length - mv.exitS));
  const hIn = Math.max(1, mv.lanes.length) * ai.laneWidth / 2, hOut = Math.max(1, aj.nExit) * aj.laneWidth / 2;
  return { tunnel: [mv.stopS, mv.exitS], ramp: [rIn, rOut], halfWidth: [hIn, hOut] };
}

/** Sub-polyline of a path between arc lengths s0 and s1 (points every ~1 m). */
export function pathSlice(path, s0, s1) {
  const total = pathLength(path);
  const a = Math.max(0, s0), b = Math.min(total, s1);
  const out = [];
  if (b <= a) return out;
  const n = Math.max(1, Math.ceil((b - a) / 1));
  for (let i = 0; i <= n; i++) { const q = pointAt(path, a + ((b - a) * i) / n); out.push([q.x, q.y]); }
  return out;
}

/**
 * Drawing parts of an underpass movement: the two cuttings (centre-lines from the start of the ramp to the portal, with the half-width at the
 * ramp start and at the portal), the portal bars and the tunnel centre-line under the junction.
 *   { cuttings: [{ pts, half, portal: [[x,y],[x,y]] }, { ... }], tunnel: { pts, half } }
 */
export function underpassParts(mv) {
  if (!mv || mv.gradeSep !== "underpass" || !mv.tunnel) return null;
  const [t0, t1] = mv.tunnel;
  const [rIn, rOut] = mv.ramp, [hIn, hOut] = mv.halfWidth;
  const portal = (s, h) => {
    const q = pointAt(mv.path, s);
    const nx = -Math.sin(q.angle), ny = Math.cos(q.angle);
    return [[q.x + nx * h, q.y + ny * h], [q.x - nx * h, q.y - ny * h]];
  };
  return {
    cuttings: [
      { pts: pathSlice(mv.path, t0 - rIn, t0), half: hIn, portal: portal(t0, hIn), side: "in" },
      { pts: pathSlice(mv.path, t1, t1 + rOut), half: hOut, portal: portal(t1, hOut), side: "out" },
    ],
    tunnel: { pts: pathSlice(mv.path, t0, t1), half: Math.min(hIn, hOut) },
  };
}

/** A vehicle at path distance s of movement `mv` is inside the tunnel (hidden under the at-grade layer). */
export const inTunnel = (mv, s) => !!(mv && mv.tunnel && s > mv.tunnel[0] && s < mv.tunnel[1]);

/* ---------- main ---------- */
export function buildGeometry(scenario, opts = {}) {   // opts.links = link tapers of this junction (lane-changes.js linkTapersFor)
  const control = scenario.control || { type: "signal" };
  const roundabout = control.type === "roundabout";
  const rOuter = roundabout ? Math.max(5, (control.inscribed_diameter_m || 40) / 2) : 0;
  const arms = buildArms(scenario, roundabout);
  attachProfiles(arms, scenario, opts && opts.links);   // v0.11 lane changes: a.profile, a.kerbPlusMax / kerbMinusMax, clipped bus lane
  const armById = new Map(arms.map((a) => [a.id, a]));

  // lane assignment per arm
  const byArm = new Map();
  for (const m of scenario.movements || []) {
    const arm = armById.get(m.from_approach);
    if (!arm || arm.nEntry < 1) continue;
    const ds = destinations(scenario, m.from_approach, m.turn);   // every parallel destination road with its share (largest first)
    if (!ds.length) continue;
    if (!byArm.has(arm.id)) byArm.set(arm.id, []);
    byArm.get(arm.id).push({ m, ds });
  }
  const laneMap = new Map();
  for (const [id, list] of byArm) {
    const arm = armById.get(id);
    const has = { L: false, T: false, R: false };
    for (const { m } of list) {
      // an underpass reserves its through lanes at grade level (the cutting runs in them); flyovers keep the whole carriageway
      if (arm.gradeSep === "underpass" && m.allowed !== false && m.turn === "through" && isGradeSeparated(scenario, m)) { has.T = true; continue; }
      if (m.allowed === false || isGradeSeparated(scenario, m)) continue;
      has[kindOf(m.turn)] = true;
    }
    // a free left (no signal, no slip road) still starts in the kerbside lane; "left only" keeps through and right traffic out of it
    arm.leftOnly = arm.leftOnlyFlag && has.L && (has.T || has.R);
    laneMap.set(id, assignLanes(arm.nEntry, has, arm.leftOnly));
  }

  const rInner = roundabout ? Math.max(2, rOuter - (control.circulating_lanes || 1) * 3.5) : 0;
  const ringLanes = roundabout ? Math.max(1, Math.round(control.circulating_lanes || 1)) : 0;
  const ringR = roundabout ? ringLaneRadii(rOuter, rInner, ringLanes) : [];   // v0.13: every ring lane has its own radius (0 = outermost)
  const movements = [];
  for (const [id, list] of byArm) {
    const ai = armById.get(id);
    const groups = laneMap.get(id);
    for (const { m, ds } of list) {
      const kind = kindOf(m.turn);
      const allowed = m.allowed !== false;
      const gradeSeparated = isGradeSeparated(scenario, m);
      const isFree = m.turn === "left" && ai.freeLeftFlag;
      let lanes;
      const gradeSep = movementGradeSep(scenario, m);
      if (gradeSeparated) lanes = gradeSep === "underpass" && groups.T.length ? groups.T.slice() : Array.from({ length: ai.nEntry }, (_, i) => i);
      else if (!allowed) lanes = [];
      else lanes = groups[kind].slice();
      const entryLane0 = gradeSeparated ? representativeLane("T", lanes)
        : representativeLane(kind, lanes.length ? lanes : (kind === "L" ? [0] : kind === "R" ? [ai.nEntry - 1] : [Math.floor((ai.nEntry - 1) / 2)]));
      const key = `${id}:${m.turn}`;
      const paths = [];
      let deckLanes = 0;
      for (const { to, share } of ds) {
        const aj = armById.get(to);
        if (!aj || aj.nExit < 1) continue;
        // v0.18.1 split point: the ramp's traffic uses the kerb-side deceleration lane(s), the host's through traffic the others
        const rp = scenario.ramp_point;
        let pLanes = null, entryLane = entryLane0;
        if (rp && rp.kind === "split" && id === rp.hostIn && !gradeSeparated && allowed && (to === rp.ramp || to === rp.hostOut)) {
          const all = Array.from({ length: ai.nEntry }, (_, i) => i), cut = all.slice(0, Math.min(rp.n, ai.nEntry - 1)), rest = all.slice(cut.length);
          pLanes = to === rp.ramp ? cut : rest;
          if (pLanes.length) entryLane = representativeLane(kind, pLanes); else pLanes = null;
        }
        const f = ai.nEntry > 1 ? entryLane / (ai.nEntry - 1) : 0.5;
        // v0.15.1: a one-way entry road (a ramp) feeding a wider carriageway merges into its kerb lane (lane 0 = kerbside), not the middle one
        const exitLane = ai.oneWay === "entry" && aj.nExit > ai.nEntry ? Math.min(aj.nExit - 1, entryLane) : Math.max(0, Math.min(aj.nExit - 1, Math.round(f * (aj.nExit - 1))));
        let built;
        // v0.11: a grade-separated (flyover / underpass) movement at a roundabout bypasses the ring: it takes the plain crossing path over/under it
        let ringVariants = null;
        if (roundabout && !gradeSeparated) {
          ringVariants = ringR.map((r, k) => {
            const b = roundaboutPath(ai, aj, entryLane, exitLane, r);
            if (!b) return null;
            const lap = roundaboutPath(ai, aj, entryLane, exitLane, r, Math.min(1.5, RING_LAP_LEAD / r));   // every lane has a lap variant (used by the inner lanes, and by a lapping vehicle moving outward)
            return { lane: k, r, ...b, length: pathLength(b.path), lap: lap ? { ...lap, length: pathLength(lap.path) } : null };
          });
          built = ringVariants[textbookRingLane(m.turn, entryLane, ai.nEntry, ringR.length)] || ringVariants.find(Boolean);
        } else {
        // a flyover rides over the median zone: its path runs down the inner (median-side) lanes, the outer lanes stay at grade beside the deck
        const fly = gradeSeparated && gradeSep === "flyover" && ai.oneWay === "both";
        const nT = fly ? Math.max(1, Math.ceil(ai.nEntry / 2)) : 0;
        const inner = (n, k) => Array.from({ length: Math.min(k, n) }, (_, i) => n - Math.min(k, n) + i);
        built = fly ? normalPath(ai, aj, entryLane, exitLane, m.turn, true, inner(ai.nEntry, nT), aj.oneWay === "both" ? inner(aj.nExit, nT) : null)
          : normalPath(ai, aj, entryLane, exitLane, m.turn, gradeSeparated, pLanes || lanes, null, ai.cornerR != null || aj.cornerR != null ? cornerRadius(ai, aj) : null);
        if (fly) deckLanes = nT;
      }
        paths.push({
          to, share, exitLane, ...(pLanes ? { lanes: pLanes, entryLane } : {}), path: built.path, stopS: built.stopS, exitS: built.exitS, length: pathLength(built.path),
          rb: roundabout && built.phiIn != null ? { phiIn: built.phiIn, delta: built.delta, sCin: built.sCin, r: built.r ?? ringR[0], lane: built.lane ?? 0 } : null,
          turnR: built.turnR ?? null,
          ring: ringVariants ? { lanes: ringVariants.filter(Boolean), primary: built.lane } : null,
        });
        if (isFree && allowed && paths.length === 1) ai.freeLeft = { lane: lanes.length ? lanes[0] : 0 };
      }
      if (!paths.length) continue;
      const p0 = paths[0];
      const total = paths.reduce((a, q) => a + q.share, 0) || 1;
      for (const q of paths) q.share /= total;
      const mv = {
        key, from: id, turn: m.turn, to: p0.to, allowed, gradeSeparated, freeLeft: isFree,
        gradeSep, lanes, entryLane: entryLane0, exitLane: p0.exitLane, path: p0.path, stopS: p0.stopS, exitS: p0.exitS, length: p0.length,
        paths, rb: p0.rb, cornerR: roundabout ? (ai.fillets && ai.fillets.plus ? ai.fillets.plus.R : null) : cornerRadius(ai, armById.get(p0.to) || ai), turnR: p0.turnR ?? null,
      };
      if (deckLanes) mv.deckLanes = deckLanes;   // lanes per direction carried by the flyover deck
      if (gradeSep === "underpass") Object.assign(mv, underpassInfo(ai, armById.get(p0.to), mv));
      movements.push(mv);
    }
  }
  movements.sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));

  // conflicts are computed per destination path; `a`/`b` stay the movement keys, `pa`/`pb` name the paths
  const pathMoves = [];
  for (const mv of movements) {
    for (const q of mv.paths) {
      pathMoves.push({ key: `${mv.key}>${q.to}`, mv: mv.key, from: mv.from, to: q.to, allowed: mv.allowed, gradeSeparated: mv.gradeSeparated, exitLane: q.exitLane, path: q.path, stopS: q.stopS, exitS: q.exitS, rb: q.rb, ring: q.ring });
    }
  }
  const conflicts = (roundabout ? roundaboutConflicts(pathMoves) : computeConflicts(pathMoves))
    .map((c) => ({ ...c, pa: c.a, pb: c.b, a: pathMoves.find((p) => p.key === c.a).mv, b: pathMoves.find((p) => p.key === c.b).mv }));
  for (const mv of movements) { delete mv.rb; for (const q of mv.paths) delete q.rb; }

  const corners = [];
  const polygon = junctionPolygon(arms, roundabout, rOuter, corners);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const grow = (pt) => { minX = Math.min(minX, pt[0]); maxX = Math.max(maxX, pt[0]); minY = Math.min(minY, pt[1]); maxY = Math.max(maxY, pt[1]); };
  for (const a of arms) {
    grow(pointOnArm(a, a.stopDist + a.len, Math.max(a.kerbPlus, a.kerbPlusMax || 0)));
    grow(pointOnArm(a, a.stopDist + a.len, -Math.max(a.kerbMinus, a.kerbMinusMax || 0)));
    if (a._ax) for (const [sg, k] of [[1, a.kerbPlus], [-1, a.kerbMinus]]) for (const q of armLine(a, a.stopDist, a.stopDist + a.len, sg * k)) grow(q);
  }
  for (const pt of polygon) grow(pt);
  if (!arms.length) { minX = minY = -20; maxX = maxY = 20; }

  const outArms = arms.map((a) => ({
    id: a.id, role: a.role, serviceOf: a.serviceOf, flyover: a.flyover, gradeSep: a.gradeSep, oneWay: a.oneWay, kerbPlus: a.kerbPlus, kerbMinus: a.kerbMinus, off: a.off, bearing: a.bearing, name: a.name, curved: !!a._ax, axis: a._ax ? a._ax.pts : null, _ax: a._ax, entry: a.entry, exit: a.exit,
    zebra: a.zebra, kerbOffset: a.kerbOffset, mouth: a.mouth, freeLeft: a.freeLeft, leftOnly: a.leftOnly, busLane: a.leftOnly ? null : a.busLane, speedKmh: a.speedKmh,
    cornerR: a.cornerR, fillets: a.fillets, stopDist: a.stopDist, length: a.len, mh: a.mh, medianW: a.medianW, median: a.median, laneWidth: a.laneWidth, u: a.u, p: a.p,
    profile: a.profile, kerbPlusMax: a.kerbPlusMax, kerbMinusMax: a.kerbMinusMax,
    nEntry: a.nEntry, nExit: a.nExit, kerbClear: Math.max(a.kerbClear, a.stopDist), kerbClearLeft: Math.max(a.kerbClearLeft, a.stopDist),
  }));
  return {
    arms: outArms,
    movements,
    conflicts,
    junction: { polygon, corners },
    roundabout: roundabout ? { cx: 0, cy: 0, rInner, rOuter, lanes: ringLanes, laneW: (rOuter - rInner) / ringLanes, radii: ringR } : null,
    bounds: { minX, minY, maxX, maxY },
    rampPoint: scenario.ramp_point || null,   // v0.18.1: a merge / split point (no stop lines, no zebra, no box outline)
  };
}
