// Pure geometry and validity of built objects (the Build palette): bus stops, bus bays, barricades, median barriers, kerb
// railings and speed breakers. No DOM, no canvas: used by the map editor, the junction view, the drawing code and the
// simulation (sim.js reads `placementShape`).
//
// Position convention (metres, measured from the junction mouth = the stop line, along the road, outward):
//   * bus_stop (kerbside or bay) and speed_breaker: `s_m` is the CENTRE of the object.
//   * barricade, median_barrier, kerb_railing: `s_m` is the NEAR end and the object covers [s_m, s_m + length_m].
//   * `side` "entry" = the inbound half of the road (traffic drives towards the junction, so it comes from larger s),
//     "exit" = the outbound half (traffic drives away from the junction, towards larger s).
//   * lane 0 is the kerbside lane of its side (as everywhere in IMVT).
//
// placementShape(geometry, obj) -> {
//   kind, type, id, roadId, side, s0, s1,          // kind === obj.type; s0 < s1 are metres from the mouth (the footprint)
//   lanes: [...],                                  // lane indices of that side that the object occupies/closes (lane 0 = kerbside)
//   path: [[x,y]...],                              // reference line, ordered by increasing s (outward). `travelPath` is the same in driving order.
//   forward: +1 | -1,                              // +1: traffic drives with increasing s (exit side), -1: towards the junction (entry side)
//   polygon: [[x,y]...],                           // footprint on the road surface
//   bay: boolean, stopKind, length, width, centre: {x,y,angle}   // angle = direction of increasing s (math radians)
//   + type specific: bay polygon + shelter + sStop (bus stops), taper lines (barricades), across/zone (speed breakers), ...
// }
import { armPoint, armLine, entryOffset, exitOffset, projectOnPolyline } from "./geom.js";
import { slotRuns } from "./lane-changes.js";

export const OBJECT_TYPES = ["bus_stop", "barricade", "median_barrier", "kerb_railing", "speed_breaker", "lane_divider"];
export const STOP_LEN_KERBSIDE = 14;   // m: one bus length plus a little
export const STOP_LEN_BAY = 30;        // m: the lay-by with its entry and exit tapers
export const BAY_DEPTH = 3;            // m: how far the bay cuts into the footpath
export const BAY_TAPER = 7;            // m
export const SPEED_BREAKER_LEN = 3.5;  // m, along the road
export const SPEED_BREAKER_ZONE = 10;  // m each side where vehicles slow down
export const BARRICADE_TAPER = 30;     // m of cones that lead traffic out of the closed lanes
export const MIN_STRETCH = 5;          // m
export const MAX_STRETCH = 2000;
export const MIN_S = 3;                // m: nothing nearer than this to the junction mouth
export const STRAIGHT_KAPPA = 1 / 120; // curvature (1/m) above which kerb is "not straight"
export const DEFAULT_LENGTH = { barricade: 20, median_barrier: 30, kerb_railing: 20, lane_divider: 60 };
export const DIVIDER_START = 10;       // m: a lane divider placed by a tap starts this far from the junction mouth (v0.12)
export const DIVIDER_STYLES = ["painted", "bollards", "concrete"];
export const DIVIDER_STYLE_NAMES = { painted: "Painted", bollards: "Bollards", concrete: "Concrete" };

/** Catalogue shown by the palette. `key` is the palette item id (bus_stop has two items). */
export const CATALOGUE = [
  { cat: "Transit", items: [
    { key: "bus_stop", type: "bus_stop", stop_kind: "kerbside", name: "Bus stop", hint: "Kerbside shelter and stopping box" },
    { key: "bus_bay", type: "bus_stop", stop_kind: "bay", name: "Bus bay", hint: "Lay-by off the carriageway" },
  ] },
  { cat: "Barriers", items: [
    { key: "barricade", type: "barricade", name: "Barricade", hint: "Closes lanes. Drag along the road to set its length" },
    { key: "median_barrier", type: "median_barrier", name: "Median barrier", hint: "Blocks right turns and U-turns across the median. Drag along the road" },
    { key: "kerb_railing", type: "kerb_railing", name: "Kerb railing", hint: "Pedestrian railing along the kerb. Drag along the road" },
    { key: "lane_divider", type: "lane_divider", name: "Lane divider", hint: "Painted line, bollards or a concrete strip between two lanes: no lane changes across it. Tap a lane line or drag along the road" },
  ] },
  { cat: "Signs", items: [
    { key: "speed_breaker", type: "speed_breaker", name: "Speed breaker", hint: "Hump across the lanes: vehicles slow down" },
  ] },
];
export const itemByKey = (key) => CATALOGUE.flatMap((c) => c.items).find((i) => i.key === key) || null;
export const TYPE_NAMES = { bus_stop: "Bus stop", barricade: "Barricade", median_barrier: "Median barrier", kerb_railing: "Kerb railing", speed_breaker: "Speed breaker", lane_divider: "Lane divider" };
export const isStretch = (type) => type === "barricade" || type === "median_barrier" || type === "kerb_railing" || type === "lane_divider";
export const objectName = (o) => (o.type === "bus_stop" && o.stop_kind === "bay" ? "Bus bay" : TYPE_NAMES[o.type] || o.type);

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const armOf = (geometry, id) => (geometry && geometry.arms ? geometry.arms.find((a) => a.id === id) : null);
const nLanes = (arm, side) => (side === "exit" ? arm.nExit : arm.nEntry);

/** Footprint length (m) along the road of an object. */
export function footprintLength(o) {
  if (o.type === "bus_stop") return o.stop_kind === "bay" ? STOP_LEN_BAY : STOP_LEN_KERBSIDE;
  if (o.type === "speed_breaker") return SPEED_BREAKER_LEN;
  return Math.max(0, Number(o.length_m) || 0);
}
/** [s0, s1] metres from the mouth that the object occupies. */
export function objectExtent(o) {
  const s = Number(o.s_m) || 0;
  if (o.type === "bus_stop" || o.type === "speed_breaker") { const h = footprintLength(o) / 2; return [s - h, s + h]; }
  return [s, s + footprintLength(o)];
}

/** Lateral offset (+ = inbound side of the road line) of lane `i` on `side`. */
export function laneOffset(arm, side, i) { return side === "exit" ? exitOffset(arm, i) : entryOffset(arm, i); }
/** Lateral offset of lane line `line` (v0.12): the line between lane `line - 1` and lane `line` of `side` (0 = kerbside lane). */
export function laneLineOffset(arm, side, line) { return (laneOffset(arm, side, line - 1) + laneOffset(arm, side, line)) / 2; }
/**
 * Where a lane divider really exists (v0.12): the parts of [s0, s1] (m from the mouth) where BOTH lanes either side of the line exist, given the
 * road's v0.11 lane changes. -> { runs: [[a, b], ...], clipped: boolean }. The kerbside lane of the pair is slot n0 - line (slots count from the centre line).
 */
export function dividerRuns(arm, side, line, s0, s1) {
  const p = arm && arm.profile ? (side === "exit" ? arm.profile.out : arm.profile.in) : null;
  if (!p || p.trivial) return { runs: [[s0, s1]], clipped: false };
  const slot = nLanes(arm, side) - line, len = Math.max(arm.length || s1, s1);
  const runs = [];
  for (const [a, b] of slotRuns(p, slot, len)) {
    const lo = Math.max(a, s0), hi = Math.min(b, s1);
    if (hi - lo > 0.5) runs.push([lo, hi]);
  }
  const total = runs.reduce((t, r) => t + r[1] - r[0], 0);
  return { runs, clipped: total < s1 - s0 - 0.75 };
}
/** Lateral offset of the kerb on `side`. */
export const kerbOffset = (arm, side) => (side === "exit" ? -arm.kerbMinus : arm.kerbPlus);
/** Lateral extent [lo, hi] of a set of lanes on a side. */
export function laneBand(arm, side, lanes) {
  const w = arm.laneWidth;
  let lo = Infinity, hi = -Infinity;
  for (const i of lanes) { const o = laneOffset(arm, side, i); lo = Math.min(lo, o - w / 2); hi = Math.max(hi, o + w / 2); }
  return [lo, hi];
}
/** Lateral extent of the whole carriageway half on a side. */
function sideBand(arm, side) {
  const n = nLanes(arm, side);
  return laneBand(arm, side, Array.from({ length: Math.max(1, n) }, (_, i) => i));
}

function polyBand(arm, S0, S1, lo, hi) {
  return [...armLine(arm, S0, S1, lo), ...armLine(arm, S0, S1, hi).reverse()];
}
function headingAt(arm, S) {
  const a = armPoint(arm, S - 0.5, 0), b = armPoint(arm, S + 0.5, 0);
  return Math.atan2(b[1] - a[1], b[0] - a[0]);
}
/** Is the kerb line straight (no bend tighter than ~120 m radius) between S0 and S1 (distances from the junction centre)? */
export function isStraight(arm, S0, S1) {
  const ax = arm._ax;
  if (!ax) return true;
  for (let i = 0; i < ax.S.length; i++) if (ax.S[i] >= S0 - 6 && ax.S[i] <= S1 + 6 && Math.abs(ax.kap[i]) > STRAIGHT_KAPPA) return false;
  return true;
}

/**
 * Geometry of a placed object, in metres. Returns null when the road is missing from `geometry`.
 * See the header comment for the fields. Never throws on out-of-range positions (use canPlace for validity).
 */
export function placementShape(geometry, obj) {
  const arm = armOf(geometry, obj.road);
  if (!arm) return null;
  const side = obj.side === "exit" ? "exit" : "entry";
  const D = arm.stopDist;
  const [e0, e1] = objectExtent(obj);
  const S0 = D + e0, S1 = D + e1, Sc = (S0 + S1) / 2;
  const forward = side === "exit" ? 1 : -1;
  const out = { kind: obj.type, type: obj.type, id: obj.id, roadId: obj.road, side, s0: e0, s1: e1, forward, bay: false, stopKind: null,
    lanes: [], path: [], travelPath: [], polygon: [], length: e1 - e0, width: 0, centre: null, sCentre: (e0 + e1) / 2 };
  const nl = nLanes(arm, side);
  const w = arm.laneWidth;
  const finish = (path, lo, hi) => {
    out.path = path;
    out.travelPath = forward > 0 ? path : path.slice().reverse();
    out.width = hi - lo;
    const c = armPoint(arm, Sc, (lo + hi) / 2);
    out.centre = { x: c[0], y: c[1], angle: headingAt(arm, Sc) };
    return out;
  };
  switch (obj.type) {
    case "bus_stop": {
      const bay = obj.stop_kind === "bay";
      out.bay = bay; out.stopKind = bay ? "bay" : "kerbside"; out.lanes = nl > 0 ? [0] : [];
      const [lo, hi] = laneBand(arm, side, [0]);
      const sg = side === "exit" ? -1 : 1;   // outward (away from the carriageway) lateral direction at the kerb
      const kerb = kerbOffset(arm, side);
      out.kerb = kerb; out.outward = sg;
      out.sStop = obj.s_m;
      // the stopping box on the kerbside lane: where a bus pulls up (centred on s_m)
      const boxHalf = 6.5;
      out.box = polyBand(arm, D + obj.s_m - boxHalf, D + obj.s_m + boxHalf, lo, hi);
      out.boxPath = armLine(arm, D + obj.s_m - boxHalf, D + obj.s_m + boxHalf, (lo + hi) / 2);
      out.boxMid = armPoint(arm, D + obj.s_m, (lo + hi) / 2);
      const shelter = armPoint(arm, D + obj.s_m, kerb + sg * (bay ? BAY_DEPTH + 1.2 : 1.1));
      out.shelter = { x: shelter[0], y: shelter[1], angle: headingAt(arm, D + obj.s_m), outward: sg };
      if (bay) {
        const L = STOP_LEN_BAY, t = BAY_TAPER, a = D + obj.s_m - L / 2, b = D + obj.s_m + L / 2;
        const k0 = kerb, k1 = kerb + sg * BAY_DEPTH;
        // lay-by indentation: tapers at both ends, straight pocket between
        const edge = [armPoint(arm, a, k0), armPoint(arm, a + t, k1), ...armLine(arm, a + t, b - t, k1).slice(1), armPoint(arm, b - t, k1), armPoint(arm, b, k0)];
        out.bayPolygon = [...edge, ...armLine(arm, a, b, k0).reverse().slice(1)];
        out.bayEdge = edge;
        out.boxPath = armLine(arm, D + obj.s_m - boxHalf, D + obj.s_m + boxHalf, kerb + sg * BAY_DEPTH * 0.5);
        out.boxMid = armPoint(arm, D + obj.s_m, kerb + sg * BAY_DEPTH * 0.5);
        out.box = polyBand(arm, D + obj.s_m - boxHalf, D + obj.s_m + boxHalf, Math.min(k0, k1), Math.max(k0, k1));
      }
      out.polygon = polyBand(arm, S0, S1, lo, hi);
      return finish(armLine(arm, S0, S1, (lo + hi) / 2), lo, hi);
    }
    case "speed_breaker": {
      out.lanes = Array.from({ length: nl }, (_, i) => i);
      const [lo, hi] = nl > 0 ? sideBand(arm, side) : [0, 0];
      out.zone = [obj.s_m - SPEED_BREAKER_ZONE, obj.s_m + SPEED_BREAKER_ZONE];
      out.speedKmh = Number(obj.speed_kmh) || 15;
      out.across = [armPoint(arm, D + obj.s_m, lo), armPoint(arm, D + obj.s_m, hi)];
      out.polygon = polyBand(arm, S0, S1, lo, hi);
      return finish(armLine(arm, S0, S1, (lo + hi) / 2), lo, hi);
    }
    case "barricade": {
      const lanes = [...new Set((obj.lanes || []).map(Number))].filter((i) => Number.isInteger(i) && i >= 0 && i < Math.max(nl, 1)).sort((a, b) => a - b);
      out.lanes = lanes;
      const use = lanes.length ? lanes : [0];
      const [lo, hi] = laneBand(arm, side, use);
      out.lanePaths = Object.fromEntries(use.map((i) => [i, armLine(arm, S0, S1, laneOffset(arm, side, i))]));
      out.polygon = polyBand(arm, S0, S1, lo, hi);
      // taper of cones in the approach to the closure (upstream = larger s on the entry side, smaller s on the exit side)
      const up = forward > 0 ? S0 - BARRICADE_TAPER : S1 + BARRICADE_TAPER;
      const from = forward > 0 ? S0 : S1;
      const Su = forward > 0 ? Math.max(D, up) : up;
      const frac = Math.abs(Su - from) / BARRICADE_TAPER;
      const mid = (lo + hi) / 2;
      const upLo = mid + (lo - mid) * (1 - frac), upHi = mid + (hi - mid) * (1 - frac);
      out.taper = [[armPoint(arm, Su, upLo), armPoint(arm, from, lo)], [armPoint(arm, Su, upHi), armPoint(arm, from, hi)]];
      out.closedPath = armLine(arm, S0, S1, (lo + hi) / 2);
      out.openLanes = Math.max(0, nl - lanes.length);
      return finish(armLine(arm, S0, S1, (lo + hi) / 2), lo, hi);
    }
    case "median_barrier": {
      out.lanes = [];
      out.polygon = polyBand(arm, S0, S1, -0.3, 0.3);
      return finish(armLine(arm, S0, S1, 0), -0.3, 0.3);
    }
    case "kerb_railing": {
      out.lanes = [];
      const sg = side === "exit" ? -1 : 1, off = kerbOffset(arm, side) + sg * 0.25;
      out.polygon = polyBand(arm, S0, S1, off - 0.12, off + 0.12);
      return finish(armLine(arm, S0, S1, off), off - 0.12, off + 0.12);
    }
    case "lane_divider": {
      const line = clamp(Math.round(Number(obj.lane_line) || 1), 1, Math.max(1, nl - 1));
      out.lanes = []; out.laneLine = line; out.style = O_STYLE(obj);
      const off = nl >= 2 ? laneLineOffset(arm, side, line) : laneOffset(arm, side, 0);
      const dr = nl >= 2 ? dividerRuns(arm, side, line, e0, e1) : { runs: [], clipped: false };
      out.runs = dr.runs; out.clipped = dr.clipped;
      out.runPaths = dr.runs.map(([a, b]) => armLine(arm, D + a, D + b, off));
      out.offset = off;
      out.polygon = polyBand(arm, S0, S1, off - 0.35, off + 0.35);
      return finish(armLine(arm, S0, S1, off), off - 0.35, off + 0.35);
    }
    default:
      return null;
  }
}
const O_STYLE = (o) => (DIVIDER_STYLES.includes(o.divider_style) ? o.divider_style : "painted");

/** Yellow chevron cells of a speed breaker as polygons (the rest of the footprint is black): one V per lane, apex towards the oncoming traffic. */
export function speedBreakerStripes(geometry, sh) {
  const arm = armOf(geometry, sh.roadId);
  if (!arm || sh.kind !== "speed_breaker") return [];
  const D = arm.stopDist, S0 = D + sh.s0, S1 = D + sh.s1, cell = 0.9, dir = sh.forward < 0 ? 1 : -1;
  const out = [];
  for (const ln of sh.lanes) {
    const centre = laneOffset(arm, sh.side, ln), v0 = centre - arm.laneWidth / 2, v1 = centre + arm.laneWidth / 2;
    const f = (q) => -dir * Math.abs(q - centre) * 1.25;
    for (let v = v0, k = 0; v < v1 - 1e-6; v += cell, k++) {
      if (k % 2) continue;
      const b = Math.min(v1, v + cell);
      out.push([armPoint(arm, S0 + f(v) - 1, v), armPoint(arm, S1 + f(v) + 1, v), armPoint(arm, S1 + f(b) + 1, b), armPoint(arm, S0 + f(b) - 1, b)]);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ validity */
const overlap = (a, b, gap = 0) => a[0] < b[1] + gap && b[0] < a[1] + gap;
const sameSide = (a, b) => a.road === b.road && (a.side || "entry") === (b.side || "entry");

/** Another placed object that clashes with `obj` (same road, overlapping), or null. */
function clash(scenario, obj, ignoreId) {
  const mine = objectExtent(obj);
  for (const o of scenario.objects || []) {
    if (o.id === obj.id || o.id === ignoreId || o.road !== obj.road) continue;
    const theirs = objectExtent(o);
    const mt = obj.type, ot = o.type;
    if (mt === "bus_stop" && ot === "bus_stop" && sameSide(o, obj) && overlap(mine, theirs, 2)) return "Overlaps another bus stop";
    if (mt === "barricade" && ot === "barricade" && sameSide(o, obj) && overlap(mine, theirs) && (o.lanes || []).some((l) => (obj.lanes || []).includes(l))) return "Overlaps another barricade";
    if (mt === "median_barrier" && ot === "median_barrier" && overlap(mine, theirs)) return "Overlaps another median barrier";
    if (mt === "kerb_railing" && ot === "kerb_railing" && sameSide(o, obj) && overlap(mine, theirs)) return "Overlaps another kerb railing";
    if (mt === "speed_breaker" && ot === "speed_breaker" && sameSide(o, obj) && overlap(mine, theirs, 8)) return "Too close to another speed breaker";
    if (mt === "lane_divider" && ot === "lane_divider" && sameSide(o, obj) && o.lane_line === obj.lane_line && overlap(mine, theirs)) return "Overlaps another divider on this lane line";
    if (mt === "bus_stop" && ot === "kerb_railing" && sameSide(o, obj) && overlap(mine, theirs)) return "A kerb railing is in the way";
    if (mt === "kerb_railing" && ot === "bus_stop" && sameSide(o, obj) && overlap(mine, theirs)) return "A bus stop is in the way";
  }
  return null;
}

/**
 * Can `obj` be placed? -> { ok, reason }. `reason` is a short sentence when not ok (shown as the ghost tooltip).
 * opts.ignoreId: an object id to leave out of the clash check (the object being moved).
 */
export function canPlace(scenario, geometry, obj, opts = {}) {
  const arm = armOf(geometry, obj && obj.road);
  const bad = (reason) => ({ ok: false, reason });
  if (!obj || !OBJECT_TYPES.includes(obj.type)) return bad("Unknown object");
  if (!arm) return bad("Move onto a road");
  const side = obj.side === "exit" ? "exit" : "entry";
  const nl = nLanes(arm, side);
  if (nl < 1) return bad(side === "exit" ? "This road has no outbound lanes" : "This road has no inbound lanes");
  const [e0, e1] = objectExtent(obj);
  if (e0 < MIN_S) return bad("Inside the junction");
  if (e1 > arm.length + 0.001) return bad("Beyond the end of the road");
  if (isStretch(obj.type) && footprintLength(obj) < MIN_STRETCH) return bad(`Needs at least ${MIN_STRETCH} m`);
  if (isStretch(obj.type) && footprintLength(obj) > MAX_STRETCH) return bad(`At most ${MAX_STRETCH} m`);
  const D = arm.stopDist;
  switch (obj.type) {
    case "bus_stop":
      if (!isStraight(arm, D + e0, D + e1)) return bad(obj.stop_kind === "bay" ? "Bus bays need 30 m of straight kerb" : "Bus stops need straight kerb");
      if (obj.stop_kind === "bay" && arm.role === "service") return bad("Bus bays go on the main road");
      if (obj.buses_per_hour != null && !(obj.buses_per_hour >= 0)) return bad("Buses per hour must be 0 or more");
      break;
    case "barricade": {
      const lanes = obj.lanes || [];
      if (!lanes.length) return bad("Pick at least one lane");
      if (lanes.some((i) => !Number.isInteger(i) || i < 0 || i >= nl)) return bad("That lane does not exist here");
      if (new Set(lanes).size >= nl) return bad("Leave at least one lane open");
      break;
    }
    case "median_barrier":
      if (arm.oneWay !== "both") return bad("Needs a two-way road with a median");
      break;
    case "lane_divider":
      if (nl < 2) return bad("Needs two or more lanes in this direction");
      if (!Number.isInteger(obj.lane_line) || obj.lane_line < 1 || obj.lane_line > nl - 1) return bad("That lane line does not exist here");
      break;
    default:
      break;
  }
  const c = clash(scenario, obj, opts.ignoreId);
  if (c) return bad(c);
  return { ok: true, reason: "" };
}

/* ------------------------------------------------------------------ snapping (cursor to road) */
/**
 * Where is world point (x, y) relative to road `arm`? -> { S, s, lat, out }.
 *   S = distance from the junction centre along the road, s = S - stopDist (metres from the mouth),
 *   lat = lateral offset (+ = inbound side), out = metres outside the carriageway (0 when on it).
 */
export function projectToRoad(arm, x, y) {
  const rx = x - arm.off[0], ry = y - arm.off[1];
  let S = rx * arm.u[0] + ry * arm.u[1], lat = rx * arm.p[0] + ry * arm.p[1];
  if (arm._ax && S > arm.stopDist) {
    const r = projectOnPolyline(arm._ax.pts, x, y);
    if (r.s > 0.01) { S = arm._ax.S[0] + r.s; lat = -r.d; }
  }
  const half = lat >= 0 ? arm.kerbPlus : arm.kerbMinus;
  let out = Math.max(0, Math.abs(lat) - half);
  if (S < 0) out += -S;
  return { S, s: S - arm.stopDist, lat, out };
}

/** Nearest road to a world point: { arm, S, s, lat, out, side, lane } or null when none within `maxOut` metres of a carriageway. */
export function snapToRoad(geometry, x, y, { maxOut = 12 } = {}) {
  let best = null;
  for (const arm of geometry.arms) {
    const r = projectToRoad(arm, x, y);
    const score = r.out + Math.abs(r.lat) * 1e-3;
    if (!best || score < best.score) best = { arm, ...r, score };
  }
  if (!best || best.out > maxOut) return null;
  const arm = best.arm;
  const side = arm.oneWay === "entry" ? "entry" : arm.oneWay === "exit" ? "exit" : best.lat >= 0 ? "entry" : "exit";
  const n = nLanes(arm, side);
  let lane = 0, bd = Infinity;
  for (let i = 0; i < n; i++) { const d = Math.abs(laneOffset(arm, side, i) - best.lat); if (d < bd) { bd = d; lane = i; } }
  return { arm, S: best.S, s: best.s, lat: best.lat, out: best.out, side, lane };
}

export function nextObjectId(scenario, prefix = "ob") {
  const ids = new Set((scenario.objects || []).map((o) => o.id));
  for (let n = 1; n < 1000; n++) if (!ids.has(`${prefix}${n}`)) return `${prefix}${n}`;
  return `${prefix}${Date.now() % 100000}`;
}
const ID_PREFIX = { bus_stop: "bs", barricade: "bar", median_barrier: "mb", kerb_railing: "kr", speed_breaker: "sb", lane_divider: "ld" };

/** A new object with every field defaulted (the shape the Python model expects). `item` is a CATALOGUE item or { type, stop_kind }. */
export function newObject(scenario, item, fields = {}) {
  const type = item.type;
  const o = { id: nextObjectId(scenario, item.stop_kind === "bay" ? "bay" : ID_PREFIX[type]), type, road: "", side: "entry", s_m: 25, length_m: 0, lanes: [] };
  if (type === "bus_stop") Object.assign(o, { stop_kind: item.stop_kind === "bay" ? "bay" : "kerbside", buses_per_hour: null,
    stop_share: { bus: 1.0, auto: 0.2, taxi: 0.15, car: 0.05, two_wheeler: 0.02 }, dwell_s: { bus: 30, auto: 15, taxi: 20, car: 20, two_wheeler: 8 } });
  if (type === "barricade") Object.assign(o, { lanes: [0], length_m: DEFAULT_LENGTH.barricade });
  if (type === "median_barrier") o.length_m = DEFAULT_LENGTH.median_barrier;
  if (type === "kerb_railing") o.length_m = DEFAULT_LENGTH.kerb_railing;
  if (type === "speed_breaker") o.speed_kmh = 15;
  if (type === "lane_divider") Object.assign(o, { length_m: DEFAULT_LENGTH.lane_divider, s_m: DIVIDER_START, lane_line: 1, divider_style: "painted" });
  return Object.assign(o, fields);
}

/**
 * Snap a palette item to the cursor. `item` is a CATALOGUE item (plus optional `laneCount` for barricades),
 * (x, y) the cursor in metres. -> { obj, ok, reason, point, snap } where obj is null when the cursor is not near any road
 * (then `reason` says so and `point` is the cursor). Always returns the best candidate so the ghost can be drawn red.
 */
export function snapPlacement(scenario, geometry, item, x, y, opts = {}) {
  const snap = geometry ? snapToRoad(geometry, x, y, opts) : null;
  if (!snap) return { obj: null, ok: false, reason: "Move onto a road", point: [x, y], snap: null };
  const arm = snap.arm, type = item.type;
  const side = type === "median_barrier" ? "entry" : snap.side;
  const s = Math.round(snap.s);
  const fields = { road: arm.id, side };
  fields.s_m = Math.max(0, s);
  if (type === "lane_divider") {   // v0.12: a tap picks the nearest internal lane line; the divider starts 10 m from the mouth and runs 60 m (less on a short road)
    const n = nLanes(arm, side);
    let best = 1, bd = Infinity;
    for (let k = 1; k < n; k++) { const d = Math.abs(laneLineOffset(arm, side, k) - snap.lat); if (d < bd) { bd = d; best = k; } }
    fields.lane_line = best;
    fields.s_m = DIVIDER_START;
    fields.length_m = Math.max(MIN_STRETCH, Math.min(DEFAULT_LENGTH.lane_divider, Math.floor(arm.length - DIVIDER_START)));
  }
  if (type === "barricade") {
    const n = nLanes(arm, side);
    fields.lanes = Array.from({ length: clamp(Math.round(item.laneCount || 1), 1, Math.max(1, n)) }, (_, i) => i);
  }
  const obj = newObject(scenario, item, { ...fields, ...(opts.fields || {}) });
  const v = canPlace(scenario, geometry, obj, opts);
  return { obj, ok: v.ok, reason: v.reason, point: [x, y], snap };
}

/**
 * Click-drag stretch of a stretch object (barricade / median barrier / kerb railing) from the press point (ax, ay) to the cursor (x, y).
 * Both points are projected onto the road of `base` (the object picked at press time). -> { obj, ok, reason }.
 */
export function stretchObject(scenario, geometry, base, ax, ay, x, y, opts = {}) {
  const arm = armOf(geometry, base.road);
  if (!arm) return { obj: base, ok: false, reason: "Move onto a road" };
  const a = projectToRoad(arm, ax, ay), b = projectToRoad(arm, x, y);
  const lo = Math.round(Math.min(a.s, b.s)), hi = Math.round(Math.max(a.s, b.s));
  const obj = { ...base, s_m: Math.max(0, lo), length_m: clamp(hi - Math.max(0, lo), 0, MAX_STRETCH) };
  if (obj.type === "lane_divider") obj.s_m = Math.max(MIN_S, obj.s_m);
  if (obj.length_m < MIN_STRETCH) obj.length_m = base.length_m && !opts.drag ? base.length_m : Math.max(obj.length_m, MIN_STRETCH);
  const v = canPlace(scenario, geometry, obj, opts);
  return { obj, ok: v.ok, reason: v.reason };
}

/** Move an existing object along its road so that it is centred (or starts) under world point (x, y), keeping its grab offset `grab` (m). */
export function moveAlong(scenario, geometry, obj, x, y, grab = 0) {
  const arm = armOf(geometry, obj.road);
  if (!arm) return { obj, ok: false, reason: "Move onto a road" };
  const r = projectToRoad(arm, x, y);
  const next = { ...obj, s_m: Math.max(0, Math.round(r.s - grab)) };
  const v = canPlace(scenario, geometry, next, { ignoreId: obj.id });
  return { obj: next, ok: v.ok, reason: v.reason };
}

/** Which placed object is under world point (x, y)? Topmost (last) first. `pad` metres of slack around thin objects. */
export function hitObject(geometry, scenario, x, y, pad = 1.2) {
  const list = scenario.objects || [];
  for (let k = list.length - 1; k >= 0; k--) {
    const sh = placementShape(geometry, list[k]);
    if (!sh) continue;
    const poly = sh.bayPolygon && inPoly(sh.bayPolygon, x, y) ? sh.bayPolygon : sh.polygon;
    if (inPoly(poly, x, y)) return list[k];
    if (sh.shelter && Math.hypot(sh.shelter.x - x, sh.shelter.y - y) < 1.8 + pad) return list[k];
    if (distToPath(sh.path, x, y) <= Math.max(pad, sh.width / 2)) return list[k];
  }
  return null;
}
function inPoly(poly, x, y) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}
function distToPath(path, x, y) {
  let best = Infinity;
  for (let i = 0; i < path.length - 1; i++) {
    const [ax, ay] = path[i], [bx, by] = path[i + 1];
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const t = l2 < 1e-12 ? 0 : clamp(((x - ax) * dx + (y - ay) * dy) / l2, 0, 1);
    best = Math.min(best, Math.hypot(x - (ax + dx * t), y - (ay + dy * t)));
  }
  return best;
}

/** A one-line description of an object for lists and tooltips ("Bus stop on N, 25 m from the stop line"). */
export function describeObject(o) {
  const where = `${o.road}${o.type === "median_barrier" ? "" : o.side === "exit" ? " (outbound)" : ""}`;
  const pos = isStretch(o.type) ? `${Math.round(o.s_m)} to ${Math.round(o.s_m + (o.length_m || 0))} m` : `${Math.round(o.s_m)} m`;
  return `${objectName(o)} on ${where}, ${pos} from the stop line`;
}
