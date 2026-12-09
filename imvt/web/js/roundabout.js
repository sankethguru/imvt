// v0.11 roundabout editing (pure, no DOM): resize the ring, set the circulating lanes, apply an OpenStreetMap fit.
// Every function returns a NEW scenario (the same object when nothing changes), like scenario-edit.js.
import { cloneScenario } from "./logic.js";
import { toXY } from "./geo.js";
import { moveCentre, LIMITS } from "./scenario-edit.js";
import { buildGeometry } from "./geom.js";

export const DIAMETER_LIMITS = [10, 200];   // mirrors Control.inscribed_diameter_m
export const CIRC_LANE_LIMITS = [1, 4];     // mirrors Control.circulating_lanes
export const FLYOVER_WARNING = "There seems to be a flyover over this roundabout. To model it, set the road it carries to Flyover in its road panel.";
export const NO_ROUNDABOUT_MSG = "No roundabout found in OpenStreetMap near here";

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round2 = (v) => Math.round(v * 100) / 100;
const polyLen = (pts) => { let t = 0; for (let i = 1; i < pts.length; i++) t += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); return t; };

export const isRoundabout = (s) => !!(s && s.control && s.control.type === "roundabout");
export const diameterOf = (s) => (s && s.control && s.control.inscribed_diameter_m > 0 ? s.control.inscribed_diameter_m : 40);
/** Stop line distance of every road of a roundabout scenario (geom.js: 5 m beyond the ring's outer edge, further for a large corner radius). */
const stopDists = (s) => new Map(buildGeometry(s).arms.map((q) => [q.id, q.stopDist]));

/**
 * Set the inscribed (outer) diameter in metres, snapped to `snap` (default 1 m) and kept within 10-200 m. The roads re-attach to the ring; their
 * far ends stay where they are: a curved road's length follows its shape, a straight road's `length_m` (beyond the stop line) shrinks as the ring grows.
 */
export function setRoundaboutDiameter(scenario, d, { snap = 1 } = {}) {
  if (!isRoundabout(scenario)) return scenario;
  let v = Number(d);
  if (!Number.isFinite(v)) return scenario;
  if (snap > 0) v = Math.round(v / snap) * snap;
  v = clamp(v, ...DIAMETER_LIMITS);
  const old = diameterOf(scenario);
  if (v === old && scenario.control.inscribed_diameter_m === v) return scenario;
  const s = cloneScenario(scenario);
  s.control.inscribed_diameter_m = v;
  const D0s = stopDists(scenario), Ds = stopDists(s);
  for (const a of s.approaches) {
    const D = Ds.get(a.id) ?? 0, D0 = D0s.get(a.id) ?? 0;
    if (a.shape && a.shape.length) a.length_m = clamp(Math.round(polyLen([[0, 0], ...a.shape]) - D), ...LIMITS.length);
    else a.length_m = clamp(round2((Number(a.length_m) || 120) - (D - D0)), ...LIMITS.length);
  }
  return s;
}

/** Number of circulating lanes, 1-4. */
export function setCirculatingLanes(scenario, n) {
  if (!isRoundabout(scenario)) return scenario;
  const v = clamp(Math.round(Number(n)), ...CIRC_LANE_LIMITS);
  if (!Number.isFinite(v) || scenario.control.circulating_lanes === v) return scenario;
  const s = cloneScenario(scenario);
  s.control.circulating_lanes = v;
  return s;
}

/**
 * Apply a /api/fit_roundabout answer ({ found, lat, lon, diameter_m }): the junction centre moves to the fitted ring centre with every road's far
 * end kept where it is on the map (bearings and breakpoints are recomputed, as for "Move centre only"), then the diameter is set.
 * Returns the same scenario when the junction is not a roundabout, has no position, or the fit is not usable.
 */
export function applyRoundaboutFit(scenario, fit) {
  if (!isRoundabout(scenario) || !fit || !fit.found || !Number.isFinite(fit.lat) || !Number.isFinite(fit.lon)) return scenario;
  let s = scenario;
  if (scenario.lat != null && scenario.lon != null) {
    const [dx, dy] = toXY({ lat: scenario.lat, lon: scenario.lon }, fit.lat, fit.lon);
    if (Math.hypot(dx, dy) > 0.05) s = moveCentre(s, dx, dy, "centre");
  }
  if (Number.isFinite(fit.diameter_m)) s = setRoundaboutDiameter(s, fit.diameter_m, { snap: 1 });
  return s;
}
