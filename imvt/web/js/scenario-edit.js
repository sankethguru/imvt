// Pure scenario-mutation helpers used by the map editor. No DOM. Every function returns a NEW scenario
// (the input is never mutated). When an edit is not allowed the *same* object is returned, so callers can
// detect a rejected edit with `next === prev`.
import { cloneScenario, compassLabel, unservedMovements, moveKey } from "./logic.js";
import { destination } from "./geom.js";
import { bearingOfXY, snapAngle } from "./geo.js";

export const LIMITS = { lanes: [0, 8], median: [0, 30], length: [40, 400] };
export const DEFAULT_ARM = { lanes: 2, exit_lanes: 2, lane_width_m: 3.5, length_m: 120, median_m: 0 };
export const MAX_SHAPE_POINTS = 20;  // mirrors imvt/models.py Approach.shape
export const SHAPE_LIMIT_M = 500;
export const MIN_SHAPE_RADIUS_M = 4; // first breakpoint must be at least this far from the centre
export const MIN_ARM_GAP_DEG = 15;   // arms closer than this overlap visually
export const EST_VPH_PER_LANE = 450; // secondary-class default (matches the backend)
const SPLIT = { left: 0.2, through: 0.6, right: 0.2 };
const TURNS3 = ["left", "through", "right"];

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const mod360 = (d) => ((d % 360) + 360) % 360;
const angGap = (a, b) => { const d = Math.abs(a - b) % 360; return Math.min(d, 360 - d); };
const round1 = (v) => Math.round(v * 10) / 10;

/** Normalise a bearing to [0, 360) with 1 decimal (never returns 360). */
export function normBearing(deg) {
  let b = round1(mod360(Number(deg) || 0));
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
    const host = phases.find((p) => p.movements.some((r) => r.from_approach === u.from_approach));
    if (host) host.movements.push({ from_approach: u.from_approach, turn: u.turn });
    else phases.push({ name: `${u.from_approach} approach`, green_s: 30, movements: [{ from_approach: u.from_approach, turn: u.turn }] });
  }
}

function finish(s) {
  syncMovements(s);
  ensureServed(s);
  return s;
}

/** Check bearings of the other arms keep at least MIN_ARM_GAP_DEG from `bearing`. */
export function bearingFree(s, bearing, exceptId = null) {
  return s.approaches.every((a) => a.id === exceptId || angGap(a.bearing_deg, bearing) >= MIN_ARM_GAP_DEG);
}

/** Add a road at `bearing` (deg). opts: { length_m, name, lanes, exit_lanes }. New arms get a compass id. */
export function addArm(scenario, bearing, opts = {}) {
  const b = normBearing(bearing);
  if (!bearingFree(scenario, b)) return scenario;
  const s = cloneScenario(scenario);
  const id = uniqueArmId(b, s.approaches.map((a) => a.id));
  s.approaches.push({
    id, name: opts.name || "", bearing_deg: b,
    lanes: opts.lanes ?? DEFAULT_ARM.lanes, exit_lanes: opts.exit_lanes ?? DEFAULT_ARM.exit_lanes,
    lane_width_m: DEFAULT_ARM.lane_width_m, free_left: false, exit_only: false, median_m: 0,
    length_m: clamp(Math.round(opts.length_m ?? DEFAULT_ARM.length_m), ...LIMITS.length), shape: [],
  });
  return finish(s);
}

/** Delete a road with its movements and phase refs. Needs >= 3 arms (a junction keeps >= 2). */
export function deleteArm(scenario, id) {
  if (!armOf(scenario, id) || scenario.approaches.length <= 2) return scenario;
  const s = cloneScenario(scenario);
  s.approaches = s.approaches.filter((a) => a.id !== id);
  s.movements = s.movements.filter((m) => m.from_approach !== id);
  prunePhases(s);
  return finish(s);
}

/** Set an arm's bearing (and optionally its drawn length). Ids stay stable. Rejected when too close to another arm. */
export function setArmBearing(scenario, id, bearing, length_m) {
  const arm = armOf(scenario, id);
  if (!arm) return scenario;
  const b = normBearing(bearing);
  if (!bearingFree(scenario, b, id)) return scenario;
  const curved = Array.isArray(arm.shape) && arm.shape.length > 0;
  const len = length_m == null || curved ? arm.length_m : clamp(Math.round(length_m), ...LIMITS.length);
  if (b === arm.bearing_deg && len === arm.length_m) return scenario;
  const s = cloneScenario(scenario);
  const a = armOf(s, id);
  if (curved) { // rotate the whole breakpoint chain with the road
    const d = ((b - arm.bearing_deg) * Math.PI) / 180, c = Math.cos(d), sn = Math.sin(d);
    a.shape = arm.shape.map(([x, y]) => [round1(x * c + y * sn), round1(-x * sn + y * c)]);
  }
  a.bearing_deg = b;
  a.length_m = len;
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
    if (v === 0) { s.movements = s.movements.filter((m) => m.from_approach !== id); }
    else if (old > 0) {
      // keep estimated volumes proportional to the number of lanes
      for (const m of s.movements) if (m.from_approach === id && m.volume_source === "estimated") m.volume_vph = Math.round((m.volume_vph * v) / old);
    }
  } else {
    a.exit_lanes = v;
    if (v === 0) a.median_m = 0;
  }
  if (a.lanes === 0 || a.exit_lanes === 0) a.median_m = 0;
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

export function setArmName(scenario, id, name) {
  const arm = armOf(scenario, id);
  if (!arm || (arm.name || "") === name) return scenario;
  const s = cloneScenario(scenario);
  armOf(s, id).name = String(name).slice(0, 80);
  return s;
}

/* ---------- curved roads: breakpoints (Approach.shape, local metres from the junction centre, last point = arm end) ---------- */
const polyLen = (pts) => { let t = 0; for (let i = 1; i < pts.length; i++) t += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); return t; };
const clampPt = (p) => [round1(clamp(p[0], -SHAPE_LIMIT_M, SHAPE_LIMIT_M)), round1(clamp(p[1], -SHAPE_LIMIT_M, SHAPE_LIMIT_M))];

/** End of a straight arm in local metres (stop line distance + length). */
export function straightEnd(arm, stopDist = 12) {
  const b = (arm.bearing_deg * Math.PI) / 180, r = stopDist + (arm.length_m || DEFAULT_ARM.length_m);
  return [round1(Math.sin(b) * r), round1(Math.cos(b) * r)];
}
/** The breakpoints to edit: the shape, or the single end point of a straight arm. */
export function shapePoints(arm, stopDist = 12) {
  return arm.shape && arm.shape.length ? arm.shape.map((p) => [p[0], p[1]]) : [straightEnd(arm, stopDist)];
}
export const isCurved = (arm) => !!(arm && arm.shape && arm.shape.length > 0);

/** Keep length_m ~ the length of the chain beyond the stop line; bearing_deg = direction of the first segment (snapped to 5 deg unless free). */
function finishShape(s, a, { snap, stopDist = 12 }) {
  if (a.shape.length) {
    let bdeg = null;
    if (snap) {
      const p = a.shape[0], r = Math.hypot(p[0], p[1]);
      bdeg = snapAngle(bearingOfXY(p[0], p[1]), 5);
      const b = bdeg * Math.PI / 180;
      a.shape[0] = [round1(Math.sin(b) * r), round1(Math.cos(b) * r)];
    }
    a.bearing_deg = bdeg != null ? normBearing(bdeg) : normBearing(bearingOfXY(a.shape[0][0], a.shape[0][1]));
    a.length_m = clamp(Math.round(polyLen([[0, 0], ...a.shape]) - stopDist), ...LIMITS.length);
  }
  return finish(s);
}
const shapeOk = (scenario, id, shape) => {
  if (shape.length > MAX_SHAPE_POINTS) return false;
  if (shape.length && Math.hypot(shape[0][0], shape[0][1]) < MIN_SHAPE_RADIUS_M) return false;
  if (shape.length && !bearingFree(scenario, normBearing(bearingOfXY(shape[0][0], shape[0][1])), id)) return false;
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
  return finishShape(s, a, { snap: i === 0 && !opts.free, stopDist: opts.stopDist });
}

/** Move breakpoint `index` to `pt`. Moving the first one syncs bearing_deg (snapped to 5 deg unless opts.free). Moving the last moves only the end. */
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
  const next = finishShape(s, a, { snap: index === 0 && !opts.free, stopDist: opts.stopDist });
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
  return finishShape(s, a, { snap: false, stopDist: opts.stopDist });
}

/** Clear the shape: the road runs straight along its bearing. Length keeps the current end distance. */
export function straighten(scenario, id, opts = {}) {
  const arm = armOf(scenario, id);
  if (!arm || !isCurved(arm)) return scenario;
  const s = cloneScenario(scenario);
  const a = armOf(s, id);
  const last = arm.shape[arm.shape.length - 1];
  a.length_m = clamp(Math.round(Math.hypot(last[0], last[1]) - (opts.stopDist ?? 12)), ...LIMITS.length);
  a.shape = [];
  return finish(s);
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

/** Re-implementation of the pydantic validation rules (imvt/models.py) for tests and defensive checks. Returns a list of problems. */
export function validateModel(s) {
  const bad = [];
  const ids = s.approaches.map((a) => a.id);
  if (ids.length < 2) bad.push("a junction needs at least 2 approaches");
  if (new Set(ids).size !== ids.length) bad.push("approach ids must be unique");
  const range = (name, v, lo, hi) => { if (!(v >= lo && v <= hi)) bad.push(`${name}=${v} outside ${lo}..${hi}`); };
  for (const a of s.approaches) {
    if (!a.id || a.id.length > 16) bad.push(`bad id ${a.id}`);
    if (!(a.bearing_deg >= 0 && a.bearing_deg < 360)) bad.push(`${a.id} bearing ${a.bearing_deg}`);
    range(`${a.id}.lanes`, a.lanes, 0, 8); range(`${a.id}.exit_lanes`, a.exit_lanes, 0, 8);
    range(`${a.id}.lane_width_m`, a.lane_width_m, 2.5, 5); range(`${a.id}.median_m`, a.median_m ?? 0, 0, 30); range(`${a.id}.length_m`, a.length_m ?? 120, 40, 400);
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
