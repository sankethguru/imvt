// IMVT microsimulation engine. Pure (no DOM), deterministic for a given seed. See docs/SPEC-visuals.md.
//
// Model summary
//  * Poisson arrivals per movement (seeded per movement so baseline/proposed share the same arrival stream
//    for unchanged movements), mixed Indian traffic, IDM car following.
//  * Vehicles live on one lane of their movement's path; leaders are found per entry lane / exit lane list (sorted by
//    position, O(1) amortised) and by a short heading-aligned cone test for vehicles inside the junction box.
//  * Two-wheelers and bicycles carry a lateral offset and filter past stopped traffic when there is lateral room.
//  * Junction conflicts use a reservation rule: a vehicle may cross its stop line ("be granted") only when, for every
//    conflict zone on its path, no committed vehicle is predicted within the time window (about 1.5-2 s).
//  * Live-tunable: sim.setDemandScale(x), sim.setTwoWheelerShare(f|null) take effect from the next arrival.
//  * Lane discipline d = scenario.lane_discipline (sim.setLaneDiscipline(x), live): d = 1 is the lane-based model above.
//    d < 1 gives every vehicle a continuous lateral position across the whole inbound carriageway of its approach
//    (carriageway coordinate c = lane centre + lateral offset, longitudinal coordinate u along the arm axis polyline).
//    About every 0.5 s a vehicle scores ~8 candidate lateral positions (free gap ahead, lateral-move cost, pull to lane
//    centres and to its turn side, both weighted by d) and drifts to the best one at <= 1.5 m/s (2W) / 0.8 m/s, only
//    through corridors with no vehicle alongside (reserved lateral intervals, cut-in gap rules). Leaders are found by
//    lateral overlap in a per-approach list sorted by u. Past the stop line the offset relaxes toward the exit lane while
//    a world-space rectangle test keeps neighbours from touching. At d < 0.3 two-wheelers may sit 1.2 m past the line.
//  * v0.9: free left (Approach.free_left) = no slip road: the left movement takes the normal corner path from the kerbside lane, ignores the signal
//    (sig "none") and gives way through the conflict reservation (rank 0.5, below every other movement); a through vehicle stopped at red in the same
//    lane is its leader. kerb_lane_left_only keeps other movements out of lane 0 (geom.js lane assignment; in chaos mode a forbidden lateral band).
//    Speed limits: Approach.speed_kmh per road; a vehicle's desired speed = personal factor (0.9-1.1) x min(limit, class cap, class urban speed scaled with
//    the limit); turns are capped at ~23 km/h in the box. Spawn backlog: arrivals that cannot enter wait in a virtual queue per movement ("waiting").
//    Hot paths: spatial hash of box / exit vehicles, per-movement active lists for the reservation rule, no per-step allocation.
//  * Built objects (scenario.objects, v0.7, geometry from objects.js; see docs/SPEC-v07.md):
//      bus_stop      each arriving vehicle stops with probability stop_share[class] for ~dwell_s[class] (deterministic hash of the
//                    arrival, so seeds stay reproducible). Kerbside: it halts in the stop box of the kerbside lane (lane blocked, hazard
//                    lights on); followers wait, change lane (d = 1) or squeeze past laterally (d < 1). Bay: it drifts sideways into
//                    the lay-by (out of the lane lists) and rejoins only when the kerbside lane has a gap (merge yield).
//      barricade     closed lanes over [s, s + length]: vehicles in them look for a gap in the neighbouring open lane from 45 m
//                    upstream of the closure (a 30 m cone taper) and stop at the barricade if they cannot merge (d = 1: lane changes;
//                    d < 1: the closed band grows through the taper and the lateral model keeps vehicles out of it).
//      median_barrier  right turns and U-turns from that road, and right turns into it, are not simulated (sim.banned).
//      speed_breaker   speed cap over +/-10 m (baked into each movement's speed profile with anticipatory braking).
//      lane_divider  (v0.12, entry side) no lane change across the line between two lanes over [s, s + length] (clipped to where both lanes exist). Bollards and
//                    concrete block every vehicle; painted is advisory: each vehicle decides at spawn (hash of the arrival) whether it respects it, with
//                    probability = lane discipline (1 in lane mode). Lane mode: voluntary lane changes across the line are skipped (a merge out of an
//                    ending lane is never blocked, so nobody gets stuck). Chaos mode: the line is a wall in the lateral model for respecting vehicles inside
//                    the stretch, and from 30 m upstream they prefer the side of the line their turn needs. sim.dividerStats() counts crossings.
//    sim.objectStats() reports seen / flagged / stopped counts per stop and class (used by the tests).
//  * v0.10: bus lane (Approach.bus_lane, signal control only) = the kerbside entry lane (lane 0) between `end_m` and `start_m` metres before the
//    stop line (start_m null = the whole road). Buses (through and left) queue in it; every other vehicle decides at spawn (hash of the arrival, so seeds
//    stay reproducible) whether it obeys (probability = compliance): an obeying vehicle stays out of lane 0 until the last `end_m` (the setback, where
//    everyone may use it to turn left; in lane mode a compliant left-turner moves across there when there is a gap, else it turns from the next lane);
//    a disobeying one may use lane 0 anywhere. Obeying vehicles skip the road's kerbside bus stops, so a stop in the stretch only holds up buses.
//    Chaos mode: lane 0 is a forbidden band for obeying vehicles in the stretch. Buses obey signals like everyone. sim.stats() adds bus_delay_s / other_delay_s.
//  * Networks (v0.8, network-sim.js drives these hooks; a lone junction never uses them):
//      signalOffset   the signal cycle position is (t - offset) mod cycle.
//      inbound        { armId: { left, through, right, u_turn } }: arms that are link roads. They do not spawn; their vehicles arrive by
//                     sim.inject(plan, vehicle) and pick a movement by these shares (sim.planInbound).
//      sim.setGate(armId, gate)   exit onto a link road: vehicles see the neighbour's tail as a leader through gate.ahead(v) and are handed
//                     over with gate.accept(v, delay) when their front reaches the end of the exit path (the neighbour has no room: they wait).
//      idGen          { next(), release() } shared vehicle ids; onExit(v, delay) is called for vehicles leaving the network.

import * as G from "./geom.js";
import { entryPlan, exitMerges } from "./lane-changes.js";
import { BAY_DEPTH, BAY_TAPER, STOP_LEN_BAY, SPEED_BREAKER_ZONE, BARRICADE_TAPER, laneOffset, kerbOffset, dividerRuns } from "./objects.js";

/** Opacity of drawn lane markings for a lane discipline value: full at >= 0.5, fading to 25% at 0 (nobody follows them). */
export const laneMarkingAlpha = (d) => (d >= 0.5 ? 1 : 0.25 + 1.5 * Math.max(0, d));

export const VEHICLE_TYPES = {
  two_wheeler: { length: 2.0, width: 0.8, vmax: 11, color: "#ff8c1a" },
  auto: { length: 2.6, width: 1.4, vmax: 8.5, color: "#b6d62c" },
  car: { length: 4.3, width: 1.8, vmax: 11, color: "#3b82f6" },
  taxi: { length: 4.3, width: 1.8, vmax: 11, color: "#f5c518" },
  bus: { length: 11, width: 2.5, vmax: 9, color: "#d93636" },
  truck: { length: 9, width: 2.5, vmax: 8.5, color: "#7a5230" },
  bicycle: { length: 1.8, width: 0.6, vmax: 4.5, color: "#14b8a6" },
};

/** Speed caps per vehicle class (km/h): the desired speed on a road is min(road speed limit, class cap), times a personal factor of +-10%. */
export const TYPE_CAP_KMH = { two_wheeler: 90, car: 120, taxi: 120, auto: 50, bus: 80, truck: 70, bicycle: 20 };
export const desiredKmh = (limitKmh, type) => Math.min(Number(limitKmh) || 40, TYPE_CAP_KMH[type] ?? 40);
/** Desired speed (m/s, before the personal factor) of a class on a stretch limited to `lim` m/s: min(limit, class cap), and the class's urban cruising speed
 *  (VEHICLE_TYPES.vmax at 40 km/h: buses, autos and trucks are slower than cars) scaled up in proportion on faster roads. */
const URBAN_V = 11;   // m/s: the cruising speed of a car / two-wheeler in the earlier versions (about 40 km/h)
export const desiredMS = (type, lim) => Math.min(lim, (TYPE_CAP_KMH[type] ?? 40) / 3.6, VEHICLE_TYPES[type].vmax * Math.max(1, lim / URBAN_V));
const TURN_V = 6.5;       // m/s (about 23 km/h): turning vehicles through the junction box
const UTURN_V = 4.5;

// IDM parameters per class: a (m/s2), b (m/s2), T (s), s0 (m)
const DYN = {
  two_wheeler: { a: 2.4, b: 2.5, T: 0.8, s0: 0.8 },
  auto: { a: 1.6, b: 2.0, T: 1.0, s0: 1.2 },
  car: { a: 1.5, b: 2.0, T: 1.2, s0: 1.5 },
  taxi: { a: 1.5, b: 2.0, T: 1.2, s0: 1.5 },
  bus: { a: 0.8, b: 2.0, T: 1.4, s0: 2.0 },
  truck: { a: 0.8, b: 2.0, T: 1.4, s0: 2.0 },
  bicycle: { a: 1.0, b: 2.0, T: 1.0, s0: 0.8 },
};
const A_LAT = 2.3; // comfortable lateral acceleration for curve speed limits
const A_LAT_CORNER = 2.5; // v0.12: turning speed in the box from the kerb-curve radius, v = sqrt(A_LAT_CORNER * R)
const HIST_BIN = 10; // seconds per throughput history bin
const HIST_MAX = 36;

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function hash2(a, b) { // deterministic uniform [0,1) from two integers (per-arrival random numbers that do not touch the arrival streams)
  let h = (Math.imul(a | 0, 374761393) + Math.imul(b | 0, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16; h = Math.imul(h, 2246822519); h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}
const DEF_SHARE = { bus: 1, auto: 0.2, taxi: 0.15, car: 0.05, two_wheeler: 0.02 };
const DEF_DWELL = { bus: 30, auto: 15, taxi: 20, car: 20, two_wheeler: 8 };
const BOX_HALF = 6.5;      // half length of a bus stop's stopping box (objects.js draws the same)
const MERGE_ZONE = 45;     // m upstream of a closure where vehicles in a closed lane start looking for a gap
const EXIT_BLEND_M = 30;     // v0.18.1: the speed limit moves to the neighbour road's over this many metres before a link joint
const FORCE_ZONE = 18;     // m upstream of the closure where a merge accepts small gaps
const LC_RATE = 1.3;       // m/s lateral speed of a lane change (lane-based mode)
const ACT_D = 75;          // m before the stop line from which a vehicle counts for other movements' conflict checks
const PENDING_MAX = 4000;  // virtual entry queue per movement ("waiting to enter"); beyond it arrivals are dropped
const RANK = { through: 3, left: 3, right: 2, u_turn: 1 };
const RING_LAP_TRIG = 28;      // m before its exit at which a strict vehicle still in an inner ring lane goes round once more
const RING_GAP_AHEAD = 1.2;    // s: an entrant must be clear of the conflict point this long before a circulating vehicle arrives (as the v0.12 crossing rule)
const RING_GAP_BEHIND = 1.5;   // s: ... or arrive this long after the circulating vehicle's tail has passed
const TWO_PI = Math.PI * 2;
const wrapPi = (a) => { a %= TWO_PI; return a >= Math.PI ? a - TWO_PI : a < -Math.PI ? a + TWO_PI : a; };
const modTwo = (a) => { a %= TWO_PI; return a < 0 ? a + TWO_PI : a; };

/* ------------------------------ path preparation ------------------------------ */
function resample(path) {
  // uniform 1 m resample with heading
  const n0 = path.length;
  const cum = new Float64Array(n0);
  for (let i = 1; i < n0; i++) cum[i] = cum[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
  const L = cum[n0 - 1];
  const N = Math.max(2, Math.floor(L) + 1);
  const px = new Float64Array(N), py = new Float64Array(N), ph = new Float64Array(N);
  let k = 0;
  for (let i = 0; i < N; i++) {
    const s = Math.min(i, L);
    while (k < n0 - 2 && cum[k + 1] < s) k++;
    const seg = cum[k + 1] - cum[k];
    const t = seg > 1e-9 ? (s - cum[k]) / seg : 0;
    px[i] = path[k][0] + (path[k + 1][0] - path[k][0]) * t;
    py[i] = path[k][1] + (path[k + 1][1] - path[k][1]) * t;
  }
  for (let i = 0; i < N; i++) {
    const a = Math.max(0, i - 1), b = Math.min(N - 1, i + 1);
    ph[i] = Math.atan2(py[b] - py[a], px[b] - px[a]);
  }
  return { px, py, ph, N, L };
}
function angDelta(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return d;
}

/* polyline helpers: geom.js's projectOnPolyline when exported, otherwise this local copy with the same signature (the local one also extends past both ends) */
const cumCache = new WeakMap();
function cumOf(poly) {
  let c = cumCache.get(poly);
  if (!c) {
    c = new Float64Array(poly.length);
    for (let i = 1; i < poly.length; i++) c[i] = c[i - 1] + Math.hypot(poly[i][0] - poly[i - 1][0], poly[i][1] - poly[i - 1][1]);
    cumCache.set(poly, c);
  }
  return c;
}
function projectLocal(poly, x, y) {
  const cum = cumOf(poly);
  let best = Infinity, bs = 0, bd = 0, bi = 0;
  for (let i = 0; i < poly.length - 1; i++) {
    const ax = poly[i][0], ay = poly[i][1], dx = poly[i + 1][0] - ax, dy = poly[i + 1][1] - ay;
    const l2 = dx * dx + dy * dy;
    let t = l2 > 1e-12 ? ((x - ax) * dx + (y - ay) * dy) / l2 : 0;
    const tc = t < 0 ? 0 : t > 1 ? 1 : t;
    const ex = x - (ax + dx * tc), ey = y - (ay + dy * tc);
    const d2 = ex * ex + ey * ey;
    if (d2 < best) {
      best = d2; bi = i;
      const l = Math.sqrt(l2) || 1;
      const ts = Math.min(i === poly.length - 2 ? Infinity : 1, Math.max(i === 0 ? -Infinity : 0, t)); // extend past both ends
      bs = cum[i] + ts * l;
      bd = (dx * (y - ay) - dy * (x - ax)) / l;
    }
  }
  return { s: bs, d: bd, i: bi };
}
const projectOn = (poly, x, y) => (G.projectOnPolyline ? G.projectOnPolyline(poly, x, y) : projectLocal(poly, x, y));
const lastPt = (poly) => poly[poly.length - 1];

/** Penetration depth of two oriented rectangles (centre, heading, length, width): > 0 when they overlap, else minus the gap along the best separating axis. */
function rectPen(ax, ay, ah, al, aw, bx, by, bh, bl, bw) {
  const dx = bx - ax, dy = by - ay;
  const ca = Math.cos(ah), sa = Math.sin(ah), cb = Math.cos(bh), sb = Math.sin(bh);
  let best = Infinity;
  for (let k = 0; k < 4; k++) {
    const ux = k === 0 ? ca : k === 1 ? -sa : k === 2 ? cb : -sb, uy = k === 0 ? sa : k === 1 ? ca : k === 2 ? sb : cb;
    const ra = (al / 2) * Math.abs(ca * ux + sa * uy) + (aw / 2) * Math.abs(-sa * ux + ca * uy);
    const rb = (bl / 2) * Math.abs(cb * ux + sb * uy) + (bw / 2) * Math.abs(-sb * ux + cb * uy);
    const p = ra + rb - Math.abs(dx * ux + dy * uy);
    if (p < best) best = p;
  }
  return best;
}
/** Oriented rectangles overlap by more than `m` metres? (separating-axis test; negative m demands a gap) */
function rectsOverlap(ax, ay, ah, al, aw, bx, by, bh, bl, bw, m) {
  const dx = bx - ax, dy = by - ay, rr = (al + aw + bl + bw) / 2 + 0.3;   // bounding circles apart: no overlap (m >= -0.3 in every use)
  if (dx * dx + dy * dy > rr * rr) return false;
  return rectPen(ax, ay, ah, al, aw, bx, by, bh, bl, bw) > m;
}

function sampleAt(m, s, out) {
  const { px, py, ph, N } = m;
  if (s <= 0) {
    out.x = px[0] + Math.cos(ph[0]) * s; out.y = py[0] + Math.sin(ph[0]) * s; out.angle = ph[0]; return;
  }
  const last = N - 1;
  if (s >= last) {
    const e = s - last;
    out.x = px[last] + Math.cos(ph[last]) * e; out.y = py[last] + Math.sin(ph[last]) * e; out.angle = ph[last]; return;
  }
  const i = s | 0, t = s - i;
  out.x = px[i] + (px[i + 1] - px[i]) * t;
  out.y = py[i] + (py[i + 1] - py[i]) * t;
  out.angle = ph[i] + angDelta(ph[i + 1], ph[i]) * t;
}

/* ------------------------------------ engine ------------------------------------ */
export function createSim(scenario, geometry, { seed = 1, timing = null, demandScale = 1, twShare = null, laneDiscipline = null, signalOffset: signalOffset0 = 0, inbound = null, idGen = null, onExit = null } = {}) {
  let signalOffset = Number(signalOffset0) || 0;
  let disc = Math.max(0, Math.min(1, laneDiscipline ?? scenario.lane_discipline ?? 1));
  const ctrl = scenario.control || { type: "signal", phases: [] };
  const armById = new Map(geometry.arms.map((a) => [a.id, a]));

  /* ---- movements ---- */
  const volByKey = new Map();
  for (const mv of scenario.movements || []) {
    if (mv.allowed !== false) volByKey.set(`${mv.from_approach}:${mv.turn}`, mv.volume_vph || 0);
  }
  const baseMix = Object.entries(scenario.vehicle_mix && Object.keys(scenario.vehicle_mix).length
    ? scenario.vehicle_mix : { car: 0.5, two_wheeler: 0.5 }).filter(([k]) => VEHICLE_TYPES[k]);

  /* carriageway coordinate of each approach: c = signed lateral offset (left of travel +) from entry lane 0's centre line */
  const armInfo = new Map();
  let lanePlanArms = 0;
  for (const a of geometry.arms) {
    const ref = a.entry && a.entry[0] && a.entry[0].centre;
    if (!ref || ref.length < 2) continue;
    const cl = a.entry.map((e) => (e === a.entry[0] ? 0 : projectOn(ref, e.centre[0][0], e.centre[0][1]).d));
    let cLo = Infinity, cHi = -Infinity;
    a.entry.forEach((e, k) => { cLo = Math.min(cLo, cl[k] - e.width / 2); cHi = Math.max(cHi, cl[k] + e.width / 2); });
    const kerbSide = cl.length > 1 ? Math.sign(cl[0] - cl[cl.length - 1]) || 1 : 1; // lane 0 is the kerbside lane
    const ai0 = { ref, cl, cLo, cHi, kerbSide, leftOnlyBand: a.leftOnly && a.entry.length > 1 ? [cl[0] - a.entry[0].width / 2, cl[0] + a.entry[0].width / 2] : null, plan: null, ord: null, pos: null, nBase: a.entry.length };
    /* v0.11 lane changes: lanes that exist only beyond a change (ids >= the count at the junction) and the runs where a lane is missing */
    const pin = a.profile && a.profile.in;
    if (pin && !pin.trivial && a.entry.length) {
      const plan = entryPlan(pin, a.length), n0 = a.entry.length, w0 = a.entry[0].width;
      const dir = a.u && a.p ? Math.sign(a.p.x * a.u.y - a.p.y * a.u.x) || 1 : kerbSide;   // +1 when the kerb is on the left of travel
      if (n0 > 1 && kerbSide !== dir) ai0.kerbSide = kerbSide; else ai0.kerbSide = dir;
      for (const id of plan.extras) { cl[id] = cl[0] + ai0.kerbSide * (id - n0 + 1) * w0; cLo = Math.min(cLo, cl[id] - w0 / 2); cHi = Math.max(cHi, cl[id] + w0 / 2); }
      ai0.cLo = cLo; ai0.cHi = cHi;
      const ord = []; // kerb side first
      for (let k = plan.count - 1; k >= n0; k--) ord.push(k);
      for (let k = 0; k < n0; k++) ord.push(k);
      ai0.ord = ord; ai0.pos = []; ord.forEach((k, i) => { ai0.pos[k] = i; });
      if (plan.runs.length || plan.extras.length) { ai0.plan = plan; lanePlanArms++; }
    }
    armInfo.set(a.id, ai0);
  }

  /* ---- built objects (scenario.objects) ---- */
  const OBJS = (Array.isArray(scenario.objects) ? scenario.objects : []).filter((o) => o && armById.has(o.road));
  const sideOf = (o) => (o.side === "exit" ? "exit" : "entry");
  const medianRoads = new Set(OBJS.filter((o) => o.type === "median_barrier").map((o) => o.road));
  const isBanned = (gm) => medianRoads.size > 0 && ((medianRoads.has(gm.from) && (gm.turn === "right" || gm.turn === "u_turn")) || (medianRoads.has(gm.to) && gm.turn === "right"));
  const bannedKeys = [];
  const closedExit = new Map(); // exit-side barricades: arm id -> Set of closed exit lane indices
  for (const o of OBJS) if (o.type === "barricade" && sideOf(o) === "exit" && (o.lanes || []).length) {
    let st = closedExit.get(o.road); if (!st) closedExit.set(o.road, (st = new Set())); for (const k of o.lanes) st.add(k);
  }
  const objStats = {};
  const stopObjs = OBJS.filter((o) => o.type === "bus_stop");
  for (const o of stopObjs) objStats[o.id] = { id: o.id, road: o.road, side: sideOf(o), kind: o.stop_kind || "kerbside", seen: {}, flagged: {}, stopped: {}, dwell_s: 0 };
  const shareOf = (o, type) => { const x = o.stop_share && o.stop_share[type]; return Number.isFinite(x) ? x : (DEF_SHARE[type] ?? 0); };
  const dwellOf = (o, type) => { const x = o.dwell_s && o.dwell_s[type]; return Number.isFinite(x) ? x : (DEF_DWELL[type] ?? 15); };
  const hasStops = stopObjs.length > 0;
  const hasClosures0 = OBJS.some((o) => o.type === "barricade" && sideOf(o) === "entry" && (o.lanes || []).length);
  /* bus lanes (v0.10): arm id -> { far, near, comply, band } (metres before the stop line; band = carriageway coordinates of lane 0) */
  const busByArm = new Map();
  for (const arm of geometry.arms) {   // geom.js sets arm.busLane only for a valid bus lane on a signalised road (not with a left-only kerbside lane)
    const bl = arm.busLane, ai = armInfo.get(arm.id);
    if (!bl || !ai || arm.nEntry < 2) continue;
    busByArm.set(arm.id, { far: bl.start == null ? 1e9 : bl.start, near: bl.end, comply: bl.compliance, band: [ai.cl[0] - arm.entry[0].width / 2, ai.cl[0] + arm.entry[0].width / 2] });
  }
  const hasBus = busByArm.size > 0;
  /* ---- v0.12 lane dividers (entry side): arm id -> [{ id, k, soft, wall, runs, near, far }]; runs in metres before the stop line ---- */
  const dvByArm = new Map(), dvStats = {};
  OBJS.forEach((o) => {
    if (o.type !== "lane_divider" || sideOf(o) !== "entry") return;
    const arm = armById.get(o.road), ai = armInfo.get(o.road), n = arm ? arm.nEntry : 0, ln = Math.round(Number(o.lane_line) || 0);
    if (!arm || !ai || n < 2 || ln < 1 || ln > n - 1 || ai.cl[ln - 1] == null || ai.cl[ln] == null) return;
    const { runs } = dividerRuns(arm, "entry", ln, o.s_m, o.s_m + (o.length_m || 0));
    if (!runs.length) return;
    let list = dvByArm.get(o.road); if (!list) dvByArm.set(o.road, (list = []));
    list.push({ id: o.id, k: list.length, soft: o.divider_style === "painted" || !["bollards", "concrete"].includes(o.divider_style), wall: (ai.cl[ln - 1] + ai.cl[ln]) / 2,
      runs, near: Math.min(...runs.map((r) => r[0])), far: Math.max(...runs.map((r) => r[1])) });
    dvStats[o.id] = { id: o.id, road: o.road, style: o.divider_style || "painted", crossings: 0, vehicles: 0, respecting: 0 };
  });
  const hasDividers = dvByArm.size > 0;
  const hasClosures = hasClosures0 || lanePlanArms > 0, needLC = hasClosures || hasStops || hasBus;
  const busOverride = new Map(); // road -> buses per hour (entry-side stop with an explicit buses_per_hour)
  for (const o of stopObjs) if (sideOf(o) === "entry" && o.buses_per_hour != null && !busOverride.has(o.road)) busOverride.set(o.road, Math.max(0, o.buses_per_hour));
  const barricadeBand = (arm, ai, o) => { // carriageway coordinates [lo, hi] of the closed lanes (union)
    let lo = Infinity, hi = -Infinity;
    for (const k of o.lanes) { const e = arm.entry[k]; if (!e || ai.cl[k] == null) continue; lo = Math.min(lo, ai.cl[k] - e.width / 2); hi = Math.max(hi, ai.cl[k] + e.width / 2); }
    return [lo, hi];
  };

  const exitMergeMap = new Map(); // arm id -> { exit lane index: { a, b, to } } (lane changes on the outgoing side)
  for (const arm of geometry.arms) {
    const pout = arm.profile && arm.profile.out;
    if (pout && !pout.trivial && arm.exit && arm.exit.length > 1) { const mg = exitMerges(pout, arm.length); if (Object.keys(mg).length) exitMergeMap.set(arm.id, mg); }
  }
  const movs = [];
  const movByKey = new Map();     // first (largest-share) path of each movement
  const movsByKey = new Map();    // every path (destination) of each movement
  const groups = [];              // one arrival process per movement; each arrival picks a destination path by share
  geometry.movements.forEach((gm) => {
    if (!gm.allowed) return;
    if (isBanned(gm)) { bannedKeys.push(gm.key); return; }
    // one sim movement per destination path (split carriageways / parallel roads); older geometry has a single `path`
    const paths = gm.paths && gm.paths.length ? gm.paths : [{ to: gm.to, share: 1, path: gm.path, stopS: gm.stopS, exitS: gm.exitS }];
    const grp = { vol: volByKey.get(gm.key) || 0, rng: mulberry32((seed * 2654435761 + hashStr(gm.key)) >>> 0), acc: 0, nextE: 0, subs: [], cum: [], from: gm.from, turn: gm.turn, salt: (hashStr(gm.key) ^ Math.imul(seed | 0, 40503)) | 0, n: 0, fixed: null, noBus: busOverride.has(gm.from), noSpawn: !!(inbound && inbound[gm.from]) };
    grp.nextE = -Math.log(1 - grp.rng());
    const shareSum = paths.reduce((a, p) => a + (p.path && p.path.length >= 2 ? p.share ?? 1 : 0), 0) || 1;
    // v0.13: a roundabout path has one variant per ring lane (and a "go round once more" variant of each); only the textbook lane's variant is spawned
    // into, a vehicle moves to the lane it chooses when it is granted entry (and between lanes on the ring)
    const jobs = [];
    for (const gp0 of paths) {
      if (!gp0.path || gp0.path.length < 2) continue;
      if (!gp0.ring || !gp0.ring.lanes.length) { jobs.push({ gp: gp0, spawn: true, rg: null }); continue; }
      const grpR = { ms: [], laps: [] };
      for (const L of gp0.ring.lanes) {
        jobs.push({ gp: { ...gp0, path: L.path, stopS: L.stopS, exitS: L.exitS, turnR: L.turnR, ring: null }, L, spawn: L.lane === gp0.ring.primary, rg: grpR, lap: false });
        if (L.lap) jobs.push({ gp: { ...gp0, path: L.lap.path, stopS: L.lap.stopS, exitS: L.lap.exitS, turnR: L.turnR, ring: null }, L, LL: L.lap, spawn: false, rg: grpR, lap: true });
      }
    }
    for (const job of jobs) {
    const gp = job.gp;
    const g = { ...gm, to: gp.to, path: gp.path, stopS: gp.stopS, exitS: gp.exitS };
    g.exitLane = gp.exitLane ?? gm.exitLane;
    if (gp.lanes && gp.lanes.length) { g.lanes = gp.lanes; g.entryLane = gp.entryLane ?? gp.lanes[0]; }   // v0.18.1: a split point sends the ramp path from the deceleration lane
    const rs = resample(g.path);
    const arm = armById.get(g.from), toArm = armById.get(g.to);
    const m = {
      idx: movs.length, key: g.key, pathKey: `${g.key}>${g.to}`, from: g.from, to: g.to, turn: g.turn, gradeSep: !!g.gradeSeparated, freeLeft: !!g.freeLeft,
      share: job.spawn ? (gp.share ?? 1) / shareSum : 0, grp,
      px: rs.px, py: rs.py, ph: rs.ph, N: rs.N, L: rs.L,
      stopS: Math.min(rs.L, Math.max(0, g.stopS ?? 0)), exitS: Math.min(rs.L, Math.max(0, g.exitS ?? rs.L)),
      rank: ctrl.type === "roundabout" ? 0 : g.freeLeft ? 0.5 : (RANK[g.turn] ?? 1),   // a free left (no signal) gives way to every conflicting movement
      vol: job.spawn ? grp.vol * ((gp.share ?? 1) / shareSum) : 0,
      pending: [], pendHead: 0, phases: [], sig: "none", zones: [], lanes: [],
      exitKey: null, vlim: null, byVeh: [], active: [],
    };
    if (job.spawn) grp.subs.push(m);
    if (job.rg) {   // ring-lane variant: the ring part of the path runs [sA, sB], at angle phiA + (s - sA) / r
      const Lr = job.lap ? job.LL : job.L, sA = job.lap ? 0 : Lr.sCin;
      m.rg = { k: job.L.lane, r: job.L.r, sA, sB: Math.min(m.L, Lr.sCout), phiA: Lr.phiIn, isLap: job.lap, group: job.rg, rIn: job.L.turnRIn, rOut: job.L.turnROut };
      (job.lap ? job.rg.laps : job.rg.ms)[job.L.lane] = m;
      m.variant = true; m.spawnable = job.spawn;
    }
    // speed profile: the road's speed limit on each stretch (entry road before the stop line, exit road after the box), the turning cap inside the
    // box and the curvature limit (the backward pass below gives anticipatory braking)
    const vc = new Float64Array(m.N);
    const limF = ((arm && arm.speedKmh) || 40) / 3.6, limT = ((toArm && toArm.speedKmh) || 40) / 3.6;
    let boxCap = g.turn === "through" ? 1e9 : g.turn === "u_turn" ? UTURN_V : TURN_V;
    // v0.12 corner radius: where the path follows a kerb curve (a left turn with an explicit radius, every movement through a roundabout's entry and exit
    // curves) the speed in the box is v = sqrt(a_lat * R) of that curve; the speed limit still caps it (lim below)
    if (gp.turnR != null && g.turn !== "u_turn") boxCap = Math.max(2.5, Math.sqrt(A_LAT_CORNER * gp.turnR));
    const rgm = m.rg;
    // v0.13: on the ring the cap is sqrt(a_lat * r_lane) (limited by the approach speed limit); the kerb radius caps only the entry and exit curves
    const capIn = rgm ? Math.max(2.5, Math.sqrt(A_LAT_CORNER * (rgm.rIn || 8))) : 0, capOut = rgm ? Math.max(2.5, Math.sqrt(A_LAT_CORNER * (rgm.rOut || 8))) : 0;
    const capRing = rgm ? Math.max(2.5, Math.sqrt(A_LAT_CORNER * rgm.r)) : 0;
    for (let i = 0; i < m.N; i++) {
      const a = Math.max(0, i - 2), b = Math.min(m.N - 1, i + 2);
      const dth = Math.abs(angDelta(m.ph[b], m.ph[a]));
      const kappa = dth / Math.max(1, b - a);
      if (rgm && i >= rgm.sA && i <= rgm.sB) { vc[i] = Math.min(limF, limT, capRing); continue; }   // on the ring lane
      let lim = i < m.stopS ? limF : i > m.exitS ? limT : Math.min(limF, limT, boxCap);
      if (rgm && i >= m.stopS && i <= m.exitS) lim = Math.min(limF, limT, i < rgm.sA ? capIn : capOut);
      vc[i] = Math.min(lim, Math.sqrt(A_LAT / Math.max(kappa, 1e-4)));
    }
    for (const o of OBJS) { // speed breakers: cap over +/-10 m of the hump (anticipatory braking comes from the backward pass)
      if (o.type !== "speed_breaker") continue;
      const entry = sideOf(o) === "entry";
      if (entry ? o.road !== g.from : o.road !== g.to) continue;
      const cap = Math.max(1.4, (Number(o.speed_kmh) || 15) / 3.6);
      const a = entry ? m.stopS - o.s_m - SPEED_BREAKER_ZONE : m.exitS + o.s_m - SPEED_BREAKER_ZONE, b = entry ? m.stopS - o.s_m + SPEED_BREAKER_ZONE : m.exitS + o.s_m + SPEED_BREAKER_ZONE;
      for (let i = Math.max(0, Math.floor(a)); i <= Math.min(m.N - 1, Math.ceil(b)); i++) vc[i] = Math.min(vc[i], cap);
      (m.caps || (m.caps = [])).push({ a, b, cap });
    }
    for (let i = m.N - 2; i >= 0; i--) vc[i] = Math.min(vc[i], Math.sqrt(vc[i + 1] * vc[i + 1] + 2 * 2.0));
    m.vlim = vc;
    m.fsum = {};   // free-flow travel time per class (lazily: sum of 1/speed along the path)
    // lane infos
    const p0 = { x: m.px[0], y: m.py[0] }, n0 = [-Math.sin(m.ph[0]), Math.cos(m.ph[0])];
    const pe = { x: m.px[m.N - 1], y: m.py[m.N - 1] }, ne = [-Math.sin(m.ph[m.N - 1]), Math.cos(m.ph[m.N - 1])];
    const lanes = g.lanes && g.lanes.length ? g.lanes : [g.entryLane ?? 0];
    const mkLane = (L) => {
      let off = 0, width = arm?.entry?.[0]?.width || 3.5;
      {
        const e = arm?.entry?.[L];
        if (!e) { // a lane that exists only beyond a lane change: placed on the grid next to the lane at the junction
          const ex = armInfo.get(m.from), e0 = arm?.entry?.[0];
          if (!ex || !e0 || ex.cl[L] == null) return null;
          width = e0.width;
          off = (e0.centre[0][0] - p0.x) * n0[0] + (e0.centre[0][1] - p0.y) * n0[1] + (ex.cl[L] - ex.cl[0]);
        } else {
          width = e.width;
          off = (e.centre[0][0] - p0.x) * n0[0] + (e.centre[0][1] - p0.y) * n0[1];
        }
        if (Math.abs(off) < 0.05) off = 0;
      }
      // exit lane: keep the lateral offset where possible
      let exitOff = 0, exitLane = g.exitLane ?? 0, xm = null;
      const exits = toArm?.exit || [];
      if (exits.length) {
        let best = Infinity;
        const cx = closedExit.get(toArm.id), anyOpen = !cx || exits.some((_, i) => !cx.has(i));
        exits.forEach((ex, i) => {
          if (cx && anyOpen && cx.has(i)) return; // exit lane closed by a barricade: use the nearest open one
          const ep = lastPt(ex.centre);
          const lat = (ep[0] - pe.x) * ne[0] + (ep[1] - pe.y) * ne[1];
          const dd = Math.abs(lat - off);
          if (dd < best - 1e-6) { best = dd; exitOff = lat; exitLane = i; }
        });
      }
      const ai = armInfo.get(m.from);
      const cLane = ai ? (ai.cl[L] ?? 0) : 0;
      let exitKey = `${m.to}|${exitLane}`;
      const xmg = toArm && exitMergeMap.get(toArm.id);   // exit lane that ends further out: its traffic queues in the surviving lane and glides over
      if (xmg && xmg[exitLane] && exits[xmg[exitLane].to] && !m.gradeSep) {
        const g2 = xmg[exitLane], lat = (ex) => { const ep = lastPt(ex.centre); return (ep[0] - pe.x) * ne[0] + (ep[1] - pe.y) * ne[1]; };
        xm = { a: g2.a, b: g2.b, d: lat(exits[g2.to]) - lat(exits[exitLane]) };
        exitKey = `${m.to}|${g2.to}`;
      }
      return ({ lane: L, c: cLane, key: m.gradeSep ? `${m.from}|gs${L}` : `${m.from}|${L}`, off, exitOff, exitKey, width, xm });
    };
    const laneCache = new Map();
    m.laneAt = (L) => { let li = laneCache.get(L); if (!li) { li = mkLane(L); laneCache.set(L, li); } return li; };
    for (const L of lanes) { const li = m.laneAt(L); if (li) m.lanes.push(li); }
    if (!m.lanes.length) m.lanes.push({ lane: 0, c: 0, key: `${m.from}|0`, off: 0, exitOff: 0, exitKey: `${m.to}|0`, width: 3.5 });
    // built objects on this movement's path
    m.stopObjs = []; m.closures = []; m.spawnLanes = m.lanes;
    m.bus = hasBus && !m.gradeSep && m.turn !== "u_turn" ? busByArm.get(m.from) || null : null;
    m.dvs = null;   // v0.12 lane dividers on this movement's entry road, each with the side of the line the movement's own lanes are on (need: -1 | 0 | 1)
    if (hasDividers && !m.gradeSep && dvByArm.has(m.from)) {
      m.dvs = dvByArm.get(m.from).map((d) => {
        const sg = new Set(m.lanes.map((li) => Math.sign(li.c - d.wall)).filter((x) => x !== 0));
        return { ...d, need: sg.size === 1 ? [...sg][0] : 0 };
      });
    }
    if (OBJS.length && !m.gradeSep && !(m.rg && m.rg.isLap)) {
      OBJS.forEach((o, oi) => {
        const entry = sideOf(o) === "entry";
        if (o.type === "bus_stop" && (entry ? o.road === m.from : o.road === m.to)) {
          const fLo = entry ? m.stopS - (o.s_m + BOX_HALF) : m.exitS + o.s_m - BOX_HALF, fHi = entry ? m.stopS - (o.s_m - BOX_HALF) : m.exitS + o.s_m + BOX_HALF;
          if (fHi < 12 || fLo > m.N - 4) return;
          const bay = o.stop_kind === "bay", arm0 = armById.get(o.road), side = entry ? "entry" : "exit";
          const shift = bay ? Math.abs(kerbOffset(arm0, side) - laneOffset(arm0, side, 0)) + BAY_DEPTH * 0.5 : 0;
          m.stopObjs.push({ o, id: o.id, oi, entry, bay, fLo, fHi, sm: o.s_m, shift });
        } else if (o.type === "barricade" && entry && o.road === m.from && (o.lanes || []).length) {
          const ai = armInfo.get(m.from), arm0 = armById.get(m.from);
          if (!ai) return;
          const [bLo, bHi] = barricadeBand(arm0, ai, o);
          if (!(bHi > bLo)) return;
          m.closures.push({ id: o.id, lanes: new Set(o.lanes), sNear: m.stopS - o.s_m, sFar: m.stopS - (o.s_m + (o.length_m || 0)), bLo, bHi });
        }
      });
      m.stopObjs.sort((a, b) => a.fHi - b.fHi);
      if (m.closures.length) { // vehicles spawned inside the merge zone of a closure start in an open lane
        const closedNow = (k) => m.closures.some((cl) => cl.lanes.has(k) && cl.sFar - 20 <= 6);
        let sl = m.lanes.filter((li) => !closedNow(li.lane));
        if (!sl.length) {
          const ai = armInfo.get(m.from), want = m.lanes[0].lane;
          let bk = -1;
          if (ai) for (let k = 0; k < ai.cl.length; k++) if (!closedNow(k) && (bk < 0 || Math.abs(k - want) < Math.abs(bk - want))) bk = k;
          const li = bk >= 0 ? m.laneAt(bk) : null;
          sl = li ? [li] : m.lanes;
        }
        m.spawnLanes = sl;
      }
    }
    {
      const aiP = armInfo.get(m.from), arm0 = armById.get(m.from);
      if (aiP && aiP.plan && !m.gradeSep && !(m.rg && m.rg.isLap)) {
        const pl = aiP.plan, w0 = arm0.entry[0].width;
        for (const r of pl.runs) {
          if (aiP.cl[r.id] == null) continue;
          m.closures.push({ id: `lc${r.id}`, lc: true, lanes: new Set([r.id]), sNear: r.near ? m.stopS : m.stopS - r.a, sFar: r.far ? -1e9 : m.stopS - r.b, mz: r.mz, bLo: aiP.cl[r.id] - w0 / 2, bHi: aiP.cl[r.id] + w0 / 2 });
        }
        const closedNow = (k) => m.closures.some((cl) => cl.lanes.has(k) && cl.sFar - 20 <= 6);
        const all = m.lanes.concat(pl.extras.map((k) => m.laneAt(k)).filter(Boolean));
        let sl = all.filter((li) => !closedNow(li.lane));
        if (!sl.length) {
          let bk = -1; const want = m.lanes[0].lane;
          for (let k = 0; k < aiP.cl.length; k++) if (!closedNow(k) && (bk < 0 || Math.abs(k - want) < Math.abs(bk - want))) bk = k;
          const li = bk >= 0 ? m.laneAt(bk) : null;
          sl = li ? [li] : m.lanes;
        }
        m.spawnLanes = sl;
      }
    }
        // longitudinal coordinate along the arm axis for the lane-discipline model (monotone, extended past the stop line)
    m.uAt = null;
    const ai0 = armInfo.get(m.from);
    if (ai0) {
      const n = Math.min(m.N, Math.ceil(m.stopS) + 6);
      m.uAt = new Float64Array(n);
      let prev = -1e9; // projectLocal (not geom's): it extends past the stop line, where u must keep growing
      for (let i = 0; i < n; i++) { prev = Math.max(prev + 0.05, projectLocal(ai0.ref, m.px[i], m.py[i]).s); m.uAt[i] = prev; }
    }
    movs.push(m); if (!movByKey.has(m.key) && job.spawn) movByKey.set(m.key, m);
    if (!movsByKey.has(m.key)) movsByKey.set(m.key, []);
    movsByKey.get(m.key).push(m);
    }
    let c = 0;
    for (const m of grp.subs) { c += m.share; grp.cum.push(c); }
    if (grp.subs.length) groups.push(grp);
  });

  for (const [road, bph] of busOverride) { // an explicit buses/h on a stop replaces the buses of that road's mix
    const base = groups.find((g) => g.from === road && g.turn === "through") || groups.find((g) => g.from === road);
    if (!base || !(bph > 0)) continue;
    const g = { vol: bph, rng: mulberry32((seed * 2654435761 + hashStr(`bus@${road}`)) >>> 0), acc: 0, nextE: 0, subs: base.subs, cum: base.cum, from: road, turn: base.turn, salt: (hashStr(`bus@${road}`) ^ Math.imul(seed | 0, 40503)) | 0, n: 0, fixed: "bus", noBus: false, noSpawn: !!(inbound && inbound[road]) };
    g.nextE = -Math.log(1 - g.rng());
    groups.push(g);
  }

  /* ---- conflict zones from path proximity inside the box ---- */
  const CELL = 2.0, ZR = 1.8;
  function buildZones() {
    if (ctrl.type === "roundabout") return;   // v0.13: a roundabout gives way by ring lane (ringEntryClear), not by crossing zones
    const grids = movs.map((m) => {
      const g = new Map();
      for (let i = Math.ceil(m.stopS); i <= Math.floor(m.exitS) && i < m.N; i++) {
        const k = Math.floor(m.px[i] / CELL) * 100003 + Math.floor(m.py[i] / CELL);
        let a = g.get(k); if (!a) g.set(k, (a = [])); a.push(i);
      }
      return g;
    });
    for (const A of movs) {
      if (A.gradeSep) continue;
      for (const B of movs) {
        if (A === B || B.gradeSep || A.from === B.from) continue;
        const gB = grids[B.idx];
        const hits = [];
        for (let i = Math.ceil(A.stopS); i <= Math.floor(A.exitS) && i < A.N; i++) {
          const cx = Math.floor(A.px[i] / CELL), cy = Math.floor(A.py[i] / CELL);
          let bj = -1, bd = ZR * ZR;
          for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
            const arr = gB.get((cx + dx) * 100003 + (cy + dy));
            if (!arr) continue;
            for (const j of arr) {
              const d2 = (A.px[i] - B.px[j]) ** 2 + (A.py[i] - B.py[j]) ** 2;
              if (d2 < bd) { bd = d2; bj = j; }
            }
          }
          if (bj >= 0) hits.push([i, bj]);
        }
        let k = 0;
        while (k < hits.length) {
          let e = k;
          while (e + 1 < hits.length && hits[e + 1][0] - hits[e][0] <= 3) e++;
          const mid = hits[(k + e) >> 1];
          const cosd = Math.cos(angDelta(A.ph[mid[0]], B.ph[mid[1]]));
          if (cosd > 0.6) {
            let jmin = Infinity;
            for (let q = k; q <= e; q++) jmin = Math.min(jmin, hits[q][1]);
            A.zones.push({ o: B.idx, sMe: hits[k][0], sOther: jmin, type: "merge" });
          } else {
            A.zones.push({ o: B.idx, sMe: mid[0], sOther: mid[1], type: "cross" });
          }
          k = e + 1;
        }
      }
    }
  }
  if (!scenario.ramp_point) buildZones();   // v0.18.1: a merge / split point has no conflict zones: its lanes run side by side and merge by lane change

  /* ---- signal ---- */
  const isSignal = ctrl.type === "signal" && (ctrl.phases || []).length > 0;
  const phases = isSignal ? ctrl.phases : [];
  const amber = ctrl.amber_s ?? 3, allRed = ctrl.all_red_s ?? 2;
  const greens = phases.map((p, i) => (timing && timing.greens_s && timing.greens_s[i] != null ? timing.greens_s[i] : p.green_s));
  const cycle = greens.reduce((a, g) => a + g + amber + allRed, 0);
  phases.forEach((p, pi) => {
    for (const r of p.movements || []) {
      for (const m of movsByKey.get(`${r.from_approach}:${r.turn}`) || []) if (!m.phases.includes(pi)) m.phases.push(pi);
    }
  });
  let sigIdx = isSignal ? 0 : -1, sigSub = "green", sigRem = 0;
  const sigMap = new Map();
  function updateSignal(t) {
    if (!isSignal || cycle <= 0) { for (const m of movs) m.sig = "none"; return; }
    let tt = (((t - signalOffset) % cycle) + cycle) % cycle;
    for (let i = 0; i < phases.length; i++) {
      const g = greens[i];
      if (tt < g) { sigIdx = i; sigSub = "green"; sigRem = g - tt; break; }
      tt -= g;
      if (tt < amber) { sigIdx = i; sigSub = "amber"; sigRem = amber - tt; break; }
      tt -= amber;
      if (tt < allRed) { sigIdx = i; sigSub = "allred"; sigRem = allRed - tt; break; }
      tt -= allRed;
    }
    for (const m of movs) {
      if (m.freeLeft || m.gradeSep || !m.phases.length) m.sig = "none";
      else if (m.phases.includes(sigIdx)) m.sig = sigSub === "green" ? "green" : sigSub === "amber" ? "amber" : "red";
      else m.sig = "red";
      sigMap.set(m.key, m.sig);
    }
  }

  /** Free-flow travel time of vehicle v along its movement path (speed limits, curvature and the turning cap included). */
  function freeTime(m, v) {
    let f = m.fsum[v.type];
    if (f === undefined) {
      f = 0;
      for (let i = 0; i < m.N - 1; i++) f += 1 / Math.max(0.5, desiredMS(v.type, m.vlim[i]));
      f += Math.max(0, m.L - (m.N - 1)) / Math.max(0.5, desiredMS(v.type, m.vlim[m.N - 1]));
      m.fsum[v.type] = f;
    }
    return f / v.svf;
  }

  /* ---- state ---- */
  let time = 0, nextId = 1;
  const newId = () => (idGen ? idGen.next() : nextId++), releaseId = () => { if (idGen) idGen.release(); else nextId--; };
  const inboundW = inbound || null, gates = new Map();
  let demand = demandScale, twOverride = twShare;
  const vehicles = [];
  const entryLists = new Map(), exitLists = new Map();
  const apprLists = new Map(); // per approach: chaos-mode region-0 vehicles, front first (by u)
  const CH = { G: 45, SCAN: 62, DT: 0.5 };
  const chaosOn = () => disc < 1;
  const isChaos = (v) => disc < 1 && !v.gradeSeparated;
  /* spatial hash of the vehicles in the junction box (region 1) and on the exit roads (region 2): cell lists in flat typed arrays (no per-step allocation) */
  const GC = 8;
  const gb = geometry.bounds || { minX: -60, maxX: 60, minY: -60, maxY: 60 };
  const gx0 = Math.floor((gb.minX - 30) / GC), gy0 = Math.floor((gb.minY - 30) / GC);
  const GW = Math.max(2, Math.ceil((gb.maxX + 30) / GC) - gx0 + 1), GH = Math.max(2, Math.ceil((gb.maxY + 30) / GC) - gy0 + 1);
  const gBox = new Int32Array(GW * GH).fill(-1), gExit = new Int32Array(GW * GH).fill(-1);
  let gNext = new Int32Array(512), gVeh = [];
  const gCell = (x, y) => {
    const cx = Math.max(0, Math.min(GW - 1, Math.floor(x / GC) - gx0)), cy = Math.max(0, Math.min(GH - 1, Math.floor(y / GC) - gy0));
    return cy * GW + cx;
  };
  /** Call fn(o) for every vehicle in grid `head` within about r metres of (x, y) (candidates only: the caller tests the exact distance). to/notTo filter the exit grid by destination arm. */
  function gridEach(head, x, y, r, fn, to, notTo) {
    r += 3; // (cells hold the positions of the start of the step)
    const c0 = Math.max(0, Math.floor((x - r) / GC) - gx0), c1 = Math.min(GW - 1, Math.floor((x + r) / GC) - gx0);
    const r0 = Math.max(0, Math.floor((y - r) / GC) - gy0), r1 = Math.min(GH - 1, Math.floor((y + r) / GC) - gy0);
    for (let cy = r0; cy <= r1; cy++) for (let cx = c0; cx <= c1; cx++) {
      for (let i = head[cy * GW + cx]; i >= 0; i = gNext[i]) {
        const o = gVeh[i];
        if (to !== undefined && o.m.to !== to) continue;
        if (notTo !== undefined && o.m.to === notTo) continue;
        fn(o);
      }
    }
  }
  const armVeh = new Map();    // per approach: vehicles still on the entry road or in the box (turn-side checks)
  const nearStop = new Map();  // per approach: entry vehicles close to the stop line
  let spawned = 0, exited = 0, dropped = 0, injected = 0, transferred = 0, held = 0, waiting = 0;
  const bayLists = new Map();   // per bus bay: vehicles currently out of the lane, in the lay-by
  let dwellCount = 0;           // vehicles dwelling at a stop right now
  const appr = {};
  for (const a of geometry.arms) appr[a.id] = { exits: [], delaySum: 0, count: 0, queue: 0 };
  const byClass = { busSum: 0, busN: 0, othSum: 0, othN: 0 };   // delay of buses vs everyone else (v0.10)
  const noteClass = (v, dl) => { if (v.type === "bus") { byClass.busSum += dl; byClass.busN++; } else { byClass.othSum += dl; byClass.othN++; } };
  let liveT = -1, liveN = -1;
  const live = { perApproach: {}, queue: 0, onScreen: 0, waiting: 0 };
  for (const a of geometry.arms) live.perApproach[a.id] = { queue: 0 };
  const history = []; // per-HIST_BIN exits
  let binStart = 0, binCount = 0;
  const jamThresh = isSignal ? Math.max(60, cycle) : 60;

  function currentMix() {
    if (twOverride == null) return baseMix;
    const tw = Math.max(0, Math.min(0.95, twOverride));
    const rest = baseMix.filter(([k]) => k !== "two_wheeler");
    const sum = rest.reduce((a, [, f]) => a + f, 0);
    const out = rest.map(([k, f]) => [k, sum > 0 ? (f / sum) * (1 - tw) : (1 - tw) / Math.max(1, rest.length)]);
    out.push(["two_wheeler", tw]);
    return out;
  }
  function sampleType(u, noBus) {
    let mix = currentMix();
    if (noBus) { const r = mix.filter(([k]) => k !== "bus"); if (r.length) mix = r; }
    let tot = 0; for (const [, f] of mix) tot += f;
    let acc = 0; const x = u * tot;
    for (const [k, f] of mix) { acc += f; if (x <= acc) return k; }
    return mix[mix.length - 1][0];
  }

  function listFor(map, key) {
    let a = map.get(key); if (!a) map.set(key, (a = [])); return a;
  }

  function makeVehicle(m, laneInfo, arr) {
    const T = VEHICLE_TYPES[arr.type], d = DYN[arr.type];
    const small = arr.type === "two_wheeler" || arr.type === "bicycle";
    const maxJit = small ? Math.max(0.1, (laneInfo.width - T.width) / 2 + 0.1) : arr.type === "auto" ? 0.15 : arr.type === "car" ? 0.12 : 0.05;
    const jit = (arr.u1 * 2 - 1) * maxJit;
    return {
      id: arr.id != null ? arr.id : newId(), type: arr.type, movement: m.key, s: T.length, v: 0, lateral: 0, x: 0, y: 0, angle: 0, svf: arr.svf, cap: (TYPE_CAP_KMH[arr.type] ?? 40) / 3.6, act: false, gapL: 0, cPref: undefined, reassigned: false,
      length: T.length, width: T.width, stopped: false,
      gradeSeparated: m.gradeSep, lane: laneInfo.lane, from: m.from, to: m.to, variant: Math.floor(arr.u3 * 4),
      m, m0: m, rbU: hash2((arr.salt | 0) + (arr.n || 0) * 7919, 97), laps: 0, rbSlow: 0, rLc: -1, li: laneInfo, dyn: d, v0: arr.svf * desiredMS(arr.type, m.vlim[0]), maxJit, jit, jitT: jit, small,
      xKey: laneInfo.exitKey, eKey: laneInfo.key, granted: false, stopLine: false, region: 0, tpos: 0, idx: 0, tArr: arr.t, t0: time,
      stoppedT: 0, jam: false, acc: 0, tmp: null,
      c: 0, cT: 0, u: 0, lo: 0, hi: 0, idx2: 0, creep: false, nextDec: time + (arr.u3 * 0.5), chaosCap: 1e9, denyT: 0, blockedT: 0, stuckT: 0,
      recs: null, rec: null, bayRec: null, dwell: false, hazard: false, bay: 0, bayed: false, lcOff: 0, lcFrom: null, lcFromLane: -1, nextLc: 0,
      bl: null, wantKerb: false,
    };
  }

  function uOf(m, s) {
    const a = m.uAt, last = a.length - 1;
    if (s <= 0) return a[0] + s;
    if (s >= last) return a[last] + (s - last);
    const i = s | 0;
    return a[i] + (a[i + 1] - a[i]) * (s - i);
  }
  /** Lateral glide of a vehicle whose outgoing lane ends: from its own lane to the surviving one (smoothstep over the merge stretch). */
  function xmShift(v) {
    const x = v.li.xm, d = v.s - v.m.exitS;
    if (d <= x.a) return 0;
    const t = d >= x.b ? 1 : (d - x.a) / Math.max(1, x.b - x.a);
    return x.d * t * t * (3 - 2 * t);
  }
  const tmpPt = { x: 0, y: 0, angle: 0 };
  /** Lateral offset of v's lane from its path at path position s (entry lane -> exit lane). A ring-lane variant follows its lane's centre-line round the ring:
   *  the entry lane's offset fades out over the entry curve and the exit lane's offset comes in over the exit curve. */
  function laneOff(v, s) {
    const m = v.m, rg = m.rg;
    if (rg) {
      const wi = s <= m.stopS ? 1 : rg.sA > m.stopS ? 1 - Math.min(1, (s - m.stopS) / (rg.sA - m.stopS)) : 0;
      const wo = s >= m.exitS ? 1 : s > rg.sB && m.exitS > rg.sB ? (s - rg.sB) / (m.exitS - rg.sB) : 0;
      return v.li.off * wi + v.li.exitOff * wo;
    }
    const w = m.exitS > m.stopS ? Math.max(0, Math.min(1, (s - m.stopS) / (m.exitS - m.stopS))) : (s >= m.exitS ? 1 : 0);
    return v.li.off * (1 - w) + v.li.exitOff * w;
  }
  function place(v) {
    const m = v.m;
    sampleAt(m, v.s - v.length / 2, tmpPt);
    const off = laneOff(v, v.s) + v.jit + v.lcOff + v.bay + (v.li.xm ? xmShift(v) : 0);
    v.lateral = off;
    v.x = tmpPt.x - Math.sin(tmpPt.angle) * off;
    v.y = tmpPt.y + Math.cos(tmpPt.angle) * off;
    v.angle = tmpPt.angle;
  }

  function spawnClear(v) {
    const al = apprLists.get(v.from);
    if (!al) return true;
    for (let k = al.length - 1, n = 0; k >= 0 && n < 8; k--, n++) {
      const o = al[k];
      if (Math.abs(o.x - v.x) > 8 || Math.abs(o.y - v.y) > 8) continue;
      if (rectsOverlap(v.x, v.y, v.angle, v.length, v.width, o.x, o.y, o.angle, o.length, o.width, -0.12)) return false;
    }
    return true;
  }

  /* ---- bus stops: who stops where ---- */
  /** Stops (of m's road) that this arrival will stop at: [{so, dwell}] in the order it meets them. Pure function of the arrival. */
  function pickStops(m, arr) {
    let out = null;
    for (const so of m.stopObjs) {
      const share = shareOf(so.o, arr.type);
      if (!(share > 0)) { (out || (out = [])).push({ so, stop: false, dwell: 0 }); continue; }
      const u = hash2(arr.salt + arr.n * 7919, 11 + so.oi * 3), u2 = hash2(arr.salt + arr.n * 7919, 12 + so.oi * 3);
      (out || (out = [])).push({ so, stop: u < share, dwell: Math.max(2, dwellOf(so.o, arr.type) * (0.8 + 0.4 * u2)) });
    }
    return out;
  }
  function attachStops(v, picks) {
    if (!picks) return;
    const recs = [];
    for (const p of picks) {
      const st = objStats[p.so.id];
      if (!p.so.entry) { // exit-side stops serve the kerbside exit lane only
        const exits = (armById.get(p.so.o.road) || {}).exit || [];
        const idx = Number(String(v.li.exitKey).split("|")[1]);
        if (exits.length > 1 && idx !== 0) continue;
      }
      st.seen[v.type] = (st.seen[v.type] || 0) + 1;
      if (p.stop) { st.flagged[v.type] = (st.flagged[v.type] || 0) + 1; recs.push({ so: p.so, state: 0, dwell: p.dwell, t: 0, type: v.type }); }
    }
    if (recs.length) { v.recs = recs; v.rec = recs[0]; if (v.rec.so.bay) v.bayRec = v.rec; }
  }
  function nextRec(v) {
    const i = v.recs.indexOf(v.rec);
    v.rec = i + 1 < v.recs.length ? v.recs[i + 1] : null;
  }

  /* ---- spawning ---- */
  function spawnAll(dt) {
    // arrivals per movement (work accumulator so demand slider reacts immediately); a split movement draws its destination by share
    for (const grp of groups) {
      if (grp.vol <= 0 || grp.noSpawn) continue;
      grp.acc += (grp.vol * demand / 3600) * dt;
      while (grp.acc >= grp.nextE) {
        grp.acc -= grp.nextE; grp.nextE = -Math.log(1 - grp.rng());
        const type0 = sampleType(grp.rng(), grp.noBus), type = grp.fixed || type0;
        const arr = { t: time, type, n: ++grp.n, salt: grp.salt, svf: Math.max(0.9, Math.min(1.1, 1 + (grp.rng() + grp.rng() + grp.rng() - 1.5) * 0.14)), u1: grp.rng(), u3: grp.rng() };
        let m = grp.subs[0];
        if (grp.subs.length > 1) {
          const u = grp.rng();
          m = grp.subs[Math.max(0, grp.cum.findIndex((c) => u < c))] || grp.subs[grp.subs.length - 1];
        }
        if (m.pending.length - m.pendHead < PENDING_MAX) { m.pending.push(arr); waiting++; } else dropped++;
      }
    }
    for (const m of movs) {
      if (m.pendHead >= m.pending.length) continue;
      if (tryPlace(m, m.pending[m.pendHead], null)) {
        m.pending[m.pendHead++] = null; waiting--;
        if (m.pendHead >= m.pending.length) { m.pending.length = 0; m.pendHead = 0; }
        else if (m.pendHead > 512) { m.pending.splice(0, m.pendHead); m.pendHead = 0; }
      }
    }
  }

  /** Free room ahead of a vehicle of type T whose front would be at path position s in lane li of m: sets RoomR (gap to the leader's tail) and RoomL (the leader). */
  let RoomR = 1e9, RoomL = null;
  function roomFor(m, li, T, s) {
    let room = 1e9, lead = null;
    if (disc < 1 && !m.gradeSep && m.uAt) {
      const al = apprLists.get(m.from);
      if (al) {
        const su = uOf(m, s), hw = T.width / 2, c = li.c;
        for (let k = al.length - 1, n = 0; k >= 0 && n < 14; k--, n++) {
          const o = al[k];
          if (o.hi + 0.25 <= c - hw || o.lo - 0.25 >= c + hw) continue;
          const g = o.u - o.length - su;
          if (g < room) { room = g; lead = o; }
        }
      }
    } else {
      const list = entryLists.get(li.key);
      if (list) {
        for (let k = list.length - 1, c = 0; k >= 0 && c < 6; k--, c++) {
          const o = list[k];
          const g = o.s - o.length - s;
          if (g < room) { room = g; lead = o; }
        }
      }
    }
    RoomR = room; RoomL = lead;
  }

  /**
   * Put a vehicle on movement path m if there is room: a fresh arrival (inj = null, enters with its tail at the path start) or a vehicle
   * handed over from a neighbouring junction (inj = { s, v, lane, dev, ... }: keeps id, type and carried delay; enters on the lane nearest its kerb distance).
   */
  function tryPlace(m, arr, inj) {
    const T = VEHICLE_TYPES[arr.type];
    // bus stops: which stops will this vehicle use (deterministic per arrival)? Entry-side stops need the kerbside lane.
    let picks = null;
    // bus lane (fresh arrivals only): buses take lane 0, an obeying vehicle keeps out of it, a disobeying one may use it
    const bl = !inj && m.bus ? m.bus : null;
    let obey = false, cands = m.spawnLanes;
    if (bl) {
      if (arr.type === "bus") {
        if (m.turn !== "right") { const k0 = m.laneAt(0); if (k0) cands = [k0]; }
      } else if (hash2(arr.salt + arr.n * 7919, 91) < bl.comply) {
        obey = true;
        const f = m.spawnLanes.filter((li) => li.lane !== 0);
        const k1 = f.length ? null : m.laneAt(1);
        cands = f.length ? f : k1 ? [k1] : m.spawnLanes;
      } else if (m.turn === "through" && !m.spawnLanes.some((li) => li.lane === 0)) {
        const k0 = m.laneAt(0); if (k0) cands = m.spawnLanes.concat([k0]);
      }
    }
    if (m.stopObjs.length) {
      picks = pickStops(m, arr);
      if (obey && picks) picks = picks.filter((p) => !p.so.entry);   // an obeying vehicle does not use the kerbside stops of a bus-lane road
      if (picks && picks.some((p) => p.so.entry) && !m.lanes.some((l) => l.lane === 0)) picks = picks.filter((p) => !p.so.entry);
    }
    const needKerb = !!picks && picks.some((p) => p.so.entry);
    // choose lane with most room (a handed-over vehicle: the lane nearest its own)
    let bestLane = null, bestRoom = -1e9, bestLead = null;
    const s0 = inj ? inj.s : T.length;
    if (inj) {
      bestLane = inj.li || nearestLane(m, inj.lane);
      if (bestLane) { roomFor(m, bestLane, T, s0); bestRoom = RoomR; bestLead = RoomL; }
    } else for (const li of cands) {
      if (needKerb && li.lane !== 0) continue;
      roomFor(m, li, T, s0);
      if (RoomR > bestRoom) { bestRoom = RoomR; bestLane = li; bestLead = RoomL; }
    }
    if (!bestLane) return null;
    const v0 = inj ? inj.v : Math.min(0.85 * arr.svf * desiredMS(arr.type, m.vlim[0]), bestLead ? bestLead.v + Math.max(0, bestRoom - 2) * 0.6 : 99);
    if (inj ? bestRoom < 0.4 : bestRoom < 2.5 + 0.9 * v0 * 0.5 + (bestLead ? 0 : -99)) return null;
    const v = makeVehicle(m, bestLane, arr);
    if (obey) { v.bl = bl; v.wantKerb = m.turn === "left" && bestLane.lane !== 0; }
    if (m.dvs) v.dvs = pickDividers(m, arr);
    v.s = s0;
    place(v);
    if (!m.gradeSep && !spawnClear(v)) {
      v.jit = v.jitT = 0; place(v);
      if (!spawnClear(v)) { if (arr.id == null) releaseId(); return null; }
    }
    v.v = Math.max(0, v0);
    v.t0 = time;
    v.carry = arr.carry || 0;
    if (inj) v.lcOff = inj.dev + (inj.laneShift || 0) - v.jit; // glide from where the vehicle was to its lane
    if (m.stopObjs.length) attachStops(v, picks);
    place(v);
    vehicles.push(v);
    listFor(entryLists, bestLane.key).push(v);
    if (!m.gradeSep && m.uAt) {
      v.u = uOf(m, v.s); v.c = v.li.c + v.jit; v.cT = v.li.c + v.jitT;
      v.lo = Math.min(v.c, v.cT) - v.width / 2; v.hi = Math.max(v.c, v.cT) + v.width / 2;
      const al = listFor(apprLists, m.from); v.idx2 = al.length; al.push(v);
    }
    v.region = 0; v.tpos = v.s;
    if (inj) injected++; else spawned++;
    return v;
  }
  /** v0.12: the dividers this vehicle respects. Bollards and concrete bind everyone; a painted line binds with probability = lane discipline (decided now, per arrival). */
  function pickDividers(m, arr) {
    const salt = (arr.salt || 0) + (arr.n != null ? arr.n : (arr.id || 0)) * 7919;
    let out = null;
    for (const d of m.dvs) {
      if (d.soft && disc < 1 && !(hash2(salt, 93 + d.k) < disc)) continue;
      (out || (out = [])).push(d);
      dvStats[d.id].respecting++;
    }
    return out;
  }
  /** Would changing from lane `from` to lane `to` cross a respected divider the vehicle is alongside? */
  function dividerBlocks(v, to) {
    const ai = armInfo.get(v.from), dd = v.m.stopS - v.s;
    if (!ai || ai.cl[to] == null) return false;
    const cs = ai.cl[v.li.lane], ct = ai.cl[to];
    for (const d of v.dvs) {
      if ((cs - d.wall) * (ct - d.wall) >= 0) continue;
      for (const r of d.runs) if (dd + v.length > r[0] && dd < r[1]) return true;
    }
    return false;
  }
  /** Count crossings of the lines (any vehicle, respecting or not) inside the stretches: a change of side while alongside a divider. */
  function trackDividers() {
    for (const v of vehicles) {
      const dvs = v.m.dvs;
      if (!dvs || v.region !== 0) { if (v.dvSide) v.dvSide = null; continue; }
      const dd = v.m.stopS - v.s;
      for (const d of dvs) {
        const inside = d.runs.some((r) => dd > r[0] && dd < r[1]);
        if (!v.dvSide) v.dvSide = [];
        if (!inside) { v.dvSide[d.k] = 0; continue; }
        const side = v.c < d.wall ? -1 : 1, prev = v.dvSide[d.k] || 0;
        if (!prev) dvStats[d.id].vehicles++;
        else if (prev !== side) dvStats[d.id].crossings++;
        v.dvSide[d.k] = side;
      }
    }
  }
  function nearestLane(m, laneIdx) {
    let best = null, bd = 1e9;
    for (const li of m.spawnLanes) {
      const k = typeof li.lane === "number" ? li.lane : 0;
      const d = Math.abs(k - laneIdx);
      if (d < bd) { bd = d; best = li; }
    }
    return best;
  }

  /** Chaos mode: past the stop line a vehicle belongs to the lane it is physically in (its exit lane follows from that). */
  function reassignLane(v) {
    v.reassigned = true;
    const ai = armInfo.get(v.from);
    if (!ai) return;
    const c = v.li.c + v.jit;
    let k = 0, bd = Infinity;
    ai.cl.forEach((cc, i) => { const d = Math.abs(c - cc); if (d < bd) { bd = d; k = i; } });
    if (k === v.li.lane) return;
    const li = v.m.laneAt(k);
    if (!li) return;
    const offNow = laneOff(v, v.s) + v.jit; // keep the vehicle exactly where it is
    const old = v.li; v.li = li; v.lane = k; v.jit = offNow - laneOff(v, v.s); v.jitT = v.jit; void old;
  }

  /* ---- bookkeeping lists ---- */
  function buildLists() {
    for (const l of entryLists.values()) l.length = 0;
    for (const l of exitLists.values()) l.length = 0;
    gBox.fill(-1); gExit.fill(-1);
    if (gNext.length < vehicles.length) gNext = new Int32Array(vehicles.length * 2);
    gVeh.length = vehicles.length;
    for (const l of armVeh.values()) l.length = 0;
    for (const l of nearStop.values()) l.length = 0;
    for (const m of movs) { m.byVeh.length = 0; m.active.length = 0; }
    for (const l of bayLists.values()) l.length = 0;
    for (let vi = 0; vi < vehicles.length; vi++) {
      const v = vehicles[vi];
      const m = v.m;
      v.m.byVeh.push(v);
      gVeh[vi] = v;
      v.bayed = v.bay > 0 && !!v.bayRec && v.bay >= (v.width + 1.9) * 0.5 + 0.2; // far enough off the lane to be out of its way
      if (v.bayed) { v.idx = 0; v.idx2 = -1; }
      if (v.bay > 0.2 && v.bayRec) listFor(bayLists, v.bayRec.so.id).push(v);
      v.creep = v.small && disc < 0.3 && !m.gradeSep;
      if (disc < 1 && v.s >= m.stopS && !v.reassigned && !m.gradeSep) reassignLane(v);
      if (v.s < m.stopS || (v.creep && !v.granted && v.s < m.stopS + 1.6)) { v.region = 0; v.tpos = v.s; v.eKey = v.li.key; if (!v.bayed) listFor(entryLists, v.eKey).push(v); }
      else if (v.s < m.exitS) { v.region = 1; v.tpos = v.s; if (!m.gradeSep) { const c = gCell(v.x, v.y); gNext[vi] = gBox[c]; gBox[c] = vi; } }
      else { v.region = 2; v.tpos = v.s - m.exitS; v.xKey = v.li.exitKey; if (!v.bayed) listFor(exitLists, v.xKey).push(v); if (!m.gradeSep) { const c = gCell(v.x, v.y); gNext[vi] = gExit[c]; gExit[c] = vi; } }
      // conflict bookkeeping: vehicles that can matter to another movement's grant (committed, or close to / inside the box)
      v.act = v.granted || (v.s >= m.stopS - ACT_D && v.s <= m.exitS + 26);
      if (v.act) m.active.push(v);
      if (!m.gradeSep && v.region <= 1) {
        listFor(armVeh, v.from).push(v);
        if (v.region === 0 && m.stopS - v.s < 18) listFor(nearStop, v.from).push(v);
      }
    }
    if (needLC) for (const v of vehicles) { // a vehicle mid lane change still occupies its old lane: a ghost keeps followers there honest
      if (v.lcOff !== 0 && v.lcFrom && v.region === 0 && Math.abs(v.lcOff) > 1.2) listFor(entryLists, v.lcFrom).push(Object.create(v));
    }
    for (const l of apprLists.values()) l.length = 0;
    {
      for (const v of vehicles) {
        if (v.bayed || v.gradeSeparated || !v.m.uAt) continue;
        if (v.region === 2 || (v.region === 1 && (ctrl.type === "roundabout" || v.s - v.length > v.m.stopS + 2 || v.s > v.m.stopS + 16))) continue; // still-in-the-box tails count as upstream
        v.u = uOf(v.m, v.s); v.c = v.li.c + v.jit + v.bay; v.cT = disc < 1 ? v.li.c + v.jitT + v.bay : v.c;
        const hw = v.width / 2;
        v.lo = Math.min(v.c, v.cT) - hw; v.hi = Math.max(v.c, v.cT) + hw;
        listFor(apprLists, v.from).push(v);
      }
      for (const l of apprLists.values()) { l.sort((a, b) => b.u - a.u); for (let i = 0; i < l.length; i++) l[i].idx2 = i; }
    }
    const cmp = (a, b) => b.tpos - a.tpos;
    for (const l of bayLists.values()) l.sort(cmp);
    for (const l of entryLists.values()) { l.sort(cmp); for (let i = 0; i < l.length; i++) l[i].idx = i; }
    for (const l of exitLists.values()) { l.sort(cmp); for (let i = 0; i < l.length; i++) l[i].idx = i; }
    if (isRb) buildRingLists();
  }

  /* ---- v0.13 roundabout: ring lanes ---- */
  const isRb = ctrl.type === "roundabout";
  const ringMeanR = geometry.roundabout ? (geometry.roundabout.rInner + geometry.roundabout.rOuter) / 2 : 0;
  const ringL = Array.from({ length: 8 }, () => []);   // per ring lane (0 = outermost): the vehicles on that lane's circle, ascending by angle
  const exitArms = Math.max(2, geometry.arms.filter((a) => a.nExit > 0).length);
  function buildRingLists() {
    for (const l of ringL) l.length = 0;
    for (const v of vehicles) {
      const rg = v.m.rg;
      v.onRing = false;
      if (!rg || v.gradeSeparated) continue;
      if (v.s < rg.sA || v.s - v.length >= rg.sB) continue;   // on the entry curve / entry road, or fully on the exit curve
      v.onRing = true;
      v.rphi = modTwo(rg.phiA + (v.s - rg.sA) / rg.r);
      (ringL[rg.k] || (ringL[rg.k] = [])).push(v);
      if (v.rLc >= 0 && v.rLc !== rg.k && v.lcOff !== 0 && Math.abs(v.lcOff) > 1.2) {   // mid lane change: a ghost keeps the lane it is leaving occupied
        const gh = Object.create(v); gh.rphi = v.rphi; gh.isGhost = true;
        (ringL[v.rLc] || (ringL[v.rLc] = [])).push(gh);
      }
    }
    for (const l of ringL) if (l.length > 1) l.sort((a, b) => a.rphi - b.rphi);
  }
  /** Nearest vehicle ahead of v in the ring lane list (by angle); sets Lgap/Lv/Lo from the gap between v's front and its tail. */
  function ringAhead(list, v, r, base) {
    if (!list) return;
    let best = 1e9, bo = null;
    for (const o of list) {
      if (o === v || (o.isGhost && Object.getPrototypeOf(o) === v)) continue;
      let d = modTwo(o.rphi - v.rphi);
      if (d < 1e-6) d = TWO_PI;
      const arc = d * r;
      if (arc < best) { best = arc; bo = o; }
    }
    if (!bo) return;
    const g = best - bo.length + (base || 0);
    if (g < Lgap && g < 90) { Lgap = g; Lv = bo.v; Lo = bo; }
  }
  /** Leader of a roundabout vehicle in the box: the ring lane's vehicle ahead (ring), the entry curve's vehicle ahead and the ring lane ahead of the join point (entry),
   *  the vehicle ahead on the same exit curve (exit). Circulating traffic never brakes for entrants: an entrant is in a lane's list only once it is on the ring. */
  function rbLeader(v) {
    const m = v.m, rg = m.rg;
    if (v.region !== 1) return;
    if (v.onRing) {
      ringAhead(ringL[rg.k], v, rg.r, 0);
      if (v.s >= rg.sB - 6) exitCurveLeader(v);
      return;
    }
    if (v.s < rg.sA) {
      const ch = Math.cos(v.angle), sh = Math.sin(v.angle);
      gridEach(gBox, v.x, v.y, 30, (o) => {   // entry curve: vehicles of my own arm ahead of me
        if (o === v || o.from !== v.from || o.onRing || o.gradeSeparated || o.m.rg == null || o.s >= o.m.rg.sA) return;
        const dx = o.x - v.x, dy = o.y - v.y, along = dx * ch + dy * sh;
        if (along <= 0 || along > 30) return;
        if (Math.abs(-dx * sh + dy * ch) > (v.width + o.width) / 2 + 0.3 || Math.cos(angDelta(o.angle, v.angle)) < 0.7) return;
        const g = along - (v.length + o.length) / 2;
        if (g > -0.3 && g < Lgap) { Lgap = g; Lv = o.v; Lo = o; }
      });
      const l = ringL[rg.k];   // and whoever is in my ring lane just beyond the join point
      if (l) for (const o of l) {
        const d = modTwo(o.rphi - rg.phiA);
        if (d > 1.0) continue;
        const g = rg.sA - v.s + d * rg.r - o.length;
        if (g < Lgap && g < 60) { Lgap = g; Lv = o.v; Lo = o; }
      }
      return;
    }
    exitCurveLeader(v);
  }
  function exitCurveLeader(v) {
    const ch = Math.cos(v.angle), sh = Math.sin(v.angle);
    gridEach(gBox, v.x, v.y, 30, (o) => {
      if (o === v || o.gradeSeparated || o.m.to !== v.m.to || !o.m.rg || o.s < o.m.rg.sB - 6) return;
      const dx = o.x - v.x, dy = o.y - v.y, along = dx * ch + dy * sh;
      if (along <= 0.2 || along > 30) return;
      if (Math.abs(-dx * sh + dy * ch) > (v.width + o.width) / 2 + 0.3 || Math.cos(angDelta(o.angle, v.angle)) < 0.7) return;
      const g = along - (v.length + o.length) / 2;
      if (g > -0.3 && g < Lgap) { Lgap = g; Lv = o.v; Lo = o; }
    });
  }
  /** Move v onto path variant m2 at path position s2 (the same physical place on the ring). */
  function switchVariant(v, m2, s2) {
    const li = m2.laneAt(v.li.lane) || m2.lanes[0];
    v.m = m2; v.s = s2; v.li = li; v.lane = li.lane;
    place(v);
  }
  /** Seconds of margin by which v (about to enter the ring on variant mk) could go now: the smallest, over the circulating vehicles in the ring lanes its entry path
   *  crosses (the target lane and every lane outside it), of the better of "it is clear before the vehicle arrives" and "it arrives after the vehicle has passed". Negative: wait. */
  function ringSlack(v, mk) {
    const rgk = mk.rg, GR = rgk.group;
    const dist = Math.max(0, rgk.sA - v.s);
    const tIn = timeToCover(dist, v.v, v.dyn.a);
    const vj = Math.max(3, Math.min(v.v + 1.5, Math.sqrt(A_LAT_CORNER * (rgk.rIn || 8))));
    const tOut = tIn + (v.length + 1.5) / vj;
    let slack = 1e9;
    for (let j = 0; j <= rgk.k; j++) {
      const l = ringL[j], mj = GR.ms[j];
      if (!l || !mj) continue;
      const rj = mj.rg.r;
      for (const o of l) {
        const d0 = wrapPi(rgk.phiA - o.rphi), dA = d0 * rj;
        if (dA + o.length < -1.0) continue;   // its tail is past the conflict point
        if (d0 > 0 && o.m.rg.sB - o.s < dA - 2) continue;   // it leaves the ring before it gets there
        const ve = Math.max(o.v, 2.0);
        const oIn = Math.max(0, dA) / ve, oOut = Math.max(0, dA + o.length) / ve;
        const sh = (rgk.k - j) * 0.6;   // the entry path crosses the outer lanes a little before it reaches its own lane
        const sl = Math.max(oIn - (tOut - sh + RING_GAP_AHEAD), tIn - sh - (oOut + RING_GAP_BEHIND));
        if (sl < slack) slack = sl;
      }
    }
    // entrants of my own arm that are already on their way to the ring: the same ring lane, or an entry path that would cross mine, goes first
    const mine = armVeh.get(v.from);
    if (mine) for (const o of mine) {
      if (o === v || o.region !== 1 || o.onRing || !o.m.rg || o.granted !== true || o.s >= o.m.rg.sA + 0.5) continue;
      const kO = o.m.rg.k;
      const crossing = kO === rgk.k || ((o.li.lane - v.li.lane) * (kO - rgk.k) < 0);
      if (!crossing) continue;
      const tO = Math.max(0, o.m.rg.sA - o.s) / Math.max(o.v, 2.0);
      const sl = tIn - (tO + RING_GAP_BEHIND);
      if (sl < slack) slack = sl;
    }
    return slack;
  }
  /** Entry to the ring: choose the ring lane (textbook lane for a vehicle that keeps to the rules - probability = lane discipline, decided once per vehicle - else the
   *  lane with the most room) and go when the lanes its entry path crosses are clear. Moves the vehicle onto that lane's path variant. */
  function ringEntryClear(v) {
    const m = v.m, GR = m.rg.group, arm = armById.get(v.from);
    const nE = arm ? arm.nEntry : 1, nR = GR.ms.length;
    const tb = textbookLaneOf(m, v, nE, nR);
    const strict = v.rbU < disc;
    let bk = -1, bs = -1e9;
    if (strict) {
      const mk = GR.ms[tb];
      if (mk && ringSlack(v, mk) >= 0) bk = tb;
    } else {
      for (let k = 0; k < nR; k++) {
        const mk = GR.ms[k]; if (!mk) continue;
        const sl = ringSlack(v, mk);
        if (sl < 0) continue;
        const score = Math.min(sl, 6) - 0.4 * Math.abs(k - tb);
        if (score > bs) { bs = score; bk = k; }
      }
    }
    if (bk < 0) return false;
    if (GR.ms[bk] !== m) switchVariant(v, GR.ms[bk], v.s);
    return true;
  }
  const textbookLaneOf = (m, v, nE, nR) => G.textbookRingLane(m.turn, Math.min(nE - 1, v.li.lane), nE, nR);
  const ringRelaxed = (v) => v.lcOff === 0 || Math.abs(v.lcOff) < 0.6;
  /** Ring vehicles: outward lane changes before the exit (one lane at a time, gap acceptance in the target lane, never stopping: no gap means a slight slow-down and
   *  another try), and - with probability = lane discipline - going round once more instead of cutting across from an inner lane. */
  function ringStep() {
    for (const v of vehicles) {
      const m = v.m, rg = m.rg;
      if (!rg || !v.onRing || v.gradeSeparated || time < v.nextLc || !ringRelaxed(v)) continue;
      const k = rg.k, dX = rg.sB - v.s;
      if (k === 0 || dX < 3) continue;
      const span = (2 * Math.PI * ringMeanR / exitArms) + 25 * (k - 1);
      if (dX > span) continue;
      v.nextLc = time + 0.4;
      const fam = rg.isLap ? rg.group.laps : rg.group.ms, m2 = fam[k - 1];
      let ok = false;
      if (m2) {
        const r2 = m2.rg, s2 = r2.sA + ((v.s - rg.sA) / rg.r + wrapPi(rg.phiA - r2.phiA)) * r2.r;
        if (s2 - v.length >= r2.sA + 0.5 && s2 <= r2.sB - 3) {
          ok = true;
          const l = ringL[k - 1];
          if (l) for (const o of l) {
            const dArc = wrapPi(o.rphi - v.rphi) * r2.r;
            if (Math.abs(dArc) > 70) continue;
            // (as laneGapOk; within 45 m of the exit the vehicle squeezes in with the forced-merge margins)
            const forced = dX < 45;
            const needA = forced ? 1.0 : 2.0 + v.dyn.s0 * 0.5 + 0.5 * Math.max(0, v.v - o.v);
            const needB = forced ? 0.8 + 0.3 * o.v : o.dyn.s0 + 1.0 + 0.9 * o.v + 0.8 * Math.max(0, o.v - v.v);
            if (dArc >= 0) { if (dArc - o.length < needA) { ok = false; break; } }
            else if (-dArc - v.length < needB) { ok = false; break; }
          }
          if (ok) {
            const dl = rg.r - r2.r;   // outward (r2 > r): negative, the vehicle glides across at the lane-change rate
            v.rLc = k; v.lcOff += dl; v.nextLc = time + 1.5;
            switchVariant(v, m2, s2);
            continue;
          }
        }
      }
      if (dX <= RING_LAP_TRIG) {
        const strict = v.rbU < disc;
        const lm = rg.group.laps[k];
        if (strict && v.laps < 1 && lm && !rg.isLap) {   // not in the outer lane at the exit: round once more
          const r2 = lm.rg, ds = wrapPi(rg.phiA + (v.s - rg.sA) / rg.r - r2.phiA), s2 = ds * r2.r;
          if (s2 - v.length >= 0.5) { v.laps++; v.nextLc = time + 1.0; switchVariant(v, lm, s2); continue; }
        }
      }
      if (!ok) v.rbSlow = time + 1.0;
    }
  }

  /* ---- leader search ---- */
  let Lgap = 0, Lv = 0, Lo = null;
  const overlapLat = (a, b) => Math.abs(a.jit + a.bay - b.jit - b.bay) < (a.width + b.width) / 2 + 0.05;
  /** Nearest vehicle ahead whose (reserved) lateral extent overlaps v's, in the approach list; sets Lgap/Lv/Lo. */
  function scanAppr(v) {
    const al = apprLists.get(v.from);
    for (let k = v.idx2 - 1; k >= 0; k--) {
      const o = al[k];
      if (o.u - v.u > CH.SCAN + 12 || o.u - v.u - 11.5 > Lgap) break;   // (nothing further ahead can be closer: the longest vehicle is 11 m)
      if (o.hi + 0.1 <= v.lo || o.lo - 0.1 >= v.hi) continue;
      const g = o.u - o.length - v.u;
      if (g < Lgap) { Lgap = g; Lv = o.v; Lo = o; }
    }
  }

  function scanList(list, v, base) {
    // list sorted front-first; vehicles before v.idx are ahead
    for (let k = v.idx - 1, c = 0; k >= 0 && c < 10; k--, c++) {
      const o = list[k];
      if (!overlapLat(v, o)) continue;
      const g = o.tpos - o.length - v.tpos + base;
      if (g < Lgap) { Lgap = g; Lv = o.v; Lo = o; }
      break;
    }
  }
  /** Rectangle of v after it has advanced to path position s2 (current lateral offset kept). */
  const PR = { x: 0, y: 0, a: 0 };
  function predict(v, s2, out) {
    const m = v.m;
    sampleAt(m, s2 - v.length / 2, tmpPt);
    const off = laneOff(v, s2) + v.jit + v.lcOff + v.bay + (v.li.xm ? xmShift(v) : 0);
    out.x = tmpPt.x - Math.sin(tmpPt.angle) * off; out.y = tmpPt.y + Math.cos(tmpPt.angle) * off; out.a = tmpPt.angle;
  }
  const PO = { x: 0, y: 0, a: 0 };
  /** Near and inside the junction box: if v and another vehicle would touch within the next ~1.5 s, the one behind yields. */
  function tunnelLeader(v) {
    if ((disc < 1 ? v.stuckT : v.stoppedT) > 8 && v.region === 1) return; // deadlock breaker
    const ch = Math.cos(v.angle), sh = Math.sin(v.angle);
    eachNear(v, (o) => {
      if (o === v || o.gradeSeparated || o.m === v.m || (o.region === 0 && v.region === 0)) return;
      if (v.m.rg && !rbMergePair(v, o)) return;   // v0.13 roundabout: only entry-curve and exit-curve merges of vehicles that share the same road are sorted out here
      const dx = o.x - v.x, dy = o.y - v.y;
      if (Math.abs(dx) > 14 || Math.abs(dy) > 14) return;
      let hx = ch + Math.cos(o.angle), hy = sh + Math.sin(o.angle);
      const hl = Math.hypot(hx, hy);
      if (hl < 0.6) return; // opposing / crossing at a large angle: the reservation rule handles it
      hx /= hl; hy /= hl;
      const along = dx * hx + dy * hy;
      if (!(along > 0.4 || (along > -0.4 && v.id > o.id))) return; // v yields to vehicles ahead of it (ties by id), so the relation is acyclic
      for (let k = 0; k < 4; k++) {
        const t = k * 0.5;
        if (k === 0) { PR.x = v.x; PR.y = v.y; PR.a = v.angle; PO.x = o.x; PO.y = o.y; PO.a = o.angle; }
        else { predict(v, v.s + Math.max(v.v, 1.0) * t, PR); predict(o, o.s + o.v * t, PO); }
        if (rectsOverlap(PR.x, PR.y, PR.a, v.length, v.width, PO.x, PO.y, PO.a, o.length, o.width, -0.1)) {
          const g = Math.max(0.05, along - (v.length + o.length) / 2);
          if (g < Lgap) { Lgap = g; Lv = o.v; Lo = o; }
          return;
        }
      }
    });
  }
  /** Two roundabout vehicles that merge on a common road: both on the entry curves of one arm, or both on the exit curves into one arm (never a ring-lane pair). */
  function rbMergePair(v, o) {
    const a = v.m.rg, b = o.m.rg;
    if (!b || v.onRing || o.onRing || o.region === 2) return false;
    if (v.from === o.from && v.s < a.sA + 1 && o.s < b.sA + 1) return true;
    return v.m.to === o.m.to && v.s >= a.sB - 2 && o.s >= b.sB - 2;
  }
  /** Chaos mode, past the stop line: nearest vehicle ahead (own heading) whose rectangle overlaps v's lane-wide strip. */
  function worldLeader(v) {
    const ch = Math.cos(v.angle), sh = Math.sin(v.angle);
    const test = (o) => {
      if (o === v || o.gradeSeparated) return;
      const dx = o.x - v.x, dy = o.y - v.y;
      if (Math.abs(dx) > 40 || Math.abs(dy) > 40) return;
      const along = dx * ch + dy * sh;
      if (along <= 0.2 || along > 40) return;
      if (Math.cos(angDelta(o.angle, v.angle)) < 0.6) return;
      const lat = Math.abs(-dx * sh + dy * ch);
      if (lat >= (v.width + o.width) / 2 + 0.1) return;
      const g = along - (v.length + o.length) / 2;
      if (g < -0.3) return; // already side by side: never let overlapping vehicles block each other
      if (g < Lgap) { Lgap = g; Lv = o.v; Lo = o; }
    };
    gridEach(gExit, v.x, v.y, 41, test, v.m.to);
    if (v.region === 1) gridEach(gBox, v.x, v.y, 41, (o) => { if (o.m !== v.m) test(o); });
  }
  /** A vehicle swinging round a turn at the stop line must not sweep its tail into slow vehicles beside/behind it. */
  function swingYield(v) {
    const m = v.m;
    if ((m.turn !== "left" && m.turn !== "right") || v.stoppedT > 6) return;
    const sIn = v.s - m.stopS;
    if (sIn < -4 || sIn > v.length + 6) return;
    eachNear(v, (o) => {
      if (o === v || o.gradeSeparated || o.m === m || o.v > 1.5) return;
      const dx = o.x - v.x, dy = o.y - v.y;
      if (Math.abs(dx) > 14 || Math.abs(dy) > 14) return;
      const ch = Math.cos(v.angle), sh = Math.sin(v.angle);
      const along = dx * ch + dy * sh;
      if (along > 0.4 && (disc >= 1 || o.region !== 0)) return; // ahead is handled by the leader rules (except vehicles waiting at the line)
      for (let k = 0; k < 3; k++) {
        predict(v, v.s + Math.max(v.v, 1.0) * (0.6 * (k + 1)), PR);
        if (rectsOverlap(PR.x, PR.y, PR.a, v.length, v.width, o.x, o.y, o.angle, o.length, o.width, -0.1)) {
          // brake only as hard as needed: treat the intruded vehicle as a stationary obstacle at the swept distance
          const g = Math.max(0.05, 0.6 * k * Math.max(v.v, 1.0));
          if (g < Lgap) { Lgap = g; Lv = 0; Lo = o; }
          return;
        }
      }
    });
  }
  function findLeader(v) {
    Lgap = 1e9; Lv = 0; Lo = null;
    const m = v.m;
    if (v.region === 0) {
      if (v.bayed) { // in the lay-by: other bay vehicles (below) and any lane vehicle standing over the pocket
        const l = entryLists.get(v.eKey);
        if (l) for (let k = 0; k < l.length; k++) {
          const o = l[k];
          if (o.tpos <= v.tpos) break;
          const g = o.tpos - o.length - v.tpos;
          if (g < 20 && overlapLat(v, o) && g < Lgap) { Lgap = g; Lv = o.v; Lo = o; }
        }
      }
      else if (!v.gradeSeparated && apprLists.get(v.from) && apprLists.get(v.from)[v.idx2] === v) scanAppr(v);
      else scanList(entryLists.get(v.eKey), v, 0);
    } else if (v.region === 2) {
      if (!v.bayed) scanList(exitLists.get(v.xKey), v, 0);
    } else if (!m.rg || v.s >= m.rg.sB - 4) {
      const list = exitLists.get(v.li.exitKey);
      if (list && list.length) {
        const o = list[list.length - 1];
        const g = (m.exitS - v.s) + o.tpos - o.length;
        if (g < 40 && Math.abs(v.jit - o.jit) < (v.width + o.width) / 2 + 0.3 && g < Lgap) { Lgap = g; Lv = o.v; Lo = o; }
      }
    }
    if (v.bayRec && v.region !== 1) { // vehicles of the same bay (in the pocket, out of the lane lists) are leaders for those heading in
      const bl = bayLists.get(v.bayRec.so.id);
      if (bl) for (const o of bl) {
        if (o === v || o.tpos <= v.tpos) continue;
        const g = o.tpos - o.length - v.tpos;
        if (g < Lgap) { Lgap = g; Lv = o.v; Lo = o; }
      }
    }
    if (m.rg) { rbLeader(v); if (v.region === 1 || (v.region === 0 && m.stopS - v.s < 6)) tunnelLeader(v); }   // v0.13: a roundabout vehicle follows its ring lane; no mutual yield between ring and entry vehicles
    else {
    if (!m.gradeSep && (v.region >= 1 || m.stopS - v.s < 6)) tunnelLeader(v);
    if (disc < 1 && v.region >= 1 && !m.gradeSep) worldLeader(v);
    if (!m.gradeSep && (v.region === 1 || (v.region === 0 && m.stopS - v.s < 3))) swingYield(v);
    }
    if (v.region === 2 && gates.size && m.L - v.s < 80) { // exit onto a link road: the tail of the queue in the neighbouring junction is my leader
      const gt = gates.get(m.to);
      const ah = gt ? gt.ahead(v) : null;
      if (ah && ah.gap < Lgap) { Lgap = ah.gap; Lv = ah.v; Lo = null; }
    }
    if (m.gradeSep || v.region === 2) return;
    if (v.region === 0 && m.stopS - v.s > (Lo ? 30 : 42)) return;
    if (m.rg && v.region === 1) return;
    const ch = Math.cos(v.angle), sh = Math.sin(v.angle);
    gridEach(gBox, v.x, v.y, 41, boxLeaderTest);
    function boxLeaderTest(o) {
      if (o === v) return;
      if (m.rg && (o.from !== v.from || o.onRing || o.gradeSeparated)) return;   // roundabout: only the entry lane's own queue ahead of the stop line
      let g;
      if (o.m === m) {
        if (o.li !== v.li && o.m.exitS > o.m.stopS && Math.abs(o.li.off - v.li.off) > 1.2 && Math.abs(o.li.exitOff - v.li.exitOff) > 1.2) return;
        if (o.li === v.li || true) {
          if (o.s <= v.s) return;
          if ((o.li !== v.li || disc < 1) && !(Math.abs(o.lateral - v.lateral) < (v.width + o.width) / 2 + 0.2)) {
            // lateral offsets differ, but a vehicle swinging round the corner may still sweep over this one: test the rectangles a little ahead
            const dx = o.x - v.x, dy = o.y - v.y, along = dx * ch + dy * sh;
            if (!(along > 0 && along < 14 && rectsOverlap(v.x + ch * 1.2, v.y + sh * 1.2, v.angle, v.length, v.width, o.x, o.y, o.angle, o.length, o.width, -0.1))) return;
            g = Math.max(0.05, along - (v.length + o.length) / 2);
          } else
          g = o.s - o.length - v.s;
        }
      } else {
        const dx = o.x - v.x, dy = o.y - v.y;
        const along = dx * ch + dy * sh;
        if (along <= 0 || along > 30) return;
        const cr = Math.abs(-dx * sh + dy * ch);
        if (cr > (v.width + o.width) / 2 + 0.3) return;
        if (Math.cos(angDelta(o.angle, v.angle)) < 0.7) return;
        g = along - (v.length + o.length) / 2;
        if (g < -0.3) return; // already side by side: never let overlapping vehicles block each other
      }
      if (g < Lgap) { Lgap = g; Lv = o.v; Lo = o; }
    }
  }

  /* ---- reservation / grants ---- */
  function timeToCover(d, v0, a) {
    if (d <= 0) return 0;
    return (-v0 + Math.sqrt(v0 * v0 + 2 * a * d)) / a;
  }
  function zonesClear(v) {
    const m = v.m;
    for (const z of m.zones) {
      const distMe = z.sMe - v.s;
      const tIn = timeToCover(distMe, v.v, v.dyn.a);
      const tOut = tIn + (v.length + 1.5) / Math.max(3, v.v);
      const om = movs[z.o];
      for (const o of om.active) {
        let committed = o.granted || (o.s >= om.stopS && o.region !== 0);
        if (!committed) {
          // (a free left, rank < 1, also gives way to vehicles that are still pulling away from the line)
          if (om.rank <= m.rank || (o.v < 3 && m.rank >= 1) || om.stopS - o.s > Math.max(45, 3 * o.v) || om.sig === "red" || (o.stopLine && !(m.rank < 1 && o.v >= 0.3 && om.sig === "green"))) continue;
          if (om.sig === "amber" && o.v * o.v / (2 * o.dyn.b) < om.stopS - o.s) continue;
        }
        const dO = z.sOther - o.s;
        if (dO + o.length < -1.0) continue;
        const ve = Math.max(o.v, 2.0);
        const oIn = Math.max(0, dO) / ve, oOut = Math.max(0, dO + o.length) / ve;
        if (z.type === "merge") {
          if (dO < -0.3) continue;
          if (Math.abs(tIn - oIn) < 2.0) return false;
        } else {
          if (!(tOut + 1.2 <= oIn || tIn >= oOut + 1.5)) return false;
        }
      }
    }
    return true;
  }

  /** A turning vehicle swings toward its turn side: wait while another movement of its own approach is beside or ahead of it on that side. */
  function turnSideClear(v) {
    const turn = v.m.turn;
    if ((turn !== "left" && turn !== "right") || v.m.gradeSep) return true;
    const side = turn === "left" ? 1 : -1;
    const ch = Math.cos(v.angle), sh = Math.sin(v.angle);
    const mine = armVeh.get(v.from);
    if (!mine) return true;
    for (const o of mine) {
      if (o === v || o.from !== v.from || o.m === v.m || o.gradeSeparated || o.region > 1) continue;
      const dx = o.x - v.x, dy = o.y - v.y;
      const along = dx * ch + dy * sh, lat = (-dx * sh + dy * ch) * side;
      // behind v and in its lane strip (or tied and lower priority): it waits for v, not the other way round
      if (o.region === 0 && !(o.s > v.s + 0.3 || (o.s >= v.s - 0.3 && o.id < v.id)) && Math.abs(lat) < (v.width + o.width) / 2 + 0.1) continue;
      if (lat < -0.3 || lat > (v.width + o.width) / 2 + (disc < 1 ? 1.0 : 2.4)) continue;
      if (along < -(v.length + o.length) / 2 - 0.5 || along > (v.length + o.length) / 2 + 3.5) continue;
      if (o.region === 1 && o.s > v.s + 8) continue;
      return false;
    }
    return true;
  }
  const requesters = [];
  let dtG = 0.1;
  function decideGrants() {
    requesters.length = 0;
    for (const v of vehicles) {
      if (v.granted || v.region !== 0) { v.stopLine = false; continue; }
      const m = v.m, d = m.stopS - v.s;
      const sig = m.sig;
      const brake = v.v * v.v / (2 * v.dyn.b);
      let go = true;
      if (sig === "red") go = false;
      else if (sig === "amber") go = !(brake < d - 0.3);
      if (!go && (m.turn === "right" || m.turn === "u_turn") && m.phases.includes(sigIdx) && v.v < 1.5 && d < 3.5 &&
          (sigSub === "amber" || (sigSub === "allred" && sigRem > 0.6))) go = true;
      if (!go) { v.stopLine = true; continue; }
      const horizon = Math.max(12, brake + 8);
      if (d > horizon) { v.stopLine = false; continue; }
      v.stopLine = true; // until granted
      requesters.push(v);
    }
    requesters.sort((a, b) => (a.m.stopS - a.s) - (b.m.stopS - b.s));
    for (const v of requesters) {
      // blocked by an ungranted leader in the same lane?
      const list = entryLists.get(v.eKey);
      let blocked = false;
      const al = disc < 1 && !v.gradeSeparated ? apprLists.get(v.from) : null;
      if (al && al[v.idx2] === v) {
        let bg = 1e9, bo = null;
        for (let k = v.idx2 - 1; k >= 0; k--) {
          const o = al[k];
          if (o.u - v.u > 20) break;
          if (o.hi + 0.1 <= v.lo || o.lo - 0.1 >= v.hi) continue;
          const g = o.u - o.length - v.u;
          if (g < bg) { bg = g; bo = o; }
        }
        if (bo && !bo.granted) blocked = true;
      } else for (let k = v.idx - 1, c = 0; k >= 0 && c < 10; k--, c++) {
        const o = list[k];
        if (!overlapLat(v, o)) continue;
        if (!o.granted) blocked = true;
        break;
      }
      if (blocked) continue;
      const ex = exitLists.get(v.li.exitKey);
      if (ex && ex.length) { const o = ex[ex.length - 1]; if (o.tpos - o.length < 6) continue; }
      if (v.denyT < 5 && !turnSideClear(v)) { v.denyT += dtG; continue; } // (a wait timeout breaks any mutual waiting)
      if (v.m.rg ? ringEntryClear(v) : zonesClear(v)) { v.granted = true; v.stopLine = false; if (!v.act) { v.act = true; v.m.active.push(v); } }
    }
  }

  /* ---- dynamics ---- */
  function idm(v, v0, gap, dv) {
    const d = v.dyn;
    const vr = v.v / v0;
    let acc = d.a * (1 - vr * vr * vr * vr);
    if (gap < 1e8) {
      // without lane discipline everybody tailgates a little: smaller standstill gap and time headway
      const k0 = disc < 1 && !v.gradeSeparated ? 0.5 + 0.5 * disc : 1, kT = disc < 1 && !v.gradeSeparated ? 0.8 + 0.2 * disc : 1;
      // at highway speeds the time headway grows a little (keeps the car-following stable at 100+ km/h)
      const Teff = d.T * (v0 > 14 ? 1 + 0.35 * Math.min(1, (v0 - 14) / 14) : 1);
      const sStar = d.s0 * k0 + Math.max(0, v.v * Teff * kT + (v.v * dv) / (2 * Math.sqrt(d.a * d.b)));
      const g = Math.max(0.1, gap);
      acc -= d.a * (sStar / g) * (sStar / g);
    }
    return Math.max(-9, acc);
  }

  function filterShift(v) {
    // two-wheeler: find lateral position that clears the blocking leader
    const o = Lo; if (!o) return;
    const list = v.region === 0 ? entryLists.get(v.eKey) : v.region === 2 ? exitLists.get(v.xKey) : null;
    if (!list) return;
    const clear = (c) => {
      if (Math.abs(c) > v.maxJit + 1e-6) return false;
      for (let k = v.idx - 1, n = 0; k >= 0 && n < 8; k--, n++) {
        const q = list[k];
        if (q.tpos - q.length - v.tpos > 12) continue;
        if (Math.abs(c - q.jit - q.bay) < (v.width + q.width) / 2 + 0.05) return false;
      }
      return true;
    };
    const oj = o.jit + o.bay, cands = [oj + (v.width + o.width) / 2 + 0.16, oj - (v.width + o.width) / 2 - 0.16];
    let best = null;
    for (const c of cands) if (clear(c) && (best == null || Math.abs(c - v.jit) < Math.abs(best - v.jit))) best = c;
    if (best != null) v.jitT = best;
  }

  /* ---- lane discipline: lateral decisions ---- */
  const cands = new Float64Array(24), nb = [], bandLo = new Float64Array(16), bandHi = new Float64Array(16);
  const cPrefOk = (v, lo, hi) => v.cPref >= lo && v.cPref <= hi;
  const latRate = (v) => v.small ? 1.5 : v.type === "auto" ? 1.0 : 0.8;
  /** Pick a target lateral position across the whole inbound carriageway (region 0) for a chaos-mode vehicle. */
  function decideLateral(v) {
    const ai = armInfo.get(v.from), al = apprLists.get(v.from);
    if (!ai || !al || al[v.idx2] !== v) return;
    const hw = v.width / 2, clr = v.small || v.type === "auto" ? 0.3 : 0.5;
    if (v.cPref === undefined) v.cPref = v.c + ((v.id * 0.6180339) % 1 * 2 - 1) * (v.type === "car" || v.type === "auto" ? 1.0 : 0.4);
    const lo = ai.cLo + hw, hi = ai.cHi - hw;
    const cur = v.c;
    nb.length = 0;
    for (let k = v.idx2 - 1; k >= 0 && nb.length < 40; k--) { const o = al[k]; if (o.u - v.u > CH.SCAN) break; nb.push(o); }
    for (let k = v.idx2 + 1; k < al.length; k++) { const o = al[k]; if (v.u - o.u > 22) break; nb.push(o); }
    let n = 0;
    if (hi - lo < 0.3) cands[n++] = (lo + hi) / 2;
    else { { const nu = Math.max(5, Math.min(9, Math.round((hi - lo) / 0.9) + 1)); for (let i = 0; i < nu; i++) cands[n++] = lo + ((hi - lo) * i) / (nu - 1); }
      if (!v.small && cPrefOk(v, lo, hi)) cands[n++] = v.cPref; }
    cands[n++] = Math.max(lo, Math.min(hi, cur));
    // snug positions tight against the nearest neighbours (this is how bikes find the gaps between cars)
    let snug = 0;
    for (let q = 0; q < nb.length && snug < 6 && n < 15; q++) {
      const o = nb[q];
      if (o === v || o.u - o.length - v.u > 14 || v.u - v.length - o.u > 4) continue;
      for (const c3 of [o.hi + clr + hw + 0.02, o.lo - clr - hw - 0.02]) {
        if (c3 < lo || c3 > hi) continue;
        let dup = false;
        for (let k = 0; k < n; k++) if (Math.abs(cands[k] - c3) < 0.12) { dup = true; break; }
        if (!dup) { cands[n++] = c3; snug++; }
      }
    }
    let capStop = CH.G;
    if (v.stopLine) capStop = Math.min(CH.G, Math.max(0, v.m.stopS - v.s + (v.creep ? 2.0 : 0)));
    const pref = v.m.turn === "left" ? ai.kerbSide : v.m.turn === "right" ? -ai.kerbSide : 0;
    const span = Math.max(0.5, hi - lo);
    // heading for a kerbside stop: hug the kerb
    const stopSoon = v.rec && v.rec.state === 0 && v.rec.so.entry && v.rec.so.fHi - v.s < 60;
    const kerbP = stopSoon && !v.rec.so.bay ? ai.kerbSide : 0, bayP = stopSoon && v.rec.so.bay;
    // barricades: the closed band grows through the cone taper (anchored on the kerb side) and is forbidden ground
    let nBand = 0;
    if (hasClosures) for (const cl of v.m.closures) {
      if (v.s >= cl.sNear) continue;
      const a = Math.max(0, Math.min(1, (v.s + 8 - (cl.sFar - BARRICADE_TAPER)) / BARRICADE_TAPER));
      if (a <= 0) continue;
      const w = (cl.bHi - cl.bLo) * a;
      bandLo[nBand] = ai.kerbSide > 0 ? cl.bHi - w : cl.bLo; bandHi[nBand] = ai.kerbSide > 0 ? cl.bHi : cl.bLo + w; nBand++;
    }
    if (v.bl) { const dd = v.m.stopS - v.s; if (dd > v.bl.near && dd < v.bl.far) { bandLo[nBand] = v.bl.band[0]; bandHi[nBand] = v.bl.band[1]; nBand++; } }   // bus lane: forbidden ground for obeying vehicles
    if (v.dvs) for (const d of v.dvs) {   // v0.12 lane dividers: the line is a wall for respecting vehicles inside the stretch
      const dd = v.m.stopS - v.s;
      if (d.runs.some((r) => dd + v.length > r[0] && dd < r[1])) {
        if (nBand >= bandLo.length) break;
        if (cur < d.wall) { bandLo[nBand] = Math.max(d.wall, cur + hw); bandHi[nBand] = ai.cHi + 5; } else { bandLo[nBand] = ai.cLo - 5; bandHi[nBand] = Math.min(d.wall, cur - hw); }
        nBand++;
      }
    }
    if (ai.leftOnlyBand && v.m.turn !== "left") { bandLo[nBand] = ai.leftOnlyBand[0]; bandHi[nBand] = ai.leftOnlyBand[1]; nBand++; }   // the kerbside lane is for left turns only
    const vsmall = v.small, rateMove = 1.2;
    let best = -1e9, bestC = cur;
    for (let ci = 0; ci < n; ci++) {
      const c2 = cands[ci];
      if (nBand) { let bad = false; for (let b = 0; b < nBand; b++) if (c2 + hw > bandLo[b] + 0.05 && c2 - hw < bandHi[b] - 0.05) { bad = true; break; } if (bad) continue; }
      const stay = Math.abs(c2 - cur) < 0.04;
      // newly swept territory only: the vehicles in my own band (leader, follower) are not affected by my moving sideways
      const sLo = c2 < cur ? c2 - hw : cur + hw, sHi = c2 < cur ? cur - hw : c2 + hw;
      let gap = capStop, ok = true;
      for (let q = 0; q < nb.length && ok; q++) {
        const o = nb[q];
        if (o === v) continue;
        const inSweep = !(o.hi + clr <= sLo || o.lo - clr >= sHi);
        if (!inSweep) continue;
        const gA = o.u - o.length - v.u, gB = v.u - v.length - o.u;
        const inFinal = !(o.hi + clr <= c2 - hw || o.lo - clr >= c2 + hw);
        if (gA >= -0.01 && o.u > v.u) {
          if (inFinal && gA < gap) gap = gA;
          if (!stay && gA < v.dyn.s0 + 0.35 * v.v + 0.4) ok = false;
        } else if (gB >= -0.01) {
          if (!stay && gB < o.dyn.s0 + 0.5 * o.v + 0.4) ok = false;
        } else if (!stay) ok = false; // alongside: no room to swing across
      }
      if (!ok) continue;
      let dl = 1e9;
      for (let k = 0; k < ai.cl.length; k++) dl = Math.min(dl, Math.abs(c2 - ai.cl[k]));
      let score = gap - rateMove * Math.abs(c2 - cur) - disc * 34 * dl;
      if (!v.small) score -= (1 - disc) * 3 * Math.abs(c2 - v.cPref);
      if (pref) score -= disc * 14 * (pref > 0 ? (hi - c2) / span : (c2 - lo) / span);
      if (v.dvs) for (const d of v.dvs) { // lane divider ahead: pick the side of the line the turn needs before the stretch starts (30 m lookahead)
        const dd = v.m.stopS - v.s;
        if (d.need && dd >= d.far - 1 && dd < d.far + 30 && Math.sign(c2 - d.wall) !== d.need) score -= 60;
      }
      if (bayP) score -= 80 * Math.abs(c2 - ai.cl[0]) / span;
      if (kerbP) score -= 80 * (kerbP > 0 ? (hi - c2) / span : (c2 - lo) / span);
      if (score > best + 1e-9) { best = score; bestC = c2; }
    }
    v.jitT = bestC - v.li.c;
    void vsmall;
  }

  /* ---- world-space neighbour tests (lateral moves must never push a rectangle into another) ---- */
  function eachNear(v, fn) {
    if (v.region === 0) {
      const al = !v.gradeSeparated ? apprLists.get(v.from) : null;
      if (al && al[v.idx2] === v) {
        for (let k = v.idx2 - 1; k >= 0 && al[k].u - v.u < 16; k--) fn(al[k]);
        for (let k = v.idx2 + 1; k < al.length && v.u - al[k].u < 16; k++) fn(al[k]);
      } else {
        const l = entryLists.get(v.eKey);
        if (l) for (let k = Math.max(0, v.idx - 3); k < Math.min(l.length, v.idx + 4); k++) fn(l[k]);
      }
      if (v.m.stopS - v.s < 6) gridEach(gBox, v.x, v.y, 15, fn);
    } else {
      if (v.region === 2 || v.s > v.m.exitS - 14) gridEach(gExit, v.x, v.y, 15, fn, v.m.to);
      gridEach(gBox, v.x, v.y, 15, fn);
      if (v.region === 1 && disc < 1) gridEach(gExit, v.x, v.y, 15, (o) => { if (o.s - o.m.exitS < o.length + 1) fn(o); }, undefined, v.m.to); // long vehicles still clearing the box into other exits
      if (v.s - v.m.stopS < 10 && !v.gradeSeparated) {
        const al = nearStop.get(v.from);
        if (al) for (let k = 0; k < al.length; k++) fn(al[k]);
      }
    }
  }
  /** May v take lateral offset nj now? (rect test at the shifted position; a move that separates an existing overlap is fine) */
  function shiftFree(v, nj, nbay = v.bay) {
    const off = laneOff(v, v.s) + nj + v.lcOff + nbay + (v.li.xm ? xmShift(v) : 0);
    const nx = v.x + Math.sin(v.angle) * (v.lateral - off), ny = v.y - Math.cos(v.angle) * (v.lateral - off);
    let free = true;
    eachNear(v, (o) => {
      if (o === v || !free || o.gradeSeparated !== v.gradeSeparated) return;
      if (Math.abs(o.x - nx) > 9 || Math.abs(o.y - ny) > 9) return;
      if (!rectsOverlap(nx, ny, v.angle, v.length, v.width, o.x, o.y, o.angle, o.length, o.width, -0.12)) return;
      const dNew = Math.hypot(o.x - nx, o.y - ny), dOld = Math.hypot(o.x - v.x, o.y - v.y);
      if (dNew < dOld + 1e-6) free = false;
    });
    return free;
  }

  /** Past the stop line a chaos-mode vehicle relaxes its lateral offset toward the lane (tight to its own lane width). */
  const nearBox = [];
  function relaxLateral(v, dt) {
    const lim = latRate(v);
    const target = Math.max(-v.maxJit, Math.min(v.maxJit, v.jit));
    const dj = target - v.jit;
    if (Math.abs(dj) < 1e-4) { v.jitT = v.jit; return; }
    const nj = v.jit + Math.sign(dj) * Math.min(Math.abs(dj), lim * dt);
    const free = shiftFree(v, nj);
    if (free) { v.jit = nj; v.jitT = target; }
    else v.jitT = v.jit;
  }

  function steer(dt) {
    if (disc >= 1) return;
    for (const v of vehicles) {
      if (v.gradeSeparated) continue;
      if (v.region === 0) {
        if (time >= v.nextDec) { v.nextDec = time + CH.DT; if (!v.dwell && !v.bayed) decideLateral(v); }
      } else relaxLateral(v, dt);
    }
  }

  function accelerate() {
    for (const v of vehicles) {
      const m = v.m;
      findLeader(v);
      let gap = Lgap, lv = Lv;
      v.leadId = Lo ? (Lo.isGhost ? Object.getPrototypeOf(Lo).id : Lo.id) : 0;   // (read by the tests)
      if (disc >= 1 && v.small && Lo && Lgap < 8 && v.v < 5 && v.region !== 1) filterShift(v);
      if (v.stopLine && v.region === 0) {
        const g = m.stopS - v.s + (v.creep ? 2.0 : 0);
        if (g < gap) { gap = g; lv = 0; }
      }
      if (v.rec && v.rec.state === 0) { // heading for a stop: halt at the downstream end of the stopping box
        const g = v.rec.so.fHi - v.s;
        if (g > -3 && g < gap) { gap = g; lv = 0; }
      }
      if (hasClosures && v.region === 0 && m.closures.length && !v.gradeSeparated) {
        for (const cl of m.closures) { // a vehicle still in a closed lane must stop at the barricade
          if (v.s >= cl.sFar) continue;
          if (disc < 1 ? !(v.m.uAt && v.hi > cl.bLo + 0.05 && v.lo < cl.bHi - 0.05) : !(cl.lanes.has(v.li.lane) || (v.lcOff !== 0 && Math.abs(v.lcOff) > 0.9 && cl.lanes.has(v.lcFromLane)))) continue; // (still half in a closed lane counts)
          const g = cl.sFar - v.s - 0.6;
          if (g < gap) { gap = g; lv = 0; }
        }
      }
      const vl = m.vlim[Math.min(m.N - 1, Math.max(0, Math.floor(v.s)))] ;
      const v0 = v.svf * desiredMS(v.type, vl) * (v.rbSlow > time ? 0.8 : 1);
      v.acc = idm(v, Math.max(0.5, v0), gap, v.v - lv);
      v.gapL = gap;
      if (m.caps) for (const cp of m.caps) { // speed breaker: brake in time to be at the cap at the start of the zone, and keep to it inside
        if (v.s >= cp.b || v.v <= cp.cap) continue;
        const dz = cp.a - v.s;
        const need = dz > 0 ? (v.v * v.v - cp.cap * cp.cap) / (2 * Math.max(dz, 0.5)) : 2.5 + (v.v - cp.cap);
        if (need > 1.8) v.acc = Math.min(v.acc, -Math.min(9, need));
      }
      if (v.dwell) v.acc = v.v > 0.05 ? -4 : 0; // boarding: hold still
    }
  }

  /* ---- bus stops: dwell state machine, bay lateral movement ---- */
  /** May a vehicle leaving the lay-by pull out? No vehicle of the kerbside lane alongside or arriving within ~3 s. */
  function rejoinClear(v) {
    const list = v.region === 0 ? entryLists.get(v.eKey) : exitLists.get(v.xKey);
    if (!list) return true;
    for (const o of list) {
      if (o === v || o.dwell || (o.rec && o.rec.so.id === v.bayRec.so.id && o.v < 1)) continue; // (a bus queued for the same bay waits behind v)
      if (o.tpos - o.length > v.tpos + 6) continue;          // well ahead of v
      const gap = v.tpos - v.length - o.tpos;                  // from o's nose back to v's tail
      if (v.tpos - o.tpos > 70) continue;
      if (o.v < 0.5 && gap >= 0) continue;                      // stopped behind v: it is waiting for v, not in v's way
      if (gap < 5 || gap / Math.max(o.v, 1.0) < 3.2) return false;
    }
    return true;
  }
  function bayShift(v, so) {
    const m = v.m;
    const t = so.entry ? so.sm - (m.stopS - (v.s - v.length / 2)) : (v.s - v.length / 2 - m.exitS) - so.sm;
    const h = STOP_LEN_BAY / 2, ramp = Math.max(1, BAY_TAPER);
    const k = Math.min(Math.max(0, Math.min(1, (t + h) / ramp)), Math.max(0, Math.min(1, (h - t) / ramp)));
    return so.shift * k;
  }
  function stopsStep(dt) {
    dwellCount = 0;
    for (const v of vehicles) {
      let rec = v.rec;
      if (rec) {
        const so = rec.so;
        if (rec.state === 0) {
          if (v.v < 0.4 && v.s >= so.fLo + 0.3 && v.s <= so.fHi + 1.5) {
            rec.state = 1; rec.t = 0; v.dwell = true; v.hazard = true;
            const st = objStats[so.id]; st.stopped[v.type] = (st.stopped[v.type] || 0) + 1;
          }
        } else if (rec.state === 1) {
          rec.t += dt; objStats[so.id].dwell_s += dt;
          if (rec.t >= rec.dwell && (!so.bay || rejoinClear(v))) { rec.state = 2; v.dwell = false; v.hazard = false; nextRec(v); }
        }
        if (v.dwell) dwellCount++;
      }
      if (v.bayRec) {
        const br = v.bayRec;
        const tgt = bayShift(v, br.so);
        if (tgt > v.bay) { // swinging out: not into a vehicle beside, and no faster than a lane change
          let ns = Math.min(tgt, v.bay + 1.5 * dt);
          const list = v.region === 0 ? entryLists.get(v.eKey) : exitLists.get(v.xKey);
          if (list) for (const o of list) {
            if (o === v || o.tpos - o.length > v.tpos + 1.0 || o.tpos < v.tpos - v.length - 1.0) continue;
            if (Math.abs((o.jit + o.lcOff) - (v.jit + v.lcOff + ns)) < (v.width + o.width) / 2 + 0.15 && Math.abs((o.jit + o.lcOff) - (v.jit + v.lcOff + v.bay)) >= (v.width + o.width) / 2 - 0.05) { ns = v.bay; break; }
          }
          if (ns > v.bay && !shiftFree(v, v.jit, ns)) ns = v.bay;   // never swing the rectangle into a vehicle alongside
          v.bay = ns;
        } else v.bay = tgt;
        if (br.state === 2 && v.bay <= 0.01) { v.bay = 0; v.bayRec = v.rec && v.rec.so.bay ? v.rec : null; }
      } else if (v.rec && v.rec.so.bay) v.bayRec = v.rec;
    }
  }

  /* ---- lane-based mode: merging out of closed lanes, passing a dwelling vehicle ---- */
  function aheadInLane(v) {
    const list = entryLists.get(v.eKey);
    if (!list) return null;
    for (let k = v.idx - 1, c = 0; k >= 0 && c < 4; k--, c++) { const o = list[k]; if (overlapLat(v, o)) return o; }
    return null;
  }
  function laneGapOk(v, k, forced) {
    const own = entryLists.get(v.eKey); // nobody may be alongside in the lane being left (filtering two-wheelers sit beside each other)
    if (own) for (const o of own) { if (o !== v && o.tpos - o.length < v.tpos + 0.6 && o.tpos > v.tpos - v.length - 0.6) return false; }
    const list = entryLists.get(`${v.from}|${k}`);
    if (!list) return true;
    let gA = 1e9, fA = null, gB = 1e9, fB = null;
    for (const o of list) {
      if (o.tpos >= v.tpos) { const g = o.tpos - o.length - v.tpos; if (g < gA) { gA = g; fA = o; } }
      else { const g = v.tpos - v.length - o.tpos; if (g < gB) { gB = g; fB = o; } }
    }
    const needA = forced ? 1.0 : 2.0 + v.dyn.s0 * 0.5 + 0.5 * Math.max(0, v.v - (fA ? fA.v : v.v));
    const needB = fB ? (forced ? 0.8 + 0.3 * fB.v : fB.dyn.s0 + 1.0 + 0.9 * fB.v + 0.8 * Math.max(0, fB.v - v.v)) : 0;
    return gA > needA && gB > needB;
  }
  function changeLane(v, k) {
    const li = v.m.laneAt(k);
    if (!li) return false;
    v.lcOff = v.li.off - li.off; v.lcFrom = v.li.key; v.lcFromLane = v.li.lane;
    v.li = li; v.lane = k; v.eKey = li.key; v.idx = 0; // (lists are rebuilt next step)
    return true;
  }
  /** v0.11 lane changes: move into a lane of the movement's own set once it exists (lane discipline), and spread into a lane that has opened
   *  (an added lane) when the lane ahead is queued and the neighbour has the longer gap. Returns a target lane id or -1. */
  function laneSpreadTarget(v, m, ai) {
    const cur = v.li.lane, pc = ai.pos[cur];
    const open = (k) => !m.closures.some((c2) => v.s < c2.sNear && c2.lanes.has(k));
    const own = m.lanes.some((li) => li.lane === cur);
    const gapIn = (k) => { // free distance ahead in lane k
      const list = entryLists.get(`${v.from}|${k}`);
      let g = 1e9;
      if (list) for (const o of list) if (o !== v && o.tpos >= v.tpos) g = Math.min(g, o.tpos - o.length - v.tpos);
      return Math.min(g, m.stopS - v.s);
    };
    if (!own) { // wrong lane for the turn: head for the nearest lane of the movement that is open
      let bk = -1;
      for (const li of m.lanes) if (open(li.lane) && (bk < 0 || Math.abs(ai.pos[li.lane] - pc) < Math.abs(ai.pos[bk] - pc))) bk = li.lane;
      if (bk >= 0) return ai.ord[pc + Math.sign(ai.pos[bk] - pc)];
      return -1;
    }
    if (v.v > 3.5 || m.stopS - v.s < 6) return -1;
    const mine = gapIn(cur);
    if (mine > 22) return -1;
    let best = -1, bg = mine + 14;
    for (const dp of [-1, 1]) {
      const k = ai.ord[pc + dp];
      if (k == null || !open(k) || !m.lanes.some((li) => li.lane === k)) continue;
      const g = gapIn(k);
      if (g > bg) { bg = g; best = k; }
    }
    return best;
  }
  function laneChanges() {
    if (disc < 1 || !needLC) return;
    for (const v of vehicles) {
      if (v.region !== 0 || v.gradeSeparated || v.bayed || time < v.nextLc) continue;
      const m = v.m, ai = armInfo.get(v.from);
      if (!ai) continue;
      let target = -1, forced = false, mand = false;
      if (m.closures.length) {
        for (const cl of m.closures) {
          if (v.s >= cl.sNear || v.s < cl.sFar - (cl.mz || MERGE_ZONE) || !cl.lanes.has(v.li.lane)) continue;
          mand = true;   // a merge out of a closed or ending lane is never blocked by a divider
          // nearest lane that no pending closure of this movement closes
          const cur = v.li.lane, n = ai.cl.length, ps = ai.pos;
          const pz = (k) => (ps ? ps[k] : k);   // position across the road, kerb side first (lanes beyond a lane change are not in id order)
          let bk = -1;
          for (let k = 0; k < n; k++) {
            if (m.closures.some((c2) => v.s < c2.sNear && c2.lanes.has(k))) continue;
            if (bk < 0 || Math.abs(pz(k) - pz(cur)) < Math.abs(pz(bk) - pz(cur)) || (Math.abs(pz(k) - pz(cur)) === Math.abs(pz(bk) - pz(cur)) && pz(k) > pz(bk))) bk = k;
          }
          if (bk >= 0 && bk !== cur) target = ai.ord ? ai.ord[pz(cur) + Math.sign(pz(bk) - pz(cur))] : cur + Math.sign(bk - cur);
          forced = v.s > cl.sFar - FORCE_ZONE;
          break;
        }
      }
      if (target < 0 && dwellCount > 0 && m.turn !== "left" && !(v.rec && v.rec.state === 0 && v.rec.so.entry)) {
        const o = aheadInLane(v);
        if (o && (o.dwell || (o.rec && o.rec.state === 0 && o.v < 0.5)) && o.tpos - o.length - v.tpos < 28) {
          const k = ai.ord ? ai.ord[ai.pos[v.li.lane] + 1] : v.li.lane + 1;
          if (typeof v.li.lane === "number" && k != null && k < ai.cl.length && m.laneAt(k) && !m.closures.some((c2) => v.s < c2.sNear && c2.lanes.has(k))) target = k;
        }
      }
      if (target < 0 && ai.plan && !v.bl) target = laneSpreadTarget(v, m, ai);
      if (target < 0 && v.wantKerb && v.li.lane > 0 && m.stopS - v.s < v.bl.near) target = v.li.lane - 1;   // setback: the left-turner crosses into the bus lane
      if (target < 0) continue;
      v.nextLc = time + 0.4;
      if (!mand && v.dvs && dividerBlocks(v, target)) continue;   // v0.12 lane divider: stays in its lane, crosses once the divider ends
      if (laneGapOk(v, target, forced)) changeLane(v, target);
    }
  }

  function integrate(dt) {
    for (const v of vehicles) {
      const nv = Math.max(0, v.v + v.acc * dt);
      const os = v.s, ov = v.v, ox = v.x, oy = v.y, oa = v.angle;
      if (v.lcOff !== 0) { const st = LC_RATE * dt; v.lcOff = Math.abs(v.lcOff) <= st ? 0 : v.lcOff - Math.sign(v.lcOff) * st; }
      v.s += (v.v + nv) * 0.5 * dt;
      v.v = nv;
      v.stopped = nv < 0.5;
      if (nv > 1.0 || v.region !== 1) v.stuckT = 0; else v.stuckT += dt;
      if (v.dwell) { v.stoppedT = 0; v.jam = false; }
      else if (nv < 0.5) { v.stoppedT += dt; if (v.stoppedT > jamThresh) v.jam = true; }
      else if (nv > 2) { v.stoppedT = 0; v.jam = false; }
      if (v.jit !== v.jitT && !(disc < 1 && !v.gradeSeparated && v.region !== 0)) {
        const dj = v.jitT - v.jit, st = (disc < 1 && !v.gradeSeparated ? latRate(v) : 1.0) * dt;
        const nj = Math.abs(dj) <= st ? v.jitT : v.jit + Math.sign(dj) * st;
        if (v.gradeSeparated || shiftFree(v, nj)) v.jit = nj;
      }
      place(v);
      // hard non-penetration: a move that would drive v's rectangle into another's is cancelled (v stops)
      if (!v.gradeSeparated && v.s !== os) {
        // (safety net only: a lane-based vehicle on the entry road well clear of its leader cannot have run into anything)
        const far = disc >= 1 && v.region === 0 && v.lcOff === 0 && v.bay === 0 && v.jit === v.jitT && m0stop(v) > 8 && (!needLC || v.gapL > (v.s - os) + 1.5);
        if (!far && v.blockedT < 10 && hitsNeighbour(v, ox, oy, oa)) {
          v.s = os; v.v = 0; v.blockedT += dt; v.stopped = true; place(v);
          const o = hitBy;
          if (o && v.blockedT > 1.2 && o.small && o.region === 0 && !o.gradeSeparated) { // a bike gets out of the way
            const side = Math.sign(-(v.x - o.x) * Math.sin(o.angle) + (v.y - o.y) * Math.cos(o.angle)) || 1; // v is on o's `side`: move to the other
            const ai = armInfo.get(o.from);
            const lim = ai ? Math.max(o.maxJit, (ai.cHi - ai.cLo) / 2) : o.maxJit;
            const tgt = o.jit - side * 0.45;
            o.jitT = disc < 1 ? tgt : Math.max(-o.maxJit, Math.min(o.maxJit, tgt));
            void lim; o.nextDec = time + 1.5;
          }
        }
        else if (v.blockedT > 0) v.blockedT = Math.max(0, v.blockedT - dt);
      }
    }
  }
  const m0stop = (v) => v.m.stopS - v.s;
  let hitBy = null;
  function hitsNeighbour(v, ox, oy, oa) {
    let hit = false;
    hitBy = null;
    eachNear(v, (o) => {
      if (hit || o === v || o.gradeSeparated) return;
      if (Math.abs(o.x - v.x) > 14 || Math.abs(o.y - v.y) > 14) return;
      if (isRb && v.m.rg && o.m.rg && (v.onRing !== o.onRing || (v.onRing && v.m.rg.k !== o.m.rg.k))) return;   // v0.13: ring traffic has priority; an entrant, an exiting vehicle or a lane changer never freezes a ring vehicle
      if (!rectsOverlap(v.x, v.y, v.angle, v.length, v.width, o.x, o.y, o.angle, o.length, o.width, 0.08)) return;
      if (rectsOverlap(ox, oy, oa, v.length, v.width, o.x, o.y, o.angle, o.length, o.width, 0.08)) return; // already touching: let it move on
      hit = true; hitBy = o;
    });
    return hit;
  }

  function cleanup() {
    let w = 0;
    for (let i = 0; i < vehicles.length; i++) {
      const v = vehicles[i];
      const m = v.m, gate = gates.size ? gates.get(m.to) : null;
      const Lh = gate && gate.dm ? m.L + gate.dm : m.L;   // (a link whose roads overlap: handed over where the neighbour's road starts)
      if (gate ? v.s >= Lh : v.s - v.length / 2 >= m.L) {
        const a = appr[v.from];
        const dl = Math.max(0, time - v.tArr - freeTime(v.m0 || m, v));
        if (gate) {
          if (gate.accept(v, dl)) { // handed over to the neighbouring junction
            transferred++;
            a.delaySum += dl; a.count++; a.exits.push(time); noteClass(v, dl);
            binCount++;
            continue;
          }
          held++;
          v.s = Lh - 0.05; v.v = 0; v.acc = 0; v.stopped = true;
          place(v);
          vehicles[w++] = v;
          continue;
        }
        exited++;
        const tt = time - v.tArr;
        void tt;
        a.delaySum += dl; a.count++; a.exits.push(time); noteClass(v, dl);
        if (onExit) onExit(v, dl);
        binCount++;
      } else vehicles[w++] = v;
    }
    vehicles.length = w;
  }

  const sim = {
    get time() { return time; },
    vehicles,
    movements: movs.filter((m) => !m.variant || m.spawnable).map((m) => ({ key: m.key, pathKey: m.pathKey, share: m.share, from: m.from, to: m.to, turn: m.turn, zones: m.zones.length })),
    cycle_s: isSignal ? cycle : null,
    step(dt) {
      if (dt > 0.2) dt = 0.2;
      time += dt;
      dtG = dt;
      updateSignal(time);
      buildLists();
      spawnAll(dt);
      decideGrants();
      if (hasStops) stopsStep(dt);
      laneChanges();
      if (isRb) ringStep();
      steer(dt);
      accelerate();
      integrate(dt);
      if (hasDividers) trackDividers();
      cleanup();
      while (time - binStart >= HIST_BIN) {
        binStart += HIST_BIN;
        history.push({ t: binStart, exited: binCount, vpm: binCount * (60 / HIST_BIN) });
        binCount = 0;
        if (history.length > HIST_MAX) history.shift();
      }
    },
    /** Median-barrier bans: keys of the movements that are not simulated. */
    get banned() { return bannedKeys.slice(); },
    /** Per bus stop: how many vehicles of each class passed (seen), were picked to stop (flagged) and actually stopped. */
    objectStats() { return JSON.parse(JSON.stringify(objStats)); },
    /** v0.12: per lane divider, how many vehicles passed alongside it, how many of them respect it and how many changed side over its stretch. */
    dividerStats() { return JSON.parse(JSON.stringify(dvStats)); },
    get dwelling() { return dwellCount; },
    signalState(key) { return sigMap.get(key) || "none"; },
    phaseIndex() { return isSignal ? sigIdx : null; },
    phaseInfo() { return isSignal ? { index: sigIdx, sub: sigSub, remaining: sigRem } : null; },
    setDemandScale(x) { demand = Math.max(0, x); },
    /** Network hooks (see the header): an exit onto a link road, the plan of a vehicle that is about to arrive on an inbound arm, and handing it over. */
    setSignalOffset(x) { signalOffset = Number(x) || 0; },
    get signalOffset() { return signalOffset; },
    /** v0.18.1: the neighbour road's speed limit (km/h): over the last EXIT_BLEND_M of every path that ends on `armId` the speed profile moves to it smoothly (no step at the joint). */
    setExitLimit(armId, kmh) {
      const lim = Math.max(1, kmh / 3.6);
      for (const m of movs) {
        if (m.to !== armId || !m.vlim) continue;
        const N = m.N, n0 = Math.max(0, N - 1 - EXIT_BLEND_M), a = m.vlim[n0];
        for (let i = n0; i < N; i++) { const u = (i - n0) / Math.max(1, N - 1 - n0), e = u * u * (3 - 2 * u); m.vlim[i] = Math.min(m.vlim[i], a + (lim - a) * e) + 0 * e; }
        for (let i = N - 2; i >= 0; i--) m.vlim[i] = Math.min(m.vlim[i], Math.sqrt(m.vlim[i + 1] * m.vlim[i + 1] + 2 * 2.0));
        m.fsum = {};
      }
    },
    setGate(armId, gate) { if (gate) gates.set(armId, gate); else gates.delete(armId); },
    /** Choose the movement path (by the arm's turn shares) and lane a vehicle arriving on inbound arm `armId` will use. `uid` seeds the choice (deterministic). */
    planInbound(armId, uid, laneIdx = 0) {
      const gs = groups.filter((g) => g.from === armId && !g.fixed && g.subs.length);
      if (!gs.length) return null;
      const W = inboundW && inboundW[armId];
      let ws = gs.map((g) => (W && Number(W[g.turn]) > 0 ? Number(W[g.turn]) : 0));
      let tot = ws.reduce((a, b) => a + b, 0);
      if (!(tot > 0)) { ws = gs.map((g) => g.vol); tot = ws.reduce((a, b) => a + b, 0); }
      if (!(tot > 0)) { ws = gs.map(() => 1); tot = gs.length; }
      let x = hash2(uid, 91) * tot, gi = 0;
      for (; gi < gs.length - 1; gi++) { if (x < ws[gi]) break; x -= ws[gi]; }
      const g = gs[gi];
      let m = g.subs[0];
      if (g.subs.length > 1) { const u = hash2(uid, 92); m = g.subs[Math.max(0, g.cum.findIndex((c) => u < c))] || g.subs[g.subs.length - 1]; }
      return { m, li: nearestLane(m, laneIdx), key: m.key };
    },
    /** Room ahead of a vehicle of type `type` entering by `plan` with its front at the path start: { gap, v } of the nearest leader's tail, or null. */
    inboundLeader(plan, type) {
      if (!plan || !plan.li) return null;
      roomFor(plan.m, plan.li, VEHICLE_TYPES[type] || VEHICLE_TYPES.car, 0);
      return RoomL ? { gap: RoomR, v: RoomL.v } : null;
    },
    /** Hand a vehicle over: { id, type, svf, u1, u3, carry, v, s, dev, laneShift } onto plan.m. Returns the new vehicle or null (no room). */
    inject(plan, x) {
      if (!plan) return null;
      const arr = { t: time, id: x.id, type: x.type, n: ++plan.m.grp.n, salt: plan.m.grp.salt, svf: x.svf, u1: x.u1, u3: x.u3, carry: x.carry || 0 };
      const v = tryPlace(plan.m, arr, { s: x.s, v: x.v, li: plan.li, dev: x.dev || 0, laneShift: x.laneShift || 0 });
      if (v) v.tArr = time;
      return v;
    },
    setLaneDiscipline(x) {
      const nx = Math.max(0, Math.min(1, Number.isFinite(x) ? x : 1));
      if (nx >= 1 && disc < 1) for (const v of vehicles) v.jitT = Math.max(-v.maxJit, Math.min(v.maxJit, v.jit)); // pull back into lane
      disc = nx;
    },
    getLaneDiscipline() { return disc; },
    getDemandScale() { return demand; },
    setTwoWheelerShare(f) { twOverride = f == null ? null : Math.max(0, Math.min(0.95, f)); },
    getTwoWheelerShare() {
      if (twOverride != null) return twOverride;
      const e = baseMix.find(([k]) => k === "two_wheeler");
      const tot = baseMix.reduce((a, [, f]) => a + f, 0) || 1;
      return e ? e[1] / tot : 0;
    },
    /** Cheap live numbers for drawing (cached per step): queued vehicles per approach, vehicles on screen, vehicles waiting to enter. */
    live() {
      if (liveT !== time || liveN !== vehicles.length) {
        liveT = time; liveN = vehicles.length;
        for (const id in appr) live.perApproach[id].queue = 0;
        let q = 0;
        for (const v of vehicles) if (v.region === 0 && v.v < 1 && !v.dwell) { live.perApproach[v.from].queue++; q++; }
        live.queue = q; live.onScreen = vehicles.length; live.waiting = waiting;
      }
      return live;
    },
    stats() {
      const per = {};
      let dsum = 0, dcnt = 0, queueTot = 0, jammed = 0;
      for (const id in appr) per[id] = { queue: 0, throughput_vph: 0, avg_delay_s: 0 };
      for (const v of vehicles) {
        if (v.region === 0 && v.v < 1 && !v.dwell) { per[v.from].queue++; queueTot++; }
        if (v.jam) jammed++;
      }
      const win = Math.min(300, Math.max(time, 1));
      for (const id in appr) {
        const a = appr[id];
        let k = 0;
        const lim = time - win;
        // prune old entries lazily
        while (k < a.exits.length && a.exits[k] < lim) k++;
        if (k > 0) a.exits.splice(0, k);
        per[id].throughput_vph = (a.exits.length * 3600) / win;
        per[id].avg_delay_s = a.count ? a.delaySum / a.count : 0;
        dsum += a.delaySum; dcnt += a.count;
      }
      // throughput over last 60 s from bins (+ partial)
      let last6 = 0; const bins = history.slice(-6);
      for (const b of bins) last6 += b.exited;
      const span = bins.length * HIST_BIN + (time - binStart);
      const vpm = span > 0 ? ((last6 + binCount) * 60) / span : 0;
      return {
        time, spawned, exited, injected, transferred, held, dropped, inNetwork: vehicles.length, onScreen: vehicles.length, waiting, queue: queueTot, jammed,
        perApproach: per, avg_delay_s: dcnt ? dsum / dcnt : 0, throughput_vpm: vpm,
        bus_delay_s: byClass.busN ? byClass.busSum / byClass.busN : null, other_delay_s: byClass.busN && byClass.othN ? byClass.othSum / byClass.othN : null, busCount: byClass.busN, busDelaySum: byClass.busSum, otherCount: byClass.othN, otherDelaySum: byClass.othSum,
        history: history.map((h) => ({ ...h })),
      };
    },
  };
  return sim;
}
