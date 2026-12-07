// "Fit to map road": align IMVT roads with the real street centrelines from /api/nearby_roads (GeoJSON LineStrings, [lon, lat]).
// Pure (no DOM, no fetch). Everything is in local metres around the junction (x east, y north), see geo.js.
import { toXY, bearingOfXY, angleDiff } from "./geo.js";
import { buildGeometry } from "./geom.js";
import { setRoadShape, bearingFree, LIMITS, MIN_SHAPE_RADIUS_M, MAX_SHAPE_POINTS, MAX_OFFSET_M } from "./scenario-edit.js";

export const FIT = {
  maxOffAxisDeg: 35,    // the map road must leave the junction within this angle of the road's bearing
  startMaxM: 30,        // ... and pass this close to the road's joining point
  probeM: 40,           // the way's heading is measured over its first 40 m
  dpTolM: 1.5,          // Douglas-Peucker tolerance
  maxPoints: 12,        // breakpoints kept (the tolerance grows until it fits)
  offsetThresholdM: 5,  // the joining point moves onto the way when the way is more than 5 m from it
  minRayM: 10,          // ignore slivers (a way that only touches the junction)
};

const DEG = Math.PI / 180;
const dist2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const pathLen = (pts) => { let t = 0; for (let i = 1; i < pts.length; i++) t += dist2(pts[i - 1], pts[i]); return t; };
const offOf = (a) => (Array.isArray(a.attach_offset_m) ? [a.attach_offset_m[0] || 0, a.attach_offset_m[1] || 0] : [0, 0]);

/** Highway classes by importance (links rank just below their parent class). */
const CLASS_RANK = { motorway: 7, trunk: 6, primary: 5, secondary: 4, tertiary: 3, unclassified: 2, residential: 2, living_street: 1, service: 1 };
export function classRank(h) {
  const base = String(h || "").replace(/_link$/, "");
  return (CLASS_RANK[base] ?? 1) - (String(h || "").endsWith("_link") ? 0.5 : 0);
}

/** Douglas-Peucker simplification of a polyline; always keeps the first and last point. */
export function douglasPeucker(pts, tol) {
  if (pts.length < 3) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [i0, i1] = stack.pop();
    const a = pts[i0], b = pts[i1], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
    let best = -1, bi = -1;
    for (let i = i0 + 1; i < i1; i++) {
      const p = pts[i];
      const t = l2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2)) : 0;
      const d = Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
      if (d > best) { best = d; bi = i; }
    }
    if (best > tol) { keep[bi] = 1; stack.push([i0, bi], [bi, i1]); }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Point `s` metres along a polyline (clamped to its ends) and the index of the segment it lies on. */
function pointAlong(pts, s) {
  let acc = 0;
  for (let i = 1; i < pts.length; i++) {
    const l = dist2(pts[i - 1], pts[i]);
    if (acc + l >= s || i === pts.length - 1) {
      const t = l ? Math.max(0, Math.min(1, (s - acc) / l)) : 0;
      return { p: [pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t, pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t], seg: i - 1 };
    }
    acc += l;
  }
  return { p: pts[0], seg: 0 };
}
/** The first `s` metres of a polyline. */
function truncate(pts, s) {
  if (pathLen(pts) <= s) return pts.slice();
  const { p, seg } = pointAlong(pts, s);
  return [...pts.slice(0, seg + 1), p];
}

const dedupe = (pts) => pts.filter((q, i) => i === 0 || dist2(q, pts[i - 1]) > 0.05);

/** Features -> local polylines with properties. Accepts LineString and MultiLineString. */
function localWays(origin, geojson) {
  const out = [];
  const feats = geojson && Array.isArray(geojson.features) ? geojson.features : [];
  feats.forEach((f, fi) => {
    const g = f && f.geometry;
    if (!g) return;
    const lines = g.type === "LineString" ? [g.coordinates] : g.type === "MultiLineString" ? g.coordinates : [];
    lines.forEach((cs, li) => {
      const pts = dedupe((cs || []).filter((c) => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1])).map(([lon, lat]) => toXY(origin, lat, lon)));
      if (pts.length >= 2) out.push({ key: `${fi}.${li}`, pts, props: f.properties || {} });
    });
  });
  return out;
}

/**
 * Rays leaving `o`: for each way, the point nearest to `o` and the two ways out of it along the way (a way that ends at `o` has one).
 * Each ray is a polyline starting at that nearest point. `d0` is the distance from `o` to it.
 */
export function wayRays(ways, o, { startMaxM = FIT.startMaxM, minRayM = FIT.minRayM } = {}) {
  const rays = [];
  for (const w of ways) {
    let best = { d: Infinity, i: 0, p: w.pts[0] };
    for (let i = 0; i < w.pts.length - 1; i++) {
      const a = w.pts[i], b = w.pts[i + 1], dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, ((o[0] - a[0]) * dx + (o[1] - a[1]) * dy) / l2)) : 0;
      const p = [a[0] + t * dx, a[1] + t * dy], d = dist2(p, o);
      if (d < best.d) best = { d, i, p };
    }
    if (best.d > startMaxM) continue;
    const fwd = dedupe([best.p, ...w.pts.slice(best.i + 1)]);
    const back = dedupe([best.p, ...w.pts.slice(0, best.i + 1).reverse()]);
    if (pathLen(fwd) >= minRayM) rays.push({ key: `${w.key}>`, pts: fwd, d0: best.d, props: w.props });
    if (pathLen(back) >= minRayM) rays.push({ key: `${w.key}<`, pts: back, d0: best.d, props: w.props });
  }
  return rays;
}

/** Heading (deg) of a ray over its first `probeM` metres. */
function rayBearing(ray, probeM = FIT.probeM) {
  const q = pointAlong(ray.pts, Math.min(probeM, pathLen(ray.pts))).p, p = ray.pts[0];
  return bearingOfXY(q[0] - p[0], q[1] - p[1]);
}

const norm = (t) => String(t || "").trim().toLowerCase();
/** Score (lower is better) of a ray for a road: heading difference in degrees, plus 0.5 per metre the way misses the joining point, minus bonuses for the same name / highway class. Null when the heading is more than 35 deg off. */
export function scoreRay(arm, ray, o, opts = {}) {
  const diff = Math.abs(angleDiff(arm.bearing_deg, rayBearing(ray)));
  if (diff > FIT.maxOffAxisDeg) return null;
  let score = diff + 0.5 * ray.d0;
  if (arm.name && norm(arm.name) === norm(ray.props.name)) score -= 8;
  if (opts.highway && ray.props.highway === opts.highway) score -= 6;
  const grade = !!(arm.flyover || (arm.grade_sep && arm.grade_sep !== "none"));
  if (!grade && (ray.props.bridge || ray.props.tunnel)) score += 5;   // an at-grade road does not follow a bridge or tunnel
  score -= classRank(ray.props.highway) * 0.3;                          // main roads win ties
  return score;
}

/** Breakpoints for a road from a ray: starts at the joining point `S`, truncated to `lenTarget` metres beyond the stop line, simplified to <= maxPoints. Returns [] points when the ray is too short. */
export function shapeFromRay(S, ray, stopDist, lenTarget) {
  const chain = [S, ...ray.pts.slice(1)];
  let pts = truncate(chain, stopDist + lenTarget);
  // the arm must reach at least LIMITS.length beyond the stop line: extend the last leg when the way ends early
  const need = stopDist + LIMITS.length[0] + 0.5, have = pathLen(pts);
  if (have < need && pts.length >= 2) {
    const a = pts[pts.length - 2], b = pts[pts.length - 1], l = dist2(a, b) || 1, e = need - have;
    pts = [...pts.slice(0, -1), [b[0] + ((b[0] - a[0]) / l) * e, b[1] + ((b[1] - a[1]) / l) * e]];
  }
  let tol = FIT.dpTolM, simp = douglasPeucker(pts, tol);
  while (simp.length - 1 > Math.min(FIT.maxPoints, MAX_SHAPE_POINTS) && tol < 200) { tol *= 1.4; simp = douglasPeucker(pts, tol); }
  let shape = simp.slice(1);
  if (shape.length > 1 && dist2(shape[0], S) < MIN_SHAPE_RADIUS_M + 0.5) shape = shape.slice(1);
  return shape;
}

/**
 * Fit the roads `ids` (default: every main road) of `scenario` to the map ways in `geojson`.
 * For each road: the nearest way leaving the junction within 35 deg of the road's bearing (name and class preferred) is chosen; two roads never share
 * one direction of a way. The road gets the way's centreline as `shape` (Douglas-Peucker 1.5 m, <= 12 points; a straight way sets bearing and
 * length instead), `bearing_deg` and `length_m` from it, and its joining point moves onto the way when that is more than 5 m away.
 * The road keeps its current length (the way is cut to it) unless the way ends sooner.
 * Returns { scenario, results: [{ id, ok, reason?, bearing?, length_m?, way?, moved? }], changed }. reason: "no_match" | "rejected".
 */
export function fitRoadsToMap(scenario, geojson, opts = {}) {
  const lat = scenario.lat, lon = scenario.lon;
  if (lat == null || lon == null) return { scenario, results: (opts.ids || []).map((id) => ({ id, ok: false, reason: "no_location" })), changed: false };
  const origin = { lat, lon };
  const ways = localWays(origin, geojson);
  const ids = opts.ids || scenario.approaches.filter((a) => a.role !== "service").map((a) => a.id);
  const g0 = buildGeometry(scenario);
  // candidate (road, ray) pairs, best first; each ray goes to one road
  const pairs = [];
  for (const id of ids) {
    const arm = scenario.approaches.find((a) => a.id === id);
    if (!arm) continue;
    const o = offOf(arm);
    for (const ray of wayRays(ways, o)) {
      const sc = scoreRay(arm, ray, o, { highway: opts.highway });
      if (sc != null) pairs.push({ id, ray, score: sc });
    }
  }
  pairs.sort((x, y) => x.score - y.score);
  const chosen = new Map(), used = new Set();
  for (const p of pairs) {
    if (chosen.has(p.id) || used.has(p.ray.key)) continue;
    chosen.set(p.id, p.ray); used.add(p.ray.key);
  }
  let cur = scenario;
  const results = [];
  for (const id of ids) {
    const ray = chosen.get(id);
    if (!ray) { results.push({ id, ok: false, reason: "no_match" }); continue; }
    const arm = cur.approaches.find((a) => a.id === id);
    const o = offOf(arm), P0 = ray.pts[0];
    const moved = dist2(P0, o) > FIT.offsetThresholdM && Math.hypot(P0[0], P0[1]) <= MAX_OFFSET_M;
    const S = moved ? P0 : o;
    const ga = (id === ids[0] ? g0 : buildGeometry(cur)).arms.find((x) => x.id === id);
    const D = ga ? ga.stopDist : 12;
    const shape = shapeFromRay(S, ray, D, arm.length_m || 120);
    if (!shape.length) { results.push({ id, ok: false, reason: "no_match" }); continue; }
    const next = setRoadShape(cur, id, shape, { offset: moved ? P0 : null, stopDist: D, followServices: opts.followServices !== false });
    const props = ray.props || {};
    const way = { name: props.name || "", highway: props.highway || "" };
    if (next === cur) {   // rejected (too close to another road) or already exactly aligned
      const first = shape[0], bf = bearingOfXY(first[0] - S[0], first[1] - S[1]);
      if (!bearingFree(cur, bf, id)) { results.push({ id, ok: false, reason: "rejected", way }); continue; }
      results.push({ id, ok: true, bearing: arm.bearing_deg, length_m: arm.length_m, way, moved: false, points: (arm.shape || []).length, unchanged: true });
      continue;
    }
    cur = next;
    const a2 = cur.approaches.find((a) => a.id === id);
    results.push({ id, ok: true, bearing: a2.bearing_deg, length_m: a2.length_m, way, moved, points: (a2.shape || []).length });
  }
  return { scenario: cur, results, changed: cur !== scenario };
}

/** Fit one road. Same as fitRoadsToMap with a single id. */
export const fitRoadToMap = (scenario, id, geojson, opts = {}) => fitRoadsToMap(scenario, geojson, { ...opts, ids: [id] });

/** Toast text for a fit result set. */
export function fitMessage(results, { all = false } = {}) {
  const ok = results.filter((r) => r.ok);
  if (!ok.length) {
    const r = results[0];
    if (!all && r && r.reason === "rejected") return `The map road at ${r.id} is too close to another road to align (keep roads at least 15° apart).`;
    if (!all && r && r.reason === "no_location") return "This junction has no map position to fit to.";
    return all ? "No map roads found near this junction." : `No map road found near ${results[0] ? results[0].id : "this road"}`;
  }
  if (!all || ok.length === 1) return `Aligned ${ok[0].id} to the map road (bearing ${(+ok[0].bearing.toFixed(1))}°)`;
  const miss = results.length - ok.length;
  return `Aligned ${ok.length} road${ok.length === 1 ? "" : "s"} to the map${miss ? `; no map road found for ${results.filter((r) => !r.ok).map((r) => r.id).join(", ")}` : ""}`;
}
