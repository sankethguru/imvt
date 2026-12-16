// Level inference + road reversal (v0.15): ONE "Draw road" tool makes ramps from where its ends rest. Pure functions.
import { isRamp, endLevel, nearestOnSegment, SNAP_TOL } from "./drawing.js";
const clone = (o) => JSON.parse(JSON.stringify(o));
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const LEVEL_TOL = 15;

/** Level of the nearest existing road within `tol` m of `pt` (ramp middles never count; a ramp counts by its end vertices), or null. */
function levelAt(d, pt, tol, exclude, dir) {
  let best = null;
  // a host farther than a snap away only counts if the road points at it (a road running beside another does not rest on it)
  const points = (hp, dd) => dd <= SNAP_TOL || !dir || ((hp[0] - pt[0]) * dir[0] + (hp[1] - pt[1]) * dir[1]) / dd >= Math.cos((60 * Math.PI) / 180);
  for (const r of d.roads) {
    if (r.id === exclude || !r.points || r.points.length < 2) continue;
    const n = r.points.length;
    if (isRamp(r)) {
      for (const [i, end] of [[0, "start"], [n - 1, "end"]]) {
        const dd = dist(pt, r.points[i]);
        if (dd <= tol && points(r.points[i], dd) && (!best || dd < best.dd)) best = { dd, level: endLevel(r, end) };
      }
      continue;
    }
    for (let s = 0; s + 1 < n; s++) {
      const nn = nearestOnSegment(pt, r.points[s], r.points[s + 1]);
      const dd = nn.dist;
      if (dd <= tol && points(nn.pt, dd) && (!best || dd < best.dd)) best = { dd, level: r.level };
    }
  }
  return best ? best.level : null;
}

/** Unit vector pointing out of the polyline's end `at` (0 = start, else last), taken from a point at least 3 m back along it. */
function outward(pts, atStart) {
  const a = atStart ? pts[0] : pts[pts.length - 1];
  let b = atStart ? pts[1] : pts[pts.length - 2];
  for (let i = 1; i < pts.length; i++) {
    const c = atStart ? pts[i] : pts[pts.length - 1 - i];
    b = c;
    if (dist(a, c) >= 3) break;
  }
  const l = dist(a, b);
  return l > 0 ? [(a[0] - b[0]) / l, (a[1] - b[1]) / l] : null;
}

/** Level of whatever existing road each end of `points` lies on (vertex or segment interior within `tol` m, nearest wins), else null. -> { start, end } */
export function endLevels(d, points, { tol = LEVEL_TOL, exclude = null } = {}) {
  const pts = points || [];
  if (!pts.length) return { start: null, end: null };
  if (pts.length < 2) return { start: levelAt(d, pts[0], tol, exclude, null), end: null };
  return { start: levelAt(d, pts[0], tol, exclude, outward(pts, true)), end: levelAt(d, pts[pts.length - 1], tol, exclude, outward(pts, false)) };
}

/**
 * New drawing in which every road's level / level_to follows what its ends rest on: ends on roads of different levels make a ramp;
 * an end that rests on nothing keeps the road's own level there; both ends on the same level set the road to that level.
 * Two-way roads that are not already ramps are left alone.
 */
export function normaliseRoadLevels(d, { tol = LEVEL_TOL } = {}) {
  const n = clone(d);
  n.roads = (d.roads || []).map((r) => {
    const road = clone(r);
    if (!road.points || road.points.length < 2) return road;
    if (!isRamp(road) && road.lanes_fwd > 0 && road.lanes_back > 0) return road;   // a two-way road that was not drawn as a ramp is never turned into one (it may just end beside another level)
    const { start, end } = endLevels(d, road.points, { tol, exclude: road.id });
    const s = start ?? road.level, e = end ?? endLevel(road, "end");
    if (s !== e) { road.level = s; road.level_to = e; }
    else if (start && end && (road.level !== s || isRamp(road))) { road.level = s; road.level_to = null; }
    return road;
  });
  return n;
}

/** New drawing with road `id` reversed: points flipped, lanes_fwd / lanes_back swapped, a ramp's level / level_to swapped, inflow keys start <-> end. */
export function reverseRoad(d, id) {
  const n = clone(d);
  const r = n.roads.find((x) => x.id === id);
  if (!r) return n;
  r.points.reverse();
  [r.lanes_fwd, r.lanes_back] = [r.lanes_back, r.lanes_fwd];
  if (isRamp(r)) [r.level, r.level_to] = [r.level_to, r.level];
  if (n.inflows) {
    const a = `${id}:start`, b = `${id}:end`, va = n.inflows[a], vb = n.inflows[b];
    delete n.inflows[a]; delete n.inflows[b];
    if (va !== undefined) n.inflows[b] = va;
    if (vb !== undefined) n.inflows[a] = vb;
  }
  return n;
}
