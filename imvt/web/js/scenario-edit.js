// Pure scenario-mutation helpers used by the map editor. No DOM. Every function returns a NEW scenario
// (the input is never mutated). When an edit is not allowed the *same* object is returned, so callers can
// detect a rejected edit with `next === prev`.
import { cloneScenario, compassLabel, unservedMovements, moveKey } from "./logic.js";
import { destination, buildGeometry, armPoint } from "./geom.js";
import { simplifyShape } from "./simplify.js";
import { gradeSepOf } from "./destinations.js";
import { bearingOfXY, snapAngle, toLatLon, toXY } from "./geo.js";

export const LIMITS = { lanes: [0, 8], median: [0, 30], length: [15, 2000] };
export const DEFAULT_ARM = { lanes: 2, exit_lanes: 2, lane_width_m: 3.5, length_m: 120, median_m: 0 };
export const MAX_SHAPE_POINTS = 200;  // mirrors imvt/models.py Approach.shape
export const SHAPE_LIMIT_M = 2000;   // v0.13.2: mirrors imvt/models.py Approach.shape (a road is up to 2 km long)
export const MIN_SHAPE_RADIUS_M = 4; // first breakpoint must be at least this far from the centre
export const MAX_ROADS = 12;         // mirrors the validator in imvt/models.py
export const MAX_OFFSET_M = 150;     // attach_offset_m limit
export const DEFAULT_SPEED_KMH = 40;
export const SPEED_LIMITS = [10, 120]; // mirrors Approach.speed_kmh
export const SERVICE_GAP_M = 3;      // separator strip between a main road's kerb and its service road's kerb
export const MIN_ARM_GAP_DEG = 15;   // arms closer than this overlap visually (unless grouped or joining apart)
export const MIN_JOIN_SEPARATION_M = 5;
export const EST_VPH_PER_LANE = 450; // secondary-class default (matches the backend)
const SPLIT = { left: 0.2, through: 0.6, right: 0.2 };
const TURNS3 = ["left", "through", "right"];

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const mod360 = (d) => ((d % 360) + 360) % 360;
const angGap = (a, b) => { const d = Math.abs(a - b) % 360; return Math.min(d, 360 - d); };
const round1 = (v) => Math.round(v * 10) / 10;
const round2f = (v) => Math.round(v * 100) / 100;

/** Normalise a bearing to [0, 360) with 1 decimal (never returns 360). */
export function normBearing(deg) {
  let b = round1(mod360(Number(deg) || 0));
  if (b >= 360) b = 0;
  return b;
}

/** Normalise a bearing to [0, 360) with 2 decimals (0.01 deg; at 100 m that is under 2 cm). Used for free dragging and typed values. */
export function normBearingFine(deg) {
  let b = round2f(mod360(Number(deg) || 0));
  if (b >= 360) b = 0;
  return b;
}

/** Compass id for a new arm, de-duplicated against `taken` (N, N2, N3, ...). */
export function uniqueArmId(bearing, taken) {
  const base = compassLabel(bearing);
  const set = new Set(taken);
  if (!set.has(base)) return base;
  for (let n = 2; n < 100; n++) if (!set.has(`${base}${n}`)) return `${base}${n}`;
  return `${base}${Date.now() % 1000}`;
}

const armOf = (s, id) => s.approaches.find((a) => a.id === id);
const round2 = (v) => Math.round(v * 100) / 100;
const round4 = (v) => Math.round(v * 1e4) / 1e4;
const offOf = (arm) => (arm && Array.isArray(arm.attach_offset_m) ? [arm.attach_offset_m[0] || 0, arm.attach_offset_m[1] || 0] : [0, 0]);
/** Bearing with 4 decimals (keeps road ends fixed when roads are re-aimed). */
const normBearing4 = (deg) => { let b = round4(mod360(Number(deg) || 0)); if (b >= 360) b = 0; return b; };
const isService = (a) => a && a.role === "service";
/** Service roads that run beside the main road `id`. */
export const serviceRoadsOf = (s, id) => s.approaches.filter((a) => isService(a) && a.service_of === id);
/** The main road and its service roads (they are edited and rotated together). */
const groupIds = (s, id) => { const a = armOf(s, id); const main = a && isService(a) ? a.service_of : id; return [main, ...serviceRoadsOf(s, main).map((x) => x.id)]; };
export const getOneWay = (arm) => (arm.exit_only || arm.lanes === 0 ? "exit" : arm.exit_lanes === 0 ? "entry" : "both");

/** Estimated volume (veh/h) for each available turn of an arm with `lanes` entry lanes: 450/lane, split 60/20/20 renormalised. */
export function estimateVolumes(lanes, turns) {
  const total = EST_VPH_PER_LANE * lanes;
  const sum = turns.reduce((acc, t) => acc + SPLIT[t], 0) || 1;
  const out = {};
  for (const t of turns) out[t] = Math.round((total * SPLIT[t]) / sum);
  return out;
}

function destTurns(s, arm) {
  return TURNS3.filter((t) => destination(s, arm.id, t) != null);
}

/** Ensure every enterable arm has a movement for each turn that has a destination (new ones get estimated volumes). Mutates `s`. */
function syncMovements(s) {
  for (const arm of s.approaches) {
    if (arm.exit_only || arm.lanes < 1) continue;
    const turns = destTurns(s, arm);
    const est = estimateVolumes(arm.lanes, turns);
    for (const t of turns) {
      if (!s.movements.some((m) => m.from_approach === arm.id && m.turn === t)) {
        s.movements.push({ from_approach: arm.id, turn: t, volume_vph: est[t], allowed: true, grade_separated: false, volume_source: "estimated" });
      }
    }
  }
}

/** Remove phase refs to unknown approaches / non-existent movements and drop empty phases. Mutates `s`. */
function prunePhases(s) {
  const ids = new Set(s.approaches.map((a) => a.id));
  const have = new Set(s.movements.map((m) => moveKey(m.from_approach, m.turn)));
  const phases = s.control?.phases || [];
  for (const p of phases) p.movements = (p.movements || []).filter((r) => ids.has(r.from_approach) && have.has(moveKey(r.from_approach, r.turn)));
  s.control.phases = phases.filter((p) => p.movements.length > 0);
}

/** Signal control: make sure every at-grade movement with traffic is served; recreate one phase per approach if empty. Mutates `s`. */
function ensureServed(s) {
  if (s.control?.type !== "signal") return;
  prunePhases(s);
  const phases = s.control.phases;
  if (!phases.length) {
    for (const arm of s.approaches) {
      if (arm.exit_only || arm.lanes < 1) continue;
      const refs = s.movements.filter((m) => m.from_approach === arm.id && m.allowed).map((m) => ({ from_approach: arm.id, turn: m.turn }));
      if (refs.length) phases.push({ name: `${arm.id} approach`, green_s: 30, movements: refs });
    }
    return;
  }
  for (const u of unservedMovements(s)) {
    const own = armOf(s, u.from_approach);
    const host = phases.find((p) => p.movements.some((r) => r.from_approach === u.from_approach))
      || (isService(own) && phases.find((p) => p.movements.some((r) => r.from_approach === own.service_of)));
    if (host) host.movements.push({ from_approach: u.from_approach, turn: u.turn });
    else phases.push({ name: `${u.from_approach} approach`, green_s: 30, movements: [{ from_approach: u.from_approach, turn: u.turn }] });
  }
}

function finish(s) {
  syncMovements(s);
  ensureServed(s);
  pruneObjects(s);
  sanitizeBusLanes(s);
  sanitizeLaneChanges(s);   // v0.11
  return s;
}

/* ---------- bus lane (v0.10): a buses-only kerbside entry lane on part or all of a road ---------- */
export const BUS_LANE = { defaultStart: 290, defaultEnd: 30, defaultCompliance: 0.7, minLength: 10, maxStart: 2000, maxEnd: 200 };

/** Why a road cannot have a bus lane (plain words), or null when it can. */
export function busLaneBlock(scenario, arm) {
  if (!arm) return "No road selected";
  if (arm.exit_only || !(arm.lanes > 0)) return "Needs an entry lane: this road is exit only";
  if (arm.lanes < 2) return "Needs at least 2 entry lanes (one stays open for other traffic)";
  if (arm.kerb_lane_left_only) return "The kerbside lane is reserved for left turns";
  if (scenario && scenario.control && scenario.control.type !== "signal") return "Bus lanes are modelled at signalised junctions";
  return null;
}

/** A valid bus lane for road `a`: end 0-200 m, start null (whole road) or from end + 10 m up to the road length (max 2000), compliance 0-1. */
export function normBusLane(bl, a, prefer = "end") {
  const len = Math.max(LIMITS.length[0], Number(a.length_m) || DEFAULT_ARM.length_m);
  const num = (v, d) => (Number.isFinite(Number(v)) && v !== null && v !== "" ? Number(v) : d);
  const startMax = Math.min(BUS_LANE.maxStart, len);
  let end = clamp(Math.round(num(bl.end_m, BUS_LANE.defaultEnd)), 0, Math.min(BUS_LANE.maxEnd, startMax - BUS_LANE.minLength));
  let start = bl.start_m == null ? null : clamp(Math.round(num(bl.start_m, BUS_LANE.defaultStart)), 0, startMax);
  if (start != null && start < end + BUS_LANE.minLength) {
    if (prefer === "start") end = Math.max(0, start - BUS_LANE.minLength); else start = end + BUS_LANE.minLength;
  }
  return { start_m: start, end_m: end, compliance: clamp(Math.round(num(bl.compliance, BUS_LANE.defaultCompliance) * 100) / 100, 0, 1) };
}

/** Drop bus lanes a road can no longer have (fewer than 2 entry lanes, exit only, left-only kerb lane) and keep the rest inside the road. Mutates `s`. */
function sanitizeBusLanes(s) {
  for (const a of s.approaches) {
    if (!a.bus_lane) continue;
    if (a.exit_only || !(a.lanes >= 2) || a.kerb_lane_left_only) { a.bus_lane = null; continue; }
    a.bus_lane = normBusLane(a.bus_lane, a);
  }
}

/** Switch the bus lane of road `id` on (whole road, 30 m setback, 70 % obeyed) or off. Returns the same scenario when the road cannot have one. */
export function setBusLane(scenario, id, on) {
  const arm = armOf(scenario, id);
  if (!arm) return scenario;
  if (!on) {
    if (!arm.bus_lane) return scenario;
    const s = cloneScenario(scenario);
    armOf(s, id).bus_lane = null;
    return s;
  }
  if (arm.bus_lane || busLaneBlock(scenario, arm)) return scenario;
  const s = cloneScenario(scenario);
  armOf(s, id).bus_lane = normBusLane({ start_m: null, end_m: BUS_LANE.defaultEnd, compliance: BUS_LANE.defaultCompliance }, armOf(s, id));
  return s;
}

/** Change where the bus lane runs. patch: { whole: true } (start_m = null) | { part: true } (default start) | { start_m, end_m, keep } (metres from the stop line; `keep` = the end that stays put when they meet). */
export function setBusLaneSpan(scenario, id, patch) {
  const arm = armOf(scenario, id);
  if (!arm || !arm.bus_lane) return scenario;
  const cur = arm.bus_lane;
  const next = { ...cur };
  let prefer = "end";
  if (patch.whole) next.start_m = null;
  if (patch.part && next.start_m == null) next.start_m = Math.min(BUS_LANE.defaultStart, arm.length_m);
  if (patch.start_m !== undefined) { next.start_m = patch.start_m; prefer = "start"; }
  if (patch.end_m !== undefined) next.end_m = patch.end_m;
  if (patch.keep === "start" || patch.keep === "end") prefer = patch.keep;   // which end stays put when the two come within 10 m (map handles)
  const bl = normBusLane(next, arm, prefer);
  if (bl.start_m === cur.start_m && bl.end_m === cur.end_m) return scenario;
  const s = cloneScenario(scenario);
  armOf(s, id).bus_lane = { ...bl, compliance: cur.compliance };
  return s;
}

/** Share of other vehicles that keep out of the bus lane (0-1). */
export function setBusCompliance(scenario, id, share) {
  const arm = armOf(scenario, id);
  if (!arm || !arm.bus_lane || !Number.isFinite(Number(share))) return scenario;
  const v = clamp(Math.round(Number(share) * 100) / 100, 0, 1);
  if (v === arm.bus_lane.compliance) return scenario;
  const s = cloneScenario(scenario);
  armOf(s, id).bus_lane.compliance = v;
  return s;
}

/** Check bearings of the other arms keep at least MIN_ARM_GAP_DEG from `bearing`. */
export function bearingFree(s, bearing, exceptId = null) {
  const skip = new Set(exceptId ? groupIds(s, exceptId) : []);
  const me = exceptId ? armOf(s, exceptId) : null;
  // Roads only overlap when they leave from (nearly) the same joining point at a similar angle. Roads the user grouped
  // as parallel, and roads whose joining points are apart, may run side by side at any angle (split carriageways,
  // parallel roads aligned to the map).
  const sameGroup = (a) => !!(me && me.parallel_group && a.parallel_group === me.parallel_group);
  const apart = (a) => {
    if (!me) return false;
    const p = me.attach_offset_m || [0, 0], q = a.attach_offset_m || [0, 0];
    return Math.hypot((p[0] || 0) - (q[0] || 0), (p[1] || 0) - (q[1] || 0)) >= MIN_JOIN_SEPARATION_M;
  };
  return s.approaches.every((a) => skip.has(a.id) || sameGroup(a) || apart(a) || angGap(a.bearing_deg, bearing) >= MIN_ARM_GAP_DEG);
}

/** Add a road at `bearing` (deg). opts: { length_m, name, lanes, exit_lanes }. New arms get a compass id. */
export function addArm(scenario, bearing, opts = {}) {
  if (scenario.approaches.length >= MAX_ROADS) return scenario;
  const b = normBearing(bearing);
  if (!bearingFree(scenario, b)) return scenario;
  const s = cloneScenario(scenario);
  const id = uniqueArmId(b, s.approaches.map((a) => a.id));
  s.approaches.push({
    id, name: opts.name || "", bearing_deg: b,
    lanes: opts.lanes ?? DEFAULT_ARM.lanes, exit_lanes: opts.exit_lanes ?? DEFAULT_ARM.exit_lanes,
    lane_width_m: DEFAULT_ARM.lane_width_m, free_left: false, kerb_lane_left_only: false, speed_kmh: DEFAULT_SPEED_KMH, exit_only: false, median_m: 0,
    length_m: clamp(Math.round(opts.length_m ?? DEFAULT_ARM.length_m), ...LIMITS.length), shape: [],
    attach_offset_m: [0, 0], role: "main", service_of: null, flyover: false, grade_sep: "none",
  });
  return finish(s);
}

/**
 * Delete a road with its movements and phase refs. A junction keeps >= 2 roads.
 * Deleting a main road that has service roads: opts.services = true deletes them too; false keeps them as ordinary roads.
 * Deleting a service road just removes it (the main road keeps its flyover).
 */
export function deleteArm(scenario, id, opts = {}) {
  const arm = armOf(scenario, id);
  if (!arm) return scenario;
  const gone = new Set([id]);
  if (!isService(arm) && opts.services) for (const x of serviceRoadsOf(scenario, id)) gone.add(x.id);
  if (scenario.approaches.length - gone.size < 2) return scenario;
  const s = cloneScenario(scenario);
  s.approaches = s.approaches.filter((a) => !gone.has(a.id));
  for (const a of s.approaches) if (isService(a) && !s.approaches.some((m) => m.id === a.service_of)) { a.role = "main"; a.service_of = null; }
  s.movements = s.movements.filter((m) => !gone.has(m.from_approach));
  prunePhases(s);
  if (isService(arm)) applyFlyoverRules(s, arm.service_of);
  return finish(s);
}

/**
 * Set an arm's bearing (and optionally its drawn length). Ids stay stable. Rejected when too close to another arm. A main road's service roads turn with it.
 * Default: bearing to 0.1 deg and length to whole metres. opts.precise: bearing to 0.01 deg and length to 0.01 m (free dragging, typed values).
 * A curved road's chain turns about the road's joining point, so its first segment keeps matching bearing_deg.
 */
export function setArmBearing(scenario, id, bearing, length_m, opts = {}) {
  const arm = armOf(scenario, id);
  if (!arm || !Number.isFinite(Number(bearing))) return scenario;
  const fine = !!opts.precise;
  const b = fine ? normBearingFine(bearing) : normBearing(bearing);
  if (!bearingFree(scenario, b, id)) return scenario;
  const curved = Array.isArray(arm.shape) && arm.shape.length > 0;
  const lenOf = (v) => (fine ? clamp(round2f(v), ...LIMITS.length) : clamp(Math.round(v), ...LIMITS.length));
  const len = length_m == null || curved || !Number.isFinite(Number(length_m)) ? arm.length_m : lenOf(length_m);
  if (b === arm.bearing_deg && len === arm.length_m) return scenario;
  const s = cloneScenario(scenario);
  const a = armOf(s, id);
  const delta = b - arm.bearing_deg;
  if (curved) { // rotate the whole breakpoint chain with the road, about the joining point
    const d = (delta * Math.PI) / 180, c = Math.cos(d), sn = Math.sin(d), o = offOf(arm), rd = fine ? round2f : round1;
    a.shape = arm.shape.map(([x, y]) => { const dx = x - o[0], dy = y - o[1]; return [rd(o[0] + dx * c + dy * sn), rd(o[1] - dx * sn + dy * c)]; });
  }
  a.bearing_deg = b;
  a.length_m = len;
  if (!isService(arm) && delta !== 0) {
    for (const sv of serviceRoadsOf(s, id)) rotateArm(sv, delta);
  }
  return finish(s);
}

/** Set a road's bearing exactly (typed value; 0.01 deg resolution). The road turns about the junction; its length stays. */
export const setBearing = (scenario, id, deg) => setArmBearing(scenario, id, deg, null, { precise: true });

/** Turn a road by `deltaDeg` (positive = clockwise) about the junction: the keyboard and button nudges (0.5 deg, Shift 0.1 deg). */
export function nudgeBearing(scenario, id, deltaDeg) {
  const arm = armOf(scenario, id);
  if (!arm || !Number.isFinite(Number(deltaDeg))) return scenario;
  return setArmBearing(scenario, id, arm.bearing_deg + Number(deltaDeg), null, { precise: true });
}

/** Where a straight road ends, unrounded (local metres), given its stop-line distance. */
export function exactEnd(arm, stopDist = 12) {
  const b = (arm.bearing_deg * Math.PI) / 180, r = stopDist + (arm.length_m || DEFAULT_ARM.length_m), o = offOf(arm);
  return [o[0] + Math.sin(b) * r, o[1] + Math.cos(b) * r];
}

const stopDistOf = (s, id) => { const g = buildGeometry(s).arms.find((x) => x.id === id); return g ? g.stopDist : 12; };
/** Snap step for an edit: opts.snap (degrees, 0 = off); the old opts.free === false still means 5 deg. */
const snapStep = (opts) => (opts && opts.snap != null ? opts.snap : opts && opts.free === false ? 5 : 0);

/**
 * Put the far end of a road at `pt` (local metres from the junction centre).
 * Straight road: bearing and length follow the point (bearing to 0.01 deg, length to 0.01 m; no pixel or 5-degree steps). The stop-line distance is
 * re-measured for the new bearing so the end lands exactly on `pt` (unless the length limits clamp it). Curved road: moves the last breakpoint.
 * opts: { snap: degrees (0 = free, the default), stopDist, followServices }. Returns the same scenario when rejected (too close to another road).
 */
export function setRoadEnd(scenario, id, pt, opts = {}) {
  const arm = armOf(scenario, id);
  if (!arm || !pt || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) return scenario;
  if (isCurved(arm)) return moveShapePoint(scenario, id, arm.shape.length - 1, pt, opts);
  const o = offOf(arm), vx = pt[0] - o[0], vy = pt[1] - o[1], dist = Math.hypot(vx, vy);
  if (dist < 1e-6) return scenario;
  const b = snapAngle(bearingOfXY(vx, vy), snapStep(opts));
  const D = opts.stopDist != null ? opts.stopDist : stopDistOf(scenario, id);
  let next = setArmBearing(scenario, id, b, dist - D, { precise: true });
  if (next !== scenario && opts.refine !== false) {
    const D2 = stopDistOf(next, id);
    if (Math.abs(D2 - D) > 1e-6) next = setArmBearing(next, id, b, dist - D2, { precise: true });
  }
  return next;
}

/** Move the road end (or breakpoint `index`) by (dx, dy) metres: Alt+arrow keys (1 m, Shift 0.2 m). */
export function moveRoadPoint(scenario, id, index, dx, dy, opts = {}) {
  const arm = armOf(scenario, id);
  if (!arm) return scenario;
  if (isCurved(arm)) {
    const i = index == null || index < 0 || index >= arm.shape.length ? arm.shape.length - 1 : index;
    const p = arm.shape[i];
    return moveShapePoint(scenario, id, i, [p[0] + dx, p[1] + dy], opts);
  }
  const D = opts.stopDist != null ? opts.stopDist : stopDistOf(scenario, id), e = exactEnd(arm, D);
  return setRoadEnd(scenario, id, [e[0] + dx, e[1] + dy], { ...opts, stopDist: D });
}

/** Exact length of a straight road in metres (0.01 m resolution, 40-2000). A curved road's length follows its breakpoints (rejected). */
export function setLengthExact(scenario, id, length_m) {
  const arm = armOf(scenario, id);
  if (!arm || isCurved(arm) || !Number.isFinite(Number(length_m))) return scenario;
  const len = clamp(round2f(Number(length_m)), ...LIMITS.length);
  if (len === arm.length_m) return scenario;
  const s = cloneScenario(scenario);
  armOf(s, id).length_m = len;
  for (const sv of serviceRoadsOf(s, id)) if (!isCurved(sv)) sv.length_m = len;
  sanitizeLaneChanges(s);   // v0.11: changes stay inside the road
  return s;
}

/** Speed limit in km/h, whole numbers 10-120. */
export function setSpeed(scenario, id, kmh) {
  const arm = armOf(scenario, id);
  if (!arm || !Number.isFinite(Number(kmh))) return scenario;
  const v = clamp(Math.round(Number(kmh)), ...SPEED_LIMITS);
  if (v === (arm.speed_kmh ?? DEFAULT_SPEED_KMH)) return scenario;
  const s = cloneScenario(scenario);
  armOf(s, id).speed_kmh = v;
  return s;
}

/** Kerbside entry lane reserved for left turns. Needs at least 2 entry lanes (one lane would carry nothing else). */
export function setKerbLeftOnly(scenario, id, on) {
  const arm = armOf(scenario, id);
  if (!arm || !!arm.kerb_lane_left_only === !!on) return scenario;
  if (on && (arm.exit_only || arm.lanes < 2 || arm.bus_lane)) return scenario;   // (the kerbside lane cannot be both left-only and a bus lane)
  const s = cloneScenario(scenario);
  armOf(s, id).kerb_lane_left_only = !!on;
  return finish(s);
}

export function setLength(scenario, id, length_m) {
  const arm = armOf(scenario, id);
  if (!arm) return scenario;
  if (arm.shape && arm.shape.length) return scenario;   // a curved road's length follows its breakpoints
  const len = clamp(Math.round(Number(length_m) || DEFAULT_ARM.length_m), ...LIMITS.length);
  if (len === arm.length_m) return scenario;
  const s = cloneScenario(scenario);
  armOf(s, id).length_m = len;
  for (const sv of serviceRoadsOf(s, id)) if (!(sv.shape && sv.shape.length)) sv.length_m = len;
  sanitizeLaneChanges(s);   // v0.11
  return s;
}

/** Set entry ("entry") or exit ("exit") lane count. Entry 0 makes the arm exit-only; an arm keeps at least one lane overall. */
export function setLanes(scenario, id, which, n) {
  const arm = armOf(scenario, id);
  if (!arm || (which !== "entry" && which !== "exit")) return scenario;
  const v = clamp(Math.round(Number(n)), ...LIMITS.lanes);
  const cur = which === "entry" ? (arm.exit_only ? 0 : arm.lanes) : arm.exit_lanes;
  if (v === cur) return scenario;
  const otherNow = which === "entry" ? arm.exit_lanes : (arm.exit_only ? 0 : arm.lanes);
  if (v === 0 && otherNow === 0) return scenario;
  const s = cloneScenario(scenario);
  const a = armOf(s, id);
  if (which === "entry") {
    const old = cur;
    a.lanes = v;
    a.exit_only = v === 0;
    if (v === 0) { s.movements = s.movements.filter((m) => m.from_approach !== id); a.flyover = false; a.grade_sep = "none"; }
    else if (old > 0) {
      // keep estimated volumes proportional to the number of lanes
      for (const m of s.movements) if (m.from_approach === id && m.volume_source === "estimated") m.volume_vph = Math.round((m.volume_vph * v) / old);
    }
  } else {
    a.exit_lanes = v;
    if (v === 0) a.median_m = 0;
  }
  if (a.lanes === 0 || a.exit_lanes === 0) a.median_m = 0;
  if (a.lanes < 2 && a.kerb_lane_left_only) a.kerb_lane_left_only = false;   // a left-only kerb lane needs another lane for the rest
  return finish(s);
}

/** Central divider width in metres: 0 = painted line; clamped 0-30. */
export function setMedian(scenario, id, metres) {
  const arm = armOf(scenario, id);
  if (!arm) return scenario;
  const v = clamp(Math.round((Number(metres) || 0) * 2) / 2, ...LIMITS.median);
  if (v === (arm.median_m || 0)) return scenario;
  const s = cloneScenario(scenario);
  armOf(s, id).median_m = v;
  return s;
}

/** Traffic direction on an arm: "both" (two-way), "entry" (traffic only enters the junction) or "exit" (leaves only). */
export function setOneWay(scenario, id, mode) {
  const arm = armOf(scenario, id);
  if (!arm || !["both", "entry", "exit"].includes(mode)) return scenario;
  if (getOneWay(arm) === mode) return scenario;
  if (mode === "exit" && scenario.approaches.every((a) => a.id === id || getOneWay(a) === "entry")) {
    // somebody must still be able to enter the junction
    return scenario;
  }
  const s = cloneScenario(scenario);
  const a = armOf(s, id);
  if (mode === "both") {
    if (a.exit_only || a.lanes === 0) { a.lanes = DEFAULT_ARM.lanes; a.exit_only = false; }
    if (a.exit_lanes === 0) a.exit_lanes = DEFAULT_ARM.exit_lanes;
  } else if (mode === "entry") {
    if (a.exit_only || a.lanes === 0) { a.lanes = Math.max(1, a.exit_lanes || DEFAULT_ARM.lanes); a.exit_only = false; }
    a.exit_lanes = 0;
    a.median_m = 0;
  } else {
    if (a.exit_lanes === 0) a.exit_lanes = Math.max(1, a.lanes || DEFAULT_ARM.exit_lanes);
    a.lanes = 0;
    a.exit_only = true;
    a.median_m = 0;
    a.flyover = false; a.grade_sep = "none";   // nothing leaves this road towards the junction, so no through lanes to lift or sink
    s.movements = s.movements.filter((m) => m.from_approach !== id);
  }
  return finish(s);
}

export function setFreeLeft(scenario, id, on) {
  const arm = armOf(scenario, id);
  if (!arm || !!arm.free_left === !!on) return scenario;
  const s = cloneScenario(scenario);
  armOf(s, id).free_left = !!on;
  return finish(s);
}

/** v0.12: switch the zebra crossing at a road's mouth on or off (visual only). `zebra` is omitted while on (the default). */
export function setZebra(scenario, id, on) {
  const arm = armOf(scenario, id);
  if (!arm || (arm.zebra !== false) === !!on) return scenario;
  const s = cloneScenario(scenario);
  armOf(s, id).zebra = !!on;
  return finish(s);
}

export function setArmName(scenario, id, name) {
  const arm = armOf(scenario, id);
  if (!arm || (arm.name || "") === name) return scenario;
  const s = cloneScenario(scenario);
  armOf(s, id).name = String(name).slice(0, 80);
  return s;
}

/* ---------- curved roads: breakpoints (Approach.shape, local metres from the junction centre, last point = arm end) ---------- */
const polyLen = (pts) => { let t = 0; for (let i = 1; i < pts.length; i++) t += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); return t; };
const clampPt = (p) => [round2f(clamp(p[0], -SHAPE_LIMIT_M, SHAPE_LIMIT_M)), round2f(clamp(p[1], -SHAPE_LIMIT_M, SHAPE_LIMIT_M))];

/** End of a straight arm in local metres (stop line distance + length). */
export function straightEnd(arm, stopDist = 12) {
  const b = (arm.bearing_deg * Math.PI) / 180, r = stopDist + (arm.length_m || DEFAULT_ARM.length_m), o = offOf(arm);
  return [round1(o[0] + Math.sin(b) * r), round1(o[1] + Math.cos(b) * r)];
}
/** The breakpoints to edit: the shape, or the single end point of a straight arm. */
export function shapePoints(arm, stopDist = 12) {
  return arm.shape && arm.shape.length ? arm.shape.map((p) => [p[0], p[1]]) : [straightEnd(arm, stopDist)];
}
export const isCurved = (arm) => !!(arm && arm.shape && arm.shape.length > 0);

/** Keep length_m ~ the length of the chain beyond the stop line; bearing_deg = direction of the first segment (free to 0.01 deg, or snapped when `snap` > 0). */
function finishShape(s, a, { snap = 0, stopDist = 12, followServices = true }) {
  if (a.shape.length) {
    let bdeg = null;
    const o = offOf(a);
    if (snap > 0) {
      const p = a.shape[0], dx = p[0] - o[0], dy = p[1] - o[1], r = Math.hypot(dx, dy);
      bdeg = snapAngle(bearingOfXY(dx, dy), snap);
      const b = bdeg * Math.PI / 180;
      a.shape[0] = [round2f(o[0] + Math.sin(b) * r), round2f(o[1] + Math.cos(b) * r)];
    }
    a.bearing_deg = bdeg != null ? normBearingFine(bdeg) : normBearingFine(bearingOfXY(a.shape[0][0] - o[0], a.shape[0][1] - o[1]));
    a.length_m = clamp(Math.round(polyLen([o, ...a.shape]) - stopDist), ...LIMITS.length);
  }
  if (followServices !== false) syncServices(s, a.id);
  return finish(s);
}
/** Make the service roads of main road `id` copy its shape and bearing, keeping each one's lateral offset. Mutates `s`. */
function syncServices(s, id) {
  const main = armOf(s, id);
  if (!main || isService(main)) return;
  const mo = offOf(main), br = (main.bearing_deg * Math.PI) / 180, p = [Math.cos(br), -Math.sin(br)];
  for (const sv of serviceRoadsOf(s, id)) {
    const so = offOf(sv);
    const lat = (so[0] - mo[0]) * p[0] + (so[1] - mo[1]) * p[1];
    if (main.shape && main.shape.length) {
      sv.shape = shiftChain(main.shape, mo, lat);
      const q = sv.shape[0];
      sv.bearing_deg = normBearing4(bearingOfXY(q[0] - so[0], q[1] - so[1]));
      sv.length_m = clamp(Math.round(polyLen([so, ...sv.shape]) - 12), ...LIMITS.length);
    } else { sv.shape = []; sv.bearing_deg = main.bearing_deg; sv.length_m = main.length_m; }
  }
}

const shapeOk = (scenario, id, shape) => {
  if (shape.length > MAX_SHAPE_POINTS) return false;
  const o = offOf(armOf(scenario, id));
  if (shape.length && Math.hypot(shape[0][0] - o[0], shape[0][1] - o[1]) < MIN_SHAPE_RADIUS_M) return false;
  if (shape.length && !bearingFree(scenario, normBearing(bearingOfXY(shape[0][0] - o[0], shape[0][1] - o[1])), id)) return false;
  return true;
};

/** Insert a breakpoint so that it becomes shape[index] (0 = before the current first point). On a straight arm the end point is materialised first. */
export function insertShapePoint(scenario, id, index, pt, opts = {}) {
  const arm = armOf(scenario, id);
  if (!arm || !pt || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) return scenario;
  const pts = shapePoints(arm, opts.stopDist);
  const i = clamp(Math.round(index), 0, pts.length);
  pts.splice(i, 0, clampPt(pt));
  if (!shapeOk(scenario, id, pts)) return scenario;
  const s = cloneScenario(scenario);
  const a = armOf(s, id);
  a.shape = pts;
  return finishShape(s, a, { snap: i === 0 ? snapStep(opts) : 0, stopDist: opts.stopDist, followServices: opts.followServices });
}

/** Move breakpoint `index` to `pt`. Moving the first one syncs bearing_deg (free by default; opts.snap = degrees to snap to). Moving the last moves only the end. */
export function moveShapePoint(scenario, id, index, pt, opts = {}) {
  const arm = armOf(scenario, id);
  if (!arm || !pt || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) return scenario;
  const pts = shapePoints(arm, opts.stopDist);
  if (!(index >= 0 && index < pts.length)) return scenario;
  pts[index] = clampPt(pt);
  if (!shapeOk(scenario, id, pts)) return scenario;
  const s = cloneScenario(scenario);
  const a = armOf(s, id);
  a.shape = pts;
  const next = finishShape(s, a, { snap: index === 0 ? snapStep(opts) : 0, stopDist: opts.stopDist, followServices: opts.followServices });
  return JSON.stringify(next.approaches) === JSON.stringify(scenario.approaches) ? scenario : next;
}

/** Remove breakpoint `index`. Removing the only one makes the road straight again. */
export function deleteShapePoint(scenario, id, index, opts = {}) {
  const arm = armOf(scenario, id);
  if (!arm || !isCurved(arm) || !(index >= 0 && index < arm.shape.length)) return scenario;
  if (arm.shape.length === 1) return straighten(scenario, id, opts);
  const pts = arm.shape.map((p) => [p[0], p[1]]);
  pts.splice(index, 1);
  if (!shapeOk(scenario, id, pts)) return scenario;
  const s = cloneScenario(scenario);
  const a = armOf(s, id);
  a.shape = pts;
  return finishShape(s, a, { snap: 0, stopDist: opts.stopDist, followServices: opts.followServices });
}

/** Clear the shape: the road runs straight along its bearing. Length keeps the current end distance. */
export function straighten(scenario, id, opts = {}) {
  const arm = armOf(scenario, id);
  if (!arm || !isCurved(arm)) return scenario;
  const s = cloneScenario(scenario);
  const a = armOf(s, id);
  const last = arm.shape[arm.shape.length - 1];
  const o = offOf(arm);
  a.length_m = clamp(Math.round(Math.hypot(last[0] - o[0], last[1] - o[1]) - (opts.stopDist ?? 12)), ...LIMITS.length);
  a.shape = [];
  if (opts.followServices !== false) syncServices(s, id);
  return finish(s);
}

/**
 * Give a road a map-fitted centreline: `shape` (breakpoints in local metres from the junction centre, last = arm end) and optionally a new joining point.
 * One breakpoint means a straight road (bearing and length are set instead of a shape). bearing_deg and length_m follow the chain. Rejected (same
 * scenario) when the first leg would be within MIN_ARM_GAP_DEG of another road or the shape is invalid.
 * opts: { offset: [x, y] | null, stopDist, followServices }.
 */
export function setRoadShape(scenario, id, shape, opts = {}) {
  const arm = armOf(scenario, id);
  if (!arm || !Array.isArray(shape) || !shape.length || shape.some((p) => !p || !Number.isFinite(p[0]) || !Number.isFinite(p[1]))) return scenario;
  const s = cloneScenario(scenario);
  const a = armOf(s, id);
  if (opts.offset && Number.isFinite(opts.offset[0]) && Number.isFinite(opts.offset[1])) {
    a.attach_offset_m = [round2f(clamp(opts.offset[0], -MAX_OFFSET_M, MAX_OFFSET_M)), round2f(clamp(opts.offset[1], -MAX_OFFSET_M, MAX_OFFSET_M))];
  }
  const pts = (shape.length > MAX_SHAPE_POINTS ? simplifyShape(shape, { max: MAX_SHAPE_POINTS }) : shape).map(clampPt);
  let next;
  if (pts.length === 1) {   // a straight map road: bearing and length instead of a shape
    a.shape = [];
    next = setRoadEnd(s, id, pts[0], { stopDist: opts.stopDist, followServices: opts.followServices });
    if (next === s) {   // rejected, or already exactly this
      const o = offOf(a);
      if (!bearingFree(s, normBearingFine(bearingOfXY(pts[0][0] - o[0], pts[0][1] - o[1])), id)) return scenario;
      next = finish(s);
    }
    if (opts.followServices !== false) syncServices(next, id);
  } else {
    if (!shapeOk(s, id, pts)) return scenario;
    a.shape = pts;
    next = finishShape(s, a, { snap: 0, stopDist: opts.stopDist, followServices: opts.followServices });
  }
  const norm = (aa) => JSON.stringify(aa, (k, v) => (k === "shape" && Array.isArray(v) && !v.length ? undefined : v));
  return norm(next.approaches) === norm(scenario.approaches) ? scenario : next;
}

/** Switch junction control: "signal" | "roundabout" | "uncontrolled". */
export function setControl(scenario, type) {
  if (!["signal", "roundabout", "uncontrolled"].includes(type)) return scenario;
  if (scenario.control?.type === type) return scenario;
  const s = cloneScenario(scenario);
  s.control = s.control || { phases: [] };
  s.control.type = type;
  s.control.phases = s.control.phases || [];
  if (type === "roundabout") {
    if (!(s.control.inscribed_diameter_m > 0)) s.control.inscribed_diameter_m = 40;
    if (!(s.control.circulating_lanes > 0)) s.control.circulating_lanes = 2;
  }
  return finish(s);
}

/** Move the junction centre. */
export function setJunctionPosition(scenario, lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return scenario;
  if (scenario.lat === lat && scenario.lon === lon) return scenario;
  const s = cloneScenario(scenario);
  s.lat = lat; s.lon = lon;
  return s;
}

/* ---------- v0.5: joining points, moving and rotating the junction, flyovers, service roads ---------- */

/** Rotate one road (an object inside a cloned scenario) clockwise by `delta` degrees about the junction centre: bearing, breakpoints and joining point. Mutates `a`. */
function rotateArm(a, delta) {
  const d = (delta * Math.PI) / 180, c = Math.cos(d), sn = Math.sin(d);
  const rot = ([x, y]) => [round2(x * c + y * sn), round2(-x * sn + y * c)];
  a.bearing_deg = normBearing4(a.bearing_deg + delta);
  if (a.shape && a.shape.length) a.shape = a.shape.map(rot);
  if (a.attach_offset_m) a.attach_offset_m = rot(a.attach_offset_m);
}

/** Rotate the whole junction (every road, its breakpoints and joining point) clockwise by `deltaDeg` about the centre. */
export function rotateAll(scenario, deltaDeg) {
  const d = Number(deltaDeg);
  if (!Number.isFinite(d) || Math.abs(d) < 1e-9) return scenario;
  const s = cloneScenario(scenario);
  for (const a of s.approaches) rotateArm(a, d);
  return s;
}

/**
 * Move the junction centre by (dx, dy) metres (east, north).
 *  mode "centre" (default): every road's far end stays where it is on the map. Bearings, breakpoints and lengths are recomputed
 *    (joining points travel with the centre) and lat/lon move.
 *  mode "all": only lat/lon move; the roads keep their local shape.
 * Always computed from the scenario passed in, so a drag can call it with the same starting snapshot.
 */
export function moveCentre(scenario, dx, dy, mode = "centre") {
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) return scenario;
  const hasPos = scenario.lat != null && scenario.lon != null;
  let ndx = dx, ndy = dy, lat = scenario.lat, lon = scenario.lon;
  if (hasPos) {
    const r = toLatLon({ lat: scenario.lat, lon: scenario.lon }, dx, dy);
    lat = +r.lat.toFixed(7); lon = +r.lon.toFixed(7);
    [ndx, ndy] = toXY({ lat: scenario.lat, lon: scenario.lon }, lat, lon);   // the rounded position is what really happens
  }
  if (mode === "all") {
    if (!hasPos) return scenario;
    const s = cloneScenario(scenario);
    s.lat = lat; s.lon = lon;
    return s;
  }
  const g = buildGeometry(scenario);
  const far = new Map();
  for (const a of g.arms) far.set(a.id, armPoint(a, a.stopDist + a.length, 0));
  const s = cloneScenario(scenario);
  if (hasPos) { s.lat = lat; s.lon = lon; }
  // pass 1: aim every road at its (fixed) far end
  for (const a of s.approaches) {
    const o = offOf(a), f = far.get(a.id);
    const target = [f[0] - ndx, f[1] - ndy];
    if (a.shape && a.shape.length) {
      a.shape = a.shape.map(([x, y]) => [round2(clamp(x - ndx, -SHAPE_LIMIT_M, SHAPE_LIMIT_M)), round2(clamp(y - ndy, -SHAPE_LIMIT_M, SHAPE_LIMIT_M))]);
      while (a.shape.length > 1 && Math.hypot(a.shape[0][0] - o[0], a.shape[0][1] - o[1]) < 2 * MIN_SHAPE_RADIUS_M) a.shape.shift();
      const p = a.shape[0];
      if (Math.hypot(p[0] - o[0], p[1] - o[1]) < MIN_SHAPE_RADIUS_M) a.shape = [];
      else a.bearing_deg = normBearing4(bearingOfXY(p[0] - o[0], p[1] - o[1]));
    }
    if (!(a.shape && a.shape.length)) {
      a.bearing_deg = normBearing4(bearingOfXY(target[0] - o[0], target[1] - o[1]));
      a._target = target;
    }
  }
  // pass 2: with the new bearings the stop-line distances are known; set the lengths
  const g2 = buildGeometry(s);
  for (const a of s.approaches) {
    const ga = g2.arms.find((x) => x.id === a.id), D = ga ? ga.stopDist : 12, o = offOf(a);
    if (a.shape && a.shape.length) a.length_m = clamp(Math.round(polyLen([o, ...a.shape]) - D), ...LIMITS.length);
    else a.length_m = clamp(round2(Math.hypot(a._target[0] - o[0], a._target[1] - o[1]) - D), ...LIMITS.length);
    delete a._target;
  }
  return finish(s);
}

/** Set where a road joins the junction (local metres from the centre, each coordinate within +-150 m, 0.01 m resolution). */
export function setAttachOffset(scenario, id, pt) {
  const arm = armOf(scenario, id);
  if (!arm || !pt || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) return scenario;
  const next = [round2f(clamp(pt[0], -MAX_OFFSET_M, MAX_OFFSET_M)), round2f(clamp(pt[1], -MAX_OFFSET_M, MAX_OFFSET_M))];
  const cur = offOf(arm);
  if (next[0] === cur[0] && next[1] === cur[1]) return scenario;
  const s = cloneScenario(scenario);
  const a = armOf(s, id);
  a.attach_offset_m = next;
  if (a.shape && a.shape.length) {   // a bent road keeps its far geometry: only the first leg is re-aimed
    const d = Math.hypot(a.shape[0][0] - next[0], a.shape[0][1] - next[1]);
    if (d < MIN_SHAPE_RADIUS_M) return scenario;
    a.bearing_deg = normBearing4(bearingOfXY(a.shape[0][0] - next[0], a.shape[0][1] - next[1]));
    const g = buildGeometry(s).arms.find((x) => x.id === id);
    a.length_m = clamp(Math.round(polyLen([next, ...a.shape]) - (g ? g.stopDist : 12)), ...LIMITS.length);
  }
  return finish(s);
}

/** Flyover / underpass on a main road: sets `flyover`, syncs the through movement's grade_separated and bans the at-grade left/right turns when service roads carry them. Mutates `s`. */
function applyFlyoverRules(s, id) {
  const arm = armOf(s, id);
  if (!arm || isService(arm)) return;
  const hasService = serviceRoadsOf(s, id).length > 0;
  for (const m of s.movements) {
    if (m.from_approach !== id) continue;
    if (m.turn === "through") m.grade_separated = !!arm.flyover;
    else if ((m.turn === "left" || m.turn === "right") && hasService) m.allowed = !arm.flyover;
  }
}

export const GRADE_SEP_MODES = ["none", "flyover", "underpass"];

/** "none" | "flyover" | "underpass" of a road (old data carries only `flyover: true`, which is a flyover). */
export const getGradeSep = (arm) => gradeSepOf(arm);

/**
 * Grade separation of a main road's through lanes: "none" (at grade), "flyover" or "underpass". Sets `grade_sep`, keeps the `flyover` alias and the
 * through movement's `grade_separated` in sync, and bans the at-grade left/right turns when service roads carry them.
 * Service roads and exit-only roads cannot be grade separated (the same scenario is returned).
 */
export function setGradeSep(scenario, id, mode) {
  const arm = armOf(scenario, id);
  if (!arm || isService(arm) || !GRADE_SEP_MODES.includes(mode) || gradeSepOf(arm) === mode) return scenario;
  if (mode !== "none" && (arm.exit_only || arm.lanes === 0)) return scenario;
  const s = cloneScenario(scenario);
  const a = armOf(s, id);
  a.grade_sep = mode;
  a.flyover = mode !== "none";
  applyFlyoverRules(s, id);
  return finish(s);
}

export const PARTNER_OPPOSITE_TOL_DEG = 25;   // an arm within this many degrees of exactly opposite counts as the road's other half

/**
 * The road that carries the opposite direction of the same through route at this junction, or null: the arm whose bearing is about 180 degrees away
 * (the other half of a divided road, or the straight-on continuation of a plain crossing), preferring one in the same `parallel_group`; failing that
 * another main road of the same parallel group. Service roads and roads that cannot be grade separated (exit only, no entry lane) never qualify.
 * Returns { id, reason: "opposite" | "group" } or null.
 */
export function gradePartner(scenario, id) {
  const me = armOf(scenario, id);
  if (!me || isService(me)) return null;
  const ok = (a) => a.id !== id && !isService(a) && !a.exit_only && a.lanes > 0;
  const off = (a) => Math.abs((((a.bearing_deg - me.bearing_deg - 180) % 360) + 540) % 360 - 180);   // 0 = exactly opposite
  const cands = (scenario.approaches || []).filter(ok);
  const opp = cands.filter((a) => off(a) <= PARTNER_OPPOSITE_TOL_DEG)
    .sort((a, b) => (me.parallel_group && b.parallel_group === me.parallel_group ? 1 : 0) - (me.parallel_group && a.parallel_group === me.parallel_group ? 1 : 0) || off(a) - off(b));
  if (opp.length) return { id: opp[0].id, reason: "opposite" };
  if (me.parallel_group) {
    const grp = cands.filter((a) => a.parallel_group === me.parallel_group).sort((a, b) => off(a) - off(b));
    if (grp.length) return { id: grp[0].id, reason: "group" };
  }
  return null;
}

/** Set `mode` on road `id` and on its partner (see gradePartner) in one new scenario, so one undo step reverts both. Unchanged scenario when nothing applies. */
export function setGradeSepWithPartner(scenario, id, mode) {
  const first = setGradeSep(scenario, id, mode);
  const p = gradePartner(first, id);
  return p ? setGradeSep(first, p.id, mode) : first;
}

/** Turn a main road's flyover on or off (kept for older callers: on = "flyover", or the current mode when already grade separated). Service roads keep running beside it. */
export function setFlyover(scenario, id, on) {
  const arm = armOf(scenario, id);
  if (!arm) return scenario;
  const cur = gradeSepOf(arm);
  return setGradeSep(scenario, id, on ? (cur === "none" ? "flyover" : cur) : "none");
}

/** Lateral distance from a main road's axis to the axis of a service road beside it (kerb to kerb gap = SERVICE_GAP_M). */
export function serviceLateral(main, lanes = 1, laneWidth = main.lane_width_m || DEFAULT_ARM.lane_width_m) {
  const w = main.lane_width_m || DEFAULT_ARM.lane_width_m;
  const half = (a, n, lw) => Math.max(MEDIAN_HALF_M, (a.median_m || 0) / 2) + Math.max(n, 1) * lw;
  const nMax = Math.max(main.exit_only ? 0 : main.lanes, main.exit_lanes);
  const oneWay = main.exit_only || main.lanes === 0 || main.exit_lanes === 0;
  const mainHalf = oneWay ? (nMax * w) / 2 : half(main, nMax, w);   // a one-way road is one carriageway centred on its axis
  const svcHalf = Math.max(MEDIAN_HALF_M, 0) + Math.max(lanes, 1) * laneWidth;
  return round1(mainHalf + SERVICE_GAP_M + svcHalf);
}
const MEDIAN_HALF_M = 0.75;

/** Shift a polyline (local metres) sideways by `lat` metres to the +p (clockwise / right of outward) side. */
function shiftChain(points, start, lat) {
  const chain = [start, ...points];
  return points.map((p, i) => {
    const a = chain[Math.max(0, i - 1)], b = chain[Math.min(chain.length - 1, i + 2)];
    const tx = b[0] - a[0], ty = b[1] - a[1], l = Math.hypot(tx, ty) || 1;
    return [round1(p[0] + (ty / l) * lat), round1(p[1] - (tx / l) * lat)];   // right-hand normal of the outward direction
  });
}

/**
 * Add service road(s) beside a main road. side: "left" | "right" | "both" (as seen looking away from the junction along the main road).
 * A service road is a 1-lane-each-way road with the main road's bearing and shape shifted sideways by the main kerb + a separator + its own kerb,
 * with its own estimated volumes. Needs room for the new roads (max 12). Returns the same scenario when nothing can be added.
 */
export function addServiceRoad(scenario, mainId, side = "both") {
  const main = armOf(scenario, mainId);
  if (!main || isService(main) || !["left", "right", "both"].includes(side)) return scenario;
  const sides = side === "both" ? ["left", "right"] : [side];
  const have = serviceRoadsOf(scenario, mainId);
  const p = [Math.cos((main.bearing_deg * Math.PI) / 180), -Math.sin((main.bearing_deg * Math.PI) / 180)];
  const sideOf = (sv) => (((offOf(sv)[0] - offOf(main)[0]) * p[0] + (offOf(sv)[1] - offOf(main)[1]) * p[1]) >= 0 ? "right" : "left");
  const todo = sides.filter((sd) => !have.some((sv) => sideOf(sv) === sd));
  if (!todo.length || scenario.approaches.length + todo.length > MAX_ROADS) return scenario;
  const s = cloneScenario(scenario);
  const taken = s.approaches.map((a) => a.id);
  const lat = serviceLateral(main, 1, main.lane_width_m || DEFAULT_ARM.lane_width_m);
  const mo = offOf(main);
  for (const sd of todo) {
    const sign = sd === "right" ? 1 : -1;
    let id = `${mainId}${sd === "right" ? "R" : "L"}`;
    for (let n = 2; taken.includes(id) && n < 100; n++) id = `${mainId}${sd === "right" ? "R" : "L"}${n}`;
    taken.push(id);
    const dx = p[0] * lat * sign, dy = p[1] * lat * sign;
    const shape = main.shape && main.shape.length ? shiftChain(main.shape, mo, lat * sign) : [];
    s.approaches.push({
      id, name: main.name ? `${main.name} service road`.slice(0, 80) : "", bearing_deg: main.bearing_deg,
      lanes: 1, exit_lanes: 1, lane_width_m: main.lane_width_m || DEFAULT_ARM.lane_width_m, free_left: false, kerb_lane_left_only: false, speed_kmh: main.speed_kmh || DEFAULT_SPEED_KMH, exit_only: false, median_m: 0,
      length_m: main.length_m, shape, attach_offset_m: [round1(mo[0] + dx), round1(mo[1] + dy)], role: "service", service_of: mainId, flyover: false, grade_sep: "none",
    });
  }
  applyFlyoverRules(s, mainId);
  return finish(s);
}

/** Re-implementation of the pydantic validation rules (imvt/models.py) for tests and defensive checks. Returns a list of problems. */
export function validateModel(s) {
  const bad = [];
  const ids = s.approaches.map((a) => a.id);
  if (ids.length < 2) bad.push("a junction needs at least 2 approaches");
  if (ids.length > MAX_ROADS) bad.push(`a junction has at most ${MAX_ROADS} roads`);
  if (new Set(ids).size !== ids.length) bad.push("approach ids must be unique");
  const range = (name, v, lo, hi) => { if (!(v >= lo && v <= hi)) bad.push(`${name}=${v} outside ${lo}..${hi}`); };
  for (const a of s.approaches) {
    if (!a.id || a.id.length > 16) bad.push(`bad id ${a.id}`);
    if (!(a.bearing_deg >= 0 && a.bearing_deg < 360)) bad.push(`${a.id} bearing ${a.bearing_deg}`);
    range(`${a.id}.lanes`, a.lanes, 0, 8); range(`${a.id}.exit_lanes`, a.exit_lanes, 0, 8);
    range(`${a.id}.lane_width_m`, a.lane_width_m, 2.5, 5); range(`${a.id}.median_m`, a.median_m ?? 0, 0, 30); range(`${a.id}.length_m`, a.length_m ?? 120, LIMITS.length[0], 2000);
    if (a.role && !["main", "service"].includes(a.role)) bad.push(`${a.id}: role ${a.role}`);
    if (a.role === "service" && !ids.includes(a.service_of)) bad.push(`${a.id}: service_of ${a.service_of} is not a road`);
    if (a.attach_offset_m && (Math.abs(a.attach_offset_m[0]) > MAX_OFFSET_M || Math.abs(a.attach_offset_m[1]) > MAX_OFFSET_M)) bad.push(`${a.id}: joining point beyond ${MAX_OFFSET_M} m`);
    if ((a.shape || []).length > MAX_SHAPE_POINTS) bad.push(`${a.id}: more than ${MAX_SHAPE_POINTS} shape points`);
    for (const [x, y] of a.shape || []) if (Math.abs(x) > SHAPE_LIMIT_M || Math.abs(y) > SHAPE_LIMIT_M) bad.push(`${a.id}: shape point (${x}, ${y}) beyond ${SHAPE_LIMIT_M} m`);
  }
  const idset = new Set(ids), seen = new Set();
  for (const m of s.movements) {
    if (!idset.has(m.from_approach)) bad.push(`movement references unknown approach ${m.from_approach}`);
    const k = moveKey(m.from_approach, m.turn);
    if (seen.has(k)) bad.push(`duplicate movement ${k}`);
    seen.add(k);
    if (!(m.volume_vph >= 0)) bad.push(`negative volume ${k}`);
  }
  for (const p of s.control?.phases || []) for (const r of p.movements) if (!idset.has(r.from_approach)) bad.push(`phase references unknown approach ${r.from_approach}`);
  const mixSum = Object.values(s.vehicle_mix || {}).reduce((x, y) => x + y, 0);
  if (s.vehicle_mix && Object.keys(s.vehicle_mix).length && Math.abs(mixSum - 1) > 0.02) bad.push("vehicle_mix must sum to 1");
  return bad;
}

/** Undo/redo stack of scenario snapshots (default depth 50). Snapshots are deep-copied. */
export function createHistory(limit = 50) {
  let past = [], future = [];
  return {
    /** Record `before` (the state prior to an edit). Clears redo. */
    push(before) { past.push(cloneScenario(before)); if (past.length > limit) past.shift(); future = []; },
    undo(current) { if (!past.length) return null; future.push(cloneScenario(current)); return past.pop(); },
    redo(current) { if (!future.length) return null; past.push(cloneScenario(current)); return future.pop(); },
    canUndo: () => past.length > 0,
    canRedo: () => future.length > 0,
    clear() { past = []; future = []; },
    size: () => past.length,
  };
}

/* ------------------------------------------------------------------ built objects (Build palette) */
export const MAX_OBJECTS = 200;
export const OBJECT_LIMITS = { s_m: [0, 2000], length_m: [0, 2000], speed_kmh: [5, 60], buses_per_hour: [0, 600], share: [0, 1], dwell_s: [0, 600] };
const OBJECT_TYPES = ["bus_stop", "barricade", "median_barrier", "kerb_railing", "speed_breaker", "lane_divider"];
const STOP_CLASSES = ["bus", "auto", "taxi", "car", "two_wheeler"];

export const getObjects = (s) => (s && Array.isArray(s.objects) ? s.objects : []);
export const getObject = (s, id) => getObjects(s).find((o) => o.id === id) || null;
const lanesOfSide = (arm, side) => (side === "exit" ? arm.exit_lanes : (arm.exit_only ? 0 : arm.lanes));

/** Drop objects that no longer make sense after a road edit (road deleted, its side lost every lane, a one-way road lost its median); trim barricade lanes. Mutates `s`. */
export function pruneObjects(s) {
  if (!Array.isArray(s.objects) || !s.objects.length) return s;
  const keep = [];
  for (const o of s.objects) {
    const arm = armOf(s, o.road);
    if (!arm) continue;
    const n = lanesOfSide(arm, o.side === "exit" ? "exit" : "entry");
    if (o.type !== "median_barrier" && n < 1) continue;
    if (o.type === "median_barrier" && (lanesOfSide(arm, "entry") < 1 || lanesOfSide(arm, "exit") < 1)) continue;
    if (o.type === "lane_divider") {   // v0.12: needs two lanes in its direction; the lane line follows the lane count
      if (n < 2) continue;
      o.lane_line = clamp(Math.round(Number(o.lane_line) || 1), 1, n - 1);
    }
    if (o.type === "barricade") {
      const lanes = (o.lanes || []).filter((i) => i < n);
      if (n < 2 || !lanes.length) continue;                 // a closure must leave a lane open
      o.lanes = lanes.length >= n ? lanes.slice(0, n - 1) : lanes;
    }
    keep.push(o);
  }
  s.objects = keep;
  return s;
}

function cleanObject(o) {
  const c = { ...o };
  const cl = (v, [lo, hi]) => clamp(Number.isFinite(Number(v)) ? Number(v) : lo, lo, hi);
  c.s_m = Math.round(cl(c.s_m, OBJECT_LIMITS.s_m) * 10) / 10;
  c.length_m = Math.round(cl(c.length_m || 0, OBJECT_LIMITS.length_m) * 10) / 10;
  c.side = c.side === "exit" ? "exit" : "entry";
  c.lanes = [...new Set((c.lanes || []).map(Number).filter((i) => Number.isInteger(i) && i >= 0 && i < 8))].sort((a, b) => a - b);
  if (c.type === "lane_divider") {
    c.lane_line = clamp(Math.round(Number(c.lane_line) || 1), 1, 7);
    c.divider_style = ["painted", "bollards", "concrete"].includes(c.divider_style) ? c.divider_style : "painted";
  }
  if (c.type === "speed_breaker") c.speed_kmh = Math.round(cl(c.speed_kmh ?? 15, OBJECT_LIMITS.speed_kmh));
  if (c.type === "bus_stop") {
    c.stop_kind = c.stop_kind === "bay" ? "bay" : "kerbside";
    c.buses_per_hour = c.buses_per_hour == null || c.buses_per_hour === "" ? null : Math.round(cl(c.buses_per_hour, OBJECT_LIMITS.buses_per_hour) * 10) / 10;
    c.stop_share = { ...c.stop_share }; c.dwell_s = { ...c.dwell_s };
    for (const k of STOP_CLASSES) {
      if (k in c.stop_share) c.stop_share[k] = Math.round(cl(c.stop_share[k], OBJECT_LIMITS.share) * 1000) / 1000;
      if (k in c.dwell_s) c.dwell_s[k] = Math.round(cl(c.dwell_s[k], OBJECT_LIMITS.dwell_s));
    }
  }
  return c;
}

/** Add a built object (`obj` as made by objects.js newObject). Rejected (same scenario back) when the id is taken, the road is unknown or there are too many. */
export function addObject(scenario, obj) {
  if (!obj || !OBJECT_TYPES.includes(obj.type) || !armOf(scenario, obj.road)) return scenario;
  if (getObject(scenario, obj.id) || getObjects(scenario).length >= MAX_OBJECTS || !obj.id || String(obj.id).length > 24) return scenario;
  const s = cloneScenario(scenario);
  s.objects = [...getObjects(s), cleanObject(obj)];
  return s;
}

/** Patch fields of object `id` (position, length, lanes, speed, stop settings). `patch.stop_share` / `dwell_s` merge per class. */
export function updateObject(scenario, id, patch) {
  const cur = getObject(scenario, id);
  if (!cur) return scenario;
  const merged = { ...cur, ...patch };
  if (patch.stop_share) merged.stop_share = { ...cur.stop_share, ...patch.stop_share };
  if (patch.dwell_s) merged.dwell_s = { ...cur.dwell_s, ...patch.dwell_s };
  const next = cleanObject(merged);
  if (JSON.stringify(next) === JSON.stringify(cur)) return scenario;
  const s = cloneScenario(scenario);
  s.objects = getObjects(s).map((o) => (o.id === id ? next : o));
  return s;
}

/** Move an object along its road (`s_m`, metres from the stop line). */
export const moveObject = (scenario, id, s_m) => updateObject(scenario, id, { s_m });

export function removeObject(scenario, id) {
  if (!getObject(scenario, id)) return scenario;
  const s = cloneScenario(scenario);
  s.objects = getObjects(s).filter((o) => o.id !== id);
  return s;
}

/** Remove every object on road `id` (e.g. when the road is rebuilt). */
export function clearObjects(scenario, roadId = null) {
  if (!getObjects(scenario).some((o) => !roadId || o.road === roadId)) return scenario;
  const s = cloneScenario(scenario);
  s.objects = getObjects(s).filter((o) => roadId && o.road !== roadId);
  return s;
}

/* =====================================================================================================================
   v0.11 lane changes: where the number of lanes along a road changes (Approach.lane_changes, see lane-changes.js)
   ===================================================================================================================== */
export const LANE_CHANGE = { sMin: 5, sMax: 2000, lanes: [1, 8], taper: [5, 300] };

/** The lane changes of one direction ("in" | "out") of a road, nearest the junction first. */
export const laneChangesOf = (arm, dir) => (arm && Array.isArray(arm.lane_changes) ? arm.lane_changes : []).filter((c) => c.direction === dir).sort((a, b) => a.s_m - b.s_m);
/** Lanes of one direction at the junction. */
export const laneCountAt = (arm, dir) => (dir === "in" ? (arm.exit_only ? 0 : arm.lanes) : arm.exit_lanes);
/** Why a direction cannot have lane changes (plain words), or null. */
export function laneChangeBlock(arm, dir) {
  if (!arm) return "No road selected";
  if (!(laneCountAt(arm, dir) > 0)) return dir === "in" ? "No entry lanes on this road" : "No exit lanes on this road";
  return null;
}
/** Furthest a change may be from the junction on this road (the road length minus 1 m, at most 2000). */
export const laneChangeMax = (arm) => Math.min(LANE_CHANGE.sMax, Math.max(LANE_CHANGE.sMin, Math.floor((Number(arm && arm.length_m) || DEFAULT_ARM.length_m) - 1)));

/** Keep lane changes valid (mirrors the model): none for a direction without lanes, 5 m .. length - 1, no duplicates, sorted by (direction, distance). Mutates `s`. */
export function sanitizeLaneChanges(s) {
  for (const a of s.approaches || []) {
    if (!Array.isArray(a.lane_changes) || !a.lane_changes.length) { if (a.lane_changes && !a.lane_changes.length) a.lane_changes = []; continue; }
    const max = laneChangeMax(a), seen = new Set(), out = [];
    for (const c of a.lane_changes) {
      if (!c || (c.direction !== "in" && c.direction !== "out") || laneChangeBlock(a, c.direction)) continue;
      const s_m = clamp(Math.round(Number(c.s_m) * 10) / 10, LANE_CHANGE.sMin, max);
      const key = `${c.direction}:${s_m}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ s_m, direction: c.direction, lanes: clamp(Math.round(Number(c.lanes) || 1), ...LANE_CHANGE.lanes), taper_m: c.taper_m == null ? null : clamp(Number(c.taper_m), ...LANE_CHANGE.taper) });
    }
    out.sort((x, y) => (x.direction === y.direction ? x.s_m - y.s_m : x.direction < y.direction ? -1 : 1));
    a.lane_changes = out;
  }
  return s;
}

/** A new change of `dir` on road `id`: halfway along the road (or the nearest free spot), one lane fewer than the road has there, automatic taper. */
export function addLaneChange(scenario, id, dir) {
  const arm = armOf(scenario, id);
  if (!arm || (dir !== "in" && dir !== "out") || laneChangeBlock(arm, dir)) return scenario;
  const have = laneChangesOf(arm, dir), max = laneChangeMax(arm);
  if (have.length >= 8) return scenario;
  let s_m = clamp(Math.round((Number(arm.length_m) || DEFAULT_ARM.length_m) / 2), LANE_CHANGE.sMin, max);
  const taken = new Set(have.map((c) => c.s_m));
  for (let k = 0; taken.has(s_m) && k < 80; k++) s_m = clamp(s_m + (k % 2 ? -1 : 1) * (10 * (Math.floor(k / 2) + 1)), LANE_CHANGE.sMin, max);
  if (taken.has(s_m)) return scenario;
  const before = have.filter((c) => c.s_m < s_m);
  const here = before.length ? before[before.length - 1].lanes : laneCountAt(arm, dir);   // the count that holds at s_m before this change
  const lanes = here > 1 ? here - 1 : Math.min(LANE_CHANGE.lanes[1], here + 1);
  const s = cloneScenario(scenario);
  const a = armOf(s, id);
  a.lane_changes = [...(a.lane_changes || []), { s_m, direction: dir, lanes, taper_m: null }];
  sanitizeLaneChanges(s);
  return s;
}

/** Edit change number `index` of the road's sorted lane_changes list. patch: { s_m, lanes, taper_m } (taper_m: null = automatic). Same scenario when rejected (e.g. it would sit on another change). */
export function updateLaneChange(scenario, id, index, patch) {
  const arm = armOf(scenario, id);
  const list = arm && Array.isArray(arm.lane_changes) ? arm.lane_changes : [];
  const cur = list[index];
  if (!cur) return scenario;
  const next = { ...cur };
  if (patch.s_m !== undefined) {
    const v = Number(patch.s_m);
    if (!Number.isFinite(v)) return scenario;
    next.s_m = clamp(Math.round(v * 10) / 10, LANE_CHANGE.sMin, laneChangeMax(arm));
    if (list.some((c, i) => i !== index && c.direction === cur.direction && c.s_m === next.s_m)) return scenario;
  }
  if (patch.lanes !== undefined) { const v = Number(patch.lanes); if (!Number.isFinite(v)) return scenario; next.lanes = clamp(Math.round(v), ...LANE_CHANGE.lanes); }
  if (patch.taper_m !== undefined) {
    if (patch.taper_m === null) next.taper_m = null;
    else { const v = Number(patch.taper_m); if (!Number.isFinite(v)) return scenario; next.taper_m = clamp(Math.round(v * 10) / 10, ...LANE_CHANGE.taper); }
  }
  if (next.s_m === cur.s_m && next.lanes === cur.lanes && next.taper_m === cur.taper_m) return scenario;
  const s = cloneScenario(scenario);
  const a = armOf(s, id);
  a.lane_changes = a.lane_changes.map((c, i) => (i === index ? next : c));
  sanitizeLaneChanges(s);
  return s;
}

export function removeLaneChange(scenario, id, index) {
  const arm = armOf(scenario, id);
  if (!arm || !Array.isArray(arm.lane_changes) || !arm.lane_changes[index]) return scenario;
  const s = cloneScenario(scenario);
  armOf(s, id).lane_changes.splice(index, 1);
  return s;
}

/** v0.17: re-derive movements, signal phases, bus lanes and lane changes after an edit made directly on a cloned scenario (used by the pen tool). Mutates and returns `s`. */
export const finalize = (s) => finish(s);
